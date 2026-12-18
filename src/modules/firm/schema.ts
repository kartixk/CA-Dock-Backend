import { z } from "zod";

const text = (max: number) => z.string().trim().max(max);

export const firmDetails = z.object({
  name: text(150).min(2, "Enter the firm name"),
  registrationNumber: text(50).optional(),
  gstin: z
    .union([
      z.literal(""),
      z
        .string()
        .trim()
        .toUpperCase()
        .regex(/^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/, "Enter a 15-character GSTIN"),
    ])
    .optional(),
  address: text(500).min(5, "Enter the address"),
  state: text(60).min(2, "Choose a state"),
  city: text(80).min(2, "Enter the city"),
  phone: z
    .string()
    .trim()
    .regex(/^(\+91)?[6-9]\d{9}$/, "Enter a 10-digit mobile number"),
});

export const SERVICE_KEYS = [
  "gst_monthly",
  "tds_quarterly",
  "itr_individual_no_audit",
  "bookkeeping_monthly",
  "company_incorporation",
] as const;
export const services = z.object({
  services: z.array(z.enum(SERVICE_KEYS)).min(1, "Choose at least one service"),
});
export const domain = z.object({
  emailDomain: z.union([
    z.literal(""),
    z
      .string()
      .trim()
      .toLowerCase()
      .regex(/^(?=.{4,100}$)([a-z0-9-]+\.)+[a-z]{2,}$/, "Enter a domain like sharmaca.in"),
  ]),
});
