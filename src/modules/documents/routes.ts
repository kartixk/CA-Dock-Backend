import { Router, type RequestHandler } from "express";
import { allow } from "../../middleware/rbac.js";
import { documentController } from "./controller.js";
import type { DocumentDeps } from "./service.js";

export function documentRoutes(deps: DocumentDeps, session: RequestHandler) {
  const c = documentController(deps);
  const editors = [session, allow("ADMIN", "MANAGER")];
  return Router()
    .get("/documents", session, c.queue)
    .get("/projects/:id/documents", session, c.forProject)
    .post("/documents/sign", session, c.sign)
    .post("/documents/complete", session, c.complete)
    .get("/documents/:id/download", session, c.download)
    .post("/documents/:id/accept", session, c.accept)
    .post("/documents/:id/reject", session, c.reject)
    .patch("/documents/:id", ...editors, c.move)
    .delete("/documents/:id", ...editors, c.remove);
}
