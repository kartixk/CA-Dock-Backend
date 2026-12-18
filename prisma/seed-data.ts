import type { Db } from "../src/lib/db.js";
import {
  createWrappedDataKey,
  firmCipher,
  newToken,
  panHash,
  tokenHash,
} from "../src/lib/crypto.js";
import { seedTemplates } from "../src/lib/templates.js";
import { financialYear } from "../src/lib/dates.js";
import { randomUUID } from "node:crypto";

type Keys = { masterKey: Buffer; panHmacKey: Buffer };
const DAY = 86_400_000;

async function createFirm(db: Db, keys: Keys, name: string, slug: string, city: string) {
  const id = randomUUID();
  const firm = await db.system.firm.create({
    data: {
      id,
      name,
      slug,
      city,
      state: "Andhra Pradesh",
      onboardingStep: 6,
      dataKey: createWrappedDataKey(keys.masterKey, id),
      workingHours: {
        start: "09:30",
        end: "18:30",
        lateAfter: "09:45",
        halfDayMinutes: 240,
        idleMinutes: 15,
      },
      enabledServices: [
        "gst_monthly",
        "tds_quarterly",
        "itr_individual_no_audit",
        "bookkeeping_monthly",
      ],
    },
  });
  const cipher = firmCipher(keys.masterKey, firm);
  const scoped = db.forFirm({ firmId: firm.id });
  return { firm, cipher, db: scoped };
}

type Tenant = Awaited<ReturnType<typeof createFirm>>;

async function createClient(
  t: Tenant,
  keys: Keys,
  c: {
    name: string;
    type: "INDIVIDUAL" | "PROPRIETOR" | "FIRM" | "COMPANY";
    pan: string;
    gstin?: string;
    phone: string;
    managerId?: string;
  },
) {
  return t.db.client.create({
    data: {
      firmId: t.firm.id,
      name: c.name,
      type: c.type,
      phone: c.phone,
      state: "Andhra Pradesh",
      panEnc: t.cipher.encrypt(c.pan, "client.pan"),
      panHash: panHash(c.pan, t.firm.id, keys.panHmacKey),
      panLast: c.pan.slice(-1),
      gstinEnc: c.gstin ? t.cipher.encrypt(c.gstin, "client.gstin") : null,
      assignedManagerId: c.managerId,
    },
  });
}

/** Adds the shared checklist templates that are not in the database yet. */
/** Sample data from the PRD, plus a second firm used to prove isolation. Expects an empty database. */
export async function seed(db: Db, keys: Keys, now = new Date()) {
  const fy = financialYear(now);
  const templates = await seedTemplates(db);

  const sharma = await createFirm(
    db,
    keys,
    "Sharma & Associates",
    "sharma-associates",
    "Visakhapatnam",
  );
  const firmId = sharma.firm.id;
  const user = (name: string, email: string, role: "ADMIN" | "MANAGER" | "STAFF") =>
    sharma.db.user.create({ data: { firmId, name, email, role, status: "ACTIVE" } });
  const admin = await user("Ravi Sharma", "ravi@sharmaca.in", "ADMIN");
  const priya = await user("Priya N", "priya@sharmaca.in", "MANAGER");
  const suresh = await user("Suresh B", "suresh@sharmaca.in", "STAFF");
  const harika = await user("Harika M", "harika@sharmaca.in", "STAFF");

  const managerId = priya.id;
  const clients = {
    ravi: await createClient(sharma, keys, {
      name: "Ravi Teja Traders",
      type: "PROPRIETOR",
      pan: "ABCDE1234F",
      gstin: "37ABCDE1234F1Z5",
      phone: "+919848012345",
      managerId,
    }),
    lakshmi: await createClient(sharma, keys, {
      name: "Lakshmi Textiles Pvt Ltd",
      type: "COMPANY",
      pan: "FGHCL5678K",
      gstin: "37FGHCL5678K1Z2",
      phone: "+919848023456",
      managerId,
    }),
    anjali: await createClient(sharma, keys, {
      name: "Dr. K. Anjali",
      type: "INDIVIDUAL",
      pan: "KLMPA9012P",
      phone: "+919848034567",
      managerId,
    }),
    venkat: await createClient(sharma, keys, {
      name: "Sri Venkateswara Agencies",
      type: "FIRM",
      pan: "QRSFS3456T",
      phone: "+919848045678",
      managerId,
    }),
  };

  const project = async (
    client: { id: string; name: string },
    serviceKey: string,
    staffId: string,
    done: number,
    status: "NOT_STARTED" | "COLLECTING_DOCS" | "IN_PROGRESS" | "READY_TO_FILE",
    dueInDays: number,
  ) => {
    const template = templates.get(serviceKey)!;
    const row = await sharma.db.project.create({
      data: {
        firmId,
        clientId: client.id,
        serviceKey,
        fy,
        status,
        templateId: template.id,
        assignedManagerId: priya.id,
        title: `${template.data.name} FY ${fy}, ${client.name}`,
        dueDate: new Date(now.getTime() + dueInDays * DAY),
      },
    });
    await sharma.db.projectAssignee.create({
      data: { firmId, projectId: row.id, userId: staffId },
    });
    await sharma.db.projectNode.createMany({
      data: template.data.nodes.map((node, i) => ({
        firmId,
        projectId: row.id,
        templateNodeKey: node.key,
        status: i < done ? ("DONE" as const) : ("PENDING" as const),
        doneById: i < done ? staffId : null,
        doneAt: i < done ? new Date(now.getTime() - DAY) : null,
      })),
    });
    for (const [i, node] of template.data.nodes.entries()) {
      if (node.type !== "DOCUMENT" || i > done) continue;
      await sharma.db.document.create({
        data: {
          firmId,
          projectId: row.id,
          nodeKey: node.key,
          originalName: `${node.key}.pdf`,
          size: 182_400,
          mime: "application/pdf",
          fileKey: `firm/${firmId}/project/${row.id}/${randomUUID()}-${node.key}.pdf`,
          uploadedByType: "CLIENT",
          status: i < done ? "ACCEPTED" : "RECEIVED",
        },
      });
    }
    await sharma.db.chatChannel.create({ data: { firmId, type: "PROJECT", projectId: row.id } });
    return row;
  };

  const gst = await project(clients.ravi, "gst_monthly", suresh.id, 3, "COLLECTING_DOCS", 6);
  await project(clients.lakshmi, "tds_quarterly", harika.id, 2, "IN_PROGRESS", 17);
  const itr = await project(
    clients.anjali,
    "itr_individual_no_audit",
    suresh.id,
    6,
    "IN_PROGRESS",
    -3,
  );
  await project(clients.venkat, "bookkeeping_monthly", harika.id, 0, "NOT_STARTED", 26);

  await sharma.db.task.createMany({
    data: [
      {
        firmId,
        projectId: gst.id,
        title: "Collect purchase register",
        assigneeId: suresh.id,
        assignedById: priya.id,
        priority: "URGENT",
        dueDate: now,
      },
      {
        firmId,
        projectId: itr.id,
        title: "Send computation for approval",
        assigneeId: suresh.id,
        assignedById: priya.id,
      },
      { firmId, title: "Renew digital signature", assigneeId: harika.id, assignedById: admin.id },
    ],
  });

  const general = await sharma.db.chatChannel.create({ data: { firmId, type: "FIRM" } });
  const members = [admin, priya, suresh, harika];
  await sharma.db.chatChannelMember.createMany({
    data: members.map((m) => ({ firmId, channelId: general.id, userId: m.id })),
  });
  await sharma.db.chatMessage.create({
    data: {
      firmId,
      channelId: general.id,
      senderId: priya.id,
      body: "GSTR-2B is out. Please download for all GST clients.",
    },
  });
  await sharma.db.chatMessage.create({
    data: {
      firmId,
      channelId: general.id,
      senderId: suresh.id,
      body: "Started with Ravi Teja Traders.",
    },
  });

  await sharma.db.uploadLink.create({
    data: (() => {
      const token = newToken();
      return {
        firmId,
        projectId: gst.id,
        tokenHash: tokenHash(token),
        tokenEnc: sharma.cipher.encrypt(token, "upload_link.token"),
        expiresAt: new Date(now.getTime() + 30 * DAY),
      };
    })(),
  });

  const rao = await createFirm(db, keys, "Rao & Co", "rao-co", "Vijayawada");
  await rao.db.user.create({
    data: {
      firmId: rao.firm.id,
      name: "Meena Rao",
      email: "meena@raoco.in",
      role: "ADMIN",
      status: "ACTIVE",
    },
  });
  await createClient(rao, keys, {
    name: "Godavari Foods",
    type: "PROPRIETOR",
    pan: "ABCDE1234F",
    phone: "+919848056789",
  });

  return { sharma: sharma.firm, rao: rao.firm };
}
