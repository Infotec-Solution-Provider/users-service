import { Router, type ErrorRequestHandler } from "express";
import isAuthenticated from "../middlewares/is-authenticated.middleware";
import { crmTenantAuthentication } from "../middlewares/crm-tenant-scope.middleware";
import authService from "../services/auth.service";
import { CatalogError } from "../services/crm-catalogs/contract";
import { assertRegistrationAccess, registrationFeature } from "../services/user-registration-access";
import registration, { UserRegistrationService } from "../services/user-registration.service";

export function createUserRegistrationRouter(
  service: UserRegistrationService = registration,
  authenticator = isAuthenticated,
  revoke = authService.revokeUserSessions.bind(authService),
  assertAccess = assertRegistrationAccess,
) {
  const router = Router();
  const authenticate = crmTenantAuthentication(authenticator);

  router.use((_req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    next();
  });

  router.use((req, res, next) => {
    if (!req.headers.authorization) {
      res.status(401).json({ code: "CRM_UNAUTHENTICATED", message: "Sessão inválida." });
      return;
    }
    next();
  });

  router.use(authenticate, async (req, _res, next) => {
    await assertAccess(req.session, req.headers.authorization!);
    next();
  });

  router.get("/schema", async (req, res) => {
    res.json({ data: await service.schema(req.session) });
  });

  router.get("/:id", async (req, res) => {
    res.json({ data: await service.detail(req.session, req.params["id"]) });
  });

  router.post("/", async (req, res) => {
    res.status(201).json({ data: await service.create(req.session, req.body) });
  });

  router.patch("/:id", async (req, res) => {
    const data = await service.patch(req.session, req.params["id"], req.body);
    if (["SENHA", "NIVEL", "ATIVO"].some((key) => Object.hasOwn(req.body.changes, key))) {
      try {
        await revoke(req.session.instance, Number(req.params["id"]));
      } catch {
        throw new CatalogError(
          503,
          "CRM_USER_WRITE_UNKNOWN",
          "Cadastro salvo. Não foi possível confirmar a atualização das sessões. Recarregue antes de continuar.",
          "UNKNOWN",
        );
      }
    }
    res.json({ data });
  });

  const handleCatalogError: ErrorRequestHandler = (error, _req, res, next) => {
    if (!(error instanceof CatalogError)) {
      next(error);
      return;
    }
    res.status(error.status).json({
      code: error.code,
      message: error.message,
      ...(error.code === "FEATURE_DISABLED" ? { feature: registrationFeature } : {}),
      ...(error.outcome ? { outcome: error.outcome } : {}),
    });
  };
  router.use(handleCatalogError);

  return router;
}

export const userRegistrationParserError: ErrorRequestHandler = (error: unknown, _req, res, next) => {
  if (error && typeof error === "object" && "type" in error && "status" in error
    && typeof error.type === "string" && (error.status === 400 || error.status === 413 || error.status === 415)) {
    res.setHeader("Cache-Control", "no-store");
    res.status(error.status).json({ code: "CRM_CATALOG_INVALID", message: "Corpo da requisição inválido." });
    return;
  }
  next(error);
};

export const userRegistrationRouter = createUserRegistrationRouter();
