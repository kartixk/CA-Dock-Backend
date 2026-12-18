import { pino } from "pino";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import { parseEnv } from "../config/env.js";
import type { Db } from "../lib/db.js";
import { testEnv, testEnvSource } from "./helpers.js";

const ORIGIN = "http://localhost:3000";
const app = (ping = async () => {}) =>
  createApp({
    env: testEnv("postgresql://unused:unused@localhost:1/unused"),
    logger: pino({ level: "silent" }),
    db: { ping } as unknown as Db,
    mailer: { send: async () => {} },
  });

describe("GET /health", () => {
  it("reports ok when the database answers, on both paths", async () => {
    for (const path of ["/health", "/api/v1/health"]) {
      const res = await request(app()).get(path);
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({ server: "ok", database: "ok" });
    }
  });

  it("returns 503 without leaking the reason when the database is down", async () => {
    const res = await request(
      app(async () => {
        throw new Error("password authentication failed for user secret");
      }),
    ).get("/health");
    expect(res.status).toBe(503);
    expect(res.body.data.database).toBe("down");
    expect(res.text).not.toContain("secret");
  });
});

describe("common middleware", () => {
  it("sets request id and security headers", async () => {
    const res = await request(app()).get("/health");
    expect(res.headers["x-request-id"]).toMatch(/^[0-9a-f-]{36}$/);
    expect(res.headers["content-security-policy"]).toBeDefined();
    expect(res.headers["x-powered-by"]).toBeUndefined();
  });

  it("allows only the frontend origin, with credentials", async () => {
    const good = await request(app()).get("/health").set("Origin", ORIGIN);
    expect(good.headers["access-control-allow-origin"]).toBe(ORIGIN);
    expect(good.headers["access-control-allow-credentials"]).toBe("true");

    const bad = await request(app()).get("/health").set("Origin", "https://evil.example");
    expect(bad.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("uses the standard error shape", async () => {
    const missing = await request(app()).get("/nope");
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe("NOT_FOUND");

    const broken = await request(app())
      .post("/nope")
      .set("Content-Type", "application/json")
      .send("{bad");
    expect(broken.status).toBe(400);
    expect(broken.body.error.code).toBe("BAD_REQUEST");
  });
});

describe("parseEnv", () => {
  const source = { ...testEnvSource(), DATABASE_URL: "mysql://u:hunter2@x" };

  it("fails fast and names the variable without printing its value", () => {
    expect(() => parseEnv(source)).toThrow(/DATABASE_URL/);
    expect(() => parseEnv(source)).not.toThrow(/hunter2/);
  });

  it("requires a mail provider in production, so codes are never printed there", () => {
    expect(() => parseEnv({ ...testEnvSource(), NODE_ENV: "production" })).toThrow(
      /RESEND_API_KEY/,
    );
  });
});
