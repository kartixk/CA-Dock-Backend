import { Router, type RequestHandler } from "express";
import { z } from "zod";
import { todayIst } from "../../lib/dates.js";
import { ctxOf } from "../../lib/http.js";
import { parse } from "../../lib/validate.js";
import { deadlines, type DeadlineDeps } from "./service.js";

const query = z.object({
  month: z
    .string()
    .regex(/^\d{4}-(0[1-9]|1[0-2])$/, "Use a month like 2026-12")
    .default(() => todayIst().toISOString().slice(0, 7)),
});

export function deadlineRoutes(deps: DeadlineDeps, session: RequestHandler) {
  return Router().get("/deadlines", session, async (req, res) => {
    res.json({ data: await deadlines(deps, ctxOf(req), parse(query, req.query).month) });
  });
}
