import { describe, expect, test } from "bun:test";
import type { Db } from "../src/contracts.ts";
import { createTcpDb } from "../src/db/index.ts";
import { runMigrations } from "../src/db/migrate.ts";
import {
  BACKOFF_CAP_MS,
  backoffMs,
  claim,
  complete,
  enqueue,
  fail,
  reclaimStale,
} from "../src/queue/index.ts";

const DB_ID = "11111111-1111-4111-8111-111111111111";
const DB_ID_2 = "33333333-3333-4333-8333-333333333333";
const JOB_ID = "44444444-4444-4444-8444-444444444444";

describe("backoffMs", () => {
  test("exponential from a 30s base, factor 2 (un-jittered ceiling)", () => {
    expect(backoffMs(1)).toBe(30_000);
    expect(backoffMs(2)).toBe(60_000);
    expect(backoffMs(3)).toBe(120_000);
    expect(backoffMs(4)).toBe(240_000);
    expect(backoffMs(7)).toBe(1_920_000);
  });

  test("capped at 1 hour", () => {
    expect(backoffMs(8)).toBe(BACKOFF_CAP_MS);
    expect(backoffMs(100)).toBe(BACKOFF_CAP_MS);
  });

  test("equal jitter: delay is uniform in [capped/2, capped]", () => {
    expect(backoffMs(1, 0)).toBe(15_000);
    expect(backoffMs(1, 0.5)).toBe(22_500);
    expect(backoffMs(2, 0)).toBe(30_000);
    for (let attempt = 1; attempt <= 10; attempt++) {
      for (const r of [0, 0.25, 0.75, 1]) {
        const value = backoffMs(attempt, r);
        expect(value).toBeGreaterThanOrEqual(backoffMs(attempt) / 2);
        expect(value).toBeLessThanOrEqual(backoffMs(attempt));
      }
    }
  });

  test("attempt below 1 and out-of-range jitter are clamped", () => {
    expect(backoffMs(0)).toBe(30_000);
    expect(backoffMs(1, -1)).toBe(15_000);
    expect(backoffMs(1, 2)).toBe(30_000);
  });
});

// ------------------------------------------------------------- fake Db tests

interface Call {
  text: string;
  params: unknown[];
}

class FakeDb implements Db {
  calls: Call[] = [];
  constructor(private rows: Record<string, unknown>[]) {}
  async query<R extends Record<string, unknown>>(
    text: string,
    params?: unknown[],
  ): Promise<R[]> {
    this.calls.push({ text, params: params ?? [] });
    return this.rows as R[];
  }
}

describe("queue SQL shape (fake Db)", () => {
  test("claim uses SKIP LOCKED and binds kinds as parameters", async () => {
    const db = new FakeDb([
      {
        id: JOB_ID,
        kind: "backup",
        payload: { databaseId: DB_ID },
        attempts: 1,
        max_attempts: 5,
      },
    ]);
    const job = await claim(db, "worker-1", ["backup", "verify"]);
    expect(job).toEqual({
      id: JOB_ID,
      kind: "backup",
      payload: { databaseId: DB_ID },
      attempts: 1,
      maxAttempts: 5,
    });
    const call = db.calls[0];
    expect(call?.text).toContain("FOR UPDATE SKIP LOCKED");
    // Kind values are bound parameters, not inlined into the IN list.
    expect(call?.text).toContain("j.kind IN ($2, $3)");
    expect(call?.params).toEqual(["worker-1", "backup", "verify"]);
  });

  test("claim with no kinds returns null without querying", async () => {
    const db = new FakeDb([]);
    expect(await claim(db, "worker-1", [])).toBeNull();
    expect(db.calls).toHaveLength(0);
  });

  test("claim returns null when nothing is queued", async () => {
    const db = new FakeDb([]);
    expect(await claim(db, "worker-1", ["prune"])).toBeNull();
  });

  test("enqueue rejects a non-uuid databaseId and bad maxAttempts", async () => {
    const db = new FakeDb([{ id: JOB_ID }]);
    await expect(
      enqueue(db, "backup", { databaseId: "not-a-uuid" }),
    ).rejects.toThrow();
    await expect(
      enqueue(db, "backup", { databaseId: DB_ID }, { maxAttempts: 0 }),
    ).rejects.toThrow("maxAttempts");
    expect(db.calls).toHaveLength(0);
  });

  test("complete/fail on a non-running job throw", async () => {
    const db = new FakeDb([]);
    await expect(complete(db, JOB_ID)).rejects.toThrow("not running");
    await expect(fail(db, JOB_ID, "boom")).rejects.toThrow("not running");
  });

  test("fail reports willRetry from the returned status", async () => {
    const retry = new FakeDb([{ status: "queued", attempts: 1 }]);
    expect(await fail(retry, JOB_ID, "boom", { randomValue: 0 })).toEqual({
      willRetry: true,
    });
    const exhausted = new FakeDb([{ status: "failed", attempts: 5 }]);
    expect(await fail(exhausted, JOB_ID, "boom")).toEqual({ willRetry: false });
  });

  test("reclaimStale returns the reclaimed count and validates input", async () => {
    const db = new FakeDb([{ id: JOB_ID }, { id: DB_ID }]);
    expect(await reclaimStale(db, 60_000)).toBe(2);
    await expect(reclaimStale(db, -1)).rejects.toThrow("staleAfterMs");
  });
});

// ------------------------------------------------- real Postgres (opt-in)
// Set SINTRY_TEST_DATABASE_URL to a scratch database to run these. They
// apply the real migrations and exercise claim/fail/reclaim semantics.

const TEST_URL = process.env.SINTRY_TEST_DATABASE_URL;

describe.skipIf(!TEST_URL)("queue against Postgres", () => {
  async function freshDb() {
    const url = TEST_URL as string;
    await runMigrations(url);
    const db = createTcpDb(url);
    await db.query("DELETE FROM jobs");
    await db.query("DELETE FROM backups");
    await db.query("DELETE FROM databases");
    await db.query("DELETE FROM orgs");
    const orgs = await db.query<{ id: string }>(
      "INSERT INTO orgs (name) VALUES ('queue-test') RETURNING id",
    );
    const orgId = orgs[0]?.id as string;
    for (const id of [DB_ID, DB_ID_2]) {
      await db.query(
        `INSERT INTO databases
           (id, org_id, name, provider, connection_string_encrypted, status)
         VALUES ($1, $2, 'db', 'generic', 'ciphertext', 'watching')`,
        [id, orgId],
      );
    }
    return db;
  }

  test("enqueue then claim increments attempts; a second claim gets nothing", async () => {
    const db = await freshDb();
    try {
      const id = await enqueue(db, "backup", { databaseId: DB_ID });
      const job = await claim(db, "w1", ["backup"]);
      expect(job?.id).toBe(id);
      expect(job?.attempts).toBe(1);
      expect(job?.payload).toEqual({ databaseId: DB_ID });
      expect(await claim(db, "w2", ["backup"])).toBeNull();
      await complete(db, id);
      const rows = await db.query<{ status: string; locked_by: string | null }>(
        "SELECT status, locked_by FROM jobs WHERE id = $1",
        [id],
      );
      expect(rows[0]).toEqual({ status: "succeeded", locked_by: null });
    } finally {
      await db.close();
    }
  });

  test("claim respects kind filter and run_at", async () => {
    const db = await freshDb();
    try {
      await enqueue(db, "verify", { databaseId: DB_ID });
      await enqueue(
        db,
        "prune",
        { databaseId: DB_ID },
        { runAt: new Date(Date.now() + 3_600_000) },
      );
      expect(await claim(db, "w1", ["backup"])).toBeNull();
      expect(await claim(db, "w1", ["prune"])).toBeNull(); // not yet due
      const job = await claim(db, "w1", ["verify", "prune"]);
      expect(job?.kind).toBe("verify");
    } finally {
      await db.close();
    }
  });

  test("concurrent claims never hand out the same job twice", async () => {
    const db = await freshDb();
    try {
      // Distinct databases: queued backup jobs dedupe per database, and
      // verify jobs claim one at a time (shared scratch), by design.
      const orgs = await db.query<{ id: string }>("SELECT id FROM orgs LIMIT 1");
      const databaseIds: string[] = [];
      for (let i = 0; i < 6; i++) {
        const id = crypto.randomUUID();
        databaseIds.push(id);
        await db.query(
          `INSERT INTO databases
             (id, org_id, name, provider, connection_string_encrypted, status)
           VALUES ($1, $2, 'db', 'generic', 'ciphertext', 'watching')`,
          [id, orgs[0]?.id],
        );
        await enqueue(db, "backup", { databaseId: id });
      }
      const claimed = await Promise.all(
        Array.from({ length: 6 }, (_, i) => claim(db, `w${i}`, ["backup"])),
      );
      const ids = claimed.map((j) => j?.id);
      expect(new Set(ids).size).toBe(6);
      expect(ids.every((id) => typeof id === "string")).toBe(true);
    } finally {
      await db.close();
    }
  });

  test("a second backup for a database with a running backup is not claimed", async () => {
    const db = await freshDb();
    try {
      await enqueue(db, "backup", { databaseId: DB_ID });
      const first = await claim(db, "w1", ["backup"]);
      // A second backup queued while the first runs must not start yet.
      await enqueue(db, "backup", { databaseId: DB_ID });
      const other = await enqueue(db, "backup", { databaseId: DB_ID_2 });
      expect(first?.payload.databaseId).toBe(DB_ID);
      const second = await claim(db, "w2", ["backup"]);
      // Skips the duplicate for DB_ID, claims the other database's backup.
      expect(second?.id).toBe(other);
      expect(await claim(db, "w3", ["backup"])).toBeNull();
    } finally {
      await db.close();
    }
  });

  test("fail reschedules with backoff, then exhausts to failed", async () => {
    const db = await freshDb();
    try {
      const id = await enqueue(
        db,
        "verify",
        { databaseId: DB_ID },
        { maxAttempts: 2 },
      );
      const job = await claim(db, "w1", ["verify"]);
      expect(job?.attempts).toBe(1);
      const before = Date.now();
      const first = await fail(db, id, "boom", { randomValue: 1 });
      expect(first).toEqual({ willRetry: true });
      const rows = await db.query<{
        status: string;
        run_at: string;
        last_error: string;
      }>("SELECT status, run_at, last_error FROM jobs WHERE id = $1", [id]);
      expect(rows[0]?.status).toBe("queued");
      expect(rows[0]?.last_error).toBe("boom");
      const delay = new Date(rows[0]?.run_at ?? "").getTime() - before;
      // backoffMs(1, 1) = 30s; allow clock/rounding slack.
      expect(delay).toBeGreaterThan(25_000);
      expect(delay).toBeLessThan(35_000);

      // Make it due, claim again (attempt 2 = max), fail -> terminal.
      await db.query("UPDATE jobs SET run_at = now() WHERE id = $1", [id]);
      const retry = await claim(db, "w1", ["verify"]);
      expect(retry?.attempts).toBe(2);
      expect(await fail(db, id, "boom again")).toEqual({ willRetry: false });
      const done = await db.query<{ status: string }>(
        "SELECT status FROM jobs WHERE id = $1",
        [id],
      );
      expect(done[0]?.status).toBe("failed");
    } finally {
      await db.close();
    }
  });

  test("reclaimStale requeues jobs locked too long", async () => {
    const db = await freshDb();
    try {
      const id = await enqueue(db, "verify", { databaseId: DB_ID });
      await claim(db, "dead-worker", ["verify"]);
      expect(await reclaimStale(db, 3_600_000)).toBe(0); // not stale yet
      await db.query(
        "UPDATE jobs SET locked_at = now() - interval '2 hours' WHERE id = $1",
        [id],
      );
      expect(await reclaimStale(db, 3_600_000)).toBe(1);
      const job = await claim(db, "w2", ["verify"]);
      expect(job?.id).toBe(id);
      expect(job?.attempts).toBe(2);
    } finally {
      await db.close();
    }
  });

  test("unique index forbids two running backups for one database", async () => {
    const db = await freshDb();
    try {
      const payload = JSON.stringify({ databaseId: DB_ID });
      await db.query(
        `INSERT INTO jobs (kind, payload, status, locked_by, locked_at)
         VALUES ('backup', $1::text::jsonb, 'running', 'w1', now())`,
        [payload],
      );
      await expect(
        db.query(
          `INSERT INTO jobs (kind, payload, status, locked_by, locked_at)
           VALUES ('backup', $1::text::jsonb, 'running', 'w2', now())`,
          [payload],
        ),
      ).rejects.toThrow();
    } finally {
      await db.close();
    }
  });

  test("migration is idempotent and recorded once", async () => {
    const url = TEST_URL as string;
    const again = await runMigrations(url);
    expect(again.applied).toEqual([]);
    expect(again.skipped).toContain("0001_init.sql");
  });
});
