import { createHash } from "node:crypto";
import { SintryError, type Db, type SchemaFingerprint } from "../contracts.ts";
import { parseConnectionString } from "../connection.ts";
import { decryptString } from "../crypto/index.ts";
import type { Env } from "../env.ts";
import { S3Storage } from "../storage/index.ts";
import { validateHttpUrlTarget } from "../ssrf.ts";

/**
 * Shared worker plumbing: dependency shape, row types, pg_dump/pg_restore
 * process handling, and error sanitisation.
 *
 * Security rules enforced here (docs/spec/security.md):
 * - Connection strings are decomposed before spawning: host/port/user/db go in
 *   argv, the password only ever travels in the PGPASSWORD environment
 *   variable, so it cannot show up in a process listing.
 * - Spawned tools get a minimal environment (PATH/HOME/locale + PG* vars),
 *   never the worker's own secrets.
 * - Errors are sanitised before they are stored or logged: connection strings
 *   and passwords are stripped.
 */

/** Structural subset of S3Storage the worker needs; tests inject a stub. */
export interface StorageLike {
  putObject(
    key: string,
    body: Uint8Array | ReadableStream<Uint8Array>,
    contentType?: string,
  ): Promise<{ etag?: string }>;
  getObject(key: string): Promise<ReadableStream<Uint8Array>>;
  deleteObject(key: string): Promise<void>;
}

export interface StorageTargetRow extends Record<string, unknown> {
  id: string;
  org_id: string;
  kind: string;
  bucket: string | null;
  endpoint: string | null;
  region: string | null;
  prefix: string | null;
  credentials_encrypted: string | null;
  access_key_id_encrypted: string | null;
  secret_access_key_encrypted: string | null;
}

/**
 * Resolves the storage client for a database's storage target. `null` means
 * Sintry-managed storage from the environment. May be async because BYO
 * credentials are decrypted with the master key.
 */
export type StorageFor = (
  target: StorageTargetRow | null,
) => StorageLike | Promise<StorageLike>;

export interface SpawnedProcess {
  stdout: ReadableStream<Uint8Array>;
  stderr: ReadableStream<Uint8Array>;
  stdin: {
    write(chunk: Uint8Array): number | Promise<number>;
    end(): void | Promise<void>;
  };
  exited: Promise<number>;
  kill(): void;
}

export type SpawnFn = (
  cmd: string[],
  opts: { env: Record<string, string> },
) => SpawnedProcess;

/** Default spawn: Bun.spawn with piped stdio. Arguments are an array, never a shell string. */
export const defaultSpawn: SpawnFn = (cmd, opts) => {
  const proc = Bun.spawn(cmd, {
    env: opts.env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    stdout: proc.stdout,
    stderr: proc.stderr,
    stdin: {
      write: (chunk) => proc.stdin.write(chunk),
      end: () => {
        proc.stdin.end();
      },
    },
    exited: proc.exited,
    kill: () => {
      proc.kill();
    },
  };
};

export interface ProbeResult {
  postgresVersion: string;
  fingerprint: SchemaFingerprint;
}

/** Probes the customer database (version + schema fingerprint) before a dump. */
export type ProbeSource = (connectionString: string) => Promise<ProbeResult>;
/** Fingerprints the scratch database after a verification restore. */
export type ProbeScratch = (connectionString: string) => Promise<SchemaFingerprint>;
/** Empties the scratch database before a verification restore. */
export type ResetScratch = (connectionString: string) => Promise<void>;

export type FetchFn = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body: string;
    redirect?: "manual";
    signal?: AbortSignal;
  },
) => Promise<{ ok: boolean; status: number }>;

export interface WorkerDeps {
  db: Db;
  env: Env;
  storageFor: StorageFor;
  spawnFn?: SpawnFn | undefined;
  probeSource?: ProbeSource | undefined;
  probeScratch?: ProbeScratch | undefined;
  probeServerVersion?: ((connectionString: string) => Promise<string>) | undefined;
  resetScratch?: ResetScratch | undefined;
  fetchFn?: FetchFn | undefined;
  /** Injectable clock for tests. */
  now?: () => Date;
}

export function depsNow(deps: WorkerDeps): Date {
  return deps.now ? deps.now() : new Date();
}

export interface DatabaseRow extends Record<string, unknown> {
  id: string;
  org_id: string;
  name: string;
  provider: string;
  connection_string_encrypted: string;
  postgres_version: string | null;
  interval_minutes: number | string;
  status: string;
  storage_target_id: string | null;
  last_backup_at: Date | string | null;
  last_dump_duration_ms: number | string | null;
  measured_size_bytes: number | string | null;
}

export interface BackupRow extends Record<string, unknown> {
  id: string;
  database_id: string;
  status: string;
  started_at: Date | string | null;
  finished_at: Date | string | null;
  size_bytes: number | string | null;
  sha256: string | null;
  object_key: string | null;
  manifest: unknown;
  wrapped_data_key: string | null;
  error: string | null;
  created_at: Date | string | null;
  org_id: string;
  storage_target_id: string | null;
}

export function toNumber(value: number | string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

export function toDate(value: Date | string | null | undefined): Date | null {
  if (value === null || value === undefined) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

export async function loadDatabase(db: Db, databaseId: string): Promise<DatabaseRow> {
  const rows = await db.query<DatabaseRow>(
    `SELECT id, org_id, name, provider, connection_string_encrypted,
            postgres_version, interval_minutes, status, storage_target_id,
            last_backup_at, last_dump_duration_ms, measured_size_bytes
       FROM databases WHERE id = $1`,
    [databaseId],
  );
  const row = rows[0];
  if (!row) {
    throw new SintryError("database_not_found", `Database ${databaseId} does not exist.`, 404);
  }
  return row;
}

export async function loadStorageTarget(
  db: Db,
  storageTargetId: string | null | undefined,
): Promise<StorageTargetRow | null> {
  if (!storageTargetId) return null;
  const rows = await db.query<StorageTargetRow>(
    `SELECT id, org_id, kind, bucket, endpoint, region, prefix,
            credentials_encrypted, access_key_id_encrypted,
            secret_access_key_encrypted
       FROM storage_targets WHERE id = $1`,
    [storageTargetId],
  );
  const row = rows[0];
  if (!row) {
    throw new SintryError(
      "storage_target_not_found",
      `Storage target ${storageTargetId} does not exist.`,
      404,
    );
  }
  return row;
}

/** Loads a backup joined with its database's org and storage target. */
export async function loadBackup(db: Db, backupId: string): Promise<BackupRow> {
  const rows = await db.query<BackupRow>(
    `SELECT b.id, b.database_id, b.status, b.started_at, b.finished_at,
            b.size_bytes, b.sha256, b.object_key, b.manifest,
            b.wrapped_data_key, b.error, b.created_at, b.org_id AS org_id,
            COALESCE(b.storage_target_id, d.storage_target_id)
              AS storage_target_id
       FROM backups b
       JOIN databases d ON d.id = b.database_id
      WHERE b.id = $1`,
    [backupId],
  );
  const row = rows[0];
  if (!row) {
    throw new SintryError("backup_not_found", `Backup ${backupId} does not exist.`, 404);
  }
  return row;
}

/**
 * Default storageFor: BYO targets decrypt their own credentials; managed
 * targets (or no target) use the STORAGE_* environment configuration, with
 * the target row's bucket/endpoint taking precedence when present.
 */
export function defaultStorageFor(env: Env): StorageFor {
  return async (target) => {
    // Kind check: managed env credentials only ever go to the managed env
    // endpoint; BYO targets use only their own decrypted credentials and
    // endpoint. A null target is legacy managed storage.
    let bucket: string | undefined;
    let endpoint: string | undefined;
    let region: string | undefined;
    let accessKeyId: string | undefined;
    let secretAccessKey: string | undefined;
    if (!target || target.kind === "managed") {
      bucket = env.STORAGE_BUCKET;
      endpoint = env.STORAGE_ENDPOINT;
      region = env.STORAGE_REGION ?? target?.region ?? undefined;
      accessKeyId = env.STORAGE_ACCESS_KEY_ID;
      secretAccessKey = env.STORAGE_SECRET_ACCESS_KEY;
    } else {
      bucket = target.bucket ?? undefined;
      endpoint = target.endpoint ?? undefined;
      region = target.region ?? undefined;
      if (target.access_key_id_encrypted && target.secret_access_key_encrypted) {
        accessKeyId = await decryptString(env.SINTRY_MASTER_KEY, target.access_key_id_encrypted);
        secretAccessKey = await decryptString(
          env.SINTRY_MASTER_KEY,
          target.secret_access_key_encrypted,
        );
      } else if (target.credentials_encrypted) {
        const plain = await decryptString(env.SINTRY_MASTER_KEY, target.credentials_encrypted);
        let parsed: unknown;
        try {
          parsed = JSON.parse(plain);
        } catch {
          throw new SintryError(
            "storage_credentials_invalid",
            "Stored storage credentials could not be read. Re-enter the bucket credentials.",
            500,
          );
        }
        const creds = parsed as { accessKeyId?: unknown | undefined; secretAccessKey?: unknown };
        if (typeof creds.accessKeyId !== "string" || typeof creds.secretAccessKey !== "string") {
          throw new SintryError(
            "storage_credentials_invalid",
            "Stored storage credentials are incomplete. Re-enter the bucket credentials.",
            500,
          );
        }
        accessKeyId = creds.accessKeyId;
        secretAccessKey = creds.secretAccessKey;
      } else {
        throw new SintryError(
          "storage_credentials_invalid",
          "That bring-your-own storage target has no stored credentials. Re-enter the bucket credentials.",
          500,
        );
      }
    }
    if (!bucket || !endpoint || !accessKeyId || !secretAccessKey) {
      throw new SintryError(
        "storage_not_configured",
        "Backup storage is not configured for this database (missing bucket, endpoint or credentials).",
        500,
      );
    }
    validateHttpUrlTarget(endpoint, {
      allowPrivateHosts: env.SINTRY_ALLOW_PRIVATE_HOSTS,
      label: "Storage endpoint",
    });
    return new S3Storage({
      endpoint,
      bucket,
      accessKeyId,
      secretAccessKey,
      ...(region ? { region } : {}),
    });
  };
}

export interface PgConnectionParts {
  host: string;
  port: number;
  username: string;
  database: string;
  password: string;
  sslmode: string | null;
}

/**
 * Decomposes a connection string for pg_dump/pg_restore. Reuses the shared
 * parser for validation/provider detection; the password is extracted here
 * (the shared parser deliberately never returns it) and must only be placed
 * in the child process environment, never in argv or logs.
 */
export function pgConnectionParts(
  connectionString: string,
  opts?: { enforce?: boolean | undefined; allowPrivateHosts?: boolean },
): PgConnectionParts {
  const parsed = parseConnectionString(connectionString, opts ?? {});
  let password = "";
  try {
    password = decodeURIComponent(new URL(connectionString.trim()).password);
  } catch {
    password = "";
  }
  return {
    host: parsed.host,
    port: parsed.port,
    username: parsed.username,
    database: parsed.database,
    password,
    sslmode: parsed.sslmode,
  };
}

/** argv connection flags (no password) plus a minimal child environment. */
export function pgArgsAndEnv(parts: PgConnectionParts): {
  args: string[];
  env: Record<string, string>;
} {
  const args = [
    `--host=${parts.host}`,
    `--port=${parts.port}`,
    `--username=${parts.username}`,
    `--dbname=${parts.database}`,
    "--no-password",
  ];
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    PGCONNECT_TIMEOUT: "30",
  };
  if (process.env.HOME) env.HOME = process.env.HOME;
  if (process.env.LANG) env.LANG = process.env.LANG;
  if (parts.password) env.PGPASSWORD = parts.password;
  if (parts.sslmode) env.PGSSLMODE = parts.sslmode;
  return { args, env };
}

/**
 * Strips secrets from an error message before it is stored or logged:
 * any postgres:// URL, and each explicitly supplied secret value.
 */
export function sanitizeMessage(message: string, secrets: readonly string[] = []): string {
  let out = message.replace(/postgres(?:ql)?:\/\/[^\s'"]+/gi, "[redacted-connection-string]");
  for (const secret of secrets) {
    if (secret.length >= 4) out = out.split(secret).join("[redacted]");
  }
  return out.slice(0, 2000);
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Collects a stream's text, keeping only the last `maxBytes` (stderr tails). */
export async function collectStreamText(
  stream: ReadableStream<Uint8Array>,
  maxBytes = 8192,
): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
    if (text.length > maxBytes * 2) text = text.slice(-maxBytes);
  }
  text += decoder.decode();
  return text.slice(-maxBytes);
}

export interface CountingTransform {
  stream: TransformStream<Uint8Array, Uint8Array>;
  /** Valid after the stream has been fully consumed. */
  result(): { sizeBytes: number; sha256: string };
}

/** Pass-through transform that counts bytes and hashes them (SHA-256). */
export function countingTransform(): CountingTransform {
  const hash = createHash("sha256");
  let sizeBytes = 0;
  const stream = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      sizeBytes += chunk.byteLength;
      hash.update(chunk);
      controller.enqueue(chunk);
    },
  });
  return {
    stream,
    result: () => ({ sizeBytes, sha256: hash.digest("hex") }),
  };
}

/** Drains a stream, returning its byte count and SHA-256. */
export async function hashStream(
  stream: ReadableStream<Uint8Array>,
): Promise<{ sizeBytes: number; sha256: string }> {
  const counter = countingTransform();
  const reader = stream.pipeThrough(counter.stream).getReader();
  for (;;) {
    const { done } = await reader.read();
    if (done) break;
  }
  return counter.result();
}

/**
 * Feeds a stream into a spawned process's stdin. Write failures (the process
 * died early) are swallowed here; the caller judges by exit code + stderr.
 */
export async function feedStdin(
  proc: SpawnedProcess,
  stream: ReadableStream<Uint8Array>,
): Promise<void> {
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      await proc.stdin.write(value);
    }
  } catch {
    // Broken pipe etc.: pg_restore's exit code and stderr carry the real error.
    try {
      await reader.cancel();
    } catch {
      // already closed
    }
  } finally {
    try {
      await proc.stdin.end();
    } catch {
      // process already gone
    }
  }
}

/**
 * gzip/gunzip as byte transforms. CompressionStream is typed over
 * BufferSource in the DOM lib, which does not compose with
 * ReadableStream<Uint8Array> pipeThrough; the runtime behaviour is exactly
 * Uint8Array in, Uint8Array out.
 */
export function gzipStream(): TransformStream<Uint8Array, Uint8Array> {
  return new CompressionStream("gzip") as unknown as TransformStream<
    Uint8Array,
    Uint8Array
  >;
}

export function gunzipStream(): TransformStream<Uint8Array, Uint8Array> {
  return new DecompressionStream("gzip") as unknown as TransformStream<
    Uint8Array,
    Uint8Array
  >;
}

/** Kills a spawned tool that runs past its budget; resolves its exit code. */
export async function exitedWithTimeout(
  proc: SpawnedProcess,
  timeoutMs: number,
  label: string,
): Promise<number> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      proc.exited,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          proc.kill();
          reject(new SintryError(
            "spawn_timeout",
            `${label} did not finish within ${Math.round(timeoutMs / 60000)} minutes and was stopped.`,
            500,
          ));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export const SPAWN_TIMEOUT_MS = 6 * 60 * 60 * 1000;
