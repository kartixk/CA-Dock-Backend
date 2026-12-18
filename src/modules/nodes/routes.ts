import { Router, type RequestHandler } from "express";
import { nodeController } from "./controller.js";
import type { NodeDeps } from "./service.js";

/** Staff and above; the service limits staff to their own projects. */
export function nodeRoutes(deps: NodeDeps, session: RequestHandler) {
  const c = nodeController(deps);
  return Router()
    .get("/projects/:id/nodes", session, c.list)
    .patch("/projects/:id/nodes/:key", session, c.change)
    .get("/projects/:id/nodes/:key/history", session, c.history)
    .get("/projects/:id/activity", session, c.activity);
}
