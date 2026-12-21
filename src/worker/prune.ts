import { SintryError, type Job } from "../contracts.ts";
import {
  DEFAULT_RETENTION,
  selectPrunable,
  type RetentionPolicy,
} from "../scheduler/index.ts";
import {
  depsNow,
  errorMessage,
  loadDatabase,
  loadStorageTarget,
  sanitizeMessage,
  toDate,
  type WorkerDeps,
} from "./shared.ts";

/**
 * Prune job: delete backup objects that fall outside the retention policy.
 *
 * selectPrunable (scheduler) decides; it never selects the newest verified
 * backup, so the last verified copy survives whatever the tiers say
 * (docs/spec/security.md, failure safety). The backups row is kept with
 * status 'pruned' and pruned_at set — history and verification records stay
 * visible; only the object is deleted.
 */

export interface PruneJobResult {
  databaseId: string;
  prunedBackupIds: string[];
}

interface PrunableRow extends Record<string, unknown> {
  id: string;
  created_at: Date | string;
  status: string;
  object_key: string | null;
  verified: boolean;
  storage_target_id: string | null;
}

interface PolicyRow extends Record<string, unknown> {
  retention: unknown;
}

function parseRetention(raw: unknown): RetentionPolicy {
  const value = typeof raw === "string" ? safeJson(raw) : raw;
  if (value === null || typeof value !== "object") return DEFAULT_RETENTION;
  const r = value as Record<string, unknown>;
  const num = (key: string, fallback: number): number =>
    typeof r[key] === "number" && Number.isFinite(r[key]) && r[key] >= 0
      ? r[key]
      : fallback;
  return {
    keepAllHours: num("keepAllHours", DEFAULT_RETENTION.keepAllHours),
    dailyDays: num("dailyDays", DEFAULT_RETENTION.dailyDays),
    weeklyWeeks: num("weeklyWeeks", DEFAULT_RETENTION.weeklyWeeks),
    monthlyMonths: num("monthlyMonths", DEFAULT_RETENTION.monthlyMonths),
  };
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export async function runPruneJob(
  deps: WorkerDeps,
  job: Job,
): Promise<PruneJobResult> {
  const { db } = deps;
  const databaseId = job.payload.databaseId;
  if (!databaseId) {
    throw new SintryError("invalid_job", "Prune job payload is missing databaseId.");
  }
  const database = await loadDatabase(db, databaseId);

  const policies = await db.query<PolicyRow>(
    `SELECT retention FROM policies WHERE database_id = $1`,
    [database.id],
  );
  const policy = parseRetention(policies[0]?.retention);

  const rows = await db.query<PrunableRow>(
    `SELECT b.id, b.created_at, b.status, b.object_key,
            COALESCE(b.storage_target_id, $2::uuid) AS storage_target_id,
            EXISTS (
              SELECT 1 FROM verifications v
               WHERE v.backup_id = b.id AND v.status = 'passed'
            ) AS verified
       FROM backups b
      WHERE b.database_id = $1 AND b.status = 'succeeded'
      ORDER BY b.created_at ASC`,
    [database.id, database.storage_target_id],
  );

  const prunableIds = selectPrunable(
    rows.map((r) => ({
      id: r.id,
      createdAt: toDate(r.created_at) ?? depsNow(deps),
      status: r.status,
      verified: r.verified === true,
    })),
    depsNow(deps),
    policy,
  );
  if (prunableIds.length === 0) {
    return { databaseId: database.id, prunedBackupIds: [] };
  }

  const byId = new Map(rows.map((r) => [r.id, r]));
  // Each backup is deleted from ITS OWN storage target (a database may
  // have moved buckets since older backups were taken).
  const storageCache = new Map<string, Awaited<ReturnType<typeof deps.storageFor>>>();
  const storageForRow = async (row: PrunableRow) => {
    const key = row.storage_target_id ?? "managed";
    const cached = storageCache.get(key);
    if (cached) return cached;
    const target = await loadStorageTarget(db, row.storage_target_id);
    const storage = await deps.storageFor(target);
    storageCache.set(key, storage);
    return storage;
  };
  const pruned: string[] = [];
  const errors: string[] = [];
  for (const backupId of prunableIds) {
    const row = byId.get(backupId);
    try {
      if (row?.object_key) {
        const storage = await storageForRow(row);
        await storage.deleteObject(row.object_key);
        await storage.deleteObject(`${row.object_key}.manifest.json`).catch(() => {});
      }
      await db.query(
        `UPDATE backups
            SET status = 'pruned', pruned_at = $2
          WHERE id = $1 AND status = 'succeeded'`,
        [backupId, depsNow(deps).toISOString()],
      );
      pruned.push(backupId);
      await db.query(
        `INSERT INTO audit_events
           (org_id, actor_user_id, actor_type, action, target_type, target_id, metadata)
         VALUES ($1, NULL, 'worker', 'backup.pruned', 'backup', $2, $3::jsonb)`,
        [database.org_id, backupId, JSON.stringify({ databaseId: database.id })],
      ).catch(() => {});
    } catch (err) {
      // Keep going: one stuck object must not block pruning the rest. The
      // job still fails at the end so the queue retries the remainder
      // (already-pruned rows no longer match the succeeded filter).
      errors.push(`${backupId}: ${sanitizeMessage(errorMessage(err))}`);
    }
  }
  if (errors.length > 0) {
    throw new SintryError(
      "prune_failed",
      `Failed to prune ${errors.length} backup(s): ${errors.join("; ")}`,
      500,
    );
  }
  return { databaseId: database.id, prunedBackupIds: pruned };
}
