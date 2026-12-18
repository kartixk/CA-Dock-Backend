import { z } from "zod";
import { listQuery } from "../../lib/pagination.js";

const id = z.uuid("Invalid id");
const priority = z.enum(["NORMAL", "URGENT"]);
const status = z.enum(["OPEN", "IN_PROGRESS", "DONE"]);

export const taskList = listQuery(
  ["dueDate", "title", "status", "priority", "createdAt"],
  "dueDate:asc",
).extend({
  due: z.enum(["all", "today", "overdue", "week"]).default("all"),
  /** `me` or a user id. Staff always see only their own tasks. */
  assignee: z.union([z.literal("me"), id]).optional(),
  clientId: id.optional(),
  projectId: id.optional(),
  priority: priority.optional(),
  status: status.optional(),
});
export type TaskList = z.output<typeof taskList>;

export const taskStatus = z.object({ status });

const date = z.iso.date("Use a date like 2026-12-31");
export const taskCreate = z.object({
  title: z.string().trim().min(2, "Enter a title").max(150),
  description: z.string().trim().max(2000).optional(),
  projectId: id.optional(),
  nodeKey: z.string().max(100).optional(),
  assigneeId: id,
  dueDate: date.optional(),
  priority: priority.default("NORMAL"),
});
export type TaskCreate = z.output<typeof taskCreate>;

/** Managers and admins may change everything; staff only the status (checked in the service). */
export const taskUpdate = z.object({
  title: z.string().trim().min(2, "Enter a title").max(150).optional(),
  description: z.string().trim().max(2000).nullable().optional(),
  projectId: id.nullable().optional(),
  nodeKey: z.string().max(100).nullable().optional(),
  assigneeId: id.optional(),
  dueDate: date.nullable().optional(),
  priority: priority.optional(),
  status: status.optional(),
});
export type TaskUpdate = z.output<typeof taskUpdate>;

export const commentInput = z.object({
  body: z.string().trim().min(1, "Write a comment").max(2000),
});
