import { mkdir, open, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { createHmac, timingSafeEqual } from "node:crypto";
import { fileType } from "./files.js";
import { objectUrl, presign, type S3Config } from "./s3.js";

const URL_SECONDS = 5 * 60;

export type Storage = {
  uploadUrl: (key: string) => string;
  downloadUrl: (key: string, fileName: string, inline: boolean) => string;
  /** Size in bytes, or null when nothing was uploaded. */
  size: (key: string) => Promise<number | null>;
  head: (key: string, bytes: number) => Promise<Buffer>;
  remove: (key: string) => Promise<void>;
};

const disposition = (fileName: string, inline: boolean) =>
  `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(fileName)}`;

/** Supabase Storage in production, or any S3-compatible store. */
export function s3Storage(config: S3Config): Storage {
  const sign = (method: string, key: string, query?: Record<string, string>) =>
    presign({ ...config, method, url: objectUrl(config, key), expires: URL_SECONDS, query });
  return {
    uploadUrl: (key) => sign("PUT", key),
    downloadUrl: (key, name, inline) =>
      sign("GET", key, {
        "response-content-disposition": disposition(name, inline),
        // The stored type came from the uploader; serve the one the extension stands for.
        "response-content-type": fileType(key)?.mime ?? "application/octet-stream",
      }),
    async size(key) {
      const res = await fetch(sign("HEAD", key), { method: "HEAD" });
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`Storage returned ${res.status}`);
      return Number(res.headers.get("content-length"));
    },
    async head(key, bytes) {
      const res = await fetch(sign("GET", key), { headers: { Range: `bytes=0-${bytes - 1}` } });
      if (!res.ok) throw new Error(`Storage returned ${res.status}`);
      return Buffer.from(await res.arrayBuffer());
    },
    async remove(key) {
      const res = await fetch(sign("DELETE", key), { method: "DELETE" });
      if (!res.ok && res.status !== 404) throw new Error(`Storage returned ${res.status}`);
    },
  };
}

/** Development only: files on disk, reached through signed URLs on this API. */
export function localStorage(dir: string, apiUrl: string, secret: string) {
  const root = path.resolve(dir);
  const file = (key: string) => {
    const full = path.resolve(root, key);
    if (!full.startsWith(root + path.sep)) throw new Error("Bad storage key");
    return full;
  };
  const mac = (parts: string[]) =>
    createHmac("sha256", secret).update(parts.join("\n")).digest("base64url");
  const url = (method: string, key: string, extra = "") => {
    const exp = String(Date.now() + URL_SECONDS * 1000);
    const query = new URLSearchParams({ key, exp, extra, sig: mac([method, key, exp, extra]) });
    return `${apiUrl}/api/v1/storage/local?${query}`;
  };
  return {
    uploadUrl: (key: string) => url("PUT", key),
    downloadUrl: (key: string, name: string, inline: boolean) =>
      url("GET", key, disposition(name, inline)),
    size: async (key: string) => (await stat(file(key)).catch(() => null))?.size ?? null,
    async head(key: string, bytes: number) {
      const handle = await open(file(key));
      try {
        const { buffer, bytesRead } = await handle.read(Buffer.alloc(bytes), 0, bytes, 0);
        return buffer.subarray(0, bytesRead);
      } finally {
        await handle.close();
      }
    },
    remove: (key: string) => rm(file(key), { force: true }),
    /** For the dev route: is this link genuine and still valid? */
    verify(method: string, query: Record<string, string>) {
      const { key = "", exp = "", extra = "", sig = "" } = query;
      const expected = Buffer.from(mac([method, key, exp, extra]));
      const given = Buffer.from(sig);
      const ok = given.length === expected.length && timingSafeEqual(given, expected);
      return ok && Number(exp) > Date.now() ? { key, extra, path: file(key) } : null;
    },
    async write(key: string, data: Buffer) {
      await mkdir(path.dirname(file(key)), { recursive: true });
      await writeFile(file(key), data);
    },
  };
}
export type LocalStorage = ReturnType<typeof localStorage>;
