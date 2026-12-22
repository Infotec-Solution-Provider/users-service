import "express-async-errors";
import express from "express";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const bridge = vi.hoisted(() => ({ executeQuery: vi.fn(), revokeUserSessions: vi.fn(), role: "ADMIN" }));
vi.mock("../src/services/access-notification.service", () => ({ notifyOperatorAccessChanged: vi.fn() }));
vi.mock("../src/services/instances.service", () => ({ default: bridge }));
vi.mock("../src/services/auth.service", () => ({ default: {
  recoverSessionData: async (token: string) => ({ instance: Buffer.from(token, "base64url").toString("utf8"), userId: 7, sectorId: 1, role: bridge.role, name: "Fixture operator" }),
  revokeUserSessions: bridge.revokeUserSessions,
} }));

const fixtureUser = {
  CODIGO: 6, NOME: "Fixture operator", NIVEL: "ADMIN", ATIVO: "SIM", SETOR: 1,
  SENHA: "fixture-password", ASTERISK_SENHA: "fixture-sip-password", SENHAEMAILOPERADOR: "fixture-mail-password",
  SIP_KEY: "fixture-sip-key", APIKEY: "fixture-api-key", token: "fixture-token", LOGIN: "fixture-login",
};
let columns: unknown;
let server: ReturnType<express.Express["listen"]> | undefined;
let service: typeof import("../src/services/users.service").default;
let controller: typeof import("../src/controllers/users.controller").default;

beforeEach(async () => {
  vi.resetModules();
  bridge.executeQuery.mockReset();
  bridge.revokeUserSessions.mockReset();
  bridge.role = "ADMIN";
  columns = [];
  bridge.executeQuery.mockImplementation(async (_instance: string, sql: string) => {
    if (sql.includes("information_schema.COLUMNS")) return columns;
    if (/count\(/i.test(sql)) return [{ count: 1 }];
    return [{ ...fixtureUser }];
  });
  service = (await import("../src/services/users.service")).default;
  controller = (await import("../src/controllers/users.controller")).default;
});
afterEach(async () => {
  if (server) await new Promise<void>((resolve, reject) => server!.close(error => error ? reject(error) : resolve()));
  server = undefined;
});
async function get(path: string, instance = "odim", options: RequestInit = {}) {
  if (!server) {
    const app = express();
    app.use(express.json());
    app.use("/api", controller.router);
    app.use((error: Error & { status?: number }, _req: express.Request, res: express.Response, _next: express.NextFunction) => res.status(error.status || 500).json({ message: error.message }));
    server = app.listen(0);
  }
  return fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api${path}`, { ...options, headers: { Authorization: `Bearer ${Buffer.from(instance, "utf8").toString("base64url")}`, "Content-Type": "application/json" } });
}
const directorySql = () => bridge.executeQuery.mock.calls.filter(call => !String(call[1]).includes("information_schema.COLUMNS"));

describe("Odim directory SQL compatibility", () => {
  it("omits only the absent visibility filter and preserves active/sector filters in count and data", async () => {
    await service.getUsers("odim", { ATIVO: "SIM", SETOR: "1" } as never);
    expect(bridge.executeQuery.mock.calls[0]?.[0]).toBe("odim");
    expect(bridge.executeQuery.mock.calls[0]?.[2]).toEqual(["operadores", "DESATIVAR_EXIBICAO_WHATS"]);
    expect(directorySql()).toHaveLength(2);
    for (const [, sql, parameters] of directorySql()) {
      expect(sql).not.toContain("DESATIVAR_EXIBICAO_WHATS");
      expect(sql).toContain("`ATIVO` = ?"); expect(parameters).toContain("SIM");
      expect(sql).toContain("`SETOR` = ?"); expect(parameters).toContain(1);
      expect(sql).toMatch(/^select /i);
    }
  });
  it("preserves WHERE visibility=false in both queries when Odim has the column", async () => {
    columns = [{ COLUMN_NAME: "DESATIVAR_EXIBICAO_WHATS" }];
    await service.getUsers("odim", {});
    for (const [, sql, parameters] of directorySql()) {
      expect(sql).toContain("`DESATIVAR_EXIBICAO_WHATS` = ?"); expect(parameters).toContain(false);
    }
  });
  it("does not let Odim's missing capability remove the filter for another tenant", async () => {
    await service.getUsers("odim", {});
    await service.getUsers("tenant-other", {});
    const other = bridge.executeQuery.mock.calls.filter(call => call[0] === "tenant-other");
    expect(other).toHaveLength(2);
    expect(other.every(call => String(call[1]).includes("DESATIVAR_EXIBICAO_WHATS"))).toBe(true);
    expect(other.some(call => String(call[1]).includes("information_schema"))).toBe(false);
  });
  it("fails closed before directory queries on unavailable or malformed metadata", async () => {
    for (const response of [undefined, {}, [{}], [{ COLUMN_NAME: "other" }]]) {
      columns = response;
      await expect(service.getUsers("odim", {})).rejects.toThrow("could not verify user directory schema");
    }
    expect(directorySql()).toHaveLength(0);
    expect(bridge.executeQuery).toHaveBeenCalledTimes(4);
  });
});

describe("Odim directory capability cache", () => {
  it("shares concurrent reads and case aliases, then rechecks after 15 seconds", async () => {
    const { UserDirectoryCapabilities } = await import("../src/services/user-directory-capabilities");
    let now = 0;
    let resolve!: (value: unknown) => void;
    const query = vi.fn(() => new Promise<unknown>(done => { resolve = done; }));
    const capabilities = new UserDirectoryCapabilities(query, () => now);
    const first = capabilities.requiresVisibilityFilter("odim");
    const alias = capabilities.requiresVisibilityFilter("ODIM");
    expect(query).toHaveBeenCalledTimes(1);
    resolve([]);
    expect(await Promise.all([first, alias])).toEqual([false, false]);
    expect(await capabilities.requiresVisibilityFilter("Odim")).toBe(false);
    expect(await capabilities.requiresVisibilityFilter(" ODIM ")).toBe(false);
    for (const alias of ["ódim", "ｏｄｉｍ", "o\u200ddim"]) expect(await capabilities.requiresVisibilityFilter(alias)).toBe(false);
    expect(await capabilities.requiresVisibilityFilter("tenant-other")).toBe(true);
    for (const other of ["ødim", "ođim", "odım"]) expect(await capabilities.requiresVisibilityFilter(other)).toBe(true);
    expect(query).toHaveBeenCalledTimes(1);
    now = 15_000;
    query.mockResolvedValueOnce([{ COLUMN_NAME: "DESATIVAR_EXIBICAO_WHATS" }]);
    expect(await capabilities.requiresVisibilityFilter("odim")).toBe(true);
    expect(query).toHaveBeenCalledTimes(2);
    expect(query.mock.calls[0]?.[0]).toBe("odim");
  });
  it("does not cache SQL failures or fall back to an unfiltered directory", async () => {
    const { UserDirectoryCapabilities } = await import("../src/services/user-directory-capabilities");
    const query = vi.fn().mockRejectedValueOnce(new Error("fixture private database detail")).mockResolvedValueOnce([]);
    const capabilities = new UserDirectoryCapabilities(query);
    await expect(capabilities.requiresVisibilityFilter("odim")).rejects.toThrow("could not verify user directory schema");
    expect(await capabilities.requiresVisibilityFilter("odim")).toBe(false);
    expect(query).toHaveBeenCalledTimes(2);
  });
});

describe("Odim HTTP directory secret redaction", () => {
  it("exposes hidden rows only for the explicit administrative list request", async () => {
    columns = [{ COLUMN_NAME: "DESATIVAR_EXIBICAO_WHATS" }];
    expect((await get("/users?includeHidden=true")).status).toBe(200);
    expect(directorySql()).toHaveLength(2);
    expect(directorySql().every(([, sql]) => !sql.includes("DESATIVAR_EXIBICAO_WHATS"))).toBe(true);
    bridge.executeQuery.mockClear();
    bridge.role = "ATIVO";
    expect((await get("/users?includeHidden=true")).status).toBe(403);
    expect(bridge.executeQuery).not.toHaveBeenCalled();
    expect((await get("/users")).status).toBe(200);
    expect(directorySql().every(([, sql]) => sql.includes("DESATIVAR_EXIBICAO_WHATS"))).toBe(true);
  });

  it("returns only the status of an operator's SIP secrets", async () => {
    bridge.executeQuery.mockResolvedValue([{
      COD_CONFIG_SIP: 1, COD_OPERADOR: 6, RAMAL_SIP: "0123", SENHA_SIP: "fixture-password", CFG_CONFIG_SIP: "fixture-config",
    }]);
    for (const path of ["/users/6/sip-config", "/sip-configs"]) {
      const result = await get(path);
      expect(result.status).toBe(200);
      const body = await result.json() as { data: Record<string, unknown> | Record<string, unknown>[] };
      const sip = Array.isArray(body.data) ? body.data[0] : body.data;
      expect(sip).toMatchObject({ RAMAL_SIP: "0123", hasPassword: true, hasConfiguration: true });
      expect(sip).not.toHaveProperty("SENHA_SIP");
      expect(sip).not.toHaveProperty("CFG_CONFIG_SIP");
    }
  });
  it.each(["odim", "ODIM", "Odim", "odim ", " ODIM ", "ódim", "ｏｄｉｍ", "o\u200ddim"])("redacts list and individual directory responses for %s", async instance => {
    const list = await get("/users", instance);
    expect(list.status).toBe(200);
    const listed = (await list.json() as { data: Record<string, unknown>[] }).data[0]!;
    const individual = await get("/users/6", instance);
    expect(individual.status).toBe(200);
    const record = (await individual.json() as { data: Record<string, unknown> }).data;
    for (const user of [listed, record]) {
      expect(user.CODIGO).toBe(6); expect(user.LOGIN).toBe("fixture-login"); expect(user.ATIVO).toBe("SIM");
      expect(user.SENHA).toBe("__INPULSE_ODIM_PASSWORD_UNCHANGED__");
      for (const key of ["ASTERISK_SENHA", "SENHAEMAILOPERADOR", "SIP_KEY", "APIKEY", "token"]) expect(user).not.toHaveProperty(key);
    }
    expect(fixtureUser.SENHA).toBe("fixture-password");
  });
  it.each(["tenant-other", "ødim", "ođim", "odım"])("keeps existing directory fields for distinct tenant %s", async instance => {
    const visible = { CODIGO: 6, NOME: "Fixture operator", NIVEL: "ADMIN", ATIVO: "SIM", SETOR: 1, LOGIN: "fixture-login" };
    const list = await get("/users", instance);
    expect((await list.json() as { data: unknown[] }).data[0]).toEqual(visible);
    const individual = await get("/users/6", instance);
    expect((await individual.json() as { data: unknown }).data).toEqual(visible);
  });
});

describe("Odim legacy edit form password round-trip", () => {
  const unchanged = "__INPULSE_ODIM_PASSWORD_UNCHANGED__";
  it.each(["odim", "ODIM ", "ódim", "ｏｄｉｍ", "o\u200ddim"])("edits %s from a redacted draft without writing or revoking the password", async instance => {
    const listed = (await (await get("/users", instance)).json() as { data: Record<string, unknown>[] }).data[0]!;
    bridge.executeQuery.mockClear();
    const draft = { NOME: "Edited fixture name", LOGIN: listed.LOGIN, NIVEL: listed.NIVEL, ATIVO: listed.ATIVO, SENHA: listed.SENHA };
    const response = await get("/users/6", instance, { method: "PATCH", body: JSON.stringify(draft) });
    expect(response.status).toBe(200);
    const writes = bridge.executeQuery.mock.calls.filter(call => /^UPDATE /i.test(String(call[1])));
    expect(writes).toHaveLength(1); expect(writes[0]?.[1]).toContain("NOME = ?");
    expect(writes[0]?.[1]).not.toContain("SENHA"); expect(writes[0]?.[2]).not.toContain(unchanged);
    expect(writes[0]?.[2]).toContain("Edited fixture name");
    expect(bridge.revokeUserSessions).not.toHaveBeenCalled();
    expect(JSON.stringify(await response.json())).not.toContain("fixture-password");
    expect(draft.SENHA).toBe(unchanged);
  });
  it("treats a placeholder-only edit as a no-op", async () => {
    const response = await get("/users/6", "ODIM", { method: "PATCH", body: JSON.stringify({ SENHA: unchanged }) });
    expect(response.status).toBe(200);
    expect(bridge.executeQuery.mock.calls.map(call => call[1])).toEqual(["SELECT * FROM operadores WHERE CODIGO = ?"]);
    expect((await response.json()).data.SENHA).toBe(unchanged);
    expect(bridge.revokeUserSessions).not.toHaveBeenCalled();
  });
  it.each([["odim", "SENHA"], ["ODIM ", "senha"], ["ódim", "SENHA"], ["ｏｄｉｍ", "SENHA"], ["o\u200ddim", "SENHA"]])("rejects %s reserved %s on creation before SQL", async (instance, key) => {
    const response = await get("/users", instance, { method: "POST", body: JSON.stringify({ LOGIN: "fixture-new", [key]: unchanged }) });
    expect(response.status).toBe(400); expect(bridge.executeQuery).not.toHaveBeenCalled();
  });
  it.each(["SENHA", "senha"])("requires the profile flow to change the administrator's own %s", async key => {
    const response = await get("/users/7", "odim", { method: "PATCH", body: JSON.stringify({ [key]: "new" }) });
    expect(response.status).toBe(403);
    expect(bridge.executeQuery).not.toHaveBeenCalled();
  });
  it("still writes an explicit new password for another operator and revokes sessions", async () => {
    const response = await get("/users/6", "odim", { method: "PATCH", body: JSON.stringify({ SENHA: "fixture-new-password" }) });
    expect(response.status).toBe(200);
    expect(bridge.executeQuery.mock.calls[0]?.[1]).toContain("SENHA = ?");
    expect(bridge.executeQuery.mock.calls[0]?.[2]).toEqual(["fixture-new-password", 6]);
    expect(bridge.revokeUserSessions).toHaveBeenCalledWith("odim", 6);
  });
  it("also revokes sessions for a case alias of an explicit Odim password update", async () => {
    const response = await get("/users/6", "odim", { method: "PATCH", body: JSON.stringify({ senha: "fixture-new-password" }) });
    expect(response.status).toBe(200);
    expect(bridge.executeQuery.mock.calls[0]?.[1]).toContain("senha = ?");
    expect(bridge.revokeUserSessions).toHaveBeenCalledWith("odim", 6);
  });
  it("keeps another tenant's existing password update semantics", async () => {
    const response = await get("/users/6", "tenant-other", { method: "PATCH", body: JSON.stringify({ SENHA: unchanged }) });
    expect(response.status).toBe(200);
    expect(bridge.executeQuery.mock.calls[0]?.[2]).toEqual([unchanged, 6]);
    expect(bridge.revokeUserSessions).toHaveBeenCalledWith("tenant-other", 6);
  });
});
