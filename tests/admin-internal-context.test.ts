import "express-async-errors";
import express from "express";
import { generateKeyPairSync } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ query: vi.fn(), post: vi.fn() }));
vi.mock("../src/services/instances.service", () => ({ default: { executeQuery: mocks.query } }));
vi.mock("../src/services/auth.service", () => ({ default: { recoverSessionData: vi.fn() } }));
vi.mock("axios", () => ({ default: { post: mocks.post, isAxiosError: () => false } }));
import { createAdminRouter } from "../src/admin/router";
import { signAdminCommand, type AdminCommand } from "../src/admin/admin-protocol";
const keys = generateKeyPairSync("ed25519");
const privateKey = keys.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const publicKey = keys.publicKey.export({ type: "spki", format: "pem" }).toString();
const actor = { instance: "infotec" as const, userId: 7, role: "ADMIN" as const, name: "unit fixture" };
const header = (command: AdminCommand) => signAdminCommand(command, actor, { privateKey, kid: "unit", issuer: "unit-only", audience: "users" });
beforeEach(() => {
  vi.resetAllMocks(); vi.stubEnv("ADMIN_ENVIRONMENT", "production");
  vi.stubEnv("ADMIN_CONTROL_PUBLIC_KEYS", JSON.stringify([{ kid: "unit", issuer: "unit-only", publicKey, environments: ["production"] }]));
  mocks.query.mockResolvedValue([{ CODIGO: 7, NOME: "current unit admin", NIVEL: "ADMIN", ATIVO: "SIM" }]);
  mocks.post.mockResolvedValue({ data: { source: "crm", values: {} } });
});
afterEach(() => vi.unstubAllEnvs());
async function request(command: AdminCommand, signed?: string) {
  const app = express(); app.use(express.json()); app.use("/api", createAdminRouter());
  const server = app.listen(0, "127.0.0.1"); await new Promise<void>(resolve => server.once("listening", resolve));
  try {
    const result = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/internal/admin`, {
      method: "POST", headers: { "content-type": "application/json", ...(signed ? { "x-admin-context": signed } : {}) }, body: JSON.stringify(command),
    }); return { status: result.status, body: await result.json() };
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
}
describe("signed admin context in production-port users adapter", () => {
  it("rejects unsigned and homolog contexts before reading a CRM or delegating", async () => {
    const command: AdminCommand = { action: "authorizeActor", environment: "production", tenant: "infotec", source: "authorization" };
    expect((await request(command)).status).toBe(401);
    const foreign = { ...command, environment: "homolog" as const };
    expect((await request(foreign, header(foreign))).status).toBe(403);
    expect(mocks.query).not.toHaveBeenCalled(); expect(mocks.post).not.toHaveBeenCalled();
  });
  it("revalidates the signed actor against current Infotec state and denies stale ADMIN", async () => {
    const command: AdminCommand = { action: "authorizeActor", environment: "production", tenant: "infotec", source: "authorization" };
    expect((await request(command, header(command))).body).toEqual({ actor: { ...actor, name: "current unit admin" } });
    mocks.query.mockResolvedValue([{ CODIGO: 7, NOME: "inactive", NIVEL: "ADMIN", ATIVO: "NAO" }]);
    expect((await request(command, header(command))).status).toBe(403);
    expect(mocks.query).toHaveBeenCalledWith("infotec", "SELECT CODIGO,NOME,NIVEL,ATIVO FROM operadores WHERE CODIGO=? LIMIT 1", [7]);
  });
  it("forwards the original signed actor and exact selected tenant without substituting a user session", async () => {
    const command: AdminCommand = { action: "getSettings", environment: "production", tenant: "other", source: "crm", target: { scope: "INSTANCE" } };
    const signed = header(command); expect((await request(command, signed)).status).toBe(200);
    expect(mocks.post.mock.calls[0]![1]).toEqual(command);
    expect(mocks.post.mock.calls[0]![2].headers["X-Admin-Context"]).toBe(signed);
    expect(mocks.query).not.toHaveBeenCalled();
    expect((await request({ ...command, tenant: "changed" }, signed)).status).toBe(403);
    expect(mocks.post).toHaveBeenCalledTimes(1);
  });
});
