import type { Ctx } from "../../lib/ctx.js";
import { panHash } from "../../lib/crypto.js";
import { isoDate } from "../../lib/dates.js";
import type { Db } from "../../lib/db.js";
import { visibleClients } from "../clients/index.js";
import { visibleProjects } from "../projects/index.js";

export type SearchDeps = { db: Db; panHmacKey: Buffer };

const PAN = /^[A-Z]{5}\d{4}[A-Z]$/;
const LIMIT = 5;

/** S23. Max five of each kind; staff see only what they may open elsewhere. PAN matches by hash. */
export async function search({ db, panHmacKey }: SearchDeps, ctx: Ctx, text: string) {
  const scoped = db.forFirm(ctx);
  const like = { contains: text, mode: "insensitive" as const };
  const pan = text.toUpperCase();
  const clientMatch = [
    { name: like },
    { phone: { contains: text } },
    { email: like },
    ...(PAN.test(pan) ? [{ panHash: panHash(pan, ctx.firmId, panHmacKey) }] : []),
  ];
  const projects = visibleProjects(ctx);
  const [clients, projectRows, documents, tasks] = await Promise.all([
    scoped.client.findMany({
      where: { AND: [visibleClients(ctx), { OR: clientMatch }] },
      orderBy: [{ name: "asc" }, { id: "asc" }],
      take: LIMIT,
      select: { id: true, name: true, type: true, phone: true },
    }),
    scoped.project.findMany({
      where: {
        AND: [projects, { OR: [{ title: like }, { client: { name: like } }] }],
      },
      orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
      take: LIMIT,
      select: { id: true, title: true, fy: true, client: { select: { name: true } } },
      relationLoadStrategy: "join",
    }),
    scoped.document.findMany({
      where: {
        deletedAt: null,
        originalName: like,
        project: { AND: [projects] },
      },
      orderBy: [{ createdAt: "desc" }, { id: "asc" }],
      take: LIMIT,
      select: {
        id: true,
        originalName: true,
        projectId: true,
        project: { select: { title: true } },
      },
      relationLoadStrategy: "join",
    }),
    scoped.task.findMany({
      where: { title: like, ...(ctx.role === "STAFF" && { assigneeId: ctx.userId }) },
      orderBy: [{ createdAt: "desc" }, { id: "asc" }],
      take: LIMIT,
      select: { id: true, title: true, status: true, dueDate: true },
    }),
  ]);
  return {
    clients,
    projects: projectRows.map((p) => ({
      id: p.id,
      title: p.title,
      fy: p.fy,
      clientName: p.client.name,
    })),
    documents: documents.map((d) => ({
      id: d.id,
      name: d.originalName,
      projectId: d.projectId,
      projectTitle: d.project.title,
    })),
    tasks: tasks.map((t) => ({
      id: t.id,
      title: t.title,
      status: t.status,
      dueDate: isoDate(t.dueDate),
    })),
  };
}
