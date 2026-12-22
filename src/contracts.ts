import { z } from "zod";

/** Shared contracts between API (Workers), scheduler and Bun workers. */

export interface Db {
  query<R extends Record<string, unknown>>(text: string, params?: unknown[]): Promise<R[]>;
}

export const jobKindSchema = z.enum(["backup", "verify", "prune", "restore"]);
export type JobKind = z.infer<typeof jobKindSchema>;

export const jobPayloadSchema = z.object({
  databaseId: z.string().uuid().optional(),
  backupId: z.string().uuid().optional(),
  targetConnectionStringEncrypted: z.string().optional(),
  requestedBy: z.string().uuid().optional(),
  safetyBackupId: z.string().uuid().optional(),
  skipSafetyBackup: z.boolean().optional(),
});
export type JobPayload = z.infer<typeof jobPayloadSchema>;

export interface Job {
  id: string;
  kind: JobKind;
  payload: JobPayload;
  attempts: number;
  maxAttempts: number;
}

export const schemaFingerprintSchema = z.object({
  tables: z.number().int().nonnegative(),
  indexes: z.number().int().nonnegative(),
  sequences: z.number().int().nonnegative(),
  estimatedRows: z.number().int().nonnegative().optional(),
});
export type SchemaFingerprint = z.infer<typeof schemaFingerprintSchema>;

export const manifestSchema = z.object({
  backupId: z.string().uuid(),
  databaseId: z.string().uuid(),
  startedAt: z.string(),
  finishedAt: z.string(),
  sizeBytes: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  objectKey: z.string().min(1),
  postgresVersion: z.string().min(1),
  schemaFingerprint: schemaFingerprintSchema,
  durationMs: z.number().int().nonnegative(),
  wrappedDataKey: z.string().min(1),
});
export type Manifest = z.infer<typeof manifestSchema>;

export type Provider = "neon" | "supabase" | "generic";
export type HealthState = "pending" | "healthy" | "degraded" | "failing" | "paused";

export class SintryError extends Error {
  constructor(
    public code: string,
    message: string,
    public status = 400,
  ) {
    super(message);
    this.name = "SintryError";
  }
}

export function nowIso(): string {
  return new Date().toISOString();
}
