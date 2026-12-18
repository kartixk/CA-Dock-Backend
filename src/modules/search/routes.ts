import { Router, type RequestHandler } from "express";
import { z } from "zod";
import { ctxOf } from "../../lib/http.js";
import { parse } from "../../lib/validate.js";
import { search, type SearchDeps } from "./service.js";

const query = z.object({ q: z.string().trim().min(2, "Type at least 2 letters").max(60) });

export function searchRoutes(deps: SearchDeps, session: RequestHandler) {
  return Router().get("/search", session, async (req, res) => {
    const { q } = parse(query, req.query);
    res.json({ data: await search(deps, ctxOf(req), q) });
  });
}
