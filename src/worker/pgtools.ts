import { existsSync } from "node:fs";
import { SintryError } from "../contracts.ts";

/**
 * pg_dump/pg_restore selection per Postgres major version.
 *
 * pg_dump refuses to dump a server newer than itself ("server version
 * mismatch"), so the worker image bundles clients for every supported
 * major side by side (PGDG layout: /usr/lib/postgresql/<major>/bin) and
 * each job picks the binary matching its server. Neon offers 14-19
 * (19.0 released 2026-11-19, 18 default); older servers are dumped with
 * the oldest bundled client, which pg_dump supports. A server newer than
 * the newest bundled client gets a clear unsupported-version error
 * instead of pg_dump's mismatch dump.
 */
export const MIN_BUNDLED_PG_MAJOR = 14;
export const MAX_SUPPORTED_PG_MAJOR = 19;
const DEFAULT_BIN_ROOT = "/usr/lib/postgresql";

export function parsePgMajor(version: string | undefined | null): number | undefined {
  if (!version) return undefined;
  const match = /^(\d{1,2})(?:\.|beta|rc|$|\s|\()/.exec(version.trim());
  return match ? Number(match[1]) : undefined;
}

function binary(tool: "pg_dump" | "pg_restore", major: number, binRoot?: string): string {
  const root = binRoot ?? process.env.SINTRY_PG_BIN_ROOT ?? DEFAULT_BIN_ROOT;
  const path = `${root}/${major}/bin/${tool}`;
  // Explicit root (tests) is authoritative; in production the image bundles
  // every major, and a missing path falls back to PATH for local dev.
  if (binRoot !== undefined || existsSync(path)) return path;
  return tool;
}

function clampMajor(major: number, versionLabel: string): number {
  if (major > MAX_SUPPORTED_PG_MAJOR) {
    throw new SintryError(
      "unsupported_postgres_version",
      `Postgres ${major} (${versionLabel}) is newer than Sintry's bundled tools, which support up to ${MAX_SUPPORTED_PG_MAJOR}. Upgrade Sintry's worker image to back up this database.`,
      400,
    );
  }
  return Math.max(major, MIN_BUNDLED_PG_MAJOR);
}

/** pg_dump binary for a source server version, e.g. "18.7" or "19.0". */
export function pgDumpBinary(serverVersion: string, binRoot?: string): string {
  const major = parsePgMajor(serverVersion);
  if (major === undefined) return binary("pg_dump", MAX_SUPPORTED_PG_MAJOR, binRoot);
  return binary("pg_dump", clampMajor(major, serverVersion), binRoot);
}

/**
 * pg_restore binary: must read the backup's archive format (backup major)
 * and speak to the target server, so use the newer of the two.
 */
export function pgRestoreBinary(
  backupVersion: string | undefined,
  targetVersion?: string,
  binRoot?: string,
): string {
  const backupMajor = parsePgMajor(backupVersion);
  const targetMajor = parsePgMajor(targetVersion);
  if (backupMajor !== undefined) clampMajor(backupMajor, backupVersion ?? "");
  if (targetMajor !== undefined) clampMajor(targetMajor, targetVersion ?? "");
  const major = Math.max(backupMajor ?? 0, targetMajor ?? 0);
  if (major === 0) return binary("pg_restore", MAX_SUPPORTED_PG_MAJOR, binRoot);
  return binary("pg_restore", Math.max(major, MIN_BUNDLED_PG_MAJOR), binRoot);
}
