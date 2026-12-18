import type { Ctx } from "../../lib/ctx.js";
import { isoDate, todayIst } from "../../lib/dates.js";
import type { Db } from "../../lib/db.js";
import { OPEN_STATUS, visibleProjects } from "../projects/index.js";
import { MONTHLY_DATES } from "./statutory.js";

export type DeadlineDeps = { db: Db };

const select = {
  id: true,
  title: true,
  dueDate: true,
  status: true,
  client: { select: { id: true, name: true } },
} as const;

/** Project due dates (yours to see) and statutory dates for one month, plus everything overdue. */
export async function deadlines({ db }: DeadlineDeps, ctx: Ctx, month: string) {
  const scoped = db.forFirm(ctx);
  const [year, mon] = month.split("-").map(Number) as [number, number];
  const from = new Date(Date.UTC(year, mon - 1, 1));
  const to = new Date(Date.UTC(year, mon, 0));
  const today = todayIst();
  const open = { AND: [visibleProjects(ctx), { status: OPEN_STATUS }] };
  const [inMonth, late, templates] = await Promise.all([
    scoped.project.findMany({
      where: { AND: [open, { dueDate: { gte: from, lte: to } }] },
      orderBy: [{ dueDate: "asc" }, { id: "asc" }],
      take: 500,
      select,
      relationLoadStrategy: "join",
    }),
    scoped.project.findMany({
      where: { AND: [open, { dueDate: { lt: today } }] },
      orderBy: [{ dueDate: "asc" }, { id: "asc" }],
      take: 100,
      select,
      relationLoadStrategy: "join",
    }),
    scoped.workflowTemplate.findMany({
      where: { statutoryDue: { gte: from, lte: to } },
      select: { name: true, fy: true, statutoryDue: true },
    }),
  ]);
  const item = (p: (typeof inMonth)[number]) => ({
    id: p.id,
    title: p.title,
    client: p.client,
    dueDate: isoDate(p.dueDate)!,
    status: p.status,
    overdueDays:
      p.dueDate && p.dueDate < today ? Math.round((+today - +p.dueDate) / 86_400_000) : 0,
  });
  const lastDay = to.getUTCDate();
  const statutory = [
    ...MONTHLY_DATES.filter((d) => d.day <= lastDay).map((d) => ({
      date: isoDate(new Date(Date.UTC(year, mon - 1, d.day)))!,
      label: d.label,
    })),
    ...templates.map((t) => ({
      date: isoDate(t.statutoryDue)!,
      label: `${t.name} due date, FY ${t.fy}`,
    })),
  ].sort((a, b) => a.date.localeCompare(b.date) || a.label.localeCompare(b.label));
  return {
    month,
    today: isoDate(today)!,
    projects: inMonth.map(item),
    overdue: late.map(item),
    statutory,
  };
}
