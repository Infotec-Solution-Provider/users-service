import express from "express";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionData } from "../src/services/auth.service";
import { CrmSessionPresenceService } from "../src/services/crm-session-presence.service";

vi.mock("../src/services/auth.service", () => ({ default: {} }));
import { createCrmSessionPresenceRouter } from "../src/controllers/crm-session-presence.controller";

const sid = "ee6c5bf1-7316-48c1-b1c3-396c1e751452";
const tabId = "544ecab7-9c40-47f6-8274-c1e1f1c8c9d2";
const user = { instance: "infotec", userId: 34, sid };
const dayStart = Date.parse("2026-12-28T03:00:00Z") / 1000;
const dayEnd = dayStart + 86400;
const day = { crm_day: "2026-12-28", day_start: dayStart, day_end: dayEnd };

function segment(tab: string, start: number, end: number) {
  return {
    auth_session_id: sid,
    tab_id: tab,
    started_seconds: dayStart + start,
    seen_seconds: dayStart + end,
  };
}

describe("CRM session presence intervals", () => {
  it("counts the union of observations, clips at the CRM day and leaves a disconnected gap", async () => {
    const query = vi.fn()
      .mockResolvedValueOnce([day])
      .mockResolvedValueOnce([
        segment("A", -40, -10),
        segment("A", 10, 40),
        segment("A", 200, 240),
        segment("B", 30, 70),
        segment("B", 900, 900),
      ]);
    const service = new CrmSessionPresenceService(query);

    expect(await service.duration(user, "local")).toEqual({ crmDay: day.crm_day, seconds: 110 });
    expect(query.mock.calls[1]?.[2]).toEqual([
      "local", user.instance, user.userId, "2026-12-28 02:58:30", "2026-12-29 03:00:00",
    ]);
  });

  it("splits a gap of exactly 90 seconds and returns zero when there are no observations", async () => {
    const query = vi.fn()
      .mockResolvedValueOnce([day])
      .mockResolvedValueOnce([segment("A", 0, 30), segment("A", 120, 150)])
      .mockResolvedValueOnce([day])
      .mockResolvedValueOnce([]);
    const service = new CrmSessionPresenceService(query);

    expect(await service.duration(user, "local")).toEqual({ crmDay: day.crm_day, seconds: 60 });
    expect(await service.duration(user, "local")).toEqual({ crmDay: day.crm_day, seconds: 0 });
  });

  it("creates an interval for the first signal and closes the tab at its last observation", async () => {
    const observedAt = "2026-12-28 11:00:00";
    const query = vi.fn()
      .mockResolvedValueOnce([{ observed_at: observedAt, current_start: null, is_closed: 0 }])
      .mockResolvedValue({ affectedRows: 1 });
    const service = new CrmSessionPresenceService(query);
    const scope = ["local", user.instance, user.userId, sid, tabId];

    await service.heartbeat(user, "local", tabId);
    await service.close(user, "local", tabId);

    expect(query.mock.calls[0]?.[1]).toContain("INTERVAL 90 SECOND");
    expect(query.mock.calls[1]?.[1]).toContain("INSERT INTO crm_session_presence_segments");
    expect(query.mock.calls[1]?.[2]).toEqual([...scope, null, observedAt, observedAt]);
    expect(query.mock.lastCall?.[1]).toContain("SET closed_at = COALESCE(closed_at, UTC_TIMESTAMP())");
    expect(query.mock.lastCall?.[2]).toEqual(scope);
  });

  it("reopens no interval for a tab that has already ended", async () => {
    const query = vi.fn().mockResolvedValueOnce([{
      observed_at: "2026-12-28 11:00:30", current_start: "2026-12-28 11:00:00", is_closed: 1,
    }]);
    await new CrmSessionPresenceService(query).heartbeat(user, "local", tabId);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it("writes the observation time used to test the gap even if the upsert executes later", async () => {
    const start = "2026-12-28 11:00:00";
    const observedAt = "2026-12-28 11:01:29";
    const query = vi.fn()
      .mockResolvedValueOnce([{ observed_at: observedAt, current_start: start, is_closed: 0 }])
      .mockResolvedValue({ affectedRows: 1 });
    await new CrmSessionPresenceService(query).heartbeat(user, "local", tabId);

    expect(query.mock.calls[1]?.[1]).not.toContain("UTC_TIMESTAMP");
    expect(query.mock.calls[1]?.[2]).toEqual(["local", user.instance, user.userId, sid, tabId, start, observedAt, observedAt]);
  });
});

describe("CRM session presence API", () => {
  const session: SessionData = { ...user, role: "OPERADOR", name: "Fixture", sectorId: 3 };
  const authentication = {
    recoverSessionData: vi.fn<() => Promise<SessionData>>(),
    assertMonitorSessionActive: vi.fn<() => Promise<void>>(),
  };
  const presence = {
    heartbeat: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    duration: vi.fn(async () => ({ crmDay: day.crm_day, seconds: 1800 })),
  };

  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv("USER_MONITOR_ENABLED", "false");
    vi.stubEnv("USER_MONITOR_STORAGE_NAMESPACE", "local");
    vi.stubEnv("CRM_SESSION_PRESENCE_STORAGE_NAMESPACE", undefined);
    authentication.recoverSessionData.mockResolvedValue(session);
    presence.duration.mockResolvedValue({ crmDay: day.crm_day, seconds: 1800 });
  });
  afterEach(() => vi.unstubAllEnvs());

  async function request(init?: RequestInit) {
    const app = express();
    app.use(express.json());
    app.use("/api", createCrmSessionPresenceRouter(authentication, presence));
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>(resolve => server.once("listening", resolve));
    try {
      const port = (server.address() as AddressInfo).port;
      return await fetch(`http://127.0.0.1:${port}/api/crm/session-presence?userId=99&instance=other`, init);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }

  it("serves only the authenticated operator and allows observation with the Monitor disabled", async () => {
    const headers = { authorization: "Bearer example", "content-type": "application/json" };
    const input = { headers, body: JSON.stringify({ tabId, userId: 99, instance: "other" }) };
    expect((await request({ ...input, method: "POST" })).status).toBe(204);
    expect((await request({ ...input, method: "DELETE" })).status).toBe(204);

    const response = await request({ headers });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.json()).toEqual({ data: { crmDay: day.crm_day, seconds: 1800 } });
    expect(presence.heartbeat).toHaveBeenCalledWith(user, "local", tabId);
    expect(presence.close).toHaveBeenCalledWith(user, "local", tabId);
    expect(presence.duration).toHaveBeenCalledWith(user, "local");
  });

  it("rejects impersonation and a changed tenant before recording presence", async () => {
    const headers = { authorization: "Bearer example", "content-type": "application/json" };
    const input = { headers, method: "POST", body: JSON.stringify({ tabId }) };
    authentication.recoverSessionData.mockResolvedValueOnce({ ...session, impersonatorId: 7 });
    expect((await request(input)).status).toBe(403);
    expect((await request({ ...input, headers: { ...headers, "x-crm-instance": "other" } })).status).toBe(409);
    expect(presence.heartbeat).not.toHaveBeenCalled();
  });
});
