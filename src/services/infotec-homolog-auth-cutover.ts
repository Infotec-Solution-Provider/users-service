import { readFileSync } from "node:fs";
import { UnauthenticatedError } from "@rgranatodutra/http-errors";

const marker = "/home/inpulse/.config/inpulse-admin/homolog/infotec-crm-auth-cutover";

/** Reject sessions issued against the previous Infotec CRM when the catalog target changes. */
export function requireInfotecHomologEpoch(instance: string, issuedAt = Math.floor(Date.now() / 1000)): void {
	if (process.env["ADMIN_ENVIRONMENT"] !== "homolog" || instance !== "infotec") return;

	let epoch: number;
	try {
		const raw = readFileSync(marker, "utf8").trim();
		epoch = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw error;
	}
	if (!Number.isSafeInteger(epoch) || !Number.isSafeInteger(issuedAt) || issuedAt < epoch)
		throw new UnauthenticatedError("sessão Infotec expirada; faça o login novamente");
}
