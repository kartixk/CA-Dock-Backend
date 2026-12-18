import { Router, type RequestHandler } from "express";
import { z } from "zod";
import type { Db } from "../../lib/db.js";
import { ctxOf } from "../../lib/http.js";
import { parse } from "../../lib/validate.js";

const update = z.object({
  name: z.string().trim().min(2, "Enter your name").max(100),
  phone: z.union([
    z.literal(""),
    z
      .string()
      .trim()
      .regex(/^(\+91)?[6-9]\d{9}$/, "Enter a 10-digit mobile number"),
  ]),
});

/** S37. Every role, and only about the signed-in person. */
export function profileRoutes(db: Db, session: RequestHandler) {
  return Router()
    .get("/profile", session, async (req, res) => {
      const ctx = ctxOf(req);
      const u = await db.forFirm(ctx).user.findFirstOrThrow({
        where: { id: ctx.userId },
        select: { name: true, email: true, phone: true, role: true, employeeCode: true },
      });
      res.json({ data: { ...u, phone: u.phone ?? "" } });
    })
    .patch("/profile", session, async (req, res) => {
      const ctx = ctxOf(req);
      const input = parse(update, req.body);
      await db.forFirm(ctx).user.update({
        where: { id: ctx.userId },
        data: { name: input.name, phone: input.phone || null },
      });
      res.json({ data: { ok: true } });
    })
    .get("/profile/logins", session, async (req, res) => {
      const ctx = ctxOf(req);
      const rows = await db.forFirm(ctx).loginEvent.findMany({
        where: { userId: ctx.userId },
        orderBy: [{ at: "desc" }, { id: "desc" }],
        take: 10,
        select: { id: true, type: true, at: true, ip: true, userAgent: true },
      });
      res.json({ data: rows });
    });
}
