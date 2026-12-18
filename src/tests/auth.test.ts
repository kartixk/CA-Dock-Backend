import { PrismaClient } from "@prisma/client";
import { pino } from "pino";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
import { seed } from "../../prisma/seed-data.js";
import { createApp } from "../app.js";
import { keyFromBase64 } from "../lib/crypto.js";
import { hashPassword } from "../lib/password.js";
import { createDb, type Db } from "../lib/db.js";
import type { Mail } from "../lib/mailer.js";
import { testEnv } from "./helpers.js";

const env = testEnv(inject("databaseUrl"));
const outbox: Mail[] = [];
let db: Db;
let raw: PrismaClient;
let app: ReturnType<typeof createApp>;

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
});
beforeEach(async () => {
  await raw.rateLimit.deleteMany();
  outbox.length = 0;
});
afterAll(async () => {
  await raw.$disconnect();
  await db.close();
});

const api = (path: string) => `/api/v1${path}`;
const codeFor = (email: string) =>
  /code is (\d{6})/.exec(outbox.findLast((m) => m.to === email)!.text)![1]!;
const wrong = (code: string) => (code === "000000" ? "111111" : "000000");
const requestCode = (email: string) => request(app).post(api("/auth/otp/request")).send({ email });
const verify = (email: string, code: string) =>
  request(app).post(api("/auth/otp/verify")).send({ email, code });
const cookieOf = (res: request.Response) => (res.headers["set-cookie"] as unknown as string[])[0]!;

const signIn = (email: string, password: string) =>
  request(app).post(api("/auth/login")).send({ email, password });

describe("password login", () => {
  beforeAll(async () => {
    await raw.user.update({
      where: { email: "ravi@sharmaca.in" },
      data: { passwordHash: await hashPassword("Password@123") },
    });
  });

  it("signs in with the right password and starts a session", async () => {
    const res = await signIn("ravi@sharmaca.in", "Password@123").expect(200);
    expect(res.body.data.user.email).toBe("ravi@sharmaca.in");
    const cookie = cookieOf(res).split(";")[0]!;
    await request(app).get(api("/auth/me")).set("Cookie", cookie).expect(200);
  });

  it("gives the same answer for a wrong password and an unknown email", async () => {
    const wrongPw = await signIn("ravi@sharmaca.in", "Password@124").expect(401);
    const unknown = await signIn("nobody@nowhere.in", "Password@123").expect(401);
    expect(unknown.body.error).toEqual(wrongPw.body.error);
  });

  it("refuses an account that has no password yet", async () => {
    await signIn("priya@sharmaca.in", "Password@123").expect(401);
  });

  it("limits tries per email", async () => {
    for (let i = 0; i < 10; i++) await signIn("ravi@sharmaca.in", "bad").expect(401);
    await signIn("ravi@sharmaca.in", "Password@123").expect(429);
  });
});

async function login(email: string) {
  await raw.rateLimit.deleteMany();
  await requestCode(email).expect(200);
  const res = await verify(email, codeFor(email)).expect(200);
  const cookie = cookieOf(res).split(";")[0]!;
  const csrf: string = res.body.data.csrfToken;
  return {
    res,
    cookie,
    csrf,
    get: (path: string) => request(app).get(api(path)).set("Cookie", cookie),
    send: (method: "post" | "patch", path: string, body: object = {}) =>
      request(app)[method](api(path)).set("Cookie", cookie).set("X-CSRF-Token", csrf).send(body),
  };
}

describe("one-time code", () => {
  it("answers the same for unknown emails and sends nothing", async () => {
    const known = await requestCode("ravi@sharmaca.in");
    const unknown = await requestCode("nobody@nowhere.in");
    expect(unknown.body).toEqual(known.body);
    expect(unknown.status).toBe(known.status);
    expect(outbox.map((m) => m.to)).toEqual(["ravi@sharmaca.in"]);
    const a = await verify("ravi@sharmaca.in", wrong(codeFor("ravi@sharmaca.in")));
    const b = await verify("nobody@nowhere.in", "000000");
    expect(b.body.error).toEqual(a.body.error);
  });

  it("stores only a hash", async () => {
    await requestCode("ravi@sharmaca.in");
    const row = await raw.otpCode.findFirstOrThrow({ orderBy: { createdAt: "desc" } });
    expect(row.codeHash).not.toContain(codeFor("ravi@sharmaca.in"));
  });

  it("counts down and locks after 5 wrong tries, even for the right code", async () => {
    await requestCode("priya@sharmaca.in");
    const code = codeFor("priya@sharmaca.in");
    const first = await verify("priya@sharmaca.in", wrong(code));
    expect(first.body.error.message).toBe("That code is not correct. 4 tries left.");
    for (let i = 0; i < 3; i++) await verify("priya@sharmaca.in", wrong(code));
    expect((await verify("priya@sharmaca.in", wrong(code))).body.error.code).toBe("CODE_LOCKED");
    expect((await verify("priya@sharmaca.in", code)).body.error.code).toBe("CODE_LOCKED");
  });

  it("expires, and works only once", async () => {
    await requestCode("priya@sharmaca.in");
    const code = codeFor("priya@sharmaca.in");
    await raw.otpCode.updateMany({ where: { usedAt: null }, data: { expiresAt: new Date(0) } });
    expect((await verify("priya@sharmaca.in", code)).body.error.code).toBe("CODE_EXPIRED");

    const session = await login("priya@sharmaca.in");
    expect((await verify("priya@sharmaca.in", codeFor("priya@sharmaca.in"))).status).toBe(400);
    expect(session.res.body.data.user.role).toBe("MANAGER");
  });

  it("limits resend and requests per email", async () => {
    await requestCode("ravi@sharmaca.in").expect(200);
    const again = await requestCode("ravi@sharmaca.in");
    expect(again.status).toBe(429);
    expect(Number(again.headers["retry-after"])).toBeGreaterThan(0);
    for (let i = 0; i < 4; i++) {
      await raw.rateLimit.deleteMany({ where: { key: { startsWith: "otp:wait" } } });
      await requestCode("ravi@sharmaca.in").expect(200);
    }
    await raw.rateLimit.deleteMany({ where: { key: { startsWith: "otp:wait" } } });
    expect((await requestCode("ravi@sharmaca.in")).status).toBe(429);
  });

  it("limits requests per IP across emails", async () => {
    for (let i = 0; i < 20; i++) await requestCode(`person${i}@nowhere.in`).expect(200);
    expect((await requestCode("person20@nowhere.in")).status).toBe(429);
  });
});

describe("session", () => {
  it("sets an httpOnly cookie and records the login", async () => {
    const s = await login("suresh@sharmaca.in");
    const header = cookieOf(s.res);
    expect(header).toContain("HttpOnly");
    expect(header).toContain("SameSite=Lax");
    const me = await s.get("/auth/me").expect(200);
    expect(me.body.data.user.email).toBe("suresh@sharmaca.in");
    expect(me.body.data.csrfToken).toBe(s.csrf);
    expect(await raw.loginEvent.count({ where: { type: "LOGIN" } })).toBeGreaterThan(0);
    const stored = await raw.session.findFirstOrThrow({ orderBy: { createdAt: "desc" } });
    expect(s.cookie).not.toContain(stored.tokenHash);
  });

  it("requires the CSRF token and the right origin for changes", async () => {
    const s = await login("suresh@sharmaca.in");
    expect(
      (await request(app).post(api("/auth/logout")).set("Cookie", s.cookie)).body.error.code,
    ).toBe("CSRF");
    const foreign = await s.send("post", "/auth/logout").set("Origin", "https://evil.example");
    expect(foreign.body.error.code).toBe("BAD_ORIGIN");
    await s.send("post", "/auth/logout").expect(200);
    await s.get("/auth/me").expect(401);
    expect(await raw.loginEvent.count({ where: { type: "LOGOUT" } })).toBe(1);
  });

  it("ends after 30 idle minutes and after 12 hours", async () => {
    const idle = await login("suresh@sharmaca.in");
    await raw.session.updateMany({ data: { lastSeenAt: new Date(Date.now() - 31 * 60_000) } });
    await idle.get("/auth/me").expect(401);
    await idle.get("/auth/me").expect(401);
    // Only the session that was still open is recorded; revoked ones are not touched again.
    expect(await raw.loginEvent.count({ where: { type: "IDLE_TIMEOUT" } })).toBe(1);

    const old = await login("suresh@sharmaca.in");
    await raw.session.updateMany({ data: { expiresAt: new Date(0) } });
    await old.get("/auth/me").expect(401);
  });

  it("logs out every device", async () => {
    const one = await login("harika@sharmaca.in");
    const two = await login("harika@sharmaca.in");
    await one.send("post", "/auth/logout-all").expect(200);
    await two.get("/auth/me").expect(401);
  });

  it("blocks a suspended firm, at login and mid-session", async () => {
    const s = await login("meena@raoco.in");
    await raw.firm.updateMany({ where: { slug: "rao-co" }, data: { status: "SUSPENDED" } });
    expect((await s.get("/auth/me")).status).toBe(403);
    await raw.rateLimit.deleteMany();
    await requestCode("meena@raoco.in");
    const res = await verify("meena@raoco.in", codeFor("meena@raoco.in"));
    expect(res.body.error.message).toBe("This account is inactive. Contact your firm admin.");
    await raw.firm.updateMany({ data: { status: "ACTIVE" } });
  });
});

describe("role access", () => {
  const adminOnly = ["/users", "/firm", "/onboarding"];

  it.each([
    ["ravi@sharmaca.in", 200],
    ["priya@sharmaca.in", 403],
    ["suresh@sharmaca.in", 403],
  ] as const)("%s gets %i on admin routes", async (email, status) => {
    const s = await login(email);
    for (const path of adminOnly) expect((await s.get(path)).status).toBe(status);
  });

  it("refuses everyone who is not signed in", async () => {
    for (const path of [...adminOnly, "/auth/me"]) await request(app).get(api(path)).expect(401);
  });

  it("never touches another firm's users", async () => {
    const rao = await login("meena@raoco.in");
    const sharmaUser = await raw.user.findUniqueOrThrow({ where: { email: "suresh@sharmaca.in" } });
    await rao.send("patch", `/users/${sharmaUser.id}`, { role: "ADMIN" }).expect(404);
    await rao.send("post", `/users/${sharmaUser.id}/suspend`).expect(404);
    await rao.send("post", `/users/${sharmaUser.id}/resend-invite`).expect(404);
    const list = await rao.get("/users").expect(200);
    expect(list.body.meta.total).toBe(1);
    expect((await raw.user.findUniqueOrThrow({ where: { id: sharmaUser.id } })).status).toBe(
      "ACTIVE",
    );
  });
});

describe("team and onboarding", () => {
  it("validates input and keeps the last admin", async () => {
    const s = await login("ravi@sharmaca.in");
    const bad = await s.send("post", "/users/invite", { name: "", email: "x", role: "ADMIN" });
    expect(bad.status).toBe(400);
    expect(Object.keys(bad.body.error.fields).sort()).toEqual(["email", "name", "role"]);
    const me = s.res.body.data.user.id;
    expect((await s.send("patch", `/users/${me}`, { role: "STAFF" })).body.error.code).toBe(
      "LAST_ADMIN",
    );
    expect((await s.send("post", `/users/${me}/suspend`)).body.error.code).toBe("LAST_ADMIN");
  });

  it("invites, accepts with a password, and suspension ends the session at once", async () => {
    const admin = await login("ravi@sharmaca.in");
    const invited = await admin
      .send("post", "/users/invite", { name: "Kiran P", email: "kiran@sharmaca.in", role: "STAFF" })
      .expect(201);
    const token = /\/invite\/(\S+)/.exec(outbox.at(-1)!.text)![1]!;

    // Not able to log in before accepting.
    outbox.length = 0;
    await requestCode("kiran@sharmaca.in").expect(200);
    expect(outbox).toEqual([]);
    await raw.rateLimit.deleteMany();

    const shown = await request(app)
      .get(api(`/invites/${token}`))
      .expect(200);
    expect(shown.body.data.firmName).toBe("Sharma & Associates");
    await request(app)
      .post(api(`/invites/${token}/accept`))
      .send({ name: "Kiran P", phone: "9848011111", password: "short" })
      .expect(400);
    const res = await request(app)
      .post(api(`/invites/${token}/accept`))
      .send({ name: "Kiran P", phone: "9848011111", password: "Kiran@12345" })
      .expect(200);
    expect(res.body.data.user.role).toBe("STAFF");
    const cookie = cookieOf(res).split(";")[0]!;
    await request(app)
      .get(api(`/invites/${token}`))
      .expect(404);

    await admin.send("post", `/users/${invited.body.data.id}/suspend`).expect(200);
    await request(app).get(api("/auth/me")).set("Cookie", cookie).expect(401);

    // The password chosen on the invite works for login (once the account is active again).
    await raw.user.update({ where: { email: "kiran@sharmaca.in" }, data: { status: "ACTIVE" } });
    await signIn("kiran@sharmaca.in", "Kiran@12345").expect(200);
  });

  it("walks a new firm through onboarding and keeps GSTIN encrypted", async () => {
    const admin = await login("ravi@sharmaca.in");
    await raw.firm.updateMany({
      where: { slug: "sharma-associates" },
      data: { onboardingStep: 1, enabledServices: [] },
    });
    expect((await admin.get("/onboarding")).body.data.step).toBe(2);
    await admin
      .send("patch", "/onboarding/step/2", {
        name: "Sharma & Associates",
        gstin: "37abcde1234f1z5",
        address: "Dwaraka Nagar",
        state: "Andhra Pradesh",
        city: "Visakhapatnam",
        phone: "9848012345",
      })
      .expect(200);
    expect((await admin.get("/onboarding")).body.data).toMatchObject({
      step: 3,
      gstin: "37ABCDE1234F1Z5",
    });
    const firm = await raw.firm.findFirstOrThrow({ where: { slug: "sharma-associates" } });
    expect(firm.gstinEnc).not.toContain("ABCDE");
    await admin.send("patch", "/onboarding/step/3", { emailDomain: "sharmaca.in" }).expect(200);
    await admin.send("patch", "/onboarding/step/4", { invites: [] }).expect(200);
    // The team step is the last one on screen: it finishes onboarding and turns every service on.
    expect((await admin.get("/auth/me")).body.data.firm.onboarded).toBe(true);
    expect((await admin.get("/onboarding")).body.data.services).toHaveLength(5);
    await admin.send("patch", "/onboarding/step/5", { services: [] }).expect(400);
    await admin.send("patch", "/onboarding/step/5", { services: ["gst_monthly"] }).expect(200);
    expect((await admin.get("/auth/me")).body.data.firm.onboarded).toBe(true);
  });
});
