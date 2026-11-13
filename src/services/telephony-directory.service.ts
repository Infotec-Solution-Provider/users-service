import { CatalogError } from "./crm-catalogs/contract";
import { executeQuery, TenantQueryError, type ExecuteQuery } from "./crm-catalogs/tenant-query.client";

export interface Extension { id: number; name: string; extension: string; version: number }
export interface TransferOption { key: string; name: string; extension: string; source: "operator" | "directory" }
export function extensionInput(input: unknown): { name: string; extension: string } {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new CatalogError(400, "EXTENSION_INVALID", "Informe nome e ramal.");
  const value = input as Record<string, unknown>;
  if (Object.keys(value).some(key => !["name", "extension"].includes(key)) || typeof value["name"] !== "string" || !value["name"].trim() || value["name"].trim().length > 100 || /[^\u0020-\u007e\u00a0-\u00ff]/.test(value["name"]) || typeof value["extension"] !== "string" || !/^[0-9]{1,16}$/.test(value["extension"]))
    throw new CatalogError(400, "EXTENSION_INVALID", "Informe nome (até 100 caracteres) e ramal interno (até 16 dígitos).");
  return { name: value["name"].trim(), extension: value["extension"] };
}
export function extensionId(raw: unknown): number {
  if (typeof raw !== "string" || !/^[1-9][0-9]{0,9}$/.test(raw) || Number(raw) > 2147483647) throw new CatalogError(400, "EXTENSION_INVALID", "Código de ramal inválido.");
  return Number(raw);
}
export class TelephonyDirectoryService {
  constructor(private readonly query: ExecuteQuery = executeQuery) {}
  private async safe<T>(action: () => Promise<T>, write = false): Promise<T> {
    try { return await action(); } catch (error) {
      if (error instanceof CatalogError) throw error;
      if (error instanceof TenantQueryError && error.code === "TENANT_DUPLICATE_KEY") throw new CatalogError(409, "EXTENSION_DUPLICATE", "Este ramal já está cadastrado.");
      throw new CatalogError(503, write ? "EXTENSION_WRITE_UNKNOWN" : "EXTENSION_UNAVAILABLE", write ? "Não foi possível confirmar a gravação. Atualize o cadastro antes de tentar novamente." : "Não foi possível consultar os ramais. Confira a preparação do cadastro no CRM.", ...(write ? ["UNKNOWN" as const] : []));
    }
  }
  list(instance: string): Promise<Extension[]> {
    return this.safe(() => this.query<Extension[]>(instance, "SELECT id,name,extension,version FROM telephony_extensions ORDER BY name,id LIMIT 1000", []));
  }
  async create(instance: string, input: unknown) {
    const value = extensionInput(input);
    return this.safe(async () => {
      const result = await this.query<{ affectedRows: number; insertId: number }>(instance, "INSERT INTO telephony_extensions (name,extension,version) VALUES (?,?,1)", [value["name"], value["extension"]]);
      if (result.affectedRows !== 1 || !Number.isSafeInteger(result.insertId)) throw new Error("unacknowledged");
      return { id: result.insertId, ...value, version: 1 };
    }, true);
  }
  async change(instance: string, id: number, input: unknown, remove = false) {
    const value = input as Record<string, unknown>;
    if (!value || typeof value !== "object" || Array.isArray(value) || !Number.isInteger(value["version"]) || Number(value["version"]) < 1 || Object.keys(value).some(key => !(remove ? ["version"] : ["name", "extension", "version"]).includes(key))) throw new CatalogError(400, "EXTENSION_INVALID", "Atualize o registro antes de alterá-lo.");
    const fields = remove ? null : extensionInput({ name: value["name"], extension: value["extension"] });
    return this.safe(async () => {
      const result = await this.query<{ affectedRows: number }>(instance, remove ? "DELETE FROM telephony_extensions WHERE id=? AND version=?" : "UPDATE telephony_extensions SET name=?,extension=?,version=version+1 WHERE id=? AND version=?", fields ? [fields.name, fields.extension, id, value["version"]] : [id, value["version"]]);
      if (result.affectedRows !== 1) throw new CatalogError(409, "EXTENSION_CHANGED", "O ramal mudou ou foi excluído. Atualize o cadastro.");
      return fields ? { id, ...fields, version: Number(value["version"]) + 1 } : undefined;
    }, true);
  }
  async options(instance: string): Promise<TransferOption[]> {
    return this.safe(async () => {
      // Explicit projection: credentials, login and raw SIP configuration never leave this service.
      const operators = await this.query<{ id: number; name: string; extension: string }[]>(instance, "SELECT op.CODIGO AS id,op.NOME AS name,sip.RAMAL_SIP AS extension FROM operadores op INNER JOIN operadores_config_sip sip ON sip.COD_OPERADOR=op.CODIGO WHERE op.ATIVO='SIM' AND sip.RAMAL_SIP REGEXP '^[0-9]{1,16}$' ORDER BY op.NOME,op.CODIGO LIMIT 1000", []);
      const directory = await this.list(instance);
      const options: TransferOption[] = [], seen = new Set<string>();
      for (const [source, rows] of [["operator", operators], ["directory", directory]] as const) for (const row of rows) {
        if (seen.has(row.extension)) continue;
        seen.add(row.extension); options.push({ key: `${source}:${row.id}`, name: row.name, extension: row.extension, source });
      }
      return options;
    });
  }
}
