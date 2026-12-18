import { Router, type Request } from "express";
import { z } from "zod";
import { parse } from "../../lib/validate.js";
import { completeInput, fileInput } from "../documents/index.js";
import * as service from "./service.js";

const pinInput = z.object({ pin: z.string().regex(/^\d{4}$/, "The PIN is 4 digits") });
const noteInput = z.object({ note: z.string().trim().min(1, "Write a note").max(1000) });
const projectInput = z.object({ projectId: z.uuid("Invalid id").optional() });
const idParams = z.object({ id: z.uuid("Invalid id") });

/** No session: the link token is the permission, plus the PIN pass when one is set. */
export function publicUploadRoutes(deps: service.PublicDeps) {
  const ipOf = (req: Request) => req.ip ?? "unknown";
  const open = (req: Request) => service.openLink(deps, String(req.params.token), ipOf(req));
  const unlocked = async (req: Request) => {
    const link = await open(req);
    service.checkPass(deps, link, req.get("x-upload-pass"));
    return link;
  };
  const base = "/public/upload/:token";

  return Router()
    .get(base, async (req, res) => {
      res.setHeader("Cache-Control", "no-store");
      res.json({ data: await service.checklist(deps, await unlocked(req), ipOf(req)) });
    })
    .post(`${base}/pin`, async (req, res) => {
      const link = await open(req);
      res.json({
        data: await service.enterPin(deps, link, parse(pinInput, req.body).pin, ipOf(req)),
      });
    })
    .post(`${base}/sign`, async (req, res) => {
      const link = await unlocked(req);
      res.json({
        data: await service.sign(
          deps,
          link,
          parse(fileInput, req.body),
          parse(projectInput, req.body).projectId,
        ),
      });
    })
    .post(`${base}/complete`, async (req, res) => {
      const link = await unlocked(req);
      const { ticket } = parse(completeInput, req.body);
      res.status(201).json({
        data: await service.complete(
          deps,
          link,
          ticket,
          ipOf(req),
          parse(projectInput, req.body).projectId,
        ),
      });
    })
    .delete(`${base}/files/:id`, async (req, res) => {
      const link = await unlocked(req);
      await service.removeOwn(deps, link, parse(idParams, req.params).id);
      res.json({ data: { ok: true } });
    })
    .post(`${base}/note`, async (req, res) => {
      const link = await unlocked(req);
      await service.addNote(deps, link, parse(noteInput, req.body).note, ipOf(req));
      res.status(201).json({ data: { ok: true } });
    });
}
