import { InternalServerError } from "@rgranatodutra/http-errors";
import { Response, Router } from "express";
import isAuthenticated from "../middlewares/is-authenticated.middleware";
import isAdmin from "../middlewares/is-admin.middleware";
import usersService from "../services/users.service";
import { OperatorAccessError, resolveSessionAccess } from "../services/session-access";
import type { SessionData } from "../services/auth.service";
import {
  gatewayWebsocketUrl, isGatewayKeyValid, isPbxAllowed, issueGatewayToken, parsePbxAddress, pbxSipDomain,
  readGatewayEnvironment, verifyGatewayToken,
} from "../services/telephony-gateway";
import { buildWebrtcConfig, resolveSipIdentity, WebrtcSettings, WebrtcTenantConfig } from "../services/webrtc-config";
import webrtcSettingsService from "../services/webrtc-settings.service";
import {
  readDialingParameters, readDialingPolicy, saveDialingParameters, saveDialingPolicy,
} from "../services/dialing-policy.service";

const router = Router();

function noStore(res: Response) {
  res.setHeader("Cache-Control", "no-store, private");
  res.setHeader("Pragma", "no-cache");
}

type GatewaySession = Pick<SessionData, "instance" | "userId" | "iat" | "auth_time" | "impersonatorId">;
function gatewayConnection(settings: WebrtcSettings, session: GatewaySession, sipUser: string): WebrtcTenantConfig {
  const environment = readGatewayEnvironment();
  const address = parsePbxAddress(settings.pbxAddress);
  if (!environment || !address || !isPbxAllowed(address, environment.allowedNetworks)) {
    throw new InternalServerError("O gateway de telefonia não está disponível para esta instância. Contate o responsável pelo sistema.");
  }
  const { instance, userId, impersonatorId } = session;
  const authTime = session.auth_time ?? session.iat;
  const token = issueGatewayToken(environment, { instance, userId, sipUser, ...address,
    ...(authTime ? { authTime } : {}), ...(impersonatorId ? { impersonatorId } : {}) });
  return { websocketUrl: gatewayWebsocketUrl(environment, token), domain: pbxSipDomain(address), iceServers: settings.iceServers, allowAutoAnswer: settings.allowAutoAnswer ?? false };
}

router.get("/telephony/webrtc-config", isAuthenticated, async (req, res) => {
  // Identity is exclusively from the authenticated session, never query/body/path.
  noStore(res);
  const { instance, userId } = req.session;
  const settings = await webrtcSettingsService.getEnabled(instance);
  const sip = await usersService.getSipConfigByOperator(instance, userId);
  const connection = settings.mode === "gateway"
    ? gatewayConnection(settings, req.session, resolveSipIdentity(sip).sipUser)
    : { websocketUrl: settings.websocketUrl, domain: settings.domain, iceServers: settings.iceServers, allowAutoAnswer: settings.allowAutoAnswer ?? false };
  res.status(200).json({ data: buildWebrtcConfig({ ...connection, allowAutoAnswer: settings.allowAutoAnswer ?? false }, sip) });
});

router.get("/telephony/webrtc-settings", isAuthenticated, isAdmin, async (req, res) => {
  noStore(res);
  const settings = await webrtcSettingsService.get(req.session.instance);
  res.status(200).json({ data: { ...settings, gatewayAvailable: readGatewayEnvironment() !== null } });
});

router.put("/telephony/webrtc-settings", isAuthenticated, isAdmin, async (req, res) => {
  noStore(res);
  const data = await webrtcSettingsService.save(req.session.instance, req.session.userId, req.body);
  res.status(200).json({ data: { ...data, gatewayAvailable: readGatewayEnvironment() !== null } });
});

router.get("/telephony/dialing-policy", isAuthenticated, isAdmin, async (req, res) => {
  noStore(res);
  res.json({ data: await readDialingPolicy(req.session.instance) });
});

router.put("/telephony/dialing-policy", isAuthenticated, isAdmin, async (req, res) => {
  noStore(res);
  res.json({ data: await saveDialingPolicy(req.session.instance, req.session.userId, req.body) });
});

router.get("/telephony/dialing-parameters", isAuthenticated, isAdmin, async (req, res) => {
  noStore(res);
  res.json({ data: await readDialingParameters(req.session.instance) });
});

router.put("/telephony/dialing-parameters", isAuthenticated, isAdmin, async (req, res) => {
  noStore(res);
  res.json({ data: await saveDialingParameters(req.session.instance, req.body) });
});

router.get("/telephony/automatic-connection", isAuthenticated, async (req, res) => {
  noStore(res);
  const policy = await readDialingPolicy(req.session.instance);
  const session = req.session as typeof req.session & { impersonatorId?: number };
  res.json({ data: { autoConnect: !session.impersonatorId && policy.autoConnect && (await webrtcSettingsService.get(session.instance)).enabled } });
});

/**
 * Called by the Kamailio gateway during the WebSocket handshake (see deploy/telephony-gateway).
 * Answers "sipUser:host:port" as plain text so the gateway binds the connection to one extension and one PBX.
 * Gateways requesting recording authorization receive an optional fourth field with the allowed extension.
 * The tenant settings are read again, so disabling the tenant or changing its PBX invalidates older tokens.
 */
router.get("/telephony/gateway/authorize", async (req, res) => {
  noStore(res);
  res.type("text/plain");
  const environment = readGatewayEnvironment();
  if (!environment || !isGatewayKeyValid(environment, req.header("x-telephony-gateway-key"))) {
    return res.status(403).send("denied");
  }
  const token = typeof req.query["token"] === "string" ? req.query["token"] : "";
  const claims = token ? verifyGatewayToken(environment, token) : null;
  if (!claims || !isPbxAllowed(claims, environment.allowedNetworks)) return res.status(403).send("denied");
  let settings: WebrtcSettings;
  try {
    await resolveSessionAccess(claims.instance, claims.userId, claims.authTime, claims.impersonatorId);
    settings = await webrtcSettingsService.get(claims.instance);
  } catch (error) {
    if (error instanceof OperatorAccessError) return res.status(403).send("denied");
    return res.status(503).send("unavailable");
  }
  const current = parsePbxAddress(settings.pbxAddress);
  if (!settings.enabled || settings.mode !== "gateway" || current?.host !== claims.host || current.port !== claims.port) {
    return res.status(403).send("denied");
  }
  const binding = `${claims.sipUser}:${claims.host}:${claims.port}`;
  const scope = process.env["TELEPHONY_GATEWAY_RECORDING_SCOPE"];
  if (req.query["recording"] === "1" && /^\d{1,32}$/.test(claims.sipUser) &&
      scope === `${claims.instance}:${claims.userId}:${claims.sipUser}`) {
    try {
      const sip = await usersService.getSipConfigByOperator(claims.instance, claims.userId);
      if (sip?.RAMAL_SIP?.trim() === claims.sipUser && resolveSipIdentity(sip).sipUser === claims.sipUser) {
        return res.status(200).send(`${binding}:${claims.sipUser}`);
      }
    } catch {
      // A recording policy lookup failure leaves the ordinary phone binding available.
    }
  }
  return res.status(200).send(binding);
});

export default router;
