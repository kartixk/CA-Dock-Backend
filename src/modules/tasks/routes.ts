import { Router, type RequestHandler } from "express";
import { allow } from "../../middleware/rbac.js";
import { taskController } from "./controller.js";
import type { TaskDeps } from "./service.js";

export function taskRoutes(deps: TaskDeps, session: RequestHandler) {
  const c = taskController(deps);
  return Router()
    .get("/tasks", session, c.list)
    .post("/tasks", session, allow("ADMIN", "MANAGER"), c.create)
    .get("/tasks/:id", session, c.get)
    .patch("/tasks/:id", session, c.update)
    .post("/tasks/:id/comments", session, c.comment);
}
