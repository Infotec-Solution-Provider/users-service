import { Router, type RequestHandler, type ErrorRequestHandler } from "express";
import { crmTenantAuthentication } from "../middlewares/crm-tenant-scope.middleware";
import loginRateLimit from "../middlewares/login-rate-limit.middleware";
import { CatalogError, id } from "../services/crm-catalogs/contract";
import { operatorAccess } from "../services/operator-access.service";
import authService from "../services/auth.service";
import { notifyOperatorAccessChanged } from "../services/access-notification.service";

async function synchronize(instance: string, userId: number, revoke: boolean) {
  try {
    await Promise.all([
      notifyOperatorAccessChanged(instance, userId),
      ...(revoke ? [authService.revokeUserSessions(instance, userId)] : []),
    ]);
  } catch {
    throw new CatalogError(503, "CRM_ACCESS_SYNC_UNKNOWN",
      "Alteração salva. Não foi possível confirmar o encerramento de todas as sessões. Verifique a situação antes de continuar.", "UNKNOWN");
  }
}

export function createOperatorAccessRouter(service = operatorAccess, auth: RequestHandler = crmTenantAuthentication(), sync = synchronize) {
  const router = Router();
  const path = "/crm/user-registration/:id/access";
  const noCache: RequestHandler = (_req, res, next) => { res.set("Cache-Control", "no-store"); next(); };
  router.get(path, noCache, auth, async (req, res) => {
    res.json({ data: await service.validity(req.session, id(req.params["id"])) });
  });
  router.put(path, noCache, auth, async (req, res) => {
    const target = id(req.params["id"]);
    const data = await service.decide(req.session, target, req.body);
    await sync(req.session.instance, target, data.status === "expired");
    res.json({ data });
  });
  router.get("/auth/access", noCache, auth, async (req, res) => {
    const session = req.session as typeof req.session & {
      accessExpiresAt?: number | null; canChangePassword?: boolean; impersonatorId?: number;
    };
    res.json({ data: { canChangePassword: !session.impersonatorId && session.canChangePassword === true,
      expiresAt: session.accessExpiresAt ?? null } });
  });
  router.post("/auth/change-password", noCache, auth, loginRateLimit, async (req, res) => {
    await service.changePassword(req.session, req.body);
    await sync(req.session.instance, req.session.userId, true);
    res.json({ message: "Senha alterada. Entre novamente com a nova senha." });
  });
  const handle: ErrorRequestHandler = (error, _req, res, _next) => {
    if (error instanceof CatalogError) {
      res.status(error.status).json({ code: error.code, message: error.message, outcome: error.outcome });
    } else {
      res.status(503).json({ code: "CRM_ACCESS_UNAVAILABLE", message: "Não foi possível verificar o acesso. Tente novamente." });
    }
  };
  router.use(handle);
  return router;
}

export default createOperatorAccessRouter();
