import { Router, type RequestHandler } from "express";
import { z } from "zod";
import { ctxOf } from "../../lib/http.js";
import { listQuery } from "../../lib/pagination.js";
import { parse } from "../../lib/validate.js";
import { allow } from "../../middleware/rbac.js";
import { endSessions } from "../auth/index.js";
import {
  changeUser,
  inviteUser,
  listUsers,
  resendInvite,
  userOptions,
  type UsersDeps,
} from "./service.js";

export const inviteeSchema = z.object({
  name: z.string().trim().min(2, "Enter a name").max(100),
  email: z.string().trim().toLowerCase().pipe(z.email("Enter a valid email")),
  role: z.enum(["MANAGER", "STAFF"]),
});
const idParams = z.object({ id: z.uuid("Invalid id") });

export function userRoutes(deps: UsersDeps, session: RequestHandler) {
  const admin = [session, allow("ADMIN")];
  return Router()
    .get("/users/options", session, allow("ADMIN", "MANAGER"), async (req, res) => {
      res.json({ data: await userOptions(deps.db, ctxOf(req)) });
    })
    .get("/users", ...admin, async (req, res) => {
      const query = parse(
        listQuery(["name", "email", "role", "status", "lastLoginAt"], "name:asc"),
        req.query,
      );
      const { rows, total } = await listUsers(deps.db, ctxOf(req), query);
      res.json({ data: rows, meta: { page: query.page, pageSize: query.pageSize, total } });
    })
    .post("/users/invite", ...admin, async (req, res) => {
      res
        .status(201)
        .json({ data: await inviteUser(deps, ctxOf(req), parse(inviteeSchema, req.body)) });
    })
    .patch("/users/:id", ...admin, async (req, res) => {
      const { id } = parse(idParams, req.params);
      const { role } = parse(z.object({ role: z.enum(["ADMIN", "MANAGER", "STAFF"]) }), req.body);
      await changeUser(deps.db, ctxOf(req), id, { role });
      res.json({ data: { ok: true } });
    })
    .post("/users/:id/suspend", ...admin, async (req, res) => {
      const { id } = parse(idParams, req.params);
      await changeUser(deps.db, ctxOf(req), id, { status: "SUSPENDED" });
      // changeUser already proved the user is in this firm.
      await endSessions(deps.db, { userId: id });
      res.json({ data: { ok: true } });
    })
    .post("/users/:id/reactivate", ...admin, async (req, res) => {
      const { id } = parse(idParams, req.params);
      await changeUser(deps.db, ctxOf(req), id, { status: "ACTIVE" });
      res.json({ data: { ok: true } });
    })
    .post("/users/:id/resend-invite", ...admin, async (req, res) => {
      const { id } = parse(idParams, req.params);
      await resendInvite(deps, ctxOf(req), id);
      res.json({ data: { ok: true } });
    });
}
