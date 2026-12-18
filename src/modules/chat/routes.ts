import { Router, type RequestHandler } from "express";
import { z } from "zod";
import { ctxOf } from "../../lib/http.js";
import { parse } from "../../lib/validate.js";
import * as service from "./service.js";

const id = z.uuid("Invalid id");

export function chatRoutes(deps: service.ChatDeps, session: RequestHandler) {
  return Router()
    .get("/chat/channels", session, async (req, res) => {
      res.json({ data: await service.listChannels(deps, ctxOf(req)) });
    })
    .get("/chat/people", session, async (req, res) => {
      res.json({ data: await service.people(deps, ctxOf(req)) });
    })
    .get("/chat/channels/:id/messages", session, async (req, res) => {
      const { id: channelId } = parse(z.object({ id }), req.params);
      const query = parse(
        z.object({ before: id.optional(), q: z.string().trim().max(100).optional() }),
        req.query,
      );
      res.json({ data: await service.history(deps, ctxOf(req), channelId, query) });
    })
    .post("/chat/groups", session, async (req, res) => {
      const input = parse(
        z.object({
          name: z.string().trim().min(2, "Give the group a name").max(60),
          memberIds: z.array(id).min(1, "Pick at least one person").max(99),
        }),
        req.body,
      );
      res.status(201).json({ data: await service.createGroup(deps, ctxOf(req), input) });
    })
    .post("/chat/dm", session, async (req, res) => {
      const { userId } = parse(z.object({ userId: id }), req.body);
      res.json({ data: await service.openDirect(deps, ctxOf(req), userId) });
    });
}
