import { createHash } from "node:crypto";
import { admin, CatalogError, integer, invalid, object } from "./crm-catalogs/contract";
import { executeQuery, TenantQueryError, type ExecuteQuery } from "./crm-catalogs/tenant-query.client";
import { ODIM_PASSWORD_UNCHANGED } from "../utils/user-directory-user";

type Operator = {
  login: string | null;
  profile: string | null;
  active: string | null;
  canChange: string | null;
  legacyDate: string | null;
  revision: number | null;
  validUntil: string | null;
  revokedThrough: number | string;
};
type Shape = { migrated: boolean; hasLegacyDate: boolean; hasPermission: boolean; maxPassword: number };
type Identity = { instance: string; userId: number; impersonatorId?: number };
type WriteResult = { affectedRows: number };
const unavailable = () => new CatalogError(503, "CRM_ACCESS_UNAVAILABLE", "Não foi possível verificar as permissões de acesso. Recarregue a ficha.");
const changed = () => new CatalogError(409, "CRM_ACCESS_CHANGED", "A validade ou a conta mudou. Recarregue antes de continuar.");
const denied = () => new CatalogError(403, "CRM_ACCESS_DENIED", "Você não tem permissão para realizar esta operação.");
const uncertain = () => new CatalogError(503, "CRM_ACCESS_UNKNOWN", "Não foi possível confirmar a gravação. Confira os dados antes de tentar novamente.", "UNKNOWN");
const civilTime = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
});

function isDate(date: unknown): date is string {
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date) || date < "1000-01-01") return false;
  const ms = Date.parse(date + "T00:00:00Z");
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === date;
}

// Resolve the first instant of the next civil day, independently of the host time zone.
export function expiresAfter(date: string): number {
  if (!isDate(date)) throw unavailable();
  const nextDay = Date.parse(date + "T00:00:00Z") + 86_400_000;
  const probe = nextDay + 3 * 3_600_000;
  const parts = Object.fromEntries(civilTime.formatToParts(probe).map(p => [p.type, p.value]));
  const civil = Date.UTC(+parts["year"]!, +parts["month"]! - 1, +parts["day"]!,
    +parts["hour"]!, +parts["minute"]!, +parts["second"]!);
  return probe + nextDay - civil;
}

function exempt(row: Operator) {
  return row.profile === "ADMIN" && row.login?.toUpperCase() === "INFOTEC";
}

function effective(row: Operator) {
  const revokedThrough = Number(row.revokedThrough);
  if (!Number.isSafeInteger(revokedThrough) || revokedThrough < 0) throw unavailable();
  return {
    canChangePassword: row.canChange === "SIM",
    expiresAt: !exempt(row) && row.validUntil !== null ? expiresAfter(row.validUntil) : null,
    revokedThrough,
  };
}

function view(instance: string, operatorId: number, row: Operator, now: number) {
  const legacy = isDate(row.legacyDate) ? row.legacyDate : null;
  const date = exempt(row) ? null : row.revision ? row.validUntil : legacy;
  const status = exempt(row) ? "exempt" : !date ? "none" : !row.revision ? "pending" :
    expiresAfter(date) <= now ? "expired" : "valid";
  const version = createHash("sha256").update(JSON.stringify([instance, operatorId,
    row.login, row.profile, row.legacyDate, row.revision, row.validUntil])).digest("hex");
  return { date, status, version };
}

export class OperatorAccessService {
  // Cache only installed schema capabilities, never a permission or an expiration decision.
  private readonly schemas = new Map<string, Shape>();

  constructor(private readonly query: ExecuteQuery = executeQuery, private readonly clock = Date.now) {}

  private async schema(instance: string): Promise<Shape> {
    const cached = this.schemas.get(instance);
    if (cached) return cached;
    const cols = await this.query<{name: string; width: number | null}[]>(instance,
      `SELECT UPPER(COLUMN_NAME) AS name, CHARACTER_MAXIMUM_LENGTH AS width
         FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='operadores'
          AND COLUMN_NAME IN ('CODIGO','SENHA','EXPIRA_EM','ALTERA_SENHA','CRM_REVOGADO_ATE')`, []);
    if (!Array.isArray(cols) || !cols.some(c => c.name === "CODIGO")) throw unavailable();
    const has = (name: string) => cols.some(c => c.name === name);
    const shape = { migrated: has("CRM_REVOGADO_ATE"), hasLegacyDate: has("EXPIRA_EM"),
      hasPermission: has("ALTERA_SENHA"), maxPassword: Number(cols.find(c => c.name === "SENHA")?.width ?? 0) };
    if (shape.migrated) this.schemas.set(instance, shape);
    return shape;
  }

  private async read(instance: string, operatorId: number, actorId?: number): Promise<Operator> {
    const schema = await this.schema(instance);
    if (!schema.migrated && actorId !== undefined) throw unavailable();
    const [row] = await this.query<Operator[]>(instance,
      `SELECT o.LOGIN AS login, o.NIVEL AS profile, o.ATIVO AS active,
       ${schema.hasPermission && schema.migrated ? "o.ALTERA_SENHA" : "NULL"} AS canChange,
       ${schema.hasLegacyDate ? "CAST(o.EXPIRA_EM AS CHAR)" : "NULL"} AS legacyDate,
       ${schema.migrated ? `v.revision, CAST(v.valid_until AS CHAR) AS validUntil,
           GREATEST(o.CRM_REVOGADO_ATE,COALESCE(v.revoked_through,0)) AS revokedThrough` :
           "NULL AS revision, NULL AS validUntil, 0 AS revokedThrough"}
       FROM operadores o
       ${schema.migrated ? "LEFT JOIN crm_operator_validity v ON v.operator_id=o.CODIGO" : ""}
       ${actorId !== undefined ? "INNER JOIN operadores a ON a.CODIGO=? AND a.ATIVO='SIM' AND a.NIVEL='ADMIN'" : ""}
       WHERE o.CODIGO=? ${schema.migrated ? "ORDER BY v.revision DESC" : ""} LIMIT 1`,
      actorId !== undefined ? [actorId, operatorId] : [operatorId]);
    if (!row) throw new CatalogError(404, "CRM_USER_NOT_FOUND", "Usuário não encontrado ou indisponível.");
    return row;
  }

  async forSession(instance: string, userId: number) {
    const row = await this.read(instance, userId);
    if (row.active !== "SIM") throw denied();
    return effective(row);
  }

  async validity(session: unknown, operatorId: number) {
    admin(session);
    integer(operatorId, true);
    return view(session.instance, operatorId, await this.read(session.instance, operatorId, session.userId), this.clock());
  }

  async decide(session: unknown, operatorId: number, input: unknown) {
    admin(session);
    integer(operatorId, true);
    const { action, date, version } = object(input, ["action", "date", "version"]);
    if (action !== "confirm" && action !== "set" && action !== "clear") return invalid();
    if (action === "clear" ? date !== null : !isDate(date)) return invalid("Informe uma data de validade válida.");
    const { instance, userId } = session;
    const row = await this.read(instance, operatorId, userId);
    const now = this.clock();
    const before = view(instance, operatorId, row, now);
    if (exempt(row)) throw new CatalogError(403, "CRM_SUPERVISOR_EXEMPT", "O supervisor INFOTEC não possui vencimento.");
    if (before.version !== version) throw changed();
    if (action === "confirm" && (before.status !== "pending" || date !== before.date)) throw changed();
    if (action === "set" && before.status === "pending" && date === before.date)
      return invalid("Use Confirmar validade para ativar a data antiga.");
    const deadline = date === null ? null : expiresAfter(date as string);
    const previous = effective(row);
    // Sessions from before a lapse must not become usable again on renewal.
    const revoked = Math.max(previous.revokedThrough,
      previous.expiresAt !== null && previous.expiresAt <= now ? Math.floor(previous.expiresAt / 1000) : 0,
      deadline !== null && deadline <= now ? Math.floor(now / 1000) : 0);
    const schema = await this.schema(instance);
    const revision = Number(row.revision ?? 0) + 1;
    // The unique (operator_id,revision) serializes competing decisions. Check the
    // operator and actor in the same statement, including the original Delphi date.
    try {
      const result = await this.query<WriteResult>(instance,
        `INSERT INTO crm_operator_validity
          (operator_id,revision,actor_id,decision,previous_date,valid_until,revoked_through,created_at)
          SELECT o.CODIGO,?,a.CODIGO,?,?,?,?,UTC_TIMESTAMP()
          FROM operadores o JOIN operadores a ON a.CODIGO=? AND a.ATIVO='SIM' AND a.NIVEL='ADMIN'
          WHERE o.CODIGO=? AND BINARY o.LOGIN <=> BINARY ? AND o.NIVEL <=> ?
          ${schema.hasLegacyDate ? "AND CAST(o.EXPIRA_EM AS CHAR) <=> ?" : ""}`,
        [revision, action, before.date, date, revoked, userId, operatorId, row.login, row.profile,
          ...(schema.hasLegacyDate ? [row.legacyDate] : [])]);
      if (result.affectedRows !== 1) throw changed();
    } catch (err) {
      if (err instanceof CatalogError) throw err;
      if (err instanceof TenantQueryError && err.code === "TENANT_DUPLICATE_KEY") throw changed();
      throw uncertain();
    }
    return view(instance, operatorId, { ...row, revision, validUntil: date as string | null }, now);
  }

  async changePassword(session: Identity, input: unknown) {
    if (session.impersonatorId != null) throw denied();
    const { currentPassword, newPassword, confirmPassword } = object(input, ["currentPassword","newPassword","confirmPassword"]);
    const { instance, userId } = session;
    const shape = await this.schema(instance);
    if (!shape.migrated || !shape.hasPermission) throw denied();
    if (typeof currentPassword !== "string" || !currentPassword || currentPassword.length > shape.maxPassword ||
        typeof newPassword !== "string" || !newPassword || newPassword.length > shape.maxPassword ||
        /[^\u0020-\u007e\u00a0-\u00ff]/.test(newPassword) || newPassword === ODIM_PASSWORD_UNCHANGED)
      return invalid("Confira as senhas e os caracteres aceitos no CRM.");
    if (newPassword !== confirmPassword) return invalid("A confirmação da nova senha não confere.");
    if (currentPassword === newPassword) return invalid("A nova senha deve ser diferente da atual.");
    const access = await this.forSession(instance, userId);
    if (!access.canChangePassword || (access.expiresAt !== null && access.expiresAt <= this.clock())) throw denied();
    // Use the same comparison as login. Validate credentials and permission at write time.
    const result = await this.query<WriteResult>(instance,
      `UPDATE operadores SET SENHA=?, CRM_REVOGADO_ATE=GREATEST(CRM_REVOGADO_ATE,?)
       WHERE CODIGO=? AND ATIVO='SIM' AND ALTERA_SENHA='SIM' AND SENHA=? AND SENHA<>?`,
      [newPassword, Math.floor(this.clock()/1000), userId, currentPassword, newPassword]).catch(() => {throw uncertain()});
    if (result.affectedRows !== 1) return invalid("Confira a senha atual e escolha uma nova senha diferente.");
  }
}

export const operatorAccess = new OperatorAccessService();
export function getOperatorAccess(instance: string, userId: number) {
  return operatorAccess.forSession(instance, userId);
}
