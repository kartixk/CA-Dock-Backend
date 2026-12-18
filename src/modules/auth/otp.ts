/* eslint-disable no-restricted-syntax -- login runs before a firm is known */
import { createHmac, randomInt, timingSafeEqual } from "node:crypto";
import type { Db } from "../../lib/db.js";
import { HttpError } from "../../lib/errors.js";
import type { Mailer } from "../../lib/mailer.js";
import { rateLimit } from "../../lib/rateLimit.js";

export const MAX_ATTEMPTS = 5;
const VALID_MS = 10 * 60_000;
const RESEND_SECONDS = 30;

/** `scope` keeps codes of separate logins apart for one address. */
export type OtpDeps = { db: Db; mailer: Mailer; secret: string; scope?: string };
const keyFor = (scope: string | undefined, value: string) => (scope ? `${scope}:${value}` : value);

// HMAC, not a plain hash: six digits could be guessed offline from a plain hash.
const codeHash = (secret: string, email: string, code: string) =>
  createHmac("sha256", secret).update(`otp:${email}:${code}`).digest("hex");

/**
 * Behaves the same for known and unknown emails (a row is stored either way); a mail is
 * sent only when `recipient` is given.
 */
export async function issueCode(
  { db, mailer, secret, scope }: OtpDeps,
  email: string,
  ip: string,
  recipient: { userId: string } | null,
  onSendError: (err: unknown) => void,
) {
  const key = keyFor(scope, email);
  await rateLimit(db, `otp:ip:${ip}`, 20, 3600);
  await rateLimit(db, `otp:wait:${key}`, 1, RESEND_SECONDS);
  await rateLimit(db, `otp:email:${key}`, 5, 3600);

  const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
  // A new code replaces any earlier one.
  await db.system.otpCode.updateMany({
    where: { email: key, usedAt: null },
    data: { usedAt: new Date() },
  });
  await db.system.otpCode.create({
    data: {
      email: key,
      userId: recipient?.userId,
      ip,
      codeHash: codeHash(secret, key, code),
      expiresAt: new Date(Date.now() + VALID_MS),
    },
  });
  if (recipient) {
    // Not awaited, so response time does not reveal whether the email is registered.
    mailer
      .send({
        to: email,
        subject: "Your CAdock login code",
        text: `Your code is ${code}. It is valid for 10 minutes.`,
      })
      .catch(onSendError);
  }
}

export async function consumeCode({ db, secret, scope }: OtpDeps, email: string, code: string) {
  const key = keyFor(scope, email);
  const expired = new HttpError(400, "CODE_EXPIRED", "That code has expired. Request a new code.");
  const locked = new HttpError(429, "CODE_LOCKED", "Too many attempts. Request a new code.");

  const row = await db.system.otpCode.findFirst({
    where: { email: key, usedAt: null },
    orderBy: { createdAt: "desc" },
  });
  if (!row || row.expiresAt <= new Date()) throw expired;

  // Counted atomically before comparing, so parallel guesses cannot exceed the limit.
  const counted = await db.system.otpCode.updateMany({
    where: { id: row.id, attempts: { lt: MAX_ATTEMPTS }, usedAt: null },
    data: { attempts: { increment: 1 } },
  });
  if (!counted.count) throw locked;

  const matches = timingSafeEqual(
    Buffer.from(row.codeHash, "hex"),
    Buffer.from(codeHash(secret, key, code), "hex"),
  );
  if (!matches) {
    const after = await db.system.otpCode.findUniqueOrThrow({ where: { id: row.id } });
    const left = MAX_ATTEMPTS - after.attempts;
    if (left <= 0) throw locked;
    throw new HttpError(
      400,
      "CODE_WRONG",
      `That code is not correct. ${left} ${left === 1 ? "try" : "tries"} left.`,
    );
  }
  const used = await db.system.otpCode.updateMany({
    where: { id: row.id, usedAt: null },
    data: { usedAt: new Date() },
  });
  if (!used.count) throw expired;
}
