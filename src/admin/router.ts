import axios from "axios";
import { Router } from "express";
import { UnauthorizedError } from "@rgranatodutra/http-errors";
import { AdminCommand, AdminProtocolError, createAdminHandler } from "./admin-protocol";
import { authorizeConsoleActor } from "./authorization";
import { OperatorAccessError } from "../services/session-access";
import instances from "../services/instances.service";
import { isPbxAllowed, parsePbxAddress, readGatewayEnvironment } from "../services/telephony-gateway";

const sources = new Set(["crm", "sip-global", "sip-user", "webrtc"]);
async function checkWebrtcGateway(command: AdminCommand): Promise<void> {
  if (command.source !== "webrtc" || command.action !== "saveSettings") return;
  const rows = await instances.executeQuery<Record<string, unknown>[]>(command.tenant!, "SELECT enabled,connection_mode,pbx_address FROM telephony_webrtc_settings WHERE id=1", []);
  const state: Record<string, unknown> = rows[0] ?? { enabled: 0, connection_mode: "direct", pbx_address: "" };
  for (const change of command.changes ?? []) if (["enabled", "connection_mode", "pbx_address"].includes(change.key)) state[change.key] = change.action === "set" ? change.value : change.key === "enabled" ? 0 : change.key === "connection_mode" ? "direct" : "";
  if (Number(state["enabled"]) !== 1 || state["connection_mode"] !== "gateway") return;
  const environment = readGatewayEnvironment(), address = parsePbxAddress(String(state["pbx_address"] ?? ""));
  if (!environment || !address || !isPbxAllowed(address, environment.allowedNetworks)) throw new AdminProtocolError(400, "Gateway indisponível ou central fora das redes autorizadas neste ambiente.");
}
export function createAdminRouter() {
  const router = Router();
  router.post("/internal/admin", (req, res) => createAdminHandler("users", async (command, context) => {
    if (command.action === "authorizeActor" && command.source === "authorization" && command.tenant === "infotec") {
      try { return { actor: await authorizeConsoleActor(context.actor) }; }
      catch (error) {
        if (error instanceof UnauthorizedError || error instanceof OperatorAccessError)
          throw new AdminProtocolError(403, "Administrador não está mais ativo ou autorizado.");
        throw new AdminProtocolError(503, "Autorização administrativa indisponível.");
      }
    }
    if (command.action === "listSources") return { sources: [
      { id: "crm", label: "Parâmetros CRM", category: "CRM", available: true },
      { id: "sip-global", label: "SIP e AMI da instância", category: "Telefonia", available: true },
      { id: "sip-user", label: "SIP por operador", category: "Telefonia", available: true },
      { id: "webrtc", label: "WebRTC", category: "Telefonia", available: true },
    ] };
    if (!sources.has(command.source ?? "") || !["getSettings", "getTargets", "saveSettings", "getReceipt"].includes(command.action) || !command.tenant) throw new AdminProtocolError(400, "Comando de configuração de usuários inválido.");
    await checkWebrtcGateway(command);
    try {
      // Preserve the signed body and audience. Instances accepts this delegation only for the four sources above.
      const response = await axios.post(`${(process.env["INSTANCES_API_URL"] || "http://localhost:8000").replace(/\/$/, "")}/api/internal/admin`, command, {
        headers: { "X-Admin-Context": req.headers["x-admin-context"] }, timeout: 25000, maxRedirects: 0, maxBodyLength: 1048576, maxContentLength: 4194304,
      });
      return response.data as unknown;
    } catch (error) {
      if (axios.isAxiosError(error) && error.response && [400, 401, 403, 404, 409, 503].includes(error.response.status)) throw new AdminProtocolError(error.response.status, typeof error.response.data?.message === "string" ? error.response.data.message : "Configuração CRM indisponível.");
      throw new AdminProtocolError(503, "Não foi possível confirmar a operação CRM. Consulte o recibo antes de repetir.");
    }
  })(req, res));
  return router;
}
