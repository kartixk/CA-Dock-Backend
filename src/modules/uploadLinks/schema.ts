import { z } from "zod";

export const linkOptions = z.object({
  expiryDays: z.union([z.literal(7), z.literal(30), z.literal(90)]).default(30),
  pin: z.union([z.literal(""), z.string().regex(/^\d{4}$/, "The PIN is 4 digits")]).default(""),
  maxFiles: z.number().int().min(1).max(500).default(100),
});
export const sendInput = z.object({
  subject: z.string().trim().min(3, "Enter a subject").max(150),
  message: z.string().trim().min(3, "Enter a message").max(2000),
});
export const clientLinkInput = linkOptions.extend({
  projectIds: z.array(z.uuid("Invalid id")).max(100),
});
export const projectIdsInput = z.object({ projectIds: z.array(z.uuid("Invalid id")).max(100) });
