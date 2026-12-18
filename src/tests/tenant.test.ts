import { randomBytes } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { seed } from "../../prisma/seed-data.js";
import { createDb, type Db, type FirmDb } from "../lib/db.js";
import { TENANT_MODELS } from "../lib/tenant.js";

const keys = { masterKey: randomBytes(32), panHmacKey: randomBytes(32) };
let db: Db;
let raw: PrismaClient;
let a: FirmDb; // Sharma & Associates
let b: FirmDb; // Rao & Co
let firmA: string;
let firmB: string;
let ids: { client: string; project: string; document: string; task: string; user: string };

beforeAll(async () => {
  db = createDb(inject("databaseUrl"));
  raw = new PrismaClient({ datasourceUrl: inject("databaseUrl") });
  await raw.$executeRawUnsafe("TRUNCATE firms, workflow_templates CASCADE");
  const firms = await seed(db, keys);
  [firmA, firmB] = [firms.sharma.id, firms.rao.id];
  a = db.forFirm({ firmId: firmA });
  b = db.forFirm({ firmId: firmB });
  ids = {
    client: (await a.client.findFirstOrThrow()).id,
    project: (await a.project.findFirstOrThrow()).id,
    document: (await a.document.findFirstOrThrow()).id,
    task: (await a.task.findFirstOrThrow()).id,
    user: (await a.user.findFirstOrThrow()).id,
  };
});

afterAll(async () => {
  await raw.$disconnect();
  await db.close();
});

describe.each(["client", "project", "document", "task"] as const)(
  "firm B against firm A's %s",
  (model) => {
    // The four models share these methods; the union type of their delegates is not callable.
    const delegate = (scoped: FirmDb) => scoped[model] as unknown as FirmDb["client"];

    it("cannot read it", async () => {
      const id = ids[model];
      expect(await delegate(b).findUnique({ where: { id } })).toBeNull();
      expect(await delegate(b).findFirst({ where: { id } })).toBeNull();
      expect(await delegate(b).findMany({ where: { id } })).toEqual([]);
      expect(await delegate(b).count({ where: { id } })).toBe(0);
      // Asking for firm A by name does not help: firm_id is overwritten.
      expect(await delegate(b).findMany({ where: { id, firmId: firmA } })).toEqual([]);
      expect(
        await delegate(b).findMany({ where: { OR: [{ id }, { firmId: firmA }] } }),
      ).not.toContainEqual(expect.objectContaining({ firmId: firmA }));
    });

    it("cannot change or delete it", async () => {
      const id = ids[model];
      await expect(delegate(b).update({ where: { id }, data: {} })).rejects.toThrow();
      await expect(delegate(b).delete({ where: { id } })).rejects.toThrow();
      expect((await delegate(b).updateMany({ where: { id }, data: {} })).count).toBe(0);
      expect((await delegate(b).deleteMany({ where: { id } })).count).toBe(0);
      expect(await delegate(a).count({ where: { id } })).toBe(1);
    });
  },
);

describe("writing across firms", () => {
  it("stamps the caller's firm on create, whatever was sent", async () => {
    const note = await b.client.create({
      data: { firmId: firmA, name: "Krishna Stores", type: "PROPRIETOR" },
    });
    expect(note.firmId).toBe(firmB);
  });

  it("refuses to attach a child to another firm's parent", async () => {
    const own = (await b.user.findFirstOrThrow()).id;
    await expect(
      b.task.create({
        data: {
          firmId: firmB,
          projectId: ids.project,
          title: "x",
          assigneeId: own,
          assignedById: own,
        },
      }),
    ).rejects.toThrow(/Foreign key/);
    await expect(
      b.task.create({
        data: { firmId: firmB, title: "x", assigneeId: ids.user, assignedById: own },
      }),
    ).rejects.toThrow(/Foreign key/);
    await expect(
      b.document.create({
        data: {
          firmId: firmB,
          projectId: ids.project,
          fileKey: "k",
          originalName: "a.pdf",
          size: 1,
          mime: "application/pdf",
          uploadedByType: "STAFF",
        },
      }),
    ).rejects.toThrow(/Foreign key/);
  });

  it("refuses relation writes that would move rows between firms", async () => {
    const own = (await b.client.findFirstOrThrow()).id;
    await expect(
      b.client.update({ where: { id: own }, data: { firm: { connect: { id: firmA } } } }),
    ).rejects.toThrow(/relation/);
    await expect(
      b.client.update({ where: { id: own }, data: { projectRows_client: {} } as never }),
    ).rejects.toThrow();
    await expect(
      b.project.create({
        data: {
          title: "x",
          fy: "2026-27",
          serviceKey: "gst_monthly",
          client: { connect: { id: ids.client } },
        } as never,
      }),
    ).rejects.toThrow(/relation/);
    const moved = await b.client.update({ where: { id: own }, data: { firmId: firmA } });
    expect(moved.firmId).toBe(firmB);
  });

  it("limits the firm table to the caller's own row", async () => {
    expect((await b.firm.findFirstOrThrow()).id).toBe(firmB);
    expect((await b.firm.findUnique({ where: { id: firmA } }))?.id).toBe(firmB);
    await expect(b.firm.findMany()).rejects.toThrow(/not allowed/);
    await expect(b.firm.delete({ where: { id: firmB } })).rejects.toThrow(/not allowed/);
  });

  it("keeps platform tables out of reach", async () => {
    await expect(b.platformUser.findMany()).rejects.toThrow(/not available/);
    await expect(b.demoRequest.findMany()).rejects.toThrow(/not available/);
    await expect(b.otpCode.findMany()).rejects.toThrow(/not available/);
    expect((await b.workflowTemplate.findMany()).length).toBe(5);
    await expect(b.workflowTemplate.deleteMany()).rejects.toThrow(/not available/);
  });

  it("keeps the filter inside transactions", async () => {
    const seen = await b.$transaction(async (tx) =>
      tx.client.findMany({ where: { id: ids.client } }),
    );
    expect(seen).toEqual([]);
  });
});

describe("database guarantees", () => {
  it("has firm_id on every tenant table", async () => {
    const without = await raw.$queryRaw<{ table_name: string }[]>`
      SELECT table_name::text FROM information_schema.tables t
      WHERE table_schema = 'public' AND table_name NOT LIKE '\\_%' AND NOT EXISTS (
        SELECT 1 FROM information_schema.columns c WHERE c.table_name = t.table_name AND c.column_name = 'firm_id')`;
    expect(without.map((r) => r.table_name).sort()).toEqual([
      "demo_requests",
      "firms",
      "otp_codes",
      "platform_sessions",
      "platform_users",
      "rate_limits",
      "statutory_rates",
      "system_events",
      "workflow_templates",
    ]);
    expect(TENANT_MODELS.size).toBe(33);
  });

  it("stores no readable PAN or GSTIN anywhere in clients", async () => {
    const [row] = await raw.$queryRaw<
      { dump: string }[]
    >`SELECT string_agg(c::text, ' ') AS dump FROM clients c`;
    expect(row!.dump).not.toMatch(/ABCDE1234F|FGHCL5678K|37ABCDE/);
  });

  it("does not allow the audit log to be edited", async () => {
    await a.auditLog.create({ data: { firmId: firmA, action: "TEST" } });
    await expect(a.auditLog.updateMany({ data: { action: "OTHER" } })).rejects.toThrow(
      /append only/,
    );
    await expect(raw.auditLog.updateMany({ data: { action: "OTHER" } })).rejects.toThrow(
      /append only/,
    );
  });

  it("can delete a whole firm for the delete-firm flow", async () => {
    await db.system.firm.delete({ where: { id: firmA } });
    expect(await raw.client.count({ where: { firmId: firmA } })).toBe(0);
    expect(await raw.client.count({ where: { firmId: firmB } })).toBeGreaterThan(0);
  });
});
