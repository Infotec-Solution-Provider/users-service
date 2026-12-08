import express from "express";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionData } from "../src/services/auth.service";
import type { UserMonitorPresenceSnapshot } from "../src/services/user-monitor-presence.service";

vi.mock("../src/services/auth.service", () => ({ default: {} }));
import { createUserMonitorRouter } from "../src/controllers/user-monitor.controller";

const tabId = "96c287d0-09d0-41f1-9ef2-8e5f6c7e8564";
const session: SessionData = {
  instance: "nunes",
  userId: 42,
  role: "ADMIN",
  name: "Fixture",
  sectorId: 3,
  sid: "1c4be102-11a6-476f-92b1-dbc585d86793",
};
const scope = { scope: "sector" as const, sectorId: 8, users: [{ id: 7, name: "Fixture", sectorId: 8, sectorName: "Support" }] };
const observedAt = "2026-12-08T13:11:02.000Z";
const unavailable: UserMonitorPresenceSnapshot = {
  coverage: "unavailable",
  observedAt,
  users: [{ id: 7, status: "unavailable", loginAt: null, lastSeenAt: null, logoutAt: null }],
};
const authentication = {
  recoverSessionData: vi.fn<typeof import("../src/services/auth.service").default.recoverSessionData>(),
  assertMonitorSessionActive: vi.fn<typeof import("../src/services/auth.service").default.assertMonitorSessionActive>(),
  isRefreshEnabled: vi.fn(() => true),
};
const authorization = vi.fn(async () => scope);
const presence = {
  snapshot: vi.fn(async () => unavailable),
  unavailable: vi.fn(() => unavailable),
  record: vi.fn(async () => {}),
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("USER_MONITOR_ENABLED", "true");
  vi.stubEnv("USER_MONITOR_TENANTS", "nunes");
  vi.stubEnv("USER_MONITOR_STORAGE_NAMESPACE", "homolog");
  authentication.recoverSessionData.mockResolvedValue(session);
});

afterEach(() => vi.unstubAllEnvs());

async function request(path: string, init?: RequestInit) {
  const app = express();
  app.use(express.json());
  app.use("/api", createUserMonitorRouter(authentication, presence, authorization));
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>(resolve => server.once("listening", resolve));
  try {
    return await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/monitor/users/${path}`, init);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

describe("Monitoria de Usuários API", () => {
  it("keeps the scope in the verified identity and checks the active session", async () => {
    const response = await request("scope?instance=other&role=ADMIN", { headers: { authorization: "Bearer example" } });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.json()).toEqual({ data: scope });
    expect(authentication.assertMonitorSessionActive).toHaveBeenCalledWith(session);
    expect(authorization).toHaveBeenCalledWith(session);
    expect((await request("scope", { headers: { authorization: "Bearer example", "x-crm-instance": "other" } })).status).toBe(409);
    expect(authorization).toHaveBeenCalledTimes(1);
  });

  it("records only the verified session and submitted tab for the enabled tenant", async () => {
    const input = { headers: { authorization: "Bearer example", "content-type": "application/json" }, body: JSON.stringify({ tabId, instance: "other", userId: 9 }) };
    expect((await request("presence", { ...input, method: "POST" })).status).toBe(204);
    expect((await request("presence", { ...input, method: "DELETE" })).status).toBe(204);
    expect(presence.record.mock.calls).toEqual([
      [session, "homolog", tabId, false, true],
      [session, "homolog", tabId, true, true],
    ]);
    authentication.recoverSessionData.mockResolvedValueOnce({ ...session, instance: "other" });
    expect((await request("presence", { ...input, method: "POST" })).status).toBe(404);
    expect(presence.record).toHaveBeenCalledTimes(2);
  });

  it("does not accept a token from the URL or an impersonated session", async () => {
    expect((await request("scope?token=example")).status).toBe(401);
    expect(authentication.recoverSessionData).not.toHaveBeenCalled();
    authentication.recoverSessionData.mockResolvedValueOnce({ ...session, impersonatorId: 9 });
    expect((await request("scope", { headers: { authorization: "Bearer example" } })).status).toBe(403);
    expect(authorization).not.toHaveBeenCalled();
  });

  it("marks previously scoped users unavailable when the presence store is unavailable", async () => {
    presence.snapshot.mockRejectedValueOnce(new Error("test unavailable"));
    const response = await request("presence", { headers: { authorization: "Bearer example" } });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ data: unavailable });
    expect(presence.snapshot).toHaveBeenCalledWith("nunes", "homolog", scope.users, true);
  });
});
