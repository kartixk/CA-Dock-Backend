import { createHmac, timingSafeEqual } from "node:crypto";

/** A short-lived signed value the browser hands back, so the server need not remember it. */
export function createTicket(secret: string, purpose: string, data: object, seconds: number) {
  const body = Buffer.from(JSON.stringify({ ...data, exp: Date.now() + seconds * 1000 })).toString(
    "base64url",
  );
  return `${body}.${createHmac("sha256", secret).update(`${purpose}:${body}`).digest("base64url")}`;
}

export function readTicket<T>(
  secret: string,
  purpose: string,
  ticket: string,
): (T & { exp: number }) | null {
  const [body, mac] = ticket.split(".");
  if (!body || !mac) return null;
  const expected = createHmac("sha256", secret).update(`${purpose}:${body}`).digest("base64url");
  if (mac.length !== expected.length || !timingSafeEqual(Buffer.from(mac), Buffer.from(expected)))
    return null;
  const data = JSON.parse(Buffer.from(body, "base64url").toString()) as T & { exp: number };
  return data.exp > Date.now() ? data : null;
}
