import type { Request, Response } from "express";
import { z } from "zod";
import { ctxOf } from "../../lib/http.js";
import { parse } from "../../lib/validate.js";
import * as schema from "./schema.js";
import * as service from "./service.js";

const idOf = (req: Request) => parse(z.object({ id: z.uuid("Invalid id") }), req.params).id;

export const taskController = (deps: service.TaskDeps) => ({
  list: async (req: Request, res: Response) => {
    const query = parse(schema.taskList, req.query);
    const { rows, total } = await service.listTasks(deps, ctxOf(req), query);
    res.json({ data: rows, meta: { page: query.page, pageSize: query.pageSize, total } });
  },
  get: async (req: Request, res: Response) => {
    res.json({ data: await service.getTask(deps, ctxOf(req), idOf(req)) });
  },
  create: async (req: Request, res: Response) => {
    const out = await service.createTask(deps, ctxOf(req), parse(schema.taskCreate, req.body));
    res.status(201).json({ data: out });
  },
  update: async (req: Request, res: Response) => {
    await service.updateTask(deps, ctxOf(req), idOf(req), parse(schema.taskUpdate, req.body));
    res.json({ data: { ok: true } });
  },
  comment: async (req: Request, res: Response) => {
    const out = await service.addComment(
      deps,
      ctxOf(req),
      idOf(req),
      parse(schema.commentInput, req.body).body,
    );
    res.status(201).json({ data: out });
  },
});
