import { BadRequestError } from "@rgranatodutra/http-errors";
import instances from "./instances.service";

export const defaultDialingPolicy = {
  delphiDialing: false, outsidePrefix: "", ninthDigit: false, autoConnect: false, autoNext: false,
};
type DialingPolicy = typeof defaultDialingPolicy;
type Row = { delphi_dialing: number; outside_prefix: string; ninth_digit: number; auto_connect: number; auto_next: number; };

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
    const rows = await instances.executeQuery<Array<{ DDD_LOCAL: string; OPERADORA_LOCAL: string; INTERVALO_CHAMADAS: number }>>(instance,
      "SELECT DDD_LOCAL,OPERADORA_LOCAL,INTERVALO_CHAMADAS FROM parametros LIMIT 2", []);
    const row = rows[0];
    if (!row || rows.length !== 1 ||
        (policy.delphiDialing && (!/^[1-9][0-9]$/.test(row.DDD_LOCAL ?? "") || !/^[0-9]{0,4}$/.test(row.OPERADORA_LOCAL ?? ""))) ||
        (policy.autoNext && (row.INTERVALO_CHAMADAS == null || !Number.isInteger(Number(row.INTERVALO_CHAMADAS)) || Number(row.INTERVALO_CHAMADAS) < 0)))
      throw new BadRequestError("Confira DDD, operadora e intervalo entre chamadas no cadastro de parâmetros do CRM.");
  }
  await instances.executeQuery(instance, `INSERT INTO telephony_dialing_policy
    (id,delphi_dialing,outside_prefix,ninth_digit,auto_connect,auto_next,updated_by) VALUES (1,?,?,?,?,?,?)
    ON DUPLICATE KEY UPDATE delphi_dialing=VALUES(delphi_dialing),outside_prefix=VALUES(outside_prefix),
    ninth_digit=VALUES(ninth_digit),auto_connect=VALUES(auto_connect),auto_next=VALUES(auto_next),updated_by=VALUES(updated_by)`,
  [Number(policy.delphiDialing), policy.outsidePrefix, Number(policy.ninthDigit), Number(policy.autoConnect), Number(policy.autoNext), userId]);
  return readDialingPolicy(instance);
}
