import { beforeAll, describe, expect, test } from "bun:test";
import { createHash, createHmac } from "node:crypto";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Db, Job } from "../src/contracts.ts";
import { encryptString } from "../src/crypto/index.ts";
import { parseEnv, type Env } from "../src/env.ts";
import { dispatchAlert } from "../src/worker/alerts.ts";
import { runBackupJob } from "../src/worker/backup.ts";
import { processJob, runWorkerOnce } from "../src/worker/main.ts";
import { runPruneJob } from "../src/worker/prune.ts";
import { runRestoreJob } from "../src/worker/restore.ts";
import {
  defaultSpawn,
  type SpawnFn,
  type StorageLike,
  type WorkerDeps,
} from "../src/worker/shared.ts";
import { runVerifyJob } from "../src/worker/verify.ts";

/**
 * Worker tests: fake Db (pattern-matched canned rows), fake pg_dump /
 * pg_restore shell scripts spawned as real processes, in-memory storage,
 * and the REAL crypto module, queue enqueue, and retention selection.
 */

const ORG_ID = "11111111-1111-4111-8111-111111111111";
const DB_ID = "22222222-2222-4222-8222-222222222222";
const USER_ID = "33333333-3333-4333-8333-333333333333";
const MASTER_KEY = Buffer.from(new Uint8Array(32).fill(7)).toString("base64");
const PASSWORD = "s3cret-pw";
const CONNECTION_STRING =
  `postgres://sintry_backup:${PASSWORD}@db.example.com:5432/app?sslmode=require`;
const DUMP_BYTES = "FAKE-DUMP-BYTES-0123456789";
const FINGERPRINT = { tables: 3, indexes: 5, sequences: 2, estimatedRows: 1000 };

const TMP_DIR = join(process.cwd(), ".hstack/work/tmp", `worker-test-${process.pid}`);
const CAPTURE_FILE = join(TMP_DIR, "restore-capture.bin");
let dumpScript = "";
let restoreScript = "";
let failingDumpScript = "";

beforeAll(async () => {
  await mkdir(TMP_DIR, { recursive: true });
  dumpScript = join(TMP_DIR, "pg_dump");
  restoreScript = join(TMP_DIR, "pg_restore");
  failingDumpScript = join(TMP_DIR, "pg_dump_fail");
  await writeFile(
    dumpScript,
    [
      "#!/bin/sh",
      'if [ -z "$PGPASSWORD" ]; then echo "no password env" >&2; exit 3; fi',
      'case "$*" in *"$PGPASSWORD"*) echo "password leaked in argv" >&2; exit 4;; esac',
      `printf '${DUMP_BYTES}'`,
      "",
    ].join("\n"),
  );
  await writeFile(
    restoreScript,
    ["#!/bin/sh", `cat > '${CAPTURE_FILE}'`, "exit 0", ""].join("\n"),
  );
  await writeFile(
    failingDumpScript,
    [
      "#!/bin/sh",
      `echo "connection to ${CONNECTION_STRING} failed" >&2`,
      "exit 1",
      "",
    ].join("\n"),
  );
  await chmod(dumpScript, 0o755);
  await chmod(restoreScript, 0o755);
  await chmod(failingDumpScript, 0o755);
});

/** SpawnFn that maps pg_dump/pg_restore to the fake scripts, real processes. */
function scriptSpawn(dump: string = dumpScript): SpawnFn {
  return (cmd, opts) => {
    const [bin, ...rest] = cmd;
    const script = bin === "pg_dump" ? dump : restoreScript;
    return defaultSpawn([script, ...rest], opts);
  };
}

class MemoryStorage implements StorageLike {
  objects = new Map<string, Uint8Array>();
  deleted: string[] = [];

  async putObject(
    key: string,
    body: Uint8Array | ReadableStream<Uint8Array>,
  ): Promise<{ etag?: string }> {
    if (body instanceof Uint8Array) {
      this.objects.set(key, body);
    } else {
      const chunks: Uint8Array[] = [];
      const reader = body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
      }
      const total = chunks.reduce((n, c) => n + c.byteLength, 0);
      const all = new Uint8Array(total);
      let offset = 0;
      for (const c of chunks) {
        all.set(c, offset);
        offset += c.byteLength;
      }
      this.objects.set(key, all);
    }
    return { etag: "test-etag" };
  }

  async getObject(key: string): Promise<ReadableStream<Uint8Array>> {
    const bytes = this.objects.get(key);
    if (!bytes) throw new Error(`NoSuchKey: ${key}`);
    return new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    });
  }

  async deleteObject(key: string): Promise<void> {
    this.deleted.push(key);
    this.objects.delete(key);
  }
}

type Row = Record<string, unknown>;

class FakeDb implements Db {
  queries: { text: string; params: unknown[] }[] = [];
  database: Row | null = null;
  backups = new Map<string, Row>();
  verifications: Row[] = [];
  alerts: Row[] = [];
  webhooks: Row[] = [];
  users: Row[] = [];
  jobs: unknown[][] = [];
  audits: unknown[][] = [];
  verificationMode = "every";
  retention: unknown = { keepAllHours: 24, dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 6 };
  passedVerificationToday = false;
  previousSize: number | null = null;
  pruneRows: Row[] = [];
  claimJob: Row | null = null;
  completedJobs: string[] = [];
  failWillRetry = false;
  failJobInsert = false;

  async query<R extends Record<string, unknown>>(
    text: string,
    params: unknown[] = [],
  ): Promise<R[]> {
    this.queries.push({ text, params });
    const rows = this.handle(text, params);
    return rows as unknown as R[];
  }

  private handle(text: string, p: unknown[]): Row[] {
    const sql = text.replace(/\s+/g, " ");
    if (sql.includes("AS verified")) return this.pruneRows;
    if (sql.includes("FROM databases WHERE id")) {
      return this.database ? [this.database] : [];
    }
    if (sql.includes("FROM storage_targets")) return [];
    if (sql.includes("INSERT INTO backups")) {
      const id = crypto.randomUUID();
      this.backups.set(id, {
        id,
        org_id: p[0],
        database_id: p[1],
        storage_target_id: p[2],
        status: "running",
        started_at: p[3],
        finished_at: null,
        size_bytes: null,
        sha256: null,
        object_key: null,
        manifest: null,
        wrapped_data_key: null,
        error: null,
        created_at: p[3],
      });
      return [{ id }];
    }
    if (sql.includes("SELECT size_bytes FROM backups")) {
      return this.previousSize === null ? [] : [{ size_bytes: this.previousSize }];
    }
    if (sql.includes("UPDATE backups") && sql.includes("'pruned'")) {
      const row = this.pruneRows.find((r) => r.id === p[0]);
      if (row) row.status = "pruned";
      return [];
    }
    if (sql.includes("UPDATE backups") && sql.includes("'succeeded'")) {
      const row = this.backups.get(String(p[0]));
      if (row) {
        row.status = "succeeded";
        row.finished_at = p[1];
        row.size_bytes = p[2];
        row.sha256 = p[3];
        row.object_key = p[4];
        row.manifest = JSON.parse(String(p[7]));
        row.wrapped_data_key = p[8];
      }
      return [];
    }
    if (sql.includes("UPDATE backups") && sql.includes("'failed'")) {
      const row = this.backups.get(String(p[0]));
      if (row) {
        row.status = "failed";
        row.finished_at = p[1];
        row.error = p[2];
      }
      return [];
    }
    if (sql.includes("UPDATE databases")) return [];
    if (sql.includes("FROM policies")) {
      return [{ verification_mode: this.verificationMode, retention: this.retention }];
    }
    if (sql.includes("FROM verifications v")) {
      return this.passedVerificationToday ? [{ id: crypto.randomUUID() }] : [];
    }
    if (sql.includes("INSERT INTO jobs")) {
      if (this.failJobInsert) throw new Error("enqueue exploded");
      this.jobs.push(p);
      return [{ id: crypto.randomUUID() }];
    }
    if (sql.includes("SELECT id FROM jobs")) return [];
    if (sql.includes("SELECT database_id, org_id FROM backups")) {
      const row = this.backups.get(String(p[0]));
      return row ? [{ database_id: row.database_id, org_id: row.org_id }] : [];
    }
    if (sql.includes("FROM backups b")) {
      const row = this.backups.get(String(p[0]));
      return row ? [{ ...row }] : [];
    }
    if (sql.includes("INSERT INTO verifications")) {
      const id = crypto.randomUUID();
      this.verifications.push({
        id,
        org_id: p[0],
        backup_id: p[1],
        database_id: p[2],
        status: "running",
        check_results: null,
        error: null,
      });
      return [{ id }];
    }
    if (sql.includes("UPDATE verifications")) {
      const row = this.verifications.find((v) => v.id === p[0]);
      if (row) {
        row.status = p[1];
        row.check_results = JSON.parse(String(p[4]));
        row.error = p[5];
      }
      return [];
    }
    if (sql.includes("FROM alerts")) {
      return this.alerts.filter(
        (a) => a.database_id === p[0] && a.rule === p[1] &&
          (a.status === "open" || a.status === "acknowledged"),
      );
    }
    if (sql.includes("UPDATE alerts") && sql.includes("channels_notified")) {
      const row = this.alerts.find((a) => a.id === p[0]);
      if (row) row.channels_notified = JSON.parse(String(p[1]));
      return [];
    }
    if (sql.includes("UPDATE webhooks")) {
      const row = this.webhooks.find((w) => w.id === p[0]);
      if (row) { row.last_delivered_at = p[1]; row.last_error = p[2]; }
      return [];
    }
    if (sql.includes("INSERT INTO alerts")) {
      const id = crypto.randomUUID();
      this.alerts.push({
        id,
        org_id: p[0],
        database_id: p[1],
        rule: p[2],
        status: "open",
        message: p[3],
        channels_notified: JSON.parse(String(p[5])),
      });
      return [{ id }];
    }
    if (sql.includes("UPDATE alerts")) {
      const matched = this.alerts.filter(
        (a) => a.database_id === p[0] && a.rule === p[1] &&
          (a.status === "open" || a.status === "acknowledged"),
      );
      for (const a of matched) a.status = "resolved";
      return matched.map((a) => ({ ...a }));
    }
    if (sql.includes("FROM webhooks")) return this.webhooks;
    if (sql.includes("FROM users")) return this.users;
    if (sql.includes("INSERT INTO audit_events")) {
      this.audits.push(p);
      return [];
    }
    if (sql.includes("locked_at <")) return []; // reclaimStale
    if (sql.includes("UPDATE jobs") && sql.includes("attempts = attempts + 1")) {
      const job = this.claimJob;
      this.claimJob = null;
      return job ? [job] : [];
    }
    if (sql.includes("UPDATE jobs") && sql.includes("'succeeded'")) {
      this.completedJobs.push(String(p[0]));
      return [{ id: p[0] }];
    }
    if (sql.includes("UPDATE jobs")) {
      return [{ status: this.failWillRetry ? "queued" : "failed", attempts: 5 }];
    }
    throw new Error(`FakeDb: unhandled query: ${sql}`);
  }
}

function testEnv(extra: Record<string, string> = {}): Env {
  return parseEnv({
    DATABASE_URL: "postgres://control.example.com/sintry",
    DATABASE_URL_DIRECT: "postgres://control.example.com/sintry",
    SINTRY_MASTER_KEY: MASTER_KEY,
    SESSION_SECRET: "test-session-secret-at-least-32-chars",
    SCRATCH_DATABASE_URL: `postgres://scratch:${PASSWORD}@scratch.example.com:5432/scratch`,
    ...extra,
  });
}

interface Harness {
  deps: WorkerDeps;
  db: FakeDb;
  storage: MemoryStorage;
  resetCalls: string[];
}

async function makeHarness(
  overrides: Partial<WorkerDeps> = {},
  env: Env = testEnv(),
): Promise<Harness> {
  const db = new FakeDb();
  db.database = {
    id: DB_ID,
    org_id: ORG_ID,
    name: "app-db",
    provider: "neon",
    connection_string_encrypted: await encryptString(MASTER_KEY, CONNECTION_STRING),
    postgres_version: null,
    interval_minutes: 1440,
    status: "watching",
    storage_target_id: null,
    last_backup_at: null,
    last_dump_duration_ms: null,
    measured_size_bytes: null,
  };
  const storage = new MemoryStorage();
  const resetCalls: string[] = [];
  const deps: WorkerDeps = {
    db,
    env,
    storageFor: () => storage,
    spawnFn: scriptSpawn(),
    probeSource: async () => ({ postgresVersion: "16.4", fingerprint: FINGERPRINT }),
    probeScratch: async () => FINGERPRINT,
    resetScratch: async (conn) => {
      resetCalls.push(conn);
    },
    ...overrides,
  };
  return { deps, db, storage, resetCalls };
}

function job(kind: Job["kind"], payload: Job["payload"]): Job {
  return { id: crypto.randomUUID(), kind, payload, attempts: 1, maxAttempts: 5 };
}

describe("backup job", () => {
  test("streams pg_dump through gzip+encryption into storage and enqueues verify", async () => {
    const { deps, db, storage } = await makeHarness();
    const result = await runBackupJob(deps, job("backup", { databaseId: DB_ID }));

    const expectedKey = `orgs/${ORG_ID}/databases/${DB_ID}/${result.backupId}.dump.gz.enc`;
    expect(result.manifest.objectKey).toBe(expectedKey);
    expect(result.manifest.postgresVersion).toBe("16.4");
    expect(result.manifest.schemaFingerprint).toEqual(FINGERPRINT);
    expect(result.verifyEnqueued).toBe(true);

    const stored = storage.objects.get(expectedKey);
    expect(stored).toBeDefined();
    // Encrypted at rest: plaintext dump bytes must not appear in the object.
    expect(Buffer.from(stored!).includes(DUMP_BYTES)).toBe(false);
    expect(result.manifest.sizeBytes).toBe(stored!.byteLength);
    expect(result.manifest.sha256).toBe(
      createHash("sha256").update(stored!).digest("hex"),
    );

    const row = db.backups.get(result.backupId);
    expect(row?.status).toBe("succeeded");
    expect(row?.object_key).toBe(expectedKey);
    expect((row?.manifest as { sha256: string }).sha256).toBe(result.manifest.sha256);

    expect(db.jobs.length).toBe(1);
    expect(db.jobs[0]?.[0]).toBe("verify");
    expect(JSON.parse(String(db.jobs[0]?.[1]))).toEqual({
      backupId: result.backupId,
      databaseId: DB_ID,
    });
  });

  test("sampled verification is skipped when a verification already passed today", async () => {
    const { deps, db } = await makeHarness();
    db.verificationMode = "sampled";
    db.passedVerificationToday = true;
    const result = await runBackupJob(deps, job("backup", { databaseId: DB_ID }));
    expect(result.verifyEnqueued).toBe(false);
    expect(db.jobs.length).toBe(0);
  });

  test("sampled verification still runs when none passed today", async () => {
    const { deps, db } = await makeHarness();
    db.verificationMode = "sampled";
    db.passedVerificationToday = false;
    const result = await runBackupJob(deps, job("backup", { databaseId: DB_ID }));
    expect(result.verifyEnqueued).toBe(true);
    expect(db.jobs.length).toBe(1);
  });

  test("pg_dump failure marks the backup failed with a sanitised error", async () => {
    const { deps, db } = await makeHarness({ spawnFn: scriptSpawn(failingDumpScript) });
    await expect(
      runBackupJob(deps, job("backup", { databaseId: DB_ID })),
    ).rejects.toThrow("pg_dump exited 1");
    const rows = [...db.backups.values()];
    expect(rows.length).toBe(1);
    expect(rows[0]?.status).toBe("failed");
    const error = String(rows[0]?.error);
    expect(error).not.toContain(PASSWORD);
    expect(error).not.toContain("postgres://");
  });

  test("size anomaly alert opens when the backup shrinks by more than half", async () => {
    const { deps, db } = await makeHarness();
    db.previousSize = 10_000_000;
    await runBackupJob(deps, job("backup", { databaseId: DB_ID }));
    const open = db.alerts.filter((a) => a.status === "open");
    expect(open.length).toBe(1);
    expect(open[0]?.rule).toBe("size_anomaly");
  });
});

describe("verify job", () => {
  test("restores the backup into scratch and passes matching checks", async () => {
    const { deps, db, resetCalls } = await makeHarness();
    const backup = await runBackupJob(deps, job("backup", { databaseId: DB_ID }));
    const result = await runVerifyJob(deps, job("verify", { backupId: backup.backupId }));

    expect(result.passed).toBe(true);
    expect(db.verifications[0]?.status).toBe("passed");
    expect(resetCalls.length).toBe(1);
    // Decrypt + gunzip round-trip: pg_restore received the original dump bytes.
    expect(await readFile(CAPTURE_FILE, "utf8")).toBe(DUMP_BYTES);
    const checks = db.verifications[0]?.check_results as Record<
      string,
      { passed: boolean }
    >;
    expect(checks.sha256?.passed).toBe(true);
    expect(checks.objectCounts?.passed).toBe(true);
    expect(checks.rowEstimate?.passed).toBe(true);
  });

  test("fails and alerts when restored object counts differ from the fingerprint", async () => {
    const { deps, db } = await makeHarness({
      probeScratch: async () => ({ ...FINGERPRINT, tables: 99 }),
    });
    const backup = await runBackupJob(deps, job("backup", { databaseId: DB_ID }));
    await expect(
      runVerifyJob(deps, job("verify", { backupId: backup.backupId })),
    ).rejects.toThrow("failed its checks");
    expect(db.verifications[0]?.status).toBe("failed");
    const checks = db.verifications[0]?.check_results as Record<
      string,
      { passed: boolean }
    >;
    expect(checks.objectCounts?.passed).toBe(false);
    const open = db.alerts.filter((a) => a.status === "open");
    expect(open.length).toBe(1);
    expect(open[0]?.rule).toBe("verification_failed");
  });

  test("fails clearly without SCRATCH_DATABASE_URL and does not alert the customer", async () => {
    const env = testEnv();
    delete env.SCRATCH_DATABASE_URL;
    const { deps, db } = await makeHarness({}, env);
    const backup = await runBackupJob(deps, job("backup", { databaseId: DB_ID }));
    await expect(
      runVerifyJob(deps, job("verify", { backupId: backup.backupId })),
    ).rejects.toThrow("SCRATCH_DATABASE_URL is not set");
    expect(db.verifications[0]?.status).toBe("failed");
    expect(db.alerts.length).toBe(0);
  });
});

describe("restore job", () => {
  test("restores into the target and writes an audit event", async () => {
    const { deps, db } = await makeHarness();
    const backup = await runBackupJob(deps, job("backup", { databaseId: DB_ID }));
    const targetEncrypted = await encryptString(
      MASTER_KEY,
      `postgres://restore_user:${PASSWORD}@target.example.com:5432/restored?sslmode=require`,
    );
    const result = await runRestoreJob(
      deps,
      job("restore", {
        backupId: backup.backupId,
        targetConnectionStringEncrypted: targetEncrypted,
        requestedBy: USER_ID,
      }),
    );
    expect(result.restored).toBe(true);
    expect(await readFile(CAPTURE_FILE, "utf8")).toBe(DUMP_BYTES);
    expect(db.audits.length).toBe(1);
    expect(db.audits[0]?.[1]).toBe(USER_ID);
    expect(db.audits[0]?.[3]).toBe(backup.backupId);
  });
});

describe("prune job", () => {
  test("deletes out-of-retention objects, keeps the newest verified backup", async () => {
    const now = new Date("2026-12-21T12:00:00Z");
    const { deps, db, storage } = await makeHarness({ now: () => now });
    const recent = crypto.randomUUID();
    const oldVerified = crypto.randomUUID();
    const oldA = crypto.randomUUID();
    const oldB = crypto.randomUUID();
    db.pruneRows = [
      { id: recent, created_at: new Date("2026-12-21T11:00:00Z"), status: "succeeded", object_key: "k/recent", verified: false },
      { id: oldVerified, created_at: new Date("2025-01-01T00:00:00Z"), status: "succeeded", object_key: "k/old-verified", verified: true },
      { id: oldA, created_at: new Date("2025-01-02T00:00:00Z"), status: "succeeded", object_key: "k/old-a", verified: false },
      { id: oldB, created_at: new Date("2024-06-01T00:00:00Z"), status: "succeeded", object_key: "k/old-b", verified: false },
    ];
    for (const key of ["k/recent", "k/old-verified", "k/old-a", "k/old-b"]) {
      storage.objects.set(key, new Uint8Array([1, 2, 3]));
    }
    const result = await runPruneJob(deps, job("prune", { databaseId: DB_ID }));
    expect(result.prunedBackupIds).toEqual([oldB, oldA]); // oldest first
    expect([...storage.objects.keys()].sort()).toEqual(["k/old-verified", "k/recent"]);
    const statusById = new Map(db.pruneRows.map((r) => [r.id, r.status]));
    expect(statusById.get(oldA)).toBe("pruned");
    expect(statusById.get(oldVerified)).toBe("succeeded");
  });
});

describe("alerts", () => {
  test("webhook payload is HMAC-signed and open alerts are deduped", async () => {
    const { deps, db } = await makeHarness();
    const secret = "whsec-test-secret";
    db.webhooks = [
      {
        id: crypto.randomUUID(),
        url: "https://hooks.example.com/sintry",
        secret_encrypted: await encryptString(MASTER_KEY, secret),
      },
    ];
    const sent: { url: string; headers: Record<string, string>; body: string }[] = [];
    const fetchFn = async (
      url: string,
      init: { method: string; headers: Record<string, string>; body: string },
    ) => {
      sent.push({ url, headers: init.headers, body: init.body });
      return { ok: true, status: 200 };
    };
    const alert = {
      databaseId: DB_ID,
      orgId: ORG_ID,
      rule: "backup_failed",
      message: "Backup failed after retries.",
    };
    const first = await dispatchAlert(db, deps.env, alert, fetchFn);
    expect(first.created).toBe(true);
    expect(first.webhookDeliveries).toBe(1);
    expect(sent.length).toBe(1);
    const expected = createHmac("sha256", secret).update(sent[0]!.body).digest("hex");
    expect(sent[0]?.headers["x-sintry-signature"]).toBe(expected);
    expect(JSON.parse(sent[0]!.body).alert.rule).toBe("backup_failed");

    const second = await dispatchAlert(db, deps.env, alert, fetchFn);
    expect(second.created).toBe(false);
    expect(second.alertId).toBe(first.alertId);
    expect(sent.length).toBe(1); // not re-sent
  });
});

describe("worker loop plumbing", () => {
  test("runWorkerOnce claims, processes and completes one job", async () => {
    const { deps, db } = await makeHarness();
    const jobId = crypto.randomUUID();
    db.claimJob = {
      id: jobId,
      kind: "prune",
      payload: { databaseId: DB_ID },
      attempts: 1,
      max_attempts: 5,
    };
    const result = await runWorkerOnce(deps, "worker-test");
    expect(result?.succeeded).toBe(true);
    expect(db.completedJobs).toEqual([jobId]);
  });

  test("exhausted backup job opens a backup_failed alert", async () => {
    const { deps, db } = await makeHarness({
      probeSource: async () => {
        throw new Error("connection refused");
      },
    });
    db.failWillRetry = false;
    const succeeded = await processJob(deps, {
      id: crypto.randomUUID(),
      kind: "backup",
      payload: { databaseId: DB_ID },
      attempts: 5,
      maxAttempts: 5,
    });
    expect(succeeded).toBe(false);
    const open = db.alerts.filter((a) => a.status === "open");
    expect(open.length).toBe(1);
    expect(open[0]?.rule).toBe("backup_failed");
  });
});

describe("completeness: worker", () => {
  test("backup writes a manifest sidecar next to the object", async () => {
    const { deps, storage } = await makeHarness();
    const result = await runBackupJob(deps, job("backup", { databaseId: DB_ID }));
    const sidecar = storage.objects.get(`${result.manifest.objectKey}.manifest.json`);
    expect(sidecar).toBeDefined();
    const parsed = JSON.parse(new TextDecoder().decode(sidecar)) as {
      wrappedDataKey: string; objectKey: string;
    };
    expect(parsed.wrappedDataKey).toBe(result.manifest.wrappedDataKey);
    expect(parsed.objectKey).toBe(result.manifest.objectKey);
  });

  test("post-success verify enqueue failure does not flip the backup to failed", async () => {
    const { deps, db } = await makeHarness();
    db.failJobInsert = true;
    const result = await runBackupJob(deps, job("backup", { databaseId: DB_ID }));
    expect(result.verifyEnqueued).toBe(false);
    expect(db.backups.get(result.backupId)?.status).toBe("succeeded");
  });

  test("verify refuses when scratch matches the customer database", async () => {
    const env = testEnv({
      SCRATCH_DATABASE_URL: "postgres://u:p@db.example.com:5432/app?sslmode=require",
    });
    const { deps, db, resetCalls } = await makeHarness({}, env);
    const backup = await runBackupJob(deps, job("backup", { databaseId: DB_ID }));
    await expect(
      runVerifyJob(deps, job("verify", { backupId: backup.backupId })),
    ).rejects.toThrow(/scratch/i);
    expect(resetCalls).toHaveLength(0);
    expect(db.verifications[0]?.status).toBe("failed");
  });

  test("alert channels reflect actual delivery; webhook rows updated; events filter honored", async () => {
    const { deps, db } = await makeHarness();
    const secret = "whsec-test-secret";
    const hookId = crypto.randomUUID();
    db.webhooks = [
      {
        id: hookId,
        url: "https://hooks.example.com/sintry",
        secret_encrypted: await encryptString(MASTER_KEY, secret),
        events: ["alert.resolved"],
      },
    ];
    let calls = 0;
    const fetchFn = async () => {
      calls++;
      return { ok: false, status: 500 };
    };
    const summary = await dispatchAlert(
      db, deps.env,
      { databaseId: DB_ID, orgId: ORG_ID, rule: "backup_failed", message: "x" },
      fetchFn,
    );
    // Filtered out for alert.opened: never called, channel not claimed.
    expect(calls).toBe(0);
    expect(summary.webhookDeliveries).toBe(0);
    expect(db.alerts[0]?.channels_notified).toEqual([]);
  });

  test("webhook delivery retries and records last_error", async () => {
    const { deps, db } = await makeHarness();
    const secret = "whsec-test-secret";
    const hookId = crypto.randomUUID();
    db.webhooks = [
      {
        id: hookId,
        url: "https://hooks.example.com/sintry",
        secret_encrypted: await encryptString(MASTER_KEY, secret),
        events: [],
      },
    ];
    let calls = 0;
    const headersSeen: Record<string, string>[] = [];
    const fetchFn = async (
      _url: string,
      init: { method: string; headers: Record<string, string>; body: string },
    ) => {
      calls++;
      headersSeen.push(init.headers);
      return { ok: false, status: 503 };
    };
    const summary = await dispatchAlert(
      db, deps.env,
      { databaseId: DB_ID, orgId: ORG_ID, rule: "backup_failed", message: "x" },
      fetchFn,
    );
    expect(calls).toBe(3);
    expect(summary.webhookDeliveries).toBe(0);
    expect(db.alerts[0]?.channels_notified).toEqual([]);
    expect(String(db.webhooks[0]?.last_error)).toContain("503");
    expect(headersSeen[0]?.["x-sintry-event-id"]).toBeTruthy();
    expect(headersSeen[0]?.["x-sintry-timestamp"]).toBeTruthy();
  });
});
