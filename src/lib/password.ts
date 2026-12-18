import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

const derive = promisify(scrypt) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>;
const KEY_LENGTH = 64;

/** Salted scrypt hash, stored as `salt:hash` in hex. */
export async function hashPassword(password: string) {
  const salt = randomBytes(16);
  const hash = await derive(password, salt, KEY_LENGTH);
  return `${salt.toString("hex")}:${hash.toString("hex")}`;
}

export async function verifyPassword(password: string, stored: string | null | undefined) {
  // Hash against a dummy when there is no stored value, so timing does not reveal the email.
  const [saltHex = "", hashHex = ""] = (stored ?? `${"0".repeat(32)}:${"0".repeat(128)}`).split(
    ":",
  );
  const expected = Buffer.from(hashHex, "hex");
  const actual = await derive(password, Buffer.from(saltHex, "hex"), KEY_LENGTH);
  return Boolean(stored) && expected.length === actual.length && timingSafeEqual(expected, actual);
}
