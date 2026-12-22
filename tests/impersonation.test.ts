import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import jwt from "jsonwebtoken";
import instancesService from "../src/services/instances.service";
import { getOperatorAccess } from "../src/services/operator-access.service";

vi.mock("../src/services/operator-access.service", () => ({ getOperatorAccess: vi.fn() }));
const access = { canChangePassword: true, expiresAt: null, revokedThrough: 0 };

process.env.JWT_SECRET_KEY = "test-impersonation-secret";
process.env.AUTH_REFRESH_ENABLED = "false";

const actor = { CODIGO: 1, SETOR: 1, NIVEL: "ADMIN", NOME: "Admin", ATIVO: "SIM" };
const target = { CODIGO: 2, SETOR: 2, NIVEL: "ATIVO", NOME: "Operator", ATIVO: "SIM" };
let auth: typeof import("../src/services/auth.service").default;
let row: { id: string; actor: number; user: number; hash: string; redeemed: boolean; revoked: boolean } | undefined;
let admin = { ...actor };
let operator = { ...target };

beforeAll(async () => { auth = (await import("../src/services/auth.service")).default; });
beforeEach(() => {
  row = undefined; admin = { ...actor }; operator = { ...target };
  vi.restoreAllMocks();
  vi.mocked(getOperatorAccess).mockReset().mockResolvedValue(access);
  vi.spyOn(instancesService, "executeQuery").mockImplementation((async (_instance, sql, args: unknown[]) => {
    if (sql.includes("SELECT * FROM operadores")) return [Number(args[0]) === 1 ? admin : operator];
    if (sql.includes("CREATE TABLE")) return {};
    if (sql.includes("INSERT INTO auth_impersonation")) {
      row = { id: String(args[0]), actor: Number(args[1]), user: Number(args[2]), hash: String(args[3]), redeemed: false, revoked: false };
      return { affectedRows: 1 };
    }
    if (sql.includes("SELECT actor_id")) {
      return row && !row.revoked && row.id === args[0] && row.hash === args[1] && Number(row.redeemed) === args[2]
        ? [{ actor_id: row.actor, user_id: row.user, auth_time: Math.floor(Date.now() / 1000) }] : [];
    }
    if (sql.includes("SET redeemed = 1")) {
      if (!row || row.redeemed || row.hash !== args[2]) return { affectedRows: 0 };
      row.hash = String(args[0]); row.redeemed = true; return { affectedRows: 1 };
    }
    if (sql.includes("SET revoked_at = NOW()")) {
      if (!row || row.hash !== args[1]) return { affectedRows: 0 };
      row.revoked = true; return { affectedRows: 1 };
    }
    throw new Error(`Unexpected query: ${sql}`);
  }) as typeof instancesService.executeQuery);
});

const session = { instance: "tenant", userId: 1, sectorId: 1, role: "ADMIN", name: "Admin" };

describe("impersonation", () => {
  it.each([1, 2])("respects the earlier expiry and revocation of user %i throughout impersonation", async id => {
    let expiresAt = Date.now() - 1;
    let revokedThrough = 0;
    vi.mocked(getOperatorAccess).mockImplementation(async (_, userId) =>
      userId === id ? { ...access, expiresAt, revokedThrough } : access);
    await expect(auth.startImpersonation(session, 2)).rejects.toMatchObject({ code: "CRM_ACCESS_EXPIRED" });
    expiresAt = Date.now() + 40_000;
    const handoff = await auth.startImpersonation(session, 2);
    const result = await auth.useImpersonation("tenant", handoff, true);
    expect(result).toMatchObject({ accessExpiresAt: expiresAt, canChangePassword: false });
    revokedThrough = Math.floor(Date.now() / 1000);
    await expect(auth.recoverSessionData(result.token)).rejects.toMatchObject({ code: "CRM_ACCESS_REVOKED" });
    await expect(auth.useImpersonation("tenant", result.credential, false)).rejects.toMatchObject({ code: "CRM_ACCESS_REVOKED" });
  });
  it("redeems once, issues target identity, refreshes and revokes independently", async () => {
    const handoff = await auth.startImpersonation(session, 2);
    const insert = vi.mocked(instancesService.executeQuery).mock.calls.find((call) => call[1].includes("INSERT INTO auth_impersonation"));
    expect(insert?.[1]).toContain("DATE_ADD(NOW(), INTERVAL 1 HOUR)");
    const result = await auth.useImpersonation("tenant", handoff, true);
    expect(jwt.decode(result.token)).toMatchObject({ userId: 2, role: "ATIVO", impersonatorId: 1 });
    await expect(auth.useImpersonation("tenant", handoff, true)).rejects.toThrow();
    await expect(auth.useImpersonation("tenant", result.credential, false)).resolves.toMatchObject({ user: target });
    await auth.endImpersonation("tenant", result.credential);
    await expect(auth.useImpersonation("tenant", result.credential, false)).rejects.toThrow();
  });

  it("rejects nested, self and no-longer-admin impersonation", async () => {
    await expect(auth.startImpersonation({ ...session, impersonatorId: 9 }, 2)).rejects.toThrow();
    await expect(auth.startImpersonation(session, 1)).rejects.toThrow();
    admin.NIVEL = "ATIVO";
    await expect(auth.startImpersonation(session, 2)).rejects.toThrow();
  });

  it("revalidates administrator on refresh", async () => {
    const handoff = await auth.startImpersonation(session, 2);
    const result = await auth.useImpersonation("tenant", handoff, true);
    admin.NIVEL = "ATIVO";
    await expect(auth.useImpersonation("tenant", result.credential, false)).rejects.toThrow();
  });

  it("rejects inactive targets and altered credentials", async () => {
    operator.ATIVO = "NAO";
    await expect(auth.startImpersonation(session, 2)).rejects.toThrow();
    operator.ATIVO = "SIM";
    const handoff = await auth.startImpersonation(session, 2);
    await expect(auth.useImpersonation("tenant", `${handoff}x`, true)).rejects.toThrow();
    const result = await auth.useImpersonation("tenant", handoff, true);
    operator.ATIVO = "NAO";
    await expect(auth.useImpersonation("tenant", result.credential, false)).rejects.toThrow();
  });
});
