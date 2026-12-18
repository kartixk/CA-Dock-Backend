import type { Request, Response } from "express";
import { z } from "zod";
import { ctxOf } from "../../lib/http.js";
import { parse } from "../../lib/validate.js";
import { clientLinkInput, linkOptions, projectIdsInput, sendInput } from "./schema.js";
import * as service from "./service.js";

const idOf = (req: Request) => parse(z.object({ id: z.uuid("Invalid id") }), req.params).id;

export const linkController = (deps: service.LinkDeps) => ({
  get: async (req: Request, res: Response) => {
    res.json({ data: await service.getLink(deps, ctxOf(req), idOf(req)) });
  },
  create: async (req: Request, res: Response) => {
    const id = idOf(req);
    await service.createLink(deps, ctxOf(req), id, parse(linkOptions, req.body));
    res.status(201).json({ data: { ok: true } });
  },
  revoke: async (req: Request, res: Response) => {
    await service.revokeLink(deps, ctxOf(req), idOf(req));
    res.json({ data: { ok: true } });
  },
  send: async (req: Request, res: Response) => {
    const id = idOf(req);
    await service.sendLink(deps, ctxOf(req), id, parse(sendInput, req.body));
    res.json({ data: { ok: true } });
  },
  getClient: async (req: Request, res: Response) => {
    res.json({ data: await service.getClientLink(deps, ctxOf(req), idOf(req)) });
  },
  createClient: async (req: Request, res: Response) => {
    const { projectIds, ...options } = parse(clientLinkInput, req.body);
    await service.createClientLink(deps, ctxOf(req), idOf(req), projectIds, options);
    res.status(201).json({ data: { ok: true } });
  },
  setClientProjects: async (req: Request, res: Response) => {
    const { projectIds } = parse(projectIdsInput, req.body);
    await service.setClientLinkProjects(deps, ctxOf(req), idOf(req), projectIds);
    res.json({ data: { ok: true } });
  },
  revokeClient: async (req: Request, res: Response) => {
    await service.revokeClientLink(deps, ctxOf(req), idOf(req));
    res.json({ data: { ok: true } });
  },
  sendClient: async (req: Request, res: Response) => {
    await service.sendClientLink(deps, ctxOf(req), idOf(req), parse(sendInput, req.body));
    res.json({ data: { ok: true } });
  },
});
