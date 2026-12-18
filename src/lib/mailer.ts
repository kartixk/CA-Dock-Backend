import type { Logger } from "pino";
import type { Env } from "../config/env.js";

export type Mail = { to: string; subject: string; text: string; fromName?: string };
export type Mailer = { send: (mail: Mail) => Promise<void> };

export function createMailer(env: Env, logger: Logger): Mailer {
  if (!env.RESEND_API_KEY) {
    // Development only (env.ts requires a key in production): print instead of sending.
    return {
      send: async (mail) => {
        logger.info(`MAIL to ${mail.to}: ${mail.subject}\n${mail.text}`);
      },
    };
  }
  return {
    async send({ to, subject, text, fromName = "CAdock" }) {
      const res = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.RESEND_API_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          from: `${fromName.replace(/[<>"\r\n]/g, "")} <${env.MAIL_FROM_DEFAULT}>`,
          to,
          subject,
          text,
        }),
        signal: AbortSignal.timeout(10_000),
      });
      if (res.ok) return;
      const reason = (await res.text().catch(() => "")).slice(0, 300);
      // Without a verified domain the provider only delivers to its account owner. In
      // development the mail is printed, so codes and invite links are not lost.
      if (env.NODE_ENV !== "production") {
        logger.warn(`MAIL NOT DELIVERED to ${to}: ${subject}\n${text}`);
      }
      throw new Error(`Email provider returned ${res.status}: ${reason}`);
    },
  };
}
