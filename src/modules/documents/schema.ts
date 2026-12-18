import { z } from "zod";
import { MAX_FILE_BYTES, fileType } from "../../lib/files.js";
import { listQuery } from "../../lib/pagination.js";

export const fileInput = z.object({
  name: z
    .string()
    .trim()
    .min(1, "Choose a file")
    .max(200)
    .refine((n) => fileType(n), "Only PDF, JPG, PNG, XLSX, DOCX and ZIP files are allowed"),
  size: z
    .number()
    .int()
    .min(1, "The file is empty")
    .max(MAX_FILE_BYTES, "Files must be 25 MB or smaller"),
  nodeKey: z.string().max(100).nullish(),
});
export const signInput = fileInput.extend({ projectId: z.uuid() });
export const completeInput = z.object({ ticket: z.string().max(2000) });
export const rejectInput = z.object({ reason: z.string().trim().min(3, "Give a reason").max(300) });
export const moveInput = z.object({ nodeKey: z.string().max(100).nullable() });
export const queueQuery = listQuery(["createdAt"], "createdAt:desc").extend({
  status: z.enum(["RECEIVED", "ACCEPTED", "REJECTED"]).default("RECEIVED"),
  projectId: z.uuid().optional(),
  assigneeId: z.uuid().optional(),
});
