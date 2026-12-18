import type { Ctx } from "../../lib/ctx.js";
import type { Db } from "../../lib/db.js";
import type { ActivityEvent, Actor } from "../../lib/events.js";

export async function record(db: Db, ctx: Actor, event: ActivityEvent) {
  const scoped = db.forFirm(ctx);
  const { action, projectId, meta } = event;
  let { clientId } = event;
  if (!clientId && projectId) {
    clientId = (await scoped.project.findUnique({ where: { id: projectId } }))?.clientId;
  }
  await scoped.activityLog.create({
    data: { firmId: ctx.firmId, userId: ctx.userId, action, clientId, projectId, meta },
  });
  if (clientId) {
    await scoped.client.updateMany({
      where: { id: clientId },
      data: { lastActivityAt: new Date() },
    });
  }
}

export async function recentActivity(
  db: Db,
  ctx: Ctx,
  take: number,
  where: { projectId?: string; meta?: { path: string[]; equals: string } } = {},
) {
  const scoped = db.forFirm(ctx);
  const rows = await scoped.activityLog.findMany({
    where,
    orderBy: [{ at: "desc" }, { id: "desc" }],
    take,
    include: { user: { select: { name: true } } },
  });
  // One query for all client names, not one per line.
  const ids = [...new Set(rows.flatMap((r) => (r.clientId ? [r.clientId] : [])))];
  const clients = await scoped.client.findMany({
    where: { id: { in: ids } },
    select: { id: true, name: true },
  });
  const names = new Map(clients.map((c) => [c.id, c.name]));
  return rows.map((r) => ({
    id: r.id,
    at: r.at,
    action: r.action,
    userName: r.user?.name ?? "Client",
    clientName: r.clientId ? (names.get(r.clientId) ?? null) : null,
    meta: (r.meta ?? {}) as Record<string, string | number>,
  }));
}

const IST_MS = 5.5 * 3_600_000;
const startOf = (iso: string) => new Date(new Date(`${iso}T00:00:00.000Z`).getTime() - IST_MS);
const csvCell = (v: string) =>
  /^[=+\-@\t\r]/.test(v) || /[",\n]/.test(v)
    ? `"${(/^[=+\-@\t\r]/.test(v) ? `'${v}` : v).replace(/"/g, '""')}"`
    : v;

export type ActivityQuery = {
  page: number;
  pageSize: number;
  from: string;
  to: string;
  userId?: string;
  clientId?: string;
  action?: string;
};

function filter(q: Pick<ActivityQuery, "from" | "to" | "userId" | "clientId" | "action">) {
  return {
    at: { gte: startOf(q.from), lt: new Date(startOf(q.to).getTime() + 86_400_000) },
    ...(q.userId && { userId: q.userId }),
    ...(q.clientId && { clientId: q.clientId }),
    ...(q.action && { action: q.action }),
  };
}

/** S32: filtered rows (newest first), a per-person summary for the same filter, and the filter options. */
export async function listActivity(db: Db, ctx: Ctx, q: ActivityQuery) {
  const scoped = db.forFirm(ctx);
  const where = filter(q);
  const [rows, total, counted, people, actions] = await Promise.all([
    scoped.activityLog.findMany({
      where,
      orderBy: [{ at: "desc" }, { id: "desc" }],
      skip: (q.page - 1) * q.pageSize,
      take: q.pageSize,
      include: { user: { select: { name: true } } },
    }),
    scoped.activityLog.count({ where }),
    scoped.activityLog.findMany({
      where: {
        ...where,
        action: { in: ["NODE_STATUS", "DOCUMENT_ACCEPTED", "DOCUMENT_REJECTED", "TASK_STATUS"] },
        userId: { not: null },
      },
      select: { userId: true, action: true, meta: true },
      take: 20_000,
    }),
    scoped.user.findMany({
      where: { status: { in: ["ACTIVE", "SUSPENDED"] } },
      select: { id: true, name: true },
      orderBy: { name: "asc" },
      take: 300,
    }),
    scoped.activityLog.groupBy({
      by: ["action"],
      _count: { _all: true },
      orderBy: { action: "asc" },
    }),
  ]);
  const clientIds = [...new Set(rows.flatMap((r) => (r.clientId ? [r.clientId] : [])))];
  const projectIds = [...new Set(rows.flatMap((r) => (r.projectId ? [r.projectId] : [])))];
  const [clients, projects] = await Promise.all([
    scoped.client.findMany({ where: { id: { in: clientIds } }, select: { id: true, name: true } }),
    scoped.project.findMany({
      where: { id: { in: projectIds } },
      select: { id: true, title: true },
    }),
  ]);
  const clientName = new Map(clients.map((c) => [c.id, c.name]));
  const projectName = new Map(projects.map((p) => [p.id, p.title]));

  const summary = new Map<string, { nodes: number; documents: number; tasks: number }>();
  for (const r of counted) {
    const s = summary.get(r.userId!) ?? { nodes: 0, documents: 0, tasks: 0 };
    const status = (r.meta as { status?: string } | null)?.status;
    if (r.action === "NODE_STATUS" && status === "DONE") s.nodes++;
    if (r.action === "DOCUMENT_ACCEPTED" || r.action === "DOCUMENT_REJECTED") s.documents++;
    if (r.action === "TASK_STATUS" && status === "DONE") s.tasks++;
    summary.set(r.userId!, s);
  }
  await scoped.auditLog.create({
    data: {
      firmId: ctx.firmId,
      userId: ctx.userId,
      action: "ACTIVITY_VIEW",
      target: `${q.from}:${q.to}`,
    },
  });
  return {
    rows: rows.map((r) => ({
      id: r.id,
      at: r.at,
      action: r.action,
      userName: r.user?.name ?? "Client",
      clientName: r.clientId ? (clientName.get(r.clientId) ?? null) : null,
      projectName: r.projectId ? (projectName.get(r.projectId) ?? null) : null,
      meta: (r.meta ?? {}) as Record<string, string | number>,
    })),
    total,
    summary: people.map((p) => ({
      user: p,
      ...(summary.get(p.id) ?? { nodes: 0, documents: 0, tasks: 0 }),
    })),
    people,
    actions: actions.map((a) => a.action),
  };
}

export async function activityCsv(db: Db, ctx: Ctx, q: Omit<ActivityQuery, "page" | "pageSize">) {
  const scoped = db.forFirm(ctx);
  const rows = await scoped.activityLog.findMany({
    where: filter(q),
    orderBy: [{ at: "desc" }, { id: "desc" }],
    take: 10_000,
    include: { user: { select: { name: true } } },
  });
  const clientIds = [...new Set(rows.flatMap((r) => (r.clientId ? [r.clientId] : [])))];
  const projectIds = [...new Set(rows.flatMap((r) => (r.projectId ? [r.projectId] : [])))];
  const [clients, projects] = await Promise.all([
    scoped.client.findMany({ where: { id: { in: clientIds } }, select: { id: true, name: true } }),
    scoped.project.findMany({
      where: { id: { in: projectIds } },
      select: { id: true, title: true },
    }),
  ]);
  const cn = new Map(clients.map((c) => [c.id, c.name]));
  const pn = new Map(projects.map((p) => [p.id, p.title]));
  const lines = [["Time (IST)", "Person", "Action", "Client", "Project"]];
  for (const r of rows) {
    lines.push([
      new Date(r.at.getTime() + IST_MS).toISOString().slice(0, 16).replace("T", " "),
      r.user?.name ?? "Client",
      r.action,
      (r.clientId && cn.get(r.clientId)) || "",
      (r.projectId && pn.get(r.projectId)) || "",
    ]);
  }
  await scoped.auditLog.create({
    data: {
      firmId: ctx.firmId,
      userId: ctx.userId,
      action: "ACTIVITY_EXPORT",
      target: `${q.from}:${q.to}`,
    },
  });
  return lines.map((l) => l.map(csvCell).join(",")).join("\r\n") + "\r\n";
}
