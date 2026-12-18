import { z } from "zod";
import type { Ctx } from "../../lib/ctx.js";
import type { Db } from "../../lib/db.js";
import { HttpError } from "../../lib/errors.js";
import { DEFAULT_HOURS, hoursOf } from "../attendance/index.js";
import { SERVICE_KEYS } from "../firm/index.js";
import type { DomainProvider } from "./domains.js";

export type SettingsDeps = { db: Db; domains: DomainProvider | null };

const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use a time like 09:30");
const toMinutes = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3));

export const workingHoursInput = z
  .object({
    start: hhmm,
    end: hhmm,
    lateAfter: hhmm,
    halfDayMinutes: z.coerce
      .number()
      .int()
      .min(30, "At least 30 minutes")
      .max(480, "At most 8 hours"),
    idleMinutes: z.coerce.number().int().min(5, "At least 5 minutes").max(60, "At most 60 minutes"),
  })
  .refine((v) => toMinutes(v.end) > toMinutes(v.start), {
    path: ["end"],
    message: "End must be after start",
  })
  .refine((v) => toMinutes(v.lateAfter) >= toMinutes(v.start), {
    path: ["lateAfter"],
    message: "Late time cannot be before start",
  });

export const securityInput = z.object({
  sessionHours: z.coerce.number().int().min(1, "At least 1 hour").max(24, "At most 24 hours"),
  idleMinutes: z.coerce
    .number()
    .int()
    .min(10, "At least 10 minutes")
    .max(120, "At most 120 minutes"),
  requirePin: z.boolean(),
});
export const localisationInput = z.object({
  fyStartMonth: z.coerce.number().int().min(1).max(12),
});
export const servicesInput = z.object({
  services: z.array(z.enum(SERVICE_KEYS)).min(1, "Keep at least one service on"),
});
export const domainInput = z.object({
  emailDomain: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^(?=.{4,100}$)([a-z0-9-]+\.)+[a-z]{2,}$/, "Enter a domain like sharmaca.in"),
});

type Stored = {
  security?: { sessionHours?: number; idleMinutes?: number; requirePin?: boolean };
  localisation?: { fyStartMonth?: number };
  emailDomainId?: string;
  emailDomainRecords?: unknown;
};

async function readSettings(db: Db, ctx: Ctx) {
  const firm = await db.forFirm(ctx).firm.findFirstOrThrow({
    select: {
      settings: true,
      workingHours: true,
      enabledServices: true,
      plan: true,
      currency: true,
      locale: true,
      emailDomain: true,
      emailDomainStatus: true,
    },
  });
  return { firm, stored: (firm.settings ?? {}) as Stored };
}
async function writeSettings(db: Db, ctx: Ctx, stored: Stored, action: string) {
  const scoped = db.forFirm(ctx);
  await scoped.firm.update({ where: { id: ctx.firmId }, data: { settings: stored } });
  await scoped.auditLog.create({ data: { firmId: ctx.firmId, userId: ctx.userId, action } });
}

/** Everything the Settings tabs show, except the firm details (owned by the firm module). */
export async function getSettings(db: Db, ctx: Ctx) {
  const { firm, stored } = await readSettings(db, ctx);
  const seats = await db
    .forFirm(ctx)
    .user.count({ where: { status: { in: ["ACTIVE", "INVITED"] } } });
  return {
    workingHours: hoursOf(firm.workingHours),
    defaultHours: DEFAULT_HOURS,
    services: ((firm.enabledServices as string[] | null) ?? []).filter((s) =>
      (SERVICE_KEYS as readonly string[]).includes(s),
    ),
    localisation: {
      currency: firm.currency,
      language: "English (India)",
      dateFormat: "DD/MM/YYYY",
      fyStartMonth: stored.localisation?.fyStartMonth ?? 4,
    },
    security: {
      sessionHours: stored.security?.sessionHours ?? 12,
      idleMinutes: stored.security?.idleMinutes ?? 30,
      requirePin: stored.security?.requirePin ?? false,
    },
    emailDomain: {
      domain: firm.emailDomain ?? "",
      status: firm.emailDomainStatus,
      records: (stored.emailDomainRecords as unknown[] | undefined) ?? [],
    },
    billing: { plan: firm.plan, seatsUsed: seats },
  };
}

/** Any signed-in role: the few settings the screens must obey. */
export async function preferences(db: Db, ctx: Ctx) {
  const { stored } = await readSettings(db, ctx);
  return {
    requirePin: stored.security?.requirePin ?? false,
    fyStartMonth: stored.localisation?.fyStartMonth ?? 4,
  };
}

export async function setWorkingHours(db: Db, ctx: Ctx, input: z.output<typeof workingHoursInput>) {
  const scoped = db.forFirm(ctx);
  await scoped.firm.update({ where: { id: ctx.firmId }, data: { workingHours: input } });
  await scoped.auditLog.create({
    data: { firmId: ctx.firmId, userId: ctx.userId, action: "SETTINGS_HOURS" },
  });
}

export async function setSecurity(db: Db, ctx: Ctx, input: z.output<typeof securityInput>) {
  const { stored } = await readSettings(db, ctx);
  await writeSettings(db, ctx, { ...stored, security: input }, "SETTINGS_SECURITY");
}

export async function setLocalisation(db: Db, ctx: Ctx, input: z.output<typeof localisationInput>) {
  const { stored } = await readSettings(db, ctx);
  await writeSettings(db, ctx, { ...stored, localisation: input }, "SETTINGS_LOCALISATION");
}

export async function setServices(db: Db, ctx: Ctx, input: z.output<typeof servicesInput>) {
  const scoped = db.forFirm(ctx);
  await scoped.firm.update({
    where: { id: ctx.firmId },
    data: { enabledServices: input.services },
  });
  await scoped.auditLog.create({
    data: { firmId: ctx.firmId, userId: ctx.userId, action: "SETTINGS_SERVICES" },
  });
}

const unavailable = () =>
  new HttpError(503, "DOMAIN_CHECK_OFF", "Domain checking is not set up on this server yet.");

/** Adds the domain at the mail provider and keeps the DNS records to show. */
export async function setDomain(
  { db, domains }: SettingsDeps,
  ctx: Ctx,
  input: z.output<typeof domainInput>,
) {
  if (!domains) throw unavailable();
  const info = await domains.create(input.emailDomain).catch(() => {
    throw new HttpError(
      502,
      "DOMAIN_PROVIDER",
      "The mail provider did not accept this domain. Check it and try again.",
    );
  });
  const { stored } = await readSettings(db, ctx);
  await db.forFirm(ctx).firm.update({
    where: { id: ctx.firmId },
    data: {
      emailDomain: input.emailDomain,
      emailDomainStatus: info.verified ? "VERIFIED" : "NOT_VERIFIED",
    },
  });
  await writeSettings(
    db,
    ctx,
    { ...stored, emailDomainId: info.id, emailDomainRecords: info.records },
    "SETTINGS_DOMAIN",
  );
}

export async function checkDomain({ db, domains }: SettingsDeps, ctx: Ctx) {
  if (!domains) throw unavailable();
  const { stored } = await readSettings(db, ctx);
  if (!stored.emailDomainId) throw new HttpError(409, "NO_DOMAIN", "Add a domain first.");
  const info = await domains.check(stored.emailDomainId).catch(() => {
    throw new HttpError(
      502,
      "DOMAIN_PROVIDER",
      "Could not reach the mail provider. Try again in a minute.",
    );
  });
  await db.forFirm(ctx).firm.update({
    where: { id: ctx.firmId },
    data: { emailDomainStatus: info.verified ? "VERIFIED" : "NOT_VERIFIED" },
  });
  await writeSettings(
    db,
    ctx,
    { ...stored, emailDomainRecords: info.records },
    "SETTINGS_DOMAIN_CHECK",
  );
  return { verified: info.verified };
}

export async function auditLog(db: Db, ctx: Ctx, page: number, pageSize: number) {
  const scoped = db.forFirm(ctx);
  const [rows, total] = await Promise.all([
    scoped.auditLog.findMany({
      orderBy: [{ at: "desc" }, { id: "desc" }],
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
    scoped.auditLog.count(),
  ]);
  const ids = [...new Set(rows.flatMap((r) => (r.userId ? [r.userId] : [])))];
  const users = await scoped.user.findMany({
    where: { id: { in: ids } },
    select: { id: true, name: true },
  });
  const names = new Map(users.map((u) => [u.id, u.name]));
  return {
    rows: rows.map((r) => ({
      id: r.id,
      at: r.at,
      action: r.action,
      target: r.target,
      ip: r.ip,
      userName: r.userId ? (names.get(r.userId) ?? null) : null,
    })),
    total,
  };
}
