import { z } from "zod";

const is32Bytes = (value: string) => Buffer.from(value, "base64").length === 32;
const optional = z
  .string()
  .optional()
  .transform((v) => v || undefined);

const schema = z
  .object({
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
    PORT: z.coerce.number().int().positive().default(4000),
    DATABASE_URL: z.string().regex(/^postgres(ql)?:\/\//, "must be a postgresql:// URL"),
    /** One address, or several separated by commas. The first is used in links inside emails. */
    FRONTEND_ORIGIN: z.string().transform((value, ctx) => {
      const origins = value
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean)
        .map((item) => URL.canParse(item) && new URL(item).origin);
      if (!origins.length || origins.includes(false)) {
        ctx.addIssue({
          code: "custom",
          message: "must be one or more http(s) URLs, comma separated",
        });
        return z.NEVER;
      }
      return origins as string[];
    }),
    COOKIE_DOMAIN: z.string().default("localhost"),
    SESSION_SECRET: z.string().min(32, "must be at least 32 characters"),
    MASTER_KEY: z.string().refine(is32Bytes, "must be 32 random bytes in base64"),
    PAN_HMAC_KEY: z.string().refine(is32Bytes, "must be 32 random bytes in base64"),
    RESEND_API_KEY: optional,
    /** Who can log in to /platform. Unset means nobody. */
    PLATFORM_OWNER_EMAIL: optional.transform((v) => v?.trim().toLowerCase()),
    /** "off" skips the authenticator step of the console login. Not allowed in production. */
    PLATFORM_TOTP: z.enum(["on", "off"]).default("on"),
    MAIL_FROM_DEFAULT: z.email().default("no-reply@cadock.in"),
    /** Where this API is reached; used for local file links. */
    API_PUBLIC_URL: z.url().default("http://localhost:4000"),
    LOCAL_STORAGE_DIR: z.string().default("../.cache/files"),
    S3_ENDPOINT: optional,
    S3_REGION: optional,
    S3_BUCKET: optional,
    S3_ACCESS_KEY: optional,
    S3_SECRET_KEY: optional,
    LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "silent"]).default("info"),
  })
  // Without a mail provider, codes are printed to the console. Never allow that in production.
  .refine((env) => env.NODE_ENV !== "production" || env.RESEND_API_KEY, {
    path: ["RESEND_API_KEY"],
    message: "is required in production",
  })
  .refine((env) => env.NODE_ENV !== "production" || env.PLATFORM_TOTP === "on", {
    path: ["PLATFORM_TOTP"],
    message: "cannot be off in production",
  })
  .refine(
    (env) =>
      env.NODE_ENV !== "production" ||
      (env.S3_ENDPOINT && env.S3_REGION && env.S3_BUCKET && env.S3_ACCESS_KEY && env.S3_SECRET_KEY),
    { path: ["S3_ENDPOINT"], message: "and the other S3_ settings are required in production" },
  )
  .transform((env) => ({
    ...env,
    /** Every allowed site; `FRONTEND_ORIGIN` below is the first one. */
    FRONTEND_ORIGINS: env.FRONTEND_ORIGIN,
    FRONTEND_ORIGIN: env.FRONTEND_ORIGIN[0]!,
  }));

export type Env = z.infer<typeof schema>;

/** Fails fast at startup. The message names variables, never their values. */
export function parseEnv(source: Record<string, string | undefined>): Env {
  const result = schema.safeParse(source);
  if (!result.success) {
    const problems = result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`Invalid environment. ${problems}`);
  }
  return result.data;
}
