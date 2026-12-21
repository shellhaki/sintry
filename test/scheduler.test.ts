import { describe, expect, test } from "bun:test";
import type { Db } from "../src/contracts.ts";
import { createTcpDb } from "../src/db/index.ts";
import { runMigrations } from "../src/db/migrate.ts";
import {
  MAX_JITTER_MS,
  effectiveIntervalMinutes,
  isDue,
  jitterMs,
  runSchedulerTick,
} from "../src/scheduler/index.ts";

const NOW = new Date("2026-12-21T12:00:00.000Z");
const MIN = 60_000;

describe("effectiveIntervalMinutes", () => {
  test("policy interval wins when dumps are fast", () => {
    expect(effectiveIntervalMinutes(60, 5 * MIN)).toBe(60);
    expect(effectiveIntervalMinutes(1440, null)).toBe(1440);
  });

  test("floor is 15 minutes", () => {
    expect(effectiveIntervalMinutes(15, null)).toBe(15);
    expect(effectiveIntervalMinutes(5, null)).toBe(15);
    expect(effectiveIntervalMinutes(0, null)).toBe(15);
  });

  test("3x rule: interval is at least three times the last dump duration", () => {
    expect(effectiveIntervalMinutes(15, 10 * MIN)).toBe(30);
    expect(effectiveIntervalMinutes(60, 61 * MIN)).toBe(183);
    // Exactly 3x the policy interval boundary.
    expect(effectiveIntervalMinutes(60, 20 * MIN)).toBe(60);
    expect(effectiveIntervalMinutes(60, 20 * MIN + 1)).toBe(61);
  });

  test("ignores missing, zero, negative and NaN durations", () => {
    expect(effectiveIntervalMinutes(60, null)).toBe(60);
    expect(effectiveIntervalMinutes(60, 0)).toBe(60);
    expect(effectiveIntervalMinutes(60, -5)).toBe(60);
    expect(effectiveIntervalMinutes(60, Number.NaN)).toBe(60);
  });

  test("fractional policy intervals round up", () => {
    expect(effectiveIntervalMinutes(15.2, null)).toBe(16);
  });
});

describe("isDue", () => {
  test("never backed up is due", () => {
    expect(isDue(NOW, null, 60)).toBe(true);
  });

  test("due exactly at the interval, not 1ms before", () => {
    const last = new Date(NOW.getTime() - 60 * MIN);
    expect(isDue(NOW, last, 60)).toBe(true);
    expect(isDue(new Date(NOW.getTime() - 1), last, 60)).toBe(false);
  });

  test("not due inside the interval, due after it", () => {
    expect(isDue(NOW, new Date(NOW.getTime() - 59 * MIN), 60)).toBe(false);
    expect(isDue(NOW, new Date(NOW.getTime() - 61 * MIN), 60)).toBe(true);
  });
});

describe("jitterMs", () => {
  test("deterministic for the same seed", () => {
    expect(jitterMs("backup:db-1:2026-12-21", MAX_JITTER_MS)).toBe(
      jitterMs("backup:db-1:2026-12-21", MAX_JITTER_MS),
    );
  });

  test("bounded in [0, maxMs)", () => {
    for (let i = 0; i < 200; i++) {
      const value = jitterMs(`seed-${i}`, 300_000);
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThan(300_000);
    }
  });

  test("different seeds spread out", () => {
    const values = new Set(
      Array.from({ length: 50 }, (_, i) => jitterMs(`db-${i}`, MAX_JITTER_MS)),
    );
    expect(values.size).toBeGreaterThan(40);
  });

  test("non-positive max gives no jitter", () => {
    expect(jitterMs("x", 0)).toBe(0);
    expect(jitterMs("x", -100)).toBe(0);
    expect(jitterMs("x", 1)).toBe(0);
  });
});

// ------------------------------------------------------------ tick (fake Db)

interface Insert {
  kind: string;
  payload: { databaseId?: string };
  runAt: string;
}

class FakeDb implements Db {
  inserts: Insert[] = [];
  alerts: unknown[][] = [];
  failForDatabaseId: string | null = null;
  constructor(private rows: Record<string, unknown>[]) {}
  async query<R extends Record<string, unknown>>(
    text: string,
    params?: unknown[],
  ): Promise<R[]> {
    if (text.includes("INSERT INTO alerts")) {
      this.alerts.push(params ?? []);
      return [{ id: crypto.randomUUID() }] as unknown as R[];
    }
    if (
      text.includes("SELECT id FROM jobs") ||
      text.includes("FROM alerts") ||
      text.includes("FROM webhooks") ||
      text.includes("FROM users") ||
      text.startsWith("UPDATE")
    ) {
      return [] as unknown as R[];
    }
    if (text.includes("INSERT INTO jobs")) {
      const payload = JSON.parse(String((params ?? [])[1])) as { databaseId?: string };
      if (this.failForDatabaseId && payload.databaseId === this.failForDatabaseId) {
        throw new Error("enqueue exploded for this database");
      }
      const p = params ?? [];
      this.inserts.push({
        kind: String(p[0]),
        payload: JSON.parse(String(p[1])) as { databaseId?: string },
        runAt: String(p[3]),
      });
      return [{ id: `job-${this.inserts.length}` }] as unknown as R[];
    }
    return this.rows as R[];
  }
}

function tickRow(over: Record<string, unknown>): Record<string, unknown> {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    org_id: "22222222-2222-4222-8222-222222222222",
    interval_minutes: 60,
    last_dump_duration_ms: null,
    last_backup_started_at: null,
    backup_active: false,
    prune_today: true,
    name: "app-db",
    min_interval_minutes: 15,
    last_success_at: null,
    created_at: NOW.toISOString(),
    consecutive_failures: 0,
    ...over,
  };
}

describe("runSchedulerTick", () => {
  test("enqueues a due database with jittered run_at in [now, now+5m)", async () => {
    const db = new FakeDb([tickRow({})]);
    const result = await runSchedulerTick(db, NOW);
    expect(result).toEqual({ enqueued: 1, skippedRunning: 0, errors: 0 });
    expect(db.inserts).toHaveLength(1);
    expect(db.inserts[0]?.kind).toBe("backup");
    const runAt = new Date(db.inserts[0]?.runAt ?? "").getTime();
    expect(runAt).toBeGreaterThanOrEqual(NOW.getTime());
    expect(runAt).toBeLessThan(NOW.getTime() + MAX_JITTER_MS);
  });

  test("skips a due database with a queued/running backup job", async () => {
    const db = new FakeDb([tickRow({ backup_active: true })]);
    const result = await runSchedulerTick(db, NOW);
    expect(result).toEqual({ enqueued: 0, skippedRunning: 1, errors: 0 });
    expect(db.inserts).toHaveLength(0);
  });

  test("does not enqueue a database inside its effective interval", async () => {
    // Policy 15m but last dump took 30m, so effective interval is 90m;
    // last backup started 60m ago: not due despite the policy interval.
    const db = new FakeDb([
      tickRow({
        interval_minutes: 15,
        last_dump_duration_ms: 30 * MIN,
        last_backup_started_at: new Date(NOW.getTime() - 60 * MIN).toISOString(),
      }),
    ]);
    const result = await runSchedulerTick(db, NOW);
    expect(result).toEqual({ enqueued: 0, skippedRunning: 0, errors: 0 });
    expect(db.inserts).toHaveLength(0);
  });

  test("enqueues one prune per database per day, even when not due", async () => {
    const db = new FakeDb([
      tickRow({
        last_backup_started_at: NOW.toISOString(), // not due
        prune_today: false,
      }),
    ]);
    const result = await runSchedulerTick(db, NOW);
    expect(result).toEqual({ enqueued: 1, skippedRunning: 0, errors: 0 });
    expect(db.inserts[0]?.kind).toBe("prune");
  });

  test("no watching databases enqueues nothing", async () => {
    const db = new FakeDb([]);
    expect(await runSchedulerTick(db, NOW)).toEqual({
      enqueued: 0,
      skippedRunning: 0,
      errors: 0,
    });
  });
});

// ------------------------------------------------- tick (real Postgres, opt-in)

const TEST_URL = process.env.SINTRY_TEST_DATABASE_URL;

describe.skipIf(!TEST_URL)("runSchedulerTick against Postgres", () => {
  test("enqueues due watching databases once; second tick skips", async () => {
    const url = TEST_URL as string;
    await runMigrations(url);
    const db = createTcpDb(url);
    try {
      await db.query("DELETE FROM jobs");
      await db.query("DELETE FROM backups");
      await db.query("DELETE FROM databases");
      await db.query("DELETE FROM orgs");
      const orgs = await db.query<{ id: string }>(
        "INSERT INTO orgs (name) VALUES ('tick-test') RETURNING id",
      );
      const orgId = orgs[0]?.id as string;
      const mkDb = async (name: string, status: string): Promise<string> => {
        const rows = await db.query<{ id: string }>(
          `INSERT INTO databases
             (org_id, name, provider, connection_string_encrypted,
              interval_minutes, status)
           VALUES ($1, $2, 'generic', 'ciphertext', 60, $3) RETURNING id`,
          [orgId, name, status],
        );
        return rows[0]?.id as string;
      };
      const dueId = await mkDb("due", "watching");
      await mkDb("paused", "paused");

      const first = await runSchedulerTick(db, new Date());
      // 1 backup + 1 prune for the watching database; paused one ignored.
      expect(first).toEqual({ enqueued: 2, skippedRunning: 0, errors: 0 });

      const second = await runSchedulerTick(db, new Date());
      // Backup already queued (skipped), prune already queued today.
      expect(second).toEqual({ enqueued: 0, skippedRunning: 1, errors: 0 });

      const jobs = await db.query<{ kind: string; database_id: string }>(
        "SELECT kind, database_id FROM jobs ORDER BY kind",
      );
      expect(jobs.map((j) => j.kind)).toEqual(["backup", "prune"]);
      expect(jobs.every((j) => j.database_id === dueId)).toBe(true);
    } finally {
      await db.close();
    }
  });
});

describe("runSchedulerTick completeness", () => {
  test("min_interval_minutes floor is wired into due calculation", async () => {
    const db = new FakeDb([tickRow({
      interval_minutes: 15,
      min_interval_minutes: 240,
      last_backup_started_at: new Date(NOW.getTime() - 60 * MIN).toISOString(),
      last_success_at: new Date(NOW.getTime() - 60 * MIN).toISOString(),
    })]);
    const result = await runSchedulerTick(db, NOW);
    expect(result.enqueued).toBe(0);
  });

  test("backup_overdue alert dispatched when no success within 2x interval", async () => {
    const db = new FakeDb([tickRow({
      interval_minutes: 60,
      last_backup_started_at: new Date(NOW.getTime() - 30 * MIN).toISOString(),
      last_success_at: new Date(NOW.getTime() - 3 * 60 * MIN).toISOString(),
    })]);
    await runSchedulerTick(db, NOW);
    expect(db.alerts.map((a) => a[2])).toContain("backup_overdue");
  });

  test("connection_broken alert after repeated failures", async () => {
    const db = new FakeDb([tickRow({
      interval_minutes: 60,
      last_backup_started_at: NOW.toISOString(),
      last_success_at: new Date(NOW.getTime() - 30 * MIN).toISOString(),
      consecutive_failures: 3,
    })]);
    await runSchedulerTick(db, NOW);
    expect(db.alerts.map((a) => a[2])).toContain("connection_broken");
  });

  test("one database error does not stop the tick for others", async () => {
    const badId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const goodId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const db = new FakeDb([
      tickRow({ id: badId }),
      tickRow({ id: goodId }),
    ]);
    db.failForDatabaseId = badId;
    const result = await runSchedulerTick(db, NOW);
    expect(result.errors).toBe(1);
    expect(db.inserts.map((i) => i.payload.databaseId)).toContain(goodId);
  });
});
