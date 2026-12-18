/* eslint-disable no-restricted-syntax -- health figures cover the whole platform; counts and sizes only */
import type { Db } from "../../lib/db.js";

const DAY = 24 * 60 * 60_000;
const KEEP_DAYS = 30;

/** S40 Health tab: errors and failed mail in the last 24 hours, storage and usage totals. */
export async function getHealth(db: Db) {
  const since = new Date(Date.now() - DAY);
  // Old events are dropped here, so the table cannot grow without limit.
  await db.system.systemEvent.deleteMany({
    where: { at: { lt: new Date(Date.now() - KEEP_DAYS * DAY) } },
  });

  const started = Date.now();
  const database = await db.ping().then(
    () => ({ ok: true, ms: Date.now() - started }),
    () => ({ ok: false, ms: null }),
  );

  const [errors, emailFailures, recent, files, firms, users] = await Promise.all([
    db.system.systemEvent.count({ where: { kind: "ERROR", at: { gte: since } } }),
    db.system.systemEvent.count({ where: { kind: "EMAIL_FAILED", at: { gte: since } } }),
    db.system.systemEvent.findMany({
      where: { at: { gte: since } },
      select: { id: true, kind: true, summary: true, detail: true, requestId: true, at: true },
      orderBy: { at: "desc" },
      take: 50,
    }),
    // Deleted files are still stored, so they count here too.
    db.system.document.aggregate({ _count: { _all: true }, _sum: { size: true } }),
    db.system.firm.groupBy({ by: ["status"], _count: { _all: true } }),
    db.system.user.count({ where: { status: "ACTIVE" } }),
  ]);
  const firmCount = (status: string) => firms.find((f) => f.status === status)?._count._all ?? 0;
  return {
    database,
    errors,
    emailFailures,
    recent,
    storageBytes: files._sum.size ?? 0,
    files: files._count._all,
    firmsActive: firmCount("ACTIVE"),
    firmsSuspended: firmCount("SUSPENDED"),
    users,
  };
}
