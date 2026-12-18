import { z } from "zod";
import { listQuery } from "../../lib/pagination.js";

const nodeKey = z.string().regex(/^[a-z][a-z0-9_]{1,40}$/, "lower_case_with_underscores");

const node = z.object({
  key: nodeKey,
  type: z.enum(["DOCUMENT", "PROCESS", "FINAL"]),
  label: z.string().trim().min(1).max(80),
  hint: z.string().trim().max(200).optional(),
  stage: z.enum(["COLLECT", "PREPARE", "REVIEW", "FILE", "CLOSE"]),
  required: z.boolean().optional(),
});

const date = z.iso.date("Use a date like 2026-07-20");

export const templateQuery = listQuery(["key", "fy", "version", "createdAt"], "key:asc").extend({
  verified: z.enum(["yes", "no"]).optional(),
});

export const newVersionSchema = z.object({
  key: z.string().trim().min(2).max(60),
  name: z.string().trim().min(2, "Enter a name").max(80),
  fy: z
    .string()
    .trim()
    .regex(/^\d{4}-\d{2}$/, "Use a year like 2026-27"),
  statutoryDue: date.nullish(),
  nodes: z.array(node).min(2, "At least 2 items").max(60),
  edges: z.array(z.tuple([nodeKey, nodeKey])).max(200),
});

export const templateVerifySchema = z.object({
  verifiedBy: z.string().trim().min(2, "Enter the CA's name").max(80),
  verifiedOn: date.refine((d) => new Date(d) <= new Date(), "The date cannot be in the future"),
});
