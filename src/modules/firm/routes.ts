import { Router, type RequestHandler } from "express";
import type { Db } from "../../lib/db.js";
import { ctxOf } from "../../lib/http.js";
import { parse } from "../../lib/validate.js";
import { allow } from "../../middleware/rbac.js";
import { firmDetails } from "./schema.js";
import { getFirm, updateDetails } from "./service.js";

export function firmRoutes(db: Db, masterKey: Buffer, session: RequestHandler) {
  const admin = [session, allow("ADMIN")];
  return Router()
    .get("/firm", ...admin, async (req, res) => {
      res.json({ data: await getFirm(db, masterKey, ctxOf(req)) });
    })
    .patch("/firm", ...admin, async (req, res) => {
      await updateDetails(db, masterKey, ctxOf(req), parse(firmDetails, req.body));
      res.json({ data: { ok: true } });
    });
}
