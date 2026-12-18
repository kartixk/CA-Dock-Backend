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

const client = {
  name: "Mehta Traders",
  type: "FIRM",
  pan: "AAAPM1234C",
  contactPerson: "Rakesh Mehta",
  altPhone: "9876501234",
  phone: "9876543210",
  city: "Guntur",
  pincode: "522001",
  state: "Andhra Pradesh",
  dateOfBirth: "2008-04-01",
  tan: "HYDM12345A",
  aadhaar: "2345 6789 0123",
};
let clientId: string;
let projectId: string;

describe("client details", () => {
  it("saves the extra details and keeps Aadhaar encrypted and masked", async () => {
    clientId = (await admin.send("post", "/clients", client).expect(201)).body.data.id;
    const got = (await admin.get(`/clients/${clientId}`).expect(200)).body.data;
    expect(got).toMatchObject({
      contactPerson: "Rakesh Mehta",
      altPhone: "9876501234",
      city: "Guntur",
      pincode: "522001",
      dateOfBirth: "2008-04-01",
      tan: "HYDM12345A",
      aadhaar: "XXXX XXXX 0123",
    });
    expect(JSON.stringify(got)).not.toContain("234567890123");
    const row = await raw.client.findUniqueOrThrow({ where: { id: clientId } });
    expect(row.aadhaarEnc).toBeTruthy();
    expect(row.aadhaarEnc).not.toContain("234567890123");
    expect(row.aadhaarHash).toBeTruthy();
    expect(row.aadhaarLast).toBe("0123");
  });
  it("shows the whole Aadhaar only on request, and logs it", async () => {
    const res = await admin.send("post", `/clients/${clientId}/reveal-aadhaar`).expect(200);
    expect(res.body.data.aadhaar).toBe("2345 6789 0123");
    expect(
      await raw.auditLog.count({ where: { action: "AADHAAR_REVEAL", target: clientId } }),
    ).toBe(1);
    await staff.send("post", `/clients/${clientId}/reveal-aadhaar`).expect(403);
    await rival.send("post", `/clients/${clientId}/reveal-aadhaar`).expect(404);
  });
  it("refuses wrong formats", async () => {
    const bad = (extra: object) =>
      admin.send("post", "/clients", { ...client, pan: "BBBPM1234D", ...extra }).expect(400);
    await bad({ aadhaar: "1234" });
    await bad({ aadhaar: "123456789012" }); // starts with 1
    await bad({ pincode: "5220" });
    await bad({ tan: "123" });
    await bad({ cin: "XYZ" });
    await bad({ altPhone: "12345" });
    await bad({ dateOfBirth: "2999-01-01" });
  });
  it("changes and clears Aadhaar on edit, and leaves it alone when not sent", async () => {
    await admin.send("patch", `/clients/${clientId}`, { city: "Vijayawada" }).expect(200);
    expect((await raw.client.findUniqueOrThrow({ where: { id: clientId } })).aadhaarLast).toBe(
      "0123",
    );
    await admin.send("patch", `/clients/${clientId}`, { aadhaar: "" }).expect(200);
    const row = await raw.client.findUniqueOrThrow({ where: { id: clientId } });
    expect(row).toMatchObject({ aadhaarEnc: null, aadhaarLast: null, city: "Vijayawada" });
  });
});

describe("project fee", () => {
  it("is stored encrypted and shown to the admin only", async () => {
    projectId = (
      await admin
        .send("post", "/projects", {
          clientId,
          serviceKey: "gst_monthly",
          fy: "2026-27",
          title: "GST monthly Dec 2026",
          staffIds: [staff.id],
          fee: 12500.5,
        })
        .expect(201)
    ).body.data.id;
    const row = await raw.project.findUniqueOrThrow({ where: { id: projectId } });
    expect(row.feeEnc).toBeTruthy();
    expect(row.feeEnc).not.toContain("1250050");
    expect((await admin.get(`/projects/${projectId}`).expect(200)).body.data.fee).toBe(12500.5);
    const mgr = (await manager.get(`/projects/${projectId}`).expect(200)).body.data;
    expect(mgr.fee).toBeNull();
    expect(JSON.stringify(mgr)).not.toContain("12500");
    const seen = (await staff.get(`/projects/${projectId}`).expect(200)).body.data;
    expect(seen.fee).toBeNull();
    expect(JSON.stringify(seen)).not.toContain("12500");
  });
  it("can be changed, cleared and refused when wrong", async () => {
    await admin.send("patch", `/projects/${projectId}`, { fee: 9000 }).expect(200);
    expect((await admin.get(`/projects/${projectId}`).expect(200)).body.data.fee).toBe(9000);
    await admin.send("patch", `/projects/${projectId}`, { fee: -5 }).expect(400);
    await admin.send("patch", `/projects/${projectId}`, { fee: 10.999 }).expect(400);
    await admin.send("patch", `/projects/${projectId}`, { fee: "abc" }).expect(400);
    await staff.send("patch", `/projects/${projectId}`, { fee: 1 }).expect(403);
    await manager.send("patch", `/projects/${projectId}`, { fee: 1 }).expect(403);
    await manager
      .send("patch", `/projects/${projectId}`, { title: "GST monthly Dec 2026" })
      .expect(200);
    await manager
      .send("post", "/projects", {
        clientId,
        serviceKey: "tds_quarterly",
        fy: "2026-27",
        title: "TDS Q3",
        fee: 500,
      })
      .expect(403);
    await admin.send("patch", `/projects/${projectId}`, { fee: "" }).expect(200);
    expect((await admin.get(`/projects/${projectId}`).expect(200)).body.data.fee).toBeNull();
  });
  it("is in the project list for the admin only", async () => {
    await admin.send("patch", `/projects/${projectId}`, { fee: 7000 }).expect(200);
    const mine = (await admin.get(`/projects?clientId=${clientId}`).expect(200)).body.data;
    expect(mine.find((p: { id: string }) => p.id === projectId).fee).toBe(7000);
    for (const other of [manager, staff]) {
      const list = await other.get("/projects?pageSize=100").expect(200);
      expect(JSON.stringify(list.body)).not.toContain("feeEnc");
      expect(JSON.stringify(list.body)).not.toContain('"fee"');
    }
  });
});
