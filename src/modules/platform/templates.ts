/* eslint-disable no-restricted-syntax -- checklist templates are shared by every firm */
import { Prisma } from "@prisma/client";
import type { z } from "zod";
import { graphProblems, type Edge } from "../../lib/dag.js";
import type { Db } from "../../lib/db.js";
import { HttpError } from "../../lib/errors.js";
import { offset } from "../../lib/pagination.js";
import type { newVersionSchema, templateQuery, templateVerifySchema } from "./templateSchema.js";

type Input = z.output<typeof newVersionSchema>;

export async function listTemplates(db: Db, query: z.output<typeof templateQuery>) {
  const contains = query.q && { contains: query.q, mode: "insensitive" as const };
  const where: Prisma.WorkflowTemplateWhereInput = {
    ...(contains && { OR: [{ name: contains }, { key: contains }] }),
    ...(query.verified && { verifiedAt: query.verified === "yes" ? { not: null } : null }),
  };
  const [total, data] = await Promise.all([
    db.system.workflowTemplate.count({ where }),
    db.system.workflowTemplate.findMany({
      where,
      select: {
        id: true,
        key: true,
        name: true,
        fy: true,
        version: true,
        statutoryDue: true,
        nodes: true,
        edges: true,
        verifiedBy: true,
        verifiedAt: true,
        createdAt: true,
        _count: { select: { projects: true } },
      },
      orderBy: [{ [query.sort.field]: query.sort.direction }, { fy: "desc" }, { version: "desc" }],
      ...offset(query),
    }),
  ]);
  return { data, meta: { page: query.page, pageSize: query.pageSize, total } };
}

/** A template is never edited once firms may use it: a change is a new version. */
export async function createVersion(db: Db, input: Input) {
  if (!(await db.system.workflowTemplate.findFirst({ where: { key: input.key } }))) {
    throw new HttpError(400, "VALIDATION", "Check the highlighted fields.", {
      key: "Choose an existing service",
    });
  }
  const problems = graphProblems(input.nodes, input.edges as Edge[]);
  if (problems.length) {
    throw new HttpError(400, "VALIDATION", "Check the highlighted fields.", {
      nodes: problems.join(". "),
    });
  }
  const latest = await db.system.workflowTemplate.aggregate({
    where: { key: input.key, fy: input.fy },
    _max: { version: true },
  });
  try {
    const row = await db.system.workflowTemplate.create({
      data: {
        key: input.key,
        name: input.name,
        fy: input.fy,
        version: (latest._max.version ?? 0) + 1,
        statutoryDue: input.statutoryDue ? new Date(input.statutoryDue) : null,
        nodes: input.nodes,
        edges: input.edges,
      },
    });
    return { id: row.id, version: row.version };
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      throw new HttpError(409, "CONFLICT", "Someone just added a version. Try again.");
    }
    throw err;
  }
}

/** The CA's name and the date they checked it (PRD S40). */
export async function verifyTemplate(
  db: Db,
  id: string,
  input: z.output<typeof templateVerifySchema>,
) {
  const changed = await db.system.workflowTemplate.updateMany({
    where: { id, verifiedAt: null },
    data: { verifiedBy: input.verifiedBy, verifiedAt: new Date(input.verifiedOn) },
  });
  if (changed.count) return;
  const exists = await db.system.workflowTemplate.findUnique({ where: { id } });
  if (!exists) throw new HttpError(404, "NOT_FOUND", "Template not found.");
  throw new HttpError(409, "ALREADY_VERIFIED", "This version is already verified.");
}
