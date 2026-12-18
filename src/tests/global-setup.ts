import { execSync } from "node:child_process";
import { rmSync } from "node:fs";
import type { TestProject } from "vitest/node";
import { startPostgres } from "../../scripts/postgres.js";

declare module "vitest" {
  export interface ProvidedContext {
    databaseUrl: string;
  }
}

/** A fresh database with the committed migrations. Set TEST_DATABASE_URL to use your own (CI). */
export default async function setup(project: TestProject) {
  let url = process.env.TEST_DATABASE_URL;
  let stop = async () => {};
  if (!url) {
    const dir = "../.cache/postgres-test";
    rmSync(dir, { recursive: true, force: true });
    ({ url, stop } = await startPostgres(dir, 5435));
  }
  execSync("npx prisma migrate deploy", {
    env: { ...process.env, DATABASE_URL: url, DIRECT_URL: url },
    stdio: "pipe",
  });
  project.provide("databaseUrl", url);
  return stop;
}
