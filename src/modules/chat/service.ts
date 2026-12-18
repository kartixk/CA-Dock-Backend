import type { Ctx } from "../../lib/ctx.js";
import type { Db } from "../../lib/db.js";
import { HttpError } from "../../lib/errors.js";
import type { Realtime } from "../../lib/realtime.js";
import { notify } from "../notifications/index.js";

export type ChatDeps = { db: Db; realtime: Realtime };
export const EDIT_WINDOW_MS = 10 * 60_000;
const MAX_GROUP = 100;
const forbidden = () => new HttpError(404, "NOT_FOUND", "Chat not found.");

const dmKey = (a: string, b: string) => [a, b].sort().join(":");

/**
 * The one place that decides who may read or write a chat: the two people of a direct message,
 * or the members of a group. Called on every request and every socket event.
 * Old firm-wide and project channels are closed to everyone.
 */
async function access(db: Db, ctx: Ctx, channelId: string) {
  const scoped = db.forFirm(ctx);
  const channel = await scoped.chatChannel.findFirst({ where: { id: channelId } });
  if (!channel) throw forbidden();
  if (channel.type === "DIRECT") {
    if (!channel.dmKey?.split(":").includes(ctx.userId)) throw forbidden();
  } else if (channel.type === "GROUP") {
    const member = await scoped.chatChannelMember.count({
      where: { channelId, userId: ctx.userId },
    });
    if (!member) throw forbidden();
  } else {
    throw forbidden();
  }
  return channel;
}
export const canUseChannel = async (db: Db, ctx: Ctx, channelId: string) => {
  await access(db, ctx, channelId);
};

const shape = (m: {
  id: string;
  channelId: string;
  body: string;
  createdAt: Date;
  editedAt: Date | null;
  deletedAt: Date | null;
  sender: { id: string; name: string };
}) => ({
  id: m.id,
  channelId: m.channelId,
  body: m.deletedAt ? "" : m.body,
  deleted: Boolean(m.deletedAt),
  createdAt: m.createdAt,
  editedAt: m.editedAt,
  sender: m.sender,
});
export type ChatMessageOut = ReturnType<typeof shape>;
const senderSelect = { select: { id: true, name: true } } as const;

/** Your chats, newest first, each with its last message and unread count. */
export async function listChannels({ db }: ChatDeps, ctx: Ctx) {
  const scoped = db.forFirm(ctx);
  const mine = await scoped.chatChannelMember.findMany({ where: { userId: ctx.userId } });
  const channels = await scoped.chatChannel.findMany({
    where: {
      OR: [
        { type: "DIRECT", dmKey: { contains: ctx.userId } },
        { type: "GROUP", id: { in: mine.map((m) => m.channelId) } },
      ],
    },
    take: 300,
  });
  const lastRead = new Map(mine.map((m) => [m.channelId, m.lastReadMessageId]));
  const readIds = [...lastRead.values()].filter((v): v is string => Boolean(v));
  const [readRows, lasts, unreadCounts, groupMembers] = await Promise.all([
    scoped.chatMessage.findMany({
      where: { id: { in: readIds } },
      select: { id: true, createdAt: true },
    }),
    Promise.all(
      channels.map((c) =>
        scoped.chatMessage.findFirst({
          where: { channelId: c.id },
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          include: { sender: senderSelect },
        }),
      ),
    ),
    Promise.all(
      channels.map((c) => {
        const readId = lastRead.get(c.id);
        return scoped.chatMessage
          .count({
            where: { channelId: c.id, deletedAt: null, senderId: { not: ctx.userId } },
          })
          .then(async (all) => {
            if (!readId) return all;
            const at = (await scoped.chatMessage.findFirst({ where: { id: readId } }))?.createdAt;
            return at
              ? scoped.chatMessage.count({
                  where: {
                    channelId: c.id,
                    deletedAt: null,
                    senderId: { not: ctx.userId },
                    createdAt: { gt: at },
                  },
                })
              : all;
          });
      }),
    ),
    scoped.chatChannelMember.findMany({
      where: { channelId: { in: channels.filter((c) => c.type === "GROUP").map((c) => c.id) } },
      select: { channelId: true, user: { select: { id: true, name: true } } },
    }),
  ]);
  void readRows;
  const otherIds = channels
    .filter((c) => c.type === "DIRECT")
    .map((c) => c.dmKey!.split(":").find((id) => id !== ctx.userId) ?? ctx.userId);
  const people = await scoped.user.findMany({
    where: { id: { in: otherIds } },
    select: { id: true, name: true },
  });
  const name = new Map(people.map((p) => [p.id, p.name]));

  const items = channels.map((c, i) => {
    const last = lasts[i];
    const other =
      c.type === "DIRECT"
        ? (c.dmKey!.split(":").find((id) => id !== ctx.userId) ?? ctx.userId)
        : null;
    return {
      id: c.id,
      type: c.type as "DIRECT" | "GROUP",
      name: c.type === "GROUP" ? (c.name ?? "Group") : (name.get(other!) ?? "Team member"),
      userId: other,
      members:
        c.type === "GROUP"
          ? groupMembers.filter((m) => m.channelId === c.id).map((m) => m.user)
          : [],
      unread: unreadCounts[i]!,
      last: last && {
        body: last.deletedAt ? "" : last.body,
        deleted: Boolean(last.deletedAt),
        at: last.createdAt,
        mine: last.senderId === ctx.userId,
        senderName: last.sender.name,
      },
      sortAt: (last?.createdAt ?? c.createdAt).getTime(),
    };
  });
  items.sort((a, b) => b.sortAt - a.sortAt);
  return { chats: items.map(({ sortAt, ...rest }) => (void sortAt, rest)) };
}

export async function openDirect({ db, realtime }: ChatDeps, ctx: Ctx, userId: string) {
  if (userId === ctx.userId) throw new HttpError(400, "VALIDATION", "Choose someone else.");
  const scoped = db.forFirm(ctx);
  const person = await scoped.user.findFirst({
    where: { id: userId, status: "ACTIVE" },
    select: { id: true, name: true },
  });
  if (!person) throw new HttpError(404, "NOT_FOUND", "That person is not on your team.");
  const key = dmKey(ctx.userId, userId);
  let channel = await scoped.chatChannel.findFirst({ where: { dmKey: key } });
  if (!channel) {
    channel = await scoped.chatChannel.create({
      data: { firmId: ctx.firmId, type: "DIRECT", dmKey: key },
    });
    await scoped.chatChannelMember.createMany({
      data: [ctx.userId, userId].map((id) => ({
        firmId: ctx.firmId,
        channelId: channel!.id,
        userId: id,
      })),
    });
  }
  realtime.join(ctx.userId, `channel:${channel.id}`);
  realtime.join(userId, `channel:${channel.id}`);
  realtime.publish(`user:${userId}`, "channel:new", { id: channel.id });
  return { id: channel.id, userId: person.id, name: person.name };
}

/** A group is made by one person for the people they pick. Everyone in it may write. */
export async function createGroup(
  { db, realtime }: ChatDeps,
  ctx: Ctx,
  input: { name: string; memberIds: string[] },
) {
  const name = input.name.trim();
  if (name.length < 2)
    throw new HttpError(400, "VALIDATION", "Give the group a name.", {
      name: "Give the group a name.",
    });
  const ids = [...new Set(input.memberIds)].filter((id) => id !== ctx.userId);
  if (ids.length === 0) {
    throw new HttpError(400, "VALIDATION", "Pick at least one person.", {
      memberIds: "Pick at least one person.",
    });
  }
  if (ids.length >= MAX_GROUP) throw new HttpError(400, "VALIDATION", "That is too many people.");
  const scoped = db.forFirm(ctx);
  const found = await scoped.user.count({ where: { id: { in: ids }, status: "ACTIVE" } });
  if (found !== ids.length) throw new HttpError(404, "NOT_FOUND", "Someone is not on your team.");
  const channel = await scoped.chatChannel.create({
    data: { firmId: ctx.firmId, type: "GROUP", name },
  });
  const all = [ctx.userId, ...ids];
  await scoped.chatChannelMember.createMany({
    data: all.map((userId) => ({ firmId: ctx.firmId, channelId: channel.id, userId })),
  });
  for (const userId of all) {
    realtime.join(userId, `channel:${channel.id}`);
    if (userId !== ctx.userId)
      realtime.publish(`user:${userId}`, "channel:new", { id: channel.id });
  }
  return { id: channel.id };
}

export async function history(
  { db }: ChatDeps,
  ctx: Ctx,
  channelId: string,
  opts: { before?: string; q?: string },
) {
  await access(db, ctx, channelId);
  const scoped = db.forFirm(ctx);
  const cursor = opts.before
    ? await scoped.chatMessage.findFirst({ where: { id: opts.before, channelId } })
    : null;
  const rows = await scoped.chatMessage.findMany({
    where: {
      channelId,
      ...(opts.q && { deletedAt: null, body: { contains: opts.q, mode: "insensitive" } }),
      ...(cursor && { createdAt: { lt: cursor.createdAt } }),
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: 50,
    include: { sender: senderSelect },
  });
  const member = await scoped.chatChannelMember.findFirst({
    where: { channelId, userId: ctx.userId },
  });
  return {
    messages: rows.map(shape).reverse(),
    hasMore: rows.length === 50,
    lastReadMessageId: member?.lastReadMessageId ?? null,
  };
}

/** Saved first, then broadcast (PRD S22). Mentions notify the named people. */
export async function sendMessage(deps: ChatDeps, ctx: Ctx, channelId: string, body: string) {
  const { db, realtime } = deps;
  const text = body.trim();
  if (!text) throw new HttpError(400, "VALIDATION", "Write a message.");
  if (text.length > 4000) throw new HttpError(400, "VALIDATION", "That message is too long.");
  const channel = await access(db, ctx, channelId);
  const row = await db.forFirm(ctx).chatMessage.create({
    data: { firmId: ctx.firmId, channelId, senderId: ctx.userId, body: text },
    include: { sender: senderSelect },
  });
  const out = shape(row);
  realtime.publish(`channel:${channelId}`, "message:new", out);
  await mention(deps, ctx, channel.id, row.sender.name, text);
  return out;
}

async function mention(
  { db }: ChatDeps,
  ctx: Ctx,
  channelId: string,
  senderName: string,
  text: string,
) {
  if (!text.includes("@")) return;
  const team = await db.forFirm(ctx).user.findMany({
    where: { status: "ACTIVE", id: { not: ctx.userId } },
    select: { id: true, name: true, role: true },
    take: 500,
  });
  const lower = text.toLowerCase();
  for (const person of team) {
    if (!lower.includes(`@${person.name.toLowerCase()}`)) continue;
    // Only people who may read this chat are told about it.
    const allowed = await access(db, { ...ctx, userId: person.id, role: person.role }, channelId)
      .then(() => true)
      .catch(() => false);
    if (!allowed) continue;
    await notify(
      db,
      ctx.firmId,
      {
        userId: person.id,
        type: "MENTION",
        title: `${senderName} mentioned you`,
        body: text,
        link: `/app/chat?channel=${channelId}`,
      },
      ctx.userId,
    );
  }
}

async function ownMessage(db: Db, ctx: Ctx, id: string) {
  const message = await db.forFirm(ctx).chatMessage.findFirst({
    where: { id, senderId: ctx.userId, deletedAt: null },
  });
  if (!message) throw new HttpError(404, "NOT_FOUND", "Message not found.");
  await access(db, ctx, message.channelId);
  if (Date.now() - message.createdAt.getTime() > EDIT_WINDOW_MS) {
    throw new HttpError(
      409,
      "TOO_LATE",
      "You can change a message for 10 minutes after sending it.",
    );
  }
  return message;
}

export async function editMessage({ db, realtime }: ChatDeps, ctx: Ctx, id: string, body: string) {
  const text = body.trim();
  if (!text || text.length > 4000) throw new HttpError(400, "VALIDATION", "Write a message.");
  const message = await ownMessage(db, ctx, id);
  const row = await db.forFirm(ctx).chatMessage.update({
    where: { id },
    data: { body: text, editedAt: new Date() },
    include: { sender: senderSelect },
  });
  const out = shape(row);
  realtime.publish(`channel:${message.channelId}`, "message:edited", out);
  return out;
}

export async function deleteMessage({ db, realtime }: ChatDeps, ctx: Ctx, id: string) {
  const message = await ownMessage(db, ctx, id);
  await db.forFirm(ctx).chatMessage.update({ where: { id }, data: { deletedAt: new Date() } });
  realtime.publish(`channel:${message.channelId}`, "message:deleted", {
    id,
    channelId: message.channelId,
  });
}

export async function markRead({ db }: ChatDeps, ctx: Ctx, channelId: string, messageId: string) {
  await access(db, ctx, channelId);
  const scoped = db.forFirm(ctx);
  const message = await scoped.chatMessage.findFirst({ where: { id: messageId, channelId } });
  if (!message) return;
  const member = await scoped.chatChannelMember.findFirst({
    where: { channelId, userId: ctx.userId },
  });
  if (!member) return;
  const current = member.lastReadMessageId
    ? await scoped.chatMessage.findFirst({ where: { id: member.lastReadMessageId } })
    : null;
  if (!current || current.createdAt < message.createdAt) {
    await scoped.chatChannelMember.update({
      where: { id: member.id },
      data: { lastReadMessageId: messageId },
    });
  }
}

/** Chat rooms this person may join right now (used when a socket connects). */
export async function roomsFor({ db }: ChatDeps, ctx: Ctx) {
  const scoped = db.forFirm(ctx);
  const rows = await scoped.chatChannelMember.findMany({
    where: { userId: ctx.userId, channel: { type: { in: ["DIRECT", "GROUP"] } } },
    select: { channelId: true },
    take: 500,
  });
  return rows.map((r) => r.channelId);
}

/** Everyone in the firm you can message. Staff need this too, so it is not the owner-only list. */
export async function people({ db }: ChatDeps, ctx: Ctx) {
  return db.forFirm(ctx).user.findMany({
    where: { status: "ACTIVE", id: { not: ctx.userId } },
    orderBy: [{ name: "asc" }, { id: "asc" }],
    select: { id: true, name: true, role: true },
    take: 500,
  });
}
