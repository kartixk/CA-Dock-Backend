export type TemplateNode = {
  key: string;
  type: "DOCUMENT" | "PROCESS" | "FINAL";
  label: string;
  hint?: string;
  stage: "COLLECT" | "PREPARE" | "REVIEW" | "FILE" | "CLOSE";
};
export type Edge = [string, string];

/** Returns what is wrong with a checklist graph; an empty list means it is valid. */
export function graphProblems(
  nodes: Pick<TemplateNode, "key" | "type">[],
  edges: Edge[],
): string[] {
  const problems: string[] = [];
  const keys = new Set(nodes.map((n) => n.key));
  if (keys.size !== nodes.length) problems.push("Node keys must be unique");
  for (const [from, to] of edges) {
    if (!keys.has(from) || !keys.has(to))
      problems.push(`Edge ${from} to ${to} names an unknown node`);
  }
  const finals = nodes.filter((n) => n.type === "FINAL");
  if (finals.length !== 1) problems.push("There must be exactly one FINAL node");
  if (problems.length) return problems;

  // Cycle check: repeatedly remove nodes that nothing points to.
  const incoming = new Map([...keys].map((k) => [k, 0]));
  for (const [, to] of edges) incoming.set(to, incoming.get(to)! + 1);
  const free = [...keys].filter((k) => incoming.get(k) === 0);
  let removed = 0;
  while (free.length) {
    const key = free.pop()!;
    removed++;
    for (const [from, to] of edges) {
      if (from !== key) continue;
      incoming.set(to, incoming.get(to)! - 1);
      if (incoming.get(to) === 0) free.push(to);
    }
  }
  if (removed !== keys.size) return ["The graph has a cycle"];

  const reaches = new Set([finals[0]!.key]);
  for (let grew = true; grew;) {
    grew = false;
    for (const [from, to] of edges) {
      if (reaches.has(to) && !reaches.has(from)) {
        reaches.add(from);
        grew = true;
      }
    }
  }
  const stranded = [...keys].filter((k) => !reaches.has(k));
  return stranded.length ? [`These nodes never reach the FINAL node: ${stranded.join(", ")}`] : [];
}

const finished = (status: string | undefined) => status === "DONE" || status === "NOT_APPLICABLE";

/** Incoming nodes that still have to be done before `key` can be. */
export const waitingFor = (key: string, edges: Edge[], status: Map<string, string>) =>
  edges.filter(([from, to]) => to === key && !finished(status.get(from))).map(([from]) => from);

/** Nodes after `key` that are already Done, so `key` cannot be reopened under them. */
export const doneAfter = (key: string, edges: Edge[], status: Map<string, string>) =>
  edges.filter(([from, to]) => from === key && status.get(to) === "DONE").map(([, to]) => to);
