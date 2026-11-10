import { InternalServerError } from "@rgranatodutra/http-errors";
import instancesService from "./instances.service";
import { isOdimDirectoryTenant } from "../utils/user-directory-user";

type Query = (instance: string, sql: string, parameters: unknown[]) => Promise<unknown>;
type Capability = { exists: boolean; expiresAt: number } | { pending: Promise<boolean> };
const CACHE_TTL_MS = 15_000;
const COLUMN = "DESATIVAR_EXIBICAO_WHATS";

export class UserDirectoryCapabilities {
  private readonly cache = new Map<string, Capability>();

  constructor(
    private readonly query: Query = (instance, sql, parameters) => instancesService.executeQuery(instance, sql, parameters),
    private readonly now: () => number = Date.now,
  ) {}

  public async requiresVisibilityFilter(instance: string): Promise<boolean> {
    // Preserve the deployed contract for all other tenants without another SQL call.
    if (!isOdimDirectoryTenant(instance)) return true;
    const tenant = "odim";
    const cached = this.cache.get(tenant);
    if (cached && "pending" in cached) return cached.pending;
    if (cached && "exists" in cached && cached.expiresAt > this.now()) return cached.exists;

    const pending = this.read(tenant).then((exists) => {
      this.cache.set(tenant, { exists, expiresAt: this.now() + CACHE_TTL_MS });
      return exists;
    }).catch(() => {
      this.cache.delete(tenant);
      // An unavailable/malformed capability is not evidence that the column is absent.
      throw new InternalServerError("could not verify user directory schema");
    });
    this.cache.set(tenant, { pending });
    return pending;
  }

  private async read(instance: string): Promise<boolean> {
    const rows = await this.query(instance,
      "SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ? LIMIT 1",
      ["operadores", COLUMN]);
    if (!Array.isArray(rows) || rows.length > 1) throw new Error("invalid capability result");
    if (rows.length === 0) return false;
    const row = rows[0] as Record<string, unknown> | null;
    if (!row || typeof row !== "object" || row["COLUMN_NAME"] !== COLUMN) throw new Error("invalid capability result");
    return true;
  }
}

export default new UserDirectoryCapabilities();
