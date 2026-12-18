import { pino } from "pino";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseEnv } from "../config/env.js";
import { createMailer } from "../lib/mailer.js";
import { testEnvSource } from "./helpers.js";

afterEach(() => vi.unstubAllGlobals());

const mail = {
  to: "a@sharmaca.test",
  subject: "Code",
  text: "Your code is 123456.",
  fromName: "X<>",
};
const env = parseEnv({ ...testEnvSource(), RESEND_API_KEY: "test-key" });

function mailer(status: number) {
  const sent: { from: string }[] = [];
  vi.stubGlobal("fetch", async (_url: string, init: { body: string }) => {
    sent.push(JSON.parse(init.body));
    return new Response('{"message":"domain is not verified"}', { status });
  });
  const logger = pino({ level: "silent" });
  const warn = vi.spyOn(logger, "warn");
  return { sent, warn, mailer: createMailer(env, logger) };
}

describe("mail through the provider", () => {
  it("sends with a cleaned sender name and prints nothing", async () => {
    const { sent, warn, mailer: m } = mailer(200);
    await m.send(mail);
    expect(sent[0]!.from).toBe("X <no-reply@cadock.in>");
    expect(warn).not.toHaveBeenCalled();
  });

  it("reports a refusal and, outside production, prints the mail", async () => {
    const { warn, mailer: m } = mailer(403);
    await expect(m.send(mail)).rejects.toThrow("403");
    expect(warn.mock.calls[0]![0]).toContain("123456");
  });
});
