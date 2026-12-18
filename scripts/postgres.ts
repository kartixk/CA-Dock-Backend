import { existsSync } from "node:fs";
import path from "node:path";
import EmbeddedPostgres from "embedded-postgres";

/** A Postgres server whose data stays inside this folder (PLAN decision D11). */
export async function startPostgres(dir: string, port: number) {
  const databaseDir = path.resolve(dir);
  const fresh = !existsSync(path.join(databaseDir, "PG_VERSION"));
  const pg = new EmbeddedPostgres({
    databaseDir,
    user: "cadock",
    password: "cadock",
    port,
    persistent: true,
    // Without this a Windows install uses a code page that cannot store the rupee sign or Indian scripts.
    initdbFlags: ["--encoding=UTF8", "--locale=C"],
    onLog: () => {},
  });
  if (fresh) await pg.initialise();
  await pg.start();
  if (fresh) await pg.createDatabase("cadock");
  return { url: `postgresql://cadock:cadock@localhost:${port}/cadock`, stop: () => pg.stop() };
}
