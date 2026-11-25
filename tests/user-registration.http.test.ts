import "express-async-errors";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import axios from "axios";
import express, { type RequestHandler } from "express";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { UserRegistrationService } from "../src/services/user-registration.service";

vi.mock("../src/services/auth.service", () => ({
  default: { revokeUserSessions: vi.fn() },
}));

const tenant = "tenant-fixture";
const admin = { instance: tenant, userId: 8, sectorId: 2, role: "ADMIN", name: "Fixture" };
const bearer = "Bearer fixture-admin";
const query = vi.fn();
const revoke = vi.fn();
const policy = vi.spyOn(axios, "get");
const activeActor = vi.spyOn(axios, "post");
const originalFixture = {
  record: { CODIGO: 534, NOME: "Operador" },
  version: "a".repeat(64),
  fields: [{ name: "NOME", type: "text" }],
};
const registrationPath = "/api/crm/user-registration";
const authenticate: RequestHandler = async (req, _res, next) => {
  const authorization = req.headers.authorization;
  if (authorization === "Bearer fixture-expired") throw new Error("expired");
  const role = authorization === "Bearer fixture-operator" ? "ATIVO" : "ADMIN";
  req.session = { ...admin, role };
  if (authorization === "Bearer fixture-impersonated") req.session.impersonatorId = 42;
  next();
};

describe("isolated user registration HTTP routes", () => {
  let server: Server;
  let origin: string;
  const service = new UserRegistrationService(query);
  const schema = vi.spyOn(service, "schema");
  const detail = vi.spyOn(service, "detail");
  const create = vi.spyOn(service, "create");
  const patch = vi.spyOn(service, "patch");

  beforeAll(async () => {
    const { createUserRegistrationRouter, userRegistrationParserError } = await import(
      "../src/controllers/user-registration.controller"
    );
    const app = express();
    app.use(express.json({ limit: "1kb" }));
    app.get("/api/users", (_req, res) => res.json({ legacy: true }));
    app.use(registrationPath, createUserRegistrationRouter(service, authenticate, revoke), userRegistrationParserError);
    await new Promise<void>((resolve) => { server = app.listen(0, "127.0.0.1", resolve); });
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => { server.close((error) => error ? reject(error) : resolve()); });
  });

  beforeEach(() => {
    vi.resetAllMocks();
    policy.mockResolvedValue({ status: 200, data: { parameters: { feature_crm_users_enabled: "true" } } });
    activeActor.mockResolvedValue({ data: { result: [{ CODIGO: admin.userId, NIVEL: "ADMIN", ATIVO: "SIM" }] } });
    schema.mockResolvedValue({ fields: [] });
    detail.mockResolvedValue(originalFixture as Awaited<ReturnType<typeof service.detail>>);
    create.mockResolvedValue(originalFixture as Awaited<ReturnType<typeof service.create>>);
    patch.mockResolvedValue(originalFixture as Awaited<ReturnType<typeof service.patch>>);
  });

  it("keeps the legacy route intact and does no policy or tenant lookup", async () => {
    const response = await fetch(origin + "/api/users");
    expect(await response.json()).toEqual({ legacy: true });
    expect(policy).not.toHaveBeenCalled();
    expect(activeActor).not.toHaveBeenCalled();
  });

  it("requires bearer authentication, including when the URL contains a token", async () => {
    for (const [suffix, headers] of [
      ["", {}],
      ["?token=fixture-admin", {}],
      ["", { authorization: "Bearer fixture-expired" }],
    ] as const) {
      const response = await fetch(origin + registrationPath + "/534" + suffix, { headers });
      expect(response.status).toBe(401);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).toMatchObject({ code: "CRM_UNAUTHENTICATED" });
    }
    expect(policy).not.toHaveBeenCalled();
    expect(activeActor).not.toHaveBeenCalled();
    expect(detail).not.toHaveBeenCalled();
  });

  it("rejects the wrong tenant, non-admins, and impersonated sessions before external calls", async () => {
    for (const [headers, status, code] of [
      [{ authorization: bearer, "x-crm-instance": "another-fixture" }, 409, "CRM_TENANT_CHANGED"],
      [{ authorization: "Bearer fixture-operator" }, 403, "CRM_CATALOG_FORBIDDEN"],
      [{ authorization: "Bearer fixture-impersonated" }, 403, "CRM_CATALOG_FORBIDDEN"],
    ] as const) {
      const response = await fetch(origin + registrationPath + "/534", { headers });
      expect(response.status).toBe(status);
      expect(await response.json()).toMatchObject({ code });
    }
    expect(policy).not.toHaveBeenCalled();
    expect(activeActor).not.toHaveBeenCalled();
    expect(detail).not.toHaveBeenCalled();
  });

  it("fails closed without policy or a currently active ADMIN", async () => {
    const url = origin + registrationPath + "/534";
    const headers = { authorization: bearer };
    policy.mockResolvedValueOnce({ status: 200, data: { parameters: { feature_crm_users_enabled: "false" } } });
    let result = await fetch(url, { headers });
    expect(result.status).toBe(403);
    expect(await result.json()).toMatchObject({ code: "FEATURE_DISABLED", feature: "feature_crm_users_enabled" });

    policy.mockRejectedValueOnce(new Error("policy fixture down"));
    result = await fetch(url, { headers });
    expect(result.status).toBe(503);
    expect(await result.json()).toMatchObject({ code: "FEATURE_POLICY_UNAVAILABLE" });
    expect(activeActor).not.toHaveBeenCalled();

    activeActor.mockResolvedValueOnce({ data: { result: [{ CODIGO: admin.userId, NIVEL: "ADMIN", ATIVO: "NAO" }] } });
    result = await fetch(url, { headers });
    expect(result.status).toBe(403);
    expect(await result.json()).toMatchObject({ code: "CRM_CATALOG_FORBIDDEN" });
    expect(detail).not.toHaveBeenCalled();
  });

  it("dispatches all four routes in the verified tenant and revokes after a security field update", async () => {
    const headers = { authorization: bearer, "x-crm-instance": tenant, "content-type": "application/json" };
    const url = origin + registrationPath;
    const detailResult = await fetch(url + "/534/", { headers });
    expect(detailResult.status).toBe(200);
    expect(await detailResult.json()).toEqual({ data: originalFixture });
    expect(detail).toHaveBeenCalledWith(admin, "534");

    expect((await fetch(url + "/schema", { headers })).status).toBe(200);
    expect(schema).toHaveBeenCalledWith(admin);
    expect(detail).toHaveBeenCalledTimes(1);

    const createBody = { NOME: "Operador" };
    expect((await fetch(url, { method: "POST", headers, body: JSON.stringify(createBody) })).status).toBe(201);
    expect(create).toHaveBeenCalledWith(admin, createBody);

    const patchBody = { changes: { ATIVO: "NAO" }, version: originalFixture.version };
    expect((await fetch(url + "/534", { method: "PATCH", headers, body: JSON.stringify(patchBody) })).status).toBe(200);
    expect(patch).toHaveBeenCalledWith(admin, "534", patchBody);
    expect(revoke).toHaveBeenCalledWith(tenant, 534);
    expect(policy).toHaveBeenCalledWith("/api/whatsapp/session/parameters", expect.objectContaining({ headers: { Authorization: bearer } }));
    expect(activeActor).toHaveBeenCalledWith(expect.stringContaining(`/api/instances/${tenant}/query-once`), expect.objectContaining({ parameters: [admin.userId] }), expect.anything());
  });

  it("keeps malformed and oversized password bodies out of the response", async () => {
    const headers = { authorization: bearer, "content-type": "application/json" };
    const url = origin + registrationPath;
    const malformed = await fetch(url, { method: "POST", headers, body: '{"SENHA":"fixture-password"' });
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toMatchObject({ code: "CRM_CATALOG_INVALID" });

    const oversized = await fetch(url, { method: "POST", headers, body: JSON.stringify({ SENHA: "fixture-password".repeat(100) }) });
    expect(oversized.status).toBe(413);
    expect(await oversized.json()).toMatchObject({ code: "CRM_CATALOG_INVALID" });
    expect(create).not.toHaveBeenCalled();
  });
});
