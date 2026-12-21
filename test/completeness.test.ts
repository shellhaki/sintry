import { describe, expect, test } from "bun:test";
import { parseConnectionString } from "../src/connection.ts";
import { parseEnv } from "../src/env.ts";
import { isPrivateOrReservedHost, validateHttpUrlTarget } from "../src/ssrf.ts";
import { decodeCursor, encodeCursor } from "../src/pagination.ts";
import { complete, enqueueIfAbsent, fail, heartbeat } from "../src/queue/index.ts";
import { decryptBackupBytes } from "../src/decrypt-backup.ts";
import {
  createEncryptStream,
  generateDataKey,
  wrapDataKey,
} from "../src/crypto/index.ts";
import type { Db } from "../src/contracts.ts";

const MASTER_KEY = Buffer.from(new Uint8Array(32).fill(9)).toString("base64");
const BASE_ENV = {
  DATABASE_URL: "postgres://u:p@db.example.com:5432/app?sslmode=require",
  DATABASE_URL_DIRECT: "postgres://u:p@db.example.com:5432/app?sslmode=require",
  SINTRY_MASTER_KEY: MASTER_KEY,
  SESSION_SECRET: "x".repeat(40),
};

describe("SSRF host classification", () => {
  test("blocks private, loopback, link-local, metadata and reserved hosts", () => {
    for (const host of [
      "localhost", "foo.localhost", "db.internal", "metadata.google.internal",
      "127.0.0.1", "127.5.0.9", "10.0.0.5", "172.16.1.1", "172.31.255.255",
      "192.168.1.10", "169.254.169.254", "0.0.0.0", "100.64.1.1",
      "198.18.0.1", "224.0.0.1", "255.255.255.255", "::1", "fe80::1",
      "fd00::1", "fc12:3456::1", "::", "::ffff:127.0.0.1", "::ffff:10.0.0.1",
      "printer.local", "host.docker.internal",
    ]) {
      expect(isPrivateOrReservedHost(host)).toBe(true);
    }
    for (const host of ["db.example.com", "8.8.8.8", "172.32.0.1", "2606:4700:4700::1111"]) {
      expect(isPrivateOrReservedHost(host)).toBe(false);
    }
  });

  test("validateHttpUrlTarget enforces https and public hosts unless allowed", () => {
    expect(() => validateHttpUrlTarget("https://169.254.169.254/latest", {})).toThrow();
    expect(() => validateHttpUrlTarget("http://hooks.example.com/x", { requireHttps: true })).toThrow();
    expect(() => validateHttpUrlTarget("https://user:pass@hooks.example.com/x", {})).toThrow();
    expect(validateHttpUrlTarget("https://hooks.example.com/x", {}).hostname).toBe("hooks.example.com");
    expect(
      validateHttpUrlTarget("http://127.0.0.1:9000/bucket", { allowPrivateHosts: true }).hostname,
    ).toBe("127.0.0.1");
  });
});

describe("connection string strict mode", () => {
  const strict = { enforce: true, allowPrivateHosts: false };
  test("rejects private hosts, weak sslmode and unknown params", () => {
    expect(() => parseConnectionString("postgres://u:p@127.0.0.1:5432/db?sslmode=require", strict)).toThrow();
    expect(() => parseConnectionString("postgres://u:p@db.example.com/db", strict)).toThrow(/sslmode/);
    expect(() => parseConnectionString("postgres://u:p@db.example.com/db?sslmode=disable", strict)).toThrow(/sslmode/);
    expect(() => parseConnectionString("postgres://u:p@db.example.com/db?sslmode=prefer", strict)).toThrow(/sslmode/);
    expect(() => parseConnectionString("postgres://u:p@db.example.com/db?sslmode=require&host=127.0.0.1", strict)).toThrow();
    expect(() => parseConnectionString("postgres://u:p@db.example.com/db?sslmode=require&sslcert=/etc/passwd", strict)).toThrow();
    expect(parseConnectionString("postgres://u:p@db.example.com/db?sslmode=verify-full", strict).host)
      .toBe("db.example.com");
  });
  test("allow-private flag permits seeded preview hosts without sslmode", () => {
    const parsed = parseConnectionString("postgres://u:p@172.20.0.5:5432/db", {
      enforce: true, allowPrivateHosts: true,
    });
    expect(parsed.host).toBe("172.20.0.5");
  });
});

describe("env validation", () => {
  test("SESSION_SECRET must be at least 32 chars", () => {
    expect(() => parseEnv({ ...BASE_ENV, SESSION_SECRET: "short" })).toThrow(/SESSION_SECRET/);
  });
  test("partial storage / email config and bad URLs are named", () => {
    expect(() => parseEnv({ ...BASE_ENV, STORAGE_BUCKET: "b" })).toThrow(/STORAGE_/);
    expect(() => parseEnv({ ...BASE_ENV, EMAIL_PROVIDER_API_KEY: "k" })).toThrow(/ALERT_FROM_EMAIL/);
    expect(() => parseEnv({ ...BASE_ENV, APP_URL: "not a url" })).toThrow(/APP_URL/);
    expect(() => parseEnv({ ...BASE_ENV, DATABASE_URL: "https://example.com" })).toThrow(/DATABASE_URL/);
  });
  test("SINTRY_ALLOW_PRIVATE_HOSTS parses 1/true only", () => {
    expect(parseEnv(BASE_ENV).SINTRY_ALLOW_PRIVATE_HOSTS).toBe(false);
    expect(parseEnv({ ...BASE_ENV, SINTRY_ALLOW_PRIVATE_HOSTS: "1" }).SINTRY_ALLOW_PRIVATE_HOSTS).toBe(true);
    expect(parseEnv({ ...BASE_ENV, SINTRY_ALLOW_PRIVATE_HOSTS: "true" }).SINTRY_ALLOW_PRIVATE_HOSTS).toBe(true);
    expect(() => parseEnv({ ...BASE_ENV, SINTRY_ALLOW_PRIVATE_HOSTS: "yes" })).toThrow();
  });
});

describe("cursor pagination", () => {
  test("round-trips and rejects garbage", () => {
    const cursor = encodeCursor("2026-12-21T00:00:00.000Z", "abc-id");
    expect(decodeCursor(cursor)).toEqual({ createdAt: "2026-12-21T00:00:00.000Z", id: "abc-id" });
    expect(() => decodeCursor("!!!not-a-cursor")).toThrow();
    expect(() => decodeCursor(Buffer.from("{}").toString("base64url"))).toThrow();
  });
});

class RecordingDb implements Db {
  queries: { text: string; params: unknown[] }[] = [];
  constructor(private responder: (text: string, params: unknown[]) => Record<string, unknown>[]) {}
  async query<R extends Record<string, unknown>>(text: string, params: unknown[] = []): Promise<R[]> {
    this.queries.push({ text, params });
    return this.responder(text, params) as R[];
  }
}

describe("queue lease + dedupe", () => {
  test("heartbeat and complete/fail are scoped to the lock owner", async () => {
    const db = new RecordingDb(() => [{ id: "job-1", status: "failed", attempts: 1 }]);
    await heartbeat(db, "job-1", "worker-a");
    expect(db.queries[0]?.text).toContain("locked_by = $2");
    expect(db.queries[0]?.text).toContain("locked_at = now()");
    await complete(db, "job-1", "worker-a");
    expect(db.queries[1]?.text).toContain("locked_by = $2");
    await fail(db, "job-1", "boom", { workerId: "worker-a", permanent: true });
    expect(db.queries[2]?.text).toContain("locked_by");
    expect(db.queries[2]?.params).toContain(true);
  });

  test("enqueueIfAbsent returns the existing active job instead of duplicating", async () => {
    const existingId = "11111111-1111-4111-8111-111111111111";
    const db = new RecordingDb((text) =>
      text.includes("SELECT id FROM jobs") ? [{ id: existingId }] : [{ id: "new" }],
    );
    const result = await enqueueIfAbsent(db, "backup", {
      databaseId: "22222222-2222-4222-8222-222222222222",
    });
    expect(result).toEqual({ jobId: existingId, deduped: true });
    expect(db.queries.some((q) => q.text.includes("INSERT INTO jobs"))).toBe(false);
  });
});

describe("decrypt exit tool core", () => {
  test("decrypts a gzip+encrypted backup with manifest + master key", async () => {
    const plain = new TextEncoder().encode("PGDMP-fake-dump-bytes");
    const dataKey = generateDataKey();
    const wrappedDataKey = await wrapDataKey(MASTER_KEY, dataKey);
    const gzipped = await new Response(
      new Blob([plain]).stream().pipeThrough(
        new CompressionStream("gzip") as unknown as TransformStream<Uint8Array, Uint8Array>,
      ),
    ).arrayBuffer();
    const encrypted = await new Response(
      new Blob([gzipped]).stream().pipeThrough(createEncryptStream(dataKey)),
    ).arrayBuffer();
    const sha = Buffer.from(
      await crypto.subtle.digest("SHA-256", new Uint8Array(encrypted)),
    ).toString("hex");
    const manifest = {
      backupId: "11111111-1111-4111-8111-111111111111",
      databaseId: "22222222-2222-4222-8222-222222222222",
      startedAt: "2026-12-21T00:00:00.000Z",
      finishedAt: "2026-12-21T00:01:00.000Z",
      sizeBytes: encrypted.byteLength,
      sha256: sha,
      objectKey: "orgs/x/backup.dump.gz.enc",
      postgresVersion: "16.4",
      schemaFingerprint: { tables: 1, indexes: 1, sequences: 1 },
      durationMs: 1000,
      wrappedDataKey,
    };
    const out = await decryptBackupBytes(manifest, new Uint8Array(encrypted), MASTER_KEY);
    expect(new TextDecoder().decode(out)).toBe("PGDMP-fake-dump-bytes");
  });
});
