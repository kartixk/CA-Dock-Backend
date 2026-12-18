import { z } from "zod";

export const nodeParams = z.object({ id: z.uuid("Invalid id"), key: z.string().max(100) });
export const nodeChange = z.object({
  status: z.enum(["PENDING", "IN_PROGRESS", "DONE", "NOT_APPLICABLE"]).optional(),
  note: z.string().trim().max(1000).optional(),
  overrideReason: z.string().trim().min(3, "Give a reason").max(300).optional(),
});
