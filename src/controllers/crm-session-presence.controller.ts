import { Router, type Request, type Response } from "express";
import { UnauthenticatedError } from "@rgranatodutra/http-errors";
import auth from "../services/auth.service";
import { CrmSessionPresenceService, type CrmPresenceSession } from "../services/crm-session-presence.service";
import { UserMonitorError } from "../services/user-monitor-scope.service";

const ROUTE = "/crm/session-presence";
const UUID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
const NAMESPACE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const TENANT = /^[a-z0-9][a-z0-9_.-]{0,63}$/;

type PresenceAuth = Pick<typeof auth, "recoverSessionData" | "assertMonitorSessionActive">;
type Presence = Pick<CrmSessionPresenceService, "duration" | "heartbeat" | "close">;

function tabId(req: Request): string {
  const value: unknown = req.body?.tabId;
  if (typeof value !== "string" || !UUID.test(value))
    throw new UserMonitorError(400, "Identificador de aba inválido.");
  return value.toLowerCase();
}

export function createCrmSessionPresenceRouter(
  authentication: PresenceAuth = auth,
  presence: Presence = new CrmSessionPresenceService(),
) {
  const router = Router();

  function handler(operation: (req: Request, res: Response, session: CrmPresenceSession, namespace: string) => Promise<void>) {
    return async (req: Request, res: Response) => {
      res.set("Cache-Control", "private, no-store");
      try {
        const bearer = req.headers.authorization?.match(/^Bearer ([^\s]+)$/i)?.[1];
        if (!bearer) throw new UserMonitorError(401, "Sessão inválida ou expirada.");
        const session = await authentication.recoverSessionData(bearer);
        if (session.impersonatorId !== undefined || !Number.isSafeInteger(session.userId) || session.userId < 1)
          throw new UserMonitorError(403, "Sessão sem acesso ao registro de presença.");
        if (!session.sid || !UUID.test(session.sid))
          throw new UserMonitorError(401, "Faça login novamente para registrar a conexão.");
        const tenant = req.get("x-crm-instance");
        if (tenant !== undefined && tenant !== session.instance)
          throw new UserMonitorError(409, "A empresa da sessão mudou.");

        const namespace = process.env["CRM_SESSION_PRESENCE_STORAGE_NAMESPACE"]
          ?? process.env["USER_MONITOR_STORAGE_NAMESPACE"] ?? "";
        if (!NAMESPACE.test(namespace) || !TENANT.test(session.instance)) {
          res.status(404).json({ message: "Registro de presença indisponível." });
          return;
        }

        await authentication.assertMonitorSessionActive(session);
        await operation(req, res, { instance: session.instance, userId: session.userId, sid: session.sid }, namespace);
      } catch (error) {
        if (error instanceof UserMonitorError) {
          res.status(error.status).json({ message: error.message });
        } else if (error instanceof UnauthenticatedError || (error instanceof Error && ["JsonWebTokenError", "TokenExpiredError", "NotBeforeError"].includes(error.name))) {
          res.status(401).json({ message: "Sessão inválida ou expirada." });
        } else {
          console.warn("[crm-session-presence] operation unavailable");
          res.status(503).json({ message: "Registro de presença temporariamente indisponível." });
        }
      }
    };
  }

  router.get(ROUTE, handler(async (_req, res, session, namespace) => {
    res.json({ data: await presence.duration(session, namespace) });
  }));
  router.post(ROUTE, handler(async (req, res, session, namespace) => {
    await presence.heartbeat(session, namespace, tabId(req));
    res.status(204).end();
  }));
  router.delete(ROUTE, handler(async (req, res, session, namespace) => {
    await presence.close(session, namespace, tabId(req));
    res.status(204).end();
  }));
  return router;
}
