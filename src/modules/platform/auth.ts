/* eslint-disable no-restricted-syntax -- the platform owner belongs to no firm */
import { timingSafeEqual } from "node:crypto";
import type { CookieOptions, Request, RequestHandler, Response } from "express";
import { decrypt, encrypt, newToken, tokenHash } from "../../lib/crypto.js";
import type { Db } from "../../lib/db.js";
import { HttpError } from "../../lib/errors.js";
import type { Mailer } from "../../lib/mailer.js";
import { rateLimit } from "../../lib/rateLimit.js";
import { newTotpSecret, verifyTotp } from "../../lib/totp.js";
import { consumeCode, csrfOf, issueCode, readCookie, type SessionConfig } from "../auth/index.js";

export const PLATFORM_COOKIE = "cadock_platform";
// Shorter than a firm session (ARCH "Platform owner").
const ABSOLUTE_MS = 2 * 60 * 60_000;
const IDLE_MS = 15 * 60_000;
const TICKET_MS = 10 * 60_000;
const TICKET = "platform:ticket";
const SECRET = "platform:totp";

export type PlatformAuthDeps = {
  db: Db;
  mailer: Mailer;
  config: SessionConfig;
  masterKey: Buffer;
  ownerEmail?: string;
  totpRequired: boolean;
};

type Ticket = { id: string; setup?: string; exp: number };

/** Only the address in PLATFORM_OWNER_EMAIL, and only if it also has an active row. */
async function ownerFor({ db, ownerEmail }: PlatformAuthDeps, email: string) {
  if (email !== ownerEmail) return null;
  const owner = await db.system.platformUser.findUnique({ where: { email } });
  return owner?.status === "ACTIVE" ? owner : null;
}

const otpDeps = ({ db, mailer, config }: PlatformAuthDeps) => ({
  db,
  mailer,
  secret: config.secret,
  // Firm and platform codes for the same address must never be interchangeable.
  scope: "platform",
});

export async function requestCode(
  deps: PlatformAuthDeps,
  email: string,
  ip: string,
  onSendError: (err: unknown) => void,
) {
  const owner = await ownerFor(deps, email);
  await issueCode(otpDeps(deps), email, ip, owner && { userId: owner.id }, onSendError);
}

/**
 * First factor passed: returns a short-lived ticket for the second,
 * or starts the session at once when the authenticator step is off.
 */
export async function verifyCode(
  deps: PlatformAuthDeps,
  req: Request,
  res: Response,
  { email, code }: { email: string; code: string },
) {
  await consumeCode(otpDeps(deps), email, code);
  const owner = await ownerFor(deps, email);
  if (!owner) throw new HttpError(403, "INACTIVE", "This account cannot use the console.");
  if (!deps.totpRequired) return startSession(deps, req, res, owner);
  const setup = owner.totpSecretEnc ? undefined : newTotpSecret();
  const ticket: Ticket = { id: owner.id, setup, exp: Date.now() + TICKET_MS };
  return {
    ticket: encrypt(JSON.stringify(ticket), deps.masterKey, TICKET),
    setup: setup && {
      secret: setup,
      uri: `otpauth://totp/CAdock:${encodeURIComponent(email)}?secret=${setup}&issuer=CAdock`,
    },
  };
}

function readTicket(masterKey: Buffer, value: string): Ticket {
  const expired = new HttpError(400, "TICKET_EXPIRED", "Start the login again.");
  let ticket: Ticket;
  try {
    ticket = JSON.parse(decrypt(value, masterKey, TICKET)) as Ticket;
  } catch {
    throw expired;
  }
  if (ticket.exp <= Date.now()) throw expired;
  return ticket;
}

const cookieOptions = ({ config }: PlatformAuthDeps): CookieOptions => ({
  httpOnly: true,
  secure: config.production,
  sameSite: "strict",
  path: "/",
});

/** Second factor: enrols the authenticator on first use, then starts the session. */
export async function verifySecondFactor(
  deps: PlatformAuthDeps,
  req: Request,
  res: Response,
  input: { ticket: string; code: string },
) {
  const { db, masterKey } = deps;
  const ticket = readTicket(masterKey, input.ticket);
  await rateLimit(db, `platform:totp:${ticket.id}`, 5, 600);
  const owner = await db.system.platformUser.findUniqueOrThrow({ where: { id: ticket.id } });
  const secret = owner.totpSecretEnc
    ? decrypt(owner.totpSecretEnc, masterKey, SECRET)
    : ticket.setup;
  if (!secret || !verifyTotp(secret, input.code)) {
    throw new HttpError(400, "TOTP_WRONG", "That authenticator code is not correct.");
  }
  // A code works once, even inside its 30 seconds.
  await rateLimit(db, `platform:totp:used:${owner.id}:${input.code}`, 1, 90);
  if (!owner.totpSecretEnc) {
    await db.system.platformUser.updateMany({
      where: { id: owner.id, totpSecretEnc: null },
      data: { totpSecretEnc: encrypt(secret, masterKey, SECRET) },
    });
  }
  return startSession(deps, req, res, owner);
}

async function startSession(
  deps: PlatformAuthDeps,
  req: Request,
  res: Response,
  owner: { id: string; email: string; name: string },
) {
  const token = newToken();
  const csrfToken = csrfOf(deps.config, token);
  await deps.db.system.platformSession.create({
    data: {
      platformUserId: owner.id,
      tokenHash: tokenHash(token),
      csrfTokenHash: tokenHash(csrfToken),
      ip: req.ip ?? null,
      userAgent: req.headers["user-agent"]?.slice(0, 300) ?? null,
      expiresAt: new Date(Date.now() + ABSOLUTE_MS),
    },
  });
  res.cookie(PLATFORM_COOKIE, token, { ...cookieOptions(deps), maxAge: ABSOLUTE_MS });
  return { email: owner.email, name: owner.name, csrfToken };
}

export function requirePlatform(deps: PlatformAuthDeps): RequestHandler {
  const { db, config } = deps;
  return async (req, res, next) => {
    const unauthenticated = new HttpError(401, "UNAUTHENTICATED", "Log in to continue.");
    const token = readCookie(req, PLATFORM_COOKIE);
    if (!token) throw unauthenticated;
    const session = await db.system.platformSession.findUnique({
      where: { tokenHash: tokenHash(token) },
    });
    const now = Date.now();
    if (
      !session ||
      session.revokedAt ||
      session.expiresAt.getTime() <= now ||
      now - session.lastSeenAt.getTime() > IDLE_MS
    ) {
      throw unauthenticated;
    }
    const owner = await db.system.platformUser.findUnique({
      where: { id: session.platformUserId },
    });
    if (!owner || owner.status !== "ACTIVE" || owner.email !== deps.ownerEmail) {
      throw unauthenticated;
    }

    if (!["GET", "HEAD", "OPTIONS"].includes(req.method)) {
      const sent = Buffer.from(tokenHash(String(req.headers["x-csrf-token"] ?? "")));
      if (!timingSafeEqual(sent, Buffer.from(session.csrfTokenHash))) {
        throw new HttpError(403, "CSRF", "Refresh the page and try again.");
      }
    }
    await rateLimit(db, `platform:${owner.id}`, 120, 60);
    await db.system.platformSession.update({
      where: { id: session.id },
      data: { lastSeenAt: new Date() },
    });
    res.setHeader("Cache-Control", "no-store");
    res.locals.platform = {
      sessionId: session.id,
      email: owner.email,
      name: owner.name,
      csrfToken: csrfOf(config, token),
    };
    next();
  };
}

export async function endSession(deps: PlatformAuthDeps, res: Response, sessionId: string) {
  await deps.db.system.platformSession.updateMany({
    where: { id: sessionId },
    data: { revokedAt: new Date() },
  });
  res.clearCookie(PLATFORM_COOKIE, cookieOptions(deps));
}
