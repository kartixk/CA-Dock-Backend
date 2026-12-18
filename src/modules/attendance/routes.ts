import { Router, type RequestHandler } from "express";
import { z } from "zod";
import type { Db } from "../../lib/db.js";
import { ctxOf } from "../../lib/http.js";
import { parse } from "../../lib/validate.js";
import { allow } from "../../middleware/rbac.js";
import { attendanceCsv, attendanceFor, loginEventsOf } from "./service.js";

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use a date like 2026-12-16");
const range = z.object({ from: day, to: day, userId: z.uuid().optional() });

export function attendanceRoutes(db: Db, session: RequestHandler) {
  const admin = [session, allow("ADMIN")];
  return Router()
    .get("/attendance", ...admin, async (req, res) => {
      const q = parse(range, req.query);
      res.json({ data: await attendanceFor(db, ctxOf(req), q, q.userId) });
    })
    .get("/attendance/events", ...admin, async (req, res) => {
      const q = parse(z.object({ userId: z.uuid(), date: day }), req.query);
      res.json({ data: await loginEventsOf(db, ctxOf(req), q.userId, q.date) });
    })
    .get("/attendance/export", ...admin, async (req, res) => {
      const q = parse(range, req.query);
      const csv = await attendanceCsv(db, ctxOf(req), q, q.userId);
      res
        .type("text/csv")
        .set("Content-Disposition", `attachment; filename="attendance-${q.from}-to-${q.to}.csv"`)
        .send(csv);
    });
}
