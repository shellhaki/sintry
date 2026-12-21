import { z } from "zod";

/**
 * Environment parsing. Secret names are declared in Envi; values arrive as
 * Worker bindings (API) or process.env (Bun worker / local dev).
 * Errors name missing variables, never values.
 */
const optionalString = z
  .string()
  .optional()
  .transform((v) => (v === undefined || v.trim() === "" ? undefined : v));

export const envSchema = z.object({
  DATABASE_URL: z.string().min(1),
  DATABASE_URL_DIRECT: z.string().min(1),
  SINTRY_MASTER_KEY: z
    .string()
    .min(1)
    .refine((v) => {
      try {
        return atob(v).length === 32;
      } catch {
        return false;
      }
    }, "SINTRY_MASTER_KEY must be base64 for 32 bytes"),
  SESSION_SECRET: z.string().min(16),
  EMAIL_PROVIDER_API_KEY: optionalString,
  ALERT_FROM_EMAIL: optionalString,
  STORAGE_ENDPOINT: optionalString,
  STORAGE_BUCKET: optionalString,
  STORAGE_ACCESS_KEY_ID: optionalString,
  STORAGE_SECRET_ACCESS_KEY: optionalString,
  STORAGE_REGION: optionalString,
  APP_URL: optionalString,
  SCRATCH_DATABASE_URL: optionalString,
  PORT: optionalString,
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
