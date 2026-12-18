import { z } from "zod";
import { listQuery } from "../../lib/pagination.js";

export const referralQuery = listQuery(["createdAt", "status"], "createdAt:desc").extend({
  status: z.enum(["INVITED", "SIGNED_UP", "PAID", "REWARDED", "REJECTED"]).optional(),
});

export const creditQuery = listQuery(["createdAt", "months"], "createdAt:desc");

/** PRD "Referral program" rule 6: the owner can grant a credit by hand. */
export const creditSchema = z.object({
  firmId: z.uuid("Choose a firm"),
  months: z.coerce.number().int("Whole months only").min(1, "At least 1").max(12, "At most 12"),
  reason: z.string().trim().min(3, "Say why").max(200),
});
