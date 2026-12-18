import type { Ctx } from "../../lib/ctx.js";
import {
  doneAfter,
  graphProblems,
  waitingFor,
  type Edge,
  type TemplateNode,
} from "../../lib/dag.js";
import type { Db } from "../../lib/db.js";
import { HttpError } from "../../lib/errors.js";
import type { Events } from "../../lib/events.js";
import { recentActivity } from "../activity/index.js";
import { findProject } from "../projects/index.js";

export type NodeDeps = { db: Db; events: Events };
export type NodeChange = {
  status?: "PENDING" | "IN_PROGRESS" | "DONE" | "NOT_APPLICABLE";
  note?: string;
  overrideReason?: string;
};

async function load({ db }: NodeDeps, ctx: Ctx, projectId: string) {
  // Same visibility rule as the project itself.
  const project = await findProject(db, ctx, projectId);
  const scoped = db.forFirm(ctx);
  const template = project.templateId
    ? await scoped.workflowTemplate.findUnique({ where: { id: project.templateId } })
    : null;
  const rows = await scoped.projectNode.findMany({
    where: { projectId },
    include: { doneBy: { select: { name: true } } },
  });
  const nodes = (template?.nodes ?? []) as TemplateNode[];
  const edges = (template?.edges ?? []) as Edge[];
  if (template && graphProblems(nodes, edges).length) {
    throw new Error(`Template ${template.key} is not a valid graph`);
  }
  return { project, nodes, edges, rows, scoped };
}

export async function getChecklist(deps: NodeDeps, ctx: Ctx, projectId: string) {
  const { project, nodes, edges, rows, scoped } = await load(deps, ctx, projectId);
  const documents = await scoped.document.findMany({
    where: { projectId, deletedAt: null },
    orderBy: { createdAt: "desc" },
    select: { id: true, nodeKey: true, originalName: true, status: true },
  });
  const byKey = new Map(rows.map((r) => [r.templateNodeKey, r]));
  const status = new Map(rows.map((r) => [r.templateNodeKey, r.status as string]));
  return {
    title: project.title,
    edges,
    nodes: nodes.map((node) => {
      const row = byKey.get(node.key);
      const files = documents.filter((d) => d.nodeKey === node.key);
      return {
        ...node,
        status: row?.status ?? "PENDING",
        note: row?.note ?? "",
        doneBy: row?.doneBy?.name ?? null,
        doneAt: row?.doneAt ?? null,
        overrideReason: row?.overrideReason ?? null,
        documents: files.map((d) => ({ id: d.id, name: d.originalName, status: d.status })),
        accepted: files.filter((d) => d.status === "ACCEPTED").length,
        waitingFor: node.type === "DOCUMENT" ? [] : waitingFor(node.key, edges, status),
      };
    }),
  };
}

export async function changeNode(
  deps: NodeDeps,
  ctx: Ctx,
  projectId: string,
  key: string,
  change: NodeChange,
) {
  const { nodes, edges, rows, scoped, project } = await load(deps, ctx, projectId);
  const node = nodes.find((n) => n.key === key);
  const row = rows.find((r) => r.templateNodeKey === key);
  if (!node || !row) throw new HttpError(404, "NOT_FOUND", "Checklist item not found.");

  const status = new Map(rows.map((r) => [r.templateNodeKey, r.status as string]));
  const labels = (keys: string[]) =>
    keys.map((k) => nodes.find((n) => n.key === k)!.label).join(", ");
  const next = change.status;
  let overrideReason: string | null = null;

  if (next === "DONE" && row.status !== "DONE") {
    if (node.type === "DOCUMENT") {
      const accepted = await scoped.document.count({
        where: { projectId, nodeKey: key, status: "ACCEPTED", deletedAt: null },
      });
      if (!accepted) {
        const canOverride = ctx.role !== "STAFF";
        if (!canOverride || !change.overrideReason) {
          throw new HttpError(
            409,
            "NEEDS_DOCUMENT",
            canOverride
              ? "No accepted document yet. Give a reason to mark it done anyway."
              : "No accepted document yet. A manager can override this.",
          );
        }
        overrideReason = change.overrideReason;
      }
    } else {
      const waiting = waitingFor(key, edges, status);
      if (waiting.length) {
        throw new HttpError(409, "BLOCKED", `Finish these first: ${labels(waiting)}.`);
      }
    }
  }
  if (next && next !== "DONE" && next !== "NOT_APPLICABLE") {
    const after = doneAfter(key, edges, status);
    if (after.length) {
      throw new HttpError(409, "BLOCKED", `Reopen these first: ${labels(after)}.`);
    }
  }

  await scoped.projectNode.update({
    where: { id: row.id },
    data: {
      note: change.note,
      ...(next &&
        next !== row.status && {
          status: next,
          doneAt: next === "DONE" ? new Date() : null,
          doneById: next === "DONE" ? ctx.userId : null,
          overrideReason,
        }),
    },
  });
  await deps.events.emit(ctx, {
    action: next && next !== row.status ? "NODE_STATUS" : "NODE_NOTE",
    projectId,
    clientId: project.clientId,
    meta: {
      node: key,
      label: node.label,
      ...(next && next !== row.status && { status: next }),
      ...(overrideReason && { reason: overrideReason }),
    },
  });
}

export async function nodeHistory(deps: NodeDeps, ctx: Ctx, projectId: string, key: string) {
  await findProject(deps.db, ctx, projectId);
  return recentActivity(deps.db, ctx, 30, { projectId, meta: { path: ["node"], equals: key } });
}

export async function projectActivity(deps: NodeDeps, ctx: Ctx, projectId: string) {
  await findProject(deps.db, ctx, projectId);
  return recentActivity(deps.db, ctx, 100, { projectId });
}
