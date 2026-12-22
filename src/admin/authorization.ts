import { Router } from "express";
import { UnauthorizedError } from "@rgranatodutra/http-errors";
import isAuthenticated from "../middlewares/is-authenticated.middleware";
import instances from "../services/instances.service";
import { resolveSessionAccess } from "../services/session-access";

type ActorRow = { CODIGO: number; NOME: string; NIVEL: string; ATIVO: string };
export async function authorizeAdminActor(
  session: { instance: string; userId: number },
  query: typeof instances.executeQuery = instances.executeQuery.bind(instances),
) {
  if (session.instance !== "infotec" || !Number.isSafeInteger(session.userId) || session.userId <= 0)
    throw new UnauthorizedError("Acesso exclusivo aos administradores ativos da Infotec.");
  const rows = await query<ActorRow[]>("infotec", "SELECT CODIGO,NOME,NIVEL,ATIVO FROM operadores WHERE CODIGO=? LIMIT 1", [session.userId]);
  const user = rows[0];
  if (!user || Number(user.CODIGO) !== session.userId || user.ATIVO !== "SIM" || user.NIVEL !== "ADMIN")
    throw new UnauthorizedError("Acesso exclusivo aos administradores ativos da Infotec.");
  return { instance: "infotec" as const, userId: session.userId, role: "ADMIN" as const, name: String(user.NOME) };
}

type ConsoleIdentity = {
  instance: string; userId: number; impersonatorId?: number; auth_time?: number; iat?: number;
};

// The independent console cookie retains the original CRM login time, even
// through renewals. Its signed authorization command carries this same identity.
export async function authorizeConsoleActor(session: ConsoleIdentity) {
  const actor = await authorizeAdminActor(session);
  const auth_time = session.auth_time ?? session.iat;
  const { accessExpiresAt } = await resolveSessionAccess(actor.instance, actor.userId, auth_time, session.impersonatorId);
  return { ...actor, accessExpiresAt, ...(auth_time ? { auth_time } : {}),
    ...(session.impersonatorId ? { impersonatorId: session.impersonatorId } : {}) };
}

const router = Router();
router.get("/admin/authorization", isAuthenticated, async (req, res) => {
  res.setHeader("Cache-Control", "no-store, private");
  res.json({ actor: await authorizeConsoleActor(req.session) });
});
export default router;
