import type { Ctx } from "../../lib/ctx.js";
import { firmCipher, newToken, tokenHash } from "../../lib/crypto.js";
import { addDays } from "../../lib/dates.js";
import type { Db } from "../../lib/db.js";
import { HttpError } from "../../lib/errors.js";
import type { Events } from "../../lib/events.js";
import type { Mailer } from "../../lib/mailer.js";
import { findProject } from "../projects/index.js";
import { pinHash } from "./pin.js";

export type LinkDeps = {
  db: Db;
  events: Events;
  mailer: Mailer;
  masterKey: Buffer;
  frontendOrigin: string;
  secret: string;
};
import { preferences } from "../settings/index.js";

export type LinkOptions = { expiryDays: number; pin: string; maxFiles: number };

const active = () => ({ revokedAt: null, expiresAt: { gt: new Date() } });

async function current({ db, masterKey, frontendOrigin }: LinkDeps, ctx: Ctx, projectId: string) {
  const scoped = db.forFirm(ctx);
  const link = await scoped.uploadLink.findFirst({
    where: { projectId, ...active() },
    orderBy: { createdAt: "desc" },
  });
  if (!link) return null;
  const firm = await scoped.firm.findFirstOrThrow();
  const token = firmCipher(masterKey, firm).decrypt(link.tokenEnc, "upload_link.token");
  return { link, firm, url: `${frontendOrigin}/u/${token}` };
}

export async function getLink(deps: LinkDeps, ctx: Ctx, projectId: string) {
  const project = await findProject(deps.db, ctx, projectId);
  const scoped = deps.db.forFirm(ctx);
  const found = await current(deps, ctx, projectId);
  const events = await scoped.uploadLinkEvent.findMany({
    where: { link: { projectId } },
    orderBy: { at: "desc" },
    take: 30,
    select: { id: true, type: true, at: true, note: true },
  });
  return {
    link: found && {
      url: found.url,
      expiresAt: found.link.expiresAt,
      hasPin: Boolean(found.link.pinHash),
      maxFiles: found.link.maxFiles,
    },
    events,
    client: { name: project.client.name, email: project.client.email },
    title: project.title,
    firmName: (await scoped.firm.findFirstOrThrow()).name,
  };
}

/** A new link always closes the old one, so only one works at a time. */
export async function createLink(
  deps: LinkDeps,
  ctx: Ctx,
  projectId: string,
  options: LinkOptions,
) {
  await findProject(deps.db, ctx, projectId);
  await needPin(deps, ctx, options.pin);
  const scoped = deps.db.forFirm(ctx);
  const firm = await scoped.firm.findFirstOrThrow();
  const token = newToken();
  await scoped.$transaction(async (tx) => {
    await tx.uploadLink.updateMany({
      where: { projectId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    const link = await tx.uploadLink.create({
      data: {
        firmId: ctx.firmId,
        projectId,
        tokenHash: tokenHash(token),
        tokenEnc: firmCipher(deps.masterKey, firm).encrypt(token, "upload_link.token"),
        expiresAt: addDays(new Date(), options.expiryDays),
        maxFiles: options.maxFiles,
      },
    });
    if (options.pin) {
      await tx.uploadLink.update({
        where: { id: link.id },
        data: { pinHash: pinHash(deps.secret, link.id, options.pin) },
      });
    }
  });
  await deps.events.emit(ctx, { action: "LINK_CREATED", projectId });
}

export async function revokeLink(deps: LinkDeps, ctx: Ctx, projectId: string) {
  await findProject(deps.db, ctx, projectId);
  await deps.db.forFirm(ctx).uploadLink.updateMany({
    where: { projectId, revokedAt: null },
    data: { revokedAt: new Date() },
  });
  await deps.events.emit(ctx, { action: "LINK_REVOKED", projectId });
}

export async function sendLink(
  deps: LinkDeps,
  ctx: Ctx,
  projectId: string,
  mail: { subject: string; message: string },
) {
  const project = await findProject(deps.db, ctx, projectId);
  const found = await current(deps, ctx, projectId);
  if (!found) throw new HttpError(409, "NO_LINK", "Create a link first.");
  const to = project.client.email;
  if (!to) throw new HttpError(409, "NO_EMAIL", "Add an email address to this client first.");
  await deps.mailer.send({
    to,
    fromName: found.firm.name,
    subject: mail.subject,
    // The PIN is never put in this mail.
    text: `${mail.message}\n\n${found.url}`,
  });
  await deps.events.emit(ctx, { action: "LINK_SENT", projectId });
}

/* ---- One link for a client: the CA switches services on or off ---- */

async function clientOf(deps: LinkDeps, ctx: Ctx, clientId: string) {
  const client = await deps.db.forFirm(ctx).client.findFirst({
    where: { id: clientId, deletedAt: null },
    select: { id: true, name: true, email: true },
  });
  if (!client) throw new HttpError(404, "NOT_FOUND", "Client not found.");
  return client;
}

async function chosenProjects(deps: LinkDeps, ctx: Ctx, clientId: string, ids: string[]) {
  const unique = [...new Set(ids)];
  const found = await deps.db.forFirm(ctx).project.findMany({
    where: { id: { in: unique }, clientId, deletedAt: null },
    select: { id: true },
  });
  if (found.length !== unique.length) {
    throw new HttpError(404, "NOT_FOUND", "One of the projects was not found for this client.");
  }
  return unique;
}

async function currentForClient(deps: LinkDeps, ctx: Ctx, clientId: string) {
  const scoped = deps.db.forFirm(ctx);
  const link = await scoped.uploadLink.findFirst({
    where: { forClient: true, project: { clientId }, ...active() },
    orderBy: { createdAt: "desc" },
    include: { uploadLinkProject_link: { select: { projectId: true } } },
  });
  if (!link) return null;
  const firm = await scoped.firm.findFirstOrThrow();
  const token = firmCipher(deps.masterKey, firm).decrypt(link.tokenEnc, "upload_link.token");
  return { link, firm, url: `${deps.frontendOrigin}/u/${token}` };
}

export async function getClientLink(deps: LinkDeps, ctx: Ctx, clientId: string) {
  const client = await clientOf(deps, ctx, clientId);
  const scoped = deps.db.forFirm(ctx);
  const [found, projects, events, firm] = await Promise.all([
    currentForClient(deps, ctx, clientId),
    scoped.project.findMany({
      where: { clientId, deletedAt: null },
      orderBy: { createdAt: "desc" },
      select: { id: true, title: true, fy: true, template: { select: { name: true } } },
    }),
    scoped.uploadLinkEvent.findMany({
      where: { link: { forClient: true, project: { clientId } } },
      orderBy: { at: "desc" },
      take: 30,
      select: { id: true, type: true, at: true, note: true },
    }),
    scoped.firm.findFirstOrThrow(),
  ]);
  const on = new Set(found?.link.uploadLinkProject_link.map((r) => r.projectId));
  return {
    link: found && {
      url: found.url,
      expiresAt: found.link.expiresAt,
      hasPin: Boolean(found.link.pinHash),
      maxFiles: found.link.maxFiles,
    },
    projects: projects.map(({ template, ...p }) => ({
      ...p,
      service: template?.name ?? p.title,
      enabled: on.has(p.id),
    })),
    events,
    client: { name: client.name, email: client.email },
    firmName: firm.name,
  };
}

/** S36 Security: when the firm requires a PIN, a link without one is refused. */
async function needPin(deps: LinkDeps, ctx: Ctx, pin: string) {
  if (!pin && (await preferences(deps.db, ctx)).requirePin) {
    throw new HttpError(400, "PIN_REQUIRED", "Your firm requires a PIN on upload links.", {
      pin: "Set a PIN",
    });
  }
}

/** Makes a new client link (closing the old one) that opens exactly these projects. */
export async function createClientLink(
  deps: LinkDeps,
  ctx: Ctx,
  clientId: string,
  projectIds: string[],
  options: LinkOptions,
) {
  await clientOf(deps, ctx, clientId);
  await needPin(deps, ctx, options.pin);
  const ids = await chosenProjects(deps, ctx, clientId, projectIds);
  if (!ids.length) throw new HttpError(400, "VALIDATION", "Switch on at least one service.");
  const scoped = deps.db.forFirm(ctx);
  const firm = await scoped.firm.findFirstOrThrow();
  const token = newToken();
  await scoped.$transaction(async (tx) => {
    await tx.uploadLink.updateMany({
      where: { forClient: true, project: { clientId }, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    const link = await tx.uploadLink.create({
      data: {
        firmId: ctx.firmId,
        projectId: ids[0]!,
        forClient: true,
        tokenHash: tokenHash(token),
        tokenEnc: firmCipher(deps.masterKey, firm).encrypt(token, "upload_link.token"),
        expiresAt: addDays(new Date(), options.expiryDays),
        maxFiles: options.maxFiles,
      },
    });
    await tx.uploadLinkProject.createMany({
      data: ids.map((projectId) => ({ firmId: ctx.firmId, linkId: link.id, projectId })),
    });
    if (options.pin) {
      await tx.uploadLink.update({
        where: { id: link.id },
        data: { pinHash: pinHash(deps.secret, link.id, options.pin) },
      });
    }
  });
  await deps.events.emit(ctx, { action: "LINK_CREATED", clientId, projectId: ids[0] });
}

/** Switches services on or off on the live link; none left means the link is closed. */
export async function setClientLinkProjects(
  deps: LinkDeps,
  ctx: Ctx,
  clientId: string,
  projectIds: string[],
) {
  await clientOf(deps, ctx, clientId);
  const ids = await chosenProjects(deps, ctx, clientId, projectIds);
  const found = await currentForClient(deps, ctx, clientId);
  if (!found) {
    if (!ids.length) return;
    return createClientLink(deps, ctx, clientId, ids, { expiryDays: 30, pin: "", maxFiles: 100 });
  }
  const scoped = deps.db.forFirm(ctx);
  if (!ids.length) {
    await scoped.uploadLink.update({
      where: { id: found.link.id },
      data: { revokedAt: new Date() },
    });
    await deps.events.emit(ctx, { action: "LINK_REVOKED", clientId });
    return;
  }
  await scoped.$transaction(async (tx) => {
    await tx.uploadLinkProject.deleteMany({
      where: { linkId: found.link.id, projectId: { notIn: ids } },
    });
    await tx.uploadLinkProject.createMany({
      data: ids.map((projectId) => ({ firmId: ctx.firmId, linkId: found.link.id, projectId })),
      skipDuplicates: true,
    });
    await tx.uploadLink.update({ where: { id: found.link.id }, data: { projectId: ids[0]! } });
  });
}

export async function revokeClientLink(deps: LinkDeps, ctx: Ctx, clientId: string) {
  await clientOf(deps, ctx, clientId);
  await deps.db.forFirm(ctx).uploadLink.updateMany({
    where: { forClient: true, project: { clientId }, revokedAt: null },
    data: { revokedAt: new Date() },
  });
  await deps.events.emit(ctx, { action: "LINK_REVOKED", clientId });
}

export async function sendClientLink(
  deps: LinkDeps,
  ctx: Ctx,
  clientId: string,
  mail: { subject: string; message: string },
) {
  const client = await clientOf(deps, ctx, clientId);
  const found = await currentForClient(deps, ctx, clientId);
  if (!found) throw new HttpError(409, "NO_LINK", "Switch on a service first.");
  if (!client.email) {
    throw new HttpError(409, "NO_EMAIL", "Add an email address to this client first.");
  }
  await deps.mailer.send({
    to: client.email,
    fromName: found.firm.name,
    subject: mail.subject,
    // The PIN is never put in this mail.
    text: `${mail.message}\n\n${found.url}`,
  });
  await deps.events.emit(ctx, { action: "LINK_SENT", clientId });
}
