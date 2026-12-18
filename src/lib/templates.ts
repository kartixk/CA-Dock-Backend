import { readdirSync, readFileSync } from "node:fs";
import { graphProblems, type Edge, type TemplateNode } from "./dag.js";
import type { Db } from "./db.js";

export type Template = {
  key: string;
  name: string;
  fy: string;
  version: number;
  statutory_due: string | null;
  nodes: TemplateNode[];
  edges: Edge[];
};

// Same relative path from src/lib and from the compiled dist/lib.
const DIR = new URL("../../prisma/templates/", import.meta.url);

export const loadTemplates = () =>
  readdirSync(DIR).map((f) => JSON.parse(readFileSync(new URL(f, DIR), "utf8")) as Template);

/** Adds any missing checklist template. Existing rows are never overwritten. */
export async function seedTemplates(db: Db) {
  const templates = new Map<string, { id: string; data: Template }>();
  for (const data of loadTemplates()) {
    const { key, fy, version } = data;
    const problems = graphProblems(data.nodes, data.edges);
    if (problems.length) throw new Error(`Template ${key}: ${problems.join("; ")}`);
    // Unverified on purpose: the CA has not checked these lists (PLAN section 4).
    const row = await db.system.workflowTemplate.upsert({
      where: { key_fy_version: { key, fy, version } },
      update: {},
      create: {
        key,
        name: data.name,
        fy,
        version,
        statutoryDue: data.statutory_due ? new Date(data.statutory_due) : null,
        nodes: data.nodes,
        edges: data.edges,
      },
    });
    templates.set(key, { id: row.id, data });
  }
  return templates;
}
