import { BadRequestError } from "@rgranatodutra/http-errors";

export const ODIM_PASSWORD_UNCHANGED = "__INPULSE_ODIM_PASSWORD_UNCHANGED__";

/** Match the reviewed MySQL aliases without folding distinct letters such as ø, đ or dotless ı. */
export function isOdimDirectoryTenant(instance: string): boolean {
  return instance.normalize("NFKD").replace(/[\p{M}\p{Cf}]/gu, "").trim().toLowerCase() === "odim";
}

/** Only directory responses change; authentication and dedicated SIP endpoints keep their contracts. */
export function directoryUser<T>(instance: string, user: T): T {
  if (!isOdimDirectoryTenant(instance) || !user || typeof user !== "object") return user;
  const safe = Object.fromEntries(Object.entries(user).filter(([key]) =>
    !/SENHA|PASSWORD|TOKEN|SECRET|(?:^|_)(?:SIP_?KEY|API_?KEY|CREDENTIALS?|PRIVATE_?KEY|ACCESS_?KEY)(?:_|$)/i.test(key)));
  // The deployed edit form requires a nonempty password and sends its whole draft.
  // This reserved value round-trips as "unchanged", never as an actual credential.
  return { ...safe, SENHA: ODIM_PASSWORD_UNCHANGED } as T;
}

export function directoryUserUpdate<T>(instance: string, payload: T): T {
  if (!isOdimDirectoryTenant(instance) || !payload || typeof payload !== "object" || Array.isArray(payload)) return payload;
  return Object.fromEntries(Object.entries(payload).filter(([key, value]) =>
    !(key.toUpperCase() === "SENHA" && value === ODIM_PASSWORD_UNCHANGED))) as T;
}

export function directoryPasswordProvided(instance: string, payload: Record<string, unknown> | null | undefined): boolean {
  if (!isOdimDirectoryTenant(instance)) return payload?.["SENHA"] !== undefined;
  return !!payload && Object.entries(payload).some(([key, value]) => key.toUpperCase() === "SENHA" && value !== undefined);
}

export function rejectReservedDirectoryPassword(instance: string, payload: unknown): void {
  if (!isOdimDirectoryTenant(instance) || !payload || typeof payload !== "object" || Array.isArray(payload)) return;
  if (Object.entries(payload).some(([key, value]) => key.toUpperCase() === "SENHA" && value === ODIM_PASSWORD_UNCHANGED)) {
    throw new BadRequestError("the unchanged password placeholder cannot create a user");
  }
}
