import { PrismaClient } from "@prisma/client";
import { pino } from "pino";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
import { seed } from "../../prisma/seed-data.js";
import { createApp } from "../app.js";
import { parseEnv } from "../config/env.js";
import { keyFromBase64 } from "../lib/crypto.js";
import { createDb, type Db } from "../lib/db.js";
import type { Mail } from "../lib/mailer.js";
import { totpCode, verifyTotp } from "../lib/totp.js";
import { testEnvSource } from "./helpers.js";

const OWNER = "owner@cadock.test";
const env = parseEnv({ ...testEnvSource(inject("databaseUrl")), PLATFORM_OWNER_EMAIL: OWNER });
const outbox: Mail[] = [];
let db: Db;
let raw: PrismaClient;
let app: ReturnType<typeof createApp>;

beforeAll(async () => {
  db = createDb(env.DATABASE_URL);
  raw = new PrismaClient({ datasourceUrl: env.DATABASE_URL });
  await raw.$executeRawUnsafe(
    "TRUNCATE demo_requests, system_events, firms, platform_users, platform_sessions, workflow_templates, rate_limits, otp_codes CASCADE",
  );
  await seed(db, {
    masterKey: keyFromBase64(env.MASTER_KEY, "k"),
    panHmacKey: keyFromBase64(env.PAN_HMAC_KEY, "k"),
  });
  await raw.platformUser.create({ data: { email: OWNER, name: "Platform owner" } });
  app = createApp({
    env,
    logger: pino({ level: "silent" }),
    db,
    mailer: { send: async (m) => void outbox.push(m) },
  });
});
beforeEach(async () => {
  await raw.rateLimit.deleteMany();
  outbox.length = 0;
});
afterAll(async () => {
  await raw.$disconnect();
  await db.close();
});

const post = (path: string, body: object) => request(app).post(`/api/v1${path}`).send(body);
const codeFor = (email: string) =>
  /code is (\d{6})/.exec(outbox.findLast((m) => m.to === email)!.text)![1]!;
const cookieOf = (res: request.Response) =>
  (res.headers["set-cookie"] as unknown as string[])[0]!.split(";")[0]!;

async function firstFactor() {
  await raw.rateLimit.deleteMany();
  await post("/platform/auth/otp/request", { email: OWNER }).expect(200);
  const res = await post("/platform/auth/otp/verify", { email: OWNER, code: codeFor(OWNER) });
  expect(res.status).toBe(200);
  return res.body.data as { ticket: string; setup?: { secret: string; uri: string } };
}

let secret = "";
async function login() {
  const { ticket, setup } = await firstFactor();
  secret = setup?.secret ?? secret;
  const res = await post("/platform/auth/totp", { ticket, code: totpCode(secret) }).expect(200);
  const cookie = cookieOf(res);
  const csrf: string = res.body.data.csrfToken;
  return {
    cookie,
    get: (path: string) => request(app).get(`/api/v1${path}`).set("Cookie", cookie),
    send: (method: "post" | "patch", path: string, body: object = {}) => {
      const agent = request(app);
      return agent[method](`/api/v1${path}`)
        .set("Cookie", cookie)
        .set("X-CSRF-Token", csrf)
        .send(body);
    },
  };
}

async function firmLogin(email: string) {
  await raw.rateLimit.deleteMany();
  await post("/auth/otp/request", { email }).expect(200);
  const res = await post("/auth/otp/verify", { email, code: codeFor(email) });
  return { status: res.status, cookie: res.status === 200 ? cookieOf(res) : "" };
}

describe("authenticator codes", () => {
  it("matches the RFC 6238 test vector", () => {
    // "12345678901234567890" in base32; the RFC gives 94287082 for t=59.
    expect(totpCode("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ", 59_000)).toBe("287082");
  });
  it("allows one step of clock drift and no more", () => {
    const key = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
    expect(verifyTotp(key, totpCode(key, 60_000), 89_000)).toBe(true);
    expect(verifyTotp(key, totpCode(key, 60_000), 150_000)).toBe(false);
  });
});

describe("platform login", () => {
  it("sends nothing to any other address, including a firm admin", async () => {
    await post("/platform/auth/otp/request", { email: "ravi@sharmaca.in" }).expect(200);
    expect(outbox).toHaveLength(0);
  });

  it("needs both factors, then enrols the authenticator once", async () => {
    const first = await firstFactor();
    expect(first.setup?.uri).toContain("otpauth://totp/");
    const wrong = totpCode(first.setup!.secret) === "000000" ? "111111" : "000000";
    const bad = await post("/platform/auth/totp", { ticket: first.ticket, code: wrong });
    expect(bad.status).toBe(400);
    expect(await raw.platformSession.count()).toBe(0);

    secret = first.setup!.secret;
    await post("/platform/auth/totp", { ticket: first.ticket, code: totpCode(secret) }).expect(200);
    const row = await raw.platformUser.findUniqueOrThrow({ where: { email: OWNER } });
    expect(row.totpSecretEnc).toBeTruthy();
    expect(row.totpSecretEnc).not.toContain(secret);
    expect((await firstFactor()).setup).toBeUndefined();
  });

  it("keeps firm codes and platform codes apart", async () => {
    await post("/platform/auth/otp/request", { email: OWNER }).expect(200);
    const res = await post("/auth/otp/verify", { email: OWNER, code: codeFor(OWNER) });
    expect(res.status).not.toBe(200);
  });

  it("refuses a made-up ticket", async () => {
    const res = await post("/platform/auth/totp", { ticket: "v1.a.b.c", code: "123456" });
    expect(res.body.error.code).toBe("TICKET_EXPIRED");
  });
});

describe("demo signup", () => {
  const form = {
    name: "S Reddy",
    firmName: "Reddy & Co",
    email: "Reddy@reddyco.test",
    phone: "9848067890",
    city: "Guntur",
    staffBand: "4-10",
    message: "GST work mostly",
  };

  it("saves the request, tells the owner, and shows it only in the console", async () => {
    await post("/public/demo", form).expect(201);
    expect(outbox.map((m) => m.to)).toEqual([OWNER]);
    await request(app).get("/api/v1/platform/demo-requests").expect(401);
    const owner = await login();
    const list = await owner.get("/platform/demo-requests?q=reddy").expect(200);
    expect(list.body.data).toHaveLength(1);
    expect(list.body.data[0]).toMatchObject({ email: "reddy@reddyco.test", status: "NEW" });
    const id = list.body.data[0].id;
    await owner.send("patch", `/platform/demo-requests/${id}`, { status: "CONTACTED" }).expect(200);
    expect((await raw.demoRequest.findUniqueOrThrow({ where: { id } })).status).toBe("CONTACTED");
  });

  it("refuses bad input, drops bots, and limits one address", async () => {
    await raw.demoRequest.deleteMany();
    const bad = await post("/public/demo", { ...form, phone: "123", staffBand: "1000" });
    expect(bad.status).toBe(400);
    expect(Object.keys(bad.body.error.fields).sort()).toEqual(["phone", "staffBand"]);
    await post("/public/demo", { ...form, website: "http://spam.test" }).expect(201);
    expect(await raw.demoRequest.count()).toBe(0);
    await post("/public/demo", form).expect(201);
    await post("/public/demo", form).expect(201);
    await post("/public/demo", form).expect(429);
  });
});

describe("console", () => {
  it("is closed to visitors and to firm users", async () => {
    await request(app).get("/api/v1/platform/firms").expect(401);
    const admin = await firmLogin("ravi@sharmaca.in");
    await request(app).get("/api/v1/platform/firms").set("Cookie", admin.cookie).expect(401);
  });

  it("lists counts only, creates a firm, and suspends it", async () => {
    await raw.rateLimit.deleteMany();
    const owner = await login();
    const list = await owner.get("/platform/firms?sort=name:asc").expect(200);
    expect(list.body.meta.total).toBe(2);
    const sharma = list.body.data.find((f: { name: string }) => f.name === "Sharma & Associates");
    expect(sharma).toMatchObject({ users: 4, clients: 4, projects: 4, status: "ACTIVE" });
    expect(sharma.storageBytes).toBeGreaterThan(0);
    const text = JSON.stringify(list.body);
    for (const secretish of ["Ravi Teja", "ABCDE", "dataKey", ".pdf"]) {
      expect(text).not.toContain(secretish);
    }

    await request(app)
      .post("/api/v1/platform/firms")
      .set("Cookie", owner.cookie)
      .send({})
      .expect(403);
    const taken = await owner.send("post", "/platform/firms", {
      name: "Copy Firm",
      adminName: "A Person",
      adminEmail: "ravi@sharmaca.in",
    });
    expect(taken.status).toBe(409);

    const made = await owner
      .send("post", "/platform/firms", {
        name: "Naidu & Co",
        adminName: "K Naidu",
        adminEmail: "naidu@naiduco.test",
        plan: "growth",
      })
      .expect(201);
    expect(made.body.data.invited).toBe(true);
    const token = /\/invite\/(\S+)/.exec(outbox.at(-1)!.text)![1]!;
    await request(app).get(`/api/v1/invites/${token}`).expect(200);
    await owner.send("post", `/platform/firms/${made.body.data.id}/invite`).expect(200);

    const admin = await firmLogin("ravi@sharmaca.in");
    await owner.send("patch", `/platform/firms/${sharma.id}`, { status: "SUSPENDED" }).expect(200);
    await request(app).get("/api/v1/auth/me").set("Cookie", admin.cookie).expect(401);
    expect((await firmLogin("ravi@sharmaca.in")).status).toBe(403);
    await owner.send("patch", `/platform/firms/${sharma.id}`, { status: "ACTIVE" }).expect(200);
    expect((await firmLogin("ravi@sharmaca.in")).status).toBe(200);
  });

  it("ends the session on logout", async () => {
    await raw.rateLimit.deleteMany();
    const owner = await login();
    await owner.send("post", "/platform/auth/logout").expect(200);
    await owner.get("/platform/auth/me").expect(401);
  });
});

it("the authenticator step cannot be turned off in production", () => {
  expect(() =>
    parseEnv({
      ...testEnvSource(inject("databaseUrl")),
      NODE_ENV: "production",
      PLATFORM_TOTP: "off",
    }),
  ).toThrow("PLATFORM_TOTP");
});

it("with the authenticator step off, the email code alone logs in", async () => {
  const open = createApp({
    env: { ...env, PLATFORM_TOTP: "off" },
    logger: pino({ level: "silent" }),
    db,
    mailer: { send: async (m) => void outbox.push(m) },
  });
  const agent = request.agent(open);
  await agent.post("/api/v1/platform/auth/otp/request").send({ email: OWNER }).expect(200);
  const res = await agent
    .post("/api/v1/platform/auth/otp/verify")
    .send({ email: OWNER, code: codeFor(OWNER) })
    .expect(200);
  expect(res.body.data.ticket).toBeUndefined();
  expect(res.body.data.csrfToken).toBeTruthy();
  await agent.get("/api/v1/platform/auth/me").expect(200);
});

describe("referrals, credits, templates and health", () => {
  const newFirm = async (owner: Awaited<ReturnType<typeof login>>, name: string) => {
    const slug = name.toLowerCase().replace(/\W+/g, "");
    const res = await owner
      .send("post", "/platform/firms", {
        name,
        adminName: "Admin",
        adminEmail: `admin@${slug}.test`,
        plan: "STARTER",
      })
      .expect(201);
    return res.body.data.id as string;
  };

  it("keep every new route closed to visitors", async () => {
    for (const path of [
      "/platform/referrals",
      "/platform/credits",
      "/platform/templates",
      "/platform/health",
    ]) {
      expect((await request(app).get(`/api/v1${path}`)).status, path).toBe(401);
    }
    const id = "00000000-0000-4000-8000-000000000000";
    for (const path of [
      `/platform/referrals/${id}/approve`,
      `/platform/referrals/${id}/reject`,
      `/platform/templates/${id}/verify`,
      "/platform/credits",
      "/platform/templates",
    ]) {
      expect((await post(path, {})).status, path).toBe(401);
    }
  });

  it("approves a referral once, credits both firms and stops at 6 months", async () => {
    const owner = await login();
    const referrer = await newFirm(owner, "Referrer Associates");
    const referred = await newFirm(owner, "Referred Traders");
    const referral = await raw.referral.create({
      data: {
        firmId: referrer,
        referredFirmId: referred,
        code: "SHARMA1",
        email: "x@referred.test",
        status: "SIGNED_UP",
      },
    });
    const list = await owner.get("/platform/referrals?status=SIGNED_UP").expect(200);
    expect(list.body.data[0]).toMatchObject({
      referrer: "Referrer Associates",
      referredFirm: "Referred Traders",
    });

    await owner.send("post", `/platform/referrals/${referral.id}/approve`).expect(200);
    expect(await raw.credit.count({ where: { sourceReferralId: referral.id } })).toBe(2);
    expect((await raw.referral.findUniqueOrThrow({ where: { id: referral.id } })).status).toBe(
      "REWARDED",
    );
    // Neither a second approval nor a rejection can undo or repeat a reward.
    await owner.send("post", `/platform/referrals/${referral.id}/approve`).expect(409);
    await owner.send("post", `/platform/referrals/${referral.id}/reject`).expect(409);

    // A firm that already earned 6 months gets nothing more.
    await raw.credit.create({
      data: {
        firmId: referrer,
        months: 5,
        reason: "Referral reward",
        sourceReferralId: referral.id,
        expiresAt: new Date(Date.now() + 86_400_000),
      },
    });
    const next = await raw.referral.create({
      data: {
        firmId: referrer,
        referredFirmId: referred,
        code: "SHARMA1",
        email: "y@referred.test",
        status: "PAID",
      },
    });
    await owner.send("post", `/platform/referrals/${next.id}/approve`).expect(200);
    const earned = await raw.credit.aggregate({
      where: { firmId: referrer, sourceReferralId: { not: null } },
      _sum: { months: true },
    });
    expect(earned._sum.months).toBe(6);
  });

  it("rejects an unrewarded referral and refuses one with no firm yet", async () => {
    const owner = await login();
    const firm = await newFirm(owner, "Gupta And Co");
    const open = await raw.referral.create({
      data: { firmId: firm, code: "GUPTA1", email: "z@x.test", status: "INVITED" },
    });
    await owner.send("post", `/platform/referrals/${open.id}/approve`).expect(409);
    await owner.send("post", `/platform/referrals/${open.id}/reject`).expect(200);
    expect((await raw.referral.findUniqueOrThrow({ where: { id: open.id } })).status).toBe(
      "REJECTED",
    );
  });

  it("grants a credit by hand and lists it", async () => {
    const owner = await login();
    const firm = await newFirm(owner, "Iyer Associates");
    await owner
      .send("post", "/platform/credits", { firmId: firm, months: 13, reason: "Goodwill" })
      .expect(400);
    await owner
      .send("post", "/platform/credits", { firmId: firm, months: 2, reason: "Goodwill" })
      .expect(201);
    const list = await owner.get("/platform/credits").expect(200);
    expect(list.body.data[0]).toMatchObject({ firm: "Iyer Associates", months: 2 });
    expect(list.body.data[0].reason).toContain("Goodwill");
  });

  it("adds a template version, checks the graph, and verifies with the CA's name", async () => {
    const owner = await login();
    // Creating a firm already added the seeded v1 of every service.
    const node = (key: string, type: string) => ({
      key,
      type,
      label: key,
      stage: type === "FINAL" ? "FILE" : "COLLECT",
    });
    const good = {
      key: "gst_monthly",
      name: "GST monthly",
      fy: "2026-27",
      nodes: [node("sales", "DOCUMENT"), node("filed", "FINAL")],
      edges: [["sales", "filed"]],
    };
    const made = await owner.send("post", "/platform/templates", good).expect(201);
    expect(made.body.data.version).toBe(2);

    const cycle = {
      ...good,
      edges: [
        ["sales", "filed"],
        ["filed", "sales"],
      ],
    };
    const bad = await owner.send("post", "/platform/templates", cycle).expect(400);
    expect(bad.body.error.fields.nodes).toContain("cycle");
    await owner.send("post", "/platform/templates", { ...good, key: "made_up" }).expect(400);

    const id = made.body.data.id as string;
    await owner
      .send("post", `/platform/templates/${id}/verify`, {
        verifiedBy: "CA R Mehta",
        verifiedOn: "2999-01-01",
      })
      .expect(400);
    await owner
      .send("post", `/platform/templates/${id}/verify`, {
        verifiedBy: "CA R Mehta",
        verifiedOn: "2026-12-01",
      })
      .expect(200);
    await owner
      .send("post", `/platform/templates/${id}/verify`, {
        verifiedBy: "CA R Mehta",
        verifiedOn: "2026-12-01",
      })
      .expect(409);
    const list = await owner.get("/platform/templates?verified=yes").expect(200);
    expect(list.body.data[0]).toMatchObject({ verifiedBy: "CA R Mehta", version: 2 });
  });

  it("shows failed mail and server errors without addresses or messages", async () => {
    const failing = createApp({
      env,
      logger: pino({ level: "silent" }),
      db,
      mailer: {
        send: async () => {
          throw new Error("Email provider returned 403: domain not verified");
        },
      },
    });
    await request(failing)
      .post("/api/v1/platform/auth/otp/request")
      .send({ email: OWNER })
      .expect(200);

    const owner = await login();
    const health = await owner.get("/platform/health").expect(200);
    expect(health.body.data.emailFailures).toBeGreaterThanOrEqual(1);
    expect(health.body.data.database.ok).toBe(true);
    expect(health.body.data.firmsActive).toBeGreaterThan(0);
    const mail = health.body.data.recent.find((e: { kind: string }) => e.kind === "EMAIL_FAILED");
    expect(mail.detail).toContain("403");
    expect(JSON.stringify(health.body.data.recent)).not.toContain(OWNER);
  });
});

describe("resending an invite when mail fails", () => {
  it("answers with a clear error, not a 500, and records the failure", async () => {
    const owner = await login();
    const made = await owner
      .send("post", "/platform/firms", {
        name: "Bose And Co",
        adminName: "Admin",
        adminEmail: "admin@boseco.test",
        plan: "STARTER",
      })
      .expect(201);
    const failing = createApp({
      env,
      logger: pino({ level: "silent" }),
      db,
      mailer: {
        send: async () => {
          throw new Error("Email provider returned 403");
        },
      },
    });
    const csrf = (await owner.get("/platform/auth/me").expect(200)).body.data.csrfToken;
    const res = await request(failing)
      .post(`/api/v1/platform/firms/${made.body.data.id}/invite`)
      .set("Cookie", owner.cookie)
      .set("X-CSRF-Token", csrf)
      .send({});
    expect(res.status).toBe(502);
    expect(res.body.error.code).toBe("EMAIL_FAILED");
    expect(res.body.error.message).toContain("Health");
    // The invite itself exists, so a later send or a manual link still works.
    expect(
      await raw.invite.count({ where: { email: "admin@boseco.test", acceptedAt: null } }),
    ).toBe(1);
  });
});

describe("editing a firm", () => {
  it("renames it and corrects a pending admin's email with a fresh invite", async () => {
    const owner = await login();
    const made = await owner
      .send("post", "/platform/firms", {
        name: "Rao Asociates",
        adminName: "Admin",
        adminEmail: "wrong@raoco.test",
        plan: "STARTER",
      })
      .expect(201);
    const id = made.body.data.id as string;
    await owner.send("post", "/platform/firms", {
      name: "Taken Co",
      adminName: "Admin",
      adminEmail: "taken@raoco.test",
      plan: "STARTER",
    });
    outbox.length = 0;

    await owner
      .send("patch", `/platform/firms/${id}`, { adminEmail: "taken@raoco.test" })
      .expect(409);
    await owner.send("patch", `/platform/firms/${id}`, {}).expect(400);

    const res = await owner
      .send("patch", `/platform/firms/${id}`, {
        name: "Rao Associates",
        adminEmail: "right@raoco.test",
      })
      .expect(200);
    expect(res.body.data.invited).toBe(true);
    expect((await raw.firm.findUniqueOrThrow({ where: { id } })).name).toBe("Rao Associates");
    expect(await raw.user.count({ where: { firmId: id, email: "wrong@raoco.test" } })).toBe(0);
    expect(await raw.invite.count({ where: { email: "wrong@raoco.test" } })).toBe(0);
    expect(outbox.some((m) => m.to === "right@raoco.test")).toBe(true);

    // Once the admin has joined, the owner can no longer change their address.
    await raw.user.updateMany({ where: { firmId: id }, data: { status: "ACTIVE" } });
    await owner
      .send("patch", `/platform/firms/${id}`, { adminEmail: "other@raoco.test" })
      .expect(409);
  });
});
