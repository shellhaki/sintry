import { z } from "zod";

/**
 * Environment parsing. Secret names are declared in Envi; values arrive as
 * Worker bindings (API) or process.env (Bun worker / local dev).
 * Errors name missing variables, never values.
 *
 * Cross-field rules (partial config is an error, not a silent half-setup):
 * - Managed storage: STORAGE_ENDPOINT/BUCKET/ACCESS_KEY_ID/SECRET_ACCESS_KEY
 *   are all-or-none.
 * - Email: EMAIL_PROVIDER_API_KEY and ALERT_FROM_EMAIL are both-or-neither.
 * - SESSION_SECRET >= 32 chars; URLs must parse with the right scheme.
 * - SINTRY_ALLOW_PRIVATE_HOSTS=1 (dev/preview only) relaxes SSRF checks so
 *   seeded private databases/buckets keep working. Default off.
 */
const optionalString = z
  .string()
  .optional()
  .transform((v) => (v === undefined || v.trim() === "" ? undefined : v.trim()));

function isPostgresUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === "postgres:" || url.protocol === "postgresql:") && Boolean(url.hostname);
  } catch {
    return false;
  }
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:") && Boolean(url.hostname);
  } catch {
    return false;
  }
}

const postgresUrl = z.string().min(1).refine(isPostgresUrl, "must be a postgres:// URL");
const optionalPostgresUrl = optionalString.refine(
  (v) => v === undefined || isPostgresUrl(v),
  "must be a postgres:// URL",
);
const optionalHttpUrl = optionalString.refine(
  (v) => v === undefined || isHttpUrl(v),
  "must be an http(s) URL",
);

const STORAGE_KEYS = [
  "STORAGE_ENDPOINT",
  "STORAGE_BUCKET",
  "STORAGE_ACCESS_KEY_ID",
  "STORAGE_SECRET_ACCESS_KEY",
] as const;

export const envSchema = z
  .object({
    DATABASE_URL: postgresUrl,
    DATABASE_URL_DIRECT: postgresUrl,
    SINTRY_MASTER_KEY: z
      .string()
      .min(1)
      .refine((v) => {
        try {
          return atob(v.trim()).length === 32;
        } catch {
          return false;
        }
      }, "SINTRY_MASTER_KEY must be base64 for 32 bytes"),
    SESSION_SECRET: z.string().min(32, "SESSION_SECRET must be at least 32 characters"),
    EMAIL_PROVIDER_API_KEY: optionalString,
    ALERT_FROM_EMAIL: optionalString.refine(
      (v) => v === undefined || /[^\s@]+@[^\s@]+\.[^\s@]+/.test(v),
      "ALERT_FROM_EMAIL must contain an email address",
    ),
    STORAGE_ENDPOINT: optionalHttpUrl,
    STORAGE_BUCKET: optionalString,
    STORAGE_ACCESS_KEY_ID: optionalString,
    STORAGE_SECRET_ACCESS_KEY: optionalString,
    STORAGE_REGION: optionalString,
    APP_URL: optionalHttpUrl,
    // Split deploy (frontend origin != API subdomain): extra exact origins
    // allowed credentialed CORS, comma-separated. APP_URL's origin is
    // always allowed. Wildcards are rejected by isHttpUrl parsing below.
    CORS_ALLOWED_ORIGINS: optionalString.refine(
      (v) =>
        v === undefined ||
        v.split(",").every((entry) => {
          const trimmed = entry.trim();
          return trimmed !== "" && isHttpUrl(trimmed) && !trimmed.includes("*");
        }),
      "CORS_ALLOWED_ORIGINS must be comma-separated http(s) origins, no wildcards",
    ),
    // Parent domain for the session cookie, e.g. ".sintry.nikka.boxd.sh",
    // so api.<domain> sets a cookie the frontend host also sends.
    SESSION_COOKIE_DOMAIN: optionalString.refine(
      (v) => v === undefined || /^\.?[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(v),
      "SESSION_COOKIE_DOMAIN must be a bare domain like .example.com",
    ),
    SCRATCH_DATABASE_URL: optionalPostgresUrl,
    PORT: optionalString.refine(
      (v) => v === undefined || (/^\d+$/.test(v) && Number(v) >= 1 && Number(v) <= 65535),
      "PORT must be a valid port number",
    ),
    SINTRY_ALLOW_PRIVATE_HOSTS: z
      .union([z.boolean(), z.string()])
      .optional()
      .transform((v) => {
        if (v === undefined || v === "" || v === "0" || v === "false") return false;
        if (v === true || v === "1" || v === "true") return true;
        return v; // falls through to the boolean check below
      })
      .pipe(z.boolean({ invalid_type_error: "SINTRY_ALLOW_PRIVATE_HOSTS must be 1 or true" })),
  })
  .superRefine((env, ctx) => {
    const presentStorage = STORAGE_KEYS.filter((k) => env[k] !== undefined);
    if (presentStorage.length > 0 && presentStorage.length < STORAGE_KEYS.length) {
      for (const key of STORAGE_KEYS) {
        if (env[key] === undefined) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [key],
            message: `${key} is required when any STORAGE_* variable is set (managed storage is all-or-none)`,
          });
        }
      }
    }
    if (Boolean(env.EMAIL_PROVIDER_API_KEY) !== Boolean(env.ALERT_FROM_EMAIL)) {
      const missing = env.EMAIL_PROVIDER_API_KEY ? "ALERT_FROM_EMAIL" : "EMAIL_PROVIDER_API_KEY";
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [missing],
        message: `${missing} is required when the other email variable is set`,
      });
    }
  });

export type Env = z.infer<typeof envSchema>;

export function parseEnv(raw: Record<string, unknown>): Env {
  const result = envSchema.safeParse(raw);
  if (!result.success) {
    const names = [...new Set(result.error.issues.map((i) => String(i.path[0] ?? "env")))];
    throw new Error(`Missing or invalid environment variables: ${names.join(", ")}`);
  }
  return result.data;
}

export function managedStorageConfigured(env: Env): boolean {
  return Boolean(
    env.STORAGE_ENDPOINT && env.STORAGE_BUCKET && env.STORAGE_ACCESS_KEY_ID && env.STORAGE_SECRET_ACCESS_KEY,
  );
}
