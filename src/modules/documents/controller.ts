import type { Request, Response } from "express";
import { z } from "zod";
import { ctxOf } from "../../lib/http.js";
import { parse } from "../../lib/validate.js";
import { findProject } from "../projects/index.js";
import { completeUpload, signUpload } from "./intake.js";
import * as schema from "./schema.js";
import * as service from "./service.js";

const idOf = (req: Request) => parse(z.object({ id: z.uuid("Invalid id") }), req.params).id;

export const documentController = (deps: service.DocumentDeps) => ({
  queue: async (req: Request, res: Response) => {
    const query = parse(schema.queueQuery, req.query);
    const { rows, total } = await service.reviewQueue(deps, ctxOf(req), query);
    res.json({ data: rows, meta: { page: query.page, pageSize: query.pageSize, total } });
  },
  forProject: async (req: Request, res: Response) => {
    res.json({ data: await service.listProjectDocuments(deps, ctxOf(req), idOf(req)) });
  },
  sign: async (req: Request, res: Response) => {
    const input = parse(schema.signInput, req.body);
    await findProject(deps.db, ctxOf(req), input.projectId);
    res.json({ data: await signUpload(deps, ctxOf(req), input) });
  },
  complete: async (req: Request, res: Response) => {
    const ctx = ctxOf(req);
    const { ticket } = parse(schema.completeInput, req.body);
    res.status(201).json({ data: await completeUpload(deps, ctx, ticket, { linkId: null }) });
  },
  download: async (req: Request, res: Response) => {
    const inline = req.query.inline === "1";
    res.json({ data: await service.downloadUrl(deps, ctxOf(req), idOf(req), inline, req.ip) });
  },
  accept: async (req: Request, res: Response) => {
    await service.accept(deps, ctxOf(req), idOf(req));
    res.json({ data: { ok: true } });
  },
  reject: async (req: Request, res: Response) => {
    const id = idOf(req);
    const { reason } = parse(schema.rejectInput, req.body);
    res.json({ data: await service.reject(deps, ctxOf(req), id, reason) });
  },
  move: async (req: Request, res: Response) => {
    const id = idOf(req);
    await service.move(deps, ctxOf(req), id, parse(schema.moveInput, req.body).nodeKey);
    res.json({ data: { ok: true } });
  },
  remove: async (req: Request, res: Response) => {
    await service.remove(deps, ctxOf(req), idOf(req), req.ip);
    res.json({ data: { ok: true } });
  },
});
