import type { Ctx } from "../../lib/ctx.js";
import type { Db } from "../../lib/db.js";
import { HttpError } from "../../lib/errors.js";
import type { Mailer } from "../../lib/mailer.js";
import { sendInvite } from "../invites/index.js";

export type UsersDeps = { db: Db; mailer: Mailer; frontendOrigin: string };
type Invitee = { name: string; email: string; role: "MANAGER" | "STAFF" };

const notFound = () => new HttpError(404, "NOT_FOUND", "User not found.");

export async function inviteUser(
  { db, mailer, frontendOrigin }: UsersDeps,
  ctx: Ctx,
  invitee: Invitee,
) {
  const scoped = db.forFirm(ctx);
  // Emails are unique across firms (PLAN D14); the message does not say where it is used.
  const user = await scoped.user
    .create({ data: { firmId: ctx.firmId, ...invitee, status: "INVITED" } })
    .catch((error: { code?: string }) => {
      if (error.code !== "P2002") throw error;
      throw new HttpError(409, "EMAIL_TAKEN", "This email cannot be invited.", {
        email: "Already in use",
      });
    });
  await sendInvite(scoped, mailer, frontendOrigin, ctx, { email: user.email, role: user.role });
  return { id: user.id };
}

export async function resendInvite(
  { db, mailer, frontendOrigin }: UsersDeps,
  ctx: Ctx,
  id: string,
) {
  const scoped = db.forFirm(ctx);
  const user = await scoped.user.findUnique({ where: { id } });
  if (!user) throw notFound();
  if (user.status !== "INVITED")
    throw new HttpError(409, "NOT_INVITED", "This user has already joined.");
  await sendInvite(scoped, mailer, frontendOrigin, ctx, { email: user.email, role: user.role });
}

/** Changes role or status while keeping at least one active admin, even under parallel requests. */
export async function changeUser(
  db: Db,
  ctx: Ctx,
  id: string,
  change: { role?: Ctx["role"]; status?: "ACTIVE" | "SUSPENDED" },
) {
  await db.forFirm(ctx).$transaction(
    async (tx) => {
      const user = await tx.user.findUnique({ where: { id } });
      if (!user) throw notFound();
      if (change.status && user.status === "INVITED") {
        throw new HttpError(409, "NOT_JOINED", "This user has not joined yet.");
      }
      const losesAdmin =
        user.role === "ADMIN" &&
        user.status === "ACTIVE" &&
        ((change.role && change.role !== "ADMIN") || change.status === "SUSPENDED");
      if (
        losesAdmin &&
        (await tx.user.count({ where: { role: "ADMIN", status: "ACTIVE" } })) <= 1
      ) {
        throw new HttpError(409, "LAST_ADMIN", "The firm needs at least one admin.");
      }
      await tx.user.update({ where: { id }, data: change });
      await tx.auditLog.create({
        data: {
          firmId: ctx.firmId,
          userId: ctx.userId,
          action: change.status ? "USER_STATUS" : "USER_ROLE",
          target: `${id}:${change.status ?? change.role}`,
        },
      });
    },
    { isolationLevel: "Serializable" },
  );
}

export async function listUsers(
  db: Db,
  ctx: Ctx,
  query: {
    page: number;
    pageSize: number;
    q?: string;
    sort: { field: string; direction: "asc" | "desc" };
  },
) {
  const scoped = db.forFirm(ctx);
  const where = query.q
    ? {
        OR: [
          { name: { contains: query.q, mode: "insensitive" as const } },
          { email: { contains: query.q, mode: "insensitive" as const } },
        ],
      }
    : {};
  const [rows, total] = await Promise.all([
    scoped.user.findMany({
      where,
      select: { id: true, name: true, email: true, role: true, status: true, lastLoginAt: true },
      orderBy: [{ [query.sort.field]: query.sort.direction }, { id: "asc" }],
      skip: (query.page - 1) * query.pageSize,
      take: query.pageSize,
    }),
    scoped.user.count({ where }),
  ]);
  const counts = await scoped.task.groupBy({
    by: ["assigneeId"],
    where: { assigneeId: { in: rows.map((r) => r.id) }, status: { not: "DONE" } },
    _count: { _all: true },
  });
  const open = new Map(counts.map((c) => [c.assigneeId, c._count._all]));
  return { rows: rows.map((r) => ({ ...r, openTasks: open.get(r.id) ?? 0 })), total };
}

/** Names for manager and staff dropdowns. No emails or status. */
export const userOptions = (db: Db, ctx: Ctx) =>
  db.forFirm(ctx).user.findMany({
    where: { status: "ACTIVE" },
    select: { id: true, name: true, role: true },
    orderBy: { name: "asc" },
    take: 200,
  });
