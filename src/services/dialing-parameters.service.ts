import { BadRequestError, ConflictError } from "@rgranatodutra/http-errors";
import instances from "./instances.service";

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
