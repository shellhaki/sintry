import {
  SintryError,
  manifestSchema,
  type Job,
  type Manifest,
} from "../contracts.ts";
import {
  createEncryptStream,
  decryptString,
  generateDataKey,
  wrapDataKey,
} from "../crypto/index.ts";
import { enqueueIfAbsent } from "../queue/index.ts";
import { dispatchAlert, resolveAlert } from "./alerts.ts";
import { probeSourceDefault } from "./probe.ts";
import { pgDumpBinary } from "./pgtools.ts";
import {
  collectStreamText,
  countingTransform,
  defaultSpawn,
  depsNow,
  errorMessage,
  gzipStream,
  loadDatabase,
  loadStorageTarget,
  pgArgsAndEnv,
  pgConnectionParts,
  exitedWithTimeout,
  SPAWN_TIMEOUT_MS,
  sanitizeMessage,
  toNumber,
  type WorkerDeps,
} from "./shared.ts";

/**
 * Backup job: pg_dump (custom format) streamed through gzip and AES-GCM
 * encryption straight into object storage. Nothing touches disk.
 *
 * Pipeline: pg_dump stdout -> CompressionStream("gzip") -> encrypt stream
 * (fresh data key per backup, wrapped by the master key into the manifest)
 * -> byte counter + SHA-256 -> storage.putObject.
 *
 * The password reaches pg_dump only via PGPASSWORD in the child environment;
 * argv carries host/port/user/db (see shared.ts).
 */

export interface BackupJobResult {
  backupId: string;
  manifest: Manifest;
  verifyEnqueued: boolean;
}

interface IdRow extends Record<string, unknown> {
  id: string;
}

interface PreviousBackupRow extends Record<string, unknown> {
  size_bytes: number | string | null;
}

interface PolicyRow extends Record<string, unknown> {
  verification_mode: string;
}

export async function runBackupJob(
  deps: WorkerDeps,
  job: Job,
): Promise<BackupJobResult> {
  const { db, env } = deps;
  const databaseId = job.payload.databaseId;
  if (!databaseId) {
    throw new SintryError("invalid_job", "Backup job payload is missing databaseId.");
  }
  const database = await loadDatabase(db, databaseId);
  const target = await loadStorageTarget(db, database.storage_target_id);
  const connectionString = await decryptString(
    env.SINTRY_MASTER_KEY,
    database.connection_string_encrypted,
  );
  const parts = pgConnectionParts(connectionString, {
    enforce: true,
    allowPrivateHosts: env.SINTRY_ALLOW_PRIVATE_HOSTS,
  });
  const secrets = [connectionString, parts.password];

  const startedAt = depsNow(deps);
  // Manual/connect backups already have a visible 'queued' row (created by
  // the API when the user clicked); update that same row so progress is
  // continuous. Scheduled jobs without a row insert one here. Retries
  // re-open the same row instead of leaving a stale failed copy behind.
  let backupId = job.payload.backupId ?? null;
  if (backupId) {
    const claimed = await db.query<IdRow>(
      `UPDATE backups
          SET status = 'running', started_at = $3, finished_at = NULL, error = NULL,
              storage_target_id = $4
        WHERE id = $1 AND database_id = $2
        RETURNING id`,
      [backupId, database.id, startedAt.toISOString(), database.storage_target_id],
    );
    if (!claimed[0]) backupId = null;
  }
  if (!backupId) {
    const inserted = await db.query<IdRow>(
      `INSERT INTO backups (org_id, database_id, storage_target_id, status, started_at)
       VALUES ($1, $2, $3, 'running', $4)
       RETURNING id`,
      [database.org_id, database.id, database.storage_target_id, startedAt.toISOString()],
    );
    backupId = inserted[0]?.id ?? null;
  }
  if (!backupId) {
    throw new SintryError("backup_insert_failed", "Backup row insert returned no id.", 500);
  }

  const prefix = target?.prefix?.replace(/^\/+|\/+$/g, "");
  const objectKey =
    `${prefix ? `${prefix}/` : ""}` +
    `orgs/${database.org_id}/databases/${database.id}/${backupId}.dump.gz.enc`;

  try {
    const probe = deps.probeSource ?? probeSourceDefault;
    const { postgresVersion, fingerprint } = await probe(connectionString);

    const storage = await deps.storageFor(target);
    const dataKey = generateDataKey();
    const wrappedDataKey = await wrapDataKey(env.SINTRY_MASTER_KEY, dataKey);

    const { args, env: childEnv } = pgArgsAndEnv(parts);
    const spawnFn = deps.spawnFn ?? defaultSpawn;
    const proc = spawnFn(
      [pgDumpBinary(postgresVersion), "--format=custom", "--no-owner", "--no-privileges", ...args],
      { env: childEnv },
    );
    const stderrPromise = collectStreamText(proc.stderr);
    const counter = countingTransform();
    const uploadStream = proc.stdout
      .pipeThrough(gzipStream())
      .pipeThrough(createEncryptStream(dataKey))
      .pipeThrough(counter.stream);

    try {
      await storage.putObject(objectKey, uploadStream, "application/octet-stream");
    } catch (err) {
      proc.kill();
      await proc.exited.catch(() => -1);
      throw err;
    }
    const exitCode = await exitedWithTimeout(proc, SPAWN_TIMEOUT_MS, "pg_dump");
    const stderr = await stderrPromise;
    if (exitCode !== 0) {
      // A partial object may have been uploaded; it is not a backup.
      await storage.deleteObject(objectKey).catch(() => {});
      throw new SintryError(
        "pg_dump_failed",
        `pg_dump exited ${exitCode}: ${sanitizeMessage(stderr.trim(), secrets)}`,
        500,
      );
    }

    const { sizeBytes, sha256 } = counter.result();
    const finishedAt = depsNow(deps);
    const durationMs = Math.max(0, finishedAt.getTime() - startedAt.getTime());
    const manifest = manifestSchema.parse({
      backupId,
      databaseId: database.id,
      startedAt: startedAt.toISOString(),
      finishedAt: finishedAt.toISOString(),
      sizeBytes,
      sha256,
      objectKey,
      postgresVersion,
      schemaFingerprint: fingerprint,
      durationMs,
      wrappedDataKey,
    });

    // Manifest sidecar in the bucket (customer's own storage): enables the
    // decrypt exit path with only the bucket + master key, even if Sintry
    // disappears. Contains wrappedDataKey, never the master/data key.
    await storage.putObject(
      `${objectKey}.manifest.json`,
      new TextEncoder().encode(JSON.stringify(manifest, null, 2)),
      "application/json",
    );

    // Previous succeeded backup, for the size-anomaly check, before this row
    // becomes the newest succeeded one.
    const previous = await db.query<PreviousBackupRow>(
      `SELECT size_bytes FROM backups
        WHERE database_id = $1 AND status = 'succeeded' AND id <> $2
        ORDER BY finished_at DESC NULLS LAST, created_at DESC
        LIMIT 1`,
      [database.id, backupId],
    );
    const previousSize = toNumber(previous[0]?.size_bytes);

    await db.query(
      `UPDATE backups
          SET status = 'succeeded', finished_at = $2, size_bytes = $3,
              sha256 = $4, object_key = $5, postgres_version = $6,
              duration_ms = $7, manifest = $8::jsonb, wrapped_data_key = $9,
              error = NULL
        WHERE id = $1`,
      [
        backupId,
        finishedAt.toISOString(),
        sizeBytes,
        sha256,
        objectKey,
        postgresVersion,
        durationMs,
        JSON.stringify(manifest),
        wrappedDataKey,
      ],
    );
    await db.query(
      `UPDATE databases
          SET last_backup_at = $2, last_dump_duration_ms = $3,
              measured_size_bytes = $4, postgres_version = $5,
              last_error = NULL
        WHERE id = $1`,
      [database.id, finishedAt.toISOString(), durationMs, sizeBytes, postgresVersion],
    );

    // Verification policy: 'every' verifies each backup. 'sampled' verifies
    // at most one backup per database per UTC day — specifically, this backup
    // is verified only if no verification has passed today (DB clock). The
    // dashboard must show sampled-out backups as unverified, not implied.
    // Everything below is post-success: the backup row already says
    // 'succeeded', so an enqueue/alert failure must not flip it to failed.
    let verifyEnqueued = false;
    try {
    const policies = await db.query<PolicyRow>(
      `SELECT verification_mode FROM policies WHERE database_id = $1`,
      [database.id],
    );
    const mode = policies[0]?.verification_mode ?? "every";
    if (mode !== "sampled") {
      await enqueueIfAbsent(db, "verify", { backupId, databaseId: database.id },
        { orgId: database.org_id });
      verifyEnqueued = true;
    } else {
      const passedToday = await db.query<IdRow>(
        `SELECT v.id FROM verifications v
          WHERE v.database_id = $1 AND v.status = 'passed'
            AND v.finished_at >= date_trunc('day', now())
          LIMIT 1`,
        [database.id],
      );
      if (passedToday.length === 0) {
        await enqueueIfAbsent(db, "verify", { backupId, databaseId: database.id },
          { orgId: database.org_id });
        verifyEnqueued = true;
      }
    }

    // Size anomaly: stored size dropped by more than half vs previous backup.
    if (previousSize !== null && previousSize > 0 && sizeBytes < previousSize / 2) {
      await dispatchAlert(
        db,
        env,
        {
          databaseId: database.id,
          orgId: database.org_id,
          rule: "size_anomaly",
          message:
            `Backup of ${database.name} shrank from ${previousSize} to ${sizeBytes} bytes ` +
            `(more than 50% smaller than the previous backup). Check that tables were not dropped.`,
        },
        deps.fetchFn,
      );
    }

    await resolveAlert(db, database.id, "backup_failed", env, deps.fetchFn);
    await resolveAlert(db, database.id, "backup_overdue", env, deps.fetchFn);
    await resolveAlert(db, database.id, "connection_broken", env, deps.fetchFn);
    } catch (postErr) {
      console.error(
        `backup ${backupId} succeeded but post-success step failed: ` +
          sanitizeMessage(errorMessage(postErr), secrets),
      );
    }

    return { backupId, manifest, verifyEnqueued };
  } catch (err) {
    const message = sanitizeMessage(errorMessage(err), secrets);
    await db
      .query(
        `UPDATE backups
            SET status = 'failed', finished_at = $2, error = $3
          WHERE id = $1`,
        [backupId, depsNow(deps).toISOString(), message],
      )
      .catch(() => {});
    await db
      .query(`UPDATE databases SET last_error = $2 WHERE id = $1`, [database.id, message])
      .catch(() => {});
    // Alerting on exhausted retries is the caller's job (main.ts), which
    // knows whether the queue will retry this job.
    throw err instanceof SintryError
      ? new SintryError(err.code, message, err.status)
      : new SintryError("backup_failed", message, 500);
  }
}
