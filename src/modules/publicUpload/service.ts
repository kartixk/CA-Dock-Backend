/* eslint-disable no-restricted-syntax -- the link, not a session, says which firm this is */
import { timingSafeEqual } from "node:crypto";
import type { TemplateNode } from "../../lib/dag.js";
import { tokenHash } from "../../lib/crypto.js";
import { isoDate } from "../../lib/dates.js";
import { HttpError } from "../../lib/errors.js";
import { rateLimit } from "../../lib/rateLimit.js";
import { createTicket, readTicket } from "../../lib/ticket.js";
import { completeUpload, signUpload, type IntakeDeps } from "../documents/index.js";
import { pinHash } from "../uploadLinks/index.js";

export type PublicDeps = IntakeDeps;

const PIN_TRIES = 5;
const LOCK_MS = 15 * 60_000;
const inactive = () =>
  new HttpError(404, "LINK_INACTIVE", "This link is no longer active. Ask your CA for a new one.");

export async function openLink({ db }: PublicDeps, token: string, ip: string) {
  await rateLimit(db, `link:ip:${ip}`, 300, 3600);
  const link = await db.system.uploadLink.findUnique({
    where: { tokenHash: tokenHash(token) },
    include: {
      firm: true,
      project: { include: { client: true, template: true } },
      uploadLinkProject_link: {
        include: { project: { include: { client: true, template: true } } },
      },
    },
  });
  if (!link || link.revokedAt || link.expiresAt <= new Date() || link.firm.status !== "ACTIVE") {
    throw inactive();
  }
  // A client link opens the projects switched on for it; an older link opens just its own.
  const scope = (
    link.forClient ? link.uploadLinkProject_link.map((r) => r.project) : [link.project]
  ).filter((p) => !p.deletedAt);
  if (!scope.length) throw inactive();
  return { link, scope, actor: { firmId: link.firmId } };
}
type Open = Awaited<ReturnType<typeof openLink>>;

/** Links with a PIN need the pass handed out after the PIN was entered. */
export function checkPass({ secret }: PublicDeps, { link }: Open, pass: string | undefined) {
  if (!link.pinHash) return;
  const ticket = readTicket<{ linkId: string }>(secret, "pin", pass ?? "");
  if (ticket?.linkId !== link.id) {
    throw new HttpError(401, "PIN_REQUIRED", "Enter the PIN your CA gave you.");
  }
}

export async function enterPin(deps: PublicDeps, { link }: Open, pin: string, ip: string) {
  const { db, secret } = deps;
  const locked = new HttpError(429, "PIN_LOCKED", "Too many wrong tries. Try again in 15 minutes.");
  if (link.lockedUntil && link.lockedUntil > new Date()) throw locked;
  await rateLimit(db, `link:pin:${link.id}`, 20, 3600);
  if (!link.pinHash) return { pass: "" };

  const right = timingSafeEqual(
    Buffer.from(link.pinHash),
    Buffer.from(pinHash(secret, link.id, pin)),
  );
  if (!right) {
    const { failedPinAttempts } = await db.system.uploadLink.update({
      where: { id: link.id },
      data: { failedPinAttempts: { increment: 1 } },
    });
    await db.system.uploadLinkEvent.create({
      data: { firmId: link.firmId, linkId: link.id, type: "PIN_FAILED", ip },
    });
    if (failedPinAttempts < PIN_TRIES) {
      const left = PIN_TRIES - failedPinAttempts;
      throw new HttpError(
        400,
        "PIN_WRONG",
        `That PIN is not correct. ${left} ${left === 1 ? "try" : "tries"} left.`,
      );
    }
    await db.system.uploadLink.update({
      where: { id: link.id },
      data: { failedPinAttempts: 0, lockedUntil: new Date(Date.now() + LOCK_MS) },
    });
    throw locked;
  }
  await db.system.uploadLink.update({ where: { id: link.id }, data: { failedPinAttempts: 0 } });
  return { pass: createTicket(secret, "pin", { linkId: link.id }, 60 * 60) };
}

type Doc = {
  id: string;
  nodeKey: string | null;
  originalName: string;
  status: string;
  rejectReason: string | null;
  uploadedByType: string;
};

function rowStatus(docs: Doc[]) {
  if (docs.some((d) => d.status === "ACCEPTED")) return { status: "ACCEPTED", reason: null };
  if (docs.some((d) => d.status === "RECEIVED")) return { status: "UPLOADED", reason: null };
  if (docs.length) return { status: "REJECTED", reason: docs[0]!.rejectReason };
  return { status: "NOT_UPLOADED", reason: null };
}

/** The projects behind this link; a project outside it is refused. */
function projectIn({ scope }: Open, projectId: string | undefined) {
  const project = projectId ? scope.find((p) => p.id === projectId) : scope[0];
  if (!project) throw new HttpError(404, "NOT_FOUND", "That service is not part of this link.");
  return project;
}

/** Only the projects on this link, and of their files only the ones the client sent. */
export async function checklist({ db }: PublicDeps, { link, actor, scope }: Open, ip: string) {
  const { firm } = link;
  const scoped = db.forFirm(actor);
  const seen = await scoped.uploadLinkEvent.count({
    where: { linkId: link.id, type: "OPENED", ip, at: { gt: new Date(Date.now() - 10 * 60_000) } },
  });
  if (!seen) {
    await scoped.uploadLinkEvent.create({
      data: { firmId: link.firmId, linkId: link.id, type: "OPENED", ip },
    });
  }
  const all = await scoped.document.findMany({
    where: { projectId: { in: scope.map((p) => p.id) }, deletedAt: null },
    orderBy: { createdAt: "desc" },
  });
  const item = (docs: Doc[], key: string | null, label: string, hint: string) => {
    const mine = docs.filter((d) => d.nodeKey === key);
    return {
      key,
      label,
      hint,
      ...rowStatus(mine),
      files: mine
        .filter((d) => d.uploadedByType === "CLIENT")
        .map((d) => ({ id: d.id, name: d.originalName, canDelete: d.status === "RECEIVED" })),
    };
  };
  const services = scope.map((project) => {
    const docs: Doc[] = all.filter((d) => d.projectId === project.id);
    const wanted = ((project.template?.nodes ?? []) as TemplateNode[]).filter(
      (n) => n.type === "DOCUMENT",
    );
    return {
      projectId: project.id,
      service: project.template?.name ?? project.title,
      fy: project.fy,
      dueDate: isoDate(project.dueDate),
      items: wanted.map((n) => item(docs, n.key, n.label, n.hint ?? "")),
      other: item(docs, null, "Other documents", "Anything else your CA should see"),
    };
  });
  return { firmName: firm.name, clientName: scope[0]!.client.name, services };
}

async function roomForFile({ db }: PublicDeps, { link, actor, scope }: Open) {
  await rateLimit(db, `link:upload:${link.id}`, 100, 3600);
  const count = await db.forFirm(actor).document.count({
    where: {
      projectId: { in: scope.map((p) => p.id) },
      uploadedByType: "CLIENT",
      deletedAt: null,
    },
  });
  if (count >= link.maxFiles) {
    throw new HttpError(409, "TOO_MANY_FILES", "This link has reached its file limit.");
  }
}

export async function sign(
  deps: PublicDeps,
  open: Open,
  input: { name: string; size: number; nodeKey?: string | null },
  projectId?: string,
) {
  const project = projectIn(open, projectId);
  await roomForFile(deps, open);
  return signUpload(deps, open.actor, {
    ...input,
    projectId: project.id,
    linkId: open.link.id,
  });
}

export async function complete(
  deps: PublicDeps,
  open: Open,
  ticket: string,
  ip: string,
  projectId?: string,
) {
  const project = projectIn(open, projectId);
  await roomForFile(deps, open);
  const { link, actor } = open;
  const result = await completeUpload(deps, actor, ticket, {
    projectId: project.id,
    linkId: link.id,
  });
  await deps.db.forFirm(actor).uploadLinkEvent.create({
    data: { firmId: link.firmId, linkId: link.id, type: "FILE_RECEIVED", ip },
  });
  return result;
}

export async function removeOwn(deps: PublicDeps, { scope, actor }: Open, id: string) {
  const { count } = await deps.db.forFirm(actor).document.updateMany({
    where: {
      id,
      projectId: { in: scope.map((p) => p.id) },
      uploadedByType: "CLIENT",
      status: "RECEIVED",
      deletedAt: null,
    },
    data: { deletedAt: new Date() },
  });
  if (!count) throw new HttpError(404, "NOT_FOUND", "That file can no longer be removed.");
}

export async function addNote(
  deps: PublicDeps,
  { link, actor, scope }: Open,
  note: string,
  ip: string,
) {
  await rateLimit(deps.db, `link:note:${link.id}`, 10, 3600);
  await deps.db.forFirm(actor).uploadLinkEvent.create({
    data: { firmId: link.firmId, linkId: link.id, type: "NOTE", note, ip },
  });
  await deps.events.emit(actor, {
    action: "CLIENT_NOTE",
    projectId: scope[0]!.id,
    meta: { note: note.slice(0, 200) },
  });
}
