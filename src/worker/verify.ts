import { SintryError, type Job, type SchemaFingerprint } from "../contracts.ts";
import { dispatchAlert, resolveAlert } from "./alerts.ts";
import { downloadDecrypted, manifestOf, storageForBackup } from "./download.ts";
import { probeScratchDefault, probeServerVersionDefault, resetScratchDefault } from "./probe.ts";
import { pgRestoreBinary } from "./pgtools.ts";
import { decryptString } from "../crypto/index.ts";
import {
  collectStreamText,
  defaultSpawn,
  exitedWithTimeout,
  loadDatabase,
  SPAWN_TIMEOUT_MS,
  depsNow,
  errorMessage,
  feedStdin,
  loadBackup,
  pgArgsAndEnv,
  pgConnectionParts,
  sanitizeMessage,
  type WorkerDeps,
} from "./shared.ts";

/**
 * Verification job: restore a backup into the scratch database and check it.
 *
 * MVP NOTE: one shared scratch database (SCRATCH_DATABASE_URL), reset before
 * each restore. Per-job throwaway containers matching the backup's Postgres
 * major version are a deploy step (docs/spec/backup-and-verification.md);
 * until then run a single verify worker so two restores never share scratch.
 *
 * Checks (recorded in verifications.check_results):
 * - sha256 / sizeBytes: stored object matches the manifest exactly.
 * - restoreExit: pg_restore exit 0, ignoring known-harmless "already exists"
 *   errors (e.g. extensions pre-installed in scratch).
 * - objectCounts: tables/indexes/sequences exactly equal the fingerprint.
 * - rowEstimate: estimated rows within 50% of the source estimate. Estimates
 *   are planner statistics (reltuples), so exact equality is not meaningful;
 *   skipped when the source estimate is missing or zero.
 */

export interface VerifyJobResult {
  verificationId: string;
  passed: boolean;
  checks: Record<string, unknown>;
}

interface IdRow extends Record<string, unknown> {
  id: string;
}

const ROW_ESTIMATE_TOLERANCE = 0.5;

export async function runVerifyJob(
  deps: WorkerDeps,
  job: Job,
): Promise<VerifyJobResult> {
  const { db, env } = deps;
  const backupId = job.payload.backupId;
  if (!backupId) {
    throw new SintryError("invalid_job", "Verify job payload is missing backupId.");
  }
  const backup = await loadBackup(db, backupId);
  const manifest = manifestOf(backup);

  const startedAt = depsNow(deps);
  const inserted = await db.query<IdRow>(
    `INSERT INTO verifications (org_id, backup_id, database_id, status, started_at)
     VALUES ($1, $2, $3, 'running', $4)
     RETURNING id`,
    [backup.org_id, backup.id, backup.database_id, startedAt.toISOString()],
  );
  const verificationId = inserted[0]?.id;
  if (!verificationId) {
    throw new SintryError(
      "verification_insert_failed",
      "Verification row insert returned no id.",
      500,
    );
  }

  const checks: Record<string, unknown> = {};
  let scratchPassword = "";

  let recorded = false;
  const finish = async (passed: boolean, error: string | null): Promise<void> => {
    recorded = true;
    const finishedAt = depsNow(deps);
    await db.query(
      `UPDATE verifications
          SET status = $2, finished_at = $3, duration_ms = $4,
              check_results = $5::jsonb, error = $6
        WHERE id = $1`,
      [
        verificationId,
        passed ? "passed" : "failed",
        finishedAt.toISOString(),
        Math.max(0, finishedAt.getTime() - startedAt.getTime()),
        JSON.stringify(checks),
        error,
      ],
    );
    if (passed) {
      await db
        .query(`UPDATE databases SET last_verified_at = $2 WHERE id = $1`, [
          backup.database_id,
          finishedAt.toISOString(),
        ])
        .catch(() => {});
    }
  };

  try {
    if (!env.SCRATCH_DATABASE_URL) {
      // Operator misconfiguration, not a customer backup failure: record the
      // failed verification and fail the job, but do not alert the customer.
      checks.scratchConfigured = { passed: false };
      throw new SintryError(
        "scratch_not_configured",
        "SCRATCH_DATABASE_URL is not set on the worker; verification cannot run. " +
          "Point it at a disposable Postgres database reserved for verification restores.",
        500,
      );
    }
    const scratchParts = pgConnectionParts(env.SCRATCH_DATABASE_URL);
    scratchPassword = scratchParts.password;
    // Scratch guard: verification RESETS the scratch database. Refuse if
    // it points at the control plane or at the customer's own database.
    const sameTarget = (a: { host: string; port: number; database: string },
                        b: { host: string; port: number; database: string }) =>
      a.host === b.host && a.port === b.port && a.database === b.database;
    for (const [label, url] of [
      ["control-plane", env.DATABASE_URL_DIRECT],
      ["control-plane", env.DATABASE_URL],
    ] as const) {
      try {
        if (sameTarget(scratchParts, pgConnectionParts(url))) {
          throw new SintryError(
            "scratch_unsafe",
            `SCRATCH_DATABASE_URL points at the ${label} database. Verification resets scratch, so it must be a disposable database of its own.`,
            500,
          );
        }
      } catch (err) {
        if (err instanceof SintryError && err.code === "scratch_unsafe") throw err;
      }
    }
    const customer = await loadDatabase(db, backup.database_id);
    {
      const customerParts = pgConnectionParts(
        await decryptString(env.SINTRY_MASTER_KEY, customer.connection_string_encrypted),
      );
      if (sameTarget(scratchParts, customerParts)) {
        throw new SintryError(
          "scratch_unsafe",
          "SCRATCH_DATABASE_URL points at the customer's own database. Verification resets scratch, so it must be a disposable database of its own.",
          500,
        );
      }
    }

    const storage = await storageForBackup(deps, backup);
    const reset = deps.resetScratch ?? resetScratchDefault;
    await reset(env.SCRATCH_DATABASE_URL);

    const download = await downloadDecrypted(deps, storage, manifest);
    const { args, env: childEnv } = pgArgsAndEnv(scratchParts);
    const spawnFn = deps.spawnFn ?? defaultSpawn;
    const scratchVersion = await (deps.probeServerVersion ?? probeServerVersionDefault)(
      env.SCRATCH_DATABASE_URL,
    ).catch(() => undefined);
    const proc = spawnFn(
      [pgRestoreBinary(manifest.postgresVersion, scratchVersion), "--no-owner", "--no-privileges", ...args],
      {
      env: childEnv,
    });
    const stderrPromise = collectStreamText(proc.stderr);
    await feedStdin(proc, download.stream);
    const exitCode = await exitedWithTimeout(proc, SPAWN_TIMEOUT_MS, "pg_restore");
    const stderr = await stderrPromise;

    const ciphertext = download.ciphertext();
    checks.sha256 = {
      expected: manifest.sha256,
      actual: ciphertext.sha256,
      passed: ciphertext.sha256 === manifest.sha256,
    };
    checks.sizeBytes = {
      expected: manifest.sizeBytes,
      actual: ciphertext.sizeBytes,
      passed: ciphertext.sizeBytes === manifest.sizeBytes,
    };

    const errorLines = stderr
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && /error/i.test(l));
    const harmful = errorLines.filter((l) => !/already exists/i.test(l));
    checks.restoreExit = {
      exitCode,
      passed: exitCode === 0 || harmful.length === 0,
      ...(harmful.length > 0
        ? { errors: harmful.slice(0, 20).map((l) => sanitizeMessage(l, [scratchPassword])) }
        : {}),
      ...(errorLines.length > harmful.length
        ? { ignoredWarnings: errorLines.length - harmful.length }
        : {}),
    };

    const probe = deps.probeScratch ?? probeScratchDefault;
    const actual: SchemaFingerprint = await probe(env.SCRATCH_DATABASE_URL);
    const expected = manifest.schemaFingerprint;
    checks.objectCounts = {
      expected: {
        tables: expected.tables,
        indexes: expected.indexes,
        sequences: expected.sequences,
      },
      actual: {
        tables: actual.tables,
        indexes: actual.indexes,
        sequences: actual.sequences,
      },
      passed:
        actual.tables === expected.tables &&
        actual.indexes === expected.indexes &&
        actual.sequences === expected.sequences,
    };

    if (
      expected.estimatedRows === undefined ||
      expected.estimatedRows === 0 ||
      actual.estimatedRows === undefined
    ) {
      checks.rowEstimate = {
        expected: expected.estimatedRows ?? null,
        actual: actual.estimatedRows ?? null,
        passed: true,
        skipped: true,
      };
    } else {
      const drift = Math.abs(actual.estimatedRows - expected.estimatedRows);
      checks.rowEstimate = {
        expected: expected.estimatedRows,
        actual: actual.estimatedRows,
        tolerance: ROW_ESTIMATE_TOLERANCE,
        passed: drift <= expected.estimatedRows * ROW_ESTIMATE_TOLERANCE,
      };
    }

    const passed = Object.values(checks).every(
      (c) => (c as { passed?: unknown }).passed === true,
    );
    await finish(passed, passed ? null : "One or more verification checks failed.");

    if (passed) {
      await resolveAlert(db, backup.database_id, "verification_failed", env, deps.fetchFn);
      return { verificationId, passed, checks };
    }
    await dispatchAlert(
      db,
      env,
      {
        databaseId: backup.database_id,
        orgId: backup.org_id,
        rule: "verification_failed",
        message:
          `Verification of backup ${backup.id} failed: the backup did not restore ` +
          `cleanly into a scratch database or its contents did not match the manifest.`,
      },
      deps.fetchFn,
    );
    // Throw so the queue retries (transient scratch problems heal); the
    // deduped alert means the customer is notified once, not per attempt.
    throw new SintryError(
      "verification_failed",
      `Verification of backup ${backup.id} failed its checks.`,
      500,
    );
  } catch (err) {
    const message = sanitizeMessage(errorMessage(err), [
      scratchPassword,
      env.SCRATCH_DATABASE_URL ?? "",
    ]);
    if (!recorded) {
      // Failure before checks completed (download, decrypt, spawn, config…).
      if (Object.keys(checks).length === 0) checks.error = { passed: false, message };
      await finish(false, message).catch(() => {});
      const isConfigError =
        err instanceof SintryError &&
        (err.code === "scratch_not_configured" || err.code === "scratch_unsafe");
      if (!isConfigError) {
        await dispatchAlert(
          db,
          env,
          {
            databaseId: backup.database_id,
            orgId: backup.org_id,
            rule: "verification_failed",
            message: `Verification of backup ${backup.id} could not complete: ${message}`,
          },
          deps.fetchFn,
        );
      }
    }
    throw err instanceof SintryError
      ? new SintryError(err.code, message, err.status)
      : new SintryError("verification_failed", message, 500);
  }
}
