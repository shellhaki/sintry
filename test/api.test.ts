import { describe, expect, test } from "bun:test";
import { createApp, deriveHealthState } from "../src/api/app.ts";
import type { Db } from "../src/contracts.ts";
import { decryptString } from "../src/crypto/index.ts";
import { parseEnv, type Env } from "../src/env.ts";

/**
 * API tests against a stateful in-memory fake Db.
 *
 * The fake is deliberately honest about its limits: it pattern-matches the
 * SQL the API (and the queue's enqueue) actually sends, keeps rows in
 * tables, and applies the org_id / id / email filters named in each query.
 * If the API stopped passing org_id, the isolation tests would fail here
 * the same way they would against Postgres. Unhandled SQL throws, so query
 * drift breaks tests loudly instead of silently returning canned rows.
 * It does not simulate constraints, transactions or Postgres type casting.
 */

type Row = Record<string, unknown>;

const JSON_COLUMNS = new Set(["payload", "metadata", "retention", "manifest", "check_results", "channels_notified", "events"]);

function splitTopLevel(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let inQuote = false;
  let current = "";
  for (const ch of text) {
    if (ch === "'") inQuote = !inQuote;
    if (!inQuote && ch === "(") depth++;
    if (!inQuote && ch === ")") depth--;
    if (ch === "," && depth === 0 && !inQuote) {
      parts.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

class FakeDb implements Db {
  tables: Record<string, Row[]> = {
    orgs: [],
    users: [],
    login_codes: [],
    sessions: [],
    databases: [],
    storage_targets: [],
    policies: [],
    backups: [],
    verifications: [],
    jobs: [],
    alerts: [],
    audit_events: [],
    webhooks: [],
    org_invites: [],
  };

  seed(table: string, row: Row): Row {
    const full: Row = { created_at: new Date().toISOString(), ...row };
    this.tables[table]?.push(full);
    return full;
  }

  private evalValue(expr: string, params: unknown[]): unknown {
    const trimmed = expr.trim();
    const param = /^\$(\d+)(::\w+)*$/.exec(trimmed);
    if (param) return params[Number(param[1]) - 1] ?? null;
    const literal = /^'([^']*)'$/.exec(trimmed);
    if (literal) return literal[1];
    if (trimmed === "now()") return new Date().toISOString();
    if (trimmed === "NULL") return null;
    const coalesce = /^COALESCE\(\$(\d+)::\w+, now\(\)\)$/i.exec(trimmed);
    if (coalesce) return params[Number(coalesce[1]) - 1] ?? new Date().toISOString();
    throw new Error(`FakeDb: cannot evaluate value expression: ${expr}`);
  }

  private matches(row: Row, where: string, params: unknown[]): boolean {
    return where.split(/\s+AND\s+/i).every((condition) => {
      const cond = condition.trim();
      const inMatch = /^(?:\w+\.)?(\w+) IN \(([^)]+)\)$/.exec(cond);
      if (inMatch?.[1] && inMatch[2]) {
        const values = splitTopLevel(inMatch[2]).map((v) => this.evalValue(v, params));
        return values.includes(row[inMatch[1]]);
      }
      const cmp = /^(?:\w+\.)?(\w+) (<=|>=|<|>|=) (.+)$/.exec(cond);
      if (cmp?.[1] && cmp[2] && cmp[3]) {
        const left = row[cmp[1]];
        const right = this.evalValue(cmp[3], params);
        if (cmp[2] === "=") return left === right;
        if (left === null || left === undefined || right === null) return false;
        const l = String(left);
        const r = String(right);
        if (cmp[2] === "<") return l < r;
        if (cmp[2] === "<=") return l <= r;
        if (cmp[2] === ">") return l > r;
        return l >= r;
      }
      const isNull = /^(?:\w+\.)?(\w+) IS NULL$/.exec(cond);
      if (isNull?.[1]) return row[isNull[1]] === null || row[isNull[1]] === undefined;
      const isNotNull = /^(?:\w+\.)?(\w+) IS NOT NULL$/.exec(cond);
      if (isNotNull?.[1]) return row[isNotNull[1]] !== null && row[isNotNull[1]] !== undefined;
      throw new Error(`FakeDb: cannot evaluate condition: ${cond}`);
    });
  }

  private insert(sql: string, params: unknown[]): Row[] {
    const match = /^INSERT INTO (\w+) \(([^)]+)\) VALUES \((.+)$/i.exec(sql);
    if (!match?.[1] || !match[2] || !match[3]) throw new Error(`FakeDb: bad INSERT: ${sql}`);
    const table = match[1];
    const columns = splitTopLevel(match[2]);
    // VALUES list ends at its matching closing paren; ON CONFLICT / RETURNING follow.
    const returning = / RETURNING /i.test(sql);
    let depth = 1;
    let inQuote = false;
    let end = -1;
    for (let i = 0; i < match[3].length; i++) {
      const ch = match[3][i];
      if (ch === "'") inQuote = !inQuote;
      if (!inQuote && ch === "(") depth++;
      if (!inQuote && ch === ")") depth--;
      if (depth === 0) {
        end = i;
        break;
      }
    }
    if (end < 0) throw new Error(`FakeDb: unbalanced INSERT: ${sql}`);
    const valuesText = match[3].slice(0, end);
    const values = splitTopLevel(valuesText);
    if (columns.length !== values.length) {
      throw new Error(`FakeDb: INSERT column/value count mismatch: ${sql}`);
    }
    // id simulates the gen_random_uuid() column default when not supplied.
    const row: Row = { id: crypto.randomUUID(), created_at: new Date().toISOString() };
    columns.forEach((column, i) => {
      let value = this.evalValue(values[i] ?? "NULL", params);
      if (JSON_COLUMNS.has(column) && typeof value === "string") {
        value = JSON.parse(value) as unknown;
      }
      row[column] = value;
    });
    if (table === "login_codes") {
      row.attempts ??= 0;
      row.consumed_at ??= null;
    }
    if (table === "sessions") row.revoked_at ??= null;
    if (table === "jobs") {
      row.status ??= "queued";
      row.attempts ??= 0;
      row.run_at ??= new Date().toISOString();
      row.completed_at ??= null;
      row.last_error ??= null;
    }
    if (table === "webhooks") {
      row.events ??= [];
      row.enabled ??= true;
      row.last_delivered_at ??= null;
      row.last_error ??= null;
    }
    if (table === "alerts") {
      row.acknowledged_at ??= null;
      row.resolved_at ??= null;
    }

    const rows = this.tables[table];
    if (!rows) throw new Error(`FakeDb: unknown table ${table}`);
    if (/ON CONFLICT \(database_id\)/i.test(sql)) {
      const existing = rows.find((r) => r.database_id === row.database_id);
      if (existing) {
        Object.assign(existing, { ...row, id: existing.id, created_at: existing.created_at });
        return returning ? [existing] : [];
      }
    }
    rows.push(row);
    return returning ? [row] : [];
  }

  private update(sql: string, params: unknown[]): Row[] {
    if (/attempts = attempts \+ 1/i.test(sql)) {
      const row = this.tables.login_codes?.find((r) => r.id === params[0]);
      if (!row || Number(row.attempts ?? 0) >= 5 || row.consumed_at) return [];
      row.attempts = Number(row.attempts ?? 0) + 1;
      if (Number(row.attempts) >= 5) row.consumed_at = params[1];
      return /RETURNING/i.test(sql) ? [row] : [];
    }
    if (/^UPDATE login_codes SET consumed_at/i.test(sql) && /attempts < 5/i.test(sql)) {
      const row = this.tables.login_codes?.find((r) => r.id === params[0]);
      if (!row || row.consumed_at || Number(row.attempts ?? 0) >= 5) return [];
      row.consumed_at = params[1];
      return [row];
    }
    const match = /^UPDATE (\w+) SET (.+) WHERE (.+?)( RETURNING .+)?$/i.exec(sql);
    if (!match?.[1] || !match[2] || !match[3]) throw new Error(`FakeDb: bad UPDATE: ${sql}`);
    const rows = this.tables[match[1]] ?? [];
    const updated: Row[] = [];
    for (const row of rows) {
      if (!this.matches(row, match[3], params)) continue;
      for (const assignment of splitTopLevel(match[2])) {
        const set = /^(\w+) = (.+)$/.exec(assignment);
        if (!set?.[1] || !set[2]) throw new Error(`FakeDb: bad assignment: ${assignment}`);
        row[set[1]] = this.evalValue(set[2], params);
      }
      updated.push(row);
    }
    return match[4] ? updated : [];
  }

  private remove(sql: string, params: unknown[]): Row[] {
    const match = /^DELETE FROM (\w+) WHERE (.+?)( RETURNING .+)?$/i.exec(sql);
    if (!match?.[1] || !match[2]) throw new Error(`FakeDb: bad DELETE: ${sql}`);
    const rows = this.tables[match[1]] ?? [];
    const removed = rows.filter((r) => this.matches(r, match[2] ?? "", params));
    this.tables[match[1]] = rows.filter((r) => !removed.includes(r));
    return match[3] ? removed : [];
  }

  private databaseRow(database: Row): Row {
    const backups = (this.tables.backups ?? []).filter((b) => b.database_id === database.id);
    const latestBackup = backups[backups.length - 1];
    const lastSuccess = [...backups].reverse().find((b) => b.status === "succeeded");
    const backupIds = new Set(backups.map((b) => b.id));
    const verifications = (this.tables.verifications ?? []).filter((v) => backupIds.has(v.backup_id));
    const passed = verifications.filter((v) => v.status === "passed");
    const lastVerifiedAt = passed
      .map((v) => String(v.finished_at ?? ""))
      .sort()
      .at(-1);
    const lastVerification = [...verifications]
      .reverse()
      .find((v) => v.status === "passed" || v.status === "failed");
    return {
      id: database.id,
      org_id: database.org_id,
      name: database.name,
      provider: database.provider,
      postgres_version: database.postgres_version ?? null,
      interval_minutes: database.interval_minutes,
      status: database.status,
      storage_target_id: database.storage_target_id ?? null,
      last_backup_at: database.last_backup_at ?? null,
      last_dump_duration_ms: database.last_dump_duration_ms ?? null,
      measured_size_bytes: database.measured_size_bytes ?? null,
      last_backup_status: latestBackup?.status ?? null,
      last_success_at: lastSuccess?.finished_at ?? null,
      last_verified_at: lastVerifiedAt ?? null,
      last_verification_status: lastVerification?.status ?? null,
      has_open_alert: (this.tables.alerts ?? []).some(
        (a) => a.database_id === database.id &&
          (a.status === "open" || a.status === "acknowledged"),
      ),
      last_error: database.last_error ?? null,
    };
  }

  private select(sql: string, params: unknown[]): Row[] {
    const t = this.tables;
    if (/^SELECT 1 AS ok$/i.test(sql)) return [{ ok: 1 }];
    const countMatch = /^SELECT count\(\*\)::int AS count FROM (\w+)(?: WHERE (.+))?$/i.exec(sql);
    if (countMatch?.[1] && !/login_codes|backups/i.test(countMatch[1])) {
      const rows = (t[countMatch[1]] ?? []).filter(
        (r) => !countMatch[2] || this.matches(r, countMatch[2], params),
      );
      return [{ count: rows.length }];
    }
    if (/^SELECT id(, payload)? FROM jobs/i.test(sql) && /payload ->>/i.test(sql)) {
      const rows = (t.jobs ?? []).filter(
        (j) => j.kind === params[0] &&
          (j.status === "queued" || j.status === "running") &&
          String(rec(j.payload)[String(params[1])] ?? "") === String(params[2]),
      );
      return rows.slice(0, 1);
    }
    if (/FROM jobs j LEFT JOIN/i.test(sql)) {
      const job = (t.jobs ?? []).find((j) => j.id === params[0]);
      if (!job) return [];
      const payload = rec(job.payload);
      const database = (t.databases ?? []).find((d) => d.id === payload.databaseId);
      const backup = (t.backups ?? []).find((b) => b.id === payload.backupId);
      const orgId = (job.org_id as string | undefined) ?? database?.org_id ?? backup?.org_id;
      if (orgId !== params[1]) return [];
      return [{ ...job, org_id: orgId }];
    }
    if (/FROM webhooks WHERE id/i.test(sql)) {
      return (t.webhooks ?? []).filter((r) => r.id === params[0] && r.org_id === params[1]);
    }
    if (/FROM org_invites WHERE id/i.test(sql)) {
      return (t.org_invites ?? []).filter((r) => r.id === params[0] && r.org_id === params[1]);
    }
    if (/FROM alerts WHERE id/i.test(sql)) {
      return (t.alerts ?? []).filter((r) => r.id === params[0] && r.org_id === params[1]);
    }
    if (/count\(\*\)::int AS count FROM login_codes/i.test(sql)) {
      const count = (t.login_codes ?? []).filter(
        (r) => r.email === params[0] && String(r.created_at) > String(params[1]),
      ).length;
      return [{ count }];
    }
    if (/count\(\*\)::int AS count FROM backups/i.test(sql)) {
      return [{ count: (t.backups ?? []).filter((r) => r.database_id === params[0]).length }];
    }
    if (/FROM backups WHERE database_id/i.test(sql)) {
      return (t.backups ?? []).filter((r) => r.database_id === params[0] && r.org_id === params[1]);
    }
    if (/FROM login_codes/i.test(sql)) {
      const rows = (t.login_codes ?? []).filter(
        (r) =>
          r.email === params[0] &&
          (r.consumed_at === null || r.consumed_at === undefined) &&
          String(r.expires_at) > String(params[1]),
      );
      const latest = rows[rows.length - 1];
      return latest ? [{ id: latest.id, code_hash: latest.code_hash, attempts: latest.attempts }] : [];
    }
    if (/FROM sessions s JOIN users u/i.test(sql)) {
      const session = (t.sessions ?? []).find(
        (r) =>
          r.token_hash === params[0] &&
          String(r.expires_at) > String(params[1]) &&
          (r.revoked_at === null || r.revoked_at === undefined),
      );
      if (!session) return [];
      const user = (t.users ?? []).find((u) => u.id === session.user_id);
      if (!user) return [];
      return [
        {
          session_id: session.id,
          user_id: user.id,
          org_id: user.org_id,
          email: user.email,
          name: user.name ?? null,
          role: user.role,
        },
      ];
    }
    if (/FROM users WHERE email/i.test(sql)) {
      return (t.users ?? []).filter((r) => r.email === params[0]);
    }
    if (/FROM users WHERE org_id/i.test(sql)) {
      return (t.users ?? []).filter((r) => r.org_id === params[0]);
    }
    if (/FROM users WHERE id = \$1 AND org_id = \$2/i.test(sql)) {
      return (t.users ?? []).filter((r) => r.id === params[0] && r.org_id === params[1]);
    }
    if (/FROM org_invites WHERE org_id = \$1 AND status = \$2/i.test(sql)) {
      return [...(t.org_invites ?? [])]
        .filter((r) => r.org_id === params[0] && r.status === params[1]).reverse();
    }
    if (/FROM org_invites WHERE email = \$1 AND status = \$2/i.test(sql)) {
      const rows = (t.org_invites ?? [])
        .filter((r) => r.email === params[0] && r.status === params[1]);
      const latest = rows[rows.length - 1];
      return latest ? [latest] : [];
    }
    if (/FROM orgs WHERE id/i.test(sql)) {
      return (t.orgs ?? []).filter((r) => r.id === params[0]);
    }
    if (/last_backup_status/i.test(sql)) {
      let rows = t.databases ?? [];
      if (/d\.id = \$1 AND d\.org_id = \$2/i.test(sql)) {
        rows = rows.filter((r) => r.id === params[0] && r.org_id === params[1]);
      } else {
        rows = rows.filter((r) => r.org_id === params[0]);
      }
      return rows.map((r) => this.databaseRow(r));
    }
    if (/FROM storage_targets WHERE id = \$1 AND org_id = \$2/i.test(sql)) {
      return (t.storage_targets ?? []).filter((r) => r.id === params[0] && r.org_id === params[1]);
    }
    if (/FROM storage_targets WHERE org_id = \$1 AND kind = 'managed'/i.test(sql)) {
      return (t.storage_targets ?? []).filter((r) => r.org_id === params[0] && r.kind === "managed");
    }
    if (/FROM storage_targets WHERE org_id = \$1/i.test(sql)) {
      return (t.storage_targets ?? []).filter((r) => r.org_id === params[0]);
    }
    if (/FROM policies WHERE database_id/i.test(sql)) {
      return (t.policies ?? []).filter(
        (r) => r.database_id === params[0] && r.org_id === params[1],
      );
    }
    if (/FROM backups b JOIN databases d/i.test(sql) && /b\.database_id = \$1/i.test(sql)) {
      const database = (t.databases ?? []).find(
        (r) => r.id === params[0] && r.org_id === params[1],
      );
      if (!database) return [];
      let rows = [...(t.backups ?? [])].filter((r) => r.database_id === params[0]);
      rows.sort((a, b) =>
        String(b.created_at).localeCompare(String(a.created_at)) ||
        String(b.id).localeCompare(String(a.id)));
      if (params[2]) {
        rows = rows.filter((r) =>
          String(r.created_at) < String(params[2]) ||
          (String(r.created_at) === String(params[2]) && String(r.id) < String(params[3])));
      }
      return rows.slice(0, Number(params[4] ?? 100)).map((r) => {
        const verifications = [...(t.verifications ?? [])]
          .filter((v) => v.backup_id === r.id)
          .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
        return {
          ...r,
          verification_status: verifications[0]?.status ?? null,
          verify_active: (t.jobs ?? []).some(
            (j) => j.kind === "verify" &&
              (j.status === "queued" || j.status === "running") &&
              rec(j.payload).backupId === r.id),
        };
      });
    }
    if (/FROM backups b JOIN databases d/i.test(sql) && /b\.id = \$1/i.test(sql)) {
      const backup = (t.backups ?? []).find((r) => r.id === params[0]);
      if (!backup) return [];
      const database = (t.databases ?? []).find(
        (r) => r.id === backup.database_id && r.org_id === params[1],
      );
      if (!database) return [];
      return [
        {
          ...backup,
          storage_target_id: backup.storage_target_id ?? database.storage_target_id ?? null,
          database_name: database.name,
          connection_string_encrypted: database.connection_string_encrypted,
        },
      ];
    }
    if (/FROM verifications v/i.test(sql)) {
      const backup = (t.backups ?? []).find((r) => r.id === params[0]);
      const database = backup
        ? (t.databases ?? []).find((r) => r.id === backup.database_id && r.org_id === params[1])
        : undefined;
      if (!backup || !database) return [];
      let rows = [...(t.verifications ?? [])].filter((r) => r.backup_id === params[0]);
      rows.sort((a, b) =>
        String(b.created_at).localeCompare(String(a.created_at)) ||
        String(b.id).localeCompare(String(a.id)));
      if (params[2]) {
        rows = rows.filter((r) =>
          String(r.created_at) < String(params[2]) ||
          (String(r.created_at) === String(params[2]) && String(r.id) < String(params[3])));
      }
      return rows.slice(0, Number(params[4] ?? 100));
    }
    if (/FROM alerts a/i.test(sql) && /a\.id = \$1/i.test(sql)) {
      const alert = (t.alerts ?? []).find((a) => a.id === params[0]);
      const database = alert
        ? (t.databases ?? []).find((d) => d.id === alert.database_id && d.org_id === params[1])
        : undefined;
      if (!alert || !database) return [];
      return [{ ...alert, database_name: database.name }];
    }
    if (/FROM alerts a/i.test(sql)) {
      let rows = (t.alerts ?? []).filter((a) =>
        (t.databases ?? []).some((d) => d.id === a.database_id && d.org_id === params[0]));
      rows = [...rows].sort((a, b) =>
        String(b.opened_at ?? b.created_at).localeCompare(String(a.opened_at ?? a.created_at)) ||
        String(b.id).localeCompare(String(a.id)));
      if (params[1]) {
        rows = rows.filter((r) =>
          String(r.opened_at ?? r.created_at) < String(params[1]) ||
          (String(r.opened_at ?? r.created_at) === String(params[1]) &&
            String(r.id) < String(params[2])));
      }
      return rows.slice(0, Number(params[3] ?? 100)).map((a) => ({
        ...a,
        created_at: a.opened_at ?? a.created_at,
        database_name: (t.databases ?? []).find((d) => d.id === a.database_id)?.name,
      }));
    }
    if (/FROM webhooks/i.test(sql)) {
      return (t.webhooks ?? []).filter((r) => r.org_id === params[0]);
    }
    if (/FROM audit_events/i.test(sql)) {
      let rows = [...(t.audit_events ?? [])].filter((r) => r.org_id === params[0]);
      rows.sort((a, b) =>
        String(b.created_at).localeCompare(String(a.created_at)) ||
        String(b.id).localeCompare(String(a.id)));
      if (params[1]) {
        rows = rows.filter((r) =>
          String(r.created_at) < String(params[1]) ||
          (String(r.created_at) === String(params[1]) && String(r.id) < String(params[2])));
      }
      return rows.slice(0, Number(params[3] ?? 100)).map((r) => ({
        ...r,
        actor_email: (t.users ?? []).find((u) => u.id === r.actor_user_id)?.email ?? null,
      }));
    }
    throw new Error(`FakeDb: unhandled SELECT: ${sql}`);
  }

  async query<R extends Record<string, unknown>>(text: string, params: unknown[] = []): Promise<R[]> {
    const sql = text.replace(/\s+/g, " ").trim();
    if (/^WITH consumed AS/i.test(sql)) {
      // Atomic request-code: params [email, now, id, codeHash, expiresAt, since, max]
      const [email, now, id, codeHash, expiresAt, since, max] = params;
      const recent = (this.tables.login_codes ?? []).filter(
        (r) => r.email === email && String(r.created_at) > String(since),
      ).length;
      if (recent >= Number(max)) return [] as unknown as R[];
      for (const r of this.tables.login_codes ?? []) {
        if (r.email === email && !r.consumed_at) r.consumed_at = now;
      }
      this.tables.login_codes?.push({
        id, email, code_hash: codeHash, expires_at: expiresAt,
        attempts: 0, consumed_at: null, created_at: now,
      });
      return [{ id }] as unknown as R[];
    }
    let rows: Row[];
    if (/^INSERT INTO/i.test(sql)) rows = this.insert(sql, params);
    else if (/^UPDATE/i.test(sql)) rows = this.update(sql, params);
    else if (/^DELETE FROM/i.test(sql)) rows = this.remove(sql, params);
    else if (/^SELECT/i.test(sql)) rows = this.select(sql, params);
    else throw new Error(`FakeDb: unhandled SQL: ${sql}`);
    return rows as unknown as R[];
  }
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

const MASTER_KEY = btoa(String.fromCharCode(...Array.from({ length: 32 }, (_, i) => i + 1)));

function makeEnv(overrides: Record<string, string> = {}): Env {
  return parseEnv({
    DATABASE_URL: "postgres://sintry:test@localhost:5432/sintry",
    DATABASE_URL_DIRECT: "postgres://sintry:test@localhost:5432/sintry",
    SINTRY_MASTER_KEY: MASTER_KEY,
    SESSION_SECRET: "test-session-secret-at-least-16-chars",
    EMAIL_PROVIDER_API_KEY: "test-email-provider-key",
    ALERT_FROM_EMAIL: "Sintry <login@example.com>",
    STORAGE_ENDPOINT: "https://storage.example.com",
    STORAGE_BUCKET: "sintry-managed",
    STORAGE_ACCESS_KEY_ID: "managed-access-key",
    STORAGE_SECRET_ACCESS_KEY: "managed-secret-key",
    APP_URL: "https://app.example.com",
    ...overrides,
  });
}

interface Harness {
  app: ReturnType<typeof createApp>;
  db: FakeDb;
  env: Env;
  emails: Array<{ to: string[]; text: string }>;
  storageRequests: Array<{ method: string; url: string }>;
}

function makeHarness(envOverrides: Record<string, string> = {}): Harness {
  const db = new FakeDb();
  const env = makeEnv(envOverrides);
  const emails: Harness["emails"] = [];
  const storageRequests: Harness["storageRequests"] = [];
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith("https://api.resend.com/")) {
      const body = JSON.parse(String(init?.body)) as { to: string[]; text: string };
      emails.push(body);
      return new Response(JSON.stringify({ id: "email-1" }), { status: 200 });
    }
    // S3 storage boundary: accept writes/deletes so testWrite can pass.
    storageRequests.push({ method: init?.method ?? "GET", url });
    return new Response("", { status: 200 });
  }) as typeof fetch;
  return { app: createApp({ db, env, fetchFn }), db, env, emails, storageRequests };
}

type Json = Record<string, unknown>;

function rec(value: unknown): Json {
  if (typeof value !== "object" || value === null) throw new Error(`expected object, got ${String(value)}`);
  return value as Json;
}
function arr(value: unknown): Json[] {
  if (!Array.isArray(value)) throw new Error("expected array");
  return value as Json[];
}

interface Reply {
  status: number;
  body: Json;
  headers: Headers;
}

async function call(
  h: Harness,
  method: string,
  path: string,
  options: { body?: unknown; rawBody?: string; cookie?: string; headers?: Record<string, string> } = {},
): Promise<Reply> {
  const headers: Record<string, string> = { "content-type": "application/json", ...options.headers };
  if (options.cookie) headers.cookie = options.cookie;
  const res = await h.app.request(path, {
    method,
    headers,
    ...(options.rawBody !== undefined
      ? { body: options.rawBody }
      : options.body !== undefined
        ? { body: JSON.stringify(options.body) }
        : {}),
  });
  const text = await res.text();
  return { status: res.status, body: text ? rec(JSON.parse(text) as unknown) : {}, headers: res.headers };
}

async function requestCode(h: Harness, email: string): Promise<string> {
  const reply = await call(h, "POST", "/v1/auth/request-code", { body: { email } });
  expect(reply.status).toBe(200);
  const emailSent = h.emails.at(-1);
  if (!emailSent) throw new Error("no login email captured");
  const code = /\b(\d{6})\b/.exec(emailSent.text)?.[1];
  if (!code) throw new Error("no code in login email");
  // The code must never come back in the API response.
  expect(JSON.stringify(reply.body)).not.toContain(code);
  return code;
}

async function signIn(h: Harness, email: string): Promise<{ cookie: string; user: Json; org: Json }> {
  const code = await requestCode(h, email);
  const reply = await call(h, "POST", "/v1/auth/verify", { body: { email, code } });
  expect(reply.status).toBe(200);
  const setCookie = reply.headers.get("set-cookie") ?? "";
  expect(setCookie).toContain("HttpOnly");
  const cookie = setCookie.split(";")[0] ?? "";
  return { cookie, user: rec(reply.body.user), org: rec(reply.body.org) };
}

const NEON_POOLER =
  "postgres://sintry_backup:customer-db-password@ep-cool-rain-1-pooler.eu-central-1.aws.neon.tech/neondb?sslmode=require";

async function createDatabase(h: Harness, cookie: string, name = "Production"): Promise<Reply> {
  return call(h, "POST", "/v1/databases", {
    cookie,
    body: { name, connectionString: NEON_POOLER, intervalMinutes: 360 },
  });
}

function seedBackup(h: Harness, databaseId: string, orgId: string, overrides: Row = {}): Row {
  return h.db.seed("backups", {
    id: crypto.randomUUID(),
    org_id: orgId,
    database_id: databaseId,
    storage_target_id: null,
    status: "succeeded",
    started_at: new Date(Date.now() - 60_000).toISOString(),
    finished_at: new Date().toISOString(),
    size_bytes: 12345,
    sha256: "a".repeat(64),
    object_key: `backups/${databaseId}/2026-12-21.dump.enc`,
    manifest: { backupId: "x" },
    error: null,
    ...overrides,
  });
}

// ---------------------------------------------------------------------------
// Health + auth
// ---------------------------------------------------------------------------

describe("health", () => {
  test("GET /health and /v1/health report ok without auth", async () => {
    const h = makeHarness();
    for (const path of ["/health", "/v1/health"]) {
      const reply = await call(h, "GET", path);
      expect(reply.status).toBe(200);
      expect(reply.body).toEqual({ status: "ok", database: "ok" });
    }
  });
});

describe("auth flow", () => {
  test("request-code emails a code, verify creates user+org, me and logout work", async () => {
    const h = makeHarness();
    const { cookie, user, org } = await signIn(h, "ada@example.com");
    expect(user.email).toBe("ada@example.com");
    expect(user.role).toBe("owner");
    expect(org.plan).toBe("free");
    expect(h.emails[0]?.to).toEqual(["ada@example.com"]);

    // Only hashes are stored.
    const storedCode = h.db.tables.login_codes?.[0];
    expect(storedCode?.consumed_at).not.toBeNull();
    const storedSession = h.db.tables.sessions?.[0];
    expect(String(storedSession?.token_hash)).toMatch(/^[0-9a-f]{64}$/);
    expect(cookie).not.toContain(String(storedSession?.token_hash));

    const me = await call(h, "GET", "/v1/me", { cookie });
    expect(me.status).toBe(200);
    expect(rec(me.body.user).email).toBe("ada@example.com");
    expect(rec(me.body.org).id).toBe(org.id);

    const patched = await call(h, "PATCH", "/v1/org", { cookie, body: { name: "Ada Labs" } });
    expect(patched.status).toBe(200);
    expect(patched.body.name).toBe("Ada Labs");

    const logout = await call(h, "POST", "/v1/auth/logout", { cookie });
    expect(logout.status).toBe(200);
    expect(h.db.tables.sessions).toHaveLength(0);
    const after = await call(h, "GET", "/v1/me", { cookie });
    expect(after.status).toBe(401);
  });

  test("second login reuses the same user and org", async () => {
    const h = makeHarness();
    const first = await signIn(h, "ada@example.com");
    const second = await signIn(h, "ada@example.com");
    expect(second.user.id).toBe(first.user.id);
    expect(second.org.id).toBe(first.org.id);
    expect(h.db.tables.users).toHaveLength(1);
    expect(h.db.tables.orgs).toHaveLength(1);
  });

  test("wrong code is rejected, the right code still works after one miss", async () => {
    const h = makeHarness();
    const code = await requestCode(h, "ada@example.com");
    const wrong = code === "000000" ? "111111" : "000000";
    const bad = await call(h, "POST", "/v1/auth/verify", {
      body: { email: "ada@example.com", code: wrong },
    });
    expect(bad.status).toBe(401);
    expect(rec(bad.body.error).code).toBe("invalid_code");
    expect(h.db.tables.sessions).toHaveLength(0);

    const good = await call(h, "POST", "/v1/auth/verify", {
      body: { email: "ada@example.com", code },
    });
    expect(good.status).toBe(200);
  });

  test("five wrong guesses burn the code", async () => {
    const h = makeHarness();
    const code = await requestCode(h, "ada@example.com");
    const wrong = code === "000000" ? "111111" : "000000";
    for (let i = 0; i < 5; i++) {
      const reply = await call(h, "POST", "/v1/auth/verify", {
        body: { email: "ada@example.com", code: wrong },
      });
      expect(reply.status).toBe(401);
    }
    const burned = await call(h, "POST", "/v1/auth/verify", {
      body: { email: "ada@example.com", code },
    });
    expect(burned.status).toBe(401);
    expect(h.db.tables.sessions).toHaveLength(0);
  });

  test("request-code response is identical for known and unknown emails", async () => {
    const h = makeHarness();
    await signIn(h, "ada@example.com");
    const known = await call(h, "POST", "/v1/auth/request-code", { body: { email: "ada@example.com" } });
    const unknown = await call(h, "POST", "/v1/auth/request-code", { body: { email: "nobody@example.com" } });
    expect(known.status).toBe(200);
    expect(unknown.body).toEqual(known.body);
  });

  test("without an email provider the response is the same and no code leaks", async () => {
    const h = makeHarness({ EMAIL_PROVIDER_API_KEY: "", ALERT_FROM_EMAIL: "" });
    const reply = await call(h, "POST", "/v1/auth/request-code", { body: { email: "ada@example.com" } });
    expect(reply.status).toBe(200);
    expect(h.emails).toHaveLength(0);
    expect(JSON.stringify(reply.body)).not.toMatch(/\b\d{6}\b/);
    // A hashed code was still recorded.
    expect(h.db.tables.login_codes).toHaveLength(1);
    expect(String(h.db.tables.login_codes?.[0]?.code_hash)).toMatch(/^[0-9a-f]{64}$/);
  });

  test("protected routes require a valid session cookie", async () => {
    const h = makeHarness();
    const noCookie = await call(h, "GET", "/v1/databases");
    expect(noCookie.status).toBe(401);
    const tampered = await call(h, "GET", "/v1/databases", {
      cookie: "sintry_session=forged-token.deadbeef",
    });
    expect(tampered.status).toBe(401);
    expect(rec(tampered.body.error).code).toBe("unauthorized");
  });
});

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

describe("validation", () => {
  test("bad bodies get 400 with the error shape and nothing is stored", async () => {
    const h = makeHarness();
    const { cookie } = await signIn(h, "ada@example.com");

    const cases: Array<[string, string, unknown]> = [
      ["POST", "/v1/auth/request-code", { email: "not-an-email" }],
      ["POST", "/v1/auth/request-code", { email: "ada@example.com", role: "owner" }],
      ["POST", "/v1/auth/verify", { email: "ada@example.com", code: "12345" }],
      ["POST", "/v1/databases", { connectionString: NEON_POOLER }],
      ["POST", "/v1/databases", { name: "x", connectionString: NEON_POOLER, intervalMinutes: 5 }],
      ["POST", "/v1/databases", { name: "x", connectionString: NEON_POOLER, orgId: "spoof" }],
      ["POST", "/v1/webhooks", { url: "http://example.com/hook" }],
      ["PATCH", "/v1/org", { name: "" }],
    ];
    for (const [method, path, body] of cases) {
      const reply = await call(h, method, path, { cookie, body });
      expect(reply.status).toBe(400);
      expect(typeof rec(reply.body.error).message).toBe("string");
    }
    expect(h.db.tables.databases).toHaveLength(0);
    expect(h.db.tables.webhooks).toHaveLength(0);
  });

  test("invalid JSON is a plain 400", async () => {
    const h = makeHarness();
    const reply = await call(h, "POST", "/v1/auth/request-code", { rawBody: "{nope" });
    expect(reply.status).toBe(400);
    expect(rec(reply.body.error).code).toBe("invalid_json");
  });

  test("unknown routes get the 404 error shape (after auth)", async () => {
    const h = makeHarness();
    const { cookie } = await signIn(h, "ada@example.com");
    const reply = await call(h, "GET", "/v1/nope", { cookie });
    expect(reply.status).toBe(404);
    expect(rec(reply.body.error).code).toBe("not_found");
  });
});

// ---------------------------------------------------------------------------
// Databases
// ---------------------------------------------------------------------------

describe("databases", () => {
  test("test-connection parses, warns about the pooler, and is honest about the live test", async () => {
    const h = makeHarness();
    const { cookie } = await signIn(h, "ada@example.com");
    const reply = await call(h, "POST", "/v1/databases/test-connection", {
      cookie,
      body: {
        connectionString:
          "postgres://postgres.abc:secret-pw@aws-0-eu.pooler.supabase.com:6543/postgres?sslmode=require",
      },
    });
    expect(reply.status).toBe(200);
    expect(reply.body.provider).toBe("supabase");
    expect(reply.body.liveTest).toBe("deferred_to_worker");
    expect(arr(reply.body.warnings as unknown).join(" ")).toContain("6543");
    expect(JSON.stringify(reply.body)).not.toContain("secret-pw");
  });

  test("test-connection rejects a non-Postgres string without echoing it", async () => {
    const h = makeHarness();
    const { cookie } = await signIn(h, "ada@example.com");
    const reply = await call(h, "POST", "/v1/databases/test-connection", {
      cookie,
      body: { connectionString: "mysql://u:secret-pw@db.example.com/app" },
    });
    expect(reply.status).toBe(400);
    expect(JSON.stringify(reply.body)).not.toContain("secret-pw");
  });

  test("create encrypts the connection string, enqueues first backup, audits", async () => {
    const h = makeHarness();
    const { cookie, org } = await signIn(h, "ada@example.com");
    const reply = await createDatabase(h, cookie);
    expect(reply.status).toBe(201);
    expect(reply.body.provider).toBe("neon");
    expect(reply.body.status).toBe("watching");
    expect(reply.body.health).toBe("pending");
    expect(arr(reply.body.warnings as unknown).join(" ")).toContain("-pooler");
    expect(JSON.stringify(reply.body)).not.toContain("customer-db-password");

    const stored = h.db.tables.databases?.[0];
    expect(stored?.org_id).toBe(org.id);
    const encrypted = String(stored?.connection_string_encrypted);
    expect(encrypted).not.toContain("customer-db-password");
    expect(encrypted).not.toBe(NEON_POOLER);
    expect(await decryptString(MASTER_KEY, encrypted)).toBe(NEON_POOLER);
    expect(JSON.stringify(reply.body)).not.toContain(encrypted);

    // Managed storage target was created from env and attached.
    expect(reply.body.storageTargetId).toBe(h.db.tables.storage_targets?.[0]?.id);
    expect(h.db.tables.storage_targets?.[0]?.kind).toBe("managed");
    expect(h.db.tables.storage_targets?.[0]?.credentials_encrypted).toBeNull();

    // Default policy + first backup job + audit event.
    expect(h.db.tables.policies).toHaveLength(1);
    expect(h.db.tables.policies?.[0]?.verification_mode).toBe("every");
    const jobs = h.db.tables.jobs ?? [];
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.kind).toBe("backup");
    expect(rec(jobs[0]?.payload).databaseId).toBe(reply.body.id);
    expect(reply.body.firstBackupJobId).toBe(jobs[0]?.id);
    const audit = h.db.tables.audit_events ?? [];
    expect(audit.map((a) => a.action)).toContain("database.connected");
  });

  test("create without managed storage configured asks for a bucket first", async () => {
    const h = makeHarness({
      STORAGE_ENDPOINT: "",
      STORAGE_BUCKET: "",
      STORAGE_ACCESS_KEY_ID: "",
      STORAGE_SECRET_ACCESS_KEY: "",
    });
    const { cookie } = await signIn(h, "ada@example.com");
    const reply = await createDatabase(h, cookie);
    expect(reply.status).toBe(400);
    expect(rec(reply.body.error).code).toBe("storage_not_configured");
    expect(h.db.tables.databases).toHaveLength(0);
  });

  test("backup-now enqueues a backup job and audits it", async () => {
    const h = makeHarness();
    const { cookie } = await signIn(h, "ada@example.com");
    const created = await createDatabase(h, cookie);
    const id = String(created.body.id);
    const reply = await call(h, "POST", `/v1/databases/${id}/backup-now`, { cookie });
    expect(reply.status).toBe(202);
    expect(reply.body.status).toBe("queued");
    // The first backup from connect is still queued: deduped, not duplicated.
    expect(reply.body.deduped).toBe(true);
    expect(typeof reply.body.backupId).toBe("string");
    const listed = await call(h, "GET", `/v1/databases/${id}/backups`, { cookie });
    expect(arr(listed.body.backups)).toHaveLength(1);
    expect(arr(listed.body.backups)[0]?.id).toBe(reply.body.backupId);
    expect(arr(listed.body.backups)[0]?.status).toBe("queued");
    expect(arr(listed.body.backups)[0]?.stage).toBe("queued");
    const jobs = (h.db.tables.jobs ?? []).filter((j) => j.kind === "backup");
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.id).toBe(reply.body.jobId);
    // Once it finishes, backup-now queues a fresh job.
    if (jobs[0]) jobs[0].status = "succeeded";
    const again = await call(h, "POST", `/v1/databases/${id}/backup-now`, { cookie });
    expect(again.body.deduped).toBe(false);
    expect((h.db.tables.jobs ?? []).filter((j) => j.kind === "backup")).toHaveLength(2);
    expect((h.db.tables.audit_events ?? []).map((a) => a.action)).toContain(
      "database.backup_requested",
    );
  });

  test("patch pauses and resumes; delete permanently deletes even when backups exist", async () => {
    const h = makeHarness();
    const { cookie, org } = await signIn(h, "ada@example.com");
    const created = await createDatabase(h, cookie);
    const id = String(created.body.id);

    const paused = await call(h, "PATCH", `/v1/databases/${id}`, {
      cookie,
      body: { status: "paused", intervalMinutes: 720 },
    });
    expect(paused.status).toBe(200);
    expect(paused.body.health).toBe("paused");
    expect(paused.body.intervalMinutes).toBe(720);

    seedBackup(h, id, String(org.id));
    const deleted = await call(h, "DELETE", `/v1/databases/${id}`, { cookie });
    expect(deleted.status).toBe(200);
    expect(deleted.body.deleted).toBe(true);
    expect(h.db.tables.databases).toHaveLength(0);
    expect((h.db.tables.backups ?? []).filter((b) => b.database_id === id)).toHaveLength(0);
    const gone = await call(h, "GET", `/v1/databases/${id}`, { cookie });
    expect(gone.status).toBe(404);

    const second = await createDatabase(h, cookie, "Scratch");
    const hardDelete = await call(h, "DELETE", `/v1/databases/${String(second.body.id)}`, { cookie });
    expect(hardDelete.body.deleted).toBe(true);
    expect(h.db.tables.databases).toHaveLength(0);
  });

  test("policy get/put round-trips retention and verification mode", async () => {
    const h = makeHarness();
    const { cookie } = await signIn(h, "ada@example.com");
    const created = await createDatabase(h, cookie);
    const id = String(created.body.id);

    const initial = await call(h, "GET", `/v1/databases/${id}/policy`, { cookie });
    expect(initial.status).toBe(200);
    expect(rec(initial.body.retention)).toEqual({
      keepAllHours: 24,
      dailyDays: 7,
      weeklyWeeks: 4,
      monthlyMonths: 6,
    });
    expect(initial.body.verificationMode).toBe("every");

    const put = await call(h, "PUT", `/v1/databases/${id}/policy`, {
      cookie,
      body: { retention: { dailyDays: 14 }, verificationMode: "sampled", intervalFloorMinutes: 60 },
    });
    expect(put.status).toBe(200);
    expect(rec(put.body.retention).dailyDays).toBe(14);
    expect(rec(put.body.retention).keepAllHours).toBe(24);
    expect(put.body.verificationMode).toBe("sampled");
    expect(put.body.intervalFloorMinutes).toBe(60);
    // Scheduler-facing columns stay in sync with the JSON shape.
    expect(h.db.tables.policies?.[0]?.daily_days).toBe(14);

    const bad = await call(h, "PUT", `/v1/databases/${id}/policy`, {
      cookie,
      body: { verificationMode: "sometimes" },
    });
    expect(bad.status).toBe(400);
  });
});

// ---------------------------------------------------------------------------
// Org isolation
// ---------------------------------------------------------------------------

describe("org isolation", () => {
  test("user B cannot read, change or act on user A's database or backup", async () => {
    const h = makeHarness();
    const a = await signIn(h, "ada@example.com");
    const created = await createDatabase(h, a.cookie);
    const databaseId = String(created.body.id);
    const backup = seedBackup(h, databaseId, String(a.org.id));
    const b = await signIn(h, "bob@example.com");

    const attempts: Array<[string, string, unknown?]> = [
      ["GET", `/v1/databases/${databaseId}`],
      ["PATCH", `/v1/databases/${databaseId}`, { status: "paused" }],
      ["DELETE", `/v1/databases/${databaseId}`],
      ["POST", `/v1/databases/${databaseId}/backup-now`],
      ["GET", `/v1/databases/${databaseId}/backups`],
      ["GET", `/v1/databases/${databaseId}/policy`],
      ["PUT", `/v1/databases/${databaseId}/policy`, { verificationMode: "sampled" }],
      ["GET", `/v1/backups/${String(backup.id)}`],
      ["GET", `/v1/backups/${String(backup.id)}/verifications`],
      ["POST", `/v1/backups/${String(backup.id)}/download`],
      [
        "POST",
        `/v1/backups/${String(backup.id)}/restore`,
        { targetConnectionString: "postgres://u:p@db.example.com/app?sslmode=require" },
      ],
      ["POST", `/v1/storage-targets/${String(created.body.storageTargetId)}/test`],
    ];
    for (const [method, path, body] of attempts) {
      const reply = await call(h, method, path, { cookie: b.cookie, ...(body ? { body } : {}) });
      expect(reply.status).toBe(404);
      expect(JSON.stringify(reply.body)).not.toContain("Production");
    }

    const bList = await call(h, "GET", "/v1/databases", { cookie: b.cookie });
    expect(arr(bList.body.databases)).toHaveLength(0);
    const bAlerts = await call(h, "GET", "/v1/alerts", { cookie: b.cookie });
    expect(arr(bAlerts.body.alerts)).toHaveLength(0);
    const bAudit = await call(h, "GET", "/v1/audit-events", { cookie: b.cookie });
    // B only sees B's own events (their login), never A's database activity.
    expect(arr(bAudit.body.auditEvents).map((a) => a.action))
      .not.toContain("database.connected");
    // A's database is untouched and no job was enqueued for B.
    expect(h.db.tables.databases?.[0]?.status).toBe("watching");
    expect((h.db.tables.jobs ?? []).filter((j) => j.kind === "restore")).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Storage targets
// ---------------------------------------------------------------------------

describe("storage targets", () => {
  test("BYO credentials are encrypted, never returned, and the write test passes", async () => {
    const h = makeHarness();
    const { cookie } = await signIn(h, "ada@example.com");
    const created = await call(h, "POST", "/v1/storage-targets", {
      cookie,
      body: {
        kind: "byo",
        name: "My bucket",
        bucket: "my-backups",
        endpoint: "https://s3.example.com",
        region: "eu-central-1",
        accessKeyId: "byo-access-key",
        secretAccessKey: "byo-secret-key",
      },
    });
    expect(created.status).toBe(201);
    expect(JSON.stringify(created.body)).not.toContain("byo-secret-key");
    expect(JSON.stringify(created.body)).not.toContain("byo-access-key");

    const stored = (h.db.tables.storage_targets ?? []).find((t) => t.kind === "byo");
    const encrypted = String(stored?.credentials_encrypted);
    expect(encrypted).not.toContain("byo-secret-key");
    expect(JSON.parse(await decryptString(MASTER_KEY, encrypted)) as unknown).toEqual({
      accessKeyId: "byo-access-key",
      secretAccessKey: "byo-secret-key",
    });

    const list = await call(h, "GET", "/v1/storage-targets", { cookie });
    const kinds = arr(list.body.storageTargets).map((t) => t.kind).sort();
    expect(kinds).toEqual(["byo", "managed"]);

    const tested = await call(h, "POST", `/v1/storage-targets/${String(created.body.id)}/test`, {
      cookie,
    });
    expect(tested.status).toBe(200);
    expect(tested.body.ok).toBe(true);
    expect(h.storageRequests.map((r) => r.method)).toEqual(["PUT", "DELETE"]);
    expect(h.storageRequests[0]?.url).toContain("https://s3.example.com/my-backups/.sintry-probe/");
  });
});

// ---------------------------------------------------------------------------
// Backups, download, restore
// ---------------------------------------------------------------------------

describe("backups", () => {
  test("history, detail and verifications are listed; download is presigned and audited", async () => {
    const h = makeHarness();
    const { cookie, org } = await signIn(h, "ada@example.com");
    const created = await createDatabase(h, cookie);
    const databaseId = String(created.body.id);
    const backup = seedBackup(h, databaseId, String(org.id));
    h.db.seed("verifications", {
      id: crypto.randomUUID(),
      org_id: org.id,
      backup_id: backup.id,
      database_id: databaseId,
      status: "passed",
      started_at: new Date().toISOString(),
      finished_at: new Date().toISOString(),
      duration_ms: 4200,
      check_results: { pg_restore: "passed", object_counts: "passed" },
      error: null,
    });

    const history = await call(h, "GET", `/v1/databases/${databaseId}/backups`, { cookie });
    expect(history.status).toBe(200);
    // Seeded succeeded backup + the queued first backup from connect.
    expect(arr(history.body.backups)).toHaveLength(2);
    const succeeded = arr(history.body.backups).find((b) => b.status === "succeeded");
    expect(succeeded?.stage).toBe("verified");

    const detail = await call(h, "GET", `/v1/backups/${String(backup.id)}`, { cookie });
    expect(detail.status).toBe(200);
    expect(detail.body.databaseName).toBe("Production");
    expect(JSON.stringify(detail.body)).not.toContain("customer-db-password");

    const verifications = await call(h, "GET", `/v1/backups/${String(backup.id)}/verifications`, {
      cookie,
    });
    expect(arr(verifications.body.verifications)[0]?.status).toBe("passed");
    expect(rec(arr(verifications.body.verifications)[0]?.checks).pg_restore).toBe("passed");

    // Fresh verified backup within twice the interval => healthy.
    const list = await call(h, "GET", "/v1/databases", { cookie });
    expect(arr(list.body.databases)[0]?.health).toBe("healthy");

    const download = await call(h, "POST", `/v1/backups/${String(backup.id)}/download`, { cookie });
    expect(download.status).toBe(200);
    expect(download.body.expiresInSeconds).toBe(900);
    const url = String(download.body.url);
    expect(url).toContain("https://storage.example.com/sintry-managed/backups/");
    expect(url).toContain("X-Amz-Expires=900");
    expect(url).toContain("X-Amz-Signature=");
    expect((h.db.tables.audit_events ?? []).map((a) => a.action)).toContain("backup.downloaded");
  });

  test("a failed backup cannot be downloaded or restored", async () => {
    const h = makeHarness();
    const { cookie, org } = await signIn(h, "ada@example.com");
    const created = await createDatabase(h, cookie);
    const backup = seedBackup(h, String(created.body.id), String(org.id), {
      status: "failed",
      object_key: null,
      error: "connection refused",
    });
    const download = await call(h, "POST", `/v1/backups/${String(backup.id)}/download`, { cookie });
    expect(download.status).toBe(409);
    const restore = await call(h, "POST", `/v1/backups/${String(backup.id)}/restore`, {
      cookie,
      body: { targetConnectionString: "postgres://u:p@db.example.com/app?sslmode=require" },
    });
    expect(restore.status).toBe(409);
  });

  test("restore enqueues an encrypted target and audits; overwriting source needs the typed name", async () => {
    const h = makeHarness();
    const { cookie, org } = await signIn(h, "ada@example.com");
    const created = await createDatabase(h, cookie);
    const backup = seedBackup(h, String(created.body.id), String(org.id));

    const target = "postgres://restore_user:target-password@db.example.com/restored?sslmode=require";
    const reply = await call(h, "POST", `/v1/backups/${String(backup.id)}/restore`, {
      cookie,
      body: { targetConnectionString: target },
    });
    expect(reply.status).toBe(202);
    const job = (h.db.tables.jobs ?? []).find((j) => j.kind === "restore");
    expect(job?.id).toBe(reply.body.jobId);
    const payload = rec(job?.payload);
    expect(payload.backupId).toBe(backup.id);
    const encrypted = String(payload.targetConnectionStringEncrypted);
    expect(encrypted).not.toContain("target-password");
    expect(await decryptString(MASTER_KEY, encrypted)).toBe(target);
    expect((h.db.tables.audit_events ?? []).map((a) => a.action)).toContain(
      "backup.restore_requested",
    );

    // Same host+database as the source (the Neon pooler string's database).
    const sourceTarget =
      "postgres://sintry_backup:other-pw@ep-cool-rain-1-pooler.eu-central-1.aws.neon.tech/neondb?sslmode=require";
    const unconfirmed = await call(h, "POST", `/v1/backups/${String(backup.id)}/restore`, {
      cookie,
      body: { targetConnectionString: sourceTarget },
    });
    expect(unconfirmed.status).toBe(400);
    expect(rec(unconfirmed.body.error).code).toBe("restore_confirmation_required");

    if (job) job.status = "succeeded";
    const confirmed = await call(h, "POST", `/v1/backups/${String(backup.id)}/restore`, {
      cookie,
      body: { targetConnectionString: sourceTarget, confirmDatabaseName: "neondb" },
    });
    expect(confirmed.status).toBe(202);
    // Restoring over the source first queues a labeled pre-restore safety
    // backup, and the restore job carries it so the worker can block if
    // the safety backup fails.
    expect(typeof confirmed.body.safetyBackupId).toBe("string");
    const safety = (h.db.tables.backups ?? []).find((b) => b.id === confirmed.body.safetyBackupId);
    expect(safety?.kind).toBe("pre_restore");
    expect(String(safety?.label)).toContain("Pre-restore");
    const restoreJobs = (h.db.tables.jobs ?? []).filter((j) => j.kind === "restore");
    expect(rec(restoreJobs.at(-1)?.payload).safetyBackupId).toBe(confirmed.body.safetyBackupId);
  });

  test("rollback to a restore point needs typed name and queues safety snapshot", async () => {
    const h = makeHarness();
    const { cookie, org } = await signIn(h, "ada@example.com");
    const created = await createDatabase(h, cookie);
    const backup = seedBackup(h, String(created.body.id), String(org.id));

    const unconfirmed = await call(h, "POST", `/v1/backups/${String(backup.id)}/rollback`, {
      cookie, body: {},
    });
    expect(unconfirmed.status).toBe(400);

    const reply = await call(h, "POST", `/v1/backups/${String(backup.id)}/rollback`, {
      cookie, body: { confirmDatabaseName: "Production" },
    });
    expect(reply.status).toBe(202);
    expect(typeof reply.body.safetyBackupId).toBe("string");
    const job = (h.db.tables.jobs ?? []).find((j) => j.kind === "restore");
    expect(rec(job?.payload).backupId).toBe(backup.id);
    expect(rec(job?.payload).safetyBackupId).toBe(reply.body.safetyBackupId);
    // Target is the stored source connection, encrypted, never plaintext.
    const encrypted = String(rec(job?.payload).targetConnectionStringEncrypted);
    expect(encrypted).not.toContain("customer-db-password");
    expect(await decryptString(MASTER_KEY, encrypted)).toContain("neon.tech");
  });
});

// ---------------------------------------------------------------------------
// Webhooks, alerts, audit
// ---------------------------------------------------------------------------

describe("webhooks, alerts, audit", () => {
  test("webhook secret is returned once and stored encrypted", async () => {
    const h = makeHarness();
    const { cookie } = await signIn(h, "ada@example.com");
    const created = await call(h, "POST", "/v1/webhooks", {
      cookie,
      body: { url: "https://example.com/sintry-hook" },
    });
    expect(created.status).toBe(201);
    const secret = String(created.body.secret);
    expect(secret).toStartWith("whsec_");

    const stored = h.db.tables.webhooks?.[0];
    expect(String(stored?.secret_encrypted)).not.toContain(secret);
    expect(await decryptString(MASTER_KEY, String(stored?.secret_encrypted))).toBe(secret);

    const list = await call(h, "GET", "/v1/webhooks", { cookie });
    expect(arr(list.body.webhooks)).toHaveLength(1);
    expect(JSON.stringify(list.body)).not.toContain(secret);

    const removed = await call(h, "DELETE", `/v1/webhooks/${String(created.body.id)}`, { cookie });
    expect(removed.body.deleted).toBe(true);
    const again = await call(h, "DELETE", `/v1/webhooks/${String(created.body.id)}`, { cookie });
    expect(again.status).toBe(404);
  });

  test("alerts and audit events are listed for the org", async () => {
    const h = makeHarness();
    const { cookie, org } = await signIn(h, "ada@example.com");
    const created = await createDatabase(h, cookie);
    h.db.seed("alerts", {
      id: crypto.randomUUID(),
      org_id: org.id,
      database_id: created.body.id,
      rule: "backup_overdue",
      status: "open",
      message: "No successful backup within twice the interval.",
      channels_notified: ["email"],
      opened_at: new Date().toISOString(),
      resolved_at: null,
    });

    const alerts = await call(h, "GET", "/v1/alerts", { cookie });
    expect(alerts.status).toBe(200);
    expect(arr(alerts.body.alerts)[0]?.rule).toBe("backup_overdue");
    expect(arr(alerts.body.alerts)[0]?.databaseName).toBe("Production");

    const audit = await call(h, "GET", "/v1/audit-events?limit=10", { cookie });
    expect(arr(audit.body.auditEvents).map((a) => a.action)).toContain("database.connected");
    const badLimit = await call(h, "GET", "/v1/audit-events?limit=0", { cookie });
    expect(badLimit.status).toBe(400);
  });
});


// ---------------------------------------------------------------------------
// Team members + invites (v16)
// ---------------------------------------------------------------------------

describe("team members and invites", () => {
  test("owner invites, invitee signs in into the same org with the invited role", async () => {
    const h = makeHarness();
    const owner = await signIn(h, "ada@example.com");

    const invited = await call(h, "POST", "/v1/team/invites", {
      cookie: owner.cookie,
      body: { email: "Grace@Example.com", role: "admin" },
    });
    expect(invited.status).toBe(201);
    expect(rec(invited.body.invite).email).toBe("grace@example.com");
    expect(rec(invited.body.invite).role).toBe("admin");
    expect(rec(invited.body.invite).status).toBe("pending");
    expect(h.emails.at(-1)?.to).toEqual(["grace@example.com"]);

    const team = await call(h, "GET", "/v1/team", { cookie: owner.cookie });
    expect(arr(team.body.members).map((m) => m.email)).toEqual(["ada@example.com"]);
    expect(arr(team.body.invites)).toHaveLength(1);

    const grace = await signIn(h, "grace@example.com");
    expect(grace.org.id).toBe(owner.org.id);
    expect(grace.user.role).toBe("admin");
    expect(h.db.tables.orgs).toHaveLength(1);

    const after = await call(h, "GET", "/v1/team", { cookie: owner.cookie });
    expect(arr(after.body.members).map((m) => m.email).sort())
      .toEqual(["ada@example.com", "grace@example.com"]);
    expect(arr(after.body.invites)).toHaveLength(0);
    expect((h.db.tables.audit_events ?? []).map((a) => a.action))
      .toContain("team.invited");
    expect((h.db.tables.audit_events ?? []).map((a) => a.action))
      .toContain("team.joined");
  });

  test("member cannot invite; existing accounts and duplicates are rejected honestly", async () => {
    const h = makeHarness();
    const owner = await signIn(h, "ada@example.com");
    await call(h, "POST", "/v1/team/invites", {
      cookie: owner.cookie, body: { email: "mem@example.com", role: "member" },
    });
    const member = await signIn(h, "mem@example.com");
    const denied = await call(h, "POST", "/v1/team/invites", {
      cookie: member.cookie, body: { email: "x@example.com", role: "member" },
    });
    expect(denied.status).toBe(403);

    const existing = await call(h, "POST", "/v1/team/invites", {
      cookie: owner.cookie, body: { email: "mem@example.com", role: "member" },
    });
    expect(existing.status).toBe(409);

    const other = await signIn(h, "other@example.com");
    expect(other.org.id).not.toBe(owner.org.id);
    const crossOrg = await call(h, "POST", "/v1/team/invites", {
      cookie: owner.cookie, body: { email: "other@example.com", role: "member" },
    });
    expect(crossOrg.status).toBe(409);
  });

  test("revoke invite and remove member; owner and self are protected", async () => {
    const h = makeHarness();
    const owner = await signIn(h, "ada@example.com");
    const invited = await call(h, "POST", "/v1/team/invites", {
      cookie: owner.cookie, body: { email: "pending@example.com", role: "member" },
    });
    const revoked = await call(h, "DELETE",
      `/v1/team/invites/${String(rec(invited.body.invite).id)}`, { cookie: owner.cookie });
    expect(revoked.body.deleted).toBe(true);

    await call(h, "POST", "/v1/team/invites", {
      cookie: owner.cookie, body: { email: "mem@example.com", role: "member" },
    });
    const member = await signIn(h, "mem@example.com");
    const removeSelf = await call(h, "DELETE",
      `/v1/team/members/${String(owner.user.id)}`, { cookie: owner.cookie });
    expect(removeSelf.status).toBe(400);
    const removed = await call(h, "DELETE",
      `/v1/team/members/${String(member.user.id)}`, { cookie: owner.cookie });
    expect(removed.body.deleted).toBe(true);
    const meAfter = await call(h, "GET", "/v1/me", { cookie: member.cookie });
    expect(meAfter.status).toBe(401);
  });

  test("username can be set and is returned by me", async () => {
    const h = makeHarness();
    const { cookie } = await signIn(h, "ada@example.com");
    const patched = await call(h, "PATCH", "/v1/me", {
      cookie, body: { name: "Ada Lovelace" },
    });
    expect(patched.status).toBe(200);
    expect(rec(patched.body.user).name).toBe("Ada Lovelace");
    const me = await call(h, "GET", "/v1/me", { cookie });
    expect(rec(me.body.user).name).toBe("Ada Lovelace");
  });
});

// ---------------------------------------------------------------------------
// Health derivation
// ---------------------------------------------------------------------------

describe("deriveHealthState", () => {
  const now = new Date("2026-12-21T12:00:00Z");
  const base = {
    status: "watching",
    intervalMinutes: 360,
    lastBackupStatus: "succeeded",
    lastSuccessAt: new Date(now.getTime() - 60 * 60 * 1000),
    lastVerifiedAt: new Date(now.getTime() - 60 * 60 * 1000),
    lastVerificationStatus: "passed",
    hasOpenAlert: false,
  };

  test("healthy only with a fresh verified backup", () => {
    expect(deriveHealthState(base, now)).toBe("healthy");
    // Succeeded but never verified: never healthy.
    expect(
      deriveHealthState({ ...base, lastVerifiedAt: null, lastVerificationStatus: null }, now),
    ).toBe("degraded");
    // Verification too old for twice the interval (sampled/overdue).
    expect(
      deriveHealthState(
        { ...base, lastVerifiedAt: new Date(now.getTime() - 13 * 60 * 60 * 1000) },
        now,
      ),
    ).toBe("degraded");
    // Backup overdue.
    expect(
      deriveHealthState(
        { ...base, lastSuccessAt: new Date(now.getTime() - 13 * 60 * 60 * 1000) },
        now,
      ),
    ).toBe("degraded");
    // Open alert blocks healthy.
    expect(deriveHealthState({ ...base, hasOpenAlert: true }, now)).toBe("degraded");
  });

  test("pending, failing and paused", () => {
    expect(
      deriveHealthState(
        { ...base, lastBackupStatus: null, lastSuccessAt: null, lastVerifiedAt: null },
        now,
      ),
    ).toBe("pending");
    expect(
      deriveHealthState(
        { ...base, lastBackupStatus: "running", lastSuccessAt: null, lastVerifiedAt: null },
        now,
      ),
    ).toBe("pending");
    expect(deriveHealthState({ ...base, lastBackupStatus: "failed" }, now)).toBe("failing");
    expect(deriveHealthState({ ...base, lastVerificationStatus: "failed" }, now)).toBe("failing");
    expect(deriveHealthState({ ...base, status: "broken" }, now)).toBe("failing");
    expect(deriveHealthState({ ...base, status: "paused" }, now)).toBe("paused");
  });
});

// ---------------------------------------------------------------------------
// Completeness audit fixes
// ---------------------------------------------------------------------------

async function inviteAndJoin(
  h: Harness,
  ownerCookie: string,
  email: string,
  role: "admin" | "member",
): Promise<{ cookie: string; user: Json; org: Json }> {
  const invited = await call(h, "POST", "/v1/team/invites", {
    cookie: ownerCookie,
    body: { email, role },
  });
  expect(invited.status).toBe(201);
  return signIn(h, email);
}

describe("role matrix", () => {
  test("member is read + backup-now only; admin manages; owner-only destructive", async () => {
    const h = makeHarness();
    const owner = await signIn(h, "ada@example.com");
    const created = await createDatabase(h, owner.cookie);
    const databaseId = String(created.body.id);
    const backup = seedBackup(h, databaseId, String(owner.org.id), {
      manifest: {
        backupId: "x", wrappedDataKey: "SECRET-WRAPPED", objectKey: "secret/key",
        postgresVersion: "16.4",
      },
    });
    const admin = await inviteAndJoin(h, owner.cookie, "admin@example.com", "admin");
    const member = await inviteAndJoin(h, owner.cookie, "mem@example.com", "member");

    // Member: reads + backup-now work.
    expect((await call(h, "GET", "/v1/databases", { cookie: member.cookie })).status).toBe(200);
    const memberBackup = await call(h, "POST", `/v1/databases/${databaseId}/backup-now`, {
      cookie: member.cookie,
    });
    expect(memberBackup.status).toBe(202);
    // Member: everything else is 403.
    for (const [method, path, body] of [
      ["POST", "/v1/databases", { name: "x", connectionString: NEON_POOLER }],
      ["POST", "/v1/databases/test-connection", { connectionString: NEON_POOLER }],
      ["PATCH", `/v1/databases/${databaseId}`, { status: "paused" }],
      ["PUT", `/v1/databases/${databaseId}/policy`, { verificationMode: "sampled" }],
      ["POST", "/v1/storage-targets", { kind: "managed" }],
      ["POST", "/v1/webhooks", { url: "https://example.com/hook" }],
      ["PATCH", "/v1/org", { name: "Nope" }],
      ["DELETE", `/v1/databases/${databaseId}`],
      ["POST", `/v1/backups/${String(backup.id)}/download`],
      ["POST", `/v1/backups/${String(backup.id)}/restore`,
        { targetConnectionString: "postgres://u:p@db.example.com/app?sslmode=require" }],
      ["GET", `/v1/backups/${String(backup.id)}/manifest`],
    ] as Array<[string, string, unknown?]>) {
      const reply = await call(h, method, path, {
        cookie: member.cookie, ...(body ? { body } : {}),
      });
      expect(reply.status).toBe(403);
    }
    // Backup serializer never leaks wrappedDataKey/objectKey.
    const detail = await call(h, "GET", `/v1/backups/${String(backup.id)}`, {
      cookie: member.cookie,
    });
    expect(JSON.stringify(detail.body)).not.toContain("SECRET-WRAPPED");
    expect(JSON.stringify(detail.body)).not.toContain("secret/key");
    expect(detail.body.objectKey).toBeUndefined();

    // Admin: manage yes, owner-only no.
    expect((await call(h, "PATCH", `/v1/databases/${databaseId}`, {
      cookie: admin.cookie, body: { status: "paused" },
    })).status).toBe(200);
    expect((await call(h, "PATCH", `/v1/databases/${databaseId}`, {
      cookie: admin.cookie, body: { status: "watching" },
    })).status).toBe(200);
    for (const [method, path, body] of [
      ["PATCH", "/v1/org", { name: "Nope" }],
      ["DELETE", `/v1/databases/${databaseId}`],
      ["POST", `/v1/backups/${String(backup.id)}/download`],
      ["GET", `/v1/backups/${String(backup.id)}/manifest`],
      ["POST", "/v1/team/invites", { email: "boss@example.com", role: "admin" }],
    ] as Array<[string, string, unknown?]>) {
      const reply = await call(h, method, path, {
        cookie: admin.cookie, ...(body ? { body } : {}),
      });
      expect(reply.status).toBe(403);
    }
    // Admin can invite a member; owner can download + manifest.
    expect((await call(h, "POST", "/v1/team/invites", {
      cookie: admin.cookie, body: { email: "newmem@example.com", role: "member" },
    })).status).toBe(201);
    const manifest = await call(h, "GET", `/v1/backups/${String(backup.id)}/manifest`, {
      cookie: owner.cookie,
    });
    expect(manifest.status).toBe(200);
    expect(rec(manifest.body.manifest).wrappedDataKey).toBe("SECRET-WRAPPED");
    expect(manifest.headers.get("cache-control")).toContain("no-store");
  });

  test("admin cannot revoke an admin invite or remove an admin", async () => {
    const h = makeHarness();
    const owner = await signIn(h, "ada@example.com");
    const admin = await inviteAndJoin(h, owner.cookie, "admin@example.com", "admin");
    const invited = await call(h, "POST", "/v1/team/invites", {
      cookie: owner.cookie, body: { email: "boss2@example.com", role: "admin" },
    });
    const inviteId = String(rec(invited.body.invite).id);
    const revoke = await call(h, "DELETE", `/v1/team/invites/${inviteId}`, {
      cookie: admin.cookie,
    });
    expect(revoke.status).toBe(403);
    const remove = await call(h, "DELETE", `/v1/team/members/${String(admin.user.id)}`, {
      cookie: admin.cookie,
    });
    expect(remove.status).toBe(400); // self-removal guard fires first
  });
});

describe("SSRF + transport guards", () => {
  test("private hosts and weak sslmode are rejected at create/webhook/storage", async () => {
    const h = makeHarness();
    const { cookie } = await signIn(h, "ada@example.com");
    for (const connectionString of [
      "postgres://u:p@127.0.0.1:5432/db?sslmode=require",
      "postgres://u:p@169.254.169.254/db?sslmode=require",
      "postgres://u:p@db.example.com/db?sslmode=disable",
      "postgres://u:p@db.example.com/db",
      "postgres://u:p@db.example.com/db?sslmode=require&host=10.0.0.1",
    ]) {
      const reply = await call(h, "POST", "/v1/databases", {
        cookie, body: { name: "x", connectionString },
      });
      expect(reply.status).toBe(400);
    }
    expect(h.db.tables.databases).toHaveLength(0);
    const hook = await call(h, "POST", "/v1/webhooks", {
      cookie, body: { url: "https://169.254.169.254/latest/meta-data" },
    });
    expect(hook.status).toBe(400);
    const storage = await call(h, "POST", "/v1/storage-targets", {
      cookie,
      body: {
        kind: "byo", bucket: "b", endpoint: "http://s3.example.com",
        accessKeyId: "k", secretAccessKey: "s",
      },
    });
    expect(storage.status).toBe(400);
    const storagePrivate = await call(h, "POST", "/v1/storage-targets", {
      cookie,
      body: {
        kind: "byo", bucket: "b", endpoint: "https://10.0.0.5:9000",
        accessKeyId: "k", secretAccessKey: "s",
      },
    });
    expect(storagePrivate.status).toBe(400);
  });

  test("allow-private flag permits seeded preview hosts", async () => {
    const h = makeHarness({ SINTRY_ALLOW_PRIVATE_HOSTS: "1" });
    const { cookie } = await signIn(h, "ada@example.com");
    const reply = await call(h, "POST", "/v1/databases", {
      cookie,
      body: { name: "seeded", connectionString: "postgres://u:p@172.20.0.5:5432/app" },
    });
    expect(reply.status).toBe(201);
  });
});

describe("CSRF, headers, body limit", () => {
  test("cross-origin mutations are rejected; security headers present", async () => {
    const h = makeHarness();
    const { cookie } = await signIn(h, "ada@example.com");
    const evil = await call(h, "PATCH", "/v1/org", {
      cookie, body: { name: "Evil" },
      headers: { origin: "https://evil.example.com", host: "app.example.com" },
    });
    expect(evil.status).toBe(403);
    const fetchSite = await call(h, "PATCH", "/v1/org", {
      cookie, body: { name: "Evil" },
      headers: { "sec-fetch-site": "cross-site" },
    });
    expect(fetchSite.status).toBe(403);
    const ok = await call(h, "GET", "/v1/me", { cookie });
    expect(ok.headers.get("x-content-type-options")).toBe("nosniff");
    expect(ok.headers.get("content-security-policy")).toContain("frame-ancestors");
    expect(ok.headers.get("referrer-policy")).toBeTruthy();
    const big = await call(h, "POST", "/v1/auth/request-code", {
      rawBody: JSON.stringify({ email: `${"a".repeat(70_000)}@example.com` }),
    });
    expect(big.status).toBe(413);
  });
});

describe("invite expiry", () => {
  test("expired invite is cleaned, re-invite works, sign-in gets a notice", async () => {
    const h = makeHarness();
    const owner = await signIn(h, "ada@example.com");
    const invited = await call(h, "POST", "/v1/team/invites", {
      cookie: owner.cookie, body: { email: "late@example.com", role: "member" },
    });
    expect(invited.status).toBe(201);
    const row = h.db.tables.org_invites?.[0];
    if (row) row.expires_at = new Date(Date.now() - 1000).toISOString();
    // Sign-in with expired invite: own workspace + notice, no 500.
    const code = await requestCode(h, "late@example.com");
    const reply = await call(h, "POST", "/v1/auth/verify", {
      body: { email: "late@example.com", code },
    });
    expect(reply.status).toBe(200);
    expect(rec(reply.body.org).id).not.toBe(owner.org.id);
    expect(String(reply.body.inviteNotice ?? "")).toContain("expired");
    // Re-inviting someone else whose invite expired replaces it cleanly.
    await call(h, "POST", "/v1/team/invites", {
      cookie: owner.cookie, body: { email: "late2@example.com", role: "member" },
    });
    const row2 = (h.db.tables.org_invites ?? []).find((r) => r.email === "late2@example.com");
    if (row2) row2.expires_at = new Date(Date.now() - 1000).toISOString();
    const reinvite = await call(h, "POST", "/v1/team/invites", {
      cookie: owner.cookie, body: { email: "late2@example.com", role: "admin" },
    });
    expect(reinvite.status).toBe(201);
    expect(rec(reinvite.body.invite).role).toBe("admin");
  });
});

describe("pagination + lifecycle endpoints", () => {
  test("backups and audit paginate with nextCursor", async () => {
    const h = makeHarness();
    const { cookie, org } = await signIn(h, "ada@example.com");
    const created = await createDatabase(h, cookie);
    const databaseId = String(created.body.id);
    for (let i = 0; i < 5; i++) {
      seedBackup(h, databaseId, String(org.id), {
        created_at: new Date(Date.now() - i * 60_000).toISOString(),
      });
    }
    const page1 = await call(h, "GET", `/v1/databases/${databaseId}/backups?limit=2`, { cookie });
    expect(arr(page1.body.backups)).toHaveLength(2);
    expect(typeof page1.body.nextCursor).toBe("string");
    const page2 = await call(
      h, "GET",
      `/v1/databases/${databaseId}/backups?limit=2&cursor=${encodeURIComponent(String(page1.body.nextCursor))}`,
      { cookie },
    );
    expect(arr(page2.body.backups)).toHaveLength(2);
    const ids = new Set([
      ...arr(page1.body.backups).map((b) => b.id),
      ...arr(page2.body.backups).map((b) => b.id),
    ]);
    expect(ids.size).toBe(4);
    const bad = await call(h, "GET", `/v1/databases/${databaseId}/backups?cursor=garbage`, { cookie });
    expect(bad.status).toBe(400);
    const audit = await call(h, "GET", "/v1/audit-events?limit=1", { cookie });
    expect(arr(audit.body.auditEvents)).toHaveLength(1);
    expect(typeof audit.body.nextCursor).toBe("string");
  });

  test("connection rotation, storage patch/delete, webhook test, alert ack/resolve, job status", async () => {
    const h = makeHarness();
    const { cookie, org } = await signIn(h, "ada@example.com");
    const created = await createDatabase(h, cookie);
    const databaseId = String(created.body.id);

    const rotated = await call(h, "PATCH", `/v1/databases/${databaseId}`, {
      cookie,
      body: {
        connectionString:
          "postgres://sintry_backup:new-pw@db2.example.com:5432/app?sslmode=require",
      },
    });
    expect(rotated.status).toBe(200);
    const stored = h.db.tables.databases?.[0];
    expect(await decryptString(MASTER_KEY, String(stored?.connection_string_encrypted)))
      .toContain("db2.example.com");
    expect((h.db.tables.audit_events ?? []).map((a) => a.action))
      .toContain("database.connection_rotated");

    // Storage: create BYO, patch name, delete blocked while in use.
    const byo = await call(h, "POST", "/v1/storage-targets", {
      cookie,
      body: {
        kind: "byo", name: "Mine", bucket: "my-bucket",
        endpoint: "https://s3.example.com", accessKeyId: "k1", secretAccessKey: "s1",
      },
    });
    expect(byo.status).toBe(201);
    const patchedStorage = await call(h, "PATCH", `/v1/storage-targets/${String(byo.body.id)}`, {
      cookie, body: { name: "Renamed" },
    });
    expect(patchedStorage.status).toBe(200);
    expect(patchedStorage.body.name).toBe("Renamed");
    await call(h, "PATCH", `/v1/databases/${databaseId}`, {
      cookie, body: { storageTargetId: String(byo.body.id) },
    });
    const blocked = await call(h, "DELETE", `/v1/storage-targets/${String(byo.body.id)}`, { cookie });
    expect(blocked.status).toBe(409);

    // Webhook test delivery.
    const hook = await call(h, "POST", "/v1/webhooks", {
      cookie, body: { url: "https://example.com/hook", events: ["alert.opened"] },
    });
    expect(hook.status).toBe(201);
    const tested = await call(h, "POST", `/v1/webhooks/${String(hook.body.id)}/test`, { cookie });
    expect(tested.status).toBe(200);
    expect(tested.body.ok).toBe(true);

    // Alert ack + resolve.
    const alert = h.db.seed("alerts", {
      id: crypto.randomUUID(), org_id: org.id, database_id: databaseId,
      rule: "backup_overdue", status: "open", message: "overdue",
      channels_notified: [], opened_at: new Date().toISOString(), resolved_at: null,
    });
    const acked = await call(h, "POST", `/v1/alerts/${String(alert.id)}/ack`, { cookie });
    expect(acked.status).toBe(200);
    expect(acked.body.status).toBe("acknowledged");
    const resolved = await call(h, "POST", `/v1/alerts/${String(alert.id)}/resolve`, { cookie });
    expect(resolved.status).toBe(200);
    expect(resolved.body.status).toBe("resolved");

    // Job status is org-scoped and hides payload secrets.
    const jobId = String(created.body.firstBackupJobId);
    const job = await call(h, "GET", `/v1/jobs/${jobId}`, { cookie });
    expect(job.status).toBe(200);
    expect(job.body.kind).toBe("backup");
    expect(JSON.stringify(job.body)).not.toContain("targetConnectionStringEncrypted");
    const other = await signIn(h, "bob@example.com");
    expect((await call(h, "GET", `/v1/jobs/${jobId}`, { cookie: other.cookie })).status).toBe(404);
  });

  test("paused backup-now, retention all-zero, interval floor cross-check", async () => {
    const h = makeHarness();
    const { cookie } = await signIn(h, "ada@example.com");
    const created = await createDatabase(h, cookie);
    const databaseId = String(created.body.id);
    await call(h, "PATCH", `/v1/databases/${databaseId}`, {
      cookie, body: { status: "paused" },
    });
    const paused = await call(h, "POST", `/v1/databases/${databaseId}/backup-now`, { cookie });
    expect(paused.status).toBe(409);
    const zero = await call(h, "PUT", `/v1/databases/${databaseId}/policy`, {
      cookie,
      body: { retention: { keepAllHours: 0, dailyDays: 0, weeklyWeeks: 0, monthlyMonths: 0 } },
    });
    expect(zero.status).toBe(400);
    const floor = await call(h, "PUT", `/v1/databases/${databaseId}/policy`, {
      cookie, body: { intervalFloorMinutes: 10080 },
    });
    expect(floor.status).toBe(400);
  });
});
