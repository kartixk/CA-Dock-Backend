import { randomUUID } from "node:crypto";
import type { Db } from "../../lib/db.js";
import { HttpError } from "../../lib/errors.js";
import type { Events, Actor } from "../../lib/events.js";
import { contentMatches, fileType, safeName } from "../../lib/files.js";
import { scanFile } from "../../lib/scan.js";
import type { Storage } from "../../lib/storage.js";
import { createTicket, readTicket } from "../../lib/ticket.js";

export type IntakeDeps = { db: Db; events: Events; storage: Storage; secret: string };
type Ticket = {
  firmId: string;
  projectId: string;
  nodeKey: string | null;
  name: string;
  size: number;
  key: string;
  linkId: string | null;
};

const bad = (message: string) => new HttpError(400, "BAD_FILE", message);

export async function checkNode(db: Db, ctx: Actor, projectId: string, nodeKey: string | null) {
  if (!nodeKey) return;
  const found = await db
    .forFirm(ctx)
    .projectNode.count({ where: { projectId, templateNodeKey: nodeKey } });
  if (!found) throw new HttpError(400, "VALIDATION", "Unknown checklist item.");
}

/** Step 1: hand out a short-lived address for one file. */
export async function signUpload(
  { db, storage, secret }: IntakeDeps,
  ctx: Actor,
  input: {
    projectId: string;
    nodeKey?: string | null;
    name: string;
    size: number;
    linkId?: string;
  },
) {
  const nodeKey = input.nodeKey ?? null;
  await checkNode(db, ctx, input.projectId, nodeKey);
  const key = `firm/${ctx.firmId}/project/${input.projectId}/${randomUUID()}-${safeName(input.name)}`;
  const data: Ticket = {
    firmId: ctx.firmId,
    projectId: input.projectId,
    nodeKey,
    name: input.name,
    size: input.size,
    key,
    linkId: input.linkId ?? null,
  };
  return {
    url: storage.uploadUrl(key),
    contentType: fileType(input.name)!.mime,
    ticket: createTicket(secret, "upload", data, 15 * 60),
  };
}

/** Step 2: the file is in storage; check what really arrived before recording it. */
export async function completeUpload(
  { db, events, storage, secret }: IntakeDeps,
  ctx: Actor,
  ticket: string,
  expect: { projectId?: string; linkId: string | null },
) {
  const data = readTicket<Ticket>(secret, "upload", ticket);
  if (
    !data ||
    data.firmId !== ctx.firmId ||
    data.linkId !== expect.linkId ||
    (expect.projectId && data.projectId !== expect.projectId) ||
    !data.key.startsWith(`firm/${ctx.firmId}/`)
  ) {
    throw bad("This upload has expired. Choose the file again.");
  }
  const size = await storage.size(data.key);
  if (size === null) throw bad("The file did not arrive. Try again.");
  if (size !== data.size || !contentMatches(data.name, await storage.head(data.key, 8))) {
    await storage.remove(data.key);
    throw bad("The file does not match its type. Save it again and retry.");
  }
  const scanStatus = await scanFile(data.key);
  if (scanStatus === "INFECTED") {
    await storage.remove(data.key);
    throw bad("The file failed the virus check.");
  }

  const document = await db
    .forFirm(ctx)
    .document.create({
      data: {
        firmId: ctx.firmId,
        projectId: data.projectId,
        nodeKey: data.nodeKey,
        fileKey: data.key,
        originalName: data.name,
        size,
        mime: fileType(data.name)!.mime,
        scanStatus,
        uploadedByType: ctx.userId ? "STAFF" : "CLIENT",
        uploadedById: ctx.userId,
      },
    })
    .catch((error: { code?: string }) => {
      if (error.code === "P2002") throw bad("This file was already saved.");
      throw error;
    });
  await events.emit(ctx, {
    action: "DOCUMENT_UPLOADED",
    projectId: data.projectId,
    meta: { file: data.name },
  });
  return { id: document.id };
}
