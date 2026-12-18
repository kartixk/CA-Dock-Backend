import { Router, type RequestHandler } from "express";
import { z } from "zod";
import { ctxOf } from "../../lib/http.js";
import { parse } from "../../lib/validate.js";
import * as service from "./service.js";

const idParams = z.object({ id: z.uuid("Invalid id") });

export function notificationRoutes(deps: service.NotificationDeps, session: RequestHandler) {
  return Router()
    .get("/notifications", session, async (req, res) => {
      res.json({ data: await service.listNotifications(deps, ctxOf(req)) });
    })
    .get("/notifications/unread", session, async (req, res) => {
      res.json({ data: { unread: await service.unreadCount(deps, ctxOf(req)) } });
    })
    .post("/notifications/read-all", session, async (req, res) => {
      await service.markAllRead(deps, ctxOf(req));
      res.json({ data: { ok: true } });
    })
    .post("/notifications/:id/read", session, async (req, res) => {
      await service.markRead(deps, ctxOf(req), parse(idParams, req.params).id);
      res.json({ data: { ok: true } });
    });
}
