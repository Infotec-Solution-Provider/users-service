interface CatalogSession { instance: string; userId: number; role: string }
export type Row = Record<string, string | number | null>;
export class CatalogError extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string, public readonly outcome?: "UNKNOWN") { super(message); }
}
function invalid(message = "Dados inválidos."): never { throw new CatalogError(400, "CRM_CATALOG_INVALID", message); }
export function object(input: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input) || ![Object.prototype, null].includes(Object.getPrototypeOf(input)) || Object.keys(input).some(key => !keys.includes(key))) return invalid();
  return input as Record<string, unknown>;
}
export function admin(session: unknown): asserts session is CatalogSession {
  if (!session || typeof session !== "object") throw new CatalogError(401, "CRM_CATALOG_UNAUTHENTICATED", "Autenticação necessária.");
  const value = session as Partial<CatalogSession>;
  if (typeof value.instance !== "string" || !value.instance.trim() || !Number.isSafeInteger(value.userId) || Number(value.userId) <= 0) throw new CatalogError(401, "CRM_CATALOG_UNAUTHENTICATED", "Sessão inválida.");
  if (value.role !== "ADMIN") throw new CatalogError(403, "CRM_CATALOG_FORBIDDEN", "Acesso restrito a administradores.");
}
function integer(value: unknown, positive = false): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < (positive ? 1 : -2147483648) || value > 2147483647) return invalid("Código ou número inválido.");
  return value;
}
export function id(value: unknown): number {
  if (typeof value !== "string" || !/^(?:0|-?[1-9]\d*)$/.test(value)) return invalid("Código inválido.");
  return integer(Number(value));
}
