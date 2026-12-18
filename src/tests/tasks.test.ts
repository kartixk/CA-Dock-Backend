import { PrismaClient } from "@prisma/client";
import { pino } from "pino";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { seed } from "../../prisma/seed-data.js";
import { createApp } from "../app.js";
import { keyFromBase64 } from "../lib/crypto.js";
import { createDb, type Db } from "../lib/db.js";
import type { Mail } from "../lib/mailer.js";
import { testEnv } from "./helpers.js";

const env = testEnv(inject("databaseUrl"));
const outbox: Mail[] = [];
let db: Db;
let raw: PrismaClient;
let app: ReturnType<typeof createApp>;
let admin: Session, manager: Session, staff: Session, otherStaff: Session, rival: Session;
let projectId: string;

const api = (path: string) => `/api/v1${path}`;

async function login(email: string) {
  await raw.rateLimit.deleteMany();
  await request(app).post(api("/auth/otp/request")).send({ email }).expect(200);
  const code = /code is (\d{6})/.exec(outbox.findLast((m) => m.to === email)!.text)![1];
  const res = await request(app).post(api("/auth/otp/verify")).send({ email, code }).expect(200);
  const cookie = (res.headers["set-cookie"] as unknown as string[])[0]!.split(";")[0]!;
  const csrf: string = res.body.data.csrfToken;
  return {
    id: res.body.data.user.id as string,
    get: (path: string) => request(app).get(api(path)).set("Cookie", cookie),
    send: (method: "post" | "patch" | "delete", path: string, body: object = {}) =>
      request(app)[method](api(path)).set("Cookie", cookie).set("X-CSRF-Token", csrf).send(body),
  };
}
type Session = Awaited<ReturnType<typeof login>>;

beforeAll(async () => {
  db = createDb(env.DATABASE_URL);
  raw = new PrismaClient({ datasourceUrl: env.DATABASE_URL });
  await raw.$executeRawUnsafe("TRUNCATE firms, workflow_templates, rate_limits, otp_codes CASCADE");
  await seed(db, {
    masterKey: keyFromBase64(env.MASTER_KEY, "k"),
    panHmacKey: keyFromBase64(env.PAN_HMAC_KEY, "k"),
  });
  app = createApp({
    env,
    logger: pino({ level: "silent" }),
    db,
    mailer: { send: async (m) => void outbox.push(m) },
  });
  admin = await login("ravi@sharmaca.in");
  manager = await login("priya@sharmaca.in");
  staff = await login("suresh@sharmaca.in");
  otherStaff = await login("harika@sharmaca.in");
  rival = await login("meena@raoco.in");
  projectId = (await raw.project.findFirstOrThrow({ where: { serviceKey: "gst_monthly" } })).id;
});
afterAll(async () => {
  await raw.$disconnect();
  await db.close();
});

describe("tasks", () => {
  let id: string;

  it("lets only a manager or admin create and assign, and tells the assignee", async () => {
    const input = {
      title: "Reconcile GSTR-2B for November",
      projectId,
      assigneeId: staff.id,
      dueDate: "2026-12-20",
      priority: "URGENT",
    };
    await staff.send("post", "/tasks", input).expect(403);
    outbox.length = 0;
    id = (await manager.send("post", "/tasks", input).expect(201)).body.data.id;
    const note = await raw.notification.findFirstOrThrow({ where: { userId: staff.id } });
    expect(note).toMatchObject({ type: "TASK_ASSIGNED", link: `/app/tasks?open=${id}` });
    expect(outbox.at(-1)!.to).toBe("suresh@sharmaca.in");
    // Assigning to yourself makes no notice.
    await admin.send("post", "/tasks", { title: "Own task", assigneeId: admin.id }).expect(201);
    expect(await raw.notification.count({ where: { userId: admin.id } })).toBe(0);
  });

  it("refuses people and projects from another firm", async () => {
    const other = await raw.user.findFirstOrThrow({ where: { email: "meena@raoco.in" } });
    const bad = await manager.send("post", "/tasks", { title: "Not mine", assigneeId: other.id });
    expect(bad.status).toBe(400);
    await rival
      .send("post", "/tasks", { title: "x1", assigneeId: rival.id, projectId })
      .expect(400);
    await rival.get(`/tasks/${id}`).expect(404);
  });

  it("shows staff only their own tasks, and managers the whole firm", async () => {
    const mine = (await staff.get("/tasks")).body.data;
    expect(mine.map((t: { id: string }) => t.id)).toContain(id);
    expect(mine.every((t: { assignee: { id: string } }) => t.assignee.id === staff.id)).toBe(true);
    expect(
      (await otherStaff.get("/tasks")).body.data.map((t: { id: string }) => t.id),
    ).not.toContain(id);
    await otherStaff.get(`/tasks/${id}`).expect(404);
    const all = (await manager.get("/tasks")).body.data;
    expect(all.length).toBeGreaterThanOrEqual(2);
    // Staff cannot widen the view with a filter.
    const wide = await staff.get(`/tasks?assignee=${otherStaff.id}`);
    expect(wide.body.data.map((t: { id: string }) => t.id)).toEqual(
      mine.map((t: { id: string }) => t.id),
    );
    expect((await rival.get("/tasks")).body.data).toHaveLength(0);
  });

  it("lets staff change the status and comment, not the details", async () => {
    await staff.send("patch", `/tasks/${id}`, { status: "IN_PROGRESS" }).expect(200);
    await staff.send("patch", `/tasks/${id}`, { title: "Renamed" }).expect(403);
    await staff.send("patch", `/tasks/${id}`, { assigneeId: otherStaff.id }).expect(403);
    await otherStaff.send("patch", `/tasks/${id}`, { status: "DONE" }).expect(404);
    await staff
      .send("post", `/tasks/${id}/comments`, { body: "Started, waiting on 2B" })
      .expect(201);
    await otherStaff.send("post", `/tasks/${id}/comments`, { body: "hi" }).expect(404);
    const task = (await staff.get(`/tasks/${id}`)).body.data;
    expect(task.status).toBe("IN_PROGRESS");
    expect(task.comments).toHaveLength(1);
    // The manager who assigned it hears about the comment.
    expect(
      await raw.notification.count({ where: { userId: manager.id, type: "TASK_COMMENT" } }),
    ).toBe(1);
  });

  it("lets a manager reassign, and tells the new person", async () => {
    await manager.send("patch", `/tasks/${id}`, { assigneeId: otherStaff.id }).expect(200);
    expect(await raw.notification.count({ where: { userId: otherStaff.id } })).toBe(1);
    await staff.get(`/tasks/${id}`).expect(404);
    await otherStaff.get(`/tasks/${id}`).expect(200);
  });

  it("filters, sorts and pages", async () => {
    expect((await manager.get(`/tasks?priority=URGENT&q=Reconcile`)).body.data).toHaveLength(1);
    expect((await manager.get(`/tasks?q=own`)).body.data).toHaveLength(1);
    const page = await manager.get("/tasks?pageSize=1&sort=title:asc");
    expect(page.body.meta.total).toBeGreaterThanOrEqual(2);
    expect(page.body.data).toHaveLength(1);
    await manager.get("/tasks?sort=password:asc").expect(400);
  });
});

describe("notifications", () => {
  it("lists only my own, counts unread and marks read", async () => {
    const mine = (await otherStaff.get("/notifications")).body.data;
    expect(mine.unread).toBe(1);
    expect(mine.items[0].title).toContain("Reconcile");
    expect(
      (await staff.get("/notifications")).body.data.items.map((n: { id: string }) => n.id),
    ).not.toContain(mine.items[0].id);
    await staff.send("post", `/notifications/${mine.items[0].id}/read`).expect(404);
    await otherStaff.send("post", `/notifications/${mine.items[0].id}/read`).expect(200);
    expect((await otherStaff.get("/notifications/unread")).body.data.unread).toBe(0);
    await staff.send("post", "/notifications/read-all").expect(200);
    expect((await staff.get("/notifications/unread")).body.data.unread).toBe(0);
  });
});

describe("deadlines", () => {
  it("lists statutory dates, project dates and what is overdue, for the right people", async () => {
    await raw.project.update({
      where: { id: projectId },
      data: { dueDate: new Date("2026-12-20") },
    });
    const month = (await manager.get("/deadlines?month=2026-12")).body.data;
    expect(month.statutory.map((s: { label: string }) => s.label)).toEqual(
      expect.arrayContaining(["TDS payment", "GSTR-1", "GSTR-3B"]),
    );
    expect(month.projects.map((p: { id: string }) => p.id)).toContain(projectId);
    const july = (await manager.get("/deadlines?month=2027-07")).body.data;
    expect(july.statutory.some((s: { label: string }) => s.label.startsWith("ITR"))).toBe(true);
    await raw.project.update({
      where: { id: projectId },
      data: { dueDate: new Date("2020-01-05") },
    });
    const late = (await manager.get("/deadlines?month=2026-12")).body.data.overdue;
    expect(late.map((p: { id: string }) => p.id)).toContain(projectId);
    expect(late.find((p: { id: string }) => p.id === projectId).overdueDays).toBeGreaterThan(0);
    // Staff see only projects they work on; another firm sees none of these.
    const other = (await rival.get("/deadlines?month=2026-12")).body.data;
    expect([...other.projects, ...other.overdue].map((p: { id: string }) => p.id)).not.toContain(
      projectId,
    );
    await manager.get("/deadlines?month=2026-13").expect(400);
  });
});

describe("search", () => {
  it("groups results, finds a client by PAN, and keeps each person to what they may see", async () => {
    const byTitle = (await manager.get("/search?q=Reconcile")).body.data;
    expect(byTitle.tasks.map((t: { title: string }) => t.title)).toContain(
      "Reconcile GSTR-2B for November",
    );
    const ravi = (await manager.get("/search?q=ravi")).body.data;
    expect(ravi.clients.some((c: { name: string }) => c.name.includes("Ravi"))).toBe(true);
    expect(ravi.clients.length).toBeLessThanOrEqual(5);
    const client = await raw.client.findFirstOrThrow({ where: { name: { contains: "Ravi" } } });
    expect((await manager.get("/search?q=ABCDE1234F")).body.data.clients).toHaveLength(1);
    expect((await manager.get("/search?q=zzzzzz")).body.data.clients).toHaveLength(0);
    // Another firm finds nothing of ours.
    const rivalHit = (await rival.get("/search?q=Ravi")).body.data;
    expect(rivalHit.clients.map((c: { id: string }) => c.id)).not.toContain(client.id);
    expect((await rival.get("/search?q=Reconcile")).body.data.tasks).toHaveLength(0);
    // Staff do not see other people's tasks.
    expect((await otherStaff.get("/search?q=Reconcile")).body.data.tasks).toHaveLength(1);
    expect((await staff.get("/search?q=Reconcile")).body.data.tasks).toHaveLength(0);
    await manager.get("/search?q=a").expect(400);
  });
});

describe("jobs", () => {
  it("reminds once a day about tasks due soon, and runs a locked job only once at a time", async () => {
    const { remindDueTasks } = await import("../modules/tasks/index.js");
    const { todayIst, addDays } = await import("../lib/dates.js");
    const task = await raw.task.create({
      data: {
        firmId: (await raw.user.findFirstOrThrow({ where: { id: staff.id } })).firmId,
        title: "Send reply to notice",
        assigneeId: staff.id,
        assignedById: manager.id,
        dueDate: addDays(todayIst(), 1),
      },
    });
    await remindDueTasks(db);
    await remindDueTasks(db);
    const where = { userId: staff.id, type: "TASK_DUE", link: `/app/tasks?open=${task.id}` };
    expect(await raw.notification.count({ where })).toBe(1);

    let inside = 0;
    let ran = 0;
    const slow = () =>
      db.withAdvisoryLock(424242, async () => {
        inside += 1;
        ran += 1;
        expect(inside).toBe(1);
        await new Promise((r) => setTimeout(r, 150));
        inside -= 1;
      });
    await Promise.all([slow(), slow()]);
    expect(ran).toBe(1);
  });
});
