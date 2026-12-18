import { createServer } from "node:http";
import { createApp } from "./app.js";
import { parseEnv } from "./config/env.js";
import { startScheduledJobs } from "./jobs/index.js";
import { createDb } from "./lib/db.js";
import { lateRealtime } from "./lib/realtime.js";
import { attachSockets } from "./sockets/index.js";
import { createLogger } from "./lib/logger.js";
import { createMailer } from "./lib/mailer.js";

const env = parseEnv(process.env);
const logger = createLogger(env);
const db = createDb(env.DATABASE_URL);
const late = lateRealtime();
const server = createServer(
  createApp({ env, logger, db, mailer: createMailer(env, logger), realtime: late.realtime }),
);
late.bind(attachSockets({ server, db, env, logger }));

server.on("error", (err) => {
  logger.fatal({ err }, "server could not start");
  process.exit(1);
});
server.listen(env.PORT, () => {
  logger.info(`API listening on port ${env.PORT}`);
  // Opening a database connection takes about half a second on a remote database, so open the
  // pool now instead of making the first few users wait for it.
  void Promise.all(Array.from({ length: 8 }, () => db.ping())).catch((err: unknown) =>
    logger.warn({ err }, "database warm-up failed"),
  );
});

const stopJobs = startScheduledJobs(db, logger);

let closing = false;
function shutdown(signal: string) {
  if (closing) return;
  closing = true;
  logger.info(`${signal} received, shutting down`);
  stopJobs();
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  server.close(() => {
    void db.close().finally(() => process.exit(0));
  });
  server.closeIdleConnections();
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
