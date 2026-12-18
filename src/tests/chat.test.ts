import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { PrismaClient } from "@prisma/client";
import { pino } from "pino";
import { io as connect, type Socket } from "socket.io-client";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { seed } from "../../prisma/seed-data.js";
import { createApp } from "../app.js";
import { keyFromBase64 } from "../lib/crypto.js";
import { createDb, type Db } from "../lib/db.js";
import type { Mail } from "../lib/mailer.js";
import { lateRealtime } from "../lib/realtime.js";
import { attachSockets } from "../sockets/index.js";
import { testEnv } from "./helpers.js";

const env = testEnv(inject("databaseUrl"));
const outbox: Mail[] = [];
let db: Db;
let raw: PrismaClient;
let server: Server;
let url: string;
let app: ReturnType<typeof createApp>;
const sockets: Socket[] = [];

const api = (path: string) => `/api/v1${path}`;

async function login(email: string) {
  await raw.rateLimit.deleteMany();
  await request(app).post(api("/auth/otp/request")).send({ email }).expect(200);
  const code = /code is (\d{6})/.exec(outbox.findLast((m) => m.to === email)!.text)![1];
  const res = await request(app).post(api("/auth/otp/verify")).send({ email, code }).expect(200);
  const cookie = (res.headers["set-cookie"] as unknown as string[])[0]!.split(";")[0]!;
  return {
    id: res.body.data.user.id as string,
    cookie,
    get: (path: string) => request(app).get(api(path)).set("Cookie", cookie),
    send: (path: string, body: object = {}) =>
      request(app)
        .post(api(path))
        .set("Cookie", cookie)
        .set("X-CSRF-Token", res.body.data.csrfToken)
        .send(body),
  };
}
type Person = Awaited<ReturnType<typeof login>>;
let manager: Person, staff: Person, otherStaff: Person, rival: Person;

/** Opens a connection the way the browser does: with the session cookie. */
function open(person?: Person) {
  const socket = connect(url, {
    extraHeaders: person ? { cookie: person.cookie } : {},
    transports: ["websocket"],
    reconnection: false,
    forceNew: true,
  });
  sockets.push(socket);
  return socket;
}
const ready = (s: Socket) =>
  new Promise<void>((resolve, reject) => {
    s.on("connect", () => setTimeout(resolve, 150)); // rooms are joined just after connecting
    s.on("connect_error", (e) => reject(e));
  });
const ask = <T = unknown>(s: Socket, event: string, payload: unknown) =>
  s.timeout(3000).emitWithAck(event, payload) as Promise<
    { ok: true; data?: T } | { ok: false; error: string }
  >;
const next = <T = unknown>(s: Socket, event: string) =>
  new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`no ${event}`)), 2000);
    s.once(event, (p: T) => {
      clearTimeout(t);
      resolve(p);
    });
  });
const quiet = (s: Socket, event: string) =>
  new Promise<boolean>((resolve) => {
    const t = setTimeout(() => resolve(true), 600);
    s.once(event, () => {
      clearTimeout(t);
      resolve(false);
    });
  });

beforeAll(async () => {
  db = createDb(env.DATABASE_URL);
  raw = new PrismaClient({ datasourceUrl: env.DATABASE_URL });
  await raw.$executeRawUnsafe("TRUNCATE firms, workflow_templates, rate_limits, otp_codes CASCADE");
  await seed(db, {
    masterKey: keyFromBase64(env.MASTER_KEY, "k"),
    panHmacKey: keyFromBase64(env.PAN_HMAC_KEY, "k"),
  });
  const late = lateRealtime();
  const logger = pino({ level: "silent" });
  app = createApp({
    env,
    logger,
    db,
    mailer: { send: async (m) => void outbox.push(m) },
    realtime: late.realtime,
  });
  server = createServer(app);
  late.bind(attachSockets({ server, db, env, logger }));
  await new Promise<void>((r) => server.listen(0, r));
  url = `http://localhost:${(server.address() as AddressInfo).port}`;
  manager = await login("priya@sharmaca.in");
  staff = await login("suresh@sharmaca.in");
  otherStaff = await login("harika@sharmaca.in");
  rival = await login("meena@raoco.in");
});
afterAll(async () => {
  sockets.forEach((s) => s.close());
  await new Promise((r) => server.close(r));
  await raw.$disconnect();
  await db.close();
});

describe("chat sockets", () => {
  let general: string;

  it("refuses a connection without a session", async () => {
    await expect(ready(open())).rejects.toThrow();
  });

  it("delivers a message to everyone in a group, saved first", async () => {
    await manager.send("/chat/groups", { name: "X", memberIds: [staff.id] }).expect(400);
    await manager.send("/chat/groups", { name: "Team", memberIds: [rival.id] }).expect(404);
    general = (
      await manager
        .send("/chat/groups", { name: "Office", memberIds: [staff.id, otherStaff.id] })
        .expect(201)
    ).body.data.id;
    const [a, b] = [open(manager), open(staff)];
    await Promise.all([ready(a), ready(b)]);
    const heard = next<{ body: string; sender: { name: string } }>(b, "message:new");
    const reply = await ask<{ id: string }>(a, "message:send", {
      channelId: general,
      body: "Good morning team",
    });
    expect(reply.ok).toBe(true);
    expect((await heard).body).toBe("Good morning team");
    expect(await raw.chatMessage.count({ where: { body: "Good morning team" } })).toBe(1);
    const history = (await staff.get(`/chat/channels/${general}/messages`)).body.data;
    expect(history.messages.map((m: { body: string }) => m.body)).toContain("Good morning team");
  });

  it("keeps another firm out of the channel, its history and its events", async () => {
    const r = open(rival);
    await ready(r);
    const refused = await ask(r, "message:send", {
      channelId: general,
      body: "hello from outside",
    });
    expect(refused.ok).toBe(false);
    expect((await ask(r, "channel:join", { channelId: general })).ok).toBe(false);
    await rival.get(`/chat/channels/${general}/messages`).expect(404);
    const spy = quiet(r, "message:new");
    const m = open(manager);
    await ready(m);
    await ask(m, "message:send", { channelId: general, body: "internal" });
    expect(await spy).toBe(true);
    expect(await raw.chatMessage.count({ where: { body: "hello from outside" } })).toBe(0);
  });

  it("shows a direct message only to its two people", async () => {
    const dm = (await manager.send("/chat/dm", { userId: staff.id }).expect(200)).body.data;
    const [a, b, c] = [open(manager), open(staff), open(otherStaff)];
    await Promise.all([ready(a), ready(b), ready(c)]);
    const heard = next<{ body: string }>(b, "message:new");
    const outsider = quiet(c, "message:new");
    expect((await ask(a, "message:send", { channelId: dm.id, body: "Private note" })).ok).toBe(
      true,
    );
    expect((await heard).body).toBe("Private note");
    expect(await outsider).toBe(true);
    expect((await ask(c, "message:send", { channelId: dm.id, body: "snoop" })).ok).toBe(false);
    await otherStaff.get(`/chat/channels/${dm.id}/messages`).expect(404);
    expect((await ask(c, "channel:join", { channelId: dm.id })).ok).toBe(false);
    // The same DM is found again, not duplicated.
    const again = (await staff.send("/chat/dm", { userId: manager.id }).expect(200)).body.data;
    expect(again.id).toBe(dm.id);
  });

  it("keeps a group to its members", async () => {
    const small = (
      await staff.send("/chat/groups", { name: "Two of us", memberIds: [manager.id] }).expect(201)
    ).body.data.id;
    const [a, c] = [open(staff), open(otherStaff)];
    await Promise.all([ready(a), ready(c)]);
    const outsider = quiet(c, "message:new");
    expect((await ask(a, "message:send", { channelId: small, body: "just us" })).ok).toBe(true);
    expect(await outsider).toBe(true);
    expect((await ask(c, "message:send", { channelId: small, body: "snoop" })).ok).toBe(false);
    await otherStaff.get(`/chat/channels/${small}/messages`).expect(404);
    const list = (await otherStaff.get("/chat/channels")).body.data.chats;
    expect(list.map((x: { id: string }) => x.id)).not.toContain(small);
  });

  it("has no firm-wide or project channels: an old one cannot be opened and none is listed", async () => {
    const project = await raw.project.findFirstOrThrow();
    const old = await raw.chatChannel.create({
      data: { firmId: project.firmId, type: "PROJECT", projectId: project.id },
    });
    const firmWide = await raw.chatChannel.create({
      data: { firmId: project.firmId, type: "FIRM" },
    });
    await manager.get(`/chat/channels/${firmWide.id}/messages`).expect(404);
    const list = (await manager.get("/chat/channels")).body.data;
    expect(JSON.stringify(list)).not.toContain(old.id);
    expect(JSON.stringify(list)).not.toContain(firmWide.id);
    await manager.get(`/chat/channels/${old.id}/messages`).expect(404);
    const m = open(manager);
    await ready(m);
    expect((await ask(m, "message:send", { channelId: old.id, body: "status?" })).ok).toBe(false);
  });

  it("edits and deletes only your own message, within 10 minutes", async () => {
    const [a, b] = [open(manager), open(staff)];
    await Promise.all([ready(a), ready(b)]);
    const sent = (
      await ask<{ id: string }>(a, "message:send", { channelId: general, body: "Draft" })
    ).ok
      ? await raw.chatMessage.findFirstOrThrow({ where: { body: "Draft" } })
      : null;
    expect(sent).not.toBeNull();
    const edited = next<{ body: string; editedAt: string }>(b, "message:edited");
    expect((await ask(a, "message:edit", { id: sent!.id, body: "Final" })).ok).toBe(true);
    expect((await edited).body).toBe("Final");
    expect((await ask(b, "message:edit", { id: sent!.id, body: "hijack" })).ok).toBe(false);
    expect((await ask(b, "message:delete", { id: sent!.id })).ok).toBe(false);
    await raw.chatMessage.update({
      where: { id: sent!.id },
      data: { createdAt: new Date(Date.now() - 11 * 60_000) },
    });
    const late = await ask(a, "message:edit", { id: sent!.id, body: "Too late" });
    expect(late).toMatchObject({ ok: false });
    const gone = await raw.chatMessage.create({
      data: { firmId: sent!.firmId, channelId: general, senderId: manager.id, body: "Oops" },
    });
    const deleted = next<{ id: string }>(b, "message:deleted");
    expect((await ask(a, "message:delete", { id: gone.id })).ok).toBe(true);
    expect((await deleted).id).toBe(gone.id);
    const history = (await staff.get(`/chat/channels/${general}/messages`)).body.data.messages;
    expect(history.find((m: { id: string }) => m.id === gone.id)).toMatchObject({
      deleted: true,
      body: "",
    });
  });

  it("notifies a mentioned person, and sends typing to others only", async () => {
    const [a, b] = [open(manager), open(staff)];
    await Promise.all([ready(a), ready(b)]);
    const typing = next<{ name: string }>(b, "typing");
    const selfTyping = quiet(a, "typing");
    await ask(a, "typing", { channelId: general });
    expect((await typing).name).toBe("Priya N");
    expect(await selfTyping).toBe(true);
    await ask(a, "message:send", { channelId: general, body: "Hi @Suresh B please check" });
    expect(await raw.notification.count({ where: { userId: staff.id, type: "MENTION" } })).toBe(1);
  });

  it("counts unread and clears it when read, and searches a channel", async () => {
    const list = (await otherStaff.get("/chat/channels")).body.data;
    const before = list.chats.find((c: { id: string }) => c.id === general).unread;
    expect(before).toBeGreaterThan(0);
    const last = (await otherStaff.get(`/chat/channels/${general}/messages`)).body.data.messages.at(
      -1,
    );
    const o = open(otherStaff);
    await ready(o);
    expect((await ask(o, "channel:read", { channelId: general, messageId: last.id })).ok).toBe(
      true,
    );
    const after = (await otherStaff.get("/chat/channels")).body.data.chats;
    expect(after.find((c: { id: string }) => c.id === general).unread).toBe(0);
    expect(after[0].last).toBeTruthy();
    const found = (await staff.get(`/chat/channels/${general}/messages?q=Private`)).body.data
      .messages;
    expect(found).toHaveLength(0);
    const hit = (await staff.get(`/chat/channels/${general}/messages?q=Good`)).body.data.messages;
    expect(hit).toHaveLength(1);
  });

  it("lists teammates for anyone, never another firm's", async () => {
    const list = (await staff.get("/chat/people")).body.data;
    expect(list.map((p: { id: string }) => p.id)).toContain(manager.id);
    expect(list.map((p: { id: string }) => p.id)).not.toContain(rival.id);
    expect(list.map((p: { id: string }) => p.id)).not.toContain(staff.id);
  });

  it("refuses bad payloads", async () => {
    const m = open(manager);
    await ready(m);
    expect((await ask(m, "message:send", { channelId: "nope", body: "x" })).ok).toBe(false);
    expect((await ask(m, "message:send", { channelId: general, body: "   " })).ok).toBe(false);
  });
});
