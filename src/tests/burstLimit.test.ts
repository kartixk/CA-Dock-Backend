import { describe, expect, it } from "vitest";
import { burstLimit } from "../lib/burstLimit.js";

describe("burstLimit", () => {
  it("allows up to the limit, then refuses until the window ends", () => {
    const start = 1_000_000;
    for (let i = 0; i < 3; i++) burstLimit("u1", 3, 60, start);
    expect(() => burstLimit("u1", 3, 60, start + 1000)).toThrow(/Too many requests/);
    expect(() => burstLimit("u2", 3, 60, start + 1000)).not.toThrow();
    expect(() => burstLimit("u1", 3, 60, start + 61_000)).not.toThrow();
  });
});
