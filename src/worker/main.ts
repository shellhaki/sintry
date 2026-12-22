import { hostname } from "node:os";
import { SintryError, type Job, type JobKind } from "../contracts.ts";
import { createTcpDb } from "../db/index.ts";
import { parseEnv } from "../env.ts";
import {
  claim,
  complete,
  fail,
  heartbeat,
  isPermanentError,
  reapStuckDomainRows,
  reclaimStale,
} from "../queue/index.ts";
import { dispatchAlert } from "./alerts.ts";
import { runBackupJob } from "./backup.ts";
import { runPruneJob } from "./prune.ts";
import { runRestoreJob } from "./restore.ts";
import {
  defaultStorageFor,
  errorMessage,
  sanitizeMessage,
  type WorkerDeps,
} from "./shared.ts";
import { runVerifyJob } from "./verify.ts";

/**
 * Worker entrypoint (Bun, Docker): claims jobs from the Postgres queue and
 * runs backup / verify / prune / restore.
 *
 *   bun run src/worker/main.ts          long-running loop
 *   bun run src/worker/main.ts --once   process at most one job, then exit
 *                                       (deploy smoke test / cron-style runs)
 *
 * Environment: see src/env.ts. WORKER_POLL_MS overrides the 5s poll interval.
 * SIGTERM/SIGINT finish the current job, then exit.
 *
 * NOTE: verification uses one shared scratch database (SCRATCH_DATABASE_URL);
 * run a single worker for verify jobs until per-job containers land.
 */

const JOB_KINDS: JobKind[] = ["backup", "verify", "prune", "restore"];
/** A job locked longer than this is assumed abandoned and reclaimed. */
const STALE_LOCK_MS = 30 * 60 * 1000;
const DEFAULT_POLL_MS = 5000;

export async function dispatchJob(deps: WorkerDeps, job: Job): Promise<unknown> {
  switch (job.kind) {
    case "backup":
      return runBackupJob(deps, job);
    case "verify":
      return runVerifyJob(deps, job);
    case "prune":
      return runPruneJob(deps, job);
    case "restore":
      return runRestoreJob(deps, job);
  }
}

interface AlertTargetRow extends Record<string, unknown> {
  database_id: string;
  org_id: string;
}

/**
 * Alerts when a backup/verify job exhausts its retries. Resolves which
 * database/org the job belongs to (verify payloads name a backup, not
 * necessarily a database). Never throws.
 */
async function alertExhaustedJob(
  deps: WorkerDeps,
  job: Job,
  message: string,
): Promise<void> {
  try {
    let databaseId = job.payload.databaseId ?? null;
    let orgId: string | null = null;
    if (job.payload.backupId) {
      const rows = await deps.db.query<AlertTargetRow>(
        `SELECT database_id, org_id FROM backups WHERE id = $1`,
        [job.payload.backupId],
      );
      databaseId = rows[0]?.database_id ?? databaseId;
      orgId = rows[0]?.org_id ?? null;
    }
    if (databaseId && !orgId) {
      const rows = await deps.db.query<AlertTargetRow>(
        `SELECT id AS database_id, org_id FROM databases WHERE id = $1`,
        [databaseId],
      );
      orgId = rows[0]?.org_id ?? null;
    }
    if (!databaseId || !orgId) return;
    await dispatchAlert(
      deps.db,
      deps.env,
      {
        databaseId,
        orgId,
        rule: job.kind === "verify" ? "verification_failed" : "backup_failed",
        message:
          job.kind === "verify"
            ? `Verification failed after ${job.attempts} attempt(s): ${message}`
            : `Backup failed after ${job.attempts} attempt(s): ${message}`,
      },
      deps.fetchFn,
    );
  } catch {
    // Alerting must never crash the worker loop.
  }
}

/**
 * Runs one claimed job to completion: dispatch, then complete, or fail with
 * a sanitised error and alert if retries are exhausted (backup/verify only).
 * Returns true when the job succeeded.
 */
export async function processJob(
  deps: WorkerDeps,
  job: Job,
  workerId?: string,
): Promise<boolean> {
  // Lease heartbeat: refresh locked_at while the job runs so a long dump
  // is never reclaimed (and duplicated) by another worker.
  const heartbeatTimer = workerId
    ? setInterval(() => {
        void heartbeat(deps.db, job.id, workerId).catch(() => {});
      }, 60_000)
    : undefined;
  try {
    await dispatchJob(deps, job);
    await complete(deps.db, job.id, workerId);
    return true;
  } catch (err) {
    const message = sanitizeMessage(errorMessage(err));
    try {
      const { willRetry } = await fail(deps.db, job.id, message, {
        workerId,
        permanent: isPermanentError(err) ||
          (job.kind === "restore" &&
            !(err instanceof SintryError && err.code === "safety_backup_pending")),
      });
      if (!willRetry && (job.kind === "backup" || job.kind === "verify")) {
        await alertExhaustedJob(deps, job, message);
      }
    } catch (failErr) {
      console.error(
        `worker: could not record failure of job ${job.id}: ${sanitizeMessage(errorMessage(failErr))}`,
      );
    }
    return false;
  } finally {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
  }
}

/** Reclaims stale locks and processes at most one job. Returns the job, or null if none was due. */
export async function runWorkerOnce(
  deps: WorkerDeps,
  workerId: string,
): Promise<{ job: Job; succeeded: boolean } | null> {
  await reclaimStale(deps.db, STALE_LOCK_MS);
  await reapStuckDomainRows(deps.db).catch(() => ({ backups: 0, verifications: 0 }));
  const job = await claim(deps.db, workerId, JOB_KINDS);
  if (!job) return null;
  const succeeded = await processJob(deps, job, workerId);
  return { job, succeeded };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main(): Promise<void> {
  const env = parseEnv(process.env);
  const db = createTcpDb(env.DATABASE_URL_DIRECT);
  const deps: WorkerDeps = { db, env, storageFor: defaultStorageFor(env) };
  const workerId = `worker-${hostname()}-${process.pid}`;
  const once = process.argv.includes("--once");

  if (once) {
    const result = await runWorkerOnce(deps, workerId);
    if (!result) {
      console.log("worker: no job due");
      await db.close();
      process.exit(0);
    }
    console.log(
      `worker: job ${result.job.id} (${result.job.kind}) ${result.succeeded ? "succeeded" : "failed"}`,
    );
    await db.close();
    process.exit(result.succeeded ? 0 : 1);
  }

  const pollMs = Number(process.env.WORKER_POLL_MS) || DEFAULT_POLL_MS;
  let stopping = false;
  const stop = (signal: string): void => {
    console.log(`worker: ${signal} received, finishing current job then exiting`);
    stopping = true;
  };
  process.on("SIGTERM", () => stop("SIGTERM"));
  process.on("SIGINT", () => stop("SIGINT"));

  console.log(`worker: ${workerId} polling every ${pollMs}ms for ${JOB_KINDS.join(", ")}`);
  while (!stopping) {
    try {
      const result = await runWorkerOnce(deps, workerId);
      if (!result) {
        // Sleep in slices so SIGTERM is honoured promptly between jobs.
        for (let waited = 0; waited < pollMs && !stopping; waited += 250) {
          await sleep(Math.min(250, pollMs - waited));
        }
      }
    } catch (err) {
      // Queue/DB hiccup: log and keep polling rather than dying.
      console.error(`worker: loop error: ${sanitizeMessage(errorMessage(err))}`);
      await sleep(pollMs);
    }
  }
  await db.close();
  console.log("worker: stopped");
}

if (import.meta.main) {
  main().catch((err: unknown) => {
    console.error(`worker: fatal: ${sanitizeMessage(errorMessage(err))}`);
    process.exit(1);
  });
}
