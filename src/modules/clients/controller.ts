import type { Request, Response } from "express";
import { z } from "zod";
import { ctxOf } from "../../lib/http.js";
import { parse } from "../../lib/validate.js";
import * as schema from "./schema.js";
import * as service from "./service.js";

// Lets spreadsheet programs read the file as UTF-8.
const BOM = String.fromCharCode(0xfeff);
const idParams = z.object({ id: z.uuid("Invalid id") });
const idOf = (req: Request) => parse(idParams, req.params).id;

export const clientController = (deps: service.ClientDeps) => ({
  list: async (req: Request, res: Response) => {
    const query = parse(schema.clientList, req.query);
    const { rows, total } = await service.listClients(deps, ctxOf(req), query);
    res.json({ data: rows, meta: { page: query.page, pageSize: query.pageSize, total } });
  },
  create: async (req: Request, res: Response) => {
    const input = parse(schema.createClient, req.body);
    res.status(201).json({ data: await service.addClient(deps, ctxOf(req), input) });
  },
  get: async (req: Request, res: Response) => {
    res.json({ data: await service.getClient(deps, ctxOf(req), idOf(req)) });
  },
  update: async (req: Request, res: Response) => {
    const id = idOf(req);
    await service.editClient(deps, ctxOf(req), id, parse(schema.updateClient, req.body));
    res.json({ data: { ok: true } });
  },
  revealAadhaar: async (req: Request, res: Response) => {
    res.json({ data: await service.revealAadhaar(deps, ctxOf(req), idOf(req), req.ip) });
  },
  reveal: async (req: Request, res: Response) => {
    res.json({ data: await service.revealPan(deps, ctxOf(req), idOf(req), req.ip) });
  },
  assign: async (req: Request, res: Response) => {
    const { ids, managerId } = parse(schema.assignClients, req.body);
    res.json({ data: await service.assignManager(deps, ctxOf(req), ids, managerId) });
  },
  export: async (req: Request, res: Response) => {
    const { ids } = parse(schema.exportQuery, req.query);
    const csv = await service.exportClients(deps, ctxOf(req), ids);
    res
      .attachment("clients.csv")
      .type("text/csv; charset=utf-8")
      .send(BOM + csv);
  },
  notes: async (req: Request, res: Response) => {
    res.json({ data: await service.listNotes(deps, ctxOf(req), idOf(req)) });
  },
  addNote: async (req: Request, res: Response) => {
    const id = idOf(req);
    await service.addNote(deps, ctxOf(req), id, parse(schema.noteInput, req.body).body);
    res.status(201).json({ data: { ok: true } });
  },
  documents: async (req: Request, res: Response) => {
    const { q } = parse(z.object({ q: z.string().trim().max(100).optional() }), req.query);
    res.json({ data: await service.listDocuments(deps, ctxOf(req), idOf(req), q) });
  },
});
