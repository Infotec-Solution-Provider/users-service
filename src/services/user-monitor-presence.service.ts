import type { SessionData } from "./auth.service";
import instances from "./instances.service";
import directoryCapabilities from "./user-directory-capabilities";
import type { MonitoredUser } from "./user-monitor-scope.service";

export const HEARTBEAT_TIMEOUT_SECONDS = 90;
const RETENTION_DAYS = 7;
const CLEANUP_INTERVAL_MS = 60 * 60 * 1000;
const ISO_FORMAT = "%Y-%m-%dT%H:%i:%sZ";

type PresenceStatus = "connected" | "closed" | "unknown" | "unavailable";

export interface UserMonitorPresence {
	id: number;
	status: PresenceStatus;
	loginAt: string | null;
	lastSeenAt: string | null;
	logoutAt: string | null;
}

export interface UserMonitorPresenceSnapshot {
	users: UserMonitorPresence[];
	coverage: "available" | "unavailable";
	observedAt: string;
}

interface PresenceRow {
	id: number | string;
	connected: number | string;
	activeLoginAt: string | null;
	latestLoginAt: string | null;
	lastSeenAt: string;
	lastUnclosedSeenAt: string | null;
	latestLogoutAt: string | null;
}

export type MonitorTabSession = SessionData & { sid: string };

function emptyPresence(id: number, status: "unknown" | "unavailable"): UserMonitorPresence {
	return { id, status, loginAt: null, lastSeenAt: null, logoutAt: null };
}

function projectPresence(id: number, row: PresenceRow | undefined): UserMonitorPresence {
	if (!row) return emptyPresence(id, "unknown");
	if (Number(row.connected) === 1) {
		return { id, status: "connected", loginAt: row.activeLoginAt, lastSeenAt: row.lastSeenAt, logoutAt: null };
	}
	const logoutAt = row.latestLogoutAt
		&& (!row.lastUnclosedSeenAt || row.latestLogoutAt >= row.lastUnclosedSeenAt)
		? row.latestLogoutAt : null;
	return { id, status: "closed", loginAt: row.latestLoginAt, lastSeenAt: row.lastSeenAt, logoutAt };
}

export class UserMonitorPresenceService {
	private readonly nextCleanup = new Map<string, number>();

	constructor(
		private readonly query: typeof instances.executeQuery = instances.executeQuery.bind(instances),
		private readonly requiresVisibilityFilter = directoryCapabilities.requiresVisibilityFilter.bind(directoryCapabilities),
	) {}

	public async record(
		session: MonitorTabSession,
		namespace: string,
		tabId: string,
		close: boolean,
		refreshEnabled: boolean,
	): Promise<void> {
		const visibility = await this.requiresVisibilityFilter(session.instance) ? "AND o.DESATIVAR_EXIBICAO_WHATS = 0" : "";
		const loginAt = session.auth_time && Number.isSafeInteger(session.auth_time) && session.auth_time > 0
			&& session.auth_time <= (session.iat ?? 0)
			? new Date(session.auth_time * 1000).toISOString().slice(0, 19).replace("T", " ")
			: null;
		const refreshGuard = refreshEnabled
			? "AND EXISTS (SELECT 1 FROM auth_refresh_sessions a WHERE a.session_id = ? AND a.user_id = o.CODIGO AND a.revoked_at IS NULL AND a.expires_at > CURRENT_TIMESTAMP())"
			: "";
		await this.query(
			session.instance,
			`INSERT INTO user_monitor_tabs
			 (environment_key, tenant_key, auth_session_id, tab_id, operator_id, login_at, last_seen_at, closed_at)
			 SELECT ?, ?, ?, ?, o.CODIGO, ?, ${close ? "NULL, UTC_TIMESTAMP()" : "UTC_TIMESTAMP(), NULL"}
			   FROM operadores o
			  WHERE o.CODIGO = ? AND o.ATIVO = 'SIM' AND (o.NIVEL IS NULL OR o.NIVEL <> 'EXTERNO')
			    ${visibility} ${refreshGuard}
			 ON DUPLICATE KEY UPDATE
			   last_seen_at = IF(closed_at IS NULL AND VALUES(closed_at) IS NULL,
			                     COALESCE(GREATEST(last_seen_at, VALUES(last_seen_at)), VALUES(last_seen_at)), last_seen_at),
			   login_at = COALESCE(login_at, VALUES(login_at)),
			   closed_at = COALESCE(closed_at, VALUES(closed_at))`,
			[namespace, session.instance, session.sid, tabId, loginAt, session.userId, ...(refreshEnabled ? [session.sid] : [])],
		);
		this.cleanExpired(session.instance, namespace);
	}

	public async snapshot(
		instance: string,
		namespace: string,
		users: readonly MonitoredUser[],
		refreshEnabled: boolean,
	): Promise<UserMonitorPresenceSnapshot> {
		const observedAt = new Date().toISOString();
		if (!users.length) return { users: [], coverage: "available", observedAt };
		const operatorIds = users.map(user => user.id);
		const refreshJoin = refreshEnabled
			? "LEFT JOIN auth_refresh_sessions a ON a.session_id = p.auth_session_id AND a.user_id = p.operator_id"
			: "";
		const refreshLive = refreshEnabled
			? "AND a.session_id IS NOT NULL AND a.revoked_at IS NULL AND a.expires_at > CURRENT_TIMESTAMP()"
			: "";
		const logoutExpression = refreshEnabled
			? "COALESCE(DATE_ADD('1970-01-01 00:00:00', INTERVAL UNIX_TIMESTAMP(a.revoked_at) SECOND), p.closed_at)"
			: "p.closed_at";

		const rows = await this.query<PresenceRow[]>(
			instance,
			`SELECT operator_id AS id,
			        MAX(connected) AS connected,
			        DATE_FORMAT(MIN(IF(connected = 1, login_at, NULL)), '${ISO_FORMAT}') AS activeLoginAt,
			        DATE_FORMAT(MAX(login_at), '${ISO_FORMAT}') AS latestLoginAt,
			        DATE_FORMAT(MAX(last_seen_at), '${ISO_FORMAT}') AS lastSeenAt,
			        DATE_FORMAT(MAX(IF(logged_out_at IS NULL, last_seen_at, NULL)), '${ISO_FORMAT}') AS lastUnclosedSeenAt,
			        DATE_FORMAT(MAX(logged_out_at), '${ISO_FORMAT}') AS latestLogoutAt
			   FROM (
			     SELECT p.operator_id, p.login_at, p.last_seen_at,
			            ${logoutExpression} AS logged_out_at,
			            IF(p.closed_at IS NULL AND p.last_seen_at > UTC_TIMESTAMP() - INTERVAL ${HEARTBEAT_TIMEOUT_SECONDS} SECOND
			               ${refreshLive}, 1, 0) AS connected
			       FROM user_monitor_tabs p
			       ${refreshJoin}
			      WHERE p.environment_key = ? AND p.tenant_key = ?
			        AND p.last_seen_at >= UTC_TIMESTAMP() - INTERVAL ${RETENTION_DAYS} DAY
			        AND p.operator_id IN (${operatorIds.map(() => "?").join(",")})
			   ) observed
			  GROUP BY operator_id`,
			[namespace, instance, ...operatorIds],
		);
		const byOperator = new Map(rows.map(row => [Number(row.id), row]));
		return { users: users.map(user => projectPresence(user.id, byOperator.get(user.id))), coverage: "available", observedAt };
	}

	public unavailable(users: readonly MonitoredUser[]): UserMonitorPresenceSnapshot {
		return {
			users: users.map(user => emptyPresence(user.id, "unavailable")),
			coverage: "unavailable",
			observedAt: new Date().toISOString(),
		};
	}

	private cleanExpired(instance: string, namespace: string): void {
		const now = Date.now();
		const key = `${namespace}:${instance}`;
		if (now < (this.nextCleanup.get(key) ?? 0)) return;
		this.nextCleanup.set(key, now + CLEANUP_INTERVAL_MS);
		void this.query(
			instance,
			`DELETE FROM user_monitor_tabs WHERE environment_key = ? AND tenant_key = ?
			  AND (last_seen_at < UTC_TIMESTAMP() - INTERVAL ${RETENTION_DAYS} DAY
			    OR (last_seen_at IS NULL AND closed_at < UTC_TIMESTAMP() - INTERVAL ${RETENTION_DAYS} DAY))
			  LIMIT 2000`,
			[namespace, instance],
		).catch(() => {
			this.nextCleanup.set(key, Date.now() + CLEANUP_INTERVAL_MS);
			console.warn("[user-monitor] lease cleanup unavailable");
		});
	}
}
