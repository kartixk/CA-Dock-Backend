import { describe, expect, it } from "vitest";
import { parseEnv } from "../config/env.js";
import { testEnvSource } from "./helpers.js";

const withOrigins = (value: string) => ({ ...testEnvSource(), FRONTEND_ORIGIN: value });

describe("FRONTEND_ORIGIN", () => {
  it("accepts several sites; the first is used in email links", () => {
    const env = parseEnv(withOrigins("https://cadock.vercel.app/, http://localhost:3000"));
    expect(env.FRONTEND_ORIGINS).toEqual(["https://cadock.vercel.app", "http://localhost:3000"]);
    expect(env.FRONTEND_ORIGIN).toBe("https://cadock.vercel.app");
  });

  it("still accepts one site", () => {
    expect(parseEnv(withOrigins("http://localhost:3000")).FRONTEND_ORIGINS).toEqual([
      "http://localhost:3000",
    ]);
  });

  it("refuses an empty or broken list", () => {
    expect(() => parseEnv(withOrigins(""))).toThrow(/FRONTEND_ORIGIN/);
    expect(() => parseEnv(withOrigins("http://localhost:3000, not-a-url"))).toThrow(
      /FRONTEND_ORIGIN/,
    );
  });
});
