import "express-async-errors";
import express from "express";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CatalogError } from "../src/services/crm-catalogs/contract";

const deps = vi.hoisted(() => ({ patch: vi.fn(), update: vi.fn(), revoke: vi.fn(), notify: vi.fn(), legacy: vi.fn(), execute: vi.fn() }));
vi.mock("../src/services/access-notification.service", () => ({ notifyOperatorAccessChanged: deps.notify }));
vi.mock("../src/middlewares/is-authenticated.middleware", () => ({
  default: (req: any, _res: any, next: any) => { req.session = { instance: "tenant-a", userId: 1, role: "ADMIN" }; next(); },
}));
vi.mock("../src/services/users.service", () => ({
  default: { update: deps.update, getById: async () => ({ CODIGO: 7, ATIVO: "NAO" }) },
}));
vi.mock("../src/services/auth.service", () => ({ default: { revokeUserSessions: deps.revoke } }));
vi.mock("../src/services/user-registration.service", () => ({ default: { patch: deps.patch } }));
vi.mock("../src/services/user-deactivation.service", async importOriginal => ({
  ...await importOriginal<typeof import("../src/services/user-deactivation.service")>(),
  legacyUserDeactivation: deps.legacy,
  userDeactivation: deps.execute,
}));

import users from "../src/controllers/users.controller";
import registration from "../src/controllers/user-registration.controller";

describe("deactivation HTTP routes", () => {
  let server: ReturnType<ReturnType<typeof express>["listen"]>, url: string;
  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.use("/api", users.router);
    app.use("/api", registration);
    server = app.listen(0, "127.0.0.1");
    await new Promise<void>(resolve => server.once("listening", resolve));
    url = "http://127.0.0.1:" + (server.address() as { port: number }).port;
  });
  afterAll(() => new Promise<void>(resolve => server.close(() => resolve())));
  beforeEach(() => vi.resetAllMocks());

  function request(method: string, path: string, body?: unknown) {
    return fetch(url + path, { method, headers: { "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  }

  it.each([
    ["PATCH", "/api/users/7", { ATIVO: "NAO", SENHA: "changed" }],
    ["DELETE", "/api/users/7", undefined],
    ["PATCH", "/api/crm/user-registration/7", { changes: { ATIVO: "NAO" }, version: "a".repeat(64) }],
  ] as const)("requires review before mutating or revoking via %s %s", async (method, path, body) => {
    deps.legacy.mockRejectedValue(new CatalogError(409, "CRM_USER_DEACTIVATION_REVIEW", "Revise as agendas."));
    const response = await request(method, path, body);
    expect(response.status).toBe(409);
    expect((await response.json()).code).toBe("CRM_USER_DEACTIVATION_REVIEW");
    expect(deps.patch).not.toHaveBeenCalled();
    expect(deps.notify).not.toHaveBeenCalled();
    expect(deps.update).not.toHaveBeenCalled();
    expect(deps.revoke).not.toHaveBeenCalled();
  });

  it("uses the transaction for a case-insensitive legacy flag", async () => {
    deps.legacy.mockResolvedValue(undefined);
    const response = await request("PATCH", "/api/users/7", { ativo: "nao" });
    expect(response.status).toBe(200);
    expect(deps.legacy).toHaveBeenCalledWith(expect.objectContaining({ instance: "tenant-a", userId: 1 }), 7);
    expect(deps.update).not.toHaveBeenCalled();
    expect(deps.revoke).toHaveBeenCalledWith("tenant-a", 7);
    expect(deps.notify).toHaveBeenCalledWith("tenant-a", 7);
  });

  it("binds preview, confirmation and revocation to the session and receipt", async () => {
    const path = "/api/crm/user-registration/7/deactivation";
    deps.execute.mockResolvedValueOnce({ version: "a".repeat(64) });
    expect((await request("GET", path)).status).toBe(200);
    expect(deps.execute).toHaveBeenCalledWith(expect.objectContaining({ instance: "tenant-a", userId: 1 }), 7, "preview");
    expect(deps.revoke).not.toHaveBeenCalled();

    const input = { operationId: "35dfe189-1fb4-4903-aa53-111171612601", version: "a".repeat(64), decisions: [] };
    deps.execute.mockResolvedValueOnce({ operatorId: 8, operationId: input.operationId });
    expect((await request("POST", path, input)).status).toBe(503);
    expect(deps.revoke).not.toHaveBeenCalled();

    deps.execute.mockResolvedValueOnce({ operatorId: 7, operationId: input.operationId });
    expect((await request("POST", path, input)).status).toBe(200);
    expect(deps.revoke).toHaveBeenCalledWith("tenant-a", 7);
    expect(deps.notify).toHaveBeenCalledTimes(1);
    expect(deps.notify).toHaveBeenCalledWith("tenant-a", 7);
  });
});
