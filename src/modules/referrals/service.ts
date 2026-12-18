/* eslint-disable no-restricted-syntax -- the platform owner reviews referrals across firms */
import type { Prisma } from "@prisma/client";
import type { z } from "zod";
import type { Db } from "../../lib/db.js";
import { HttpError } from "../../lib/errors.js";
import { offset } from "../../lib/pagination.js";
import type { creditQuery, creditSchema, referralQuery } from "./schema.js";

/** PRD "Referral program" rules 3, 4 and 8. */
const REFERRAL_CAP_MONTHS = 6;
const CREDIT_VALID_MONTHS = 12;

const expiry = () => {
  const date = new Date();
  date.setMonth(date.getMonth() + CREDIT_VALID_MONTHS);
  return date;
};

export async function listReferrals(db: Db, query: z.output<typeof referralQuery>) {
  const contains = query.q && { contains: query.q, mode: "insensitive" as const };
  const where: Prisma.ReferralWhereInput = {
    ...(contains && {
      OR: [{ email: contains }, { code: contains }, { firm: { name: contains } }],
    }),
    ...(query.status && { status: query.status }),
  };
  const [total, rows] = await Promise.all([
    db.system.referral.count({ where }),
    db.system.referral.findMany({
      where,
      include: { firm: { select: { name: true } } },
      orderBy: [{ [query.sort.field]: query.sort.direction }, { id: "asc" }],
      ...offset(query),
    }),
  ]);
  const referredIds = rows.flatMap((r) => (r.referredFirmId ? [r.referredFirmId] : []));
  const referred = await db.system.firm.findMany({
    where: { id: { in: referredIds } },
    select: { id: true, name: true },
  });
  const data = rows.map((r) => ({
    id: r.id,
    code: r.code,
    email: r.email,
    status: r.status,
    referrer: r.firm.name,
    referredFirm: referred.find((f) => f.id === r.referredFirmId)?.name ?? null,
    createdAt: r.createdAt,
    rewardedAt: r.rewardedAt,
  }));
  return { data, meta: { page: query.page, pageSize: query.pageSize, total } };
}

async function findReferral(db: Db, id: string) {
  const referral = await db.system.referral.findUnique({ where: { id } });
  if (!referral) throw new HttpError(404, "NOT_FOUND", "Referral not found.");
  return referral;
}

/** Credits both firms (1 month each, never past 6 earned through referrals) and closes the referral. */
export async function approveReferral(db: Db, id: string) {
  const referral = await findReferral(db, id);
  if (referral.status !== "SIGNED_UP" && referral.status !== "PAID") {
    throw new HttpError(409, "NOT_PENDING", "Only a referral that has signed up can be approved.");
  }
  if (!referral.referredFirmId) {
    throw new HttpError(409, "NO_FIRM", "No firm has signed up with this referral yet.");
  }
  const firms = [referral.firmId, referral.referredFirmId];
  await db.system.$transaction(async (tx) => {
    // Claim the referral first so two clicks cannot pay it twice.
    const claimed = await tx.referral.updateMany({
      where: { id, status: { in: ["SIGNED_UP", "PAID"] } },
      data: { status: "REWARDED", rewardedAt: new Date() },
    });
    if (!claimed.count) throw new HttpError(409, "NOT_PENDING", "This referral was just decided.");
    for (const firmId of firms) {
      const earned = await tx.credit.aggregate({
        where: { firmId, sourceReferralId: { not: null } },
        _sum: { months: true },
      });
      const months = Math.min(1, REFERRAL_CAP_MONTHS - (earned._sum.months ?? 0));
      if (months > 0) {
        await tx.credit.create({
          data: {
            firmId,
            months,
            reason: "Referral reward",
            sourceReferralId: id,
            expiresAt: expiry(),
          },
        });
      }
    }
  });
  for (const firmId of firms) {
    await db
      .forFirm({ firmId })
      .auditLog.create({ data: { firmId, action: "PLATFORM_REFERRAL_APPROVED", target: id } });
  }
}

export async function rejectReferral(db: Db, id: string) {
  const referral = await findReferral(db, id);
  const changed = await db.system.referral.updateMany({
    where: { id, status: { notIn: ["REWARDED", "REJECTED"] } },
    data: { status: "REJECTED" },
  });
  if (!changed.count) {
    throw new HttpError(409, "NOT_PENDING", "This referral is already decided.");
  }
  await db.forFirm({ firmId: referral.firmId }).auditLog.create({
    data: { firmId: referral.firmId, action: "PLATFORM_REFERRAL_REJECTED", target: id },
  });
}

export async function grantCredit(db: Db, input: z.output<typeof creditSchema>) {
  if (!(await db.system.firm.findUnique({ where: { id: input.firmId } }))) {
    throw new HttpError(404, "NOT_FOUND", "Firm not found.");
  }
  const credit = await db.system.credit.create({
    data: {
      firmId: input.firmId,
      months: input.months,
      reason: `Manual: ${input.reason}`,
      expiresAt: expiry(),
    },
  });
  await db.forFirm({ firmId: input.firmId }).auditLog.create({
    data: {
      firmId: input.firmId,
      action: "PLATFORM_CREDIT_GRANTED",
      target: `${input.months} months`,
    },
  });
  return { id: credit.id };
}

export async function listCredits(db: Db, query: z.output<typeof creditQuery>) {
  const [total, rows] = await Promise.all([
    db.system.credit.count(),
    db.system.credit.findMany({
      include: { firm: { select: { name: true } } },
      orderBy: [{ [query.sort.field]: query.sort.direction }, { id: "asc" }],
      ...offset(query),
    }),
  ]);
  const data = rows.map((c) => ({
    id: c.id,
    firm: c.firm.name,
    months: c.months,
    reason: c.reason,
    expiresAt: c.expiresAt,
    appliedAt: c.appliedAt,
    createdAt: c.createdAt,
  }));
  return { data, meta: { page: query.page, pageSize: query.pageSize, total } };
}
