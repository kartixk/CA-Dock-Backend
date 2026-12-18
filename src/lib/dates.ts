/** Indian financial year (April to March) for a date, as "2026-27". */
export function financialYear(date: Date): string {
  const ist = new Date(date.getTime() + 5.5 * 60 * 60 * 1000);
  const year = ist.getUTCMonth() >= 3 ? ist.getUTCFullYear() : ist.getUTCFullYear() - 1;
  return `${year}-${String((year + 1) % 100).padStart(2, "0")}`;
}

export const DAY_MS = 86_400_000;

/** Today in India as UTC midnight, which is how date-only columns are stored. */
export function todayIst(now = new Date()): Date {
  const ist = new Date(now.getTime() + 5.5 * 60 * 60 * 1000);
  return new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate()));
}

export const addDays = (date: Date, days: number) => new Date(date.getTime() + days * DAY_MS);
export const isoDate = (date: Date | null) => date?.toISOString().slice(0, 10) ?? null;

/** The Indian financial year containing `now`: [1 April, next 1 April) as UTC midnights. */
export function financialYearBounds(now = new Date(), startMonth = 4): [Date, Date] {
  const today = todayIst(now);
  const year =
    today.getUTCMonth() + 1 >= startMonth ? today.getUTCFullYear() : today.getUTCFullYear() - 1;
  return [
    new Date(Date.UTC(year, startMonth - 1, 1)),
    new Date(Date.UTC(year + 1, startMonth - 1, 1)),
  ];
}
