import { BadRequestError, UnauthenticatedError } from "@rgranatodutra/http-errors";
import { NextFunction, Request, Response, Router } from "express";
import { OperatorAccessError } from "../services/session-access";
import AuthService from "../services/auth.service";
import loginRateLimit from "../middlewares/login-rate-limit.middleware";
import { resolveAuthCookiePath } from "../utils/auth-cookie-path";
import isAuthenticated from "../middlewares/is-authenticated.middleware";

class AuthController {
	public readonly router: Router;
	private readonly refreshCookiePath = resolveAuthCookiePath(process.env["AUTH_COOKIE_PATH"]);

	constructor() {
		this.router = Router();

		this.router.post("/auth/login", loginRateLimit, this.login.bind(this));
		this.router.post("/auth/refresh", this.refresh.bind(this));
		this.router.post("/auth/logout", this.logout.bind(this));
		this.router.get("/auth/session", this.recoverSessionData.bind(this));
		this.router.post("/auth/impersonation", isAuthenticated, this.startImpersonation.bind(this));
		this.router.post("/auth/impersonation/redeem", this.redeemImpersonation.bind(this));
		this.router.post("/auth/impersonation/refresh", this.refreshImpersonation.bind(this));
		this.router.post("/auth/impersonation/end", this.endImpersonation.bind(this));
		this.router.use((error: unknown, req: Request, res: Response, next: NextFunction) => {
			if (!(error instanceof OperatorAccessError)) return next(error);
			if (req.path === "/auth/refresh" && typeof req.body?.instance === "string")
				res.clearCookie(AuthService.getRefreshCookieName(req.body.instance), this.cookieOptions());
			error.sendResponse(res);
		});
	}

	private async startImpersonation(req: Request, res: Response): Promise<Response> {
		res.set("Cache-Control", "no-store");
		const authorization = req.headers.authorization || "";
		const session = await AuthService.recoverSessionData(authorization.replaceAll("Bearer ", "").trim());
		try {
			const credential = await AuthService.startImpersonation(session, req.body?.userId);
			return res.status(200).json({ data: { credential } });
		} catch (error) {
			console.warn(JSON.stringify({ event: "impersonation_start_failed", instance: session.instance,
				actorId: session.userId, userId: Number.isSafeInteger(req.body?.userId) ? req.body.userId : null }));
			throw error;
		}
	}

	private impersonationInput(req: Request): { instance: string; credential: string } {
		const { instance, credential } = req.body || {};
		if (typeof instance !== "string" || !instance || typeof credential !== "string" || !credential)
			throw new BadRequestError("invalid impersonation payload");
		return { instance, credential };
	}

	private async redeemImpersonation(req: Request, res: Response): Promise<Response> {
		res.set("Cache-Control", "no-store");
		const { instance, credential } = this.impersonationInput(req);
		return res.json({ data: await AuthService.useImpersonation(instance, credential, true) });
	}

	private async refreshImpersonation(req: Request, res: Response): Promise<Response> {
		res.set("Cache-Control", "no-store");
		const { instance, credential } = this.impersonationInput(req);
		return res.json({ data: await AuthService.useImpersonation(instance, credential, false) });
	}

	private async endImpersonation(req: Request, res: Response): Promise<Response> {
		const { instance, credential } = this.impersonationInput(req);
		await AuthService.endImpersonation(instance, credential);
		return res.status(204).send();
	}

	private async login(req: Request, res: Response): Promise<Response> {
		const { LOGIN, SENHA, instance } = req.body;

		if (!instance || !LOGIN || !SENHA) throw new BadRequestError("invalid login payload");
		const { refreshToken, ...data } = await AuthService.login(instance, LOGIN, SENHA, req.headers["user-agent"]);
		if (refreshToken) this.setRefreshCookie(res, instance, refreshToken);

		return res.status(200).json({ message: "successful authentication", data: data });
	}

	private async refresh(req: Request, res: Response): Promise<Response> {
		if (!AuthService.isRefreshEnabled()) {
			return res.status(503).json({ message: "refresh sessions are disabled" });
		}
		const instance = req.body?.instance;
		if (!instance || typeof instance !== "string") throw new BadRequestError("instance not provided or invalid");
		const refreshToken = this.readCookie(req, AuthService.getRefreshCookieName(instance));
		if (!refreshToken) throw new UnauthenticatedError("refresh token not provided");

		const { refreshToken: nextRefreshToken, ...data } = await AuthService.refresh(
			instance,
			refreshToken,
			req.headers["user-agent"],
		);
		if (!nextRefreshToken) throw new UnauthenticatedError("refresh session unavailable");
		this.setRefreshCookie(res, instance, nextRefreshToken);
		return res.status(200).json({ message: "successful refreshed session", data });
	}

	private async logout(req: Request, res: Response): Promise<Response> {
		const instance = req.body?.instance;
		if (!instance || typeof instance !== "string") throw new BadRequestError("instance not provided or invalid");
		const cookieName = AuthService.getRefreshCookieName(instance);
		await AuthService.logout(instance, this.readCookie(req, cookieName));
		res.clearCookie(cookieName, this.cookieOptions());
		return res.status(204).send();
	}

	private async recoverSessionData(req: Request, res: Response): Promise<Response> {
		res.set("Cache-Control", "no-store");
		const authorization = req.headers["authorization"];
		if (!authorization) throw new UnauthenticatedError("token not provided");
		const token = authorization.replaceAll("Bearer ", "").trim();
		const data = await AuthService.recoverSessionData(token);

		return res.status(200).json({ message: "successful recovered session data", data });
	}

	private setRefreshCookie(res: Response, instance: string, token: string): void {
		res.cookie(AuthService.getRefreshCookieName(instance), token, {
			...this.cookieOptions(),
			maxAge: AuthService.getRefreshCookieMaxAgeMs(),
		});
	}

	private cookieOptions() {
		const configuredSecure = process.env["AUTH_COOKIE_SECURE"];
		return {
			httpOnly: true,
			secure: process.env["NODE_ENV"] === "production" || configuredSecure?.toLowerCase() === "true",
			sameSite: "lax" as const,
			path: this.refreshCookiePath,
		};
	}

	private readCookie(req: Request, name: string): string | undefined {
		for (const cookie of (req.headers.cookie || "").split(";")) {
			const separator = cookie.indexOf("=");
			if (separator < 0) continue;
			if (cookie.slice(0, separator).trim() === name) {
				try {
					return decodeURIComponent(cookie.slice(separator + 1).trim());
				} catch {
					return undefined;
				}
			}
		}
		return undefined;
	}
}

export default new AuthController();
