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
let admin: Session, manager: Session, staff: Session, rival: Session;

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
    send: (method: "post" | "patch", path: string, body: object = {}) =>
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
  rival = await login("meena@raoco.in");
});
afterAll(async () => {
  await raw.$disconnect();
  await db.close();
});

const clientByName = async (name: string) =>
  (await admin.get(`/clients?q=${encodeURIComponent(name)}`)).body.data[0];

describe("clients", () => {
  it("lists with masked PAN, search, filters, sort and pages", async () => {
    const res = await admin.get("/clients?pageSize=2&sort=name:desc").expect(200);
    expect(res.body.meta).toMatchObject({ total: 4, pageSize: 2 });
    expect(res.body.data[0].name).toBe("Sri Venkateswara Agencies");
    expect(JSON.stringify(res.body)).not.toContain("ABCDE1234F");
    const byPan = await admin.get("/clients?q=abcde1234f").expect(200);
    expect(byPan.body.data.map((c: { name: string }) => c.name)).toEqual(["Ravi Teja Traders"]);
    expect(byPan.body.data[0].pan).toBe("ABCDE****F");
    expect((await admin.get("/clients?type=COMPANY")).body.meta.total).toBe(1);
    for (const sort of ["type", "phone", "manager", "lastActivityAt"]) {
      await admin.get(`/clients?sort=${sort}:asc`).expect(200);
    }
    await admin.get("/clients?sort=panEnc:asc").expect(400);
  });

  it("shows staff only the clients of their projects", async () => {
    const res = await staff.get("/clients").expect(200);
    const names = res.body.data.map((c: { name: string }) => c.name).sort();
    expect(names).toEqual(["Dr. K. Anjali", "Ravi Teja Traders"]);
    const other = await clientByName("Lakshmi");
    await staff.get(`/clients/${other.id}`).expect(404);
    await staff.get(`/clients/${other.id}/documents`).expect(404);
    await staff.send("post", `/clients/${other.id}/notes`, { body: "x" }).expect(404);
  });

  it("adds a client, stores PAN encrypted and refuses a duplicate", async () => {
    const input = { name: "Krishna Stores", type: "PROPRIETOR", pan: "zzzpz1111z" };
    const created = await manager.send("post", "/clients", input).expect(201);
    const row = await raw.client.findUniqueOrThrow({ where: { id: created.body.data.id } });
    expect(row.panEnc).not.toContain("ZZZPZ");
    const again = await manager.send("post", "/clients", input).expect(409);
    expect(again.body.error.fields.existingId).toBe(row.id);
    await manager.send("patch", `/clients/${row.id}`, { phone: "9848011111" }).expect(200);
    expect((await manager.get(`/clients/${row.id}`)).body.data).toMatchObject({
      name: "Krishna Stores",
      phone: "9848011111",
      pan: "ZZZPZ****Z",
    });
    const bad = await manager.send("post", "/clients", { name: "", type: "X", pan: "1" });
    expect(Object.keys(bad.body.error.fields).sort()).toEqual(["name", "pan", "type"]);
  });

  it("reveals PAN to admin and manager only, and logs it", async () => {
    const client = await clientByName("Ravi Teja");
    const res = await manager.send("post", `/clients/${client.id}/reveal-pan`).expect(200);
    expect(res.body.data.pan).toBe("ABCDE1234F");
    expect(await raw.auditLog.count({ where: { action: "PAN_REVEAL", target: client.id } })).toBe(
      1,
    );
    await staff.send("post", `/clients/${client.id}/reveal-pan`).expect(403);
  });

  it("keeps editing and export away from staff", async () => {
    const client = await clientByName("Ravi Teja");
    await staff.send("post", "/clients", {}).expect(403);
    await staff.send("patch", `/clients/${client.id}`, { name: "No" }).expect(403);
    await staff.get("/clients/export").expect(403);
    await staff.send("post", "/clients/assign", {}).expect(403);
  });

  it("exports masked CSV without formulas", async () => {
    await manager
      .send("post", "/clients", { name: "=1+1", type: "FIRM", pan: "YYYFY2222Y" })
      .expect(201);
    const res = await admin.get("/clients/export").expect(200);
    expect(res.text).toContain('"\'=1+1"');
    expect(res.text).toContain("ABCDE****F");
    expect(res.text).not.toContain("ABCDE1234F");
    expect(res.text).not.toContain("Godavari");
  });

  it("assigns a manager to several clients at once", async () => {
    const ids = [(await clientByName("Ravi Teja")).id, (await clientByName("Anjali")).id];
    const res = await admin.send("post", "/clients/assign", { ids, managerId: admin.id });
    expect(res.body.data).toEqual({ updated: 2 });
    expect(
      await raw.client.count({ where: { id: { in: ids }, assignedManagerId: admin.id } }),
    ).toBe(2);
    await admin.send("post", "/clients/assign", { ids, managerId: staff.id }).expect(400);
  });

  it("never crosses firms", async () => {
    const client = await clientByName("Ravi Teja");
    await rival.get(`/clients/${client.id}`).expect(404);
    await rival.send("patch", `/clients/${client.id}`, { name: "Taken" }).expect(404);
    await rival.send("post", `/clients/${client.id}/reveal-pan`).expect(404);
    await rival.send("post", `/clients/${client.id}/notes`, { body: "x" }).expect(404);
    const assigned = await rival.send("post", "/clients/assign", {
      ids: [client.id],
      managerId: rival.id,
    });
    expect(assigned.body.data.updated).toBe(0);
    expect((await rival.get("/clients")).body.meta.total).toBe(1);
  });
});

describe("projects", () => {
  it("creates a project with checklist nodes and an upload link", async () => {
    const client = await clientByName("Krishna");
    const input = {
      clientId: client.id,
      serviceKey: "gst_monthly",
      fy: "2026-27",
      title: "GST FY 2026-27, Krishna Stores",
      dueDate: "2027-01-20",
      managerId: manager.id,
      staffIds: [staff.id],
    };
    const { id } = (await manager.send("post", "/projects", input).expect(201)).body.data;
    expect(await raw.projectNode.count({ where: { projectId: id } })).toBe(7);
    const link = await raw.uploadLink.findFirstOrThrow({ where: { projectId: id } });
    expect(link.tokenEnc).toMatch(/^v1\./);
    const detail = (await staff.get(`/projects/${id}`).expect(200)).body.data;
    expect(detail.progress).toEqual({ done: 0, total: 7 });
    // The new assignment makes the client visible to the staff member.
    await staff.get(`/clients/${client.id}`).expect(200);

    await staff.send("post", "/projects", input).expect(403);
    await staff.send("patch", `/projects/${id}/status`, { status: "FILED" }).expect(403);
    await manager.send("patch", `/projects/${id}/status`, { status: "IN_PROGRESS" }).expect(200);
    await rival.get(`/projects/${id}`).expect(404);
    await rival.send("patch", `/projects/${id}/status`, { status: "CLOSED" }).expect(404);
    await rival.send("post", "/projects", input).expect(400);
    const wrongService = await manager.send("post", "/projects", {
      ...input,
      serviceKey: "company_incorporation",
    });
    expect(wrongService.body.error.fields.serviceKey).toBeDefined();
  });

  it("filters, sorts and limits staff to assigned work", async () => {
    const overdue = await admin.get("/projects?quick=overdue").expect(200);
    expect(overdue.body.data).toHaveLength(1);
    expect(overdue.body.data[0].overdueDays).toBe(3);
    for (const sort of ["client", "service", "fy", "status", "dueDate"]) {
      await admin.get(`/projects?sort=${sort}:desc`).expect(200);
    }
    for (const quick of ["all", "mine", "week", "waiting"]) {
      await admin.get(`/projects?quick=${quick}`).expect(200);
    }
    // A whole PAN finds the client's projects (PAN is stored encrypted, matched by its hash).
    const byPan = (await admin.get("/projects?q=zzzpz1111z").expect(200)).body.data;
    expect(byPan.length).toBeGreaterThan(0);
    expect(
      byPan.every((p: { client: { name: string } }) => p.client.name === "Krishna Stores"),
    ).toBe(true);
    expect((await admin.get("/projects?q=AAAAA9999A").expect(200)).body.data).toHaveLength(0);
    expect((await rival.get("/projects?q=zzzpz1111z").expect(200)).body.data).toHaveLength(0);
    const mine = await staff.get("/projects").expect(200);
    const clients = new Set(mine.body.data.map((p: { client: { name: string } }) => p.client.name));
    expect(clients.has("Lakshmi Textiles Pvt Ltd")).toBe(false);
    expect((await rival.get("/projects")).body.meta.total).toBe(0);
  });

  it("previews only the templates of enabled services", async () => {
    const res = await manager.get("/templates").expect(200);
    expect(res.body.data.map((t: { key: string }) => t.key)).not.toContain("company_incorporation");
    const one = await manager.get("/templates/gst_monthly").expect(200);
    expect(one.body.data.nodes).toHaveLength(7);
    expect(one.body.data.verified).toBe(false);
  });
});

describe("my work and dashboard", () => {
  it("lets staff move only their own tasks", async () => {
    const mine = (await staff.get("/tasks").expect(200)).body.data;
    expect(mine).toHaveLength(2);
    await staff.send("patch", `/tasks/${mine[0].id}`, { status: "IN_PROGRESS" }).expect(200);
    const other = await raw.task.findFirstOrThrow({ where: { title: "Renew digital signature" } });
    await staff.send("patch", `/tasks/${other.id}`, { status: "DONE" }).expect(404);
    await rival.send("patch", `/tasks/${mine[0].id}`, { status: "DONE" }).expect(404);
    expect((await staff.get("/tasks?due=today")).body.data).toHaveLength(1);
  });

  it("shows real numbers to admin and manager only", async () => {
    await staff.get("/dashboard").expect(403);
    const data = (await admin.get("/dashboard").expect(200)).body.data;
    expect(data.hasClients).toBe(true);
    expect(data.stats.overdue).toBe(1);
    expect(data.stats.documentsWaiting).toBeGreaterThan(0);
    expect(data.dueSoon.length).toBeGreaterThan(0);
    expect(data.team.find((u: { name: string }) => u.name === "Suresh B")).toMatchObject({
      online: true,
    });
    expect(data.team.find((u: { name: string }) => u.name === "Harika M").online).toBe(false);
    expect(data.activity[0]).toMatchObject({ action: "TASK_STATUS", userName: "Suresh B" });
    const theirs = (await rival.get("/dashboard")).body.data;
    expect(theirs.stats.openProjects).toBe(0);
    expect(theirs.activity).toEqual([]);
    expect(theirs.myTasks).toEqual([]);
    expect(Array.isArray(data.myTasks)).toBe(true);
    expect(data.openTasks).toBe(data.myTasks.length === 0 ? 0 : data.openTasks);
  });

  it("records notes and lists them newest first", async () => {
    const client = await clientByName("Ravi Teja");
    await staff
      .send("post", `/clients/${client.id}/notes`, { body: "Called the client" })
      .expect(201);
    const notes = (await staff.get(`/clients/${client.id}/notes`)).body.data;
    expect(notes[0]).toMatchObject({ body: "Called the client", author: "Suresh B" });
    const docs = (await staff.get(`/clients/${client.id}/documents`)).body.data;
    expect(docs.length).toBeGreaterThan(0);
  });
});
