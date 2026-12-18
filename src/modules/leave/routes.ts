import { Router, type RequestHandler } from "express";
import { z } from "zod";
import type { Db } from "../../lib/db.js";
import { financialYearBounds } from "../../lib/dates.js";
import { ctxOf } from "../../lib/http.js";
import { parse } from "../../lib/validate.js";
import { allow } from "../../middleware/rbac.js";
import { decideLeave, listLeave, myLeave, requestLeave } from "./service.js";

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Choose a date");
const request = z.object({
  fromDate: day,
  toDate: day,
  reason: z.string().trim().min(3, "Write a short reason").max(500),
});
const id = z.object({ id: z.uuid("Invalid id") });

export function leaveRoutes(db: Db, session: RequestHandler) {
  const admin = [session, allow("ADMIN")];
  return Router()
    .get("/leave/mine", session, async (req, res) => {
      const [from, to] = financialYearBounds();
      res.json({ data: await myLeave(db, ctxOf(req), from, to) });
    })
    .post("/leave", session, async (req, res) => {
      res.status(201).json({ data: await requestLeave(db, ctxOf(req), parse(request, req.body)) });
    })
    .get("/leave", ...admin, async (req, res) => {
      const { status } = parse(
        z.object({ status: z.enum(["PENDING", "APPROVED", "REJECTED"]).optional() }),
        req.query,
      );
      res.json({ data: await listLeave(db, ctxOf(req), status) });
    })
    .post("/leave/:id/approve", ...admin, async (req, res) => {
      await decideLeave(db, ctxOf(req), parse(id, req.params).id, "APPROVED");
      res.json({ data: { ok: true } });
    })
    .post("/leave/:id/reject", ...admin, async (req, res) => {
      await decideLeave(db, ctxOf(req), parse(id, req.params).id, "REJECTED");
      res.json({ data: { ok: true } });
    });
}
