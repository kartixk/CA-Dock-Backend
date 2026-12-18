/* eslint-disable no-restricted-syntax -- the invitee has no session yet */
import { Router, type Request } from "express";
import { z } from "zod";
import { tokenHash } from "../../lib/crypto.js";
import type { Db } from "../../lib/db.js";
import { hashPassword } from "../../lib/password.js";
import { HttpError } from "../../lib/errors.js";
import { rateLimit } from "../../lib/rateLimit.js";
import { parse } from "../../lib/validate.js";
import { passwordSchema, profile, startSession, type SessionConfig } from "../auth/index.js";

export const phoneSchema = z
  .string()
  .trim()
  .regex(/^(\+91)?[6-9]\d{9}$/, "Enter a 10-digit mobile number");

export function inviteRoutes(db: Db, config: SessionConfig) {
  async function openInvite(req: Request) {
    await rateLimit(db, `invite:${req.ip}`, 60, 3600);
    const invite = await db.system.invite.findUnique({
      where: { tokenHash: tokenHash(String(req.params.token)) },
      include: { firm: true },
    });
    const user = invite && (await db.system.user.findUnique({ where: { email: invite.email } }));
    if (
      !invite ||
      invite.acceptedAt ||
      invite.expiresAt <= new Date() ||
      invite.firm.status !== "ACTIVE" ||
      !user ||
      user.firmId !== invite.firmId ||
      user.status !== "INVITED"
    ) {
      throw new HttpError(
        404,
        "INVITE_INVALID",
        "This invite has expired. Ask your admin to resend it.",
      );
    }
    return { invite, user };
  }

  return Router()
    .get("/invites/:token", async (req, res) => {
      const { invite, user } = await openInvite(req);
      res.json({
        data: {
          firmName: invite.firm.name,
          role: invite.role,
          email: invite.email,
          name: user.name,
        },
      });
    })
    .post("/invites/:token/accept", async (req, res) => {
      const { invite, user } = await openInvite(req);
      const { name, phone, password } = parse(
        z.object({
          name: z.string().trim().min(2, "Enter your name").max(100),
          phone: phoneSchema,
          password: passwordSchema,
        }),
        req.body,
      );
      const claimed = await db.system.invite.updateMany({
        where: { id: invite.id, acceptedAt: null },
        data: { acceptedAt: new Date() },
      });
      if (!claimed.count)
        throw new HttpError(404, "INVITE_INVALID", "This invite has already been used.");
      await db.system.user.update({
        where: { id: user.id },
        data: { name, phone, passwordHash: await hashPassword(password), status: "ACTIVE" },
      });
      const csrfToken = await startSession(db, config, req, res, user);
      res.json({ data: { ...(await profile(db, user.id)), csrfToken } });
    });
}
