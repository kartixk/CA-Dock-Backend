/**
 * Dates that repeat every month. These are the examples given in the product spec (S21).
 * They are not adjusted for weekends or holidays and must be confirmed with the firm's CA
 * before launch (see Known risks in PLAN.md).
 */
export const MONTHLY_DATES = [
  { day: 7, label: "TDS payment" },
  { day: 11, label: "GSTR-1" },
  { day: 20, label: "GSTR-3B" },
] as const;
