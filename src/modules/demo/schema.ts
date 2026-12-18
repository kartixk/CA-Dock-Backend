import { z } from "zod";
import { listQuery } from "../../lib/pagination.js";
import { phoneSchema } from "../invites/index.js";

const text = (message: string) => z.string().trim().min(2, message).max(120);

export const STAFF_BANDS = ["1-3", "4-10", "11-25", "25+"] as const;

/** PRD S02. */
export const demoSchema = z.object({
  name: text("Enter your full name"),
  firmName: text("Enter your firm's name"),
  email: z.string().trim().toLowerCase().pipe(z.email("Enter a valid email")),
  phone: phoneSchema,
  city: text("Enter your city"),
  staffBand: z.enum(STAFF_BANDS, "Choose the number of staff"),
  message: z.string().trim().max(1000).optional(),
  /** Hidden from people; only a bot fills it in. */
  website: z.string().max(200).optional(),
});

export const demoQuery = listQuery(["createdAt", "firmName", "status"], "createdAt:desc").extend({
  status: z.enum(["NEW", "CONTACTED", "CLOSED"]).optional(),
});

export const demoChangeSchema = z.object({ status: z.enum(["NEW", "CONTACTED", "CLOSED"]) });
