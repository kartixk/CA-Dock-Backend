import type { Request, Response } from "express";
import { z } from "zod";
import { ctxOf } from "../../lib/http.js";
import { parse } from "../../lib/validate.js";
import * as schema from "./schema.js";
import * as service from "./service.js";

const idOf = (req: Request) => parse(z.object({ id: z.uuid("Invalid id") }), req.params).id;

export const projectController = (deps: service.ProjectDeps) => ({
  list: async (req: Request, res: Response) => {
    const query = parse(schema.projectList, req.query);
    const { rows, total } = await service.listProjects(deps, ctxOf(req), query);
    res.json({ data: rows, meta: { page: query.page, pageSize: query.pageSize, total } });
  },
  create: async (req: Request, res: Response) => {
    const input = parse(schema.createProject, req.body);
    res.status(201).json({ data: await service.createProject(deps, ctxOf(req), input) });
  },
  get: async (req: Request, res: Response) => {
    res.json({ data: await service.getProject(deps, ctxOf(req), idOf(req)) });
  },
  update: async (req: Request, res: Response) => {
    const id = idOf(req);
    await service.updateProject(deps, ctxOf(req), id, parse(schema.updateProject, req.body));
    res.json({ data: { ok: true } });
  },
  status: async (req: Request, res: Response) => {
    const id = idOf(req);
    await service.updateProject(deps, ctxOf(req), id, parse(schema.statusInput, req.body));
    res.json({ data: { ok: true } });
  },
  templates: async (req: Request, res: Response) => {
    res.json({ data: await service.listTemplates(deps, ctxOf(req)) });
  },
  template: async (req: Request, res: Response) => {
    const { key } = parse(z.object({ key: z.string().max(60) }), req.params);
    const { fy } = parse(z.object({ fy: z.string().max(7).optional() }), req.query);
    res.json({ data: await service.getTemplate(deps, ctxOf(req), key, fy) });
  },
});
