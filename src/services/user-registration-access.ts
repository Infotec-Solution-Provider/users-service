import axios from "axios";
import { admin, CatalogError } from "./crm-catalogs/contract";
import { executeQuery } from "./crm-catalogs/tenant-query.client";

export const registrationFeature = "feature_crm_users_enabled";
export const parameterSettingsFeature = "feature_parameter_settings_enabled";
const policyUnavailable = () => new CatalogError(
  503,
  "FEATURE_POLICY_UNAVAILABLE",
  "Não foi possível confirmar a liberação do recurso.",
);

export async function assertRegistrationAccess(session: unknown, authorization: string): Promise<void> {
  await assertCrmAdminAccess(session, authorization, registrationFeature);
}

export async function assertOdimCrmAccess(
  session: unknown,
  authorization: string,
  feature = registrationFeature,
): Promise<void> {
  admin(session);
  if (session.instance !== "odim") {
    throw new CatalogError(404, "CRM_CATALOG_NOT_FOUND", "Recurso indisponível para esta empresa.");
  }
  await assertCrmAdminAccess(session, authorization, feature);
}

async function assertCrmAdminAccess(session: unknown, authorization: string, feature: string): Promise<void> {
  admin(session);
  if ("impersonatorId" in session) {
    throw new CatalogError(403, "CRM_CATALOG_FORBIDDEN", "Acesso restrito a administradores.");
  }

  let response;
  try {
    response = await axios.get<{ parameters?: Record<string, unknown> }>(
      "/api/whatsapp/session/parameters",
      {
        baseURL: process.env["WHATSAPP_API_URL"] || "http://127.0.0.1:8005",
        headers: { Authorization: authorization },
        timeout: 3000,
        maxRedirects: 0,
        maxContentLength: 1_048_576,
        validateStatus: () => true,
      },
    );
  } catch {
    throw policyUnavailable();
  }

  if (response.status === 401) {
    throw new CatalogError(401, "FEATURE_AUTH_REQUIRED", "Sessão inválida.");
  }

  const parameters = response.data?.parameters;
  if (response.status !== 200 || !parameters || typeof parameters !== "object" || Array.isArray(parameters)) {
    throw policyUnavailable();
  }

  if (parameters[feature] !== "true") {
    throw new CatalogError(403, "FEATURE_DISABLED", "Funcionalidade não habilitada.");
  }

  let actors: { CODIGO: number; NIVEL: string; ATIVO: string }[];
  try {
    actors = await executeQuery(
      session.instance,
      "SELECT CODIGO,NIVEL,ATIVO FROM operadores WHERE CODIGO=? LIMIT 1",
      [session.userId],
    );
  } catch {
    throw policyUnavailable();
  }

  const actor = Array.isArray(actors) ? actors[0] : undefined;
  if (!actor || Number(actor.CODIGO) !== session.userId || actor.NIVEL !== "ADMIN" || actor.ATIVO !== "SIM") {
    throw new CatalogError(403, "CRM_CATALOG_FORBIDDEN", "Acesso restrito a administradores ativos.");
  }
}
