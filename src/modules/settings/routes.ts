import { Router, type RequestHandler } from "express";
import { z } from "zod";
import { ctxOf } from "../../lib/http.js";
import { parse } from "../../lib/validate.js";
import { allow } from "../../middleware/rbac.js";
import {
  auditLog,
  checkDomain,
  domainInput,
  getSettings,
  localisationInput,
  preferences,
  securityInput,
  servicesInput,
  setDomain,
  setLocalisation,
  setSecurity,
  setServices,
  setWorkingHours,
  workingHoursInput,
  type SettingsDeps,
} from "./service.js";

export function settingsRoutes(deps: SettingsDeps, session: RequestHandler) {
  const { db } = deps;
  const admin = [session, allow("ADMIN")];
  const ok = { data: { ok: true } };
  return Router()
    .get("/preferences", session, async (req, res) => {
      res.json({ data: await preferences(db, ctxOf(req)) });
    })
    .get("/settings", ...admin, async (req, res) => {
      res.json({ data: await getSettings(db, ctxOf(req)) });
    })
    .put("/settings/working-hours", ...admin, async (req, res) => {
      await setWorkingHours(db, ctxOf(req), parse(workingHoursInput, req.body));
      res.json(ok);
    })
    .put("/settings/security", ...admin, async (req, res) => {
      await setSecurity(db, ctxOf(req), parse(securityInput, req.body));
      res.json(ok);
    })
    .put("/settings/localisation", ...admin, async (req, res) => {
      await setLocalisation(db, ctxOf(req), parse(localisationInput, req.body));
      res.json(ok);
    })
    .put("/settings/services", ...admin, async (req, res) => {
      await setServices(db, ctxOf(req), parse(servicesInput, req.body));
      res.json(ok);
    })
    .put("/settings/email-domain", ...admin, async (req, res) => {
      await setDomain(deps, ctxOf(req), parse(domainInput, req.body));
      res.json(ok);
    })
    .post("/settings/email-domain/check", ...admin, async (req, res) => {
      res.json({ data: await checkDomain(deps, ctxOf(req)) });
    })
    .get("/settings/audit-log", ...admin, async (req, res) => {
      const q = parse(
        z.object({
          page: z.coerce.number().int().min(1).default(1),
          pageSize: z.coerce.number().int().min(1).max(100).default(25),
        }),
        req.query,
      );
      const { rows, total } = await auditLog(db, ctxOf(req), q.page, q.pageSize);
      res.json({ data: rows, meta: { page: q.page, pageSize: q.pageSize, total } });
    });
}
