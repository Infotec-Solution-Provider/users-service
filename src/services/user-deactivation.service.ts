import axios from "axios";
import { createHmac, randomUUID } from "node:crypto";
import { admin, CatalogError, integer, object } from "./crm-catalogs/contract";

type DeactivationAction = "preview" | "apply" | "review" | "resolve" | "confirmErp";
type Preview = { active: boolean; activeCall: boolean; blocked: number[]; next: unknown[]; review: unknown[]; returning: number[]; version: string };
type Receipt = { operationId: string; operatorId: number };
const prefix = "TENANT_USER_DEACTIVATION_";

export const needsDeactivationReview = () => new CatalogError(409, "CRM_USER_DEACTIVATION_REVIEW",
  "Abra a desativação no Cadastro de Usuários para revisar as agendas e confirmar a baixa.");

const errors: Record<string, [number, string]> = {
  INVALID: [400, "Revise os dados da desativação."],
  FORBIDDEN: [403, "Você não tem permissão para desativar este operador."],
  NOT_FOUND: [404, "Operador ou desativação não encontrados."],
  UNAVAILABLE: [503, "A desativação ainda não está disponível para esta empresa."],
  CALL_PENDING: [409, "Resolva a ligação em curso ou a tentativa sem resultado antes de desativar."],
  CHANGED: [409, "Os vínculos mudaram. Atualize a prévia antes de confirmar."],
  DESTINATION: [409, "Selecione um destino válido para cada agendamento."],
  TOO_LARGE: [409, "A carteira excede o limite de conferência em uma única operação. Acione a administração do CRM."],
};

function failedWrite() {
  return new CatalogError(503, "CRM_USER_WRITE_UNKNOWN",
    "A gravação pode ter sido concluída. Repita a mesma confirmação para consultar o comprovante.", "UNKNOWN");
}

export async function userDeactivation<T>(session: unknown, operatorId: number, action: DeactivationAction, input?: unknown): Promise<T> {
  admin(session);
  integer(operatorId, true);
  const keys = action === "apply" ? ["operationId", "version", "decisions"] :
    action === "resolve" ? ["operationId", "version", "decision"] :
    action === "confirmErp" || action === "review" ? ["operationId"] : [];
  const payload = object(input ?? {}, keys);
  const key = process.env["TENANT_TRANSACTION_SECRET"];
  if (!key || Buffer.byteLength(key) < 32)
    throw new CatalogError(503, "CRM_USER_DEACTIVATION_UNAVAILABLE", errors["UNAVAILABLE"]![1]);
  const path = `/api/instances/${encodeURIComponent(session.instance)}/transactions`;
  const timestamp = String(Date.now());
  const nonce = randomUUID();
  const body = JSON.stringify({ operation: "crm.user.deactivate", action, operatorId, actorId: session.userId, ...payload });
  const signature = createHmac("sha256", key).update(`${timestamp}\n${nonce}\n${path}\n${body}`).digest("hex");
  try {
    const response = await axios.post<{ data: T }>(
      `${(process.env["INSTANCES_API_URL"] || "http://localhost:8000").replace(/\/$/, "")}${path}`, body,
      { timeout: 30000, maxRedirects: 0, maxContentLength: 8 * 1024 * 1024, maxBodyLength: 262144,
        headers: { "Content-Type": "application/json", "x-tenant-timestamp": timestamp, "x-tenant-nonce": nonce, "x-tenant-signature": signature } });
    if (!response.data || !Object.hasOwn(response.data, "data")) throw failedWrite();
    return response.data.data;
  } catch (error) {
    if (axios.isAxiosError(error)) {
      const payload = error.response?.data;
      const code = typeof payload?.code === "string" ? payload.code : "";
            const reason = code.startsWith(prefix) ? code.slice(prefix.length) :
        code === "TENANT_TELEPHONY_RESERVATION_CHANGED" ? "CHANGED" :
        code === "TENANT_TELEPHONY_CALL_ACTIVE" ? "CALL_PENDING" : "";
      const known = errors[reason];
      if (known) throw new CatalogError(known[0], "CRM_USER_DEACTIVATION_" + reason, known[1]);
      if (payload?.outcome === "NOT_COMMITTED") {
        throw new CatalogError(503, "CRM_USER_DEACTIVATION_UNAVAILABLE", errors["UNAVAILABLE"]![1]);
      }
    }
    throw failedWrite();
  }
}

export async function legacyUserDeactivation(session: unknown, operatorId: number) {
  const preview = await userDeactivation<Preview>(session, operatorId, "preview");
  if (!preview.active) return;
  if (preview.activeCall || preview.blocked.length || preview.next.length || preview.review.length || preview.returning.length) throw needsDeactivationReview();
  const operationId = randomUUID();
  const body = { operationId, version: preview.version, decisions: [] };
  let receipt: Receipt;
  try {
    receipt = await userDeactivation<Receipt>(session, operatorId, "apply", body);
  } catch (error) {
    if (!(error instanceof CatalogError) || error.outcome !== "UNKNOWN") throw error;
    receipt = await userDeactivation<Receipt>(session, operatorId, "apply", body);
  }
  if (receipt?.operationId !== operationId || receipt.operatorId !== operatorId) throw failedWrite();
}

export function assertDeactivationReceipt(value: unknown, operatorId: number, operationId: unknown) {
  const receipt = value as Partial<Receipt> | null;
  if (typeof operationId !== "string" || receipt?.operatorId !== operatorId || receipt.operationId !== operationId)
    throw failedWrite();
}
