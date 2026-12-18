import type { Server as HttpServer } from "node:http";
import type { Request, Response } from "express";
import type { Logger } from "pino";
import { Server, type Socket } from "socket.io";
import { z } from "zod";
import type { Env } from "../config/env.js";
import { burstLimit } from "../lib/burstLimit.js";
import type { Ctx } from "../lib/ctx.js";
import type { Db } from "../lib/db.js";
import { HttpError } from "../lib/errors.js";
import type { Realtime } from "../lib/realtime.js";
import { requireSession } from "../modules/auth/index.js";
import {
  canUseChannel,
  deleteMessage,
  editMessage,
  markRead,
  roomsFor,
  sendMessage,
  type ChatDeps,
} from "../modules/chat/index.js";

const id = z.uuid();
const events = {
  "message:send": z.object({ channelId: id, body: z.string().max(4000) }),
  "message:edit": z.object({ id, body: z.string().max(4000) }),
  "message:delete": z.object({ id }),
  typing: z.object({ channelId: id }),
  "channel:read": z.object({ channelId: id, messageId: id }),
  "channel:join": z.object({ channelId: id }),
};
type Ack = (reply: { ok: true; data?: unknown } | { ok: false; error: string }) => void;

/**
 * Socket.IO for chat (S22). Sign-in is the same session cookie as the API. Every event checks
 * the person may use the channel, saves first, then broadcasts to the room. Rooms only.
 */
export function attachSockets({
  server,
  db,
  env,
  logger,
}: {
  server: HttpServer;
  db: Db;
  env: Env;
  logger: Logger;
}): Realtime {
  const io = new Server(server, {
    path: "/socket.io",
    cors: { origin: [env.FRONTEND_ORIGIN], credentials: true },
    maxHttpBufferSize: 16_000,
  });
  const session = requireSession(db);
  const realtime: Realtime = {
    publish: (room, event, payload) => void io.to(room).emit(event, payload),
    join: (userId, room) => void io.in(`user:${userId}`).socketsJoin(room),
  };
  const deps: ChatDeps = { db, realtime };

  // The handshake is an ordinary GET carrying the cookie, so the API's own check is reused.
  io.use((socket, next) => {
    const req = socket.request as unknown as Request;
    const stub = { setHeader: () => undefined } as unknown as Response;
    const done = (err?: unknown) => {
      if (err) return next(new Error(err instanceof HttpError ? err.code : "UNAUTHENTICATED"));
      socket.data.ctx = req.ctx;
      next();
    };
    Promise.resolve(session(req, stub, done) as unknown).catch(done);
  });

  io.on("connection", (socket: Socket) => {
    const ctx = socket.data.ctx as Ctx;
    void socket.join(`user:${ctx.userId}`);
    roomsFor(deps, ctx)
      .then((ids) => socket.join(ids.map((c) => `channel:${c}`)))
      .catch((err: unknown) => logger.warn({ err }, "could not join chat rooms"));

    function on<K extends keyof typeof events>(
      name: K,
      run: (input: z.output<(typeof events)[K]>) => Promise<unknown>,
    ) {
      socket.on(name, ((raw: unknown, ack?: Ack) => {
        const reply = typeof ack === "function" ? ack : () => undefined;
        const parsed = events[name].safeParse(raw);
        if (!parsed.success) return reply({ ok: false, error: "That request is not valid." });
        try {
          burstLimit(`chat:${ctx.userId}`, 120, 60);
        } catch {
          return reply({ ok: false, error: "Slow down a little." });
        }
        run(parsed.data as z.output<(typeof events)[K]>)
          .then((data) => reply({ ok: true, data }))
          .catch((err: unknown) => {
            if (!(err instanceof HttpError)) logger.error({ err }, "chat event failed");
            reply({
              ok: false,
              error: err instanceof HttpError ? err.message : "Something went wrong.",
            });
          });
      }) as never);
    }

    on("message:send", ({ channelId, body }) => sendMessage(deps, ctx, channelId, body));
    on("message:edit", (m) => editMessage(deps, ctx, m.id, m.body));
    on("message:delete", (m) => deleteMessage(deps, ctx, m.id));
    on("channel:read", ({ channelId, messageId }) => markRead(deps, ctx, channelId, messageId));
    on("channel:join", async ({ channelId }) => {
      await canUseChannel(db, ctx, channelId);
      await socket.join(`channel:${channelId}`);
    });
    on("typing", async ({ channelId }) => {
      await canUseChannel(db, ctx, channelId);
      const who = await db.forFirm(ctx).user.findFirst({
        where: { id: ctx.userId },
        select: { name: true },
      });
      socket.to(`channel:${channelId}`).emit("typing", {
        channelId,
        userId: ctx.userId,
        name: who?.name ?? "Someone",
      });
    });
  });

  return realtime;
}
