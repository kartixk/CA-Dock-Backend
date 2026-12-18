import { parseEnv } from "../src/config/env.js";
import { keyFromBase64 } from "../src/lib/crypto.js";
import { createDb } from "../src/lib/db.js";
import { createLogger } from "../src/lib/logger.js";
import { createMailer } from "../src/lib/mailer.js";
import { createFirm } from "../src/modules/platform/index.js";

// Creates a firm and mails its admin an invite, from the command line. Same as the console.
// npm run firm:create -- "Firm name" admin@example.in "Admin name"
const [name, email, adminName] = process.argv.slice(2);
if (!name || !email || !adminName)
  throw new Error('Usage: npm run firm:create -- "Firm name" email "Admin name"');

const env = parseEnv(process.env);
const db = createDb(env.DATABASE_URL);
try {
  const { invited } = await createFirm(
    {
      db,
      mailer: createMailer(env, createLogger(env)),
      masterKey: keyFromBase64(env.MASTER_KEY, "MASTER_KEY"),
      frontendOrigin: env.FRONTEND_ORIGIN,
    },
    { name, adminName, adminEmail: email.trim().toLowerCase(), plan: "STARTER" },
  );
  if (!invited) console.log("Firm created, but the invite mail failed.");
} finally {
  await db.close();
}
