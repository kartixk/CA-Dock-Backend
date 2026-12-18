import type { Prisma } from "@prisma/client";
import type { Ctx } from "../../lib/ctx.js";
import { addDays, isoDate, todayIst } from "../../lib/dates.js";
import type { Db } from "../../lib/db.js";
import { HttpError } from "../../lib/errors.js";
import type { Events } from "../../lib/events.js";
import type { Mailer } from "../../lib/mailer.js";
import { offset } from "../../lib/pagination.js";
import { notify } from "../notifications/index.js";
import type { TaskCreate, TaskList, TaskUpdate } from "./schema.js";

export type TaskDeps = { db: Db; events: Events; mailer: Mailer; frontendOrigin: string };

const notFound = () => new HttpError(404, "NOT_FOUND", "Task not found.");
const isStaff = (ctx: Ctx) => ctx.role === "STAFF";

const include = {
  project: { select: { id: true, title: true, client: { select: { id: true, name: true } } } },
  assignee: { select: { id: true, name: true } },
  assignedBy: { select: { id: true, name: true } },
} satisfies Prisma.TaskInclude;
type Row = Prisma.TaskGetPayload<{ include: typeof include }>;

const shape = (t: Row) => ({
  id: t.id,
  title: t.title,
  description: t.description,
  priority: t.priority,
  status: t.status,
  dueDate: isoDate(t.dueDate),
  nodeKey: t.nodeKey,
  project: t.project && { id: t.project.id, title: t.project.title },
  client: t.project?.client ?? null,
  assignee: t.assignee,
  assignedBy: t.assignedBy,
  createdAt: t.createdAt,
});

/** Firm-wide for managers and admins; staff see only what is assigned to them. */
export async function listTasks({ db }: TaskDeps, ctx: Ctx, query: TaskList) {
  const scoped = db.forFirm(ctx);
  const today = todayIst();
  const notDone = { not: "DONE" as const };
  const filters: Prisma.TaskWhereInput[] = [];
  const assignee = isStaff(ctx) || query.assignee === "me" ? ctx.userId : query.assignee;
  if (assignee) filters.push({ assigneeId: assignee });
  if (query.projectId) filters.push({ projectId: query.projectId });
  if (query.clientId) filters.push({ project: { clientId: query.clientId } });
  if (query.priority) filters.push({ priority: query.priority });
  if (query.status) filters.push({ status: query.status });
  if (query.due === "today") filters.push({ dueDate: today, status: notDone });
  if (query.due === "overdue") filters.push({ dueDate: { lt: today }, status: notDone });
  if (query.due === "week")
    filters.push({ dueDate: { gte: today, lte: addDays(today, 7) }, status: notDone });
  if (query.q) filters.push({ title: { contains: query.q, mode: "insensitive" } });
  const where = { AND: filters };
  const { field, direction } = query.sort;
  const first: Prisma.TaskOrderByWithRelationInput =
    field === "dueDate" ? { dueDate: { sort: direction, nulls: "last" } } : { [field]: direction };
  const [rows, total] = await Promise.all([
    scoped.task.findMany({
      where,
      orderBy: [first, { id: "asc" }],
      ...offset(query),
      include,
      relationLoadStrategy: "join",
    }),
    scoped.task.count({ where }),
  ]);
  return { total, rows: rows.map(shape) };
}

async function load(db: Db, ctx: Ctx, id: string) {
  const task = await db.forFirm(ctx).task.findFirst({
    where: { id, ...(isStaff(ctx) && { assigneeId: ctx.userId }) },
    include,
    relationLoadStrategy: "join",
  });
  if (!task) throw notFound();
  return task;
}

export async function getTask({ db }: TaskDeps, ctx: Ctx, id: string) {
  const task = await load(db, ctx, id);
  const comments = await db.forFirm(ctx).taskComment.findMany({
    where: { taskId: id },
    orderBy: { createdAt: "asc" },
    select: { id: true, body: true, createdAt: true, author: { select: { id: true, name: true } } },
  });
  return { ...shape(task), comments };
}

/** The assignee, the project and the checklist item must all belong to this firm. */
type Check = {
  assigneeId?: string;
  projectId?: string;
  nodeKey?: string;
  /** The project the item belongs to: the new one, or the task's current one. */
  nodeProjectId?: string | null;
};
async function check(db: Db, ctx: Ctx, input: Check) {
  const scoped = db.forFirm(ctx);
  if (input.assigneeId) {
    const user = await scoped.user.findFirst({
      where: { id: input.assigneeId, status: "ACTIVE" },
      select: { id: true },
    });
    if (!user)
      throw new HttpError(400, "VALIDATION", "Choose someone from your team.", {
        assigneeId: "Choose someone from your team.",
      });
  }
  if (input.projectId) {
    const project = await scoped.project.findFirst({
      where: { id: input.projectId, deletedAt: null },
      select: { id: true },
    });
    if (!project)
      throw new HttpError(400, "VALIDATION", "That project was not found.", {
        projectId: "That project was not found.",
      });
  }
  if (input.nodeKey && input.nodeProjectId) {
    const node = await scoped.projectNode.findFirst({
      where: { projectId: input.nodeProjectId, templateNodeKey: input.nodeKey },
      select: { id: true },
    });
    if (!node)
      throw new HttpError(400, "VALIDATION", "That checklist item is not in the project.", {
        nodeKey: "That checklist item is not in the project.",
      });
  }
}

async function tell(
  deps: TaskDeps,
  ctx: Ctx,
  task: { id: string; title: string; dueDate: Date | null; assigneeId: string },
) {
  const link = `/app/tasks?open=${task.id}`;
  const due = task.dueDate ? ` Due ${isoDate(task.dueDate)}.` : "";
  await notify(
    deps.db,
    ctx.firmId,
    {
      userId: task.assigneeId,
      type: "TASK_ASSIGNED",
      title: `New task: ${task.title}`,
      body: due.trim(),
      link,
    },
    ctx.userId,
  );
  if (task.assigneeId === ctx.userId) return;
  const scoped = deps.db.forFirm(ctx);
  const [person, firm, by] = await Promise.all([
    scoped.user.findFirst({ where: { id: task.assigneeId }, select: { email: true, name: true } }),
    scoped.firm.findFirstOrThrow({ select: { name: true } }),
    scoped.user.findFirst({ where: { id: ctx.userId }, select: { name: true } }),
  ]);
  if (!person) return;
  // A failed email must not undo the task: the in-app notice is already saved.
  await deps.mailer
    .send({
      to: person.email,
      fromName: firm.name,
      subject: `Task for you: ${task.title}`,
      text: `${by?.name ?? "Your manager"} gave you a task: ${task.title}.${due}\n\n${deps.frontendOrigin}${link}`,
    })
    .catch(() => undefined);
}

export async function createTask(deps: TaskDeps, ctx: Ctx, input: TaskCreate) {
  await check(deps.db, ctx, { ...input, nodeProjectId: input.projectId });
  const task = await deps.db.forFirm(ctx).task.create({
    data: {
      firmId: ctx.firmId,
      title: input.title,
      description: input.description,
      projectId: input.projectId,
      nodeKey: input.projectId ? input.nodeKey : undefined,
      assigneeId: input.assigneeId,
      assignedById: ctx.userId,
      dueDate: input.dueDate ? new Date(input.dueDate) : undefined,
      priority: input.priority,
    },
  });
  await deps.events.emit(ctx, {
    action: "TASK_CREATED",
    projectId: input.projectId,
    meta: { title: task.title },
  });
  await tell(deps, ctx, task);
  return { id: task.id };
}

export async function updateTask(deps: TaskDeps, ctx: Ctx, id: string, input: TaskUpdate) {
  const task = await load(deps.db, ctx, id);
  const { status, ...rest } = input;
  if (isStaff(ctx) && Object.values(rest).some((v) => v !== undefined)) {
    throw new HttpError(403, "FORBIDDEN", "Only a manager can change the details of a task.");
  }
  const projectId = rest.projectId === undefined ? task.projectId : rest.projectId;
  await check(deps.db, ctx, {
    assigneeId: rest.assigneeId,
    projectId: rest.projectId ?? undefined,
    nodeKey: rest.nodeKey ?? undefined,
    nodeProjectId: projectId,
  });
  const data: Prisma.TaskUncheckedUpdateInput = {
    ...(rest.title && { title: rest.title }),
    ...(rest.description !== undefined && { description: rest.description }),
    ...(rest.projectId !== undefined && { projectId: rest.projectId, nodeKey: null }),
    ...(rest.nodeKey !== undefined && projectId && { nodeKey: rest.nodeKey }),
    ...(rest.assigneeId && { assigneeId: rest.assigneeId }),
    ...(rest.dueDate !== undefined && { dueDate: rest.dueDate ? new Date(rest.dueDate) : null }),
    ...(rest.priority && { priority: rest.priority }),
    ...(status && { status }),
  };
  const updated = await deps.db.forFirm(ctx).task.update({ where: { id }, data });
  if (status && status !== task.status) {
    await deps.events.emit(ctx, {
      action: "TASK_STATUS",
      projectId: task.projectId ?? undefined,
      meta: { title: task.title, status },
    });
  }
  if (rest.assigneeId && rest.assigneeId !== task.assigneeId) {
    await deps.db.forFirm(ctx).task.update({ where: { id }, data: { assignedById: ctx.userId } });
    await tell(deps, ctx, updated);
  }
}

export async function addComment(deps: TaskDeps, ctx: Ctx, id: string, body: string) {
  const task = await load(deps.db, ctx, id);
  const row = await deps.db.forFirm(ctx).taskComment.create({
    data: { firmId: ctx.firmId, taskId: id, authorId: ctx.userId, body },
    select: { id: true },
  });
  // Tell the other side of the task.
  const others = new Set([task.assigneeId, task.assignedById]);
  for (const userId of others) {
    await notify(
      deps.db,
      ctx.firmId,
      {
        userId,
        type: "TASK_COMMENT",
        title: `Comment on: ${task.title}`,
        body,
        link: `/app/tasks?open=${id}`,
      },
      ctx.userId,
    );
  }
  return row;
}

/**
 * Job: tell people about tasks due today or tomorrow that are not done. Each task is mentioned
 * once per day, so running the job every few hours does not repeat itself.
 */
export async function remindDueTasks(db: Db) {
  const today = todayIst();
  // eslint-disable-next-line no-restricted-syntax -- a job that covers every firm
  const tasks = await db.system.task.findMany({
    where: { status: { not: "DONE" }, dueDate: { gte: today, lte: addDays(today, 1) } },
    select: { id: true, firmId: true, title: true, assigneeId: true, dueDate: true },
    take: 2000,
  });
  for (const t of tasks) {
    const link = `/app/tasks?open=${t.id}`;
    const sent = await db.forFirm({ firmId: t.firmId }).notification.count({
      where: { userId: t.assigneeId, type: "TASK_DUE", link, createdAt: { gte: today } },
    });
    if (sent) continue;
    const when = t.dueDate && t.dueDate.getTime() === today.getTime() ? "today" : "tomorrow";
    await notify(db, t.firmId, {
      userId: t.assigneeId,
      type: "TASK_DUE",
      title: `Due ${when}: ${t.title}`,
      link,
    });
  }
}
