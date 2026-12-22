import jwt from "jsonwebtoken";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import instancesService from "../src/services/instances.service";
import { getOperatorAccess } from "../src/services/operator-access.service";
import { CatalogError } from "../src/services/crm-catalogs/contract";

vi.mock("../src/services/operator-access.service", () => ({ getOperatorAccess: vi.fn() }));
const access = { canChangePassword: true, expiresAt: null, revokedThrough: 0 };

process.env.JWT_SECRET_KEY = "test-jwt-secret-with-sufficient-entropy";
process.env.REFRESH_TOKEN_PEPPER = "test-refresh-pepper-with-sufficient-entropy";
process.env.AUTH_REFRESH_ENABLED = "true";
process.env.ACCESS_TOKEN_TTL = "15m";
process.env.REFRESH_TOKEN_IDLE_DAYS = "30";

interface StoredSession {
  session_id: string;
  user_id: number;
  current_token_hash: string;
  previous_token_hash: string | null;
  previous_valid_until: string | null;
  expires_at: string;
  revoked_at: string | null;
  auth_time: number;
}

const baseUser = {
  CODIGO: 42,
  LOGIN: "operator",
  SENHA: "secret",
  ASTERISK_SENHA: "phone",
  SENHAEMAILOPERADOR: "mail",
  SIP_KEY: "sip-key",
  API_KEY: "api-key",
  CRM_REVOGADO_ATE: 123,
  SETOR: 7,
  NIVEL: "ADMIN",
  NOME: "Operator",
  ATIVO: "SIM",
};

let authService: typeof import("../src/services/auth.service").default;
let session: StoredSession | undefined;
let user = { ...baseUser };

beforeAll(async () => {
  authService = (await import("../src/services/auth.service")).default;
});

beforeEach(() => {
  session = undefined;
  user = { ...baseUser };
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.mocked(getOperatorAccess).mockReset().mockResolvedValue(access);
  vi.spyOn(instancesService, "executeQuery").mockImplementation(
    (async (_instance: string, query: string, parameters: unknown[]) => {
      if (query.includes("SELECT * FROM operadores WHERE LOGIN")) return [user];
      if (query.includes("SELECT * FROM operadores WHERE CODIGO")) return [user];
      if (query.includes("CREATE TABLE") || query.includes("DELETE FROM auth_refresh_sessions")) return {};
      if (query.includes("INSERT INTO auth_refresh_sessions")) {
        session = {
          session_id: String(parameters[0]),
          user_id: Number(parameters[1]),
          current_token_hash: String(parameters[2]),
          previous_token_hash: null,
          previous_valid_until: null,
          expires_at: String(parameters[3]),
          revoked_at: null,
          auth_time: Number(parameters[5]),
        };
        return { affectedRows: 1 };
      }
      if (query.includes("SELECT session_id")) return session ? [session] : [];
      if (query.includes("SET previous_token_hash = current_token_hash")) {
        if (!session || session.revoked_at) return { affectedRows: 0 };
        const expectedHash = String(parameters[5]);
        const expectsPrevious = query.includes("AND previous_token_hash = ?");
        const expectedMatches = expectsPrevious
          ? session.previous_token_hash === expectedHash
          : session.current_token_hash === expectedHash;
        if (!expectedMatches) return { affectedRows: 0 };
        session.previous_token_hash = session.current_token_hash;
        session.current_token_hash = String(parameters[0]);
        session.previous_valid_until = String(parameters[1]);
        session.expires_at = String(parameters[2]);
        return { affectedRows: 1 };
      }
      if (query.includes("SET revoked_at = CURRENT_TIMESTAMP")) {
        if (session) session.revoked_at = new Date().toISOString();
        return { affectedRows: session ? 1 : 0 };
      }
      throw new Error(`Unexpected query in test: ${query}`);
    }) as typeof instancesService.executeQuery,
  );
});

describe("refresh authentication", () => {
  it("explains the missing sector before issuing an unusable session", async () => {
    user = { ...baseUser, SETOR: null as unknown as number };
    await expect(authService.login("tenant-a", "operator", "secret")).rejects.toThrow(/setor de atendimento/);
    expect(session).toBeUndefined();
  });

  it("enforces a shortened deadline at the boundary, while allowing presence cleanup", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-02T02:59:59Z"));
    const login = await authService.login("tenant-a", "operator", "secret");
    expect(login).toMatchObject({ accessExpiresAt: null, canChangePassword: true });
    const expiresAt = Date.now() + 1000;
    vi.mocked(getOperatorAccess).mockResolvedValue({ ...access, expiresAt, canChangePassword: false });
    expect(await authService.recoverSessionData(login.token)).toMatchObject({ accessExpiresAt: expiresAt, canChangePassword: false });
    const refreshed = await authService.refresh("tenant-a", login.refreshToken!);
    expect(jwt.decode(refreshed.token)).toMatchObject({ exp: expiresAt / 1000, accessExpiresAt: expiresAt, canChangePassword: false });
    for (const response of [login.user, refreshed.user, await authService.recoverSessionUser(login.token)]) {
      for (const key of ["SENHA", "ASTERISK_SENHA", "SENHAEMAILOPERADOR", "SIP_KEY", "API_KEY", "CRM_REVOGADO_ATE"])
        expect(response).not.toHaveProperty(key);
    }
    vi.setSystemTime(expiresAt);
    const expired = { code: "CRM_ACCESS_EXPIRED" };
    await expect(authService.login("tenant-a", "operator", "secret")).rejects.toMatchObject(expired);
    await expect(authService.recoverSessionUser(login.token)).rejects.toMatchObject(expired);
    await expect(authService.recoverSessionData(refreshed.token)).rejects.toMatchObject(expired);
    await expect(authService.refresh("tenant-a", refreshed.refreshToken!)).rejects.toMatchObject(expired);
    await authService.revokeUserSessions("tenant-a", 42);
    await expect(authService.refresh("tenant-a", refreshed.refreshToken!)).rejects.toMatchObject(expired);
    await expect(authService.refresh("tenant-a", refreshed.refreshToken! + "x")).rejects.toThrow("invalid refresh token");
    await expect(authService.recoverSessionDataForPresenceCleanup(refreshed.token)).resolves.toMatchObject({ userId: 42 });
  });

  it("allows renewal after the deadline was extended before expiry", async () => {
    vi.useFakeTimers();
    const expiresAt = Math.floor(Date.now() / 1000) * 1000 + 10_000;
    vi.mocked(getOperatorAccess).mockResolvedValue({ ...access, expiresAt });
    const login = await authService.login("tenant-a", "operator", "secret");
    vi.mocked(getOperatorAccess).mockResolvedValue(access);
    vi.setSystemTime(expiresAt);
    await expect(authService.recoverSessionData(login.token)).rejects.toThrow("access token expired");
    await expect(authService.refresh("tenant-a", login.refreshToken!)).resolves.toMatchObject({ accessExpiresAt: null });
  });

  it("rejects even rotated sessions and legacy tokens after a renewal or password change", async () => {
    vi.useFakeTimers();
    const login = await authService.login("tenant-a", "operator", "secret");
    const legacy = jwt.sign({ instance: "tenant-a", userId: 42, sectorId: 7, role: "ADMIN", name: "Operator" },
      process.env.JWT_SECRET_KEY!, { expiresIn: "7d" });
    const revokedThrough = Math.floor(Date.now() / 1000);
    vi.advanceTimersByTime(2000);
    const rotated = await authService.refresh("tenant-a", login.refreshToken!);
    vi.mocked(getOperatorAccess).mockResolvedValue({ ...access, revokedThrough });
    for (const token of [legacy, login.token, rotated.token]) {
      await expect(authService.recoverSessionData(token)).rejects.toMatchObject({ code: "CRM_ACCESS_REVOKED" });
    }
    await expect(authService.refresh("tenant-a", rotated.refreshToken!)).rejects.toMatchObject({ code: "CRM_ACCESS_REVOKED" });
    const next = await authService.login("tenant-a", "operator", "secret");
    await expect(authService.recoverSessionData(next.token)).resolves.toMatchObject({ userId: 42 });
  });

  it("rechecks credentials in the next second instead of backdating or rejecting a fresh login", async () => {
    vi.useFakeTimers();
    const revokedThrough = Math.floor(Date.now() / 1000);
    vi.mocked(getOperatorAccess).mockResolvedValue({ ...access, revokedThrough });
    const login = authService.login("tenant-a", "operator", "secret");
    await vi.advanceTimersByTimeAsync(1001);
    const session = await authService.recoverSessionData((await login).token);
    expect(session.auth_time).toBe(revokedThrough + 1);
    expect(vi.mocked(instancesService.executeQuery).mock.calls.filter(call => call[1].includes("WHERE LOGIN"))).toHaveLength(2);
  });

  it("treats a deactivated or missing account as revoked", async () => {
    const login = await authService.login("tenant-a", "operator", "secret");
    for (const status of [403, 404]) {
      vi.mocked(getOperatorAccess).mockRejectedValueOnce(new CatalogError(status, "disabled", "disabled"));
      await expect(authService.recoverSessionData(login.token)).rejects.toMatchObject({ code: "CRM_ACCESS_REVOKED" });
    }
  });
	it("uses a refresh-session schema compatible with legacy MySQL timestamp rules", async () => {
		await authService.login("tenant-legacy-mysql", "operator", "secret");

		const queries = vi.mocked(instancesService.executeQuery).mock.calls.map((call) => call[1]);
		const createTable = queries.find((query) => query.includes("CREATE TABLE"));
		const insertSession = queries.find((query) => query.includes("INSERT INTO auth_refresh_sessions"));

		expect(createTable).toContain("created_at DATETIME NOT NULL");
		expect(createTable).toContain("last_used_at DATETIME NOT NULL");
		expect(createTable).not.toContain("TIMESTAMP");
		expect(insertSession).toContain("created_at, last_used_at");
		expect(insertSession).toContain("FROM_UNIXTIME(?), NOW()");
	});

  it("issues a short access token and rotates the refresh token with sliding expiry", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const login = await authService.login("tenant-a", "operator", "secret", "browser-a");
    expect(login.refreshToken).toMatch(/^[0-9a-f-]{36}\.[A-Za-z0-9_-]+$/i);
    expect(jwt.decode(login.token)).toMatchObject({
      instance: "tenant-a",
      userId: 42,
      sid: login.refreshToken!.split(".")[0],
      typ: "access",
      auth_time: Date.parse("2026-01-01T00:00:00Z") / 1000,
    });

    const firstExpiry = new Date(session!.expires_at).getTime();
    vi.setSystemTime(new Date("2026-01-30T00:00:00Z"));
    const refreshed = await authService.refresh("tenant-a", login.refreshToken!, "browser-a");
    expect(refreshed.refreshToken).not.toBe(login.refreshToken);
    expect(jwt.decode(refreshed.token)).toMatchObject({ auth_time: Date.parse("2026-01-01T00:00:00Z") / 1000 });
    expect(session!.previous_token_hash).not.toBeNull();
    expect(new Date(session!.expires_at).getTime()).toBeGreaterThan(firstExpiry + 28 * 24 * 60 * 60 * 1000);
  });

  it("allows one immediate recovery with the previous token", async () => {
    const login = await authService.login("tenant-a", "operator", "secret");
    const firstRefresh = await authService.refresh("tenant-a", login.refreshToken!);
    const recovered = await authService.refresh("tenant-a", login.refreshToken!);
    expect(recovered.refreshToken).not.toBe(firstRefresh.refreshToken);
    expect(session!.revoked_at).toBeNull();
  });

  it("revokes a session when an old refresh token is replayed after the grace window", async () => {
    const login = await authService.login("tenant-a", "operator", "secret");
    await authService.refresh("tenant-a", login.refreshToken!);
    session!.previous_valid_until = new Date(Date.now() - 1_000).toISOString();

    await expect(authService.refresh("tenant-a", login.refreshToken!)).rejects.toThrow(
      "refresh token replay detected",
    );
    expect(session!.revoked_at).not.toBeNull();
  });

  it("keeps accepting a valid seven-day legacy token during rollout", async () => {
    const legacyToken = jwt.sign(
      { instance: "tenant-a", userId: 42, sectorId: 7, role: "ADMIN", name: "Operator" },
      process.env.JWT_SECRET_KEY!,
      { expiresIn: "7d" },
    );
    await expect(authService.recoverSessionData(legacyToken)).resolves.toMatchObject({ userId: 42 });
  });

  it("rejects inactive operators during login", async () => {
    user.ATIVO = "NAO";
    await expect(authService.login("tenant-a", "operator", "secret")).rejects.toThrow(
      "invalid login or password",
    );
  });
});
