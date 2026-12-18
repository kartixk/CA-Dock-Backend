import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  createWrappedDataKey,
  decrypt,
  encrypt,
  firmCipher,
  keyFromBase64,
  panHash,
} from "../lib/crypto.js";
import { financialYear } from "../lib/dates.js";

const key = randomBytes(32);

describe("field encryption", () => {
  it("round trips, with a new ciphertext each time", () => {
    const a = encrypt("ABCDE1234F", key, "firm1:client.pan");
    const b = encrypt("ABCDE1234F", key, "firm1:client.pan");
    expect(a).not.toBe(b);
    expect(a).not.toContain("ABCDE1234F");
    expect(decrypt(a, key, "firm1:client.pan")).toBe("ABCDE1234F");
    expect(decrypt(encrypt("", key, "c"), key, "c")).toBe("");
    expect(decrypt(encrypt("₹ విశాఖ", key, "c"), key, "c")).toBe("₹ విశాఖ");
  });

  it("fails with a wrong key, a changed value or another column", () => {
    const value = encrypt("secret", key, "firm1:client.pan");
    expect(() => decrypt(value, randomBytes(32), "firm1:client.pan")).toThrow();
    expect(() => decrypt(value, key, "firm2:client.pan")).toThrow();
    expect(() => decrypt(value, key, "firm1:client.gstin")).toThrow();
    const parts = value.split(".");
    parts[3] = Buffer.from("tampered").toString("base64url");
    expect(() => decrypt(parts.join("."), key, "firm1:client.pan")).toThrow();
    expect(() => decrypt("ABCDE1234F", key, "c")).toThrow();
  });

  it("keeps each firm's data key usable only for that firm", () => {
    const master = randomBytes(32);
    const dataKey = createWrappedDataKey(master, "firm1");
    const cipher = firmCipher(master, { id: "firm1", dataKey });
    expect(cipher.decrypt(cipher.encrypt("x", "a.b"), "a.b")).toBe("x");
    expect(() => firmCipher(master, { id: "firm2", dataKey })).toThrow();
    expect(() => firmCipher(randomBytes(32), { id: "firm1", dataKey })).toThrow();
    expect(() => keyFromBase64("c2hvcnQ=", "MASTER_KEY")).toThrow(/MASTER_KEY/);
  });

  it("hashes PAN case-insensitively and differently per firm", () => {
    expect(panHash("abcde1234f ", "f1", key)).toBe(panHash("ABCDE1234F", "f1", key));
    expect(panHash("ABCDE1234F", "f1", key)).not.toBe(panHash("ABCDE1234F", "f2", key));
  });
});

describe("financial year", () => {
  it("changes at midnight IST on 1 April", () => {
    expect(financialYear(new Date("2026-03-31T18:29:00Z"))).toBe("2025-26");
    expect(financialYear(new Date("2026-03-31T18:30:00Z"))).toBe("2026-27");
  });
});
