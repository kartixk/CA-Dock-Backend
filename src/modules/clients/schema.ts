import { z } from "zod";
import { listQuery } from "../../lib/pagination.js";

export const PAN = /^[A-Z]{5}\d{4}[A-Z]$/;
const GSTIN = /^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;

const TAN = /^[A-Z]{4}\d{5}[A-Z]$/;
const CIN = /^[LU]\d{5}[A-Z]{2}\d{4}[A-Z]{3}\d{6}$/;

const text = (max: number) => z.string().trim().max(max);
const upper = z.string().trim().toUpperCase();
const type = z.enum(["INDIVIDUAL", "PROPRIETOR", "FIRM", "COMPANY"]);
const status = z.enum(["ACTIVE", "INACTIVE"]);
const fields = {
  name: text(150).min(2, "Enter the client name"),
  type,
  gstin: z.union([
    z.literal(""),
    upper.pipe(z.string().regex(GSTIN, "Enter a 15-character GSTIN")),
  ]),
  email: z.union([
    z.literal(""),
    z.string().trim().toLowerCase().pipe(z.email("Enter a valid email")),
  ]),
  phone: z.union([
    z.literal(""),
    z
      .string()
      .trim()
      .regex(/^(\+91)?[6-9]\d{9}$/, "Enter a 10-digit mobile number"),
  ]),
  address: text(500),
  state: text(60),
  contactPerson: text(100),
  altPhone: z.union([
    z.literal(""),
    z
      .string()
      .trim()
      .regex(/^(\+91)?[6-9]\d{9}$/, "Enter a 10-digit mobile number"),
  ]),
  city: text(80),
  pincode: z.union([
    z.literal(""),
    z
      .string()
      .trim()
      .regex(/^\d{6}$/, "Enter a 6-digit PIN code"),
  ]),
  dateOfBirth: z.union([
    z.literal(""),
    z.iso
      .date("Choose a date")
      .refine(
        (d) => d <= new Date().toISOString().slice(0, 10),
        "The date cannot be in the future",
      ),
  ]),
  tan: z.union([z.literal(""), upper.pipe(z.string().regex(TAN, "Enter a TAN like ABCD12345E"))]),
  cin: z.union([z.literal(""), upper.pipe(z.string().regex(CIN, "Enter a 21-character CIN"))]),
  aadhaar: z.union([
    z.literal(""),
    z
      .string()
      .transform((v) => v.replace(/[\s-]/g, ""))
      .pipe(z.string().regex(/^[2-9]\d{11}$/, "Enter a 12-digit Aadhaar number")),
  ]),
  notes: text(2000),
  assignedManagerId: z.union([z.literal(""), z.uuid("Choose a manager")]),
};
const pan = upper.pipe(z.string().regex(PAN, "Enter a PAN like ABCDE1234F"));

export const createClient = z.object({
  ...fields,
  pan,
  gstin: fields.gstin.default(""),
  email: fields.email.default(""),
  phone: fields.phone.default(""),
  address: fields.address.default(""),
  state: fields.state.default(""),
  contactPerson: fields.contactPerson.default(""),
  altPhone: fields.altPhone.default(""),
  city: fields.city.default(""),
  pincode: fields.pincode.default(""),
  dateOfBirth: fields.dateOfBirth.default(""),
  tan: fields.tan.default(""),
  cin: fields.cin.default(""),
  aadhaar: fields.aadhaar.default(""),
  notes: fields.notes.default(""),
  assignedManagerId: fields.assignedManagerId.default(""),
});
/** Only what is sent changes. PAN is left out of the edit form unless it is being replaced. */
export const updateClient = z.object({ ...fields, pan, status }).partial();

export const clientFilters = z.object({
  type: type.optional(),
  status: status.optional(),
  managerId: z.uuid().optional(),
});
export const clientList = listQuery(
  ["name", "type", "phone", "manager", "lastActivityAt"],
  "name:asc",
).extend(clientFilters.shape);

export const assignClients = z.object({
  ids: z.array(z.uuid()).min(1).max(100),
  managerId: z.uuid("Choose a manager"),
});
export const noteInput = z.object({ body: text(2000).min(1, "Write a note") });
export const exportQuery = z.object({
  ids: z
    .string()
    .transform((v) => v.split(","))
    .pipe(z.array(z.uuid()).max(100))
    .optional(),
});

export type CreateClient = z.output<typeof createClient>;
export type UpdateClient = z.output<typeof updateClient>;
export type ClientList = z.output<typeof clientList>;
