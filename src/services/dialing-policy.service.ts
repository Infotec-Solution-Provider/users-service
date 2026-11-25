import { BadRequestError, ConflictError } from "@rgranatodutra/http-errors";
import instances from "./instances.service";

export const defaultDialingPolicy = {
  delphiDialing: false, outsidePrefix: "", ninthDigit: false, autoConnect: false, autoNext: false,
};
type DialingPolicy = typeof defaultDialingPolicy;
type Row = { delphi_dialing: number; outside_prefix: string; ninth_digit: number; auto_connect: number; auto_next: number; };
type ParameterRow = {
  DDD_LOCAL: string | null;
  OPERADORA_LOCAL: string | null;
  INTERVALO_CHAMADAS: number | null;
};
type DialingParameters = {
  localDdd: string | null;
  carrier: string | null;
  intervalSeconds: number | null;
};

const localDddPattern = /^[1-9][0-9]$/;
const carrierPattern = /^[0-9]{0,4}$/;
const maxIntervalSeconds = 86400;
const missingParameters = "A empresa precisa ter um único cadastro de parâmetros de telefonia.";

async function readParameterRow(instance: string) {
  const rows = await instances.executeQuery<ParameterRow[]>(instance,
    "SELECT DDD_LOCAL,OPERADORA_LOCAL,INTERVALO_CHAMADAS FROM parametros LIMIT 2", []);
  if (rows.length !== 1) throw new ConflictError(missingParameters);
  return rows[0]!;
}

function validInterval(value: number | null): value is number {
  return value !== null && Number.isSafeInteger(value) && value >= 0 && value <= maxIntervalSeconds;
}

export async function readDialingParameters(instance: string): Promise<DialingParameters> {
  const row = await readParameterRow(instance);
  return {
    localDdd: row.DDD_LOCAL,
    carrier: row.OPERADORA_LOCAL,
    intervalSeconds: row.INTERVALO_CHAMADAS === null ? null : Number(row.INTERVALO_CHAMADAS),
  };
}

export async function saveDialingParameters(instance: string, value: unknown): Promise<DialingParameters> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new BadRequestError("Informe os parâmetros de discagem.");

  const { localDdd, carrier, intervalSeconds, previous } = value as DialingParameters & { previous?: DialingParameters };
  if (typeof localDdd !== "string" || !localDddPattern.test(localDdd))
    throw new BadRequestError("Informe um DDD local válido com dois dígitos.");
  if (typeof carrier !== "string" || !/^[0-9]{0,3}$/.test(carrier))
    throw new BadRequestError("Informe um código de operadora com até três dígitos ou deixe o campo vazio.");
  if (!validInterval(intervalSeconds))
    throw new BadRequestError("Informe um intervalo inteiro de 0 a 86400 segundos.");
  if (!previous || [previous.localDdd, previous.carrier].some(field => field !== null && typeof field !== "string") ||
      (previous.intervalSeconds !== null && !Number.isSafeInteger(previous.intervalSeconds)))
    throw new BadRequestError("Atualize os parâmetros de discagem antes de salvar.");

  const { affectedRows } = await instances.executeQuery<{ affectedRows: number }>(instance, `
    UPDATE parametros AS current_parameters
    LEFT JOIN parametros AS other_parameters ON other_parameters.CODIGO <> current_parameters.CODIGO
    SET current_parameters.DDD_LOCAL = ?, current_parameters.OPERADORA_LOCAL = ?,
        current_parameters.INTERVALO_CHAMADAS = ?
    WHERE other_parameters.CODIGO IS NULL
      AND current_parameters.DDD_LOCAL <=> ?
      AND current_parameters.OPERADORA_LOCAL <=> ?
      AND current_parameters.INTERVALO_CHAMADAS <=> ?`,
  [localDdd, carrier, intervalSeconds, previous.localDdd, previous.carrier, previous.intervalSeconds]);

  if (affectedRows !== 1) {
    const current = await readDialingParameters(instance);
    if (current.localDdd === localDdd && current.carrier === carrier && current.intervalSeconds === intervalSeconds)
      return current;
    throw new ConflictError("Os parâmetros de discagem mudaram. Recarregue a tela antes de salvar.");
  }
  return { localDdd, carrier, intervalSeconds };
}

async function installed(instance: string) {
  const rows = await instances.executeQuery<unknown[]>(instance,
    "SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='telephony_dialing_policy'", []);
  return rows.length > 0;
}

export async function readDialingPolicy(instance: string) {
  if (!await installed(instance)) return { ...defaultDialingPolicy, available: false };
  const [row] = await instances.executeQuery<Row[]>(instance,
    "SELECT delphi_dialing,outside_prefix,ninth_digit,auto_connect,auto_next FROM telephony_dialing_policy WHERE id=1", []);
  return row ? {
    delphiDialing: Number(row.delphi_dialing) === 1, outsidePrefix: row.outside_prefix,
    ninthDigit: Number(row.ninth_digit) === 1, autoConnect: Number(row.auto_connect) === 1,
    autoNext: Number(row.auto_next) === 1, available: true,
  } : { ...defaultDialingPolicy, available: true };
}

export async function saveDialingPolicy(instance: string, userId: number, value: unknown) {
  const keys = Object.keys(defaultDialingPolicy);
  const policy = value as DialingPolicy;
  if (!policy || typeof policy !== "object" || Array.isArray(policy) ||
      Object.keys(policy).length !== keys.length ||
      keys.some(key => typeof policy[key as keyof DialingPolicy] !== typeof defaultDialingPolicy[key as keyof DialingPolicy]) ||
      !/^[0-9]{0,8}$/.test(policy.outsidePrefix))
    throw new BadRequestError("Informe opções válidas e um prefixo de saída com até oito dígitos.");
  if (!await installed(instance)) throw new BadRequestError("A configuração de discagem ainda precisa ser instalada no CRM.");
  if (policy.delphiDialing || policy.autoNext) {
    const { localDdd, carrier, intervalSeconds } = await readDialingParameters(instance);
    if (policy.delphiDialing && (!localDddPattern.test(localDdd ?? "") || carrier === null || !carrierPattern.test(carrier)))
      throw new BadRequestError("Confira o DDD local e salve Parâmetros de discagem. O código da operadora pode ficar vazio.");
    if (policy.autoNext && !validInterval(intervalSeconds))
      throw new BadRequestError("Preencha e salve o intervalo entre chamadas em Parâmetros de discagem.");
  }
  await instances.executeQuery(instance, `INSERT INTO telephony_dialing_policy
    (id,delphi_dialing,outside_prefix,ninth_digit,auto_connect,auto_next,updated_by) VALUES (1,?,?,?,?,?,?)
    ON DUPLICATE KEY UPDATE delphi_dialing=VALUES(delphi_dialing),outside_prefix=VALUES(outside_prefix),
    ninth_digit=VALUES(ninth_digit),auto_connect=VALUES(auto_connect),auto_next=VALUES(auto_next),updated_by=VALUES(updated_by)`,
  [Number(policy.delphiDialing), policy.outsidePrefix, Number(policy.ninthDigit), Number(policy.autoConnect), Number(policy.autoNext), userId]);
  return readDialingPolicy(instance);
}
