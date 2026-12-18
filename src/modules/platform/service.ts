/* eslint-disable no-restricted-syntax -- the console lists firms; it reads counts, never client data */
import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { createWrappedDataKey } from "../../lib/crypto.js";
import type { Db } from "../../lib/db.js";
import { HttpError } from "../../lib/errors.js";
import type { Mailer } from "../../lib/mailer.js";
import { offset } from "../../lib/pagination.js";
import { seedTemplates } from "../../lib/templates.js";
import { sendInvite } from "../invites/index.js";

export type PlatformDeps = {
  db: Db;
  mailer: Mailer;
  masterKey: Buffer;
  frontendOrigin: string;
};

type FirmQuery = {
  page: number;
  pageSize: number;
  q?: string;
  status?: "ACTIVE" | "SUSPENDED";
  sort: { field: "name" | "plan" | "status" | "createdAt"; direction: "asc" | "desc" };
};

/** S40 Firms tab. Counts and dates only; no client, document or salary content leaves here. */
export async function listFirms({ db }: PlatformDeps, query: FirmQuery) {
  const where: Prisma.FirmWhereInput = {
    ...(query.q && { name: { contains: query.q, mode: "insensitive" } }),
    ...(query.status && { status: query.status }),
  };
  const [total, firms] = await Promise.all([
    db.system.firm.count({ where }),
    db.system.firm.findMany({
      where,
      select: { id: true, name: true, plan: true, status: true, createdAt: true },
      orderBy: [{ [query.sort.field]: query.sort.direction }, { id: "asc" }],
      ...offset(query),
    }),
  ]);
  // One grouped query per figure for the whole page, so the cost does not grow with rows.
  const inPage = { firmId: { in: firms.map((f) => f.id) } };
  const [users, clients, projects, tasks, documents, stored, activity, logins, admins] =
    await Promise.all([
      db.system.user.groupBy({
        by: ["firmId"],
        where: { ...inPage, status: "ACTIVE" },
        _count: { _all: true },
      }),
      db.system.client.groupBy({
        by: ["firmId"],
        where: { ...inPage, deletedAt: null },
        _count: { _all: true },
      }),
      db.system.project.groupBy({
        by: ["firmId"],
        where: { ...inPage, deletedAt: null },
        _count: { _all: true },
      }),
      db.system.task.groupBy({ by: ["firmId"], where: inPage, _count: { _all: true } }),
      db.system.document.groupBy({
        by: ["firmId"],
        where: { ...inPage, deletedAt: null },
        _count: { _all: true },
      }),
      // Deleted files are still stored, so they still count towards storage.
      db.system.document.groupBy({ by: ["firmId"], where: inPage, _sum: { size: true } }),
      db.system.activityLog.groupBy({ by: ["firmId"], where: inPage, _max: { at: true } }),
      db.system.user.groupBy({ by: ["firmId"], where: inPage, _max: { lastLoginAt: true } }),
      db.system.user.findMany({
        where: { ...inPage, role: "ADMIN" },
        select: { firmId: true, email: true, status: true },
        orderBy: { createdAt: "asc" },
      }),
    ]);
  const count = (rows: { firmId: string; _count: { _all: number } }[], id: string) =>
    rows.find((r) => r.firmId === id)?._count._all ?? 0;

  const data = firms.map((firm) => {
    const admin = admins.find((a) => a.firmId === firm.id);
    const times = [
      activity.find((r) => r.firmId === firm.id)?._max.at,
      logins.find((r) => r.firmId === firm.id)?._max.lastLoginAt,
    ].filter((t): t is Date => Boolean(t));
    return {
      ...firm,
      adminEmail: admin?.email ?? null,
      adminInvited: admin?.status === "INVITED",
      users: count(users, firm.id),
      clients: count(clients, firm.id),
      projects: count(projects, firm.id),
      tasks: count(tasks, firm.id),
      documents: count(documents, firm.id),
      storageBytes: stored.find((r) => r.firmId === firm.id)?._sum.size ?? 0,
      lastActivityAt: times.length ? new Date(Math.max(...times.map((t) => t.getTime()))) : null,
    };
  });
  return { data, meta: { page: query.page, pageSize: query.pageSize, total } };
}

export async function createFirm(
  { db, mailer, masterKey, frontendOrigin }: PlatformDeps,
  input: { name: string; adminName: string; adminEmail: string; plan: string },
) {
  if (await db.system.user.findUnique({ where: { email: input.adminEmail } })) {
    throw new HttpError(409, "EMAIL_IN_USE", "Check the highlighted fields.", {
      adminEmail: "This email already belongs to a firm",
    });
  }
  const id = randomUUID();
  const slug = `${input.name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, 40)}-${id.slice(0, 6)}`;
  await seedTemplates(db);
  await db.system.firm.create({
    data: {
      id,
      name: input.name,
      slug,
      plan: input.plan,
      dataKey: createWrappedDataKey(masterKey, id),
      userRows: {
        create: {
          name: input.adminName,
          email: input.adminEmail,
          role: "ADMIN",
          status: "INVITED",
        },
      },
    },
  });
  await db.forFirm({ firmId: id }).auditLog.create({
    data: { firmId: id, action: "PLATFORM_FIRM_CREATED" },
  });
  // The firm exists either way; a failed mail can be re-sent from the console.
  const invited = await sendInvite(
    db.forFirm({ firmId: id }),
    mailer,
    frontendOrigin,
    { firmId: id },
    { email: input.adminEmail, role: "ADMIN" },
  ).then(
    () => true,
    () => false,
  );
  return { id, invited };
}

async function findFirm(db: Db, id: string) {
  const firm = await db.system.firm.findUnique({ where: { id } });
  if (!firm) throw new HttpError(404, "NOT_FOUND", "Firm not found.");
  return firm;
}

export async function changeFirm(
  { db, mailer, frontendOrigin }: PlatformDeps,
  id: string,
  {
    adminEmail,
    ...change
  }: {
    status?: "ACTIVE" | "SUSPENDED";
    plan?: string;
    name?: string;
    adminEmail?: string;
  },
) {
  await findFirm(db, id);
  const scoped = db.forFirm({ firmId: id });
  let invited: boolean | undefined;

  if (adminEmail) {
    // Fixing a wrong address only makes sense before the admin has joined.
    const admin = await scoped.user.findFirst({ where: { role: "ADMIN", status: "INVITED" } });
    if (!admin) {
      throw new HttpError(
        409,
        "NOT_PENDING",
        "The admin has already joined and changes their own email.",
      );
    }
    if (adminEmail !== admin.email) {
      if (await db.system.user.findUnique({ where: { email: adminEmail } })) {
        throw new HttpError(409, "EMAIL_IN_USE", "Check the highlighted fields.", {
          adminEmail: "This email already belongs to a firm",
        });
      }
      await scoped.invite.deleteMany({ where: { email: admin.email, acceptedAt: null } });
      await scoped.user.update({ where: { id: admin.id }, data: { email: adminEmail } });
      invited = await sendInvite(
        scoped,
        mailer,
        frontendOrigin,
        { firmId: id },
        { email: adminEmail, role: "ADMIN" },
      ).then(
        () => true,
        () => false,
      );
    }
  }

  if (Object.keys(change).length) await db.system.firm.update({ where: { id }, data: change });
  // Suspended firms are refused at login, on every request and on their upload links.
  if (change.status === "SUSPENDED") {
    await db.system.session.updateMany({
      where: { firmId: id, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  }
  await db.forFirm({ firmId: id }).auditLog.create({
    data: {
      firmId: id,
      action: "PLATFORM_FIRM_CHANGED",
      target: [change.status, change.plan, change.name && "renamed", adminEmail && "admin email"]
        .filter(Boolean)
        .join(" "),
    },
  });
  return { invited };
}

export async function resendInvite({ db, mailer, frontendOrigin }: PlatformDeps, id: string) {
  await findFirm(db, id);
  const scoped = db.forFirm({ firmId: id });
  const admin = await scoped.user.findFirst({ where: { role: "ADMIN", status: "INVITED" } });
  if (!admin) throw new HttpError(409, "NOT_PENDING", "The admin has already joined.");
  await sendInvite(
    scoped,
    mailer,
    frontendOrigin,
    { firmId: id },
    { email: admin.email, role: "ADMIN" },
  ).catch(() => {
    // The provider's reason is on the Health tab. Without a verified sending domain,
    // Resend only delivers to its own account owner.
    throw new HttpError(
      502,
      "EMAIL_FAILED",
      "The invite email could not be sent. Check the Health tab for the reason. Until a sending domain is verified, mail only reaches the mail provider's account owner.",
    );
  });
}
