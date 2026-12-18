import type { Ctx } from "../../lib/ctx.js";
import type { Db } from "../../lib/db.js";
import { addDays, DAY_MS, isoDate, todayIst } from "../../lib/dates.js";
import { HttpError } from "../../lib/errors.js";

export type Hours = {
  start: string;
  end: string;
  lateAfter: string;
  halfDayMinutes: number;
  idleMinutes: number;
};
export const DEFAULT_HOURS: Hours = {
  start: "09:30",
  end: "18:30",
  lateAfter: "09:45",
  halfDayMinutes: 240,
  idleMinutes: 15,
};
export const hoursOf = (json: unknown): Hours => ({
  ...DEFAULT_HOURS,
  ...((json as Partial<Hours> | null) ?? {}),
});

const IST_MS = 5.5 * 3_600_000;
const MAX_DAYS = 62;
export type Status = "PRESENT" | "HALF" | "ABSENT" | "LEAVE";
export type Cell = {
  date: string;
  status: Status | null;
  workedMinutes: number;
  idleMinutes: number;
  firstLogin: Date | null;
  lastLogout: Date | null;
  late: boolean;
  weekend: boolean;
};

const minutesOfDay = (hhmm: string) => {
  const [h = "0", m = "0"] = hhmm.split(":");
  return Number(h) * 60 + Number(m);
};
const date = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

/**
 * One row per active person per day (PRD S30). Worked time is the sum of presence intervals
 * (idle gaps over the limit are never inside one, PLAN D6). Days are India days.
 */
export async function attendanceFor(
  db: Db,
  ctx: Ctx,
  range: { from: string; to: string },
  userId?: string,
) {
  const from = date(range.from);
  const to = date(range.to);
  const dayCount = Math.round((to.getTime() - from.getTime()) / DAY_MS) + 1;
  if (dayCount < 1 || dayCount > MAX_DAYS) {
    throw new HttpError(400, "VALIDATION", "Choose a range of up to 62 days.");
  }
  const scoped = db.forFirm(ctx);
  const firm = await scoped.firm.findFirstOrThrow({ select: { workingHours: true } });
  const hours = hoursOf(firm.workingHours);
  const people = await scoped.user.findMany({
    where: { status: "ACTIVE", ...(userId && { id: userId }) },
    select: { id: true, name: true, role: true },
    orderBy: [{ name: "asc" }, { id: "asc" }],
    take: 300,
  });
  if (userId && people.length === 0) throw new HttpError(404, "NOT_FOUND", "Person not found.");
  const ids = people.map((p) => p.id);
  const start = new Date(from.getTime() - IST_MS);
  const end = new Date(addDays(to, 1).getTime() - IST_MS);

  const [intervals, events, leave] = await Promise.all([
    scoped.presenceInterval.findMany({
      where: { userId: { in: ids }, startedAt: { lt: end }, endedAt: { gt: start } },
      select: { userId: true, startedAt: true, endedAt: true },
      take: 50_000,
    }),
    scoped.loginEvent.findMany({
      where: {
        userId: { in: ids },
        at: { gte: start, lt: end },
        type: { in: ["LOGOUT", "IDLE_TIMEOUT"] },
      },
      select: { userId: true, at: true },
      take: 50_000,
    }),
    scoped.leaveRequest.findMany({
      where: {
        userId: { in: ids },
        status: "APPROVED",
        fromDate: { lte: to },
        toDate: { gte: from },
      },
      select: { userId: true, fromDate: true, toDate: true },
      take: 5000,
    }),
  ]);

  const today = todayIst();
  const key = (uid: string, iso: string) => `${uid}|${iso}`;
  const worked = new Map<string, { ms: number; first: Date; last: Date }>();
  for (const iv of intervals) {
    // An interval can cross midnight; each day gets its own part.
    let cursor = iv.startedAt.getTime();
    for (;;) {
      const dayIso = new Date(cursor + IST_MS).toISOString().slice(0, 10);
      const dayEnd = date(dayIso).getTime() + DAY_MS - IST_MS;
      const partEnd = Math.min(iv.endedAt.getTime(), dayEnd);
      const k = key(iv.userId, dayIso);
      const cur = worked.get(k) ?? { ms: 0, first: new Date(cursor), last: new Date(partEnd) };
      cur.ms += partEnd - cursor;
      if (cursor < cur.first.getTime()) cur.first = new Date(cursor);
      if (partEnd > cur.last.getTime()) cur.last = new Date(partEnd);
      worked.set(k, cur);
      if (partEnd >= iv.endedAt.getTime()) break;
      cursor = partEnd;
    }
  }
  const lastOut = new Map<string, Date>();
  for (const e of events) {
    const k = key(e.userId, new Date(e.at.getTime() + IST_MS).toISOString().slice(0, 10));
    const have = lastOut.get(k);
    if (!have || e.at > have) lastOut.set(k, e.at);
  }

  const rows = people.map((person) => {
    const cells: Cell[] = [];
    for (let i = 0; i < dayCount; i++) {
      const day = addDays(from, i);
      const iso = isoDate(day)!;
      const weekend = [0, 6].includes(day.getUTCDay());
      const w = worked.get(key(person.id, iso));
      const workedMinutes = w ? Math.round(w.ms / 60_000) : 0;
      const onLeave = leave.some(
        (l) => l.userId === person.id && l.fromDate <= day && l.toDate >= day,
      );
      let status: Status | null = null;
      if (day > today) status = onLeave ? "LEAVE" : null;
      else if (onLeave) status = "LEAVE";
      else if (workedMinutes >= hours.halfDayMinutes * 2) status = "PRESENT";
      else if (workedMinutes >= hours.halfDayMinutes) status = "HALF";
      else if (!weekend) status = "ABSENT";
      const firstLogin = w?.first ?? null;
      const span = w ? Math.round((w.last.getTime() - w.first.getTime()) / 60_000) : 0;
      const firstMinutes = firstLogin
        ? Math.floor(((firstLogin.getTime() + IST_MS) % DAY_MS) / 60_000)
        : 0;
      cells.push({
        date: iso,
        status,
        workedMinutes,
        idleMinutes: Math.max(0, span - workedMinutes),
        firstLogin,
        lastLogout: lastOut.get(key(person.id, iso)) ?? w?.last ?? null,
        late:
          Boolean(firstLogin) && status !== "LEAVE" && firstMinutes > minutesOfDay(hours.lateAfter),
        weekend,
      });
    }
    return { user: person, cells };
  });
  return { hours, rows };
}

export async function loginEventsOf(db: Db, ctx: Ctx, userId: string, iso: string) {
  const scoped = db.forFirm(ctx);
  const user = await scoped.user.findUnique({
    where: { id: userId },
    select: { id: true, name: true },
  });
  if (!user) throw new HttpError(404, "NOT_FOUND", "Person not found.");
  const start = new Date(date(iso).getTime() - IST_MS);
  const events = await scoped.loginEvent.findMany({
    where: { userId, at: { gte: start, lt: new Date(start.getTime() + DAY_MS) } },
    orderBy: [{ at: "asc" }, { id: "asc" }],
    select: { id: true, type: true, at: true, ip: true, userAgent: true },
    take: 200,
  });
  await scoped.auditLog.create({
    data: {
      firmId: ctx.firmId,
      userId: ctx.userId,
      action: "ATTENDANCE_EVENTS_VIEW",
      target: `${userId}:${iso}`,
    },
  });
  return { user, events };
}

const hhmm = (m: number) =>
  `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
const csvCell = (v: string) =>
  /^[=+\-@\t\r]/.test(v) || /[",\n]/.test(v)
    ? `"${(/^[=+\-@\t\r]/.test(v) ? `'${v}` : v).replace(/"/g, '""')}"`
    : v;

/** One line per person per day. Cells starting with = + - @ are quoted so a spreadsheet cannot run them. */
export async function attendanceCsv(
  db: Db,
  ctx: Ctx,
  range: { from: string; to: string },
  userId?: string,
) {
  const { rows } = await attendanceFor(db, ctx, range, userId);
  const ist = (d: Date | null) =>
    d ? new Date(d.getTime() + IST_MS).toISOString().slice(11, 16) : "";
  const lines = [
    [
      "Name",
      "Date",
      "First login",
      "Last logout",
      "Worked (hh:mm)",
      "Idle (hh:mm)",
      "Status",
      "Late",
    ],
  ];
  for (const row of rows) {
    for (const c of row.cells) {
      if (!c.status && !c.workedMinutes) continue;
      lines.push([
        row.user.name,
        c.date.split("-").reverse().join("/"),
        ist(c.firstLogin),
        ist(c.lastLogout),
        hhmm(c.workedMinutes),
        hhmm(c.idleMinutes),
        c.status ?? "",
        c.late ? "Yes" : "",
      ]);
    }
  }
  await db.forFirm(ctx).auditLog.create({
    data: {
      firmId: ctx.firmId,
      userId: ctx.userId,
      action: "ATTENDANCE_EXPORT",
      target: `${range.from}:${range.to}`,
    },
  });
  return lines.map((l) => l.map(csvCell).join(",")).join("\r\n") + "\r\n";
}

/** Writes finished days into attendance_days so payroll (Phase 9) reads fixed numbers. */
export async function saveDay(db: Db, firmId: string, iso: string) {
  const ctx = { firmId, userId: "", role: "ADMIN" as const, requestId: "job" };
  const { rows } = await attendanceFor(db, ctx, { from: iso, to: iso });
  const scoped = db.forFirm({ firmId });
  for (const { user, cells } of rows) {
    const c = cells[0]!;
    if (!c.status) continue;
    await scoped.attendanceDay.upsert({
      where: { userId_date: { userId: user.id, date: date(iso) } },
      create: {
        firmId,
        userId: user.id,
        date: date(iso),
        firstLogin: c.firstLogin,
        lastLogout: c.lastLogout,
        workedMinutes: c.workedMinutes,
        status: c.status === "HALF" ? "HALF" : c.status,
      },
      update: {
        firstLogin: c.firstLogin,
        lastLogout: c.lastLogout,
        workedMinutes: c.workedMinutes,
        status: c.status,
      },
    });
  }
}

/** Daily job: every active firm, yesterday. */
export async function saveYesterday(db: Db) {
  // eslint-disable-next-line no-restricted-syntax -- a job that visits every firm
  const firms = await db.system.firm.findMany({
    where: { status: "ACTIVE" },
    select: { id: true },
  });
  const yesterday = isoDate(addDays(todayIst(), -1))!;
  for (const firm of firms) await saveDay(db, firm.id, yesterday);
}
