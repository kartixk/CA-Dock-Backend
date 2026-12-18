import { z } from "zod";

/** `?page=1&pageSize=25&sort=dueDate:asc&q=search` (PRD "How frontend and backend talk"). */
export function listQuery<const F extends [string, ...string[]]>(
  sortable: F,
  fallback: `${F[number]}:${"asc" | "desc"}`,
) {
  return z.object({
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(25),
    q: z.string().trim().max(100).optional(),
    sort: z
      .string()
      .default(fallback)
      .transform((value, ctx) => {
        const [field, direction = "asc"] = value.split(":");
        if (
          !sortable.includes(field as F[number]) ||
          (direction !== "asc" && direction !== "desc")
        ) {
          ctx.addIssue({ code: "custom", message: "Cannot sort by that" });
          return z.NEVER;
        }
        return { field: field as F[number], direction: direction as "asc" | "desc" };
      }),
  });
}

export const offset = (q: { page: number; pageSize: number }) => ({
  skip: (q.page - 1) * q.pageSize,
  take: q.pageSize,
});

/** Keyset pagination for large growing lists: newest first, `before` is the last id already shown. */
export function keyset(before: string | undefined, take = 50) {
  return {
    orderBy: [{ createdAt: "desc" as const }, { id: "desc" as const }],
    take,
    ...(before ? { cursor: { id: before }, skip: 1 } : {}),
  };
}
