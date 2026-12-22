import { Router, type Request, type Response, type NextFunction } from 'express';
import isAuthenticated from '../middlewares/is-authenticated.middleware';
import { CatalogError, id } from '../services/crm-catalogs/contract';
import registration, { UserRegistrationService } from '../services/user-registration.service';
import authService from '../services/auth.service';
import { crmTenantAuthentication } from '../middlewares/crm-tenant-scope.middleware';
import { assertDeactivationReceipt, needsDeactivationReview, userDeactivation } from "../services/user-deactivation.service";
import { requestsDeactivation } from "../services/user-deactivation.guard";
import { operatorFilters } from "../services/operator-filters.service";
import { notifyOperatorAccessChanged } from "../services/access-notification.service";
export function createUserRegistrationRouter(service:UserRegistrationService=registration,authenticator=isAuthenticated,revoke=authService.revokeUserSessions.bind(authService), deactivation=userDeactivation){
  const router=Router();
  const authenticate=crmTenantAuthentication(authenticator);
  router.use('/crm/user-registration',(_req,res,next)=>{res.setHeader('Cache-Control','no-store');next()});
  router.get('/crm/user-registration/schema',authenticate,async(req,res)=>res.json({data:await service.schema(req.session)}));
  router.get('/crm/user-registration/:id',authenticate,async(req,res)=>res.json({data:await service.detail(req.session,req.params['id'])}));
  router.post('/crm/user-registration',authenticate,async(req,res)=>res.status(201).json({data:await service.create(req.session,req.body)}));
  const filtersPath = "/crm/user-registration/:id/filters";
  router.get(filtersPath, authenticate, async (req, res) => {
    res.json({ data: await operatorFilters(req.session, id(req.params["id"])) });
  });
  router.patch(filtersPath, authenticate, async (req, res) => {
    res.json({ data: await operatorFilters(req.session, id(req.params["id"]), req.body ?? {}) });
  });
  const deactivationPath = "/crm/user-registration/:id/deactivation";
  router.get(deactivationPath, authenticate, async (req, res) => {
    res.json({ data: await deactivation(req.session, id(req.params["id"]), "preview") });
  });
  router.post(deactivationPath, authenticate, async (req, res) => {
    const operatorId = id(req.params["id"]);
    const data = await deactivation(req.session, operatorId, "apply", req.body);
    assertDeactivationReceipt(data, operatorId, req.body?.operationId);
    try {
      await Promise.all([revoke(req.session.instance, operatorId), notifyOperatorAccessChanged(req.session.instance, operatorId)]);
    } catch {
      throw new CatalogError(503, "CRM_USER_WRITE_UNKNOWN",
        "A baixa foi gravada. Repita a confirmação para atualizar as sessões e consultar o comprovante.", "UNKNOWN");
    }
    res.json({ data });
  });
  router.get(deactivationPath + "/review", authenticate, async (req, res) => {
    res.json({ data: await deactivation(req.session, id(req.params["id"]), "review", req.query) });
  });
  router.post(deactivationPath + "/review", authenticate, async (req, res) => {
    res.json({ data: await deactivation(req.session, id(req.params["id"]), "resolve", req.body) });
  });
  router.post(deactivationPath + "/erp", authenticate, async (req, res) => {
    res.json({ data: await deactivation(req.session, id(req.params["id"]), "confirmErp", req.body) });
  });
  router.patch('/crm/user-registration/:id',authenticate,async(req,res)=>{
    if (req.body?.changes && requestsDeactivation(req.body.changes)) throw needsDeactivationReview();
    const data=await service.patch(req.session,req.params['id'],req.body);
    const operatorId = Number(req.params['id']);
    const changed = (key: string) => Object.hasOwn(req.body.changes, key);
    try {
      if (['SENHA','NIVEL','ATIVO'].some(changed)) await revoke(req.session.instance, operatorId);
      if (['NIVEL','LOGIN','ATIVO','ALTERA_SENHA'].some(changed)) {
        await notifyOperatorAccessChanged(req.session.instance, operatorId);
      }
    } catch {
      throw new CatalogError(503,'CRM_USER_WRITE_UNKNOWN','Cadastro salvo. Não foi possível confirmar a atualização das sessões. Recarregue antes de continuar.','UNKNOWN');
    }
    res.json({data});
  });
  router.use((error:unknown,_req:Request,res:Response,next:NextFunction)=>{if(!(error instanceof CatalogError))return next(error);return res.status(error.status).json({code:error.code,message:error.message,...(error.outcome?{outcome:error.outcome}:{})})});
  return router;
}
export default createUserRegistrationRouter();
