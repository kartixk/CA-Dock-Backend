/* eslint-disable no-restricted-syntax -- the session decides which firm this is */
import { createHmac, timingSafeEqual } from "node:crypto";
import type { CookieOptions, Request, RequestHandler, Response } from "express";
import { newToken, tokenHash } from "../../lib/crypto.js";
import type { Db } from "../../lib/db.js";
import { HttpError } from "../../lib/errors.js";
import { burstLimit } from "../../lib/burstLimit.js";
import { touchPresence } from "./presence.js";

export const SESSION_COOKIE = "cadock_session";
export const IDLE_MS = 30 * 60_000;

type Limits = { sessionHours?: number; idleMinutes?: number; presenceIdleMinutes?: number };
/** Session length is a firm setting (S36 Security); a missing value means the defaults. */
export function limitsOf(firm: { settings: unknown; workingHours: unknown }) {
  const security = ((firm.settings as { security?: Limits } | null)?.security ?? {}) as Limits;
  const hours = (firm.workingHours as { idleMinutes?: number } | null) ?? {};
  return {
    absoluteMs: (security.sessionHours ?? 12) * 60 * 60_000,
    idleMs: (security.idleMinutes ?? 30) * 60_000,
    presenceIdleMinutes: hours.idleMinutes ?? 15,
  };
}
const TOUCH_MS = 60_000;

export type SessionConfig = { secret: string; cookieDomain: string; production: boolean };

/** Derived from the session token, so it can be handed out again after a page reload. */
export const csrfOf = (config: SessionConfig, token: string) =>
  createHmac("sha256", config.secret).update(`csrf:${token}`).digest("base64url");

const cookieOptions = (config: SessionConfig): CookieOptions => ({
  httpOnly: true,
  secure: config.production,
  sameSite: "lax",
  path: "/",
  domain: config.cookieDomain === "localhost" ? undefined : config.cookieDomain,
});

export const readToken = (req: Request) => readCookie(req, SESSION_COOKIE);

export function readCookie(req: Request, name: string) {
  const match = req.headers.cookie
    ?.split(";")
    .map((c) => c.trim())
    .find((c) => c.startsWith(`${name}=`));
  return match?.slice(name.length + 1) || undefined;
}

export async function startSession(
  db: Db,
  config: SessionConfig,
  req: Request,
  res: Response,
  user: { id: string; firmId: string },
) {
  const token = newToken();
  const csrfToken = csrfOf(config, token);
  const ip = req.ip ?? null;
  const userAgent = req.headers["user-agent"]?.slice(0, 300) ?? null;
  const firm = await db.system.firm.findUniqueOrThrow({
    where: { id: user.firmId },
    select: { settings: true, workingHours: true },
  });
  const limits = limitsOf(firm);
  await db.system.$transaction([
    db.system.session.create({
      data: {
        firmId: user.firmId,
        userId: user.id,
        tokenHash: tokenHash(token),
        csrfTokenHash: tokenHash(csrfToken),
        ip,
        userAgent,
        expiresAt: new Date(Date.now() + limits.absoluteMs),
      },
    }),
    db.system.loginEvent.create({
      data: { firmId: user.firmId, userId: user.id, type: "LOGIN", ip, userAgent },
    }),
    db.system.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date() } }),
  ]);
  await touchPresence(db, { firmId: user.firmId, userId: user.id }, limits.presenceIdleMinutes);
  res.cookie(SESSION_COOKIE, token, { ...cookieOptions(config), maxAge: limits.absoluteMs });
  return csrfToken;
}

export async function endSessions(
  db: Db,
  where: { id: string } | { userId: string },
  event?: { firmId: string; userId: string; ip?: string },
) {
  await db.system.session.updateMany({
    where: { ...where, revokedAt: null },
    data: { revokedAt: new Date() },
  });
  if (event) {
    await db.system.loginEvent.create({ data: { ...event, type: "LOGOUT" } });
    await touchPresence(db, event);
  }
}

export const clearCookie = (res: Response, config: SessionConfig) =>
  res.clearCookie(SESSION_COOKIE, cookieOptions(config));

/** Session, idle and absolute timeout, CSRF, suspended firm or user, then `req.ctx`. */
export function requireSession(db: Db): RequestHandler {
  return async (req, res, next) => {
    const unauthenticated = new HttpError(401, "UNAUTHENTICATED", "Log in to continue.");
    const token = readToken(req);
    if (!token) throw unauthenticated;

    const session = await db.system.session.findUnique({
      where: { tokenHash: tokenHash(token) },
      relationLoadStrategy: "join",
      include: {
        user: true,
        firm: {
          select: {
            id: true,
            name: true,
            status: true,
            onboardingStep: true,
            settings: true,
            workingHours: true,
          },
        },
      },
    });
    const now = Date.now();
    if (!session || session.revokedAt || session.expiresAt.getTime() <= now) throw unauthenticated;

    const limits = limitsOf(session.firm);
    if (now - session.lastSeenAt.getTime() > limits.idleMs) {
      const ended = await db.system.session.updateMany({
        where: { id: session.id, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      if (ended.count) {
        await db.system.loginEvent.create({
          data: {
            firmId: session.firmId,
            userId: session.userId,
            type: "IDLE_TIMEOUT",
            at: new Date(session.lastSeenAt.getTime() + limits.idleMs),
          },
        });
      }
      throw unauthenticated;
    }

    if (!["GET", "HEAD", "OPTIONS"].includes(req.method)) {
      const sent = Buffer.from(tokenHash(String(req.headers["x-csrf-token"] ?? "")));
      if (!timingSafeEqual(sent, Buffer.from(session.csrfTokenHash))) {
        throw new HttpError(403, "CSRF", "Refresh the page and try again.");
      }
    }

    if (session.firm.status !== "ACTIVE" || session.user.status !== "ACTIVE") {
      throw new HttpError(403, "INACTIVE", "This account is inactive. Contact your firm admin.");
    }

    burstLimit(`api:${session.userId}`, 300, 60);
    // A background poll (header set by the screen's own timers) is not the person being at work.
    const background = req.headers["x-background"] === "1";
    if (!background && now - session.lastSeenAt.getTime() > TOUCH_MS) {
      // Not awaited: the response should not wait for a bookkeeping write.
      void db.system.session
        .update({ where: { id: session.id }, data: { lastSeenAt: new Date() } })
        .then(() => touchPresence(db, session, limits.presenceIdleMinutes))
        .catch(() => undefined);
    }

    res.setHeader("Cache-Control", "no-store");
    req.ctx = {
      firmId: session.firmId,
      userId: session.userId,
      role: session.user.role,
      requestId: String(req.id),
      sessionId: session.id,
    };
    req.signedIn = {
      user: {
        id: session.user.id,
        name: session.user.name,
        email: session.user.email,
        role: session.user.role,
      },
      firm: {
        id: session.firm.id,
        name: session.firm.name,
        onboarded: session.firm.onboardingStep > 5,
      },
    };
    next();
  };
}
