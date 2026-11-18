import axios from "axios";
import { createHmac, randomUUID } from "node:crypto";
import { extensionAssignmentKey } from "./extension-assignment-key";
import { CatalogError } from "./crm-catalogs/contract";

export async function writeExtension<T>(instance: string, command: {
  kind: "create" | "operator" | "sip" | "shift";
  operatorId?: number;
  changes: object;
  expected?: object;
  deactivating?: boolean;
}): Promise<T> {
  const key = extensionAssignmentKey();
  const unavailable = () => new CatalogError(503, "RAMAL_GRAVACAO_INCERTA",
    "Não foi possível confirmar a gravação. Recarregue o cadastro antes de tentar novamente.", "UNKNOWN");
  if (!key || Buffer.byteLength(key) < 32)
    throw new CatalogError(503, "RAMAL_VALIDACAO_INDISPONIVEL", "A validação de ramal ainda precisa ser configurada.");
  const path = `/api/instances/${encodeURIComponent(instance)}/extension-assignment`;
  const timestamp = String(Date.now());
  const nonce = randomUUID();
  const body = JSON.stringify({ operation: "telephony.extension.assign", ...command });
  const signature = createHmac("sha256", key).update(`${timestamp}\n${nonce}\n${path}\n${body}`).digest("hex");
  try {
    const response = await axios.post<{data: T & { conflict?: { operatorId: number; name: string } }}>(
      `${(process.env["INSTANCES_API_URL"] || "http://localhost:8000").replace(/\/$/, "")}${path}`,
      body, { timeout: 20000, maxRedirects: 0, maxContentLength: 65536, headers: {
        "Content-Type": "application/json", "x-tenant-timestamp": timestamp, "x-tenant-nonce": nonce, "x-tenant-signature": signature,
      } });
    if (!response.data?.data) throw unavailable();
    const conflict = response.data.data.conflict;
    if (conflict) throw new CatalogError(409, "RAMAL_EM_USO_NO_TURNO",
      `O operador ${conflict.name} (#${conflict.operatorId}) já usa este ramal no mesmo turno.`);
    return response.data.data;
  } catch (error) {
    if (error instanceof CatalogError) throw error;
    if (axios.isAxiosError(error)) {
      const code = error.response?.data?.code;
      if (code === "TENANT_EXTENSION_ASSIGNMENT_CHANGED")
        throw new CatalogError(409, "CRM_USER_CHANGED", "O cadastro mudou. Recarregue antes de continuar.");
      if (code === "TENANT_EXTENSION_SHIFT_UNAVAILABLE")
        throw new CatalogError(409, "CRM_SHIFT_UNAVAILABLE", "Expediente não encontrado. Recarregue os dados.");
      if (code === "TENANT_EXTENSION_PENDING_AGENDA")
        throw new CatalogError(409, "CRM_USER_PENDING_AGENDA", "Transfira as agendas pendentes antes de desativar o operador.");
      if (code === "TENANT_TRANSACTION_INVALID_REQUEST")
        throw new CatalogError(400, "RAMAL_INVALIDO", "Confira o ramal e os demais campos do operador.");
      if (error.response?.data?.outcome === "NOT_COMMITTED")
        throw new CatalogError(503, "RAMAL_VALIDACAO_INDISPONIVEL", "O CRM não confirmou a validação do ramal.");
    }
    throw unavailable();
  }
}
