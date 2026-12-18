/* eslint-disable no-restricted-syntax -- runs from the session check, before a firm is known to the caller */
import type { Db } from "../../lib/db.js";

export const DEFAULT_IDLE_MINUTES = 15;

/**
 * PLAN D6: worked time is the sum of presence intervals. A request within the idle limit of the
 * last one extends the open interval; a later one starts a new interval, so idle gaps count for nothing.
 */
export async function touchPresence(
  db: Db,
  who: { firmId: string; userId: string },
  idleMinutes = DEFAULT_IDLE_MINUTES,
  now = new Date(),
) {
  const last = await db.system.presenceInterval.findFirst({
    where: { userId: who.userId },
    orderBy: { endedAt: "desc" },
  });
  if (last && now.getTime() - last.endedAt.getTime() <= idleMinutes * 60_000) {
    await db.system.presenceInterval.update({ where: { id: last.id }, data: { endedAt: now } });
  } else {
    await db.system.presenceInterval.create({
      data: { firmId: who.firmId, userId: who.userId, startedAt: now, endedAt: now },
    });
  }
}
