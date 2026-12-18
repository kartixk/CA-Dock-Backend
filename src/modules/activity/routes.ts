import { Router, type RequestHandler } from "express";
import { z } from "zod";
import type { Db } from "../../lib/db.js";
import { ctxOf } from "../../lib/http.js";
import { parse } from "../../lib/validate.js";
import { allow } from "../../middleware/rbac.js";
import { activityCsv, listActivity } from "./service.js";

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use a date like 2026-12-16");
const filters = z.object({
  from: day,
  to: day,
  userId: z.uuid().optional(),
  clientId: z.uuid().optional(),
  action: z
    .string()
    .regex(/^[A-Z_]{3,40}$/)
    .optional(),
});

export function activityRoutes(db: Db, session: RequestHandler) {
  const admin = [session, allow("ADMIN")];
  return Router()
    .get("/activity", ...admin, async (req, res) => {
      const q = parse(
        filters.extend({
          page: z.coerce.number().int().min(1).default(1),
          pageSize: z.coerce.number().int().min(1).max(100).default(50),
        }),
        req.query,
      );
      const { rows, total, ...rest } = await listActivity(db, ctxOf(req), q);
      res.json({ data: { rows, ...rest }, meta: { page: q.page, pageSize: q.pageSize, total } });
    })
    .get("/activity/export", ...admin, async (req, res) => {
      const q = parse(filters, req.query);
      res
        .type("text/csv")
        .set("Content-Disposition", `attachment; filename="activity-${q.from}-to-${q.to}.csv"`)
        .send(await activityCsv(db, ctxOf(req), q));
    });
}
