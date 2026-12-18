import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from "node:crypto";

const VERSION = "v1";

export function keyFromBase64(value: string, name: string): Buffer {
  const key = Buffer.from(value, "base64");
  if (key.length !== 32) throw new Error(`${name} must be 32 random bytes in base64`);
  return key;
}

/** AES-256-GCM. `context` (firm and column) is authenticated, so a value cannot be moved elsewhere. */
export function encrypt(plain: string, key: Buffer, context: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(context));
  const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return [VERSION, iv, cipher.getAuthTag(), body]
    .map((part) => (typeof part === "string" ? part : part.toString("base64url")))
    .join(".");
}

export function decrypt(value: string, key: Buffer, context: string): string {
  const [version, iv, tag, body] = value.split(".");
  if (version !== VERSION || !iv || !tag || body === undefined)
    throw new Error("Not an encrypted value");
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"), {
    authTagLength: 16,
  });
  decipher.setAAD(Buffer.from(context));
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([
    decipher.update(Buffer.from(body, "base64url")),
    decipher.final(),
  ]).toString("utf8");
}

/** Random data key for one firm, returned wrapped by the master key for storage on the firm row. */
export function createWrappedDataKey(masterKey: Buffer, firmId: string): string {
  return encrypt(randomBytes(32).toString("base64"), masterKey, `${firmId}:data-key`);
}

export function firmCipher(masterKey: Buffer, firm: { id: string; dataKey: string }) {
  const key = keyFromBase64(
    decrypt(firm.dataKey, masterKey, `${firm.id}:data-key`),
    "firm data key",
  );
  return {
    /** `column` is "table.field", for example "client.pan". */
    encrypt: (plain: string, column: string) => encrypt(plain, key, `${firm.id}:${column}`),
    decrypt: (value: string, column: string) => decrypt(value, key, `${firm.id}:${column}`),
  };
}

export type FirmCipher = ReturnType<typeof firmCipher>;

/** Keyed hash for PAN search and duplicate checks. Differs per firm for the same PAN. */
export function panHash(pan: string, firmId: string, hmacKey: Buffer): string {
  return createHmac("sha256", hmacKey)
    .update(`${firmId}:${pan.trim().toUpperCase()}`)
    .digest("hex");
}

/** For high-entropy random tokens (sessions, links, invites). Not for passwords or short codes. */
export const tokenHash = (token: string) => createHash("sha256").update(token).digest("hex");
export const newToken = () => randomBytes(32).toString("base64url");
