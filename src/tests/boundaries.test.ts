import { ESLint } from "eslint";
import { describe, expect, it } from "vitest";

// A lint rule that silently matches nothing looks the same as a passing one, so test it.
async function violations(filePath: string, specifier: string) {
  const eslint = new ESLint({ cwd: process.cwd() });
  const [result] = await eslint.lintText(`export * from "${specifier}";\n`, { filePath });
  return result!.messages.filter((m) => m.ruleId === "boundaries/dependencies").length;
}

describe("module boundary lint rules", () => {
  it("blocks reaching into another module", async () => {
    expect(await violations("src/modules/probe/a.ts", "../health/routes.js")).toBe(1);
  }, 30_000);

  it("blocks lib importing a module", async () => {
    expect(await violations("src/lib/probe.ts", "../modules/health/index.js")).toBe(1);
  }, 30_000);

  it("allows public interfaces, own files and lib", async () => {
    expect(await violations("src/modules/probe/a.ts", "../health/index.js")).toBe(0);
    expect(await violations("src/modules/health/a.ts", "./routes.js")).toBe(0);
    expect(await violations("src/modules/health/a.ts", "../../lib/errors.js")).toBe(0);
  }, 30_000);
});

describe("tenant bypass lint rules", () => {
  async function count(code: string) {
    const eslint = new ESLint({ cwd: process.cwd() });
    const [result] = await eslint.lintText(code, { filePath: "src/modules/probe/a.ts" });
    return result!.messages.filter((m) => m.ruleId?.startsWith("no-restricted")).length;
  }

  it("blocks unscoped database access in modules", async () => {
    expect(
      await count("declare const db: { system: number };\nexport const x = db.system;\n"),
    ).toBe(1);
    expect(
      await count(
        'import { PrismaClient } from "@prisma/client";\nexport const p = new PrismaClient();\n',
      ),
    ).toBe(1);
  }, 30_000);
});
