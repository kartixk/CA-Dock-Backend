import { pino } from "pino";
import type { Env } from "../config/env.js";

/** Links carry their secret in the path, so it is removed before anything is logged. */
export const safeUrl = (url: string) =>
  url
    .replace(/(\/(?:invites|public\/upload)\/)[^/?]+/, "$1[token]")
    .replace(/([?&](?:sig|X-Amz-Signature)=)[^&]+/g, "$1[signature]");

export function createLogger(env: Pick<Env, "NODE_ENV" | "LOG_LEVEL">) {
  return pino({
    level: env.LOG_LEVEL,
    // Never log credentials or personal data.
    redact: [
      "req.headers.cookie",
      "req.headers.authorization",
      'req.headers["x-csrf-token"]',
      'res.headers["set-cookie"]',
    ],
    transport: env.NODE_ENV === "development" ? { target: "pino-pretty" } : undefined,
  });
}
