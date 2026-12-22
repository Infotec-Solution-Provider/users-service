import axios from "axios";
import { createHmac, randomUUID } from "node:crypto";
import { admin, integer, object, CatalogError } from "./crm-catalogs/contract";

interface OperatorFilters {
  ddd: number[];
  states: string[];
  available: { ddd: boolean; states: boolean };
  version: string;
}

const errors: Record<string, [number, string]> = {
  INVALID: [400, "Confira as listas de DDDs e UFs."],
  FORBIDDEN: [403, "Apenas administradores ativos podem alterar estes filtros."],
  NOT_FOUND: [404, "Usuário não encontrado."],
  CHANGED: [409, "Os filtros mudaram. Recarregue antes de salvar."],
  UNAVAILABLE: [503, "Esta configuração de filtros está indisponível para o operador."],
};

export async function operatorFilters(session: unknown, operatorId: number, input?: unknown): Promise<OperatorFilters> {
  admin(session);
  integer(operatorId, true);
  const payload = input === undefined ? undefined : object(input, ["changes", "version"]);
  if (payload && (payload["changes"] === undefined || payload["version"] === undefined)) {
    throw new CatalogError(400, "CRM_OPERATOR_FILTERS_INVALID", errors["INVALID"]![1]);
  }
  const key = process.env["TENANT_TRANSACTION_SECRET"];
  if (!key || Buffer.byteLength(key) < 32)
    throw new CatalogError(503, "CRM_OPERATOR_FILTERS_UNAVAILABLE", errors["UNAVAILABLE"]![1]);
  const path = `/api/instances/${encodeURIComponent(session.instance)}/transactions`;
  const timestamp = String(Date.now());
  const nonce = randomUUID();
  const body = JSON.stringify({ operation: "crm.user.operationalFilters", actorId: session.userId, operatorId, ...payload });
  const signature = createHmac("sha256", key).update(`${timestamp}\n${nonce}\n${path}\n${body}`).digest("hex");
  try {
    const response = await axios.post<{ data: OperatorFilters }>(
      `${(process.env["INSTANCES_API_URL"] || "http://localhost:8000").replace(/\/$/, "")}${path}`, body,
      { timeout: 20000, maxRedirects: 0, maxContentLength: 65536, maxBodyLength: 16384,
        headers: { "Content-Type": "application/json", "x-tenant-timestamp": timestamp, "x-tenant-nonce": nonce, "x-tenant-signature": signature } },
    );
    if (response.data?.data) return response.data.data;
  } catch (error) {
    if (axios.isAxiosError(error)) {
      const reply = error.response?.data;
      const prefix = "TENANT_OPERATOR_FILTERS_";
      const reason = typeof reply?.code === "string" && reply.code.startsWith(prefix) ? reply.code.slice(prefix.length) : "";
      const known = errors[reason];
      if (known) throw new CatalogError(known[0], "CRM_OPERATOR_FILTERS_" + reason, known[1]);
      if (reply?.outcome === "NOT_COMMITTED")
        throw new CatalogError(503, "CRM_OPERATOR_FILTERS_UNAVAILABLE", errors["UNAVAILABLE"]![1]);
    }
  }
  if (payload) throw new CatalogError(503, "CRM_OPERATOR_FILTERS_WRITE_UNKNOWN",
    "Os filtros podem ter sido gravados. Recarregue antes de tentar novamente.", "UNKNOWN");
  throw new CatalogError(503, "CRM_OPERATOR_FILTERS_UNAVAILABLE", errors["UNAVAILABLE"]![1]);
}
