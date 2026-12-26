import express, { type Express } from "express";
import pinoHttp from "pino-http";
import cookieParser from "cookie-parser";
import { authMiddleware } from "./middlewares/authMiddleware";
import authRouter from "./routes/auth";
import adminRouter from "./routes/admin";
import { legacyProxy } from "./lib/python-bridge";
import { logger } from "./lib/logger";
import { serveNotificationImage } from "./lib/notification-images";
import { serveTvApp, serveTvVersion } from "./lib/tv-app";

const app: Express = express();
app.disable("x-powered-by");
app.set("trust proxy", 1);
app.use(pinoHttp({ logger, serializers: {
  req: req => ({ id: req.id, method: req.method, url: req.url?.split("?")[0] }),
  res: res => ({ statusCode: res.statusCode }),
} }));
// Explicitly block the private bridge, including URL-encoded alternate paths.
app.use((req, res, next) => {
  let path = req.path;
  try { path = decodeURIComponent(path); } catch { res.sendStatus(400); return; }
  if (path.toLowerCase().startsWith("/api/_admin")) { res.sendStatus(404); return; }
  next();
});
// Existing checkout stays byte-for-byte proxied BEFORE body parsing.
app.get("/api/notification-images/:imageId", serveNotificationImage);
// The TV app looks here for a new version of itself; both files live in App Storage.
app.get("/api/tv/version", serveTvVersion);
app.get("/api/tv/app", serveTvApp);
app.use((req, res, next) => {
  if (req.path === "/api/admin" || req.path.startsWith("/api/admin/") ||
      req.path.startsWith("/api/auth/") ||
      ["/api/login", "/api/callback", "/api/logout"].includes(req.path)) next();
  else legacyProxy(req, res);
});
app.use(cookieParser());
app.use(["/api/admin/notifications/preview", "/api/admin/desk/template", "/api/admin/wording", "/api/admin/app-guide"], express.json({ limit: "128kb" }));
app.use(express.json({ limit: "4kb" }));
app.use(authMiddleware);
app.use("/api", authRouter);
app.use("/api/admin", adminRouter);
app.use((_err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  res.status(503).json({ error: "Authentication or operations are temporarily unavailable." });
});
export default app;
