import type { Prisma } from "@prisma/client";
import type { Ctx } from "../../lib/ctx.js";
import { firmCipher, panHash } from "../../lib/crypto.js";
import type { Db } from "../../lib/db.js";
import { HttpError } from "../../lib/errors.js";
import type { Events } from "../../lib/events.js";
import { offset } from "../../lib/pagination.js";
import { PAN, type ClientList, type CreateClient, type UpdateClient } from "./schema.js";

export type ClientDeps = { db: Db; events: Events; masterKey: Buffer; panHmacKey: Buffer };

const OPEN = { notIn: ["FILED" as const, "CLOSED" as const] };
const notFound = () => new HttpError(404, "NOT_FOUND", "Client not found.");
const mask = (pan: string) => `${pan.slice(0, 5)}****${pan.slice(-1)}`;

/** Staff see only the projects they are on, and only the clients of those projects. */
const ownProjects = (ctx: Ctx): Prisma.ProjectWhereInput =>
  ctx.role === "STAFF"
    ? { deletedAt: null, projectAssignee_project: { some: { userId: ctx.userId } } }
    : { deletedAt: null };
export const visibleClients = (ctx: Ctx): Prisma.ClientWhereInput => ({
  deletedAt: null,
  ...(ctx.role === "STAFF" && { project_client: { some: ownProjects(ctx) } }),
});

async function cipherFor({ db, masterKey }: ClientDeps, ctx: Ctx) {
  return firmCipher(masterKey, await db.forFirm(ctx).firm.findFirstOrThrow());
}

async function findVisible(deps: ClientDeps, ctx: Ctx, id: string) {
  const client = await deps.db.forFirm(ctx).client.findFirst({
    where: { AND: [visibleClients(ctx), { id }] },
    include: { assignedManager: { select: { id: true, name: true } } },
  });
  if (!client) throw notFound();
  return client;
}

async function checkManager(deps: ClientDeps, ctx: Ctx, id: string) {
  const found = await deps.db.forFirm(ctx).user.count({
    where: { id, status: "ACTIVE", role: { in: ["ADMIN", "MANAGER"] } },
  });
  if (!found) {
    const message = "Choose an active manager";
    throw new HttpError(400, "VALIDATION", message, { assignedManagerId: message });
  }
}

export async function listClients(deps: ClientDeps, ctx: Ctx, query: ClientList) {
  const scoped = deps.db.forFirm(ctx);
  const filters: Prisma.ClientWhereInput[] = [visibleClients(ctx)];
  if (query.type) filters.push({ type: query.type });
  if (query.status) filters.push({ status: query.status });
  if (query.managerId) filters.push({ assignedManagerId: query.managerId });
  if (query.q) {
    const contains = { contains: query.q, mode: "insensitive" as const };
    const any: Prisma.ClientWhereInput[] = [{ name: contains }, { phone: contains }];
    // PAN is encrypted, so it can only be matched whole, through its keyed hash.
    const pan = query.q.toUpperCase();
    if (PAN.test(pan)) any.push({ panHash: panHash(pan, ctx.firmId, deps.panHmacKey) });
    filters.push({ OR: any });
  }
  const where = { AND: filters };
  const { field, direction } = query.sort;
  const first: Prisma.ClientOrderByWithRelationInput =
    field === "manager"
      ? { assignedManager: { name: direction } }
      : field === "lastActivityAt"
        ? { lastActivityAt: { sort: direction, nulls: "last" } }
        : { [field]: direction };

  const [rows, total] = await Promise.all([
    scoped.client.findMany({
      where,
      orderBy: [first, { id: "asc" }],
      ...offset(query),
      include: {
        assignedManager: { select: { name: true } },
        _count: { select: { project_client: { where: { ...ownProjects(ctx), status: OPEN } } } },
      },
    }),
    scoped.client.count({ where }),
  ]);
  const cipher = await cipherFor(deps, ctx);
  return {
    total,
    rows: rows.map((c) => ({
      id: c.id,
      name: c.name,
      type: c.type,
      status: c.status,
      pan: c.panEnc ? mask(cipher.decrypt(c.panEnc, "client.pan")) : null,
      phone: c.phone,
      manager: c.assignedManager?.name ?? null,
      openProjects: c._count.project_client,
      lastActivityAt: c.lastActivityAt,
    })),
  };
}

export async function getClient(deps: ClientDeps, ctx: Ctx, id: string) {
  const c = await findVisible(deps, ctx, id);
  const cipher = await cipherFor(deps, ctx);
  const upcoming = await deps.db.forFirm(ctx).project.findMany({
    where: { AND: [ownProjects(ctx), { clientId: id, status: OPEN, dueDate: { not: null } }] },
    orderBy: { dueDate: "asc" },
    take: 5,
    select: { id: true, title: true, dueDate: true },
  });
  return {
    id: c.id,
    name: c.name,
    type: c.type,
    status: c.status,
    pan: c.panEnc ? mask(cipher.decrypt(c.panEnc, "client.pan")) : null,
    gstin: c.gstinEnc ? cipher.decrypt(c.gstinEnc, "client.gstin") : "",
    email: c.email ?? "",
    phone: c.phone ?? "",
    address: c.address ?? "",
    state: c.state ?? "",
    notes: c.notes ?? "",
    contactPerson: c.contactPerson ?? "",
    altPhone: c.altPhone ?? "",
    city: c.city ?? "",
    pincode: c.pincode ?? "",
    dateOfBirth: c.dateOfBirth ? c.dateOfBirth.toISOString().slice(0, 10) : "",
    tan: c.tan ?? "",
    cin: c.cin ?? "",
    aadhaar: c.aadhaarLast ? `XXXX XXXX ${c.aadhaarLast}` : null,
    manager: c.assignedManager,
    keyDates: upcoming.map((p) => ({ projectId: p.id, title: p.title, dueDate: p.dueDate })),
  };
}

/** Turns form values into columns; encrypts PAN and GSTIN. */
function columns(
  deps: ClientDeps,
  ctx: Ctx,
  cipher: Awaited<ReturnType<typeof cipherFor>>,
  input: UpdateClient,
) {
  const {
    pan,
    gstin,
    email,
    phone,
    address,
    state,
    notes,
    assignedManagerId,
    contactPerson,
    altPhone,
    city,
    pincode,
    dateOfBirth,
    tan,
    cin,
    aadhaar,
    ...rest
  } = input;
  const orNull = (v: string | undefined) => (v === undefined ? undefined : v || null);
  return {
    ...rest,
    email: orNull(email),
    phone: orNull(phone),
    address: orNull(address),
    state: orNull(state),
    notes: orNull(notes),
    assignedManagerId: orNull(assignedManagerId),
    contactPerson: orNull(contactPerson),
    altPhone: orNull(altPhone),
    city: orNull(city),
    pincode: orNull(pincode),
    tan: orNull(tan),
    cin: orNull(cin),
    dateOfBirth: dateOfBirth === undefined ? undefined : dateOfBirth ? new Date(dateOfBirth) : null,
    // Aadhaar is stored whole but encrypted; the keyed hash only finds an exact number.
    ...(aadhaar !== undefined && {
      aadhaarEnc: aadhaar ? cipher.encrypt(aadhaar, "client.aadhaar") : null,
      aadhaarHash: aadhaar ? panHash(`aadhaar:${aadhaar}`, ctx.firmId, deps.panHmacKey) : null,
      aadhaarLast: aadhaar ? aadhaar.slice(-4) : null,
    }),
    gstinEnc:
      gstin === undefined ? undefined : gstin ? cipher.encrypt(gstin, "client.gstin") : null,
    ...(pan && {
      panEnc: cipher.encrypt(pan, "client.pan"),
      panHash: panHash(pan, ctx.firmId, deps.panHmacKey),
      panLast: pan.slice(-1),
    }),
  };
}

async function checkDuplicate(deps: ClientDeps, ctx: Ctx, pan: string, except?: string) {
  const existing = await deps.db.forFirm(ctx).client.findFirst({
    where: { panHash: panHash(pan, ctx.firmId, deps.panHmacKey), NOT: { id: except ?? undefined } },
    select: { id: true },
  });
  if (existing) {
    const message = "A client with this PAN already exists";
    throw new HttpError(409, "DUPLICATE_PAN", message, { pan: message, existingId: existing.id });
  }
}

export async function addClient(deps: ClientDeps, ctx: Ctx, input: CreateClient) {
  if (input.assignedManagerId) await checkManager(deps, ctx, input.assignedManagerId);
  await checkDuplicate(deps, ctx, input.pan);
  const cipher = await cipherFor(deps, ctx);
  const client = await deps.db.forFirm(ctx).client.create({
    data: {
      ...columns(deps, ctx, cipher, input),
      name: input.name,
      type: input.type,
      firmId: ctx.firmId,
    },
  });
  await deps.events.emit(ctx, { action: "CLIENT_CREATED", clientId: client.id });
  return { id: client.id };
}

export async function editClient(deps: ClientDeps, ctx: Ctx, id: string, input: UpdateClient) {
  await findVisible(deps, ctx, id);
  if (input.assignedManagerId) await checkManager(deps, ctx, input.assignedManagerId);
  if (input.pan) await checkDuplicate(deps, ctx, input.pan, id);
  const cipher = await cipherFor(deps, ctx);
  await deps.db
    .forFirm(ctx)
    .client.update({ where: { id }, data: columns(deps, ctx, cipher, input) });
  await deps.events.emit(ctx, { action: "CLIENT_UPDATED", clientId: id });
}

export async function revealPan(deps: ClientDeps, ctx: Ctx, id: string, ip: string | undefined) {
  const client = await findVisible(deps, ctx, id);
  if (!client.panEnc) throw new HttpError(404, "NOT_FOUND", "This client has no PAN.");
  await deps.db.forFirm(ctx).auditLog.create({
    data: { firmId: ctx.firmId, userId: ctx.userId, action: "PAN_REVEAL", target: id, ip },
  });
  return { pan: (await cipherFor(deps, ctx)).decrypt(client.panEnc, "client.pan") };
}

export async function revealAadhaar(
  deps: ClientDeps,
  ctx: Ctx,
  id: string,
  ip: string | undefined,
) {
  const client = await findVisible(deps, ctx, id);
  if (!client.aadhaarEnc)
    throw new HttpError(404, "NOT_FOUND", "This client has no Aadhaar number.");
  await deps.db.forFirm(ctx).auditLog.create({
    data: { firmId: ctx.firmId, userId: ctx.userId, action: "AADHAAR_REVEAL", target: id, ip },
  });
  const aadhaar = (await cipherFor(deps, ctx)).decrypt(client.aadhaarEnc, "client.aadhaar");
  return { aadhaar: aadhaar.replace(/(\d{4})(\d{4})(\d{4})/, "$1 $2 $3") };
}

export async function assignManager(deps: ClientDeps, ctx: Ctx, ids: string[], managerId: string) {
  await checkManager(deps, ctx, managerId);
  const { count } = await deps.db.forFirm(ctx).client.updateMany({
    where: { id: { in: ids }, deletedAt: null },
    data: { assignedManagerId: managerId },
  });
  for (const clientId of ids.slice(0, count)) {
    await deps.events.emit(ctx, { action: "CLIENT_UPDATED", clientId });
  }
  return { updated: count };
}

// A leading =, +, - or @ would run as a formula in a spreadsheet.
const cell = (value: string) =>
  `"${(/^[=+\-@\t\r]/.test(value) ? `'${value}` : value).replaceAll('"', '""')}"`;

/** PAN stays masked, so the export does not get around the logged reveal. */
export async function exportClients(deps: ClientDeps, ctx: Ctx, ids: string[] | undefined) {
  const rows = await deps.db.forFirm(ctx).client.findMany({
    where: { deletedAt: null, ...(ids && { id: { in: ids } }) },
    orderBy: { name: "asc" },
    take: 5000,
    include: { assignedManager: { select: { name: true } } },
  });
  const cipher = await cipherFor(deps, ctx);
  await deps.db.forFirm(ctx).auditLog.create({
    data: {
      firmId: ctx.firmId,
      userId: ctx.userId,
      action: "CLIENT_EXPORT",
      target: String(rows.length),
    },
  });
  const lines = rows.map((c) =>
    [
      c.name,
      c.type,
      c.panEnc ? mask(cipher.decrypt(c.panEnc, "client.pan")) : "",
      c.email ?? "",
      c.phone ?? "",
      c.state ?? "",
      c.status,
      c.assignedManager?.name ?? "",
    ]
      .map(cell)
      .join(","),
  );
  return ["Name,Type,PAN,Email,Phone,State,Status,Manager", ...lines].join("\r\n");
}

export async function listNotes(deps: ClientDeps, ctx: Ctx, id: string) {
  await findVisible(deps, ctx, id);
  const notes = await deps.db.forFirm(ctx).clientNote.findMany({
    where: { clientId: id },
    orderBy: { createdAt: "desc" },
    take: 100,
    include: { author: { select: { name: true } } },
  });
  return notes.map((n) => ({ id: n.id, body: n.body, author: n.author.name, at: n.createdAt }));
}

export async function addNote(deps: ClientDeps, ctx: Ctx, id: string, body: string) {
  await findVisible(deps, ctx, id);
  await deps.db.forFirm(ctx).clientNote.create({
    data: { firmId: ctx.firmId, clientId: id, authorId: ctx.userId, body },
  });
  await deps.events.emit(ctx, { action: "CLIENT_NOTE_ADDED", clientId: id });
}

export async function listDocuments(deps: ClientDeps, ctx: Ctx, id: string, q: string | undefined) {
  await findVisible(deps, ctx, id);
  const docs = await deps.db.forFirm(ctx).document.findMany({
    where: {
      deletedAt: null,
      project: { AND: [ownProjects(ctx), { clientId: id }] },
      ...(q && { originalName: { contains: q, mode: "insensitive" } }),
    },
    orderBy: { createdAt: "desc" },
    take: 200,
    include: { project: { select: { title: true, fy: true } } },
  });
  return docs.map((d) => ({
    id: d.id,
    name: d.originalName,
    project: d.project.title,
    fy: d.project.fy,
    status: d.status,
    at: d.createdAt,
  }));
}
