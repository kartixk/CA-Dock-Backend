import type { Ctx } from "../../lib/ctx.js";
import type { Db } from "../../lib/db.js";
import { isoDate } from "../../lib/dates.js";
import { HttpError } from "../../lib/errors.js";
import { notify } from "../notifications/index.js";

export type LeaveInput = { fromDate: string; toDate: string; reason: string };
const date = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const MAX_DAYS = 90;

const shape = (r: {
  id: string;
  fromDate: Date;
  toDate: Date;
  reason: string;
  status: string;
  decidedAt: Date | null;
  createdAt: Date;
  user?: { id: string; name: string };
}) => ({
  id: r.id,
  fromDate: isoDate(r.fromDate)!,
  toDate: isoDate(r.toDate)!,
  days: Math.round((r.toDate.getTime() - r.fromDate.getTime()) / 86_400_000) + 1,
  reason: r.reason,
  status: r.status,
  decidedAt: r.decidedAt,
  createdAt: r.createdAt,
  user: r.user ?? null,
});

/** A person asks for leave for themselves; admins are told. Overlaps with a live request are refused. */
export async function requestLeave(db: Db, ctx: Ctx, input: LeaveInput) {
  const from = date(input.fromDate);
  const to = date(input.toDate);
  if (to < from)
    throw new HttpError(400, "VALIDATION", "The end date is before the start date.", {
      toDate: "Choose a date on or after the start",
    });
  if ((to.getTime() - from.getTime()) / 86_400_000 >= MAX_DAYS) {
    throw new HttpError(400, "VALIDATION", "Leave can be at most 90 days at a time.");
  }
  const scoped = db.forFirm(ctx);
  const clash = await scoped.leaveRequest.count({
    where: {
      userId: ctx.userId,
      status: { in: ["PENDING", "APPROVED"] },
      fromDate: { lte: to },
      toDate: { gte: from },
    },
  });
  if (clash) throw new HttpError(409, "OVERLAP", "You already have leave on some of these dates.");
  const row = await scoped.leaveRequest.create({
    data: {
      firmId: ctx.firmId,
      userId: ctx.userId,
      fromDate: from,
      toDate: to,
      reason: input.reason,
    },
    include: { user: { select: { id: true, name: true } } },
  });
  const admins = await scoped.user.findMany({
    where: { role: "ADMIN", status: "ACTIVE" },
    select: { id: true },
    take: 20,
  });
  for (const admin of admins) {
    await notify(
      db,
      ctx.firmId,
      {
        userId: admin.id,
        type: "LEAVE_REQUEST",
        title: `${row.user.name} asked for leave`,
        body: `${input.fromDate} to ${input.toDate}`,
        link: "/app/owner/attendance?leave=1",
      },
      ctx.userId,
    );
  }
  return shape(row);
}

export async function myLeave(db: Db, ctx: Ctx, fyStart: Date, fyEnd: Date) {
  const scoped = db.forFirm(ctx);
  const rows = await scoped.leaveRequest.findMany({
    where: { userId: ctx.userId },
    orderBy: [{ fromDate: "desc" }, { id: "desc" }],
    take: 100,
  });
  const taken = rows
    .filter((r) => r.status === "APPROVED" && r.fromDate >= fyStart && r.fromDate < fyEnd)
    .reduce((n, r) => n + shape(r).days, 0);
  return { requests: rows.map(shape), approvedDaysThisYear: taken };
}

/** Pending first, then the latest decided ones. Admin only (route enforces). */
export async function listLeave(db: Db, ctx: Ctx, status?: "PENDING" | "APPROVED" | "REJECTED") {
  const rows = await db.forFirm(ctx).leaveRequest.findMany({
    where: status ? { status } : {},
    orderBy: [{ status: "asc" }, { fromDate: "desc" }, { id: "asc" }],
    take: 200,
    include: { user: { select: { id: true, name: true } } },
  });
  return rows.map(shape);
}

export async function decideLeave(db: Db, ctx: Ctx, id: string, decision: "APPROVED" | "REJECTED") {
  const scoped = db.forFirm(ctx);
  const row = await scoped.leaveRequest.findUnique({ where: { id } });
  if (!row) throw new HttpError(404, "NOT_FOUND", "Leave request not found.");
  if (row.status !== "PENDING")
    throw new HttpError(409, "DECIDED", "This request is already decided.");
  if (row.userId === ctx.userId) {
    throw new HttpError(403, "OWN_LEAVE", "Another admin has to decide your own leave.");
  }
  await scoped.leaveRequest.update({
    where: { id },
    data: { status: decision, decidedAt: new Date() },
  });
  await scoped.auditLog.create({
    data: { firmId: ctx.firmId, userId: ctx.userId, action: `LEAVE_${decision}`, target: id },
  });
  await notify(
    db,
    ctx.firmId,
    {
      userId: row.userId,
      type: "LEAVE_DECIDED",
      title: `Your leave was ${decision === "APPROVED" ? "approved" : "rejected"}`,
      body: `${isoDate(row.fromDate)} to ${isoDate(row.toDate)}`,
      link: "/app/profile",
    },
    ctx.userId,
  );
}
