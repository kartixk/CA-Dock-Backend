import { Router, type RequestHandler } from "express";
import { allow } from "../../middleware/rbac.js";
import { linkController } from "./controller.js";
import type { LinkDeps } from "./service.js";

export function uploadLinkRoutes(deps: LinkDeps, session: RequestHandler) {
  const c = linkController(deps);
  const editors = [session, allow("ADMIN", "MANAGER")];
  return Router()
    .get("/projects/:id/upload-link", ...editors, c.get)
    .post("/projects/:id/upload-link", ...editors, c.create)
    .delete("/projects/:id/upload-link", ...editors, c.revoke)
    .post("/projects/:id/upload-link/send", ...editors, c.send)
    .get("/clients/:id/upload-link", ...editors, c.getClient)
    .post("/clients/:id/upload-link", ...editors, c.createClient)
    .patch("/clients/:id/upload-link", ...editors, c.setClientProjects)
    .delete("/clients/:id/upload-link", ...editors, c.revokeClient)
    .post("/clients/:id/upload-link/send", ...editors, c.sendClient);
}
