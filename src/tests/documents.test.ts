import { PrismaClient } from "@prisma/client";
import { pino } from "pino";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { seed } from "../../prisma/seed-data.js";
import { loadTemplates } from "../lib/templates.js";
import { createApp } from "../app.js";
import { keyFromBase64 } from "../lib/crypto.js";
import { graphProblems } from "../lib/dag.js";
import { createDb, type Db } from "../lib/db.js";
import type { Mail } from "../lib/mailer.js";
import { presign } from "../lib/s3.js";
import { testEnv } from "./helpers.js";

const env = testEnv(inject("databaseUrl"));
const outbox: Mail[] = [];
let db: Db;
let raw: PrismaClient;
let app: ReturnType<typeof createApp>;
let admin: Session, staff: Session, otherStaff: Session, rival: Session;
let gst: string;

const api = (path: string) => `/api/v1${path}`;
const PDF = Buffer.from("%PDF-1.4 sample");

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

/** Uploads through a signed address, as the browser does. */
async function put(url: string, contentType: string, body: Buffer) {
  const { pathname, search } = new URL(url);
  return request(app)
    .put(pathname + search)
    .set("Content-Type", contentType)
    .send(body);
}

async function staffUpload(who: Session, nodeKey: string, name = "sales.pdf", body = PDF) {
  const signed = (
    await who.send("post", "/documents/sign", { projectId: gst, nodeKey, name, size: body.length })
  ).body.data;
  await put(signed.url, signed.contentType, body);
  return who.send("post", "/documents/complete", { ticket: signed.ticket });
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
  });
  admin = await login("ravi@sharmaca.in");
  staff = await login("suresh@sharmaca.in");
  otherStaff = await login("harika@sharmaca.in");
  rival = await login("meena@raoco.in");
  gst = (await raw.project.findFirstOrThrow({ where: { serviceKey: "gst_monthly" } })).id;
});
afterAll(async () => {
  await raw.$disconnect();
  await db.close();
});

describe("checklist graph rules", () => {
  it("accepts every seeded template", () => {
    const templates = loadTemplates();
    expect(templates).toHaveLength(5);
    for (const t of templates) expect(graphProblems(t.nodes, t.edges)).toEqual([]);
  });

  it("rejects cycles, missing or extra final nodes, unknown and stranded nodes", () => {
    const doc = (key: string) => ({ key, type: "DOCUMENT" as const });
    const final = { key: "f", type: "FINAL" as const };
    expect(
      graphProblems(
        [doc("a"), doc("b"), final],
        [
          ["a", "b"],
          ["b", "a"],
          ["b", "f"],
        ],
      ),
    ).toEqual(["The graph has a cycle"]);
    expect(graphProblems([doc("a")], [])[0]).toMatch(/exactly one FINAL/);
    expect(graphProblems([final, { ...final, key: "g" }], [])[0]).toMatch(/exactly one FINAL/);
    expect(graphProblems([final], [["x", "f"]])[0]).toMatch(/unknown/);
    expect(graphProblems([doc("a"), final], [])[0]).toMatch(/never reach/);
  });

  it("signs storage addresses as AWS documents them", () => {
    const url = presign({
      method: "GET",
      url: new URL("https://examplebucket.s3.amazonaws.com/test.txt"),
      region: "us-east-1",
      accessKey: "AKIAIOSFODNN7EXAMPLE",
      secretKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      expires: 86400,
      now: new Date("2013-05-24T00:00:00Z"),
    });
    expect(url).toContain(
      "X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404",
    );
  });
});

describe("checklist", () => {
  const node = (key: string, body: object, who = staff) =>
    who.send("patch", `/projects/${gst}/nodes/${key}`, body);

  it("needs an accepted document, with override for admin only", async () => {
    const res = await staff.get(`/projects/${gst}/nodes`).expect(200);
    expect(res.body.data.nodes).toHaveLength(7);
    expect((await node("bank_statement", { status: "DONE" })).body.error.code).toBe(
      "NEEDS_DOCUMENT",
    );
    await node("bank_statement", { status: "DONE", overrideReason: "Seen on paper" }).expect(409);
    await node("bank_statement", { status: "DONE" }, admin).expect(409);
    await node("bank_statement", { status: "DONE", overrideReason: "Seen on paper" }, admin).expect(
      200,
    );
    const after = await staff.get(`/projects/${gst}`).expect(200);
    expect(after.body.data.progress).toEqual({ done: 4, total: 7 });
    await node("bank_statement", { status: "PENDING" }).expect(200);
  });

  it("blocks a process step until the steps before it are done", async () => {
    const blocked = await node("client_approval", { status: "DONE" });
    expect(blocked.body.error.message).toBe("Finish these first: ITC reconciliation.");
    await node("bank_statement", { status: "NOT_APPLICABLE" }).expect(200);
    await node("itc_reconciliation", { status: "DONE" }).expect(200);
    await node("client_approval", { status: "DONE" }).expect(200);
    const reopen = await node("itc_reconciliation", { status: "PENDING" });
    expect(reopen.body.error.message).toBe("Reopen these first: Client approval.");
  });

  it("keeps history and stays inside the firm and the assignment", async () => {
    await node("client_approval", { note: "Sent for approval" }).expect(200);
    const history = await staff.get(`/projects/${gst}/nodes/client_approval/history`).expect(200);
    expect(history.body.data.map((h: { action: string }) => h.action)).toEqual([
      "NODE_NOTE",
      "NODE_STATUS",
    ]);
    await otherStaff.get(`/projects/${gst}/nodes`).expect(404);
    await rival.get(`/projects/${gst}/nodes`).expect(404);
    await node("client_approval", { status: "PENDING" }, rival).expect(404);
  });
});

describe("documents", () => {
  it("uploads, checks the content, accepts, and makes the step tickable", async () => {
    await raw.projectNode.updateMany({ where: { projectId: gst }, data: { status: "PENDING" } });
    const fake = await staffUpload(
      staff,
      "sales_register",
      "virus.pdf",
      Buffer.from("MZ not a pdf"),
    );
    expect(fake.body.error.code).toBe("BAD_FILE");
    const exe = await staff.send("post", "/documents/sign", {
      projectId: gst,
      name: "a.exe",
      size: 5,
    });
    expect(exe.status).toBe(400);
    const big = await staff.send("post", "/documents/sign", {
      projectId: gst,
      name: "a.pdf",
      size: 26_214_401,
    });
    expect(big.status).toBe(400);

    const { id } = (await staffUpload(staff, "bank_statement", "bank.pdf")).body.data;
    await staff
      .send("patch", `/projects/${gst}/nodes/bank_statement`, { status: "DONE" })
      .expect(409);
    await staff.send("post", `/documents/${id}/accept`).expect(200);
    await staff
      .send("patch", `/projects/${gst}/nodes/bank_statement`, { status: "DONE" })
      .expect(200);

    const { url } = (await staff.get(`/documents/${id}/download?inline=1`)).body.data;
    const { pathname, search } = new URL(url);
    const file = await request(app)
      .get(pathname + search)
      .expect(200);
    expect(file.headers["content-type"]).toContain("application/pdf");
    expect(file.headers["content-disposition"]).toContain("inline");
    await request(app).get(`${pathname}${search}x`).expect(403);
    expect(await raw.auditLog.count({ where: { action: "FILE_DOWNLOAD", target: id } })).toBe(1);
  });

  it("limits who can review, move and delete", async () => {
    const { id } = (await staffUpload(staff, "gstr_2b")).body.data;
    await otherStaff.get(`/documents/${id}/download`).expect(404);
    await otherStaff.send("post", `/documents/${id}/accept`).expect(404);
    await rival.get(`/documents/${id}/download`).expect(404);
    await rival.send("delete", `/documents/${id}`).expect(404);
    await staff.send("delete", `/documents/${id}`).expect(403);
    await staff.send("patch", `/documents/${id}`, { nodeKey: null }).expect(403);
    await admin.send("patch", `/documents/${id}`, { nodeKey: "nope" }).expect(400);
    await admin.send("patch", `/documents/${id}`, { nodeKey: "purchase_register" }).expect(200);
    const queue = await staff.get("/documents").expect(200);
    expect(queue.body.data.some((d: { id: string }) => d.id === id)).toBe(true);
    expect((await rival.get("/documents")).body.meta.total).toBe(0);
    await admin.send("delete", `/documents/${id}`).expect(200);
    await admin.get(`/documents/${id}/download`).expect(404);
  });
});

describe("client upload link", () => {
  let token: string;
  let pass = "";
  const open = (path = "") =>
    request(app)
      .get(api(`/public/upload/${token}${path}`))
      .set("X-Upload-Pass", pass);
  const post = (path: string, body: object) =>
    request(app)
      .post(api(`/public/upload/${token}${path}`))
      .set("X-Upload-Pass", pass)
      .send(body);
  const tokenFrom = (url: string) => url.split("/u/")[1]!;
  const createLink = async (body: object) => {
    await admin.send("post", `/projects/${gst}/upload-link`, body).expect(201);
    return (await admin.get(`/projects/${gst}/upload-link`)).body.data.link.url as string;
  };

  it("is made and sent by admin or manager only, without the PIN in the mail", async () => {
    await staff.get(`/projects/${gst}/upload-link`).expect(403);
    await rival.send("post", `/projects/${gst}/upload-link`, {}).expect(404);
    token = tokenFrom(await createLink({ pin: "4321" }));
    await raw.client.updateMany({
      where: { name: "Ravi Teja Traders" },
      data: { email: "ravi.teja@example.in" },
    });
    outbox.length = 0;
    await admin
      .send("post", `/projects/${gst}/upload-link/send`, {
        subject: "Documents",
        message: "Please upload",
      })
      .expect(200);
    expect(outbox[0]!.text).toContain(token);
    expect(outbox[0]!.text).not.toContain("4321");
    const stored = await raw.uploadLink.findFirstOrThrow({
      where: { projectId: gst, revokedAt: null },
    });
    expect(stored.tokenHash).not.toContain(token);
  });

  it("asks for the PIN and locks after 5 wrong tries", async () => {
    expect((await open()).body.error.code).toBe("PIN_REQUIRED");
    expect((await post("/pin", { pin: "0000" })).body.error.message).toBe(
      "That PIN is not correct. 4 tries left.",
    );
    for (let i = 0; i < 3; i++) await post("/pin", { pin: "0000" });
    expect((await post("/pin", { pin: "0000" })).body.error.code).toBe("PIN_LOCKED");
    expect((await post("/pin", { pin: "4321" })).body.error.code).toBe("PIN_LOCKED");
    await raw.uploadLink.updateMany({ data: { lockedUntil: null } });
    pass = (await post("/pin", { pin: "4321" })).body.data.pass;
    await open().expect(200);
  });

  it("lets the client upload, see the result, and remove an unreviewed file", async () => {
    // The sample data already has an accepted GSTR-2B; start this item empty.
    await raw.document.updateMany({
      where: { projectId: gst, nodeKey: "gstr_2b" },
      data: { deletedAt: new Date() },
    });
    const before = (await open()).body.data;
    expect(before.firmName).toBe("Sharma & Associates");
    expect(before.services).toHaveLength(1);
    expect(before.services[0].items).toHaveLength(4);
    expect(JSON.stringify(before)).not.toContain("Lakshmi");

    const signed = (await post("/sign", { nodeKey: "gstr_2b", name: "2b.pdf", size: PDF.length }))
      .body.data;
    await put(signed.url, signed.contentType, PDF);
    const { id } = (await post("/complete", { ticket: signed.ticket })).body.data;
    expect((await post("/complete", { ticket: signed.ticket })).body.error.code).toBe("BAD_FILE");

    const row = (await open()).body.data.services[0].items.find(
      (i: { key: string }) => i.key === "gstr_2b",
    );
    expect(row).toMatchObject({ status: "UPLOADED" });

    await admin.send("post", `/documents/${id}/reject`, { reason: "File is blurry" }).expect(200);
    expect(outbox.at(-1)!.text).toContain("File is blurry");
    const rejected = (await open()).body.data.services[0].items.find(
      (i: { key: string }) => i.key === "gstr_2b",
    );
    expect(rejected).toMatchObject({ status: "REJECTED", reason: "File is blurry" });
    await request(app)
      .delete(api(`/public/upload/${token}/files/${id}`))
      .set("X-Upload-Pass", pass)
      .expect(404);

    await post("/note", { note: "Bank statement follows tomorrow" }).expect(201);
    const log = (await admin.get(`/projects/${gst}/upload-link`)).body.data.events;
    const types = new Set(log.map((e: { type: string }) => e.type));
    expect(types).toEqual(new Set(["OPENED", "FILE_RECEIVED", "PIN_FAILED", "NOTE"]));
  });

  it("stops at the file limit and when revoked or expired", async () => {
    pass = "";
    const old = token;
    token = tokenFrom(await createLink({ maxFiles: 1 }));
    expect(token).not.toBe(old);
    const limited = await post("/sign", { name: "x.pdf", size: PDF.length });
    expect(limited.body.error.code).toBe("TOO_MANY_FILES");
    await raw.uploadLink.updateMany({
      where: { revokedAt: null },
      data: { expiresAt: new Date(0) },
    });
    expect((await open()).body.error.code).toBe("LINK_INACTIVE");
    token = old;
    expect((await open()).body.error.code).toBe("LINK_INACTIVE");
    token = tokenFrom(await createLink({}));
    await open().expect(200);
    await admin.send("delete", `/projects/${gst}/upload-link`).expect(200);
    await open().expect(404);
  });
});

describe("client link with services switched on and off", () => {
  let clientId: string;
  let other: string;
  let token: string;
  const open = () => request(app).get(api(`/public/upload/${token}`));

  it("opens only the services that are switched on", async () => {
    const mine = await raw.project.findUniqueOrThrow({ where: { id: gst } });
    clientId = mine.clientId;
    other = (
      await admin
        .send("post", "/projects", {
          clientId,
          serviceKey: "gst_monthly",
          fy: "2025-26",
          title: "GST FY 2025-26, Ravi Teja Traders",
          managerId: admin.id,
          staffIds: [],
        })
        .expect(201)
    ).body.data.id;
    expect(other).not.toBe("");

    await staff.get(`/clients/${clientId}/upload-link`).expect(403);
    await rival.get(`/clients/${clientId}/upload-link`).expect(404);
    await rival
      .send("patch", `/clients/${clientId}/upload-link`, { projectIds: [gst] })
      .expect(404);

    await admin
      .send("patch", `/clients/${clientId}/upload-link`, { projectIds: [gst] })
      .expect(200);
    const state = (await admin.get(`/clients/${clientId}/upload-link`)).body.data;
    token = state.link.url.split("/u/")[1];
    expect(
      state.projects
        .filter((p: { enabled: boolean }) => p.enabled)
        .map((p: { id: string }) => p.id),
    ).toEqual([gst]);
    expect(
      (await open()).body.data.services.map((x: { projectId: string }) => x.projectId),
    ).toEqual([gst]);
  });

  it("takes a service on, keeps the same link, and refuses files for one that is off", async () => {
    await admin
      .send("patch", `/clients/${clientId}/upload-link`, { projectIds: [gst, other] })
      .expect(200);
    const state = (await admin.get(`/clients/${clientId}/upload-link`)).body.data;
    expect(state.link.url.endsWith(token)).toBe(true);
    expect((await open()).body.data.services).toHaveLength(2);

    const signed = (
      await request(app)
        .post(api(`/public/upload/${token}/sign`))
        .send({ name: "a.pdf", size: PDF.length, projectId: other })
        .expect(200)
    ).body.data;
    await put(signed.url, signed.contentType, PDF);
    await request(app)
      .post(api(`/public/upload/${token}/complete`))
      .send({ ticket: signed.ticket, projectId: other })
      .expect(201);
    expect(
      await raw.document.count({ where: { projectId: other, uploadedByType: "CLIENT" } }),
    ).toBe(1);

    await admin
      .send("patch", `/clients/${clientId}/upload-link`, { projectIds: [gst] })
      .expect(200);
    expect((await open()).body.data.services).toHaveLength(1);
    await request(app)
      .post(api(`/public/upload/${token}/sign`))
      .send({ name: "b.pdf", size: PDF.length, projectId: other })
      .expect(404);
  });

  it("closes when every service is switched off", async () => {
    await admin.send("patch", `/clients/${clientId}/upload-link`, { projectIds: [] }).expect(200);
    await open().expect(404);
    expect((await admin.get(`/clients/${clientId}/upload-link`)).body.data.link).toBeNull();
  });
});
