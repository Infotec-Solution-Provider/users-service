import type { ErrorRequestHandler, RequestHandler } from "express";
import { CatalogError } from "../services/crm-catalogs/contract";
import { assertOdimCrmAccess } from "../services/user-registration-access";

export function odimCrmAdmin(
  feature: string,
  assertAccess = assertOdimCrmAccess,
): RequestHandler {
  return async (req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    const authorization = req.headers.authorization;
    if (!authorization) {
      throw new CatalogError(401, "CRM_UNAUTHENTICATED", "Sessão inválida.");
    }
    await assertAccess(req.session, authorization, feature);
    next();
  };
}

export const odimCrmAdminError: ErrorRequestHandler = (error, _req, res, next) => {
  if (!(error instanceof CatalogError)) return next(error);
  res.status(error.status).json({
    message: error.message,
    code: error.code,
    ...(error.outcome ? { outcome: error.outcome } : {}),
  });
};
