import "dotenv/config";
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { UnauthenticatedError } from "@rgranatodutra/http-errors";
import { User } from "@in.pulse-crm/sdk";
import jwt, { JwtPayload, SignOptions } from "jsonwebtoken";
import instancesService from "./instances.service";
import { requireInfotecHomologEpoch } from "./infotec-homolog-auth-cutover";
import { OperatorAccessError, resolveSessionAccess, SessionAccess } from "./session-access";

const LEGACY_ACCESS_TOKEN_MAX_AGE_SECONDS = 7 * 24 * 60 * 60;
const PREVIOUS_TOKEN_GRACE_SECONDS = 10;

export interface SessionData extends JwtPayload, Partial<SessionAccess> {
	instance: string;
	userId: number;
	sectorId: number;
	role: string;
	name: string;
	sid?: string;
	typ?: "access";
	impersonatorId?: number;
	auth_time?: number;
}

interface RefreshSessionRow {
	session_id: string;
	user_id: number;
	current_token_hash: string;
	previous_token_hash: string | null;
	previous_valid_until: Date | string | null;
	expires_at: Date | string;
	revoked_at: Date | string | null;
	auth_time: number | string | null;
}

interface MutationResult {
	affectedRows?: number;
}

export interface AuthenticationResult extends SessionAccess {
	token: string;
	user: User;
	refreshToken?: string;
}

function publicUser(user: User): User {
	const result = { ...user } as User & Record<string, unknown>;
	for (const key of Object.keys(result)) {
		if (/senha|passwd|password|secret|token|sip_?key|api_?key|crm_revogado_ate/i.test(key)) delete result[key];
	}
	return result;
}

function requireEnvironmentSecret(name: string): string {
	const value = process.env[name]?.trim();
	if (!value) throw new Error(`${name} must be configured`);
	return value;
}

function parsePositiveInteger(value: string | undefined, fallback: number): number {
	const parsed = Number(value);
	return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function formatMysqlDate(value: Date): string {
	return value.toISOString().slice(0, 19).replace("T", " ");
}

function isDateAfterNow(value: Date | string | null): boolean {
	if (!value) return false;
	return new Date(value).getTime() > Date.now();
}

class AuthService {
	private readonly secretKey = requireEnvironmentSecret("JWT_SECRET_KEY");
	private readonly refreshEnabled = process.env["AUTH_REFRESH_ENABLED"]?.toLowerCase() === "true";
	private readonly refreshPepper = this.refreshEnabled
		? requireEnvironmentSecret("REFRESH_TOKEN_PEPPER")
		: "refresh-disabled";
	private readonly accessTokenTtl = process.env["ACCESS_TOKEN_TTL"] || (this.refreshEnabled ? "15m" : "7d");
	private readonly refreshIdleDays = parsePositiveInteger(process.env["REFRESH_TOKEN_IDLE_DAYS"], 30);
	private readonly ensuredRefreshTables = new Set<string>();
	private readonly ensuredImpersonationTables = new Set<string>();

	private async ensureImpersonationTable(instance: string): Promise<void> {
		if (this.ensuredImpersonationTables.has(instance)) return;
		await instancesService.executeQuery(instance, `CREATE TABLE IF NOT EXISTS auth_impersonation_sessions (
			session_id CHAR(36) NOT NULL PRIMARY KEY, actor_id INT NOT NULL, user_id INT NOT NULL,
			secret_hash CHAR(64) NOT NULL, redeemed TINYINT NOT NULL DEFAULT 0,
			expires_at DATETIME NOT NULL, revoked_at DATETIME NULL, created_at DATETIME NOT NULL,
			KEY idx_impersonation_expiry (expires_at)
		) ENGINE=InnoDB`, []);
		this.ensuredImpersonationTables.add(instance);
	}

	public async startImpersonation(session: SessionData, userId: number): Promise<string> {
		if (session.impersonatorId || session.userId === userId || !Number.isSafeInteger(userId) || userId <= 0)
			throw new UnauthenticatedError("invalid impersonation request");
		const actor = await this.findImpersonationUser(session.instance, session.userId);
		if (actor.NIVEL !== "ADMIN") throw new UnauthenticatedError("only admins can impersonate");
		await this.findImpersonationUser(session.instance, userId);
		await resolveSessionAccess(session.instance, session.userId, session.auth_time ?? session.iat);
		await resolveSessionAccess(session.instance, userId, Math.floor(Date.now() / 1000));
		await this.ensureImpersonationTable(session.instance);
		const id = randomUUID();
		const secret = randomBytes(32).toString("base64url");
		await instancesService.executeQuery(session.instance,
			`INSERT INTO auth_impersonation_sessions (session_id, actor_id, user_id, secret_hash, expires_at, created_at)
			 VALUES (?, ?, ?, ?, DATE_ADD(NOW(), INTERVAL 1 HOUR), NOW())`,
			[id, actor.CODIGO, userId, this.impersonationHash(id, secret)]);
		console.info(JSON.stringify({ event: "impersonation_started", instance: session.instance, actorId: actor.CODIGO, userId, sessionId: id }));
		return `${id}.${secret}`;
	}

	public async useImpersonation(instance: string, credential: string, redeem: boolean): Promise<AuthenticationResult & { credential: string }> {
		requireInfotecHomologEpoch(instance);
		const parsed = this.parseRefreshToken(credential);
		await this.ensureImpersonationTable(instance);
		const hash = this.impersonationHash(parsed.sessionId, parsed.secret);
		const rows = await instancesService.executeQuery<Array<{actor_id: number; user_id: number; auth_time: number | string}>>(instance,
			`SELECT actor_id, user_id, UNIX_TIMESTAMP(created_at) AS auth_time FROM auth_impersonation_sessions WHERE session_id = ? AND secret_hash = ?
			 AND redeemed = ? AND revoked_at IS NULL AND expires_at > NOW()
			 AND (redeemed = 1 OR created_at > DATE_SUB(NOW(), INTERVAL 60 SECOND))`, [parsed.sessionId, hash, redeem ? 0 : 1]);
		const row = rows[0];
		if (!row) throw new UnauthenticatedError("invalid impersonation session");
		const actor = await this.findImpersonationUser(instance, row.actor_id);
		if (actor.NIVEL !== "ADMIN") throw new UnauthenticatedError("administrator no longer authorized");
		const user = await this.findImpersonationUser(instance, row.user_id);
		const authenticatedAt = Number(row.auth_time);
		const access = await resolveSessionAccess(instance, user.CODIGO, authenticatedAt, actor.CODIGO);
		let nextCredential = credential;
		if (redeem) {
			const nextSecret = randomBytes(32).toString("base64url");
			const updated = await instancesService.executeQuery<MutationResult>(instance,
				`UPDATE auth_impersonation_sessions SET redeemed = 1, secret_hash = ?
				 WHERE session_id = ? AND secret_hash = ? AND redeemed = 0 AND revoked_at IS NULL AND expires_at > NOW()
				 AND created_at > DATE_SUB(NOW(), INTERVAL 60 SECOND)`,
				[this.impersonationHash(parsed.sessionId, nextSecret), parsed.sessionId, hash]);
			if (updated.affectedRows !== 1) throw new UnauthenticatedError("impersonation already redeemed");
			nextCredential = `${parsed.sessionId}.${nextSecret}`;
		}
		const token = this.generateAccessToken(instance, user, parsed.sessionId, authenticatedAt, access, actor.CODIGO);
		return { token, user: publicUser(user), credential: nextCredential, ...access };
	}

	public async endImpersonation(instance: string, credential: string): Promise<void> {
		const parsed = this.parseRefreshToken(credential);
		await this.ensureImpersonationTable(instance);
		const result = await instancesService.executeQuery<MutationResult>(instance,
			`UPDATE auth_impersonation_sessions SET revoked_at = NOW() WHERE session_id = ? AND secret_hash = ? AND revoked_at IS NULL`,
			[parsed.sessionId, this.impersonationHash(parsed.sessionId, parsed.secret)]);
		if (result.affectedRows === 1) console.info(JSON.stringify({ event: "impersonation_ended", instance, sessionId: parsed.sessionId }));
	}

	private impersonationHash(id: string, secret: string): string {
		return createHmac("sha256", this.secretKey).update(`impersonation:${id}.${secret}`).digest("hex");
	}

	private async findImpersonationUser(instance: string, userId: number): Promise<User> {
		const users = await instancesService.executeQuery<User[]>(instance, "SELECT * FROM operadores WHERE CODIGO = ?", [userId]);
		if (!users[0] || users[0].ATIVO !== "SIM") throw new UnauthenticatedError("user doesn't exist or isn't active");
		return users[0];
	}

	public isRefreshEnabled(): boolean {
		return this.refreshEnabled;
	}

	public getRefreshCookieMaxAgeMs(): number {
		return this.refreshIdleDays * 24 * 60 * 60 * 1000;
	}

	public getRefreshCookieName(instance: string): string {
		const tenantHash = createHash("sha256").update(instance.trim().toLowerCase()).digest("hex").slice(0, 16);
		return `inpulse_rt_${tenantHash}`;
	}

	public async login(clientName: string, LOGIN: string, SENHA: string, userAgent?: string): Promise<AuthenticationResult> {
		requireInfotecHomologEpoch(clientName);
		try {
			return await this.authenticate(clientName, LOGIN, SENHA, userAgent);
		} catch (error) {
			if (!(error instanceof OperatorAccessError) || error.code !== "CRM_ACCESS_REVOKED") throw error;
			// A password change and a new login can share the same JWT second. Recheck
			// the actual credentials after it rolls over, never issue a future auth_time.
			await new Promise(resolve => setTimeout(resolve, 1001 - Date.now() % 1000));
			return this.authenticate(clientName, LOGIN, SENHA, userAgent);
		}
	}

	private async authenticate(clientName: string, LOGIN: string, SENHA: string, userAgent?: string): Promise<AuthenticationResult> {
		const authenticatedAt = Math.floor(Date.now() / 1000);
		const FIND_USER_QUERY = `SELECT * FROM operadores WHERE LOGIN = ? AND SENHA = ?`;
		const user = await instancesService
			.executeQuery<Array<User>>(clientName, FIND_USER_QUERY, [LOGIN, SENHA])
			.then((data) => data[0]);

		if (!user || user.ATIVO === "NAO") {
			throw new UnauthenticatedError("invalid login or password");
		}
		if (!Number.isSafeInteger(user.SETOR)) {
			throw new UnauthenticatedError("Peça ao administrador para definir seu setor de atendimento em Organização.");
		}

		const sessionId = randomUUID();
		const access = await resolveSessionAccess(clientName, user.CODIGO, authenticatedAt);
		let refreshToken: string | undefined;
		if (this.refreshEnabled) {
			refreshToken = await this.createRefreshSession(clientName, user, sessionId, authenticatedAt, userAgent);
		}

		return {
			token: this.generateAccessToken(clientName, user, sessionId, authenticatedAt, access),
			user: publicUser(user),
			...access,
			...(refreshToken ? { refreshToken } : {}),
		};
	}

	public async refresh(instance: string, rawRefreshToken: string, userAgent?: string): Promise<AuthenticationResult> {
		requireInfotecHomologEpoch(instance);
		if (!this.refreshEnabled) throw new UnauthenticatedError("refresh sessions are disabled");

		const parsedToken = this.parseRefreshToken(rawRefreshToken);
		await this.ensureRefreshSessionsTable(instance);

		const session = await this.findRefreshSession(instance, parsedToken.sessionId);
		if (!session) throw new UnauthenticatedError("invalid refresh session");

		if (!isDateAfterNow(session.expires_at)) {
			await this.revokeSession(instance, session.session_id);
			throw new UnauthenticatedError("refresh session expired");
		}

		const presentedHash = this.hashRefreshToken(parsedToken.sessionId, parsedToken.secret);
		const isCurrent = this.safeHashEquals(presentedHash, session.current_token_hash);
		const isPrevious = !!session.previous_token_hash && this.safeHashEquals(presentedHash, session.previous_token_hash);

		if (!isCurrent && !isPrevious) throw new UnauthenticatedError("invalid refresh token");
		if (session.revoked_at) {
			// A valid cookie may have been revoked by an administrative decision.
			// Only after proving ownership can we report the reason to the browser.
			await resolveSessionAccess(instance, session.user_id, Number(session.auth_time));
			throw new UnauthenticatedError("invalid refresh session");
		}
		if (isPrevious && !isDateAfterNow(session.previous_valid_until)) {
			await this.revokeSession(instance, session.session_id);
			console.warn(`Refresh token replay detected for session ${session.session_id}`);
			throw new UnauthenticatedError("refresh token replay detected");
		}

		const user = await this.findActiveUser(instance, session.user_id);
		const access = await resolveSessionAccess(instance, user.CODIGO, Number(session.auth_time));
		const nextSecret = randomBytes(32).toString("base64url");
		const nextHash = this.hashRefreshToken(session.session_id, nextSecret);
		const nextExpiry = this.newRefreshExpiry();
		const graceExpiry = new Date(Date.now() + PREVIOUS_TOKEN_GRACE_SECONDS * 1000);
		const expectedHash = isCurrent ? session.current_token_hash : session.previous_token_hash!;
		const expectedColumn = isCurrent ? "current_token_hash" : "previous_token_hash";

		const update = await instancesService.executeQuery<MutationResult>(
			instance,
			`UPDATE auth_refresh_sessions
			 SET previous_token_hash = current_token_hash,
			     current_token_hash = ?,
			     previous_valid_until = ?,
			     expires_at = ?,
			     last_used_at = CURRENT_TIMESTAMP,
			     user_agent_hash = ?
			 WHERE session_id = ? AND revoked_at IS NULL AND ${expectedColumn} = ?`,
			[
				nextHash,
				formatMysqlDate(graceExpiry),
				formatMysqlDate(nextExpiry),
				this.hashUserAgent(userAgent),
				session.session_id,
				expectedHash,
			],
		);

		if (update.affectedRows !== 1) throw new UnauthenticatedError("refresh token was already rotated");

		return {
			token: this.generateAccessToken(instance, user, session.session_id, Number(session.auth_time), access),
			user: publicUser(user),
			...access,
			refreshToken: `${session.session_id}.${nextSecret}`,
		};
	}

	public async logout(instance: string, rawRefreshToken: string | undefined): Promise<void> {
		if (!this.refreshEnabled || !rawRefreshToken) return;

		let parsedToken: { sessionId: string; secret: string };
		try {
			parsedToken = this.parseRefreshToken(rawRefreshToken);
		} catch {
			return;
		}

		await this.ensureRefreshSessionsTable(instance);
		const session = await this.findRefreshSession(instance, parsedToken.sessionId);
		if (!session) return;

		const presentedHash = this.hashRefreshToken(parsedToken.sessionId, parsedToken.secret);
		if (
			this.safeHashEquals(presentedHash, session.current_token_hash) ||
			(!!session.previous_token_hash && this.safeHashEquals(presentedHash, session.previous_token_hash))
		) {
			await this.revokeSession(instance, session.session_id);
		}
	}

	public async revokeUserSessions(instance: string, userId: number): Promise<void> {
		if (!this.refreshEnabled) return;
		await this.ensureRefreshSessionsTable(instance);
		await instancesService.executeQuery(
			instance,
			"UPDATE auth_refresh_sessions SET revoked_at = CURRENT_TIMESTAMP WHERE user_id = ? AND revoked_at IS NULL",
			[userId],
		);
	}

	public async recoverSessionUser(token: string): Promise<User> {
		const decodedToken = await this.recoverSessionData(token);
		return publicUser(await this.findActiveUser(decodedToken.instance, decodedToken.userId));
	}

	public async recoverSessionData(token: string): Promise<SessionData> {
		let session: SessionData;
		try {
			session = this.verifyAccessToken(token);
		} catch (error) {
			if (!(error instanceof jwt.TokenExpiredError)) throw error;
			// Recheck the current policy for a token capped by a former deadline.
			// An extension can require a fresh JWT without the account being expired.
			const expired = this.verifyAccessToken(token, true);
			if (expired.accessExpiresAt && expired.accessExpiresAt <= Date.now())
				await resolveSessionAccess(expired.instance, expired.userId, expired.auth_time ?? expired.iat, expired.impersonatorId);
			throw new UnauthenticatedError("access token expired");
		}
		const access = await resolveSessionAccess(session.instance, session.userId,
			session.auth_time ?? session.iat, session.impersonatorId);
		return { ...session, ...access };
	}

	public async recoverSessionDataForPresenceCleanup(token: string): Promise<SessionData> {
		return this.verifyAccessToken(token, true);
	}

	public async assertMonitorSessionActive(session: SessionData): Promise<void> {
		if (!this.refreshEnabled) return;
		if (!session.sid) throw new UnauthenticatedError("invalid access session");
		const active = await instancesService.executeQuery<Array<{ active: number }>>(
			session.instance,
			`SELECT 1 AS active FROM auth_refresh_sessions
			  WHERE session_id = ? AND user_id = ? AND revoked_at IS NULL AND expires_at > CURRENT_TIMESTAMP()
			  LIMIT 1`,
			[session.sid, session.userId],
		);
		if (active.length === 0) {
			throw new UnauthenticatedError("invalid access session");
		}
	}

	private generateAccessToken(instance: string, user: User, sessionId: string, authenticatedAt: number,
		access: SessionAccess, impersonatorId?: number): string {
		const token = jwt.sign(
			{
				instance,
				...access,
				...(impersonatorId ? { impersonatorId } : {}),
				userId: user.CODIGO,
				sectorId: user.SETOR,
				role: user.NIVEL,
				name: user.NOME,
				sid: sessionId,
				typ: "access",
				...(Number.isSafeInteger(authenticatedAt) && authenticatedAt > 0 ? { auth_time: authenticatedAt } : {}),
			},
			this.secretKey,
			{ expiresIn: (impersonatorId ? "90s" : this.accessTokenTtl) as NonNullable<SignOptions["expiresIn"]> },
		);
		if (access.accessExpiresAt === null) return token;
		const deadline = Math.floor(access.accessExpiresAt / 1000);
		const claims = jwt.decode(token) as JwtPayload;
		return claims.exp && claims.exp <= deadline ? token : jwt.sign({ ...claims, exp: deadline }, this.secretKey);
	}

	private verifyAccessToken(token: string, ignoreExpiration = false): SessionData {
		const decodedToken = jwt.verify(token, this.secretKey, { ignoreExpiration });
		if (!decodedToken || typeof decodedToken === "string") throw new UnauthenticatedError("invalid token");

		const session = decodedToken as SessionData;
		if (session.instance === "infotec") requireInfotecHomologEpoch(session.instance, session.iat ?? Number.NaN);
		if (
			typeof session.instance !== "string" ||
			typeof session.userId !== "number" ||
			typeof session.sectorId !== "number" ||
			typeof session.role !== "string" ||
			typeof session.name !== "string"
		) {
			throw new UnauthenticatedError("invalid token payload");
		}

		if (session.typ && session.typ !== "access") throw new UnauthenticatedError("invalid token type");
		if (session.typ === "access" && typeof session.sid !== "string") {
			throw new UnauthenticatedError("invalid access session");
		}
		if (!session.typ) {
			if (
				typeof session.iat !== "number" ||
				typeof session.exp !== "number" ||
				session.exp - session.iat > LEGACY_ACCESS_TOKEN_MAX_AGE_SECONDS
			) {
				throw new UnauthenticatedError("invalid legacy token");
			}
		}

		return session;
	}

	private async createRefreshSession(
		instance: string,
		user: User,
		sessionId: string,
		authenticatedAt: number,
		userAgent?: string,
	): Promise<string> {
		await this.ensureRefreshSessionsTable(instance);
		const secret = randomBytes(32).toString("base64url");
		await instancesService.executeQuery(
			instance,
			`INSERT INTO auth_refresh_sessions
			 (session_id, user_id, current_token_hash, expires_at, user_agent_hash, created_at, last_used_at)
			 VALUES (?, ?, ?, ?, ?, FROM_UNIXTIME(?), NOW())`,
			[
				sessionId,
				user.CODIGO,
				this.hashRefreshToken(sessionId, secret),
				formatMysqlDate(this.newRefreshExpiry()),
				this.hashUserAgent(userAgent),
				authenticatedAt,
			],
		);
		return `${sessionId}.${secret}`;
	}

	private async ensureRefreshSessionsTable(instance: string): Promise<void> {
		if (this.ensuredRefreshTables.has(instance)) return;
		await instancesService.executeQuery(
			instance,
			`CREATE TABLE IF NOT EXISTS auth_refresh_sessions (
			 session_id CHAR(36) NOT NULL,
			 user_id INT NOT NULL,
			 current_token_hash CHAR(64) NOT NULL,
			 previous_token_hash CHAR(64) NULL,
			 previous_valid_until DATETIME NULL,
			 expires_at DATETIME NOT NULL,
			 revoked_at DATETIME NULL,
			 user_agent_hash CHAR(64) NULL,
			 created_at DATETIME NOT NULL,
			 last_used_at DATETIME NOT NULL,
			 PRIMARY KEY (session_id),
			 KEY idx_auth_refresh_user (user_id),
			 KEY idx_auth_refresh_expiry (expires_at)
			) ENGINE=InnoDB`,
			[],
		);
		this.ensuredRefreshTables.add(instance);
		await instancesService.executeQuery(
			instance,
			`DELETE FROM auth_refresh_sessions
			 WHERE expires_at < NOW()
			    OR (revoked_at IS NOT NULL AND revoked_at < DATE_SUB(NOW(), INTERVAL 30 DAY))`,
			[],
		);
	}

	private async findRefreshSession(instance: string, sessionId: string): Promise<RefreshSessionRow | undefined> {
		return instancesService
			.executeQuery<RefreshSessionRow[]>(
				instance,
				`SELECT session_id, user_id, current_token_hash, previous_token_hash,
				        previous_valid_until, expires_at, revoked_at, UNIX_TIMESTAMP(created_at) AS auth_time
				 FROM auth_refresh_sessions WHERE session_id = ? LIMIT 1`,
				[sessionId],
			)
			.then((rows) => rows[0]);
	}

	private async findActiveUser(instance: string, userId: number): Promise<User> {
		const user = await instancesService
			.executeQuery<User[]>(instance, "SELECT * FROM operadores WHERE CODIGO = ?", [userId])
			.then((rows) => rows[0]);
		if (!user || user.ATIVO === "NAO") {
			await this.revokeUserSessions(instance, userId);
			throw new UnauthenticatedError("user doesn't exist or isn't active");
		}
		return user;
	}

	private async revokeSession(instance: string, sessionId: string): Promise<void> {
		await instancesService.executeQuery(
			instance,
			"UPDATE auth_refresh_sessions SET revoked_at = CURRENT_TIMESTAMP WHERE session_id = ? AND revoked_at IS NULL",
			[sessionId],
		);
	}

	private parseRefreshToken(token: string): { sessionId: string; secret: string } {
		const separator = token.indexOf(".");
		const sessionId = token.slice(0, separator);
		const secret = token.slice(separator + 1);
		if (separator <= 0 || !/^[0-9a-f-]{36}$/i.test(sessionId) || secret.length < 32) {
			throw new UnauthenticatedError("invalid refresh token");
		}
		return { sessionId, secret };
	}

	private hashRefreshToken(sessionId: string, secret: string): string {
		return createHmac("sha256", this.refreshPepper).update(`${sessionId}.${secret}`).digest("hex");
	}

	private hashUserAgent(userAgent?: string): string | null {
		return userAgent ? createHash("sha256").update(userAgent).digest("hex") : null;
	}

	private safeHashEquals(left: string, right: string): boolean {
		const leftBuffer = Buffer.from(left);
		const rightBuffer = Buffer.from(right);
		return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
	}

	private newRefreshExpiry(): Date {
		return new Date(Date.now() + this.getRefreshCookieMaxAgeMs());
	}
}

export default new AuthService();
