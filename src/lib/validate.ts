import type { z } from "zod";
import { HttpError } from "./errors.js";

/** Unknown fields are stripped by Zod; problems come back per field. */
export function parse<S extends z.ZodType>(schema: S, input: unknown): z.output<S> {
  const result = schema.safeParse(input ?? {});
  if (result.success) return result.data;
  const fields: Record<string, string> = {};
  for (const issue of result.error.issues) fields[issue.path.join(".") || "form"] ??= issue.message;
  throw new HttpError(400, "VALIDATION", "Check the highlighted fields.", fields);
}
