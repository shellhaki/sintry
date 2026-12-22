import {
  SintryError,
  jobKindSchema,
  jobPayloadSchema,
  type Db,
  type Job,
  type JobKind,
  type JobPayload,
} from "../contracts.ts";

/**
 * Postgres job queue. Claiming is a single UPDATE ... WHERE id = (SELECT
 * ... FOR UPDATE SKIP LOCKED) so a job can never be claimed twice, and the
 * claim also refuses to start a backup while another backup for the same
 * database is running (backed by the unique partial index in 0001_init.sql).
 */

export const DEFAULT_MAX_ATTEMPTS = 5;
export const BACKOFF_BASE_MS = 30_000;
export const BACKOFF_CAP_MS = 3_600_000;

/**
 * Retry delay after `attempt` failed attempts (attempt >= 1): exponential
 * backoff, base 30s, factor 2, capped at 1h, with equal jitter — the delay
 * is uniform in [capped/2, capped]. `randomValue` in [0, 1] is injectable
 * so the math is testable; it defaults to 1 (the un-jittered ceiling).
 */
export function backoffMs(attempt: number, randomValue = 1): number {
  const n = Math.max(1, Math.floor(attempt));
  const capped = Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** (n - 1));
  const r = Math.min(1, Math.max(0, randomValue));
  return Math.floor(capped / 2 + (r * capped) / 2);
}

interface IdRow extends Record<string, unknown> {
  id: string;
}

export async function enqueue(
  db: Db,
  kind: JobKind,
  payload: JobPayload,
  opts?: { runAt?: Date | undefined; maxAttempts?: number | undefined; orgId?: string },
): Promise<string> {
  const parsedKind = jobKindSchema.parse(kind);
  const parsedPayload = jobPayloadSchema.parse(payload);
  // Restore is destructive and not auto-retried: one attempt, then a human
  // decides. (pg_restore --clean makes a manual re-run safe.)
  const maxAttempts =
    opts?.maxAttempts ?? (parsedKind === "restore" ? 1 : DEFAULT_MAX_ATTEMPTS);
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new SintryError("invalid_job", "maxAttempts must be an integer >= 1");
  }
  // $2::text::jsonb, not $2::jsonb: postgres.js infers a jsonb parameter
  // type from the cast and would JSON-encode the already-stringified
  // payload a second time, storing a JSON string instead of an object.
  const rows = await db.query<IdRow>(
    `INSERT INTO jobs (kind, payload, database_id, org_id, run_at, max_attempts)
     VALUES ($1, $2::text::jsonb, $3::uuid, $6::uuid, COALESCE($4::timestamptz, now()), $5)
     RETURNING id`,
    [
      parsedKind,
      JSON.stringify(parsedPayload),
      parsedPayload.databaseId ?? null,
      opts?.runAt ? opts.runAt.toISOString() : null,
      maxAttempts,
      opts?.orgId ?? null,
    ],
  );
  const row = rows[0];
  if (!row) throw new SintryError("enqueue_failed", "job insert returned no row", 500);
  return row.id;
}

interface JobRow extends Record<string, unknown> {
  id: string;
  kind: string;
  payload: unknown;
  attempts: number;
  max_attempts: number;
}

export async function claim(
  db: Db,
  workerId: string,
  kinds: JobKind[],
): Promise<Job | null> {
  if (kinds.length === 0) return null;
  const parsedKinds = kinds.map((k) => jobKindSchema.parse(k));
  // Placeholders are generated from the count only; kind values stay bound.
  const placeholders = parsedKinds.map((_, i) => `$${i + 2}`).join(", ");
  const rows = await db.query<JobRow>(
    `UPDATE jobs
        SET status = 'running',
            attempts = attempts + 1,
            locked_by = $1,
            locked_at = now()
      WHERE id = (
        SELECT j.id
          FROM jobs j
         WHERE j.status = 'queued'
           AND j.run_at <= now()
           AND j.kind IN (${placeholders})
           AND NOT (
             j.kind = 'backup'
             AND j.payload ->> 'databaseId' IS NOT NULL
             AND EXISTS (
               SELECT 1 FROM jobs running
                WHERE running.kind = 'backup'
                  AND running.status = 'running'
                  AND running.payload ->> 'databaseId'
                      = j.payload ->> 'databaseId'
             )
           )
           AND NOT (
             j.kind = 'verify'
             AND EXISTS (
               SELECT 1 FROM jobs running
                WHERE running.kind = 'verify'
                  AND running.status = 'running'
             )
           )
         ORDER BY j.run_at ASC, j.created_at ASC
         FOR UPDATE SKIP LOCKED
         LIMIT 1
      )
      RETURNING id, kind, payload, attempts, max_attempts`,
    [workerId, ...parsedKinds],
  );
  const row = rows[0];
  if (!row) return null;
  return {
    id: row.id,
    kind: jobKindSchema.parse(row.kind),
    payload: jobPayloadSchema.parse(
      typeof row.payload === "string" ? JSON.parse(row.payload) : row.payload,
    ),
    attempts: row.attempts,
    maxAttempts: row.max_attempts,
  };
}

export async function complete(
  db: Db,
  jobId: string,
  workerId?: string,
): Promise<void> {
  const rows = await db.query<IdRow>(
    `UPDATE jobs
        SET status = 'succeeded', locked_by = NULL, locked_at = NULL,
            completed_at = now(), last_error = NULL
      WHERE id = $1 AND status = 'running'
        AND ($2::text IS NULL OR locked_by = $2::text)
      RETURNING id`,
    [jobId, workerId ?? null],
  );
  if (rows.length === 0) {
    throw new SintryError(
      "job_not_running",
      `cannot complete job ${jobId}: it is not running`,
      409,
    );
  }
}

interface FailRow extends Record<string, unknown> {
  status: string;
  attempts: number;
}

/**
 * Record a failure. If attempts remain, the job goes back to `queued` with
 * run_at pushed out by backoffMs(attempts, jitter); otherwise it ends
 * `failed`. The decision and the backoff math happen in one statement so
 * concurrent workers cannot double-schedule a retry.
 */
export async function fail(
  db: Db,
  jobId: string,
  error: string,
  opts?: {
    now?: Date | undefined;
    randomValue?: number | undefined;
    workerId?: string | undefined;
    /** Permanent errors (bad config, corrupt backup) never retry. */
    permanent?: boolean | undefined;
  },
): Promise<{ willRetry: boolean }> {
  const now = opts?.now ?? new Date();
  const jitter = Math.min(1, Math.max(0, opts?.randomValue ?? Math.random()));
  const rows = await db.query<FailRow>(
    `UPDATE jobs
        SET status = CASE WHEN attempts >= max_attempts OR $8::boolean
                          THEN 'failed' ELSE 'queued' END,
            run_at = CASE WHEN attempts >= max_attempts OR $8::boolean THEN run_at
                          ELSE $3::timestamptz
                               + (LEAST($5::double precision,
                                        $4::double precision
                                        * power(2, GREATEST(attempts, 1) - 1))
                                  * (0.5 + $6::double precision / 2)
                                  / 1000.0) * interval '1 second'
                     END,
            locked_by = NULL,
            locked_at = NULL,
            last_error = $2,
            completed_at = CASE WHEN attempts >= max_attempts OR $8::boolean
                                THEN $3::timestamptz ELSE NULL END
      WHERE id = $1 AND status = 'running'
        AND ($7::text IS NULL OR locked_by = $7::text)
      RETURNING status, attempts`,
    [jobId, error, now.toISOString(), BACKOFF_BASE_MS, BACKOFF_CAP_MS, jitter, opts?.workerId ?? null, opts?.permanent ?? false],
  );
  const row = rows[0];
  if (!row) {
    throw new SintryError(
      "job_not_running",
      `cannot fail job ${jobId}: it is not running`,
      409,
    );
  }
  return { willRetry: row.status === "queued" };
}

/**
 * Requeue (or finally fail, if attempts are exhausted) jobs whose worker
 * died holding the lock. Returns how many jobs were reclaimed.
 */
export async function reclaimStale(
  db: Db,
  staleAfterMs: number,
  opts?: { now?: Date },
): Promise<number> {
  if (!Number.isFinite(staleAfterMs) || staleAfterMs < 0) {
    throw new SintryError("invalid_argument", "staleAfterMs must be >= 0");
  }
  const now = opts?.now ?? new Date();
  const cutoff = new Date(now.getTime() - staleAfterMs);
  const rows = await db.query<IdRow>(
    `UPDATE jobs
        SET status = CASE WHEN attempts >= max_attempts
                          THEN 'failed' ELSE 'queued' END,
            run_at = CASE WHEN attempts >= max_attempts
                          THEN run_at ELSE $2::timestamptz END,
            locked_by = NULL,
            locked_at = NULL,
            last_error = COALESCE(last_error, 'worker lock went stale; reclaimed'),
            completed_at = CASE WHEN attempts >= max_attempts
                                THEN $2::timestamptz ELSE NULL END
      WHERE status = 'running'
        AND locked_at IS NOT NULL
        AND locked_at < $1::timestamptz
      RETURNING id`,
    [cutoff.toISOString(), now.toISOString()],
  );
  return rows.length;
}

/**
 * Lease heartbeat: a running job's worker refreshes locked_at so
 * reclaimStale only takes jobs whose worker actually died. Returns false
 * when the lease was lost (another worker owns it now).
 */
export async function heartbeat(
  db: Db,
  jobId: string,
  workerId: string,
): Promise<boolean> {
  const rows = await db.query<IdRow>(
    `UPDATE jobs SET locked_at = now()
      WHERE id = $1 AND status = 'running' AND locked_by = $2
      RETURNING id`,
    [jobId, workerId],
  );
  return rows.length > 0;
}

/**
 * Enqueue unless an equivalent job is already queued/running (same kind +
 * databaseId, or same kind + backupId for verify/restore). Returns the
 * existing job id with deduped=true so callers can report honestly.
 * A partial unique index (migration 0003) backs the queued case; on a
 * unique-violation race we re-read and return the winner.
 */
export async function enqueueIfAbsent(
  db: Db,
  kind: JobKind,
  payload: JobPayload,
  opts?: { runAt?: Date | undefined; maxAttempts?: number | undefined; orgId?: string },
): Promise<{ jobId: string; deduped: boolean }> {
  const parsedPayload = jobPayloadSchema.parse(payload);
  const keyField = parsedPayload.backupId && (kind === "verify" || kind === "restore")
    ? "backupId"
    : "databaseId";
  const keyValue = parsedPayload[keyField];
  if (keyValue) {
    const findExisting = async (): Promise<string | null> => {
      const rows = await db.query<IdRow>(
        `SELECT id FROM jobs
          WHERE kind = $1 AND status IN ('queued', 'running')
            AND payload ->> $2::text = $3::text
          ORDER BY created_at ASC LIMIT 1`,
        [kind, keyField, keyValue],
      );
      return rows[0]?.id ?? null;
    };
    const existing = await findExisting();
    if (existing) return { jobId: existing, deduped: true };
    try {
      const jobId = await enqueue(db, kind, payload, opts);
      return { jobId, deduped: false };
    } catch (err) {
      const winner = await findExisting().catch(() => null);
      if (winner) return { jobId: winner, deduped: true };
      throw err;
    }
  }
  const jobId = await enqueue(db, kind, payload, opts);
  return { jobId, deduped: false };
}

/** Error codes that will never succeed on retry (config/corruption/auth). */
const PERMANENT_ERROR_CODES = new Set([
  "invalid_job",
  "invalid_connection_string",
  "ssrf_blocked",
  "database_not_found",
  "backup_not_found",
  "storage_target_not_found",
  "storage_not_configured",
  "storage_credentials_invalid",
  "scratch_not_configured",
  "scratch_unsafe",
  "manifest_missing",
  "manifest_invalid",
  "backup_corrupt",
  "safety_backup_failed",
  "crypto_error",
]);

export function isPermanentError(err: unknown): boolean {
  return err instanceof SintryError && PERMANENT_ERROR_CODES.has(err.code);
}

/**
 * Domain-row reaper: backups/verifications stuck in 'running' for over
 * `staleAfterMs` (worker died mid-job and the job was reclaimed/failed)
 * are marked failed so health never shows a phantom in-flight copy.
 */
export async function reapStuckDomainRows(
  db: Db,
  staleAfterMs: number = 2 * 60 * 60 * 1000,
  now: Date = new Date(),
): Promise<{ backups: number; verifications: number }> {
  const cutoff = new Date(now.getTime() - staleAfterMs).toISOString();
  const backups = await db.query<IdRow>(
    `UPDATE backups
        SET status = 'failed', finished_at = $2,
            error = COALESCE(error, 'Backup worker stopped reporting; marked failed by the reaper.')
      WHERE status = 'running' AND started_at IS NOT NULL AND started_at < $1::timestamptz
      RETURNING id`,
    [cutoff, now.toISOString()],
  );
  const verifications = await db.query<IdRow>(
    `UPDATE verifications
        SET status = 'failed', finished_at = $2,
            error = COALESCE(error, 'Verification worker stopped reporting; marked failed by the reaper.')
      WHERE status = 'running' AND started_at IS NOT NULL AND started_at < $1::timestamptz
      RETURNING id`,
    [cutoff, now.toISOString()],
  );
  return { backups: backups.length, verifications: verifications.length };
}
