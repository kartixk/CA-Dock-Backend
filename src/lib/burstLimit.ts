import { HttpError } from "./errors.js";

/**
 * Per-process fixed-window counter for the general API limit. It costs no database round trip
 * (each one is a visible delay). With several backend copies each keeps its own count, so the
 * real ceiling is limit x copies: fine for an abuse guard. Login, code and upload-PIN limits
 * stay in Postgres (rateLimit.ts) because those must be exact.
 */
const windows = new Map<string, { count: number; resetAt: number }>();
const MAX_KEYS = 50_000;

export function burstLimit(key: string, limit: number, windowSeconds: number, now = Date.now()) {
  if (windows.size > MAX_KEYS) {
    for (const [k, w] of windows) if (w.resetAt <= now) windows.delete(k);
    if (windows.size > MAX_KEYS) windows.clear();
  }
  const found = windows.get(key);
  const window =
    found && found.resetAt > now ? found : { count: 0, resetAt: now + windowSeconds * 1000 };
  window.count += 1;
  windows.set(key, window);
  if (window.count > limit) {
    throw new HttpError(
      429,
      "RATE_LIMITED",
      "Too many requests. Try again later.",
      undefined,
      Math.ceil((window.resetAt - now) / 1000),
    );
  }
}
