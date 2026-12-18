import { Router, type RequestHandler } from "express";
import { allow } from "../../middleware/rbac.js";
import { projectController } from "./controller.js";
import type { ProjectDeps } from "./service.js";

export function projectRoutes(deps: ProjectDeps, session: RequestHandler) {
  const c = projectController(deps);
  const editors = [session, allow("ADMIN", "MANAGER")];
  return Router()
    .get("/projects", session, c.list)
    .post("/projects", ...editors, c.create)
    .get("/projects/:id", session, c.get)
    .patch("/projects/:id", ...editors, c.update)
    .patch("/projects/:id/status", ...editors, c.status)
    .get("/templates", session, c.templates)
    .get("/templates/:key", session, c.template);
}
