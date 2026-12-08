import { Router, type Request, type Response } from "express";
import { UnauthenticatedError } from "@rgranatodutra/http-errors";
import auth, { type SessionData } from "../services/auth.service";
import { UserMonitorPresenceService } from "../services/user-monitor-presence.service";
import {
	assertMonitorIdentity, resolveUserMonitorScope, UserMonitorError,
} from "../services/user-monitor-scope.service";

const TOKEN = /^Bearer ([^\s]+)$/i;
const UUID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
const NAMESPACE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const TENANT = /^[a-z0-9][a-z0-9_.-]{0,63}$/;
const ROUTE = "/monitor/users";

function settingsFor(instance: string) {
	const enabled = process.env["USER_MONITOR_ENABLED"] === "true";
	const namespace = process.env["USER_MONITOR_STORAGE_NAMESPACE"] ?? "";
	const tenants = process.env["USER_MONITOR_TENANTS"]?.split(",").map(tenant => tenant.trim());
	return enabled && NAMESPACE.test(namespace) && TENANT.test(instance) && tenants?.includes(instance)
		? namespace : null;
}

type MonitorAuth = Pick<typeof auth, "recoverSessionData" | "assertMonitorSessionActive" | "isRefreshEnabled">;
type PresenceService = Pick<UserMonitorPresenceService, "record" | "snapshot" | "unavailable">;

export function createUserMonitorRouter(
	authentication: MonitorAuth = auth,
	presence: PresenceService = new UserMonitorPresenceService(),
	resolveScope = resolveUserMonitorScope,
) {
	const router = Router();

	async function authenticate(req: Request): Promise<SessionData> {
		const bearer = req.headers.authorization?.match(TOKEN)?.[1];
		if (!bearer) throw new UserMonitorError(401, "Sessão inválida ou expirada.");
		let session: SessionData;
		try {
			session = await authentication.recoverSessionData(bearer);
		} catch {
			throw new UserMonitorError(401, "Sessão inválida ou expirada.");
		}
		assertMonitorIdentity(session);
		const instanceHint = req.get("x-crm-instance");
		if (instanceHint !== undefined && instanceHint !== session.instance) {
			throw new UserMonitorError(409, "A empresa da sessão mudou.");
		}
		return session;
	}

	async function handler(
		req: Request,
		res: Response,
		operation: (session: SessionData, namespace: string) => Promise<void>,
	): Promise<void> {
		res.set("Cache-Control", "private, no-store");
		try {
			const session = await authenticate(req);
			const namespace = settingsFor(session.instance);
			if (!namespace) {
				res.status(404).json({ message: "Monitoria de Usuários indisponível." });
				return;
			}
			await operation(session, namespace);
		} catch (error) {
			if (error instanceof UserMonitorError) {
				res.status(error.status).json({ message: error.message });
				return;
			}
			if (error instanceof UnauthenticatedError) {
				res.status(401).json({ message: "Sessão inválida ou expirada." });
				return;
			}
			console.warn("[user-monitor] operation unavailable");
			res.status(503).json({ message: "Monitoria de Usuários temporariamente indisponível." });
		}
	}

	router.get(`${ROUTE}/scope`, async (req, res) => handler(req, res, async session => {
		await authentication.assertMonitorSessionActive(session);
		res.json({ data: await resolveScope(session) });
	}));

	router.get(`${ROUTE}/presence`, async (req, res) => handler(req, res, async (session, namespace) => {
		await authentication.assertMonitorSessionActive(session);
		const scope = await resolveScope(session);
		let snapshot;
		try {
			snapshot = await presence.snapshot(session.instance, namespace, scope.users, authentication.isRefreshEnabled());
		} catch {
			console.warn("[user-monitor] presence source unavailable");
			snapshot = presence.unavailable(scope.users);
		}
		res.json({ data: snapshot });
	}));

	function recordTab(close: boolean) {
		return async (req: Request, res: Response) => handler(req, res, async (session, namespace) => {
			const tabId: unknown = req.body?.tabId;
			if (typeof tabId !== "string" || !UUID.test(tabId)) {
				throw new UserMonitorError(400, "Identificador de aba inválido.");
			}
			if (!session.sid || !UUID.test(session.sid)) {
				throw new UserMonitorError(401, "Faça login novamente para registrar a conexão.");
			}
			await presence.record({ ...session, sid: session.sid }, namespace, tabId.toLowerCase(), close, authentication.isRefreshEnabled());
			res.status(204).end();
		});
	}

	router.post(`${ROUTE}/presence`, recordTab(false));
	router.delete(`${ROUTE}/presence`, recordTab(true));
	return router;
}
