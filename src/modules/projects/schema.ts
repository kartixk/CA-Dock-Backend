import { z } from "zod";
import { listQuery } from "../../lib/pagination.js";

export const STATUSES = [
  "NOT_STARTED",
  "COLLECTING_DOCS",
  "IN_PROGRESS",
  "READY_TO_FILE",
  "FILED",
  "CLOSED",
] as const;
const status = z.enum(STATUSES);
const date = z.iso.date("Choose a date");
const fy = z.string().regex(/^\d{4}-\d{2}$/, "Choose a financial year");
const managerId = z.union([z.literal(""), z.uuid("Choose a manager")]);
const staffIds = z.array(z.uuid()).max(20);
const title = z.string().trim().min(3, "Enter a title").max(200);
const dueDate = z.union([z.literal(""), date]);
/** Agreed fee in rupees, up to two decimals. Empty means not set. */
const fee = z.union([
  z.literal(""),
  z.coerce
    .number("Enter the fee as a number")
    .min(0, "The fee cannot be negative")
    .max(100_000_000, "That fee is too large")
    .refine((v) => Math.abs(v * 100 - Math.round(v * 100)) < 1e-6, "Use at most 2 decimals"),
]);

export const createProject = z.object({
  clientId: z.uuid("Choose a client"),
  serviceKey: z.string().min(1, "Choose a service").max(60),
  fy,
  title,
  dueDate: dueDate.default(""),
  managerId: managerId.default(""),
  staffIds: staffIds.default([]),
  fee: fee.default(""),
});
export const updateProject = z
  .object({ title, dueDate, managerId, staffIds, status, fee })
  .partial();
export const statusInput = z.object({ status });

export const projectList = listQuery(
  ["client", "service", "fy", "status", "dueDate"],
  "dueDate:asc",
).extend({
  quick: z.enum(["all", "mine", "week", "overdue", "waiting"]).default("all"),
  service: z.string().max(60).optional(),
  fy: fy.optional(),
  status: status.optional(),
  assigneeId: z.union([z.literal("me"), z.uuid()]).optional(),
  clientId: z.uuid().optional(),
  dueFrom: date.optional(),
  dueTo: date.optional(),
});

export type CreateProject = z.output<typeof createProject>;
export type UpdateProject = z.output<typeof updateProject>;
export type ProjectList = z.output<typeof projectList>;
