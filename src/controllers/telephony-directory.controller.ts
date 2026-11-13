import { Router, type RequestHandler } from "express";
import isAuthenticated from "../middlewares/is-authenticated.middleware";
import isAdmin from "../middlewares/is-admin.middleware";
import { CatalogError } from "../services/crm-catalogs/contract";
import { extensionId, TelephonyDirectoryService } from "../services/telephony-directory.service";
import settings from "../services/webrtc-settings.service";

export function createTelephonyDirectoryRouter(service = new TelephonyDirectoryService(), authenticate: RequestHandler = isAuthenticated, admin: RequestHandler = isAdmin) {
  const router = Router();
  const action = (work: RequestHandler): RequestHandler => async (req, res, next) => {
    res.setHeader("Cache-Control", "no-store, private");
    try {
      const expectedInstance = req.get("x-crm-instance");
      if (expectedInstance && expectedInstance !== req.session.instance) throw new CatalogError(409, "EXTENSION_TENANT_CHANGED", "A empresa da sessão mudou. Reabra o cadastro antes de continuar.");
      await work(req, res, next);
    } catch (error) {
      if (error instanceof CatalogError) res.status(error.status).json({ code: error.code, message: error.message, ...(error.outcome ? { outcome: error.outcome } : {}) });
      else next(error);
    }
  };
  router.get("/telephony/transfer-options", authenticate, action(async (req, res) => { await settings.getEnabled(req.session.instance); res.json({ data: await service.options(req.session.instance) }); }));
  router.get("/telephony/extensions", authenticate, admin, action(async (req, res) => { res.json({ data: await service.list(req.session.instance) }); }));
  router.post("/telephony/extensions", authenticate, admin, action(async (req, res) => { res.status(201).json({ data: await service.create(req.session.instance, req.body) }); }));
  router.patch("/telephony/extensions/:id", authenticate, admin, action(async (req, res) => { res.json({ data: await service.change(req.session.instance, extensionId(req.params["id"]), req.body) }); }));
  router.delete("/telephony/extensions/:id", authenticate, admin, action(async (req, res) => { await service.change(req.session.instance, extensionId(req.params["id"]), req.body, true); res.status(204).end(); }));
  return router;
}
export default createTelephonyDirectoryRouter();
