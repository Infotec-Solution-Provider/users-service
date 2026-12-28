import type { SessionData } from "./auth.service";
import instances from "./instances.service";
import { HEARTBEAT_TIMEOUT_SECONDS } from "./user-monitor-presence.service";

const RETENTION_DAYS = 7;
const CLEANUP_INTERVAL_MS = 60 * 60 * 1000;
const SEGMENT_READ_LIMIT = 10_000;
const TABLE = "crm_session_presence_segments";
const TAB_SCOPE = "environment_key = ? AND tenant_key = ? AND operator_id = ? AND auth_session_id = ? AND tab_id = ?";

export type CrmPresenceSession = Pick<SessionData, "instance" | "userId"> & { sid: string };

interface DayRow {
  crm_day: string;
  day_start: number | string;
  day_end: number | string;
}

interface SegmentRow {
  auth_session_id: string;
  tab_id: string;
  started_seconds: number | string;
  seen_seconds: number | string;
}

interface Interval {
  start: number;
  end: number;
}

function utcDateTime(seconds: number): string {
  return new Date(seconds * 1000).toISOString().slice(0, 19).replace("T", " ");
}

function observedSeconds(rows: readonly SegmentRow[], dayStart: number, dayEnd: number): number {
  const intervals: Interval[] = [];
  let current: Interval | undefined;
  let currentTab: string | undefined;
  for (const row of rows) {
    const start = Number(row.started_seconds);
    const end = Number(row.seen_seconds);
    const tab = `${row.auth_session_id}/${row.tab_id}`;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start)
      throw new Error("Invalid CRM presence interval");

    // Two simultaneous signals can create adjacent rows before either sees the other.
    if (current && tab === currentTab && start - current.end < HEARTBEAT_TIMEOUT_SECONDS) {
      current.end = Math.max(current.end, end);
    } else {
      current = { start, end };
      currentTab = tab;
      intervals.push(current);
    }
  }

  let seconds = 0;
  let previousEnd = dayStart;
  for (const { start, end } of intervals.sort((a, b) => a.start - b.start)) {
    const clippedEnd = Math.min(end, dayEnd);
    seconds += Math.max(0, clippedEnd - Math.max(start, previousEnd));
    previousEnd = Math.max(previousEnd, clippedEnd);
  }
  return seconds;
}

export class CrmSessionPresenceService {
  private readonly nextCleanup = new Map<string, number>();

  constructor(private readonly query: typeof instances.executeQuery = instances.executeQuery.bind(instances)) {}

  async heartbeat(session: CrmPresenceSession, namespace: string, tabId: string): Promise<void> {
    const scope = [namespace, session.instance, session.userId, session.sid, tabId];
    const [current] = await this.query<Array<{
      observed_at: string;
      current_start: string | null;
      is_closed: number | string;
    }>>(
      session.instance,
      `SELECT DATE_FORMAT(UTC_TIMESTAMP(), '%Y-%m-%d %H:%i:%s') AS observed_at,
              IF(latest.last_seen_at > UTC_TIMESTAMP() - INTERVAL ${HEARTBEAT_TIMEOUT_SECONDS} SECOND,
                 DATE_FORMAT(latest.started_at, '%Y-%m-%d %H:%i:%s'), NULL) AS current_start,
              latest.closed_at IS NOT NULL AS is_closed
         FROM (SELECT 1) AS observation
         LEFT JOIN (
           SELECT started_at, last_seen_at, closed_at FROM ${TABLE} WHERE ${TAB_SCOPE}
            ORDER BY started_at DESC LIMIT 1
         ) AS latest ON 1 = 1`,
      scope,
    );
    if (!current?.observed_at) throw new Error("Invalid CRM presence observation time");
    if (Number(current.is_closed) === 1) return;
    await this.query(
      session.instance,
      `INSERT INTO ${TABLE}
          (environment_key, tenant_key, operator_id, auth_session_id, tab_id, started_at, last_seen_at)
        VALUES (?, ?, ?, ?, ?, COALESCE(?, ?), ?)
        ON DUPLICATE KEY UPDATE last_seen_at = IF(closed_at IS NULL, GREATEST(last_seen_at, VALUES(last_seen_at)), last_seen_at)`,
      [...scope, current.current_start, current.observed_at, current.observed_at],
    );
    this.cleanExpired(session.instance, namespace);
  }

  async close(session: CrmPresenceSession, namespace: string, tabId: string): Promise<void> {
    await this.query(
      session.instance,
      `UPDATE ${TABLE} SET closed_at = COALESCE(closed_at, UTC_TIMESTAMP())
        WHERE ${TAB_SCOPE} ORDER BY started_at DESC LIMIT 1`,
      [namespace, session.instance, session.userId, session.sid, tabId],
    );
  }

  async duration(session: CrmPresenceSession, namespace: string): Promise<{ crmDay: string; seconds: number | null }> {
    const [day] = await this.query<DayRow[]>(
      session.instance,
      `SELECT DATE_FORMAT(CURDATE(), '%Y-%m-%d') AS crm_day,
              UNIX_TIMESTAMP(CURDATE()) AS day_start,
              UNIX_TIMESTAMP(CURDATE() + INTERVAL 1 DAY) AS day_end`,
      [],
    );
    const dayStart = Number(day?.day_start);
    const dayEnd = Number(day?.day_end);
    if (!day || !/^\d{4}-\d{2}-\d{2}$/.test(day.crm_day) || !Number.isSafeInteger(dayStart) || !Number.isSafeInteger(dayEnd) || dayStart <= 0 || dayEnd <= dayStart)
      throw new Error("Invalid CRM presence day");

    const rows = await this.query<SegmentRow[]>(
      session.instance,
      `SELECT auth_session_id, tab_id,
              TIMESTAMPDIFF(SECOND, '1970-01-01 00:00:00', started_at) AS started_seconds,
              TIMESTAMPDIFF(SECOND, '1970-01-01 00:00:00', last_seen_at) AS seen_seconds
         FROM ${TABLE}
        WHERE environment_key = ? AND tenant_key = ? AND operator_id = ?
          AND last_seen_at > ? AND started_at < ?
        ORDER BY auth_session_id, tab_id, started_at LIMIT ${SEGMENT_READ_LIMIT + 1}`,
      [namespace, session.instance, session.userId, utcDateTime(dayStart - HEARTBEAT_TIMEOUT_SECONDS), utcDateTime(dayEnd)],
    );
    return {
      crmDay: day.crm_day,
      seconds: rows.length <= SEGMENT_READ_LIMIT ? observedSeconds(rows, dayStart, dayEnd) : null,
    };
  }

  private cleanExpired(instance: string, namespace: string): void {
    const key = `${namespace}/${instance}`;
    const now = Date.now();
    if (now < (this.nextCleanup.get(key) ?? 0)) return;
    this.nextCleanup.set(key, now + CLEANUP_INTERVAL_MS);
    void this.query(
      instance,
      `DELETE FROM ${TABLE}
        WHERE environment_key = ? AND tenant_key = ? AND last_seen_at < UTC_TIMESTAMP() - INTERVAL ${RETENTION_DAYS} DAY
        LIMIT 2000`,
      [namespace, instance],
    ).catch(() => console.warn("[crm-session-presence] cleanup unavailable"));
  }
}
