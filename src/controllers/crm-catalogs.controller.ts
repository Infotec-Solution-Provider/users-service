import { Router } from "express";
import isAuthenticated from "../middlewares/is-authenticated.middleware";
import service, { CrmCatalogsService } from "../services/crm-catalogs/catalogs.service";
import { catalogs } from "../services/crm-catalogs/contract";
import salesTypes from "../services/crm-catalogs/sales-types.service";
import { crmTenantAuthentication } from "../middlewares/crm-tenant-scope.middleware";
import { odimCrmAdmin, odimCrmAdminError } from "../middlewares/odim-crm-admin.middleware";
import { assertOdimCrmAccess, registrationFeature } from "../services/user-registration-access";

export function createCrmCatalogsRouter(
  catalogService: CrmCatalogsService = service,
  authenticator = isAuthenticated,
  assertAccess = assertOdimCrmAccess,
) {
  const router = Router();
  const authenticate = crmTenantAuthentication(authenticator);
  router.use(
    [...Object.keys(catalogs).map(name => `/crm/${name}`), "/crm/sales-types", "/crm/users/:id/shift"],
    authenticate,
    odimCrmAdmin(registrationFeature, assertAccess),
  );
  for (const name of Object.keys(catalogs)) {
    const path = `/crm/${name}`;
    router.get(path, async (req, res) => res.json(await catalogService.list(req.session, name, req.query)));
    router.get(`${path}/:id`, async (req, res) => res.json({ data: await catalogService.detail(req.session, name, req.params["id"], req.query) }));
    router.post(path, async (req, res) => res.status(201).json({ data: await catalogService.create(req.session, name, req.body, req.query) }));
    router.patch(`${path}/:id`, async (req, res) => res.json({ data: await catalogService.patch(req.session, name, req.params["id"], req.body, req.query) }));
    router.delete(`${path}/:id`, async (req, res) => { await catalogService.delete(req.session, name, req.params["id"], req.body, req.query); res.status(204).end(); });
  }
  router.get("/crm/user-groups/:id/members", async (req, res) => res.json({ data: await catalogService.members(req.session, req.params["id"], req.query) }));
  router.post("/crm/user-groups/:id/members", async (req, res) => res.status(201).json({ data: await catalogService.addMember(req.session, req.params["id"], req.body, req.query) }));
  router.delete("/crm/user-groups/:groupId/members/:id", async (req, res) => { await catalogService.removeMember(req.session, req.params["groupId"], req.params["id"], req.body, req.query); res.status(204).end(); });
  router.patch("/crm/users/:id/shift", async (req, res) => res.json({ data: await catalogService.setShift(req.session, req.params["id"], req.body, req.query) }));
  router.get("/crm/sales-types", async (req, res) => res.json(await salesTypes.list(req.session, req.query)));
  router.get("/crm/sales-types/:id", async (req, res) => res.json({ data: await salesTypes.detail(req.session, req.params["id"], req.query) }));
  router.post("/crm/sales-types", async (req, res) => res.status(201).json({ data: await salesTypes.create(req.session, req.body, req.query) }));
  router.patch("/crm/sales-types/:id", async (req, res) => res.json({ data: await salesTypes.patch(req.session, req.params["id"], req.body, req.query) }));
  router.delete("/crm/sales-types/:id", async (req, res) => { await salesTypes.delete(req.session, req.params["id"], req.body, req.query); res.status(204).end(); });
  router.use(odimCrmAdminError);
  return router;
}
export default createCrmCatalogsRouter();
