import { Router, type RequestHandler } from "express";
import { z } from "zod";
import { ctxOf } from "../../lib/http.js";
import { parse } from "../../lib/validate.js";
import { allow } from "../../middleware/rbac.js";
import {
  domain,
  firmDetails,
  getFirm,
  SERVICE_KEYS,
  services,
  updateDetails,
} from "../firm/index.js";
import { inviteeSchema, inviteUser, type UsersDeps } from "../users/index.js";

/** S04. Step 1 (verify email) is done by accepting the invite; 6 means finished. */
export function onboardingRoutes(deps: UsersDeps, masterKey: Buffer, session: RequestHandler) {
  const admin = [session, allow("ADMIN")];
  return Router()
    .get("/onboarding", ...admin, async (req, res) => {
      const firm = await getFirm(deps.db, masterKey, ctxOf(req));
      res.json({ data: { ...firm, step: Math.max(2, firm.onboardingStep) } });
    })
    .patch("/onboarding/step/:n", ...admin, async (req, res) => {
      const ctx = ctxOf(req);
      const step = parse(z.object({ n: z.coerce.number().int().min(2).max(5) }), req.params).n;
      const scoped = deps.db.forFirm(ctx);
      const failed: string[] = [];
      let to = step + 1;

      if (step === 2) await updateDetails(deps.db, masterKey, ctx, parse(firmDetails, req.body));
      if (step === 3) {
        const { emailDomain } = parse(domain, req.body);
        await scoped.firm.update({
          where: { id: ctx.firmId },
          data: { emailDomain: emailDomain || null },
        });
      }
      if (step === 4) {
        const { invites } = parse(z.object({ invites: z.array(inviteeSchema).max(20) }), req.body);
        for (const invitee of invites) {
          // One bad address must not stop the others; the rest are reported back.
          await inviteUser(deps, ctx, invitee).catch((err) => {
            req.log.warn({ err }, "onboarding invite failed");
            failed.push(invitee.email);
          });
        }
        if (!failed.length) {
          // The screen no longer offers the services step (PLAN D39), so this is the last one:
          // every service stays on until the owner can choose, or projects could not be created.
          const current = await scoped.firm.findFirstOrThrow();
          if (!(current.enabledServices as string[] | null)?.length) {
            await scoped.firm.update({
              where: { id: ctx.firmId },
              data: { enabledServices: [...SERVICE_KEYS] },
            });
          }
          to = 6;
        }
      }
      if (step === 5) {
        const input = parse(services, req.body);
        await scoped.firm.update({
          where: { id: ctx.firmId },
          data: { enabledServices: input.services },
        });
      }

      const firm = await scoped.firm.findFirstOrThrow();
      if (to > firm.onboardingStep) {
        await scoped.firm.update({ where: { id: ctx.firmId }, data: { onboardingStep: to } });
      }
      res.json({ data: { failed } });
    });
}
