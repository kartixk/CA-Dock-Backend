/* eslint-disable no-restricted-syntax -- demo requests come from people who have no firm yet */
import type { Prisma } from "@prisma/client";
import type { z } from "zod";
import type { Db } from "../../lib/db.js";
import { HttpError } from "../../lib/errors.js";
import type { Mailer } from "../../lib/mailer.js";
import { offset } from "../../lib/pagination.js";
import type { demoQuery, demoSchema } from "./schema.js";

export type DemoDeps = { db: Db; mailer: Mailer; ownerEmail?: string };

export async function createDemoRequest(
  { db, mailer, ownerEmail }: DemoDeps,
  input: z.output<typeof demoSchema>,
  onSendError: (err: unknown) => void,
) {
  const { website, ...data } = input;
  // A filled trap field is a bot. It is answered like anyone else and nothing is kept.
  if (website) return;
  await db.system.demoRequest.create({ data });
  if (!ownerEmail) return;
  // The request is saved either way; the mail is only a nudge.
  await mailer
    .send({
      to: ownerEmail,
      subject: `Demo request: ${data.firmName}`,
      text: [
        `Name: ${data.name}`,
        `Firm: ${data.firmName}`,
        `Email: ${data.email}`,
        `Phone: ${data.phone}`,
        `City: ${data.city}`,
        `Staff: ${data.staffBand}`,
        data.message ? `Message: ${data.message}` : "",
      ].join("\n"),
    })
    .catch(onSendError);
}

export async function listDemoRequests(db: Db, query: z.output<typeof demoQuery>) {
  const contains = query.q && { contains: query.q, mode: "insensitive" as const };
  const where: Prisma.DemoRequestWhereInput = {
    ...(contains && { OR: [{ name: contains }, { firmName: contains }, { email: contains }] }),
    ...(query.status && { status: query.status }),
  };
  const [total, data] = await Promise.all([
    db.system.demoRequest.count({ where }),
    db.system.demoRequest.findMany({
      where,
      orderBy: [{ [query.sort.field]: query.sort.direction }, { id: "asc" }],
      ...offset(query),
    }),
  ]);
  return { data, meta: { page: query.page, pageSize: query.pageSize, total } };
}

export async function setDemoStatus(db: Db, id: string, status: "NEW" | "CONTACTED" | "CLOSED") {
  const changed = await db.system.demoRequest.updateMany({ where: { id }, data: { status } });
  if (!changed.count) throw new HttpError(404, "NOT_FOUND", "Request not found.");
}
