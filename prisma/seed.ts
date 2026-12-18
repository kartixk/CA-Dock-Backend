import { parseEnv } from "../src/config/env.js";
import { keyFromBase64 } from "../src/lib/crypto.js";
import { createDb } from "../src/lib/db.js";
import { seed } from "./seed-data.js";

const env = parseEnv(process.env);
const host = new URL(env.DATABASE_URL).hostname;
// The seed is sample data only and must never touch a hosted database.
if (env.NODE_ENV === "production" || !["localhost", "127.0.0.1"].includes(host)) {
  throw new Error("Seed runs only against a local development database");
}

const db = createDb(env.DATABASE_URL);
try {
  if (await db.system.firm.count()) {
    console.log("Database already has data. Nothing was changed.");
  } else {
    await seed(db, {
      masterKey: keyFromBase64(env.MASTER_KEY, "MASTER_KEY"),
      panHmacKey: keyFromBase64(env.PAN_HMAC_KEY, "PAN_HMAC_KEY"),
    });
    console.log("Seeded Sharma & Associates and Rao & Co.");
  }
} finally {
  await db.close();
}
