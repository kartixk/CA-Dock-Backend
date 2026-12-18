import type { RequestHandler } from "express";
import { HttpError } from "../lib/errors.js";

/** Browsers send Origin on state-changing requests. Refuse any other site, signed in or not. */
export const sameOrigin =
  (frontendOrigins: string[]): RequestHandler =>
  (req, _res, next) => {
    const origin = req.headers.origin;
    if (
      !["GET", "HEAD", "OPTIONS"].includes(req.method) &&
      origin &&
      !frontendOrigins.includes(origin)
    ) {
      throw new HttpError(403, "BAD_ORIGIN", "Request not allowed.");
    }
    next();
  };
