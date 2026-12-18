import { Router, type RequestHandler } from "express";
import type { Db } from "../../lib/db.js";
import { ctxOf } from "../../lib/http.js";
import { allow } from "../../middleware/rbac.js";
import { dashboard } from "./service.js";

export function dashboardRoutes(db: Db, session: RequestHandler) {
  return Router().get("/dashboard", session, allow("ADMIN", "MANAGER"), async (req, res) => {
    res.json({ data: await dashboard(db, ctxOf(req)) });
  });
}
