import type { Db } from "./db.js";
import { HttpError } from "./errors.js";

/**
 * Fixed-window counter kept in Postgres so that every backend copy shares it (PLAN D4).
 * Throws 429 once `limit` is passed within the window.
 */
export async function rateLimit(db: Db, key: string, limit: number, windowSeconds: number) {
  const [row] = await db.system.$queryRaw<{ count: number; wait: number }[]>`
    INSERT INTO rate_limits AS r (id, key, count, reset_at)
    VALUES (gen_random_uuid(), ${key}, 1, now() + make_interval(secs => ${windowSeconds}))
    ON CONFLICT (key) DO UPDATE SET
      count = CASE WHEN r.reset_at <= now() THEN 1 ELSE r.count + 1 END,
      reset_at = CASE WHEN r.reset_at <= now() THEN excluded.reset_at ELSE r.reset_at END,
      updated_at = now()
    RETURNING count, ceil(extract(epoch FROM reset_at - now()))::int AS wait`;
  if (row!.count > limit) {
    throw new HttpError(
      429,
      "RATE_LIMITED",
      "Too many requests. Try again later.",
      undefined,
      row!.wait,
    );
  }
}
