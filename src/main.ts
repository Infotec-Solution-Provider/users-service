import "express-async-errors";
import dotenv from "dotenv";
import express, { NextFunction, Request, Response } from "express";
import cors from "cors";
import { handleRequestError } from "@rgranatodutra/http-errors";
import { Logger, logRoutes } from "@in.pulse-crm/utils";
import usersController from "./controllers/users.controller";
import authController from "./controllers/auth.controller";
import onlineSessionsController from "./controllers/online-sessions.controller";
import { createUserMonitorRouter } from "./controllers/user-monitor.controller";
import { createCrmSessionPresenceRouter } from "./controllers/crm-session-presence.controller";
import webrtcRouter from "./controllers/webrtc.controller";
import telephonyDirectoryRouter from "./controllers/telephony-directory.controller";
import crmParameterSettingsRouter from "./controllers/crm-parameter-settings.controller";
import crmCatalogsRouter from "./controllers/crm-catalogs.controller";
import userRegistrationRouter from "./controllers/user-registration.controller";
import operatorAccessRouter from "./controllers/operator-access.controller";
import adminAuthorizationRouter from "./admin/authorization";
import { createAdminRouter } from "./admin/router";
import { adminParserError } from "./admin/parser-error";
dotenv.config();

const app = express();

app.use("/api/internal/admin", express.json({ limit: "1mb" }));
app.use("/api/crm/user-registration/:id/deactivation", express.json({ limit: "256kb" }));
app.use(express.json());
const allowedOrigins = new Set(
  (process.env["AUTH_ALLOWED_ORIGINS"] || "http://localhost:3000,https://inpulse.infotecrs.inf.br")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean),
);
app.use(cors({
  credentials: true,
  origin(origin, callback) {
    if (!origin || allowedOrigins.has(origin)) return callback(null, true);
    return callback(new Error("origin not allowed"));
  },
}));

app.use("/api", usersController.router);
app.use("/api", authController.router);
app.use("/api", onlineSessionsController.router);
const userMonitorRouter = createUserMonitorRouter();
app.use("/api", userMonitorRouter);
const crmSessionPresenceRouter = createCrmSessionPresenceRouter();
app.use("/api", crmSessionPresenceRouter);
app.use("/api", webrtcRouter);
app.use("/api", telephonyDirectoryRouter);
app.use("/api", crmParameterSettingsRouter);
app.use("/api", crmCatalogsRouter);
app.use("/api", userRegistrationRouter);
app.use("/api", operatorAccessRouter);
app.use("/api", adminAuthorizationRouter);
app.use("/api", createAdminRouter());
app.use(adminParserError);

app.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
  if (req.path.startsWith("/api/crm/") && err && typeof err === "object" && "type" in err && err.type === "entity.parse.failed") {
    res.status(400).json({ code: "CRM_CATALOG_INVALID", message: "JSON inválido." });
    return;
  }
  next(err);
});

app.use((err: Error, req: Request, _res: Response, next: NextFunction) => {
  Logger.error(req.url, err);
  next(err);
});

app.use(handleRequestError);

logRoutes("/api", [
  usersController.router,
  authController.router,
  onlineSessionsController.router,
  userMonitorRouter,
  crmSessionPresenceRouter,
]);

const LISTEN_PORT = Number(process.env["LISTEN_PORT"]) || 8001;

app.listen(LISTEN_PORT, () =>
  console.log(`App is running on port ${LISTEN_PORT}`)
);
