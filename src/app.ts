import cors from "cors";
import express from "express";
import helmet from "helmet";
import type { Logger } from "pino";
import { pinoHttp, stdSerializers } from "pino-http";
import type { Env } from "./config/env.js";
import { keyFromBase64 } from "./lib/crypto.js";
import type { Db } from "./lib/db.js";
import { createEvents } from "./lib/events.js";
import { safeUrl } from "./lib/logger.js";
import type { Mailer } from "./lib/mailer.js";
import { withFailureLog } from "./lib/systemEvents.js";
import { localStorage, s3Storage } from "./lib/storage.js";
import { localStorageRoutes } from "./middleware/localStorage.js";
import { errorHandler, notFound } from "./middleware/errorHandler.js";
import { recordError } from "./middleware/recordError.js";
import { sameOrigin } from "./middleware/origin.js";
import { requestId } from "./middleware/requestId.js";
import { record } from "./modules/activity/index.js";
import { authRoutes, requireSession } from "./modules/auth/index.js";
import { clientRoutes } from "./modules/clients/index.js";
import { dashboardRoutes } from "./modules/dashboard/index.js";
import { demoRoutes } from "./modules/demo/index.js";
import { documentRoutes } from "./modules/documents/index.js";
import { firmRoutes } from "./modules/firm/index.js";
import { healthRoutes } from "./modules/health/index.js";
import { inviteRoutes } from "./modules/invites/index.js";
import { nodeRoutes } from "./modules/nodes/index.js";
import { onboardingRoutes } from "./modules/onboarding/index.js";
import { platformRoutes } from "./modules/platform/index.js";
import { projectRoutes } from "./modules/projects/index.js";
import { publicUploadRoutes } from "./modules/publicUpload/index.js";
import { noRealtime, type Realtime } from "./lib/realtime.js";
import { chatRoutes } from "./modules/chat/index.js";
import { deadlineRoutes } from "./modules/deadlines/index.js";
import { notificationRoutes } from "./modules/notifications/index.js";
import { searchRoutes } from "./modules/search/index.js";
import { taskRoutes } from "./modules/tasks/index.js";
import { uploadLinkRoutes } from "./modules/uploadLinks/index.js";
import { userRoutes } from "./modules/users/index.js";
import { activityRoutes } from "./modules/activity/index.js";
import { attendanceRoutes } from "./modules/attendance/index.js";
import { leaveRoutes } from "./modules/leave/index.js";
import { profileRoutes } from "./modules/profile/index.js";
import { resendDomains, settingsRoutes, type DomainProvider } from "./modules/settings/index.js";

type Deps = {
  env: Env;
  logger: Logger;
  db: Db;
  mailer: Mailer;
  realtime?: Realtime;
  domains?: DomainProvider | null;
};

/** Middleware order follows PLAN/ARCH.md section 6. */
export function createApp({
  env,
  logger,
  db,
  mailer: provider,
  realtime = noRealtime,
  domains = env.RESEND_API_KEY ? resendDomains(env.RESEND_API_KEY) : null,
}: Deps) {
  // Every send goes through this, so a failed mail shows on the console Health tab.
  const mailer = withFailureLog(provider, db);
  const app = express();
  app.disable("x-powered-by");
  // One proxy (Railway) sits in front in production; needed for the real client IP.
  if (env.NODE_ENV === "production") app.set("trust proxy", 1);

  app.use(requestId);
  app.use(
    pinoHttp({
      logger,
      genReqId: (req) => req.id,
      serializers: {
        req: (req) => {
          const out = stdSerializers.req(req);
          out.url = safeUrl(out.url);
          delete (out as { params?: unknown }).params;
          return out;
        },
      },
    }),
  );
  app.use(helmet());
  app.use(cors({ origin: [env.FRONTEND_ORIGIN], credentials: true, maxAge: 600 }));
  app.use(express.json({ limit: "1mb" }));

  const health = healthRoutes(db.ping);
  app.use(health); // GET /health for uptime monitors

  const config = {
    secret: env.SESSION_SECRET,
    cookieDomain: env.COOKIE_DOMAIN,
    production: env.NODE_ENV === "production",
  };
  const masterKey = keyFromBase64(env.MASTER_KEY, "MASTER_KEY");
  const session = requireSession(db);
  const users = { db, mailer, frontendOrigin: env.FRONTEND_ORIGIN };

  const events = createEvents();
  events.on((ctx, event) => record(db, ctx, event));
  const panHmacKey = keyFromBase64(env.PAN_HMAC_KEY, "PAN_HMAC_KEY");

  const api = express.Router();
  api.use(sameOrigin(env.FRONTEND_ORIGIN));
  api.use(health);
  api.use(authRoutes(db, mailer, config));
  api.use(inviteRoutes(db, config));
  api.use(firmRoutes(db, masterKey, session));
  api.use(onboardingRoutes(users, masterKey, session));
  api.use(userRoutes(users, session));
  api.use(attendanceRoutes(db, session));
  api.use(leaveRoutes(db, session));
  api.use(activityRoutes(db, session));
  api.use(settingsRoutes({ db, domains }, session));
  api.use(profileRoutes(db, session));
  api.use(clientRoutes({ db, events, masterKey, panHmacKey }, session));
  api.use(projectRoutes({ db, events, masterKey, panHmacKey }, session));
  api.use(taskRoutes({ db, events, mailer, frontendOrigin: env.FRONTEND_ORIGIN }, session));
  api.use(notificationRoutes({ db }, session));
  api.use(deadlineRoutes({ db }, session));
  api.use(chatRoutes({ db, realtime }, session));
  api.use(searchRoutes({ db, panHmacKey }, session));
  api.use(dashboardRoutes(db, session));
  api.use(nodeRoutes({ db, events }, session));

  const secret = env.SESSION_SECRET;
  const production = env.NODE_ENV === "production";
  const local = localStorage(env.LOCAL_STORAGE_DIR, env.API_PUBLIC_URL, secret);
  // env.ts requires the S3 settings in production, so disk storage is development only.
  const storage = env.S3_ENDPOINT
    ? s3Storage({
        endpoint: env.S3_ENDPOINT,
        region: env.S3_REGION!,
        bucket: env.S3_BUCKET!,
        accessKey: env.S3_ACCESS_KEY!,
        secretKey: env.S3_SECRET_KEY!,
      })
    : local;
  if (!env.S3_ENDPOINT) api.use(localStorageRoutes(local));
  const intake = { db, events, storage, secret };
  const frontendOrigin = env.FRONTEND_ORIGIN;
  api.use(documentRoutes({ ...intake, mailer, masterKey, frontendOrigin, production }, session));
  api.use(uploadLinkRoutes({ db, events, mailer, masterKey, frontendOrigin, secret }, session));
  api.use(publicUploadRoutes(intake));
  api.use(demoRoutes({ db, mailer, ownerEmail: env.PLATFORM_OWNER_EMAIL }));
  api.use(
    platformRoutes(
      {
        db,
        mailer,
        config,
        masterKey,
        ownerEmail: env.PLATFORM_OWNER_EMAIL,
        totpRequired: env.PLATFORM_TOTP === "on",
      },
      { db, mailer, masterKey, frontendOrigin },
    ),
  );
  app.use("/api/v1", api);

  app.use(notFound);
  app.use(recordError(db));
  app.use(errorHandler);
  return app;
}
