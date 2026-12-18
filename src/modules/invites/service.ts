import type { Ctx } from "../../lib/ctx.js";
import { newToken, tokenHash } from "../../lib/crypto.js";
import type { FirmDb } from "../../lib/db.js";
import type { Mailer } from "../../lib/mailer.js";

const VALID_MS = 7 * 24 * 60 * 60_000;

/** Replaces any earlier open invite for this email and mails a fresh link. */
export async function sendInvite(
  db: FirmDb,
  mailer: Mailer,
  frontendOrigin: string,
  ctx: Pick<Ctx, "firmId"> & { userId?: string },
  invite: { email: string; role: Ctx["role"] },
) {
  const token = newToken();
  const firm = await db.firm.findFirstOrThrow();
  await db.invite.deleteMany({ where: { email: invite.email, acceptedAt: null } });
  await db.invite.create({
    data: {
      firmId: ctx.firmId,
      email: invite.email,
      role: invite.role,
      invitedById: ctx.userId,
      tokenHash: tokenHash(token),
      expiresAt: new Date(Date.now() + VALID_MS),
    },
  });
  await mailer.send({
    to: invite.email,
    fromName: firm.name,
    subject: `Invitation to ${firm.name} on CAdock`,
    text: `You have been invited to ${firm.name} as ${invite.role.toLowerCase()}.\n\nAccept: ${frontendOrigin}/invite/${token}\n\nThe link is valid for 7 days.`,
  });
}
