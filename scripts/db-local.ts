import { startPostgres } from "./postgres.js";

const db = await startPostgres("../.cache/postgres-local", 5434);
console.log(`Local database ready on port 5434. Press Ctrl+C to stop.\n${db.url}`);

const stop = async () => {
  await db.stop();
  process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
setInterval(() => {}, 60_000);
