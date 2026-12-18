import type { Ctx } from "../../lib/ctx.js";
import { addDays, todayIst } from "../../lib/dates.js";
import type { Db } from "../../lib/db.js";
import { recentActivity } from "../activity/index.js";
import { OPEN_STATUS, projectInclude, toProject } from "../projects/index.js";

const IDLE_MS = 30 * 60_000;

export async function dashboard(db: Db, ctx: Ctx) {
  const scoped = db.forFirm(ctx);
  const today = todayIst();
  const open = { deletedAt: null, status: OPEN_STATUS };
  const waiting = { status: "RECEIVED" as const, deletedAt: null, project: { deletedAt: null } };
  const [
    clients,
    openProjects,
    dueIn7,
    overdue,
    documentsWaiting,
    dueSoon,
    review,
    team,
    activity,
    myTasks,
    openTasks,
  ] = await Promise.all([
    scoped.client.count({ where: { deletedAt: null } }),
    scoped.project.count({ where: open }),
    scoped.project.count({ where: { ...open, dueDate: { gte: today, lte: addDays(today, 7) } } }),
    scoped.project.count({ where: { ...open, dueDate: { lt: today } } }),
    scoped.document.count({ where: waiting }),
    scoped.project.findMany({
      where: { ...open, dueDate: { not: null } },
      orderBy: [{ dueDate: "asc" }, { id: "asc" }],
      take: 10,
      relationLoadStrategy: "join",
      include: projectInclude,
    }),
    scoped.document.findMany({
      where: waiting,
      orderBy: { createdAt: "desc" },
      take: 8,
      include: { project: { select: { id: true, client: { select: { name: true } } } } },
    }),
    scoped.user.findMany({
      where: { status: "ACTIVE", role: { in: ["MANAGER", "STAFF"] } },
      orderBy: { name: "asc" },
      take: 50,
      select: {
        id: true,
        name: true,
        session_user: {
          where: {
            revokedAt: null,
            expiresAt: { gt: new Date() },
            lastSeenAt: { gt: new Date(Date.now() - IDLE_MS) },
          },
          select: { id: true },
          take: 1,
        },
        task_assignee: {
          where: { status: "IN_PROGRESS" },
          orderBy: { updatedAt: "desc" },
          select: { title: true },
          take: 1,
        },
      },
    }),
    recentActivity(db, ctx, 15),
    scoped.task.findMany({
      where: { assigneeId: ctx.userId, status: { not: "DONE" } },
      orderBy: [{ priority: "desc" }, { dueDate: { sort: "asc", nulls: "last" } }, { id: "asc" }],
      take: 8,
      select: {
        id: true,
        title: true,
        priority: true,
        status: true,
        dueDate: true,
        project: { select: { id: true, client: { select: { name: true } } } },
      },
    }),
    scoped.task.count({ where: { assigneeId: ctx.userId, status: { not: "DONE" } } }),
  ]);
  return {
    hasClients: clients > 0,
    stats: { openProjects, dueIn7, overdue, documentsWaiting },
    dueSoon: dueSoon.map((p) => toProject(p, today)),
    needsReview: review.map((d) => ({
      id: d.id,
      name: d.originalName,
      client: d.project.client.name,
      projectId: d.project.id,
      at: d.createdAt,
    })),
    team: team.map((u) => ({
      id: u.id,
      name: u.name,
      online: u.session_user.length > 0,
      task: u.task_assignee[0]?.title ?? null,
    })),
    activity,
    openTasks,
    myTasks: myTasks.map((t) => ({
      id: t.id,
      title: t.title,
      priority: t.priority,
      status: t.status,
      dueDate: t.dueDate,
      overdue: t.dueDate !== null && t.dueDate < today,
      client: t.project?.client.name ?? null,
    })),
  };
}
