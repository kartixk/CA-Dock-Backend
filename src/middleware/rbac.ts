import type { RequestHandler } from "express";
import type { Ctx } from "../lib/ctx.js";
import { HttpError } from "../lib/errors.js";
import { ctxOf } from "../lib/http.js";

export const allow =
  (...roles: Ctx["role"][]): RequestHandler =>
  (req, _res, next) => {
    if (!roles.includes(ctxOf(req).role))
      throw new HttpError(403, "FORBIDDEN", "You do not have access to this.");
    next();
  };
