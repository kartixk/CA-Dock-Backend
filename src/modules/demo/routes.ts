import { Router } from "express";
import { rateLimit } from "../../lib/rateLimit.js";
import { parse } from "../../lib/validate.js";
import { demoSchema } from "./schema.js";
import { createDemoRequest, type DemoDeps } from "./service.js";

export function demoRoutes(deps: DemoDeps) {
  const router = Router();
  router.post("/public/demo", async (req, res) => {
    const input = parse(demoSchema, req.body);
    await rateLimit(deps.db, `demo:${req.ip ?? "unknown"}`, 3, 3600);
    await createDemoRequest(deps, input, (err) => req.log.error({ err }, "demo mail not sent"));
    res.status(201).json({ data: { ok: true } });
  });
  return router;
}
