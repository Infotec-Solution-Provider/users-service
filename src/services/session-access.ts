import { InternalServerError, UnauthenticatedError } from "@rgranatodutra/http-errors";
import type { Response } from "express";
import { getOperatorAccess } from "./operator-access.service";
import { CatalogError } from "./crm-catalogs/contract";

export class OperatorAccessError extends UnauthenticatedError {
	constructor(public readonly code: "CRM_ACCESS_EXPIRED" | "CRM_ACCESS_REVOKED") {
		super(code === "CRM_ACCESS_EXPIRED"
			? "Seu acesso venceu. Peça a renovação ao administrador."
			: "Sua sessão foi encerrada. Entre novamente.");
	}

	public override sendResponse(res: Response): void {
		res.set("Cache-Control", "no-store").status(401).json({ code: this.code, message: this.message });
	}
}

export class AccessUnavailableError extends InternalServerError {
	public override sendResponse(res: Response): void {
		res.set("Cache-Control", "no-store").status(503).json({ code: "CRM_ACCESS_UNAVAILABLE", message: this.message });
	}
}

async function readAccess(instance: string, userId: number) {
	try {
		return await getOperatorAccess(instance, userId);
	} catch (error) {
		if (error instanceof CatalogError && (error.status === 403 || error.status === 404))
			throw new OperatorAccessError("CRM_ACCESS_REVOKED");
		throw new AccessUnavailableError("Não foi possível verificar o acesso. Tente novamente.");
	}
}

export interface SessionAccess {
	accessExpiresAt: number | null;
	canChangePassword: boolean;
}

/** The original login time is retained across every token rotation. */
export async function resolveSessionAccess(
	instance: string, userId: number, authenticatedAt: number | undefined, impersonatorId?: number,
): Promise<SessionAccess> {
	const [operator, actor] = await Promise.all([
		readAccess(instance, userId),
		impersonatorId ? readAccess(instance, impersonatorId) : null,
	]);
	const accessExpiresAt = actor?.expiresAt == null ? operator.expiresAt
		: Math.min(actor.expiresAt, operator.expiresAt ?? Infinity);
	if (accessExpiresAt !== null && Date.now() >= accessExpiresAt) throw new OperatorAccessError("CRM_ACCESS_EXPIRED");
	const cutoff = Math.max(operator.revokedThrough, actor?.revokedThrough ?? 0);
	if (cutoff > 0 && (!Number.isSafeInteger(authenticatedAt) || Number(authenticatedAt) <= cutoff))
		throw new OperatorAccessError("CRM_ACCESS_REVOKED");
	return { accessExpiresAt, canChangePassword: !actor && operator.canChangePassword };
}
