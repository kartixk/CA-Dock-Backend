import type { ErrorRequestHandler } from "express";
import type { Db } from "../lib/db.js";
import { HttpError } from "../lib/errors.js";
import { safeUrl } from "../lib/logger.js";
import { recordSystemEvent } from "../lib/systemEvents.js";

/**
 * Notes server errors (not 4xx) for the Health tab, then hands the error on.
 * Only the route, the error type and the request id are kept: messages can hold client data.
 */
export const recordError =
  (db: Db): ErrorRequestHandler =>
  async (err, req, _res, next) => {
    const status = (err as { status?: number }).status;
    if (!(err instanceof HttpError) && !(status && status >= 400 && status < 500)) {
      const code = (err as { code?: unknown }).code;
      const type = err instanceof Error ? err.name : "Error";
      await recordSystemEvent(db, {
        kind: "ERROR",
        summary: `${req.method} ${safeUrl(req.originalUrl).split("?")[0]}`,
        detail: typeof code === "string" ? `${type} ${code}` : type,
        requestId: String(req.id),
      });
    }
    next(err);
  };
