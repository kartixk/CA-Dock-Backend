import type { Prisma } from "@prisma/client";
import type { z } from "zod";
import type { Ctx } from "../../lib/ctx.js";
import { firmCipher } from "../../lib/crypto.js";
import { HttpError } from "../../lib/errors.js";
import type { Mailer } from "../../lib/mailer.js";
import { offset } from "../../lib/pagination.js";
import { findProject, visibleProjects } from "../projects/index.js";
import { checkNode, type IntakeDeps } from "./intake.js";
import type { queueQuery } from "./schema.js";

export type DocumentDeps = IntakeDeps & {
  mailer: Mailer;
  masterKey: Buffer;
  frontendOrigin: string;
  production: boolean;
};

const notFound = () => new HttpError(404, "NOT_FOUND", "Document not found.");

const include = {
  project: {
    select: { id: true, title: true, client: { select: { id: true, name: true, email: true } } },
  },
} satisfies Prisma.DocumentInclude;
type Row = Prisma.DocumentGetPayload<{ include: typeof include }>;

async function toDocuments({ db }: DocumentDeps, ctx: Ctx, rows: Row[]) {
  const ids = [...new Set(rows.flatMap((d) => (d.uploadedById ? [d.uploadedById] : [])))];
  const users = await db.forFirm(ctx).user.findMany({
    where: { id: { in: ids } },
    select: { id: true, name: true },
  });
  const names = new Map(users.map((u) => [u.id, u.name]));
  return rows.map((d) => ({
    id: d.id,
    name: d.originalName,
    size: d.size,
    mime: d.mime,
    nodeKey: d.nodeKey,
    status: d.status,
    scanStatus: d.scanStatus,
    rejectReason: d.rejectReason,
    uploadedBy: d.uploadedById ? (names.get(d.uploadedById) ?? "Staff") : "Client",
    at: d.createdAt,
    project: { id: d.project.id, title: d.project.title },
    client: d.project.client.name,
  }));
}

/** A document the person may act on: their firm, and for staff, their project. */
async function find({ db }: DocumentDeps, ctx: Ctx, id: string) {
  const document = await db.forFirm(ctx).document.findFirst({
    where: { id, deletedAt: null, project: visibleProjects(ctx) },
    include,
  });
  if (!document) throw notFound();
  return document;
}

export async function listProjectDocuments(deps: DocumentDeps, ctx: Ctx, projectId: string) {
  await findProject(deps.db, ctx, projectId);
  const rows = await deps.db.forFirm(ctx).document.findMany({
    where: { projectId, deletedAt: null },
    orderBy: { createdAt: "desc" },
    take: 200,
    include,
  });
  return toDocuments(deps, ctx, rows);
}

export async function reviewQueue(
  deps: DocumentDeps,
  ctx: Ctx,
  query: z.output<typeof queueQuery>,
) {
  const scoped = deps.db.forFirm(ctx);
  const project: Prisma.ProjectWhereInput[] = [visibleProjects(ctx)];
  if (query.assigneeId) {
    project.push({
      OR: [
        { assignedManagerId: query.assigneeId },
        { projectAssignee_project: { some: { userId: query.assigneeId } } },
      ],
    });
  }
  const where: Prisma.DocumentWhereInput = {
    deletedAt: null,
    status: query.status,
    ...(query.projectId && { projectId: query.projectId }),
    ...(query.q && { originalName: { contains: query.q, mode: "insensitive" } }),
    project: { AND: project },
  };
  const [rows, total] = await Promise.all([
    scoped.document.findMany({
      where,
      orderBy: [{ createdAt: query.sort.direction }, { id: "asc" }],
      ...offset(query),
      include,
    }),
    scoped.document.count({ where }),
  ]);
  return { rows: await toDocuments(deps, ctx, rows), total };
}

export async function downloadUrl(
  deps: DocumentDeps,
  ctx: Ctx,
  id: string,
  inline: boolean,
  ip: string | undefined,
) {
  const d = await find(deps, ctx, id);
  await deps.db.forFirm(ctx).auditLog.create({
    data: { firmId: ctx.firmId, userId: ctx.userId, action: "FILE_DOWNLOAD", target: id, ip },
  });
  // Only types a browser shows safely are opened in place.
  const viewable = d.mime === "application/pdf" || d.mime.startsWith("image/");
  return { url: deps.storage.downloadUrl(d.fileKey, d.originalName, inline && viewable) };
}

export async function accept(deps: DocumentDeps, ctx: Ctx, id: string) {
  const d = await find(deps, ctx, id);
  if (deps.production && d.scanStatus !== "CLEAN") {
    throw new HttpError(409, "NOT_SCANNED", "This file has not passed a virus scan yet.");
  }
  await deps.db.forFirm(ctx).document.update({
    where: { id },
    data: { status: "ACCEPTED", rejectReason: null },
  });
  await deps.events.emit(ctx, {
    action: "DOCUMENT_ACCEPTED",
    projectId: d.project.id,
    meta: { file: d.originalName, ...(d.nodeKey && { node: d.nodeKey }) },
  });
}

/** Rejecting tells the client why, with their upload link if one is still open. */
export async function reject(deps: DocumentDeps, ctx: Ctx, id: string, reason: string) {
  const d = await find(deps, ctx, id);
  const scoped = deps.db.forFirm(ctx);
  await scoped.document.update({
    where: { id },
    data: { status: "REJECTED", rejectReason: reason },
  });
  await deps.events.emit(ctx, {
    action: "DOCUMENT_REJECTED",
    projectId: d.project.id,
    meta: { file: d.originalName, reason, ...(d.nodeKey && { node: d.nodeKey }) },
  });

  const to = d.project.client.email;
  if (!to) return { emailed: false };
  const firm = await scoped.firm.findFirstOrThrow();
  const link = await scoped.uploadLink.findFirst({
    where: { projectId: d.project.id, revokedAt: null, expiresAt: { gt: new Date() } },
    orderBy: { createdAt: "desc" },
  });
  const url = link
    ? `\n\nUpload it again: ${deps.frontendOrigin}/u/${firmCipher(deps.masterKey, firm).decrypt(link.tokenEnc, "upload_link.token")}`
    : "";
  await deps.mailer.send({
    to,
    fromName: firm.name,
    subject: `Please send "${d.originalName}" again`,
    text: `${firm.name} could not use the file "${d.originalName}".\n\nReason: ${reason}${url}`,
  });
  return { emailed: true };
}

export async function move(deps: DocumentDeps, ctx: Ctx, id: string, nodeKey: string | null) {
  const d = await find(deps, ctx, id);
  await checkNode(deps.db, ctx, d.project.id, nodeKey);
  await deps.db.forFirm(ctx).document.update({ where: { id }, data: { nodeKey } });
  await deps.events.emit(ctx, {
    action: "DOCUMENT_MOVED",
    projectId: d.project.id,
    meta: { file: d.originalName, ...(nodeKey && { node: nodeKey }) },
  });
}

/** Hidden, not erased: the file stays until the retention job (Phase 10). */
export async function remove(deps: DocumentDeps, ctx: Ctx, id: string, ip: string | undefined) {
  const d = await find(deps, ctx, id);
  const scoped = deps.db.forFirm(ctx);
  await scoped.document.update({ where: { id }, data: { deletedAt: new Date() } });
  await scoped.auditLog.create({
    data: { firmId: ctx.firmId, userId: ctx.userId, action: "FILE_DELETE", target: id, ip },
  });
  await deps.events.emit(ctx, {
    action: "DOCUMENT_DELETED",
    projectId: d.project.id,
    meta: { file: d.originalName, ...(d.nodeKey && { node: d.nodeKey }) },
  });
}
