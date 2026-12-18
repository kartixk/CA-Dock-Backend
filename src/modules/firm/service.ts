import type { z } from "zod";
import type { Ctx } from "../../lib/ctx.js";
import { firmCipher } from "../../lib/crypto.js";
import type { Db } from "../../lib/db.js";
import type { firmDetails } from "./schema.js";

export async function getFirm(db: Db, masterKey: Buffer, ctx: Ctx) {
  const firm = await db.forFirm(ctx).firm.findFirstOrThrow();
  return {
    name: firm.name,
    registrationNumber: firm.registrationNumber ?? "",
    gstin: firm.gstinEnc ? firmCipher(masterKey, firm).decrypt(firm.gstinEnc, "firm.gstin") : "",
    address: firm.address ?? "",
    state: firm.state ?? "",
    city: firm.city ?? "",
    phone: firm.phone ?? "",
    emailDomain: firm.emailDomain ?? "",
    emailDomainStatus: firm.emailDomainStatus,
    services: (firm.enabledServices as string[] | null) ?? [],
    onboardingStep: firm.onboardingStep,
  };
}

export async function updateDetails(
  db: Db,
  masterKey: Buffer,
  ctx: Ctx,
  input: z.output<typeof firmDetails>,
) {
  const scoped = db.forFirm(ctx);
  const firm = await scoped.firm.findFirstOrThrow();
  const { gstin, ...details } = input;
  await scoped.firm.update({
    where: { id: ctx.firmId },
    data: {
      ...details,
      gstinEnc: gstin ? firmCipher(masterKey, firm).encrypt(gstin, "firm.gstin") : null,
    },
  });
}
