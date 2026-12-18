import type { RequestHandler } from "express";
import { checkHealth, type Ping } from "./service.js";

export function healthController(ping: Ping): RequestHandler {
  return async (req, res) => {
    const result = await checkHealth(ping);
    if (!result.ok) req.log.error({ err: result.error }, "health check: database down");
    res.status(result.ok ? 200 : 503).json({
      data: { server: "ok", database: result.ok ? "ok" : "down" },
    });
  };
}
