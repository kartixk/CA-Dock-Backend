/**
 * Virus scan hook (PLAN D8).
 * TODO: call a scanning service before launch. Until then files are marked NOT_SCANNED,
 * which production refuses to accept.
 */
export const scanFile: (key: string) => Promise<"NOT_SCANNED" | "CLEAN" | "INFECTED"> = async () =>
  "NOT_SCANNED";
