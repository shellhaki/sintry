/**
 * Migration runner (Bun script): `bun run src/db/migrate.ts`
 *
 * Reads src/db/migrations/*.sql in filename order and applies each
 * unapplied file inside its own transaction, recording it in
 * schema_migrations. Uses DATABASE_URL_DIRECT (never the pooled URL:
 * DDL and multi-statement transactions need a direct connection).
 * Never edit a migration that has run anywhere; add a new file instead.
 */
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import postgres from "postgres";

export interface MigrationResult {
  applied: string[];
  skipped: string[];
}

export async function runMigrations(
  connectionString: string,
  migrationsDir: string = join(import.meta.dir, "migrations"),
): Promise<MigrationResult> {
  const sql = postgres(connectionString, { max: 1, prepare: false, onnotice: () => {} });
  try {
    await sql.unsafe(
      `CREATE TABLE IF NOT EXISTS schema_migrations (
         id text PRIMARY KEY,
         applied_at timestamptz NOT NULL DEFAULT now()
       )`,
    );
    const files = (await readdir(migrationsDir))
      .filter((f) => f.endsWith(".sql"))
      .sort();
    const done = await sql.unsafe<{ id: string }[]>(
      "SELECT id FROM schema_migrations",
    );
    const appliedIds = new Set(done.map((r) => r.id));
    const result: MigrationResult = { applied: [], skipped: [] };

    for (const file of files) {
      if (appliedIds.has(file)) {
        result.skipped.push(file);
        continue;
      }
      const body = await readFile(join(migrationsDir, file), "utf8");
      // One transaction per migration: a failure leaves the schema at the
      // previous migration, with nothing half-applied or recorded.
      await sql.begin(async (tx) => {
        await tx.unsafe(body);
        await tx.unsafe("INSERT INTO schema_migrations (id) VALUES ($1)", [file]);
      });
      result.applied.push(file);
    }
    return result;
  } finally {
    await sql.end({ timeout: 5 });
  }
}

if (import.meta.main) {
  const connectionString = process.env.DATABASE_URL_DIRECT;
  if (!connectionString || connectionString.trim() === "") {
    console.error(
      "DATABASE_URL_DIRECT is not set. Migrations need the direct (non-pooled) " +
        "connection string; set it (via Envi) and re-run `bun run db:migrate`.",
    );
    process.exit(1);
  }
  try {
    const { applied, skipped } = await runMigrations(connectionString);
    for (const file of applied) console.log(`applied ${file}`);
    for (const file of skipped) console.log(`skipped ${file} (already applied)`);
    if (applied.length === 0) console.log("database is up to date");
  } catch (err) {
    console.error(
      `migration failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    process.exit(1);
  }
}
