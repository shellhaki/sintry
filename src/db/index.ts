import { neon } from "@neondatabase/serverless";
import postgres from "postgres";
import type { Db } from "../contracts.ts";

/**
 * Two drivers behind the shared Db interface:
 * - Neon serverless (HTTP) for the Cloudflare Workers API: single
 *   parameterized queries, no sessions.
 * - postgres.js (TCP) for long-lived Bun workers and local tooling.
 *
 * Both take SQL with $1, $2, ... placeholders. Callers must never
 * interpolate values into the SQL text.
 */

function requireConnectionString(connectionString: string, factory: string): string {
  if (!connectionString || connectionString.trim() === "") {
    throw new Error(`${factory}: connection string is empty`);
  }
  return connectionString;
}

/** Normalize params both drivers accept: undefined becomes SQL NULL. */
function normalizeParams(params: unknown[] | undefined): unknown[] {
  return (params ?? []).map((p) => (p === undefined ? null : p));
}

export function createNeonDb(connectionString: string): Db {
  const sql = neon(requireConnectionString(connectionString, "createNeonDb"));
  return {
    async query<R extends Record<string, unknown>>(
      text: string,
      params?: unknown[],
    ): Promise<R[]> {
      const rows: unknown = await sql.query(text, normalizeParams(params));
      return rows as R[];
    },
  };
}

export interface TcpDb extends Db {
  close(): Promise<void>;
}

export function createTcpDb(connectionString: string): TcpDb {
  const sql = postgres(requireConnectionString(connectionString, "createTcpDb"), {
    max: 5,
    // Safe behind transaction-mode poolers; workers use a direct connection
    // but prepared statements buy nothing for this query shape.
    prepare: false,
    onnotice: () => {},
  });
  return {
    async query<R extends Record<string, unknown>>(
      text: string,
      params?: unknown[],
    ): Promise<R[]> {
      const rows: unknown = await sql.unsafe(
        text,
        normalizeParams(params) as Parameters<typeof sql.unsafe>[1],
      );
      return rows as R[];
    },
    async close(): Promise<void> {
      await sql.end({ timeout: 5 });
    },
  };
}
