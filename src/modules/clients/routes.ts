import { Router, type RequestHandler } from "express";
import { allow } from "../../middleware/rbac.js";
import { clientController } from "./controller.js";
import type { ClientDeps } from "./service.js";

export function clientRoutes(deps: ClientDeps, session: RequestHandler) {
  const c = clientController(deps);
  const any = [session];
  const editors = [session, allow("ADMIN", "MANAGER")];
  return Router()
    .get("/clients", ...any, c.list)
    .post("/clients", ...editors, c.create)
    .get("/clients/export", ...editors, c.export)
    .post("/clients/assign", ...editors, c.assign)
    .get("/clients/:id", ...any, c.get)
    .patch("/clients/:id", ...editors, c.update)
    .post("/clients/:id/reveal-pan", ...editors, c.reveal)
    .post("/clients/:id/reveal-aadhaar", ...editors, c.revealAadhaar)
    .get("/clients/:id/notes", ...any, c.notes)
    .post("/clients/:id/notes", ...any, c.addNote)
    .get("/clients/:id/documents", ...any, c.documents);
}
