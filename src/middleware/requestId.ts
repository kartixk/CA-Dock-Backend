import { randomUUID } from "node:crypto";
import type { RequestHandler } from "express";

/** A server-generated id on every request, for logs and the X-Request-Id response header. */
export const requestId: RequestHandler = (req, res, next) => {
  req.id = randomUUID();
  res.setHeader("X-Request-Id", req.id);
  next();
};
