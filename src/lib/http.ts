import type { Request } from "express";
import type { Ctx } from "./ctx.js";
import { HttpError } from "./errors.js";

declare module "express-serve-static-core" {
  interface Request {
    ctx?: Ctx & { sessionId: string };
    /** Read by the session middleware anyway, so /auth/me needs no second query. */
    signedIn?: {
      user: { id: string; name: string; email: string; role: Ctx["role"] };
      firm: { id: string; name: string; onboarded: boolean };
    };
  }
}

/** The signed-in context. Routes using this must sit behind the session middleware. */
export function ctxOf(req: Request) {
  if (!req.ctx) throw new HttpError(401, "UNAUTHENTICATED", "Log in to continue.");
  return req.ctx;
}
