import { randomBytes } from "node:crypto";
import { parseEnv } from "../config/env.js";

const key = () => randomBytes(32).toString("base64");

export const testEnvSource = (databaseUrl = "postgresql://u:p@localhost:1/db") => ({
  NODE_ENV: "test",
  DATABASE_URL: databaseUrl,
  FRONTEND_ORIGIN: "http://localhost:3000",
  SESSION_SECRET: key(),
  MASTER_KEY: key(),
  PAN_HMAC_KEY: key(),
  LOG_LEVEL: "silent",
  LOCAL_STORAGE_DIR: "../.cache/files-test",
});

export const testEnv = (databaseUrl: string) => parseEnv(testEnvSource(databaseUrl));
