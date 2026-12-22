import postgres from "postgres";
import type { SchemaFingerprint } from "../contracts.ts";
import type { ProbeResult } from "./shared.ts";

/**
 * Default probes against a Postgres database using the `postgres` package.
 *
 * The fingerprint counts user-schema objects in pg_catalog (tables incl.
 * partitioned parents, indexes, sequences) and estimates total rows from
 * pg_class.reltuples. Row estimates are planner statistics, not exact counts:
 * on the source they reflect the last ANALYZE/autovacuum, and on the scratch
 * database we ANALYZE after restore before reading them. Verification
 * therefore allows a wide tolerance on rows and exact equality on objects.
 */

const FINGERPRINT_SQL = `
  SELECT
    (SELECT count(*)::int FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'p')
        AND n.nspname NOT IN ('pg_catalog', 'information_schema')) AS tables,
    (SELECT count(*)::int FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('i', 'I')
        AND n.nspname NOT IN ('pg_catalog', 'information_schema')) AS indexes,
    (SELECT count(*)::int FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind = 'S'
        AND n.nspname NOT IN ('pg_catalog', 'information_schema')) AS sequences,
    (SELECT coalesce(sum(greatest(c.reltuples, 0)), 0)::float8 FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'p')
        AND n.nspname NOT IN ('pg_catalog', 'information_schema')) AS estimated_rows,
    current_setting('server_version') AS server_version
`;

interface FingerprintRow {
  tables: number | string;
  indexes: number | string;
  sequences: number | string;
  estimated_rows: number | string;
  server_version: string;
}

function connect(connectionString: string, readOnly: boolean) {
  return postgres(connectionString, {
    max: 1,
    connect_timeout: 15,
    idle_timeout: 5,
    onnotice: () => {},
    connection: {
      statement_timeout: 60_000,
      lock_timeout: 10_000,
      ...(readOnly ? { default_transaction_read_only: true } : {}),
    },
  });
}

async function fingerprint(
  sql: ReturnType<typeof postgres>,
): Promise<{ fingerprint: SchemaFingerprint; serverVersion: string }> {
  const rows = await sql.unsafe<FingerprintRow[]>(FINGERPRINT_SQL);
  const row = rows[0];
  if (!row) throw new Error("Schema fingerprint query returned no rows.");
  return {
    fingerprint: {
      tables: Number(row.tables),
      indexes: Number(row.indexes),
      sequences: Number(row.sequences),
      estimatedRows: Math.round(Number(row.estimated_rows)),
    },
    // e.g. "16.4 (Debian 16.4-1.pgdg120+1)" -> "16.4"
    serverVersion: row.server_version.split(" ")[0] ?? row.server_version,
  };
}

/** Version + fingerprint of the customer database, read-only, short timeouts. */
export async function probeSourceDefault(connectionString: string): Promise<ProbeResult> {
  const sql = connect(connectionString, true);
  try {
    const { fingerprint: fp, serverVersion } = await fingerprint(sql);
    return { postgresVersion: serverVersion, fingerprint: fp };
  } finally {
    await sql.end({ timeout: 5 });
  }
}

/**
 * Fingerprint of the scratch database after restore. ANALYZE first so
 * reltuples reflects the restored data instead of the empty pre-restore stats.
 */
export async function probeScratchDefault(
  connectionString: string,
): Promise<SchemaFingerprint> {
  const sql = connect(connectionString, false);
  try {
    try {
      await sql.unsafe("ANALYZE");
    } catch {
      // Some restored objects may not be analyzable; estimates then stay
      // approximate and the row check's tolerance absorbs it.
    }
    const { fingerprint: fp } = await fingerprint(sql);
    return fp;
  } finally {
    await sql.end({ timeout: 5 });
  }
}

/**
 * Empties the scratch database before a verification restore: drops every
 * user schema (a previous restore may have created non-public schemas) and
 * recreates an empty public schema.
 *
 * MVP NOTE: verification uses ONE shared scratch database
 * (SCRATCH_DATABASE_URL), so verify jobs must not run concurrently against
 * it. Per-job throwaway containers matching the backup's Postgres major
 * version (docs/spec/backup-and-verification.md) are a deploy step; until
 * then run a single verify worker and treat the scratch DB as disposable.
 */
export async function resetScratchDefault(connectionString: string): Promise<void> {
  const sql = connect(connectionString, false);
  try {
    const schemas = await sql<{ nspname: string }[]>`
      SELECT nspname FROM pg_namespace
       WHERE nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
         AND nspname NOT LIKE 'pg_temp%'
         AND nspname NOT LIKE 'pg_toast_temp%'
    `;
    for (const { nspname } of schemas) {
      await sql.unsafe(`DROP SCHEMA IF EXISTS ${quoteIdent(nspname)} CASCADE`);
    }
    await sql.unsafe("CREATE SCHEMA IF NOT EXISTS public");
  } finally {
    await sql.end({ timeout: 5 });
  }
}

function quoteIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

/** Server version string of any Postgres, for pg tool selection. */
export async function probeServerVersionDefault(connectionString: string): Promise<string> {
  const sql = connect(connectionString, true);
  try {
    const rows = await sql<{ server_version: string }[]>`SELECT current_setting('server_version') AS server_version`;
    return rows[0]?.server_version.split(" ")[0] ?? "";
  } finally {
    await sql.end({ timeout: 5 });
  }
}
