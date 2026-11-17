import { Router } from "express";
import { UnauthorizedError } from "@rgranatodutra/http-errors";
import isAuthenticated from "../middlewares/is-authenticated.middleware";
import instances from "../services/instances.service";

type ActorRow = { CODIGO: number; NOME: string; NIVEL: string; ATIVO: string };
export async function authorizeAdminActor(
  session: { instance: string; userId: number; impersonatorId?: number },
  query: typeof instances.executeQuery = instances.executeQuery.bind(instances),
) {
  if (session.impersonatorId !== undefined || session.instance !== "infotec" || !Number.isSafeInteger(session.userId) || session.userId <= 0)
    throw new UnauthorizedError("Acesso exclusivo aos administradores ativos da Infotec.");
  const rows = await query<ActorRow[]>("infotec", "SELECT CODIGO,NOME,NIVEL,ATIVO FROM operadores WHERE CODIGO=? LIMIT 1", [session.userId]);
  const user = rows[0];
  if (!user || Number(user.CODIGO) !== session.userId || user.ATIVO !== "SIM" || user.NIVEL !== "ADMIN")
    throw new UnauthorizedError("Acesso exclusivo aos administradores ativos da Infotec.");
  return { instance: "infotec" as const, userId: session.userId, role: "ADMIN" as const, name: String(user.NOME) };
}

const router = Router();
router.get("/admin/authorization", isAuthenticated, async (req, res) => {
  res.setHeader("Cache-Control", "no-store, private");
  res.json({ actor: await authorizeAdminActor(req.session) });
});
export default router;
