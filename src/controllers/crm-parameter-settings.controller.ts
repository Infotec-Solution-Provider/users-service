import { Router } from "express";
import isAuthenticated from "../middlewares/is-authenticated.middleware";
import { crmTenantAuthentication } from "../middlewares/crm-tenant-scope.middleware";
import { odimCrmAdmin, odimCrmAdminError } from "../middlewares/odim-crm-admin.middleware";
import { parameterSettingsFeature } from "../services/user-registration-access";
import crmParameterSettingsService from "../services/crm-parameter-settings.service";

const router = Router();
router.use(
  "/crm/parameter-settings",
  crmTenantAuthentication(isAuthenticated),
  odimCrmAdmin(parameterSettingsFeature),
);
router.get(
  "/crm/parameter-settings",
  async (req, res) => {
    res.json({
      data: await crmParameterSettingsService.get(req.session.instance),
    });
  },
);
router.patch(
  "/crm/parameter-settings",
  async (req, res) => {
    res.json({
      data: await crmParameterSettingsService.save(
        req.session.instance,
        req.body,
      ),
    });
  },
);
router.use(odimCrmAdminError);
export default router;
