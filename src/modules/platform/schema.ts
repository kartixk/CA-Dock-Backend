import { z } from "zod";
import { listQuery } from "../../lib/pagination.js";

const email = z.string().trim().toLowerCase().pipe(z.email("Enter a valid email"));
const code = z.string().regex(/^\d{6}$/, "Enter the 6-digit code");
const plan = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z][A-Z ]{1,19}$/, "Use 2 to 20 letters");

export const requestSchema = z.object({ email });
export const verifySchema = z.object({ email, code });
export const totpSchema = z.object({ ticket: z.string().max(1000), code });

export const firmQuery = listQuery(
  ["name", "plan", "status", "createdAt"],
  "createdAt:desc",
).extend({ status: z.enum(["ACTIVE", "SUSPENDED"]).optional() });

export const newFirmSchema = z.object({
  name: z.string().trim().min(2, "Enter the firm name").max(120),
  adminName: z.string().trim().min(2, "Enter the admin's name").max(120),
  adminEmail: email,
  plan: plan.default("STARTER"),
});

export const firmChangeSchema = z
  .object({
    status: z.enum(["ACTIVE", "SUSPENDED"]).optional(),
    plan: plan.optional(),
    name: z.string().trim().min(2, "Enter the firm name").max(120).optional(),
    /** Only while the admin has not joined yet. */
    adminEmail: email.optional(),
  })
  .refine((v) => v.status || v.plan || v.name || v.adminEmail, "Nothing to change");
