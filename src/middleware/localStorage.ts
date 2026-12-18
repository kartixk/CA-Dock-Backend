import express, { Router } from "express";
import { HttpError } from "../lib/errors.js";
import { fileType, MAX_FILE_BYTES } from "../lib/files.js";
import type { LocalStorage } from "../lib/storage.js";

/** Stands in for the storage service on a developer machine. The signature is the permission. */
export function localStorageRoutes(storage: LocalStorage) {
  const read = (method: string, query: unknown) => {
    const found = storage.verify(method, query as Record<string, string>);
    if (!found) throw new HttpError(403, "LINK_EXPIRED", "This file link has expired.");
    return found;
  };
  return Router()
    .put(
      "/storage/local",
      express.raw({ type: () => true, limit: MAX_FILE_BYTES }),
      async (req, res) => {
        const { key } = read("PUT", req.query);
        await storage.write(key, req.body as Buffer);
        res.sendStatus(200);
      },
    )
    .get("/storage/local", (req, res) => {
      const { key, extra, path } = read("GET", req.query);
      // The preview is shown inside the app, which is another origin in development.
      res.removeHeader("X-Frame-Options");
      res.removeHeader("Content-Security-Policy");
      res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
      res.setHeader("Content-Disposition", extra);
      res.type(fileType(key)?.mime ?? "application/octet-stream");
      res.sendFile(path, { dotfiles: "allow" });
    });
}
