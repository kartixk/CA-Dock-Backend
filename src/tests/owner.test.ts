import { PrismaClient } from "@prisma/client";
import { pino } from "pino";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { seed } from "../../prisma/seed-data.js";
import { createApp } from "../app.js";
import { keyFromBase64 } from "../lib/crypto.js";
import { createDb, type Db } from "../lib/db.js";
import type { Mail } from "../lib/mailer.js";
import { saveDay } from "../modules/attendance/service.js";
import { touchPresence } from "../modules/auth/presence.js";
import type { DomainProvider } from "../modules/settings/index.js";
import { testEnv } from "./helpers.js";

const env = testEnv(inject("databaseUrl"));
const outbox: Mail[] = [];
let db: Db;
let raw: PrismaClient;
let app: ReturnType<typeof createApp>;
let admin: Session, manager: Session, staff: Session, otherStaff: Session, rival: Session;
let rivalAdmin: Session;

const api = (path: string) => `/api/v1${path}`;
const verified = { value: false };
const domains: DomainProvider = {
  create: async (name) => ({
    id: `dom-${name}`,
    verified: false,
    records: [{ type: "TXT", name: "send", value: "v=spf1 include:amazonses.com ~all" }],
  }),
  check: async (id) => ({ id, verified: verified.value, records: [] }),
};

async function login(email: string) {
  await raw.rateLimit.deleteMany();
  await request(app).post(api("/auth/otp/request")).send({ email }).expect(200);
  const code = /code is (\d{6})/.exec(outbox.findLast((m) => m.to === email)!.text)![1];
  const res = await request(app).post(api("/auth/otp/verify")).send({ email, code }).expect(200);
  const cookie = (res.headers["set-cookie"] as unknown as string[])[0]!.split(";")[0]!;
  const csrf: string = res.body.data.csrfToken;
  return {
    id: res.body.data.user.id as string,
    cookie,
    csrf,
    get: (path: string) => request(app).get(api(path)).set("Cookie", cookie),
    send: (method: "post" | "patch" | "put" | "delete", path: string, body: object = {}) =>
      request(app)[method](api(path)).set("Cookie", cookie).set("X-CSRF-Token", csrf).send(body),
  };
}
type Session = Awaited<ReturnType<typeof login>>;

/** Presence on a given India day, written as IST clock times. */
async function present(userId: string, iso: string, spans: [string, string][]) {
  const firmId = (await raw.user.findUniqueOrThrow({ where: { id: userId } })).firmId;
  const at = (hhmm: string) =>
    new Date(new Date(`${iso}T${hhmm}:00.000Z`).getTime() - 5.5 * 3_600_000);
  for (const [from, to] of spans) {
    await raw.presenceInterval.create({
      data: { firmId, userId, startedAt: at(from), endedAt: at(to) },
    });
  }
}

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
    domains,
  });
  admin = await login("ravi@sharmaca.in");
  manager = await login("priya@sharmaca.in");
  staff = await login("suresh@sharmaca.in");
  otherStaff = await login("harika@sharmaca.in");
  rival = await login("meena@raoco.in");
  rivalAdmin = rival;
});
afterAll(async () => {
  await raw.$disconnect();
  await db.close();
});

describe("owner routes are for admins only", () => {
  const paths = [
    "/attendance?from=2026-11-02&to=2026-11-02",
    "/attendance/export?from=2026-11-02&to=2026-11-02",
    "/activity?from=2026-11-02&to=2026-11-02",
    "/activity/export?from=2026-11-02&to=2026-11-02",
    "/settings",
    "/settings/audit-log",
    "/users",
    "/leave",
  ];
  it("refuses staff and managers on every one", async () => {
    for (const person of [staff, manager]) {
      for (const path of paths) await person.get(path).expect(403);
    }
    await staff.send("put", "/settings/working-hours", {}).expect(403);
    await staff.send("post", "/users/x/suspend").expect(403);
    await manager.send("post", "/leave/x/approve").expect(403);
  });
  it("lets an admin in", async () => {
    for (const path of paths) await admin.get(path).expect(200);
  });
});

describe("presence and attendance", () => {
  it("starts presence at login and extends it only within the idle limit", async () => {
    expect(await raw.presenceInterval.count({ where: { userId: staff.id } })).toBe(1);
    const firmId = (await raw.user.findUniqueOrThrow({ where: { id: staff.id } })).firmId;
    const base = new Date();
    await touchPresence(
      db,
      { firmId, userId: staff.id },
      15,
      new Date(base.getTime() + 10 * 60_000),
    );
    expect(await raw.presenceInterval.count({ where: { userId: staff.id } })).toBe(1);
    await touchPresence(
      db,
      { firmId, userId: staff.id },
      15,
      new Date(base.getTime() + 40 * 60_000),
    );
    expect(await raw.presenceInterval.count({ where: { userId: staff.id } })).toBe(2);
    await raw.presenceInterval.deleteMany(); // keep the fixed days below clean
  });

  it("counts worked time without idle gaps, with status and late flag", async () => {
    // Monday 02/11/2026: Suresh 09:50-13:50 and 14:00-18:00 = 8h, late. Harika 10:00-10:30, 11:00-11:30 = 1h.
    await present(staff.id, "2026-11-02", [
      ["09:50", "13:50"],
      ["14:00", "18:00"],
    ]);
    await present(otherStaff.id, "2026-11-02", [
      ["10:00", "10:30"],
      ["11:00", "11:30"],
    ]);
    const day = (await admin.get("/attendance?from=2026-11-02&to=2026-11-02").expect(200)).body
      .data;
    const by = (name: string) =>
      day.rows.find((r: { user: { name: string } }) => r.user.name === name).cells[0];
    expect(by("Suresh B")).toMatchObject({ workedMinutes: 480, status: "PRESENT", late: true });
    expect(by("Harika M")).toMatchObject({ workedMinutes: 60, status: "ABSENT", idleMinutes: 30 });
    expect(by("Priya N")).toMatchObject({ workedMinutes: 0, status: "ABSENT" });
    expect(day.hours.halfDayMinutes).toBe(240);
  });

  it("calls 4 to 8 hours a half day, and shades weekends without marking absent", async () => {
    await present(manager.id, "2026-11-03", [["09:30", "14:00"]]);
    const range = (await admin.get("/attendance?from=2026-11-01&to=2026-11-03").expect(200)).body
      .data;
    const row = range.rows.find((r: { user: { name: string } }) => r.user.name === "Priya N");
    expect(row.cells[0]).toMatchObject({ date: "2026-11-01", weekend: true, status: null });
    expect(row.cells[2]).toMatchObject({ workedMinutes: 270, status: "HALF", late: false });
  });

  it("splits a session that crosses midnight between the two days", async () => {
    await present(staff.id, "2026-11-09", [["23:00", "23:59"]]);
    const firmId = (await raw.user.findUniqueOrThrow({ where: { id: staff.id } })).firmId;
    await raw.presenceInterval.create({
      data: {
        firmId,
        userId: staff.id,
        startedAt: new Date("2026-11-10T18:00:00Z"), // 23:30 IST on the 10th
        endedAt: new Date("2026-11-10T19:30:00Z"), // 01:00 IST on the 11th
      },
    });
    const data = (
      await admin.get(`/attendance?from=2026-11-10&to=2026-11-11&userId=${staff.id}`).expect(200)
    ).body.data;
    expect(data.rows[0].cells.map((c: { workedMinutes: number }) => c.workedMinutes)).toEqual([
      30, 60,
    ]);
  });

  it("shows events of one person and day, and records that in the audit log", async () => {
    const today = new Date().toISOString().slice(0, 10);
    const out = (await admin.get(`/attendance/events?userId=${staff.id}&date=${today}`).expect(200))
      .body.data;
    expect(out.user.name).toBe("Suresh B");
    expect(await raw.auditLog.count({ where: { action: "ATTENDANCE_EVENTS_VIEW" } })).toBe(1);
    await admin.get(`/attendance/events?userId=${rival.id}&date=${today}`).expect(404);
  });

  it("exports CSV, protected against spreadsheet formulas, and logs it", async () => {
    await raw.user.update({ where: { id: otherStaff.id }, data: { name: "=SUM(A1) Harika" } });
    const res = await admin.get("/attendance/export?from=2026-11-02&to=2026-11-02").expect(200);
    expect(res.headers["content-type"]).toContain("text/csv");
    expect(res.text.split("\r\n")[0]).toBe(
      "Name,Date,First login,Last logout,Worked (hh:mm),Idle (hh:mm),Status,Late",
    );
    expect(res.text).toContain("Suresh B,02/11/2026,09:50,18:00,08:00,00:10,PRESENT,Yes");
    expect(res.text).toContain("'=SUM(A1) Harika");
    expect(await raw.auditLog.count({ where: { action: "ATTENDANCE_EXPORT" } })).toBeGreaterThan(0);
    await raw.user.update({ where: { id: otherStaff.id }, data: { name: "Harika M" } });
  });

  it("refuses silly ranges", async () => {
    await admin.get("/attendance?from=2026-01-01&to=2026-12-31").expect(400);
    await admin.get("/attendance?from=nope&to=2026-12-31").expect(400);
  });

  it("never shows another firm's people", async () => {
    const data = (await rivalAdmin.get("/attendance?from=2026-11-02&to=2026-11-02").expect(200))
      .body.data;
    const names = data.rows.map((r: { user: { name: string } }) => r.user.name);
    expect(names).not.toContain("Suresh B");
  });

  it("stores finished days for payroll", async () => {
    const firmId = (await raw.user.findUniqueOrThrow({ where: { id: staff.id } })).firmId;
    await saveDay(db, firmId, "2026-11-02");
    const row = await raw.attendanceDay.findFirstOrThrow({ where: { userId: staff.id } });
    expect(row).toMatchObject({ workedMinutes: 480, status: "PRESENT" });
  });
});

describe("leave", () => {
  let id: string;
  it("is asked by anyone for themselves and checked", async () => {
    await otherStaff
      .send("post", "/leave", {
        fromDate: "2026-11-05",
        toDate: "2026-11-04",
        reason: "Family function",
      })
      .expect(400);
    await otherStaff
      .send("post", "/leave", { fromDate: "2026-11-04", toDate: "2026-11-05", reason: "x" })
      .expect(400);
    const res = await otherStaff
      .send("post", "/leave", {
        fromDate: "2026-11-04",
        toDate: "2026-11-05",
        reason: "Family function",
      })
      .expect(201);
    id = res.body.data.id;
    expect(res.body.data.days).toBe(2);
    await otherStaff
      .send("post", "/leave", { fromDate: "2026-11-05", toDate: "2026-11-06", reason: "Again" })
      .expect(409);
    expect(await raw.notification.count({ where: { type: "LEAVE_REQUEST" } })).toBe(1);
    expect((await otherStaff.get("/leave/mine").expect(200)).body.data.requests).toHaveLength(1);
  });
  it("is decided by an admin, who cannot decide their own", async () => {
    await staff.send("post", `/leave/${id}/approve`).expect(403);
    await rival.send("post", `/leave/${id}/approve`).expect(404);
    await admin.send("post", `/leave/${id}/approve`).expect(200);
    await admin.send("post", `/leave/${id}/reject`).expect(409);
    expect(
      await raw.notification.count({ where: { userId: otherStaff.id, type: "LEAVE_DECIDED" } }),
    ).toBe(1);
    const own = (
      await admin
        .send("post", "/leave", {
          fromDate: "2026-12-01",
          toDate: "2026-12-01",
          reason: "Personal",
        })
        .expect(201)
    ).body.data.id;
    await admin.send("post", `/leave/${own}/approve`).expect(403);
  });
  it("shows as LEAVE in attendance and not as absent", async () => {
    const data = (
      await admin
        .get(`/attendance?from=2026-11-04&to=2026-11-05&userId=${otherStaff.id}`)
        .expect(200)
    ).body.data;
    expect(data.rows[0].cells.map((c: { status: string }) => c.status)).toEqual(["LEAVE", "LEAVE"]);
  });
});

describe("activity page", () => {
  it("filters, summarises per person and exports", async () => {
    const firmId = (await raw.user.findUniqueOrThrow({ where: { id: staff.id } })).firmId;
    const project = await raw.project.findFirstOrThrow({ where: { firmId } });
    const at = new Date("2026-11-03T05:00:00Z");
    await raw.activityLog.createMany({
      data: [
        {
          firmId,
          userId: staff.id,
          action: "NODE_STATUS",
          projectId: project.id,
          clientId: project.clientId,
          at,
          meta: { status: "DONE" },
        },
        {
          firmId,
          userId: staff.id,
          action: "NODE_STATUS",
          projectId: project.id,
          clientId: project.clientId,
          at,
          meta: { status: "IN_PROGRESS" },
        },
        {
          firmId,
          userId: staff.id,
          action: "DOCUMENT_REJECTED",
          projectId: project.id,
          clientId: project.clientId,
          at,
        },
        { firmId, userId: manager.id, action: "TASK_STATUS", at, meta: { status: "DONE" } },
      ],
    });
    const q = `from=2026-11-03&to=2026-11-03`;
    const all = (await admin.get(`/activity?${q}`).expect(200)).body;
    expect(all.meta.total).toBe(4);
    const mine = all.data.summary.find(
      (s: { user: { name: string } }) => s.user.name === "Suresh B",
    );
    expect(mine).toMatchObject({ nodes: 1, documents: 1, tasks: 0 });
    expect(
      all.data.summary.find((s: { user: { name: string } }) => s.user.name === "Priya N"),
    ).toMatchObject({ tasks: 1 });
    const only = (
      await admin.get(`/activity?${q}&userId=${staff.id}&action=NODE_STATUS`).expect(200)
    ).body;
    expect(only.meta.total).toBe(2);
    expect(only.data.rows[0].projectName).toBeTruthy();
    expect(
      (await admin.get(`/activity?from=2026-11-04&to=2026-11-04`).expect(200)).body.meta.total,
    ).toBe(0);
    const csv = (await admin.get(`/activity/export?${q}`).expect(200)).text;
    expect(csv).toContain("Suresh B,NODE_STATUS");
    expect(
      await raw.auditLog.count({ where: { action: { in: ["ACTIVITY_VIEW", "ACTIVITY_EXPORT"] } } }),
    ).toBeGreaterThan(0);
  });
  it("does not show another firm's actions", async () => {
    const other = (await rivalAdmin.get("/activity?from=2026-11-03&to=2026-11-03").expect(200))
      .body;
    expect(other.meta.total).toBe(0);
  });
});

describe("team", () => {
  it("lists status, last login and open tasks", async () => {
    const rows = (await admin.get("/users?pageSize=50").expect(200)).body.data;
    const suresh = rows.find((r: { name: string }) => r.name === "Suresh B");
    expect(suresh).toHaveProperty("openTasks");
    expect(suresh.lastLoginAt).toBeTruthy();
  });
  it("protects the last admin", async () => {
    await admin.send("patch", `/users/${admin.id}`, { role: "MANAGER" }).expect(409);
    await admin.send("post", `/users/${admin.id}/suspend`).expect(409);
  });
  it("suspends with an immediate session end, and can bring the person back", async () => {
    await otherStaff.get("/profile").expect(200);
    await admin.send("post", `/users/${otherStaff.id}/suspend`).expect(200);
    await otherStaff.get("/profile").expect(401);
    await admin.send("post", `/users/${otherStaff.id}/reactivate`).expect(200);
    expect((await raw.user.findUniqueOrThrow({ where: { id: otherStaff.id } })).status).toBe(
      "ACTIVE",
    );
    otherStaff = await login("harika@sharmaca.in");
  });
  it("cannot touch another firm's people", async () => {
    await rivalAdmin.send("post", `/users/${staff.id}/suspend`).expect(404);
    await rivalAdmin.send("patch", `/users/${staff.id}`, { role: "ADMIN" }).expect(404);
  });
});

describe("settings", () => {
  it("validates and saves working hours, which attendance then uses", async () => {
    await admin
      .send("put", "/settings/working-hours", {
        start: "10:00",
        end: "09:00",
        lateAfter: "10:15",
        halfDayMinutes: 240,
        idleMinutes: 15,
      })
      .expect(400);
    await admin
      .send("put", "/settings/working-hours", {
        start: "09:00",
        end: "18:00",
        lateAfter: "09:00",
        halfDayMinutes: 600,
        idleMinutes: 15,
      })
      .expect(400);
    await admin
      .send("put", "/settings/working-hours", {
        start: "09:00",
        end: "18:00",
        lateAfter: "10:00",
        halfDayMinutes: 300,
        idleMinutes: 20,
      })
      .expect(200);
    const s = (await admin.get("/settings").expect(200)).body.data;
    expect(s.workingHours).toMatchObject({ lateAfter: "10:00", halfDayMinutes: 300 });
    const day = (await admin.get("/attendance?from=2026-11-02&to=2026-11-02").expect(200)).body
      .data;
    const suresh = day.rows.find((r: { user: { name: string } }) => r.user.name === "Suresh B")
      .cells[0];
    expect(suresh).toMatchObject({ status: "HALF", late: false }); // 09:50 is on time now; 480 < 2 x 300
    expect(await raw.auditLog.count({ where: { action: "SETTINGS_HOURS" } })).toBe(1);
  });
  it("keeps at least one service on and ignores unknown ones", async () => {
    await admin.send("put", "/settings/services", { services: [] }).expect(400);
    await admin.send("put", "/settings/services", { services: ["made_up"] }).expect(400);
    await admin
      .send("put", "/settings/services", { services: ["gst_monthly", "tds_quarterly"] })
      .expect(200);
    expect((await admin.get("/settings").expect(200)).body.data.services).toEqual([
      "gst_monthly",
      "tds_quarterly",
    ]);
  });
  it("makes a PIN compulsory on upload links when the firm asks for it", async () => {
    const project = await raw.project.findFirstOrThrow({ where: { serviceKey: "gst_monthly" } });
    await admin
      .send("put", "/settings/security", { sessionHours: 12, idleMinutes: 30, requirePin: true })
      .expect(200);
    expect((await staff.get("/preferences").expect(200)).body.data.requirePin).toBe(true);
    await admin.send("post", `/projects/${project.id}/upload-link`, { pin: "" }).expect(400);
    await admin.send("post", `/projects/${project.id}/upload-link`, { pin: "4821" }).expect(201);
    await admin
      .send("put", "/settings/security", { sessionHours: 12, idleMinutes: 30, requirePin: false })
      .expect(200);
  });
  it("applies the session length to new logins", async () => {
    await admin
      .send("put", "/settings/security", { sessionHours: 5, idleMinutes: 30, requirePin: false })
      .expect(200);
    await admin
      .send("put", "/settings/security", { sessionHours: 99, idleMinutes: 30, requirePin: false })
      .expect(400);
    const again = await login("priya@sharmaca.in");
    const session = await raw.session.findFirstOrThrow({
      where: { userId: again.id },
      orderBy: { createdAt: "desc" },
    });
    expect(
      Math.round((session.expiresAt.getTime() - session.createdAt.getTime()) / 3_600_000),
    ).toBe(5);
    await admin
      .send("put", "/settings/security", { sessionHours: 12, idleMinutes: 30, requirePin: false })
      .expect(200);
  });
  it("adds a mail domain, shows its DNS records and checks them", async () => {
    await admin.send("put", "/settings/email-domain", { emailDomain: "not a domain" }).expect(400);
    await admin.send("post", "/settings/email-domain/check").expect(409);
    await admin.send("put", "/settings/email-domain", { emailDomain: "sharmaca.in" }).expect(200);
    let s = (await admin.get("/settings").expect(200)).body.data.emailDomain;
    expect(s).toMatchObject({ domain: "sharmaca.in", status: "NOT_VERIFIED" });
    expect(s.records).toHaveLength(1);
    expect(
      (await admin.send("post", "/settings/email-domain/check").expect(200)).body.data.verified,
    ).toBe(false);
    verified.value = true;
    expect(
      (await admin.send("post", "/settings/email-domain/check").expect(200)).body.data.verified,
    ).toBe(true);
    s = (await admin.get("/settings").expect(200)).body.data.emailDomain;
    expect(s.status).toBe("VERIFIED");
  });
  it("says so plainly when domain checking is not set up", async () => {
    const bare = createApp({
      env,
      logger: pino({ level: "silent" }),
      db,
      mailer: { send: async () => undefined },
      domains: null,
    });
    const res = await request(bare)
      .put(api("/settings/email-domain"))
      .set("Cookie", admin.cookie)
      .set("X-CSRF-Token", admin.csrf)
      .send({ emailDomain: "sharmaca.in" })
      .expect(503);
    expect(res.body.error.message).toContain("not set up");
  });
  it("lists the audit log for admins and keeps firms apart", async () => {
    const mine = (await admin.get("/settings/audit-log").expect(200)).body;
    expect(mine.meta.total).toBeGreaterThan(3);
    expect(mine.data[0]).toHaveProperty("userName");
    const theirs = (await rivalAdmin.get("/settings/audit-log").expect(200)).body;
    expect(
      theirs.data.every((r: { userName: string | null }) => r.userName !== "Ravi Sharma"),
    ).toBe(true);
    const billing = (await admin.get("/settings").expect(200)).body.data.billing;
    expect(billing.seatsUsed).toBeGreaterThanOrEqual(4);
  });
});

describe("profile", () => {
  it("lets anyone read and change only their own details", async () => {
    const me = (await staff.get("/profile").expect(200)).body.data;
    expect(me).toMatchObject({ name: "Suresh B", email: "suresh@sharmaca.in", role: "STAFF" });
    await staff.send("patch", "/profile", { name: "S", phone: "" }).expect(400);
    await staff.send("patch", "/profile", { name: "Suresh B", phone: "12345" }).expect(400);
    await staff.send("patch", "/profile", { name: "Suresh Babu", phone: "9876543210" }).expect(200);
    expect((await staff.get("/profile").expect(200)).body.data).toMatchObject({
      name: "Suresh Babu",
      phone: "9876543210",
    });
    expect((await manager.get("/profile").expect(200)).body.data.name).toBe("Priya N");
  });
  it("shows the last 10 sign-ins of the person only", async () => {
    const rows = (await staff.get("/profile/logins").expect(200)).body.data;
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.length).toBeLessThanOrEqual(10);
  });
});
