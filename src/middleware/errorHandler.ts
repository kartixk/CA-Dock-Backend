import type { ErrorRequestHandler, RequestHandler } from "express";
import { HttpError } from "../lib/errors.js";

export const notFound: RequestHandler = () => {
  throw new HttpError(404, "NOT_FOUND", "Not found.");
};

/** One place for every error. Internal details are logged, never sent. */
export const errorHandler: ErrorRequestHandler = (err, req, res, next) => {
  if (res.headersSent) return next(err);

  if (err instanceof HttpError) {
    if (err.retryAfter) res.setHeader("Retry-After", String(err.retryAfter));
    res
      .status(err.status)
      .json({ error: { code: err.code, message: err.message, fields: err.fields } });
    return;
  }

  // body-parser errors carry a 4xx status.
  const status = (err as { status?: number }).status;
  if (status && status >= 400 && status < 500) {
    const message = status === 413 ? "Request is too large." : "Request could not be read.";
    res.status(status).json({ error: { code: "BAD_REQUEST", message } });
    return;
  }

  req.log.error({ err }, "unhandled error");
  res.status(500).json({ error: { code: "INTERNAL", message: "Something went wrong." } });
};
