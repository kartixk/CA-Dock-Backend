import type { Request, Response } from "express";
import { z } from "zod";
import { ctxOf } from "../../lib/http.js";
import { parse } from "../../lib/validate.js";
import { nodeChange, nodeParams } from "./schema.js";
import * as service from "./service.js";

const projectId = (req: Request) => parse(z.object({ id: z.uuid("Invalid id") }), req.params).id;

export const nodeController = (deps: service.NodeDeps) => ({
  list: async (req: Request, res: Response) => {
    res.json({ data: await service.getChecklist(deps, ctxOf(req), projectId(req)) });
  },
  change: async (req: Request, res: Response) => {
    const { id, key } = parse(nodeParams, req.params);
    await service.changeNode(deps, ctxOf(req), id, key, parse(nodeChange, req.body));
    res.json({ data: { ok: true } });
  },
  history: async (req: Request, res: Response) => {
    const { id, key } = parse(nodeParams, req.params);
    res.json({ data: await service.nodeHistory(deps, ctxOf(req), id, key) });
  },
  activity: async (req: Request, res: Response) => {
    res.json({ data: await service.projectActivity(deps, ctxOf(req), projectId(req)) });
  },
});
