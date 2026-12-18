import type { Prisma } from "@prisma/client";
import type { Ctx } from "../../lib/ctx.js";
import { firmCipher, newToken, panHash, tokenHash } from "../../lib/crypto.js";
import { addDays, DAY_MS, isoDate, todayIst } from "../../lib/dates.js";
import type { Db } from "../../lib/db.js";
import { HttpError } from "../../lib/errors.js";
import type { Events } from "../../lib/events.js";
import { offset } from "../../lib/pagination.js";
import type { CreateProject, ProjectList, UpdateProject } from "./schema.js";

export type ProjectDeps = { db: Db; events: Events; masterKey: Buffer; panHmacKey: Buffer };

const PAN = /^[A-Z]{5}\d{4}[A-Z]$/;

export const OPEN_STATUS = { notIn: ["FILED" as const, "CLOSED" as const] };
const LINK_DAYS = 30;

const notFound = () => new HttpError(404, "NOT_FOUND", "Project not found.");
const invalid = (field: string, message: string) =>
  new HttpError(400, "VALIDATION", message, { [field]: message });

const mine = (userId: string): Prisma.ProjectWhereInput => ({
  OR: [{ assignedManagerId: userId }, { projectAssignee_project: { some: { userId } } }],
});
/** Staff see only the projects they are assigned to. */
export const visibleProjects = (ctx: Ctx): Prisma.ProjectWhereInput => ({
  deletedAt: null,
  ...(ctx.role === "STAFF" && { projectAssignee_project: { some: { userId: ctx.userId } } }),
});

export const projectInclude = {
  client: { select: { id: true, name: true } },
  template: { select: { name: true } },
  assignedManager: { select: { id: true, name: true } },
  projectAssignee_project: { select: { user: { select: { id: true, name: true } } } },
  projectNode_project: { select: { status: true } },
} satisfies Prisma.ProjectInclude;

type Row = Prisma.ProjectGetPayload<{ include: typeof projectInclude }>;

export function toProject(p: Row, today = todayIst()) {
  const counted = p.projectNode_project.filter((n) => n.status !== "NOT_APPLICABLE");
  const open = p.status !== "FILED" && p.status !== "CLOSED";
  return {
    id: p.id,
    title: p.title,
    client: p.client,
    serviceKey: p.serviceKey,
    service: p.template?.name ?? p.serviceKey,
    fy: p.fy,
    status: p.status,
    dueDate: isoDate(p.dueDate),
    progress: { done: counted.filter((n) => n.status === "DONE").length, total: counted.length },
    manager: p.assignedManager,
    staff: p.projectAssignee_project.map((a) => a.user),
    overdueDays:
      open && p.dueDate && p.dueDate < today
        ? Math.round((today.getTime() - p.dueDate.getTime()) / DAY_MS)
        : 0,
  };
}

export async function listProjects(deps: ProjectDeps, ctx: Ctx, query: ProjectList) {
  const scoped = deps.db.forFirm(ctx);
  const today = todayIst();
  const filters: Prisma.ProjectWhereInput[] = [visibleProjects(ctx)];
  if (query.quick === "mine") filters.push(mine(ctx.userId));
  if (query.quick === "week")
    filters.push({ status: OPEN_STATUS, dueDate: { gte: today, lte: addDays(today, 7) } });
  if (query.quick === "overdue") filters.push({ status: OPEN_STATUS, dueDate: { lt: today } });
  if (query.quick === "waiting") filters.push({ status: "COLLECTING_DOCS" });
  if (query.service) filters.push({ serviceKey: query.service });
  if (query.fy) filters.push({ fy: query.fy });
  if (query.status) filters.push({ status: query.status });
  if (query.clientId) filters.push({ clientId: query.clientId });
  if (query.assigneeId)
    filters.push(mine(query.assigneeId === "me" ? ctx.userId : query.assigneeId));
  if (query.dueFrom) filters.push({ dueDate: { gte: new Date(query.dueFrom) } });
  if (query.dueTo) filters.push({ dueDate: { lte: new Date(query.dueTo) } });
  if (query.q) {
    const contains = { contains: query.q, mode: "insensitive" as const };
    const any: Prisma.ProjectWhereInput[] = [
      { title: contains },
      { client: { name: contains } },
      { client: { phone: contains } },
    ];
    // PAN is encrypted, so it can only be matched whole, through its keyed hash.
    const pan = query.q.toUpperCase();
    if (PAN.test(pan)) any.push({ client: { panHash: panHash(pan, ctx.firmId, deps.panHmacKey) } });
    filters.push({ OR: any });
  }
  const where = { AND: filters };
  const { field, direction } = query.sort;
  const first: Prisma.ProjectOrderByWithRelationInput =
    field === "client"
      ? { client: { name: direction } }
      : field === "service"
        ? { serviceKey: direction }
        : field === "dueDate"
          ? { dueDate: { sort: direction, nulls: "last" } }
          : { [field]: direction };

  const [rows, total] = await Promise.all([
    scoped.project.findMany({
      where,
      orderBy: [first, { id: "asc" }],
      ...offset(query),
      relationLoadStrategy: "join",
      include: projectInclude,
    }),
    scoped.project.count({ where }),
  ]);
  // The fee is one more decrypt per row, and only for the admin.
  const cipher =
    ctx.role === "ADMIN" && rows.some((p) => p.feeEnc)
      ? firmCipher(deps.masterKey, await scoped.firm.findFirstOrThrow())
      : null;
  return {
    rows: rows.map((p) => ({
      ...toProject(p, today),
      ...(ctx.role === "ADMIN" && {
        fee: p.feeEnc && cipher ? Number(cipher.decrypt(p.feeEnc, "project.fee")) / 100 : null,
      }),
    })),
    total,
  };
}

/** The row itself, under the same visibility rule. Other modules check access with this. */
export async function findProject(db: Db, ctx: Ctx, id: string) {
  const project = await db.forFirm(ctx).project.findFirst({
    where: { AND: [visibleProjects(ctx), { id }] },
    include: { client: { select: { id: true, name: true, email: true } } },
  });
  if (!project) throw notFound();
  return project;
}

const toPaise = (rupees: number) => String(Math.round(rupees * 100));

const adminOnly = () => new HttpError(403, "FORBIDDEN", "Only an admin can see or set the fee.");

/** The agreed fee. Only the firm admin sees it: managers and staff never get it. */
async function feeOf(deps: ProjectDeps, ctx: Ctx, feeEnc: string | null) {
  if (ctx.role !== "ADMIN" || !feeEnc) return null;
  const firm = await deps.db.forFirm(ctx).firm.findFirstOrThrow();
  return Number(firmCipher(deps.masterKey, firm).decrypt(feeEnc, "project.fee")) / 100;
}

export async function getProject(deps: ProjectDeps, ctx: Ctx, id: string) {
  const project = await deps.db.forFirm(ctx).project.findFirst({
    where: { AND: [visibleProjects(ctx), { id }] },
    relationLoadStrategy: "join",
    include: projectInclude,
  });
  if (!project) throw notFound();
  return { ...toProject(project), fee: await feeOf(deps, ctx, project.feeEnc) };
}

async function checkPeople(deps: ProjectDeps, ctx: Ctx, managerId?: string, staffIds?: string[]) {
  const users = deps.db.forFirm(ctx).user;
  if (managerId) {
    const ok = await users.count({
      where: { id: managerId, status: "ACTIVE", role: { in: ["ADMIN", "MANAGER"] } },
    });
    if (!ok) throw invalid("managerId", "Choose an active manager");
  }
  if (staffIds?.length) {
    const found = await users.count({ where: { id: { in: staffIds }, status: "ACTIVE" } });
    if (found !== new Set(staffIds).size) throw invalid("staffIds", "Choose active team members");
  }
}

/** Template for a service: the one for that year, otherwise the latest one. */
export async function findTemplate(deps: ProjectDeps, ctx: Ctx, key: string, fy?: string) {
  const templates = deps.db.forFirm(ctx).workflowTemplate;
  const orderBy = [{ fy: "desc" as const }, { version: "desc" as const }];
  return (
    (fy && (await templates.findFirst({ where: { key, fy }, orderBy }))) ||
    (await templates.findFirst({ where: { key }, orderBy }))
  );
}

export async function enabledServices(deps: ProjectDeps, ctx: Ctx) {
  const firm = await deps.db.forFirm(ctx).firm.findFirstOrThrow();
  return (firm.enabledServices as string[] | null) ?? [];
}

export async function createProject(deps: ProjectDeps, ctx: Ctx, input: CreateProject) {
  if (input.fee !== "" && ctx.role !== "ADMIN") throw adminOnly();
  const scoped = deps.db.forFirm(ctx);
  const client = await scoped.client.findFirst({ where: { id: input.clientId, deletedAt: null } });
  if (!client) throw invalid("clientId", "Choose a client");
  if (!(await enabledServices(deps, ctx)).includes(input.serviceKey)) {
    throw invalid("serviceKey", "Your firm does not offer this service");
  }
  const template = await findTemplate(deps, ctx, input.serviceKey, input.fy);
  if (!template) throw invalid("serviceKey", "No checklist template for this service yet");
  await checkPeople(deps, ctx, input.managerId, input.staffIds);

  const nodes = template.nodes as { key: string }[];
  const firm = await scoped.firm.findFirstOrThrow();
  // Created now, sent later from the upload link screen (PRD S16). Stored per PLAN D1.
  const token = newToken();
  const tokenEnc = firmCipher(deps.masterKey, firm).encrypt(token, "upload_link.token");

  const project = await scoped.$transaction(async (tx) => {
    const row = await tx.project.create({
      data: {
        firmId: ctx.firmId,
        clientId: client.id,
        serviceKey: input.serviceKey,
        fy: input.fy,
        title: input.title,
        dueDate: input.dueDate ? new Date(input.dueDate) : null,
        assignedManagerId: input.managerId || null,
        feeEnc:
          input.fee === ""
            ? null
            : firmCipher(deps.masterKey, firm).encrypt(toPaise(input.fee), "project.fee"),
        templateId: template.id,
      },
    });
    await tx.projectNode.createMany({
      data: nodes.map((n) => ({ firmId: ctx.firmId, projectId: row.id, templateNodeKey: n.key })),
    });
    await tx.projectAssignee.createMany({
      data: [...new Set(input.staffIds)].map((userId) => ({
        firmId: ctx.firmId,
        projectId: row.id,
        userId,
      })),
    });
    await tx.uploadLink.create({
      data: {
        firmId: ctx.firmId,
        projectId: row.id,
        tokenHash: tokenHash(token),
        tokenEnc,
        expiresAt: addDays(new Date(), LINK_DAYS),
      },
    });
    return row;
  });
  await deps.events.emit(ctx, {
    action: "PROJECT_CREATED",
    clientId: client.id,
    projectId: project.id,
    meta: { title: project.title },
  });
  return { id: project.id };
}

export async function updateProject(deps: ProjectDeps, ctx: Ctx, id: string, input: UpdateProject) {
  if (input.fee !== undefined && ctx.role !== "ADMIN") throw adminOnly();
  const before = await getProject(deps, ctx, id);
  await checkPeople(deps, ctx, input.managerId, input.staffIds);
  const { dueDate, managerId, staffIds, fee, ...rest } = input;
  const firm = fee === undefined ? null : await deps.db.forFirm(ctx).firm.findFirstOrThrow();
  await deps.db.forFirm(ctx).$transaction(async (tx) => {
    await tx.project.update({
      where: { id },
      data: {
        ...rest,
        ...(fee !== undefined && {
          feeEnc:
            fee === ""
              ? null
              : firmCipher(deps.masterKey, firm!).encrypt(toPaise(fee), "project.fee"),
        }),
        dueDate: dueDate === undefined ? undefined : dueDate ? new Date(dueDate) : null,
        assignedManagerId: managerId === undefined ? undefined : managerId || null,
      },
    });
    if (staffIds) {
      await tx.projectAssignee.deleteMany({ where: { projectId: id } });
      await tx.projectAssignee.createMany({
        data: [...new Set(staffIds)].map((userId) => ({
          firmId: ctx.firmId,
          projectId: id,
          userId,
        })),
      });
    }
  });
  const moved = input.status && input.status !== before.status;
  await deps.events.emit(ctx, {
    action: moved ? "PROJECT_STATUS" : "PROJECT_UPDATED",
    projectId: id,
    meta: { title: input.title ?? before.title, ...(moved && { status: input.status! }) },
  });
}

export async function listTemplates(deps: ProjectDeps, ctx: Ctx) {
  const keys = await enabledServices(deps, ctx);
  const templates = await Promise.all(keys.map((key) => findTemplate(deps, ctx, key)));
  return templates.flatMap((t) =>
    t ? [{ key: t.key, name: t.name, fy: t.fy, statutoryDue: isoDate(t.statutoryDue) }] : [],
  );
}

export async function getTemplate(deps: ProjectDeps, ctx: Ctx, key: string, fy?: string) {
  const t = await findTemplate(deps, ctx, key, fy);
  if (!t) throw new HttpError(404, "NOT_FOUND", "Template not found.");
  return {
    key: t.key,
    name: t.name,
    fy: t.fy,
    statutoryDue: isoDate(t.statutoryDue),
    verified: Boolean(t.verifiedAt),
    nodes: t.nodes,
    edges: t.edges,
  };
}
