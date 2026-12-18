/* eslint-disable no-restricted-syntax -- login runs before a firm is known */
import { Router } from "express";
import { z } from "zod";
import type { Db } from "../../lib/db.js";
import { HttpError } from "../../lib/errors.js";
import { ctxOf } from "../../lib/http.js";
import { verifyPassword } from "../../lib/password.js";
import { rateLimit } from "../../lib/rateLimit.js";
import type { Mailer } from "../../lib/mailer.js";
import { parse } from "../../lib/validate.js";
import { consumeCode, issueCode } from "./otp.js";
import {
  clearCookie,
  csrfOf,
  endSessions,
  readToken,
  requireSession,
  startSession,
  type SessionConfig,
} from "./sessions.js";

export const emailSchema = z.string().trim().toLowerCase().pipe(z.email("Enter a valid email"));
export const passwordSchema = z
  .string()
  .min(8, "Use at least 8 characters")
  .max(128, "Use at most 128 characters");
export const codeSchema = z.string().regex(/^\d{6}$/, "Enter the 6-digit code");

/** The signed-in user as the frontend needs it. */
export async function profile(db: Db, userId: string) {
  const user = await db.system.user.findUniqueOrThrow({
    where: { id: userId },
    relationLoadStrategy: "join",
    include: { firm: true },
  });
  return {
    user: { id: user.id, name: user.name, email: user.email, role: user.role },
    firm: { id: user.firm.id, name: user.firm.name, onboarded: user.firm.onboardingStep > 5 },
  };
}

export function authRoutes(db: Db, mailer: Mailer, config: SessionConfig) {
  const router = Router();
  const otp = { db, mailer, secret: config.secret };
  const session = requireSession(db);

  // Email and password login. The code login below stays in place for when it comes back.
  router.post("/auth/login", async (req, res) => {
    const { email, password } = parse(
      z.object({ email: emailSchema, password: z.string().min(1, "Enter your password").max(128) }),
      req.body,
    );
    await rateLimit(db, `login:ip:${req.ip}`, 60, 900);
    await rateLimit(db, `login:email:${email}`, 10, 900);
    const user = await db.system.user.findUnique({ where: { email }, include: { firm: true } });
    const ok = await verifyPassword(password, user?.passwordHash);
    if (!user || !ok) {
      throw new HttpError(401, "LOGIN_FAILED", "Email or password is not correct.");
    }
    if (user.status !== "ACTIVE" || user.firm.status !== "ACTIVE") {
      throw new HttpError(403, "INACTIVE", "This account is inactive. Contact your firm admin.");
    }
    const csrfToken = await startSession(db, config, req, res, user);
    res.json({ data: { ...(await profile(db, user.id)), csrfToken } });
  });

  router.post("/auth/otp/request", async (req, res) => {
    const { email } = parse(z.object({ email: emailSchema }), req.body);
    const user = await db.system.user.findUnique({ where: { email } });
    // Suspended users still get a code, so they are told why after proving they own the email.
    const recipient = user && user.status !== "INVITED" ? { userId: user.id } : null;
    await issueCode(otp, email, req.ip ?? "unknown", recipient, (err) =>
      req.log.error({ err }, "login code not sent"),
    );
    res.json({ data: { message: "If this email is registered, a code has been sent." } });
  });

  router.post("/auth/otp/verify", async (req, res) => {
    const { email, code } = parse(z.object({ email: emailSchema, code: codeSchema }), req.body);
    await consumeCode(otp, email, code);
    const user = await db.system.user.findUnique({ where: { email }, include: { firm: true } });
    if (!user || user.status !== "ACTIVE" || user.firm.status !== "ACTIVE") {
      throw new HttpError(403, "INACTIVE", "This account is inactive. Contact your firm admin.");
    }
    const csrfToken = await startSession(db, config, req, res, user);
    res.json({ data: { ...(await profile(db, user.id)), csrfToken } });
  });

  router.get("/auth/me", session, async (req, res) => {
    res.json({
      data: {
        ...(req.signedIn ?? (await profile(db, ctxOf(req).userId))),
        csrfToken: csrfOf(config, readToken(req)!),
      },
    });
  });

  router.post("/auth/logout", session, async (req, res) => {
    const ctx = ctxOf(req);
    await endSessions(
      db,
      { id: ctx.sessionId },
      { firmId: ctx.firmId, userId: ctx.userId, ip: req.ip },
    );
    clearCookie(res, config);
    res.json({ data: { ok: true } });
  });

  router.post("/auth/logout-all", session, async (req, res) => {
    const ctx = ctxOf(req);
    await endSessions(
      db,
      { userId: ctx.userId },
      { firmId: ctx.firmId, userId: ctx.userId, ip: req.ip },
    );
    clearCookie(res, config);
    res.json({ data: { ok: true } });
  });

  return router;
}
