import { createHmac } from "node:crypto";

// Keyed, because four digits could be guessed offline from a plain hash.
export const pinHash = (secret: string, linkId: string, pin: string) =>
  createHmac("sha256", secret).update(`pin:${linkId}:${pin}`).digest("hex");
