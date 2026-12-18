import { Router, type Response } from "express";
import { z } from "zod";
import { parse } from "../../lib/validate.js";
import { demoChangeSchema, demoQuery, listDemoRequests, setDemoStatus } from "../demo/index.js";
import {
  approveReferral,
  creditQuery,
  creditSchema,
  grantCredit,
  listCredits,
  listReferrals,
  referralQuery,
  rejectReferral,
} from "../referrals/index.js";
import {
  endSession,
  requestCode,
  requirePlatform,
  verifyCode,
  verifySecondFactor,
  type PlatformAuthDeps,
} from "./auth.js";
import { getHealth } from "./health.js";
import {
  firmChangeSchema,
  firmQuery,
  newFirmSchema,
  requestSchema,
  totpSchema,
  verifySchema,
} from "./schema.js";
import { changeFirm, createFirm, listFirms, resendInvite, type PlatformDeps } from "./service.js";
import { newVersionSchema, templateQuery, templateVerifySchema } from "./templateSchema.js";
import { createVersion, listTemplates, verifyTemplate } from "./templates.js";

type Owner = { sessionId: string; email: string; name: string; csrfToken: string };
const ownerOf = (res: Response) => res.locals.platform as Owner;
const idOf = (params: unknown) => parse(z.object({ id: z.uuid() }), params).id;

export function platformRoutes(auth: PlatformAuthDeps, deps: PlatformDeps) {
  const router = Router();
  const owner = requirePlatform(auth);

  router.post("/platform/auth/otp/request", async (req, res) => {
    const { email } = parse(requestSchema, req.body);
    await requestCode(auth, email, req.ip ?? "unknown", (err) =>
      req.log.error({ err }, "platform code not sent"),
    );
    res.json({ data: { message: "If this email can use the console, a code has been sent." } });
  });
  router.post("/platform/auth/otp/verify", async (req, res) => {
    res.json({ data: await verifyCode(auth, req, res, parse(verifySchema, req.body)) });
  });
  router.post("/platform/auth/totp", async (req, res) => {
    res.json({ data: await verifySecondFactor(auth, req, res, parse(totpSchema, req.body)) });
  });
  router.get("/platform/auth/me", owner, (_req, res) => {
    const { email, name, csrfToken } = ownerOf(res);
    res.json({ data: { email, name, csrfToken } });
  });
  router.post("/platform/auth/logout", owner, async (_req, res) => {
    await endSession(auth, res, ownerOf(res).sessionId);
    res.json({ data: { ok: true } });
  });

  router.get("/platform/firms", owner, async (req, res) => {
    res.json(await listFirms(deps, parse(firmQuery, req.query)));
  });
  router.post("/platform/firms", owner, async (req, res) => {
    res.status(201).json({ data: await createFirm(deps, parse(newFirmSchema, req.body)) });
  });
  router.patch("/platform/firms/:id", owner, async (req, res) => {
    const { invited } = await changeFirm(deps, idOf(req.params), parse(firmChangeSchema, req.body));
    res.json({ data: { ok: true, invited } });
  });
  router.post("/platform/firms/:id/invite", owner, async (req, res) => {
    await resendInvite(deps, idOf(req.params));
    res.json({ data: { ok: true } });
  });
  router.get("/platform/demo-requests", owner, async (req, res) => {
    res.json(await listDemoRequests(deps.db, parse(demoQuery, req.query)));
  });
  router.patch("/platform/demo-requests/:id", owner, async (req, res) => {
    const { status } = parse(demoChangeSchema, req.body);
    await setDemoStatus(deps.db, idOf(req.params), status);
    res.json({ data: { ok: true } });
  });

  router.get("/platform/referrals", owner, async (req, res) => {
    res.json(await listReferrals(deps.db, parse(referralQuery, req.query)));
  });
  router.post("/platform/referrals/:id/approve", owner, async (req, res) => {
    await approveReferral(deps.db, idOf(req.params));
    res.json({ data: { ok: true } });
  });
  router.post("/platform/referrals/:id/reject", owner, async (req, res) => {
    await rejectReferral(deps.db, idOf(req.params));
    res.json({ data: { ok: true } });
  });
  router.get("/platform/credits", owner, async (req, res) => {
    res.json(await listCredits(deps.db, parse(creditQuery, req.query)));
  });
  router.post("/platform/credits", owner, async (req, res) => {
    res.status(201).json({ data: await grantCredit(deps.db, parse(creditSchema, req.body)) });
  });

  router.get("/platform/templates", owner, async (req, res) => {
    res.json(await listTemplates(deps.db, parse(templateQuery, req.query)));
  });
  router.post("/platform/templates", owner, async (req, res) => {
    res.status(201).json({ data: await createVersion(deps.db, parse(newVersionSchema, req.body)) });
  });
  router.post("/platform/templates/:id/verify", owner, async (req, res) => {
    await verifyTemplate(deps.db, idOf(req.params), parse(templateVerifySchema, req.body));
    res.json({ data: { ok: true } });
  });

  router.get("/platform/health", owner, async (_req, res) => {
    res.json({ data: await getHealth(deps.db) });
  });
  return router;
}
