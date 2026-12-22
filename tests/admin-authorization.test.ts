import "express-async-errors";
import express from "express";
import type { AddressInfo } from "node:net";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { handleRequestError } from "@rgranatodutra/http-errors";

const mocks = vi.hoisted(() => ({ query: vi.fn(), session: vi.fn() }));
vi.mock("../src/services/instances.service", () => ({ default: { executeQuery: mocks.query } }));
vi.mock("../src/services/auth.service", () => ({ default: { recoverSessionData: mocks.session } }));
import router from "../src/admin/authorization";
import { getOperatorAccess } from "../src/services/operator-access.service";
vi.mock("../src/services/operator-access.service", () => ({ getOperatorAccess: vi.fn() }));

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(getOperatorAccess).mockResolvedValue({ expiresAt: null, canChangePassword: false, revokedThrough: 0 });
  mocks.session.mockResolvedValue({ instance: "infotec", userId: 7, role: "ADMIN" });
  mocks.query.mockResolvedValue([{ CODIGO: 7, NOME: "Admin atual", NIVEL: "ADMIN", ATIVO: "SIM" }]);
});
async function request(token?: string) {
  const app = express(); app.use("/api", router); app.use(handleRequestError);
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>(resolve => server.once("listening", resolve));
  try {
    const result = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/admin/authorization?instance=other`, { headers: token ? { authorization: token } : {} });
    return { status: result.status, cache: result.headers.get("cache-control"), body: await result.json() };
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
}
describe("live Infotec administration authorization", () => {
  it("requires Bearer authentication before querying the CRM", async () => {
    expect((await request()).status).toBe(401); expect(mocks.query).not.toHaveBeenCalled();
  });
  it("uses the authenticated tenant and the current safe operator projection", async () => {
    const result = await request("Bearer test");
    expect(result.status).toBe(200); expect(result.cache).toBe("no-store, private");
    expect(result.body).toEqual({ actor: { instance: "infotec", userId: 7, role: "ADMIN", name: "Admin atual", accessExpiresAt: null } });
    expect(mocks.query).toHaveBeenCalledWith("infotec", "SELECT CODIGO,NOME,NIVEL,ATIVO FROM operadores WHERE CODIGO=? LIMIT 1", [7]);
  });
  it("keeps the CRM login time on the independent cookie and rejects expired or revoked accounts", async () => {
    mocks.session.mockResolvedValue({ instance: "infotec", userId: 7, role: "ADMIN", auth_time: 1000, iat: 2000 });
    expect((await request("Bearer test")).body.actor.auth_time).toBe(1000);
    vi.mocked(getOperatorAccess).mockResolvedValueOnce({ expiresAt: null, canChangePassword: false, revokedThrough: 1000 });
    expect((await request("Bearer test")).status).toBe(401);
    vi.mocked(getOperatorAccess).mockResolvedValueOnce({ expiresAt: Date.now(), canChangePassword: false, revokedThrough: 0 });
    expect((await request("Bearer test")).status).toBe(401);
  });
  it("rejects administrators of another tenant without reading its CRM", async () => {
    mocks.session.mockResolvedValue({ instance: "other", userId: 7, role: "ADMIN" });
    expect((await request("Bearer test")).status).toBe(403); expect(mocks.query).not.toHaveBeenCalled();
  });
  it.each([{ ATIVO: "NAO", NIVEL: "ADMIN" }, { ATIVO: "SIM", NIVEL: "OPERADOR" }])("rejects stale ADMIN claims when current operator is $ATIVO/$NIVEL", async state => {
    mocks.query.mockResolvedValue([{ CODIGO: 7, NOME: "Antigo admin", ...state }]);
    expect((await request("Bearer test")).status).toBe(403);
  });
  it("rejects deleted operators", async () => {
    mocks.query.mockResolvedValue([]); expect((await request("Bearer test")).status).toBe(403);
  });
});
