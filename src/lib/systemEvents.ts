import type { Db } from "./db.js";
import type { Mailer } from "./mailer.js";

type Event = {
  kind: "ERROR" | "EMAIL_FAILED";
  summary: string;
  detail?: string;
  requestId?: string;
};

/** For the platform console Health tab. Recording must never break the request it describes. */
export async function recordSystemEvent(db: Db, event: Event) {
  await db.system.systemEvent
    .create({
      data: {
        kind: event.kind,
        summary: event.summary.slice(0, 200),
        detail: event.detail?.slice(0, 300),
        requestId: event.requestId,
      },
    })
    .catch(() => null);
}

/** A mailer that also notes every failed send, then fails as before. */
export function withFailureLog(mailer: Mailer, db: Db): Mailer {
  return {
    async send(mail) {
      try {
        await mailer.send(mail);
      } catch (err) {
        // The address is left out; the subject and the provider's reason are enough to act on.
        await recordSystemEvent(db, {
          kind: "EMAIL_FAILED",
          summary: mail.subject,
          detail: err instanceof Error ? err.message : "Unknown error",
        });
        throw err;
      }
    },
  };
}
