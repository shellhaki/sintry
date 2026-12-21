import type { Db } from "../contracts.ts";
import { enqueue } from "../queue/index.ts";

/**
 * Scheduler: honest intervals (never dump more often than 3x the last dump
 * duration, floor 15 minutes), deterministic jitter, GFS-style retention,
 * and the cron tick that enqueues due backup jobs plus a daily prune.
 */

export const MIN_INTERVAL_MINUTES = 15;
const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
/** Upper bound on start-time jitter added by the tick. */
export const MAX_JITTER_MS = 5 * MINUTE_MS;

/**
 * Effective interval: the policy interval, but at least 3x the last dump
 * duration (so a slow dump never causes back-to-back runs), floor 15 min.
 */
export function effectiveIntervalMinutes(
  policyInterval: number,
  lastDumpDurationMs: number | null,
): number {
  const policy =
    Number.isFinite(policyInterval) && policyInterval > 0
      ? Math.ceil(policyInterval)
      : MIN_INTERVAL_MINUTES;
  const fromDuration =
    lastDumpDurationMs !== null &&
    Number.isFinite(lastDumpDurationMs) &&
    lastDumpDurationMs > 0
      ? Math.ceil((3 * lastDumpDurationMs) / MINUTE_MS)
      : 0;
  return Math.max(MIN_INTERVAL_MINUTES, policy, fromDuration);
}

export function isDue(
  now: Date,
  lastBackupStartedAt: Date | null,
  intervalMinutes: number,
): boolean {
  if (lastBackupStartedAt === null) return true;
  if (!Number.isFinite(intervalMinutes) || intervalMinutes <= 0) return true;
  return now.getTime() - lastBackupStartedAt.getTime() >= intervalMinutes * MINUTE_MS;
}

/**
 * Deterministic jitter in [0, maxMs): same seed, same offset, so retries of
 * a tick agree and tests are stable. FNV-1a with a final avalanche mix.
 */
export function jitterMs(seed: string, maxMs: number): number {
  if (!Number.isFinite(maxMs) || maxMs <= 0) return 0;
  let hash = 0x811c9dc5;
  for (let i = 0; i < seed.length; i++) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  hash ^= hash >>> 16;
  hash = Math.imul(hash, 0x45d9f3b);
  hash ^= hash >>> 16;
  return (hash >>> 0) % Math.floor(maxMs);
}

// ---------------------------------------------------------------- retention

export interface RetentionPolicy {
  /** Keep every backup younger than this many hours. */
  keepAllHours: number;
  /** Then keep the newest per UTC day while younger than this many days. */
  dailyDays: number;
  /** Then keep the newest per ISO week while younger than this many weeks. */
  weeklyWeeks: number;
  /** Then keep the newest per UTC month while younger than this many
   *  calendar months; anything older is prunable. */
  monthlyMonths: number;
}

export const DEFAULT_RETENTION: RetentionPolicy = {
  keepAllHours: 24,
  dailyDays: 7,
  weeklyWeeks: 4,
  monthlyMonths: 6,
};

export interface RetainableBackup {
  id: string;
  createdAt: Date;
  status: string;
  verified: boolean;
}

function utcDayKey(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function utcMonthKey(d: Date): string {
  return d.toISOString().slice(0, 7);
}

/** ISO-8601 week key, e.g. "2026-W52". Weeks start Monday; week 1 holds Jan 4. */
function isoWeekKey(d: Date): string {
  const date = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const day = date.getUTCDay() || 7; // Mon=1 .. Sun=7
  date.setUTCDate(date.getUTCDate() + 4 - day); // Thursday of this week
  const isoYear = date.getUTCFullYear();
  const yearStart = Date.UTC(isoYear, 0, 1);
  const week = Math.ceil(((date.getTime() - yearStart) / DAY_MS + 1) / 7);
  return `${isoYear}-W${String(week).padStart(2, "0")}`;
}

/** `now` minus `months` calendar months (UTC), clamping the day of month. */
function subtractMonths(now: Date, months: number): Date {
  const target = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - months, 1,
      now.getUTCHours(), now.getUTCMinutes(), now.getUTCSeconds(),
      now.getUTCMilliseconds()),
  );
  const lastDay = new Date(
    Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0),
  ).getUTCDate();
  target.setUTCDate(Math.min(now.getUTCDate(), lastDay));
  return target;
}

/**
 * Which backups' objects may be deleted under the retention policy.
 *
 * Tiers by age at `now` (boundaries are exclusive upper bounds):
 *   age < keepAllHours            keep all
 *   age < dailyDays               keep newest per UTC day
 *   age < weeklyWeeks             keep newest per ISO week
 *   createdAt >= now - monthlyMonths calendar months
 *                                 keep newest per UTC month
 *   older                         prunable
 *
 * Hard rules, whatever the tiers say:
 * - Only `succeeded` backups are ever selected (only they have objects);
 *   failed/queued/running rows are history, not storage.
 * - The newest verified backup overall is never selected, even if it is
 *   older than every tier. Protecting it does not un-keep a tier winner.
 *
 * Returns ids oldest-first (prune order). Ties on createdAt break by id so
 * the result is deterministic.
 */
export function selectPrunable(
  backups: RetainableBackup[],
  now: Date,
  policy: RetentionPolicy = DEFAULT_RETENTION,
): string[] {
  const succeeded = backups
    .filter((b) => b.status === "succeeded")
    .sort(
      (a, b) =>
        b.createdAt.getTime() - a.createdAt.getTime() ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
  if (succeeded.length === 0) return [];

  const keep = new Set<string>();
  const newestVerified = succeeded.find((b) => b.verified);
  if (newestVerified) keep.add(newestVerified.id);

  const keepAllMs = policy.keepAllHours * 60 * MINUTE_MS;
  const dailyMs = policy.dailyDays * DAY_MS;
  const weeklyMs = policy.weeklyWeeks * 7 * DAY_MS;
  const monthlyCutoff = subtractMonths(now, policy.monthlyMonths).getTime();

  const tierWinners = new Set<string>();
  for (const backup of succeeded) {
    const ageMs = now.getTime() - backup.createdAt.getTime();
    if (ageMs < keepAllMs) {
      keep.add(backup.id); // includes future-dated backups (clock skew)
      continue;
    }
    let key: string | null = null;
    if (ageMs < dailyMs) key = `d:${utcDayKey(backup.createdAt)}`;
    else if (ageMs < weeklyMs) key = `w:${isoWeekKey(backup.createdAt)}`;
    else if (backup.createdAt.getTime() >= monthlyCutoff) {
      key = `m:${utcMonthKey(backup.createdAt)}`;
    }
    if (key === null) continue; // older than every tier
    // `succeeded` is newest-first, so the first backup seen per bucket wins.
    if (!tierWinners.has(key)) {
      tierWinners.add(key);
      keep.add(backup.id);
    }
  }

  return succeeded
    .filter((b) => !keep.has(b.id))
    .sort(
      (a, b) =>
        a.createdAt.getTime() - b.createdAt.getTime() ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    )
    .map((b) => b.id);
}

// --------------------------------------------------------------------- tick

interface TickRow extends Record<string, unknown> {
  id: string;
  org_id: string;
  interval_minutes: number;
  last_dump_duration_ms: number | null;
  last_backup_started_at: string | Date | null;
  backup_active: boolean;
  prune_today: boolean;
}

/**
 * One scheduler tick: enqueue a backup job for every watching database that
 * is due under its effective interval, skipping databases that already have
 * a queued/running backup job, plus one prune job per watching database
 * per UTC day. Start times carry deterministic jitter.
 *
 * `enqueued` counts backup + prune jobs; `skippedRunning` counts due
 * databases skipped because a backup job was already queued or running.
 */
export async function runSchedulerTick(
  db: Db,
  now: Date = new Date(),
): Promise<{ enqueued: number; skippedRunning: number }> {
  const rows = await db.query<TickRow>(
    `SELECT d.id,
            d.org_id,
            COALESCE(p.interval_minutes, d.interval_minutes) AS interval_minutes,
            COALESCE(d.last_dump_duration_ms, latest.duration_ms)
              AS last_dump_duration_ms,
            latest.started_at AS last_backup_started_at,
            EXISTS (
              SELECT 1 FROM jobs j
               WHERE j.kind = 'backup'
                 AND j.status IN ('queued', 'running')
                 AND j.payload ->> 'databaseId' = d.id::text
            ) AS backup_active,
            EXISTS (
              SELECT 1 FROM jobs j
               WHERE j.kind = 'prune'
                 AND j.payload ->> 'databaseId' = d.id::text
                 AND j.created_at >=
                     date_trunc('day', $1::timestamptz AT TIME ZONE 'UTC')
                       AT TIME ZONE 'UTC'
                 AND j.created_at <
                     date_trunc('day', $1::timestamptz AT TIME ZONE 'UTC')
                       AT TIME ZONE 'UTC' + interval '1 day'
            ) AS prune_today
       FROM databases d
       LEFT JOIN policies p ON p.database_id = d.id AND p.org_id = d.org_id
       LEFT JOIN LATERAL (
         SELECT b.started_at, b.duration_ms
           FROM backups b
          WHERE b.database_id = d.id AND b.org_id = d.org_id
            AND b.started_at IS NOT NULL
          ORDER BY b.started_at DESC
          LIMIT 1
       ) latest ON true
      WHERE d.status = 'watching'
      ORDER BY d.id`,
    [now.toISOString()],
  );

  let enqueued = 0;
  let skippedRunning = 0;
  const daySeed = now.toISOString().slice(0, 10);

  for (const row of rows) {
    const interval = effectiveIntervalMinutes(
      row.interval_minutes,
      row.last_dump_duration_ms,
    );
    const lastStarted =
      row.last_backup_started_at === null
        ? null
        : new Date(row.last_backup_started_at);
    if (isDue(now, lastStarted, interval)) {
      if (row.backup_active) {
        skippedRunning++;
      } else {
        const jitterCap = Math.min(MAX_JITTER_MS, (interval * MINUTE_MS) / 4);
        await enqueue(
          db,
          "backup",
          { databaseId: row.id },
          {
            runAt: new Date(
              now.getTime() + jitterMs(`backup:${row.id}:${daySeed}`, jitterCap),
            ),
          },
        );
        enqueued++;
      }
    }
    if (!row.prune_today) {
      await enqueue(
        db,
        "prune",
        { databaseId: row.id },
        {
          runAt: new Date(
            now.getTime() + jitterMs(`prune:${row.id}:${daySeed}`, MAX_JITTER_MS),
          ),
        },
      );
      enqueued++;
    }
  }
  return { enqueued, skippedRunning };
}
