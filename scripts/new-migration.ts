import { execSync } from "node:child_process";
import { rmSync } from "node:fs";
import { startPostgres } from "./postgres.js";

// Creates a migration from schema changes using a throwaway database: npm run db:new-migration -- <name>
const name = process.argv[2];
if (!name || !/^[a-z0-9_]+$/.test(name)) throw new Error("Give a migration name in lower_case");
const dir = "../.cache/postgres-migrate";
rmSync(dir, { recursive: true, force: true });
const db = await startPostgres(dir, 5436);
try {
  execSync(`npx prisma migrate dev --create-only --skip-generate --skip-seed --name ${name}`, {
    stdio: "inherit",
    env: { ...process.env, DATABASE_URL: db.url, DIRECT_URL: db.url },
  });
} finally {
  await db.stop();
}
