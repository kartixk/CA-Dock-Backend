import type { Ctx } from "../../lib/ctx.js";
import type { Db } from "../../lib/db.js";
import { HttpError } from "../../lib/errors.js";

export type NotificationDeps = { db: Db };
export type NewNotification = {
  userId: string;
  type: string;
  title: string;
  body?: string;
  link?: string;
};

/** Called by other modules (tasks, chat, documents). The person who acted is never told. */
export async function notify(db: Db, firmId: string, n: NewNotification, actorId?: string) {
  if (n.userId === actorId) return;
  await db.forFirm({ firmId }).notification.create({
    data: {
      firmId,
      userId: n.userId,
      type: n.type,
      title: n.title.slice(0, 200),
      body: n.body?.slice(0, 300),
      link: n.link,
    },
  });
}

export async function listNotifications({ db }: NotificationDeps, ctx: Ctx) {
  const scoped = db.forFirm(ctx);
  const [rows, unread] = await Promise.all([
    scoped.notification.findMany({
      where: { userId: ctx.userId },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: 30,
      select: {
        id: true,
        type: true,
        title: true,
        body: true,
        link: true,
        readAt: true,
        createdAt: true,
      },
    }),
    scoped.notification.count({ where: { userId: ctx.userId, readAt: null } }),
  ]);
  return { items: rows, unread };
}

export async function unreadCount({ db }: NotificationDeps, ctx: Ctx) {
  return db.forFirm(ctx).notification.count({ where: { userId: ctx.userId, readAt: null } });
}

export async function markRead({ db }: NotificationDeps, ctx: Ctx, id: string) {
  const { count } = await db.forFirm(ctx).notification.updateMany({
    where: { id, userId: ctx.userId, readAt: null },
    data: { readAt: new Date() },
  });
  if (!count) {
    const exists = await db.forFirm(ctx).notification.count({ where: { id, userId: ctx.userId } });
    if (!exists) throw new HttpError(404, "NOT_FOUND", "Notification not found.");
  }
}

export async function markAllRead({ db }: NotificationDeps, ctx: Ctx) {
  await db.forFirm(ctx).notification.updateMany({
    where: { userId: ctx.userId, readAt: null },
    data: { readAt: new Date() },
  });
}

/** Kept for 90 days (PRD). Run by the job runner. */
export async function pruneNotifications(db: Db) {
  const cutoff = new Date(Date.now() - 90 * 86_400_000);
  // eslint-disable-next-line no-restricted-syntax -- housekeeping across all firms
  await db.system.notification.deleteMany({ where: { createdAt: { lt: cutoff } } });
}
