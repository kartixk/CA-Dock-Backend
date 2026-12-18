import { Router } from "express";
import { healthController } from "./controller.js";
import type { Ping } from "./service.js";

export function healthRoutes(ping: Ping) {
  return Router().get("/health", healthController(ping));
}
