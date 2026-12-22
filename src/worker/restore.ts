import { SintryError, type Job } from "../contracts.ts";
import { decryptString } from "../crypto/index.ts";
import { probeServerVersionDefault } from "./probe.ts";
import { pgRestoreBinary } from "./pgtools.ts";
import {
  downloadDecrypted,
  manifestOf,
  storageForBackup,
  verifyObjectIntegrity,
} from "./download.ts";
import {
  collectStreamText,
  defaultSpawn,
  exitedWithTimeout,
  SPAWN_TIMEOUT_MS,
  errorMessage,
  feedStdin,
  loadBackup,
  pgArgsAndEnv,
  pgConnectionParts,
  sanitizeMessage,
  type WorkerDeps,
} from "./shared.ts";

/**
 * Restore job: pg_restore a backup into a customer-supplied target database.
 *
 * The target connection string arrives encrypted in the job payload (never
 * plaintext in the queue) and is decrypted only inside this worker. The
 * stored object's SHA-256 is checked against the manifest before anything is
 * written to the target. `--clean --if-exists` makes a retried job safe to
 * re-run over a partially restored target; the API is responsible for the
 * typed-confirmation guard before enqueueing a restore over a live database.
 * Every restore is audit-logged.
 */

export interface RestoreJobResult {
  backupId: string;
  restored: true;
}

export async function runRestoreJob(
  deps: WorkerDeps,
  job: Job,
): Promise<RestoreJobResult> {
  const { db, env } = deps;
  const backupId = job.payload.backupId;
  if (!backupId) {
    throw new SintryError("invalid_job", "Restore job payload is missing backupId.");
  }
  if (!job.payload.targetConnectionStringEncrypted) {
    throw new SintryError(
      "invalid_job",
      "Restore job payload is missing the encrypted target connection string.",
    );
  }
  // Safety gate: a restore that overwrites its source waits for the
  // pre-restore snapshot. If that snapshot failed, the destructive
  // restore is blocked (permanent) unless the owner explicitly skipped
  // the safety backup at request time.
  if (job.payload.safetyBackupId && !job.payload.skipSafetyBackup) {
    const deadline = Date.now() + 25 * 60 * 1000;
    for (;;) {
      const rows = await db.query<{ status: string; error: string | null }>(
        `SELECT status, error FROM backups WHERE id = $1`,
        [job.payload.safetyBackupId],
      );
      const safety = rows[0];
      if (!safety) {
        throw new SintryError(
          "safety_backup_failed",
          "The pre-restore safety backup is missing, so the restore was blocked. Take a backup first, or explicitly skip the safety backup.",
          409,
        );
      }
      if (safety.status === "succeeded") break;
      if (safety.status === "failed" || safety.status === "pruned") {
        throw new SintryError(
          "safety_backup_failed",
          `The pre-restore safety backup failed (${safety.error ?? "unknown error"}), so the restore was blocked and nothing was overwritten. Fix the backup, or explicitly skip the safety backup.`,
          409,
        );
      }
      if (Date.now() > deadline) {
        throw new SintryError(
          "safety_backup_pending",
          "The pre-restore safety backup is still running; the restore will retry.",
          409,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 5000));
    }
  }
  const backup = await loadBackup(db, backupId);
  const manifest = manifestOf(backup);
  const targetConnectionString = await decryptString(
    env.SINTRY_MASTER_KEY,
    job.payload.targetConnectionStringEncrypted,
  );
  const parts = pgConnectionParts(targetConnectionString, {
    enforce: true,
    allowPrivateHosts: env.SINTRY_ALLOW_PRIVATE_HOSTS,
  });
  const secrets = [targetConnectionString, parts.password];

  try {
    const storage = await storageForBackup(deps, backup);
    await verifyObjectIntegrity(storage, manifest);

    const download = await downloadDecrypted(deps, storage, manifest);
    const { args, env: childEnv } = pgArgsAndEnv(parts);
    const spawnFn = deps.spawnFn ?? defaultSpawn;
    const targetVersion = await (deps.probeServerVersion ?? probeServerVersionDefault)(
      targetConnectionString,
    ).catch(() => undefined);
    const proc = spawnFn(
      [
        pgRestoreBinary(manifest.postgresVersion, targetVersion),
        "--no-owner",
        "--no-privileges",
        "--clean",
        "--if-exists",
        ...args,
      ],
      { env: childEnv },
    );
    const stderrPromise = collectStreamText(proc.stderr);
    await feedStdin(proc, download.stream);
    const exitCode = await exitedWithTimeout(proc, SPAWN_TIMEOUT_MS, "pg_restore");
    const stderr = await stderrPromise;
    const harmful = stderr
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => /error/i.test(l) && !/already exists/i.test(l));
    if (exitCode !== 0 && harmful.length > 0) {
      throw new SintryError(
        "pg_restore_failed",
        `pg_restore exited ${exitCode}: ${sanitizeMessage(harmful.slice(0, 10).join("; "), secrets)}`,
        500,
      );
    }

    await db.query(
      `INSERT INTO audit_events
         (org_id, actor_user_id, actor_type, action, target_type, target_id, metadata)
       VALUES ($1, $2, $3, 'backup.restore', 'backup', $4, $5::jsonb)`,
      [
        backup.org_id,
        job.payload.requestedBy ?? null,
        job.payload.requestedBy ? "user" : "worker",
        backup.id,
        JSON.stringify({ databaseId: backup.database_id, jobId: job.id }),
      ],
    );
    return { backupId: backup.id, restored: true };
  } catch (err) {
    const message = sanitizeMessage(errorMessage(err), secrets);
    await db.query(
      `INSERT INTO audit_events
         (org_id, actor_user_id, actor_type, action, target_type, target_id, metadata)
       VALUES ($1, $2, $3, 'backup.restore_failed', 'backup', $4, $5::jsonb)`,
      [
        backup.org_id,
        job.payload.requestedBy ?? null,
        job.payload.requestedBy ? "user" : "worker",
        backup.id,
        JSON.stringify({ databaseId: backup.database_id, jobId: job.id, error: message }),
      ],
    ).catch(() => {});
    throw err instanceof SintryError
      ? new SintryError(err.code, message, err.status)
      : new SintryError("restore_failed", message, 500);
  }
}
