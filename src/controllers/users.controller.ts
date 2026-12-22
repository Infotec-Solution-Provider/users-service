import { directoryPasswordProvided, directoryUser, directoryUserUpdate, rejectReservedDirectoryPassword } from "../utils/user-directory-user";
import { Request, Response, Router } from "express";

import usersService from "../services/users.service";
import isAuthenticated from "../middlewares/is-authenticated.middleware";
import isAdmin from "../middlewares/is-admin.middleware";
import { crmTenantAuthentication } from "../middlewares/crm-tenant-scope.middleware";
import { BadRequestError, NotFoundError, UnauthorizedError } from "@rgranatodutra/http-errors";
import { RequestFilters, User } from "@in.pulse-crm/sdk";
import { GlobalSipConfig, SipConfig } from "../types/sip-config.type";
import { UserNotificationPreferences } from "../types/notification-preferences.type";
import type { PushNotificationPayload } from "../types/push-notification.type";
import authService from "../services/auth.service";
import registration from "../services/user-registration.service";
import { CatalogError } from "../services/crm-catalogs/contract";
import type { NextFunction } from "express";
import { requestsDeactivation } from "../services/user-deactivation.guard";

import { legacyUserDeactivation, needsDeactivationReview } from "../services/user-deactivation.service";
import { notifyOperatorAccessChanged } from "../services/access-notification.service";

function publicUser<T>(value: T): T {
	if (!value || typeof value !== "object") return value;
	return Object.fromEntries(Object.entries(value).filter(([key]) => !/SENHA|PASSWORD|TOKEN|SECRET|SIP_?KEY|API_?KEY|CRM_REVOGADO_ATE/i.test(key))) as T;
}

function publicSipConfig(config: SipConfig | null) {
	if (!config) return null;
	return {
		COD_CONFIG_SIP: config.COD_CONFIG_SIP,
		COD_OPERADOR: config.COD_OPERADOR,
		RAMAL_SIP: config.RAMAL_SIP,
		IP_SERVIDOR_SIP: config.IP_SERVIDOR_SIP,
		LOGIN_SIP: config.LOGIN_SIP,
		USRID_SIP: config.USRID_SIP,
		CODECS_SIP: config.CODECS_SIP,
		hasPassword: Boolean(config.SENHA_SIP),
		hasConfiguration: Boolean(config.CFG_CONFIG_SIP),
	};
}

class UsersController {
	public readonly router: Router;

	constructor() {
		this.router = Router();

		this.router.get("/users", isAuthenticated, this.get);
		this.router.post("/users", isAuthenticated, isAdmin, this.create);
		this.router.patch("/users/:userId", isAuthenticated, isAdmin, this.update);
		this.router.get("/users/:userId", isAuthenticated, this.getUserById);
		this.router.delete("/users/:userId", isAuthenticated, isAdmin, this.deactivate);
		const authenticateCrm = crmTenantAuthentication();
		this.router.get("/sip-configs", authenticateCrm, isAdmin, this.getSipConfigs);
		this.router.get("/sip-global-config", isAuthenticated, isAdmin, this.getGlobalSipConfig);
		this.router.get("/users/:userId/sip-config", authenticateCrm, isAdmin, this.getUserSipConfig);
		this.router.put("/sip-global-config", isAuthenticated, isAdmin, this.upsertGlobalSipConfig);
		this.router.put("/users/:userId/sip-config", authenticateCrm, isAdmin, this.upsertUserSipConfig);
		this.router.get(
			"/users/:userId/notification-preferences",
			isAuthenticated,
			this.getUserNotificationPreferences.bind(this),
		);
		this.router.put(
			"/users/:userId/notification-preferences",
			isAuthenticated,
			this.upsertUserNotificationPreferences.bind(this),
		);
		this.router.get("/users/push/vapid-public-key", isAuthenticated, this.getPushVapidPublicKey.bind(this));
		this.router.post(
			"/users/:userId/push-subscriptions",
			isAuthenticated,
			this.upsertPushSubscription.bind(this),
		);
		this.router.delete(
			"/users/:userId/push-subscriptions",
			isAuthenticated,
			this.removePushSubscription.bind(this),
		);
		this.router.post("/_internal/push-notifications", this.sendInternalPushNotification.bind(this));
		this.router.use((error: unknown, _req: Request, res: Response, next: NextFunction) => {
			if (!(error instanceof CatalogError)) return next(error);
			return res.status(error.status).json({ code: error.code, message: error.message, ...(error.outcome ? { outcome: error.outcome } : {}) });
		});
	}

	private assertCanManageUser(req: Request, userId: number): void {
		const sessionUserId = Number(req.session.userId);
		const isAdminRole = req.session.role === "ADMIN";

		if (!isAdminRole && sessionUserId !== userId) {
			throw new UnauthorizedError("you can only manage your own notification preferences");
		}
	}

	private assertOwnPushSubscription(req: Request, userId: number): void {
		const session = req.session as typeof req.session & { impersonatorId?: number };
		if (session.impersonatorId || !Number.isSafeInteger(userId) || userId <= 0 || Number(session.userId) !== userId) {
			throw new UnauthorizedError("you can only manage your own push subscription");
		}
	}

	private assertInternalPushRequest(req: Request): void {
		const expectedSecret = process.env["PUSH_NOTIFICATIONS_SECRET"];
		const providedSecret = req.headers["x-inpulse-push-secret"];

		if (!expectedSecret || providedSecret !== expectedSecret) {
			throw new UnauthorizedError("invalid push notification service credentials");
		}
	}

	private async get(req: Request, res: Response): Promise<Response> {
		const filters = req.query as RequestFilters<User>;
		const includeHidden = req.query["includeHidden"] === "true";
		if (includeHidden && req.session.role !== "ADMIN")
			throw new CatalogError(403, "CRM_USER_DIRECTORY_FORBIDDEN", "Acesso restrito a administradores.");
		if (includeHidden && req.headers["x-crm-instance"] !== undefined && req.headers["x-crm-instance"] !== req.session.instance)
			throw new CatalogError(409, "CRM_TENANT_CHANGED", "A empresa da sessão mudou. Reabra o cadastro.");
		const { data, page } = await usersService.getUsers(req.session.instance, filters, includeHidden);

		return res.status(200).json({ message: "succesfully listed users", data: data.map(user => directoryUser(req.session.instance, publicUser(user))), page });
	}

	private async getUserById(req: Request, res: Response): Promise<Response> {
		const instance = req.session.instance;
		const userId = Number(req.params["userId"]);

		const data = await usersService.getById(instance, userId);

		if (!data) {
			throw new NotFoundError("User not found");
		}

		return res.status(200).json({ message: "succesful ", data: directoryUser(instance, publicUser(data)) });
	}

	private async create(req: Request, res: Response): Promise<Response> {
		rejectReservedDirectoryPassword(req.session.instance, req.body);
		const createdUser = await registration.create(req.session, req.body);

		return res.status(201).json({ message: "succesful created user", data: createdUser.record });
	}

	private async update(req: Request, res: Response): Promise<Response> {
		const instance = req.session.instance;
		const userId = +req.params["userId"]!;

		const update = directoryUserUpdate(instance, req.body);
		const permissions = Object.keys(update ?? {}).map(key => key.toUpperCase())
			.filter(key => key === "ALTERA_SENHA" || key === "EXCLUI_CONTATOS");
		if (permissions.length) {
			const { fields } = await registration.schema(req.session);
			if (permissions.some(key => !fields.some(field => field.name === key))) {
				throw new CatalogError(400, "CRM_USER_INVALID", "Permissão indisponível nesta empresa.");
			}
		}
		if (userId === req.session.userId && Object.keys(update ?? {}).some(key => key.toUpperCase() === "SENHA")) {
			return res.status(403).json({ code: "CRM_SELF_PASSWORD", message: "Para trocar sua própria senha, use o menu do perfil." });
		}
		if (requestsDeactivation(update)) {
			if (Object.keys(update).length !== 1) throw needsDeactivationReview();
			await legacyUserDeactivation(req.session, userId);
		} else {
			await usersService.update(instance, userId, update);
		}
		if (directoryPasswordProvided(instance, update) || requestsDeactivation(update)) {
			await authService.revokeUserSessions(instance, userId);
		}
		if (Object.keys(update).some(key => ["NIVEL", "LOGIN", "ATIVO", "ALTERA_SENHA"].includes(key.toUpperCase()))) {
			try {
				await notifyOperatorAccessChanged(instance, userId);
			} catch {
				return res.status(503).json({ code: "CRM_USER_WRITE_UNKNOWN", outcome: "UNKNOWN",
					message: "Cadastro salvo. Recarregue para conferir a situação das sessões." });
			}
		}

		return res.status(200).json({ message: "succesful updated user", data: directoryUser(instance, publicUser(await usersService.getById(instance, userId))) });
	}

	private async deactivate(req: Request, res: Response): Promise<Response> {
		const instance = req.session.instance;
		const userId = +req.params["userId"]!;

		await legacyUserDeactivation(req.session, userId);
		try {
			await Promise.all([authService.revokeUserSessions(instance, userId), notifyOperatorAccessChanged(instance, userId)]);
		} catch {
			return res.status(503).json({ code: "CRM_USER_WRITE_UNKNOWN", outcome: "UNKNOWN",
				message: "Usuário desativado. Recarregue para conferir a situação das sessões." });
		}

		return res.status(200).json({ message: "succesful deactivated user" });
	}

	private async getSipConfigs(req: Request, res: Response): Promise<Response> {
		const filters = req.query as RequestFilters<SipConfig>;
		const { data, page } = await usersService.getSipConfigs(req.session.instance, filters);

		return res.set("Cache-Control", "no-store").status(200).json({ message: "succesfully listed sip configs", data: data.map(publicSipConfig), page });
	}

	private async getUserSipConfig(req: Request, res: Response): Promise<Response> {
		const instance = req.session.instance;
		const userId = Number(req.params["userId"]);
		const data = await usersService.getSipConfigByOperator(instance, userId);

		return res.set("Cache-Control", "no-store").status(200).json({ message: "succesfully loaded user sip config", data: publicSipConfig(data) });
	}

	private async getGlobalSipConfig(req: Request, res: Response): Promise<Response> {
		const data = await usersService.getGlobalSipConfig(req.session.instance);

		return res.status(200).json({ message: "succesfully loaded global sip config", data });
	}

	private async upsertUserSipConfig(req: Request, res: Response): Promise<Response> {
		const instance = req.session.instance;
		const userId = Number(req.params["userId"]);
		const data = await usersService.upsertSipConfigByOperator(instance, userId, req.body as Partial<SipConfig>);

		return res.set("Cache-Control", "no-store").status(200).json({ message: "succesfully updated user sip config", data: publicSipConfig(data) });
	}

	private async upsertGlobalSipConfig(req: Request, res: Response): Promise<Response> {
		const data = await usersService.upsertGlobalSipConfig(
			req.session.instance,
			req.body as Partial<GlobalSipConfig>
		);

		return res.status(200).json({ message: "succesfully updated global sip config", data });
	}

	private async getUserNotificationPreferences(req: Request, res: Response): Promise<Response> {
		const instance = req.session.instance;
		const userId = Number(req.params["userId"]);
		this.assertCanManageUser(req, userId);

		const data = await usersService.getNotificationPreferences(instance, userId);

		return res.status(200).json({ message: "succesfully loaded notification preferences", data });
	}

	private async upsertUserNotificationPreferences(req: Request, res: Response): Promise<Response> {
		const instance = req.session.instance;
		const userId = Number(req.params["userId"]);
		this.assertCanManageUser(req, userId);

		const data = await usersService.upsertNotificationPreferences(
			instance,
			userId,
			req.body as Partial<UserNotificationPreferences>,
		);

		return res.status(200).json({ message: "succesfully updated notification preferences", data });
	}

	private async getPushVapidPublicKey(_req: Request, res: Response): Promise<Response> {
		const publicKey = usersService.getPushVapidPublicKey();
		return res.status(200).json({ data: { publicKey } });
	}

	private async upsertPushSubscription(req: Request, res: Response): Promise<Response> {
		const userId = Number(req.params["userId"]);
		this.assertOwnPushSubscription(req, userId);
		await usersService.upsertPushSubscription(req.session.instance, userId, req.body);
		return res.status(204).send();
	}

	private async removePushSubscription(req: Request, res: Response): Promise<Response> {
		const userId = Number(req.params["userId"]);
		this.assertOwnPushSubscription(req, userId);
		const endpoint = typeof req.body?.endpoint === "string" ? req.body.endpoint : "";
		if (endpoint) {
			await usersService.removePushSubscription(req.session.instance, userId, endpoint);
		}
		return res.status(204).send();
	}

	private async sendInternalPushNotification(req: Request, res: Response): Promise<Response> {
		this.assertInternalPushRequest(req);
		const userId = Number(req.body?.userId);
		const payload = req.body?.payload as PushNotificationPayload | undefined;
		if (!Number.isSafeInteger(userId) || userId <= 0 || typeof req.body?.instance !== "string" ||
			!req.body.instance || !payload || !["new_message", "new_conversation", "mention"].includes(payload.event)) {
			throw new BadRequestError("invalid push notification");
		}

		const sent = await usersService.sendPushNotification(
			String(req.body?.instance || ""),
			userId,
			payload,
		);
		return res.status(200).json({ data: { sent } });
	}
}

export default new UsersController();
