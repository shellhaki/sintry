import { Hono, type Context, type Next } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { z } from "zod";
import {
  SintryError,
  type Db,
  type HealthState,
  type Provider,
} from "../contracts.ts";
import { managedStorageConfigured, type Env } from "../env.ts";
import { parseConnectionString } from "../connection.ts";
import { decryptString, encryptString } from "../crypto/index.ts";
import { enqueue, enqueueIfAbsent } from "../queue/index.ts";
import { validateHttpUrlTarget } from "../ssrf.ts";
import { decodeCursor, pageOf, type Cursor } from "../pagination.ts";
import { deliverWebhook } from "../webhooks.ts";
import { S3Storage } from "../storage/index.ts";
import { allowedOrigins, sessionCookieOptions } from "../deploy-config.ts";

/**
 * Sintry HTTP API (Cloudflare Workers / Bun dev). Routes under /v1.
 *
 * Security posture (docs/spec/security.md, hstack security guide):
 * - Session-cookie auth before every protected handler; the cookie carries a
 *   random token plus an HMAC signature, and only an HMAC of the token is
 *   stored in the database.
 * - Every query that touches tenant data is scoped by the caller's org_id;
 *   a record in another org is indistinguishable from a missing one (404).
 * - Every body/param is Zod-validated with strict objects (no mass
 *   assignment). Responses are built by explicit mappers, so encrypted
 *   credentials, hashes and connection strings never leave.
 * - Errors are { error: { code, message } } in plain words; stack traces,
 *   SQL and provider errors are never returned.
 */

export interface AppDeps {
  db: Db;
  env: Env;
  fetchFn?: typeof fetch;
}

type Variables = {
  userId: string;
  orgId: string;
  email: string;
  name: string | null;
  role: string;
};
type AppContext = Context<{ Variables: Variables }>;

const SESSION_COOKIE = "sintry_session";
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const LOGIN_CODE_TTL_MS = 10 * 60 * 1000;
const LOGIN_CODE_MAX_PER_HOUR = 5;
const DOWNLOAD_TTL_SECONDS = 15 * 60;
const DEFAULT_INTERVAL_MINUTES = 24 * 60;

export const DEFAULT_RETENTION = {
  keepAllHours: 24,
  dailyDays: 7,
  weeklyWeeks: 4,
  monthlyMonths: 6,
} as const;
export type Retention = typeof DEFAULT_RETENTION;

// ---------------------------------------------------------------------------
// Small pure helpers (WebCrypto only; no Node APIs, no Buffer)
// ---------------------------------------------------------------------------

const encoder = new TextEncoder();

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function randomToken(byteLength = 32): string {
  return base64Url(crypto.getRandomValues(new Uint8Array(byteLength)));
}

function randomLoginCode(): string {
  // Rejection sampling so every 6-digit code is equally likely.
  const limit = Math.floor(0x1_0000_0000 / 1_000_000) * 1_000_000;
  for (;;) {
    const value = crypto.getRandomValues(new Uint32Array(1))[0] ?? 0;
    if (value < limit) return String(value % 1_000_000).padStart(6, "0");
  }
}

async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(message));
  return [...new Uint8Array(signature)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Constant-time string comparison for signatures. */
function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function toIso(value: string | Date | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toNumberOrNull(value: number | string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function parseJsonColumn(value: unknown): unknown {
  if (typeof value !== "string") return value ?? null;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
}

function notFound(what: string): SintryError {
  return new SintryError("not_found", `${what} not found.`, 404);
}

// ---------------------------------------------------------------------------
// Health state (docs/spec/api-and-dashboard.md#health-states)
// ---------------------------------------------------------------------------

export interface HealthInputs {
  status: string;
  intervalMinutes: number;
  lastBackupStatus: string | null;
  lastSuccessAt: string | Date | null;
  lastVerifiedAt: string | Date | null;
  lastVerificationStatus: string | null;
  hasOpenAlert: boolean;
}

/**
 * One state per database. Never `healthy` on an unverified backup: healthy
 * requires a successful backup within twice the interval AND a passed
 * verification within twice the interval AND no open alert.
 */
export function deriveHealthState(input: HealthInputs, now: Date = new Date()): HealthState {
  if (input.status === "paused") return "paused";
  if (input.status === "connection_broken" || input.status === "broken") return "failing";
  if (input.lastVerificationStatus === "failed") return "failing";
  if (input.lastBackupStatus === "failed") return "failing";
  if (input.lastBackupStatus === null) return "pending";

  const windowMs = 2 * input.intervalMinutes * 60_000;
  const age = (value: string | Date | null): number | null =>
    value === null ? null : now.getTime() - new Date(value).getTime();
  const successAge = age(input.lastSuccessAt);
  const verifiedAge = age(input.lastVerifiedAt);

  if (successAge === null) {
    // A backup is queued/running (failed was handled above) but none has
    // succeeded yet: still waiting for the first good copy.
    return "pending";
  }
  const fresh = successAge <= windowMs;
  const verifiedFresh = verifiedAge !== null && verifiedAge <= windowMs;
  if (fresh && verifiedFresh && !input.hasOpenAlert) return "healthy";
  // Succeeding but unverified, overdue, sampled, or an alert is open.
  return "degraded";
}

// ---------------------------------------------------------------------------
// Row shapes (type aliases so they satisfy Db's Record constraint)
// ---------------------------------------------------------------------------

type OrgRow = { id: string; name: string; plan: string };
type UserRow = {
  id: string; org_id: string; email: string; name: string | null; role: string;
  last_login_at?: string | Date | null; created_at?: string | Date;
};
type InviteRow = {
  id: string; org_id: string; email: string; role: string; status: string;
  invited_by: string | null; expires_at: string | Date;
  created_at: string | Date;
};
type SessionRow = {
  session_id: string;
  user_id: string;
  org_id: string;
  email: string;
  name: string | null;
  role: string;
};
type DatabaseRow = {
  id: string;
  org_id: string;
  name: string;
  provider: Provider;
  postgres_version: string | null;
  interval_minutes: number;
  status: string;
  storage_target_id: string | null;
  last_backup_at: string | Date | null;
  last_dump_duration_ms: number | string | null;
  measured_size_bytes: number | string | null;
  last_backup_status: string | null;
  last_success_at: string | Date | null;
  last_verified_at: string | Date | null;
  last_verification_status: string | null;
  has_open_alert: boolean;
  last_error?: string | null;
  created_at?: string | Date;
};
type StorageTargetRow = {
  id: string;
  org_id: string;
  kind: string;
  name: string;
  bucket: string | null;
  endpoint: string | null;
  region: string | null;
  credentials_encrypted?: string | null;
};
type PolicyRow = {
  id: string;
  database_id: string;
  min_interval_minutes: number;
  retention: unknown;
  verification_mode: string;
};
type BackupRow = {
  id: string;
  database_id: string;
  status: string;
  started_at: string | Date | null;
  finished_at: string | Date | null;
  size_bytes: number | string | null;
  sha256: string | null;
  object_key: string | null;
  manifest: unknown;
  error: string | null;
  database_name?: string;
  storage_target_id?: string | null;
  connection_string_encrypted?: string;
  created_at?: string | Date;
  verification_status?: string | null;
  verify_active?: boolean | null;
  kind?: string | null;
  label?: string | null;
};
type VerificationRow = {
  id: string;
  backup_id: string;
  status: string;
  started_at: string | Date | null;
  finished_at: string | Date | null;
  duration_ms: number | string | null;
  check_results: unknown;
  error: string | null;
  created_at?: string | Date;
};
type AlertRow = {
  id: string;
  database_id: string;
  database_name: string;
  rule: string;
  status: string;
  opened_at: string | Date;
  resolved_at: string | Date | null;
  message: string | null;
  channels_notified: unknown;
};
type WebhookRow = {
  id: string; org_id: string; url: string; created_at: string | Date;
  secret_encrypted?: string | null; events?: unknown; enabled?: boolean;
  last_delivered_at?: string | Date | null; last_error?: string | null;
};
type AuditRow = {
  id: string;
  org_id: string;
  actor_user_id: string | null;
  actor_email?: string | null;
  action: string;
  target_type: string | null;
  target_id: string | null;
  ip: string | null;
  created_at: string | Date;
};

// ---------------------------------------------------------------------------
// Serializers: explicit allowlists, never encrypted columns or hashes
// ---------------------------------------------------------------------------

function serializeDatabase(row: DatabaseRow) {
  return {
    id: row.id,
    name: row.name,
    provider: row.provider,
    postgresVersion: row.postgres_version,
    intervalMinutes: row.interval_minutes,
    status: row.status,
    storageTargetId: row.storage_target_id,
    health: deriveHealthState({
      status: row.status,
      intervalMinutes: row.interval_minutes,
      lastBackupStatus: row.last_backup_status,
      lastSuccessAt: row.last_success_at,
      lastVerifiedAt: row.last_verified_at,
      lastVerificationStatus: row.last_verification_status,
      hasOpenAlert: row.has_open_alert === true,
    }),
    lastBackupAt: toIso(row.last_backup_at),
    lastSuccessfulBackupAt: toIso(row.last_success_at),
    lastVerifiedBackupAt: toIso(row.last_verified_at),
    lastDumpDurationMs: toNumberOrNull(row.last_dump_duration_ms),
    sizeBytes: toNumberOrNull(row.measured_size_bytes),
    lastError: row.last_error ?? null,
  };
}

function serializeStorageTarget(row: StorageTargetRow) {
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    bucket: row.bucket,
    endpoint: row.endpoint,
    region: row.region,
  };
}

function serializePolicy(row: PolicyRow) {
  const retention = retentionSchema.safeParse(parseJsonColumn(row.retention));
  return {
    id: row.id,
    databaseId: row.database_id,
    intervalFloorMinutes: row.min_interval_minutes,
    retention: retention.success ? retention.data : { ...DEFAULT_RETENTION },
    verificationMode: row.verification_mode,
  };
}

/**
 * Backup serializer with a manifest allowlist: wrappedDataKey and objectKey
 * never leave the API here (owner-only /manifest returns the full manifest
 * for the decrypt exit path).
 */
function serializeBackup(row: BackupRow) {
  const raw = parseJsonColumn(row.manifest);
  const m = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const manifest = raw === null ? null : {
    backupId: m.backupId ?? null,
    databaseId: m.databaseId ?? null,
    startedAt: m.startedAt ?? null,
    finishedAt: m.finishedAt ?? null,
    sizeBytes: m.sizeBytes ?? null,
    sha256: m.sha256 ?? null,
    postgresVersion: m.postgresVersion ?? null,
    schemaFingerprint: m.schemaFingerprint ?? null,
    durationMs: m.durationMs ?? null,
  };
  const verificationStatus = row.verification_status ?? null;
  // One stage the UI can render as progress: queued -> running (dump and
  // upload stream together) -> verifying -> verified, or failed.
  const stage =
    row.status === "queued" ? "queued"
    : row.status === "running" ? "running"
    : row.status === "failed" ? "failed"
    : row.status === "succeeded" && verificationStatus === "passed" ? "verified"
    : row.status === "succeeded" && verificationStatus === "failed" ? "verification_failed"
    : row.status === "succeeded" && (row.verify_active || verificationStatus === "running" || verificationStatus === "queued") ? "verifying"
    : row.status;
  return {
    id: row.id,
    databaseId: row.database_id,
    status: row.status,
    stage,
    verificationStatus,
    kind: row.kind ?? "scheduled",
    label: row.label ?? null,
    createdAt: toIso(row.created_at ?? null),
    startedAt: toIso(row.started_at),
    finishedAt: toIso(row.finished_at),
    sizeBytes: toNumberOrNull(row.size_bytes),
    sha256: row.sha256,
    manifest,
    error: row.error,
  };
}

// ---------------------------------------------------------------------------
// Validation schemas
// ---------------------------------------------------------------------------

const emailSchema = z.string().trim().toLowerCase().email().max(254);
const uuidSchema = z.string().uuid();
const intervalSchema = z.number().int().min(15).max(7 * 24 * 60);
const retentionSchema = z
  .object({
    keepAllHours: z.number().int().min(0).max(24 * 366),
    dailyDays: z.number().int().min(0).max(3660),
    weeklyWeeks: z.number().int().min(0).max(520),
    monthlyMonths: z.number().int().min(0).max(240),
  })
  .strict();

const requestCodeSchema = z.object({ email: emailSchema }).strict();
const verifySchema = z
  .object({ email: emailSchema, code: z.string().regex(/^\d{6}$/, "Enter the 6-digit code from your email.") })
  .strict();
const patchOrgSchema = z.object({ name: z.string().trim().min(1).max(120) }).strict();
const patchMeSchema = z.object({ name: z.string().trim().min(1).max(80) }).strict();
const createInviteSchema = z
  .object({ email: emailSchema, role: z.enum(["admin", "member"]).default("member") })
  .strict();
const testConnectionSchema = z
  .object({ connectionString: z.string().trim().min(1).max(2048) })
  .strict();
const createDatabaseSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    connectionString: z.string().trim().min(1).max(2048),
    storageTargetId: uuidSchema.optional(),
    intervalMinutes: intervalSchema.optional(),
  })
  .strict();
const patchDatabaseSchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    intervalMinutes: intervalSchema.optional(),
    storageTargetId: uuidSchema.optional(),
    status: z.enum(["watching", "paused"]).optional(),
    connectionString: z.string().trim().min(1).max(2048).optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, "Nothing to update.");
const putPolicySchema = z
  .object({
    intervalFloorMinutes: intervalSchema.optional(),
    retention: retentionSchema.partial().strict().optional(),
    verificationMode: z.enum(["every", "sampled"]).optional(),
  })
  .strict();
const createStorageTargetSchema = z
  .discriminatedUnion("kind", [
    z
      .object({ kind: z.literal("managed"), name: z.string().trim().min(1).max(120).optional() })
      .strict(),
    z
      .object({
        kind: z.literal("byo"),
        name: z.string().trim().min(1).max(120).optional(),
        bucket: z.string().trim().min(1).max(255),
        endpoint: z.string().trim().url().max(2048),
        region: z.string().trim().min(1).max(64).optional(),
        accessKeyId: z.string().min(1).max(512),
        secretAccessKey: z.string().min(1).max(512),
      })
      .strict(),
  ]);
const restoreSchema = z
  .object({
    targetConnectionString: z.string().trim().min(1).max(2048),
    confirmDatabaseName: z.string().trim().min(1).max(255).optional(),
    skipSafetyBackup: z.boolean().optional(),
  })
  .strict();
const rollbackSchema = z
  .object({
    confirmDatabaseName: z.string().trim().min(1).max(255).optional(),
    skipSafetyBackup: z.boolean().optional(),
  })
  .strict();
const webhookEventSchema = z.enum(["alert.opened", "alert.resolved", "webhook.test"]);
const createWebhookSchema = z
  .object({
    url: z.string().trim().url().max(2048),
    events: z.array(webhookEventSchema).max(3).optional(),
  })
  .strict();
const patchStorageTargetSchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    bucket: z.string().trim().min(1).max(255).optional(),
    endpoint: z.string().trim().url().max(2048).optional(),
    region: z.string().trim().min(1).max(64).optional(),
    accessKeyId: z.string().min(1).max(512).optional(),
    secretAccessKey: z.string().min(1).max(512).optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, "Nothing to update.")
  .refine(
    (v) => (v.accessKeyId === undefined) === (v.secretAccessKey === undefined),
    "accessKeyId and secretAccessKey must be updated together.",
  );

export const MAX_BODY_BYTES = 64 * 1024;

async function parseBody<T>(c: AppContext, schema: z.ZodType<T>): Promise<T> {
  let raw: unknown;
  let text: string;
  try {
    text = await c.req.text();
  } catch {
    throw new SintryError("invalid_json", "Request body must be valid JSON.", 400);
  }
  if (new TextEncoder().encode(text).byteLength > MAX_BODY_BYTES) {
    throw new SintryError("body_too_large", "Request body is too large (64KB limit).", 413);
  }
  try {
    raw = JSON.parse(text) as unknown;
  } catch {
    throw new SintryError("invalid_json", "Request body must be valid JSON.", 400);
  }
  const result = schema.safeParse(raw);
  if (!result.success) {
    const issue = result.error.issues[0];
    const field = issue?.path.join(".");
    throw new SintryError(
      "validation_error",
      field ? `${field}: ${issue?.message ?? "is invalid"}` : (issue?.message ?? "Request is invalid."),
      400,
    );
  }
  return result.data;
}

function paramId(c: AppContext, name = "id"): string {
  const result = uuidSchema.safeParse(c.req.param(name));
  if (!result.success) throw notFound("That record");
  return result.data;
}

function safeHost(url: string): string | null {
  try { return new URL(url).host; } catch { return null; }
}
function safeProtocol(url: string): string | null {
  try { return new URL(url).protocol.replace(":", ""); } catch { return null; }
}

function clientIp(c: AppContext): string | null {
  const cf = c.req.header("cf-connecting-ip");
  if (cf) return cf;
  const forwarded = c.req.header("x-forwarded-for");
  return forwarded ? (forwarded.split(",")[0]?.trim() ?? null) : null;
}

// ---------------------------------------------------------------------------
// App
// ---------------------------------------------------------------------------

const DATABASE_SELECT = `
  SELECT d.id, d.org_id, d.name, d.provider, d.postgres_version,
         d.interval_minutes, d.status, d.storage_target_id,
         d.last_backup_at, d.last_dump_duration_ms, d.measured_size_bytes, d.last_error,
         (SELECT b.status FROM backups b WHERE b.database_id = d.id
           ORDER BY b.created_at DESC LIMIT 1) AS last_backup_status,
         (SELECT b.finished_at FROM backups b
           WHERE b.database_id = d.id AND b.status = 'succeeded'
           ORDER BY b.created_at DESC LIMIT 1) AS last_success_at,
         (SELECT max(v.finished_at) FROM verifications v
           JOIN backups b ON b.id = v.backup_id
           WHERE b.database_id = d.id AND v.status = 'passed') AS last_verified_at,
         (SELECT v.status FROM verifications v
           JOIN backups b ON b.id = v.backup_id
           WHERE b.database_id = d.id AND v.status IN ('passed', 'failed')
           ORDER BY v.created_at DESC LIMIT 1) AS last_verification_status,
         EXISTS (SELECT 1 FROM alerts a
           WHERE a.database_id = d.id AND a.status IN ('open', 'acknowledged')) AS has_open_alert
    FROM databases d`;

export function createApp(deps: AppDeps): Hono<{ Variables: Variables }> {
  const { db, env } = deps;
  // Wrap global fetch so it never loses its binding in Workers when
  // stored/passed around (storage, webhooks, email).
  const fetchFn: typeof fetch =
    deps.fetchFn ?? (((input, init) => fetch(input, init)) as typeof fetch);
  const app = new Hono<{ Variables: Variables }>();

  // -- shared helpers --------------------------------------------------------

  async function audit(
    c: AppContext,
    action: string,
    targetType: string,
    targetId: string | null,
    metadata: Record<string, unknown> = {},
  ): Promise<void> {
    await db.query(
      `INSERT INTO audit_events
         (id, org_id, actor_user_id, actor_type, action, target_type, target_id, ip, metadata)
       VALUES ($1, $2, $3, 'user', $4, $5, $6, $7, $8::jsonb)`,
      [
        crypto.randomUUID(),
        c.get("orgId"),
        c.get("userId"),
        action,
        targetType,
        targetId,
        clientIp(c),
        JSON.stringify(metadata),
      ],
    );
  }

  /** Best-effort transactional email; returns whether it was sent. */
  async function sendEmail(to: string, subject: string, text: string): Promise<boolean> {
    if (!env.EMAIL_PROVIDER_API_KEY || !env.ALERT_FROM_EMAIL) return false;
    try {
      const res = await fetchFn("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          authorization: `Bearer ${env.EMAIL_PROVIDER_API_KEY}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ from: env.ALERT_FROM_EMAIL, to: [to], subject, text }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) console.error("email send failed", res.status);
      return res.ok;
    } catch {
      console.error("email send failed", "network");
      return false;
    }
  }

  function serializeMember(row: UserRow, youId: string) {
    return {
      id: row.id,
      email: row.email,
      name: row.name ?? null,
      role: row.role,
      lastLoginAt: toIso(row.last_login_at ?? null),
      createdAt: toIso(row.created_at ?? null),
      isYou: row.id === youId,
    };
  }

  function serializeInvite(row: InviteRow) {
    return {
      id: row.id,
      email: row.email,
      role: row.role,
      status: row.status,
      expiresAt: toIso(row.expires_at),
      createdAt: toIso(row.created_at),
    };
  }

  /**
   * Role matrix (server-side, every mutation):
   * - member: read everything + backup-now + own profile.
   * - admin:  + connect/patch databases, policy, storage, webhooks,
   *           invite/revoke/remove members, ack/resolve alerts.
   * - owner:  + restore, download, manifest, delete database, rename org,
   *           invite/revoke/remove admins.
   */
  const ROLE_RANK: Record<string, number> = { member: 1, admin: 2, owner: 3 };
  function requireRole(c: AppContext, min: "admin" | "owner", what: string): void {
    if ((ROLE_RANK[c.get("role")] ?? 0) < (ROLE_RANK[min] ?? 99)) {
      throw new SintryError(
        "forbidden",
        min === "owner"
          ? `Only the workspace owner can ${what}.`
          : `Only workspace owners and admins can ${what}.`,
        403,
      );
    }
  }
  function requireTeamManager(c: AppContext): void {
    requireRole(c, "admin", "manage the team");
  }

  /**
   * In-memory cooldowns for expensive/abusable actions (test-connection,
   * storage test, download, webhook test). Per-instance only: on Workers
   * each isolate has its own map, so this blunts bursts rather than being
   * a hard global limit. Durable limits (caps, dedupe, login codes) are
   * enforced in Postgres.
   */
  const cooldowns = new Map<string, number>();
  function checkCooldown(key: string, windowMs: number, what: string): void {
    const now = Date.now();
    const last = cooldowns.get(key) ?? 0;
    if (now - last < windowMs) {
      throw new SintryError(
        "rate_limited",
        `Slow down: ${what} was just run. Wait a few seconds and try again.`,
        429,
      );
    }
    cooldowns.set(key, now);
    if (cooldowns.size > 5000) {
      for (const [k, v] of cooldowns) if (now - v > 60_000) cooldowns.delete(k);
    }
  }

  async function countRows(sql: string, params: unknown[]): Promise<number> {
    const rows = await db.query<{ count: number }>(sql, params);
    return rows[0]?.count ?? 0;
  }

  /** Strict connection-string parse honoring the preview flag. */
  function parseStrict(connectionString: string) {
    return parseConnectionString(connectionString, {
      enforce: true,
      allowPrivateHosts: env.SINTRY_ALLOW_PRIVATE_HOSTS,
    });
  }

  function pageParams(
    c: AppContext,
    defaultLimit = 50,
    maxLimit = 100,
  ): { limit: number; cursor: Cursor | null } {
    const limitParam = c.req.query("limit");
    const limitResult = z.coerce.number().int().min(1).max(maxLimit)
      .safeParse(limitParam ?? defaultLimit);
    if (!limitResult.success) {
      throw new SintryError(
        "validation_error",
        `limit: must be a whole number from 1 to ${maxLimit}`,
        400,
      );
    }
    const cursorParam = c.req.query("cursor");
    return {
      limit: limitResult.data,
      cursor: cursorParam ? decodeCursor(cursorParam) : null,
    };
  }

  async function getOrg(orgId: string): Promise<OrgRow> {
    const rows = await db.query<OrgRow>(`SELECT id, name, plan FROM orgs WHERE id = $1`, [orgId]);
    const row = rows[0];
    if (!row) throw notFound("Organisation");
    return row;
  }

  async function getDatabase(c: AppContext, id: string): Promise<DatabaseRow> {
    const rows = await db.query<DatabaseRow>(
      `${DATABASE_SELECT} WHERE d.id = $1 AND d.org_id = $2`,
      [id, c.get("orgId")],
    );
    const row = rows[0];
    if (!row) throw notFound("Database");
    return row;
  }

  /**
   * Queue a backup as a visible row from the first moment: insert the
   * backups row in 'queued' state, then enqueue the job carrying its id.
   * The worker updates that same row through running/succeeded/failed, so
   * the Backups tab shows progress immediately and after a refresh.
   * Deduped requests return the in-flight backup instead of a second row.
   */
  async function queueBackup(
    database: DatabaseRow,
    requestedBy: string,
    opts?: { kind?: "manual" | "pre_restore"; label?: string },
  ): Promise<{ jobId: string; backupId: string | null; deduped: boolean }> {
    const active = await db.query<{ id: string; payload: unknown }>(
      `SELECT id, payload FROM jobs
        WHERE kind = $1 AND status IN ('queued', 'running')
          AND payload ->> $2::text = $3::text
        ORDER BY created_at ASC LIMIT 1`,
      ["backup", "databaseId", database.id],
    );
    const existingPayload = parseJsonColumn(active[0]?.payload);
    const existingBackupId =
      typeof existingPayload === "object" && existingPayload !== null &&
      typeof (existingPayload as Record<string, unknown>).backupId === "string"
        ? String((existingPayload as Record<string, unknown>).backupId)
        : null;
    if (active[0]) {
      // A still-queued backup will capture the same pre-restore state;
      // relabel it so the timeline shows it as the safety snapshot.
      if (opts?.kind === "pre_restore" && existingBackupId) {
        await db.query(
          `UPDATE backups SET kind = $2, label = $3 WHERE id = $1 AND status = $4`,
          [existingBackupId, "pre_restore", opts.label ?? null, "queued"],
        ).catch(() => {});
      }
      return { jobId: active[0].id, backupId: existingBackupId, deduped: true };
    }

    const backupId = crypto.randomUUID();
    await db.query(
      `INSERT INTO backups (id, org_id, database_id, storage_target_id, status, kind, label)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [backupId, database.org_id, database.id, database.storage_target_id, "queued",
       opts?.kind ?? "manual", opts?.label ?? null],
    );
    try {
      const { jobId, deduped } = await enqueueIfAbsent(
        db, "backup", { databaseId: database.id, backupId, requestedBy },
        { orgId: database.org_id },
      );
      if (deduped) {
        // Lost a race: remove our row, report the winner's backup.
        await db.query(`DELETE FROM backups WHERE id = $1`, [backupId]).catch(() => {});
        const winner = await db.query<{ id: string; payload: unknown }>(
          `SELECT id, payload FROM jobs
            WHERE kind = $1 AND status IN ('queued', 'running')
              AND payload ->> $2::text = $3::text
            ORDER BY created_at ASC LIMIT 1`,
          ["backup", "databaseId", database.id],
        );
        const winnerPayload = parseJsonColumn(winner[0]?.payload);
        const winnerBackupId =
          typeof winnerPayload === "object" && winnerPayload !== null &&
          typeof (winnerPayload as Record<string, unknown>).backupId === "string"
            ? String((winnerPayload as Record<string, unknown>).backupId)
            : null;
        return { jobId, backupId: winnerBackupId, deduped: true };
      }
      return { jobId, backupId, deduped: false };
    } catch (err) {
      await db.query(`DELETE FROM backups WHERE id = $1`, [backupId]).catch(() => {});
      throw err;
    }
  }

  async function getStorageTarget(c: AppContext, id: string): Promise<StorageTargetRow> {
    const rows = await db.query<StorageTargetRow>(
      `SELECT id, org_id, name, kind, bucket, endpoint, region, credentials_encrypted
         FROM storage_targets WHERE id = $1 AND org_id = $2`,
      [id, c.get("orgId")],
    );
    const row = rows[0];
    if (!row) throw notFound("Storage target");
    return row;
  }

  /** Creates the org's managed storage target from STORAGE_* env, if configured. */
  async function ensureManagedTarget(orgId: string): Promise<StorageTargetRow | null> {
    const existing = await db.query<StorageTargetRow>(
      `SELECT id, org_id, name, kind, bucket, endpoint, region, credentials_encrypted
         FROM storage_targets WHERE org_id = $1 AND kind = 'managed'
         ORDER BY created_at ASC LIMIT 1`,
      [orgId],
    );
    if (existing[0]) return existing[0];
    if (!managedStorageConfigured(env)) return null;
    const row: StorageTargetRow = {
      id: crypto.randomUUID(),
      org_id: orgId,
      name: "Sintry managed storage",
      kind: "managed",
      bucket: env.STORAGE_BUCKET ?? null,
      endpoint: env.STORAGE_ENDPOINT ?? null,
      region: env.STORAGE_REGION ?? null,
      credentials_encrypted: null, // managed credentials come from env, never the DB
    };
    await db.query(
      `INSERT INTO storage_targets
         (id, org_id, name, kind, bucket, endpoint, region, credentials_encrypted)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [row.id, row.org_id, row.name, row.kind, row.bucket, row.endpoint, row.region, null],
    );
    return row;
  }

  /**
   * Builds an S3 client for a target the same way the worker does: the
   * target's bucket/endpoint win, BYO credentials are decrypted, managed
   * targets fall back to the STORAGE_* env credentials.
   */
  async function storageFor(target: StorageTargetRow): Promise<S3Storage> {
    // Kind check: managed credentials from env must never be sent to a BYO
    // endpoint, and BYO targets must never fall back to env credentials.
    let bucket: string | undefined;
    let endpoint: string | undefined;
    let region: string | undefined;
    let accessKeyId: string | undefined;
    let secretAccessKey: string | undefined;
    if (target.kind === "managed") {
      bucket = env.STORAGE_BUCKET;
      endpoint = env.STORAGE_ENDPOINT;
      region = env.STORAGE_REGION ?? target.region ?? undefined;
      accessKeyId = env.STORAGE_ACCESS_KEY_ID;
      secretAccessKey = env.STORAGE_SECRET_ACCESS_KEY;
    } else {
      bucket = target.bucket ?? undefined;
      endpoint = target.endpoint ?? undefined;
      region = target.region ?? undefined;
      if (!target.credentials_encrypted) {
        throw new SintryError(
          "storage_credentials_invalid",
          "That storage target has no stored credentials. Re-enter the bucket credentials.",
          400,
        );
      }
      const plain = await decryptString(env.SINTRY_MASTER_KEY, target.credentials_encrypted);
      const creds = z
        .object({ accessKeyId: z.string().min(1), secretAccessKey: z.string().min(1) })
        .safeParse(parseJsonColumn(plain));
      if (!creds.success) {
        throw new SintryError(
          "storage_credentials_invalid",
          "The stored credentials for that storage target could not be read. Re-enter the bucket credentials.",
          500,
        );
      }
      accessKeyId = creds.data.accessKeyId;
      secretAccessKey = creds.data.secretAccessKey;
    }
    if (!bucket || !endpoint || !accessKeyId || !secretAccessKey) {
      throw new SintryError(
        "storage_not_configured",
        "That storage target is missing a bucket, endpoint or credentials.",
        400,
      );
    }
    validateHttpUrlTarget(endpoint, {
      allowPrivateHosts: env.SINTRY_ALLOW_PRIVATE_HOSTS,
      label: "Storage endpoint",
    });
    return new S3Storage(
      { endpoint, bucket, accessKeyId, secretAccessKey, ...(region ? { region } : {}) },
      fetchFn,
    );
  }

  async function getBackup(c: AppContext, id: string): Promise<BackupRow> {
    const rows = await db.query<BackupRow>(
      `SELECT b.id, b.database_id, b.status, b.started_at, b.finished_at,
              b.size_bytes, b.sha256, b.object_key, b.manifest, b.error, b.kind, b.label, b.created_at,
              COALESCE(b.storage_target_id, d.storage_target_id) AS storage_target_id,
              d.name AS database_name,
              d.connection_string_encrypted AS connection_string_encrypted
         FROM backups b
         JOIN databases d ON d.id = b.database_id
        WHERE b.id = $1 AND d.org_id = $2`,
      [id, c.get("orgId")],
    );
    const row = rows[0];
    if (!row) throw notFound("Backup");
    return row;
  }

  // -- errors ----------------------------------------------------------------

  app.onError((err, c) => {
    if (err instanceof SintryError) {
      return c.json({ error: { code: err.code, message: err.message } }, err.status as 400);
    }
    // Never leak stack traces, SQL or provider errors (they can carry secrets).
    console.error("unhandled api error", err instanceof Error ? err.name : "unknown");
    return c.json(
      { error: { code: "internal_error", message: "Something went wrong on our side. Try again." } },
      500,
    );
  });
  app.notFound((c) =>
    c.json({ error: { code: "not_found", message: "That route does not exist." } }, 404),
  );

  // -- CORS (split deploy: frontend origin -> api subdomain) ------------------
  // Exact-origin allowlist only (APP_URL + CORS_ALLOWED_ORIGINS), credentialed.
  // Runs before CSRF/auth so preflights and error responses carry the headers.
  const corsOrigins = allowedOrigins(env);
  app.use("*", async (c, next: Next) => {
    const origin = c.req.header("origin");
    const allowed = origin !== undefined && corsOrigins.has(origin);
    if (c.req.method.toUpperCase() === "OPTIONS" && origin) {
      if (!allowed) return c.body(null, 403);
      return new Response(null, {
        status: 204,
        headers: {
          "access-control-allow-origin": origin,
          "access-control-allow-credentials": "true",
          "access-control-allow-methods": "GET, POST, PATCH, PUT, DELETE, OPTIONS",
          "access-control-allow-headers": "content-type",
          "access-control-max-age": "86400",
          vary: "Origin",
        },
      });
    }
    await next();
    if (allowed && origin) {
      c.header("access-control-allow-origin", origin);
      c.header("access-control-allow-credentials", "true");
      c.header("vary", "Origin");
    }
  });

  // -- security headers, CSRF, body size --------------------------------------
  app.use("*", async (c, next: Next) => {
    const method = c.req.method.toUpperCase();
    if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
      const fetchSite = c.req.header("sec-fetch-site");
      if (fetchSite && !["same-origin", "same-site", "none"].includes(fetchSite)) {
        throw new SintryError("csrf_blocked", "Cross-site requests are not allowed.", 403);
      }
      const origin = c.req.header("origin");
      if (origin) {
        let originHost: string | null = null;
        try { originHost = new URL(origin).host; } catch { originHost = null; }
        const host = c.req.header("host");
        if (!originHost || (originHost !== host && !corsOrigins.has(origin))) {
          throw new SintryError("csrf_blocked", "Cross-origin requests are not allowed.", 403);
        }
      }
      const contentLength = Number(c.req.header("content-length") ?? 0);
      if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
        throw new SintryError("body_too_large", "Request body is too large (64KB limit).", 413);
      }
    }
    await next();
    c.header("x-content-type-options", "nosniff");
    c.header("referrer-policy", "no-referrer");
    c.header("x-frame-options", "DENY");
    c.header("content-security-policy", "frame-ancestors 'none'; base-uri 'self'");
    const proto = c.req.header("x-forwarded-proto")
      ?? safeProtocol(c.req.url)
      ?? (env.APP_URL ? safeProtocol(env.APP_URL) : null);
    if (proto === "https") {
      c.header("strict-transport-security", "max-age=31536000; includeSubDomains");
    }
    const path = new URL(c.req.url).pathname;
    if (
      path.startsWith("/v1/auth/") ||
      path.endsWith("/download") ||
      path.endsWith("/manifest") ||
      (method === "POST" && path === "/v1/webhooks")
    ) {
      c.header("cache-control", "no-store");
    }
  });

  // -- health ------------------------------------------------------------------

  const health = async (c: AppContext) => {
    try {
      await db.query(`SELECT 1 AS ok`);
      return c.json({ status: "ok", database: "ok" });
    } catch {
      return c.json({ status: "degraded", database: "unreachable" }, 503);
    }
  };
  app.get("/health", health);
  app.get("/v1/health", health);

  // -- auth: email login codes -------------------------------------------------
  // Generic responses throughout: the API never reveals whether an email has
  // an account, and the code is never returned or logged. If no email
  // provider is configured the code is still created (and hashed) but cannot
  // be delivered; the response is identical either way.

  app.post("/v1/auth/request-code", async (c) => {
    const { email } = await parseBody(c, requestCodeSchema);
    const now = new Date();
    const generic = {
      message: "If that email can sign in, a 6-digit code is on its way. It expires in 10 minutes.",
    };

    const code = randomLoginCode();
    const codeHash = await hmacHex(env.SESSION_SECRET, `login-code:${email}:${code}`);
    // One atomic statement: consume previous codes and insert the new one
    // only if the hourly cap allows. Concurrent requests cannot both pass
    // a read-then-write count check; the loser inserts nothing and gets
    // the same generic response (no email sent).
    const inserted = await db.query<{ id: string }>(
      `WITH consumed AS (
         UPDATE login_codes SET consumed_at = $2
          WHERE email = $1 AND consumed_at IS NULL
         RETURNING id
       )
       INSERT INTO login_codes (id, email, code_hash, expires_at)
       SELECT $3::uuid, $1::text, $4::text, $5::timestamptz
        WHERE (SELECT count(*) FROM login_codes
                WHERE email = $1 AND created_at > $6) < $7::int
       RETURNING id`,
      [
        email,
        now.toISOString(),
        crypto.randomUUID(),
        codeHash,
        new Date(now.getTime() + LOGIN_CODE_TTL_MS).toISOString(),
        new Date(now.getTime() - 60 * 60 * 1000).toISOString(),
        LOGIN_CODE_MAX_PER_HOUR,
      ],
    );
    if (inserted.length === 0) return c.json(generic);

    await sendEmail(
      email,
      "Your Sintry sign-in code",
      `Your Sintry sign-in code is ${code}. It expires in 10 minutes. If you did not ask for this, you can ignore this email.`,
    );
    return c.json(generic);
  });

  app.post("/v1/auth/verify", async (c) => {
    const { email, code } = await parseBody(c, verifySchema);
    const now = new Date();
    const invalid = new SintryError(
      "invalid_code",
      "That code is not right or has expired. Request a new one.",
      401,
    );

    const rows = await db.query<{ id: string; code_hash: string; attempts: number }>(
      `SELECT id, code_hash, attempts FROM login_codes
        WHERE email = $1 AND consumed_at IS NULL AND expires_at > $2
        ORDER BY created_at DESC LIMIT 1`,
      [email, now.toISOString()],
    );
    const loginCode = rows[0];
    if (!loginCode) throw invalid;

    const expectedHash = await hmacHex(env.SESSION_SECRET, `login-code:${email}:${code}`);
    if (!timingSafeEqual(expectedHash, loginCode.code_hash)) {
      // Count the guess atomically; burn the code after 5 wrong tries.
      // The attempts<5 + unconsumed guard means parallel guesses cannot
      // each read attempts=4 and all slip through.
      await db.query(
        `UPDATE login_codes
            SET attempts = attempts + 1,
                consumed_at = CASE WHEN attempts + 1 >= 5 THEN $2::timestamptz ELSE consumed_at END
          WHERE id = $1 AND attempts < 5 AND consumed_at IS NULL
          RETURNING id`,
        [loginCode.id, now.toISOString()],
      );
      const known = (
        await db.query<UserRow>(
          `SELECT id, org_id, email, name, role FROM users WHERE email = $1`, [email],
        )
      )[0];
      if (known) {
        await db.query(
          `INSERT INTO audit_events
             (id, org_id, actor_user_id, actor_type, action, target_type, target_id, ip, metadata)
           VALUES ($1, $2, $3, 'user', 'auth.login_failed', 'user', $3, $4, $5::jsonb)`,
          [crypto.randomUUID(), known.org_id, known.id, clientIp(c), JSON.stringify({})],
        ).catch(() => {});
      }
      throw invalid;
    }
    // Atomic claim: exactly one concurrent verify can consume the code.
    const claimed = await db.query<{ id: string }>(
      `UPDATE login_codes SET consumed_at = $2
        WHERE id = $1 AND consumed_at IS NULL AND attempts < 5
        RETURNING id`,
      [loginCode.id, now.toISOString()],
    );
    if (claimed.length === 0) throw invalid;

    // First login creates the user and their org (owner role) — unless a
    // pending team invite for this email says otherwise, in which case the
    // user joins the inviting org with the invited role.
    let user = (
      await db.query<UserRow>(`SELECT id, org_id, email, name, role FROM users WHERE email = $1`, [email])
    )[0];
    let inviteNotice: string | undefined;
    if (!user) {
      const invites = await db.query<InviteRow>(
        `SELECT id, org_id, email, role, status, invited_by, expires_at, created_at
           FROM org_invites WHERE email = $1 AND status = $2
          ORDER BY created_at DESC LIMIT 1`,
        [email, "pending"],
      );
      const invite = invites[0];
      if (invite && new Date(invite.expires_at).getTime() <= now.getTime()) {
        // Expired invite: clean it up and tell the user plainly instead of
        // silently landing them in a fresh workspace.
        await db.query(
          `UPDATE org_invites SET status = $2 WHERE id = $1 AND status = $3`,
          [invite.id, "expired", "pending"],
        ).catch(() => {});
        inviteNotice =
          "That team invite had expired, so we created your own workspace. " +
          "Ask the person who invited you to send a fresh invite.";
      }
      if (invite && new Date(invite.expires_at).getTime() > now.getTime()) {
        user = { id: crypto.randomUUID(), org_id: invite.org_id, email, name: null, role: invite.role };
        await db.query(`INSERT INTO users (id, org_id, email, role) VALUES ($1, $2, $3, $4)`, [
          user.id, user.org_id, user.email, user.role,
        ]);
        await db.query(
          `UPDATE org_invites SET status = $2, accepted_at = $3 WHERE id = $1`,
          [invite.id, "accepted", now.toISOString()],
        );
        await db.query(
          `INSERT INTO audit_events
             (id, org_id, actor_user_id, actor_type, action, target_type, target_id, ip, metadata)
           VALUES ($1, $2, $3, 'user', 'team.joined', 'user', $3, $4, $5::jsonb)`,
          [crypto.randomUUID(), invite.org_id, user.id, clientIp(c),
           JSON.stringify({ role: invite.role })],
        );
      } else {
        const orgId = crypto.randomUUID();
        const localPart = (email.split("@")[0] ?? "").replace(/[^a-z0-9 _-]/gi, "").trim();
        const orgName = localPart ? `${localPart}'s workspace` : "My workspace";
        await db.query(`INSERT INTO orgs (id, name, plan) VALUES ($1, $2, 'free')`, [orgId, orgName]);
        user = { id: crypto.randomUUID(), org_id: orgId, email, name: null, role: "owner" };
        await db.query(`INSERT INTO users (id, org_id, email, role) VALUES ($1, $2, $3, $4)`, [
          user.id, user.org_id, user.email, user.role,
        ]);
      }
    }
    await db.query(
      `UPDATE users SET last_login_at = $2, email_verified_at = $2 WHERE id = $1`,
      [user.id, now.toISOString()],
    );

    const token = randomToken();
    const tokenHash = await hmacHex(env.SESSION_SECRET, `session:${token}`);
    await db.query(
      `INSERT INTO sessions (id, user_id, org_id, token_hash, ip, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        crypto.randomUUID(),
        user.id,
        user.org_id,
        tokenHash,
        clientIp(c),
        new Date(now.getTime() + SESSION_TTL_MS).toISOString(),
      ],
    );
    const signature = await hmacHex(env.SESSION_SECRET, `cookie:${token}`);
    setCookie(c, SESSION_COOKIE, `${token}.${signature}`, {
      ...sessionCookieOptions(env),
      maxAge: SESSION_TTL_MS / 1000,
    });
    const org = await getOrg(user.org_id);
    await db.query(
      `INSERT INTO audit_events
         (id, org_id, actor_user_id, actor_type, action, target_type, target_id, ip, metadata)
       VALUES ($1, $2, $3, 'user', 'auth.login', 'user', $3, $4, $5::jsonb)`,
      [crypto.randomUUID(), user.org_id, user.id, clientIp(c), JSON.stringify({})],
    ).catch(() => {});
    return c.json({
      user: { id: user.id, email: user.email, name: user.name ?? null, role: user.role },
      org: { id: org.id, name: org.name, plan: org.plan },
      ...(inviteNotice ? { inviteNotice } : {}),
    });
  });

  app.post("/v1/auth/logout", async (c) => {
    const cookie = getCookie(c, SESSION_COOKIE);
    const token = cookie?.split(".")[0];
    if (token) {
      const tokenHash = await hmacHex(env.SESSION_SECRET, `session:${token}`);
      const rows = await db.query<SessionRow>(
        `SELECT s.id AS session_id, u.id AS user_id, u.org_id, u.email, u.name, u.role
           FROM sessions s JOIN users u ON u.id = s.user_id
          WHERE s.token_hash = $1 AND s.expires_at > $2 AND s.revoked_at IS NULL`,
        [tokenHash, new Date().toISOString()],
      ).catch(() => [] as SessionRow[]);
      await db.query(`DELETE FROM sessions WHERE token_hash = $1`, [tokenHash]);
      const session = rows[0];
      if (session) {
        await db.query(
          `INSERT INTO audit_events
             (id, org_id, actor_user_id, actor_type, action, target_type, target_id, ip, metadata)
           VALUES ($1, $2, $3, 'user', 'auth.logout', 'user', $3, $4, $5::jsonb)`,
          [crypto.randomUUID(), session.org_id, session.user_id, clientIp(c), JSON.stringify({})],
        ).catch(() => {});
      }
    }
    deleteCookie(c, SESSION_COOKIE, {
      path: "/",
      ...(env.SESSION_COOKIE_DOMAIN ? { domain: env.SESSION_COOKIE_DOMAIN } : {}),
    });
    return c.json({ message: "Signed out." });
  });

  // -- auth middleware: everything below requires a session -------------------

  app.use("/v1/*", async (c, next: Next) => {
    const unauthorized = new SintryError("unauthorized", "Sign in to continue.", 401);
    const cookie = getCookie(c, SESSION_COOKIE);
    if (!cookie) throw unauthorized;
    const dot = cookie.lastIndexOf(".");
    if (dot <= 0) throw unauthorized;
    const token = cookie.slice(0, dot);
    const signature = cookie.slice(dot + 1);
    const expected = await hmacHex(env.SESSION_SECRET, `cookie:${token}`);
    if (!timingSafeEqual(signature, expected)) throw unauthorized;

    const tokenHash = await hmacHex(env.SESSION_SECRET, `session:${token}`);
    const rows = await db.query<SessionRow>(
      `SELECT s.id AS session_id, u.id AS user_id, u.org_id, u.email, u.name, u.role
         FROM sessions s
         JOIN users u ON u.id = s.user_id
        WHERE s.token_hash = $1 AND s.expires_at > $2 AND s.revoked_at IS NULL`,
      [tokenHash, new Date().toISOString()],
    );
    const session = rows[0];
    if (!session) throw unauthorized;
    c.set("userId", session.user_id);
    c.set("orgId", session.org_id);
    c.set("email", session.email);
    c.set("name", session.name ?? null);
    c.set("role", session.role);
    await next();
  });

  // -- me / org ----------------------------------------------------------------

  app.get("/v1/me", async (c) => {
    const org = await getOrg(c.get("orgId"));
    return c.json({
      user: { id: c.get("userId"), email: c.get("email"), name: c.get("name"), role: c.get("role") },
      org: { id: org.id, name: org.name, plan: org.plan },
    });
  });

  app.get("/v1/org", async (c) => {
    const org = await getOrg(c.get("orgId"));
    return c.json({ id: org.id, name: org.name, plan: org.plan });
  });

  app.patch("/v1/org", async (c) => {
    requireRole(c, "owner", "rename the workspace");
    const { name } = await parseBody(c, patchOrgSchema);
    const rows = await db.query<OrgRow>(
      `UPDATE orgs SET name = $2 WHERE id = $1 RETURNING id, name, plan`,
      [c.get("orgId"), name],
    );
    const org = rows[0];
    if (!org) throw notFound("Organisation");
    await audit(c, "org.renamed", "org", org.id, { name });
    return c.json({ id: org.id, name: org.name, plan: org.plan });
  });

  app.patch("/v1/me", async (c) => {
    const { name } = await parseBody(c, patchMeSchema);
    const rows = await db.query<UserRow>(
      `UPDATE users SET name = $2 WHERE id = $1 AND org_id = $3
        RETURNING id, org_id, email, name, role`,
      [c.get("userId"), name, c.get("orgId")],
    );
    const user = rows[0];
    if (!user) throw notFound("User");
    const org = await getOrg(c.get("orgId"));
    return c.json({
      user: { id: user.id, email: user.email, name: user.name ?? null, role: user.role },
      org: { id: org.id, name: org.name, plan: org.plan },
    });
  });

  // -- team ----------------------------------------------------------------------
  // Members are users rows in the org. Invites pre-authorise an email to
  // join with a role; signing in with that email accepts (see auth verify).

  app.get("/v1/team", async (c) => {
    await db.query(
      `UPDATE org_invites SET status = $3
        WHERE org_id = $1 AND status = $2 AND expires_at <= $4`,
      [c.get("orgId"), "pending", "expired", new Date().toISOString()],
    ).catch(() => {});
    const members = await db.query<UserRow>(
      `SELECT id, org_id, email, name, role, last_login_at, created_at
         FROM users WHERE org_id = $1 ORDER BY created_at ASC LIMIT 200`,
      [c.get("orgId")],
    );
    const invites = await db.query<InviteRow>(
      `SELECT id, org_id, email, role, status, invited_by, expires_at, created_at
         FROM org_invites WHERE org_id = $1 AND status = $2
        ORDER BY created_at DESC LIMIT 100`,
      [c.get("orgId"), "pending"],
    );
    return c.json({
      members: members.map((row) => serializeMember(row, c.get("userId"))),
      invites: invites
        .filter((row) => new Date(row.expires_at).getTime() > Date.now())
        .map(serializeInvite),
    });
  });

  app.post("/v1/team/invites", async (c) => {
    requireTeamManager(c);
    const body = await parseBody(c, createInviteSchema);
    const inviteRole = body.role ?? "member";
    if (inviteRole === "admin" && c.get("role") !== "owner") {
      throw new SintryError("forbidden", "Only the workspace owner can invite an admin.", 403);
    }
    const existing = await db.query<UserRow>(
      `SELECT id, org_id, email, name, role FROM users WHERE email = $1`, [body.email],
    );
    if (existing[0]) {
      throw new SintryError(
        "already_member",
        existing[0].org_id === c.get("orgId")
          ? "That email is already on your team."
          : "That email already has a Sintry account in another workspace.",
        409,
      );
    }
    // Expired pending invites are cleaned first so they never block a
    // fresh invite (unique pending-per-email index) or 500 the request.
    await db.query(
      `UPDATE org_invites SET status = $3
        WHERE email = $1 AND status = $2 AND expires_at <= $4`,
      [body.email, "pending", "expired", new Date().toISOString()],
    ).catch(() => {});
    const pending = await db.query<InviteRow>(
      `SELECT id, org_id, email, role, status, invited_by, expires_at, created_at
         FROM org_invites WHERE email = $1 AND status = $2
        ORDER BY created_at DESC LIMIT 1`,
      [body.email, "pending"],
    );
    const isReinvite = Boolean(pending[0] && pending[0].org_id === c.get("orgId"));
    if (!isReinvite) {
      const pendingCount = await countRows(
        `SELECT count(*)::int AS count FROM org_invites
          WHERE org_id = $1 AND status = $2 AND expires_at > $3`,
        [c.get("orgId"), "pending", new Date().toISOString()],
      );
      if (pendingCount >= 20) {
        throw new SintryError(
          "invite_limit",
          "This workspace already has 20 pending invites. Revoke some before inviting more people.",
          409,
        );
      }
    }
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    let invite: InviteRow;
    if (pending[0] && pending[0].org_id !== c.get("orgId")
        && new Date(pending[0].expires_at).getTime() > Date.now()) {
      throw new SintryError(
        "already_invited",
        "That email already has a pending invite to another workspace.",
        409,
      );
    }
    if (pending[0] && pending[0].org_id === c.get("orgId")) {
      // Re-invite refreshes role and expiry instead of duplicating.
      const rows = await db.query<InviteRow>(
        `UPDATE org_invites SET role = $2, expires_at = $3, invited_by = $4
          WHERE id = $1 AND org_id = $5
          RETURNING id, org_id, email, role, status, invited_by, expires_at, created_at`,
        [pending[0].id, inviteRole, expiresAt.toISOString(), c.get("userId"), c.get("orgId")],
      );
      invite = rows[0] ?? pending[0];
    } else {
      invite = {
        id: crypto.randomUUID(), org_id: c.get("orgId"), email: body.email,
        role: inviteRole, status: "pending", invited_by: c.get("userId"),
        expires_at: expiresAt.toISOString(), created_at: new Date().toISOString(),
      };
      await db.query(
        `INSERT INTO org_invites (id, org_id, email, role, status, invited_by, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [invite.id, invite.org_id, invite.email, invite.role, invite.status,
         invite.invited_by, expiresAt.toISOString()],
      );
    }
    const org = await getOrg(c.get("orgId"));
    const appUrl = (env.APP_URL ?? "").replace(/\/$/, "");
    const emailSent = await sendEmail(
      body.email,
      `You've been invited to ${org.name} on Sintry`,
      `${c.get("email")} invited you to join ${org.name} on Sintry as ${inviteRole}. ` +
        `Sign in with this email address${appUrl ? ` at ${appUrl}` : ""} and you'll land in their workspace. ` +
        `The invite expires in 7 days.`,
    );
    await audit(c, "team.invited", "invite", invite.id, { email: body.email, role: inviteRole });
    return c.json({ invite: serializeInvite(invite), emailSent }, 201);
  });

  app.delete("/v1/team/invites/:id", async (c) => {
    requireTeamManager(c);
    const id = paramId(c);
    const existingInvite = (
      await db.query<InviteRow>(
        `SELECT id, org_id, email, role, status, invited_by, expires_at, created_at
           FROM org_invites WHERE id = $1 AND org_id = $2`,
        [id, c.get("orgId")],
      )
    )[0];
    if (!existingInvite || existingInvite.status !== "pending") throw notFound("Invite");
    if (existingInvite.role === "admin" && c.get("role") !== "owner") {
      throw new SintryError("forbidden", "Only the workspace owner can revoke an admin invite.", 403);
    }
    const rows = await db.query<{ id: string }>(
      `UPDATE org_invites SET status = $3
        WHERE id = $1 AND org_id = $2 AND status = $4 RETURNING id`,
      [id, c.get("orgId"), "revoked", "pending"],
    );
    if (!rows[0]) throw notFound("Invite");
    await audit(c, "team.invite_revoked", "invite", id, {});
    return c.json({ id, deleted: true });
  });

  app.delete("/v1/team/members/:id", async (c) => {
    requireTeamManager(c);
    const id = paramId(c);
    if (id === c.get("userId")) {
      throw new SintryError("validation_error", "You cannot remove yourself.", 400);
    }
    const rows = await db.query<UserRow>(
      `SELECT id, org_id, email, name, role FROM users WHERE id = $1 AND org_id = $2`,
      [id, c.get("orgId")],
    );
    const target = rows[0];
    if (!target) throw notFound("Member");
    if (target.role === "owner") {
      throw new SintryError("forbidden", "The workspace owner cannot be removed.", 403);
    }
    if (target.role === "admin" && c.get("role") !== "owner") {
      throw new SintryError("forbidden", "Only the workspace owner can remove an admin.", 403);
    }
    await db.query(`DELETE FROM sessions WHERE user_id = $1`, [id]);
    await db.query(`DELETE FROM users WHERE id = $1 AND org_id = $2`, [id, c.get("orgId")]);
    await audit(c, "team.member_removed", "user", id, { email: target.email, role: target.role });
    return c.json({ id, deleted: true });
  });

  // -- databases ---------------------------------------------------------------

  app.post("/v1/databases/test-connection", async (c) => {
    requireRole(c, "admin", "connect databases");
    checkCooldown(`test-connection:${c.get("userId")}`, 3000, "Test connection");
    const { connectionString } = await parseBody(c, testConnectionSchema);
    const parsed = parseStrict(connectionString);
    // Honest shape: the API runs on Workers and cannot open a raw TCP
    // connection to the customer's Postgres, so this parses and warns only.
    // The live test (version, size, role privileges) happens in the worker
    // when the first backup runs.
    return c.json({
      provider: parsed.provider,
      host: parsed.host,
      port: parsed.port,
      database: parsed.database,
      username: parsed.username,
      sslmode: parsed.sslmode,
      warnings: parsed.warnings,
      liveTest: "deferred_to_worker",
    });
  });

  app.post("/v1/databases", async (c) => {
    requireRole(c, "admin", "connect databases");
    const body = await parseBody(c, createDatabaseSchema);
    const parsed = parseStrict(body.connectionString);
    const orgId = c.get("orgId");
    const databaseCount = await countRows(
      `SELECT count(*)::int AS count FROM databases WHERE org_id = $1`, [orgId],
    );
    if (databaseCount >= 50) {
      throw new SintryError(
        "database_limit",
        "This workspace already watches 50 databases, the current limit.",
        409,
      );
    }

    let storageTargetId: string;
    if (body.storageTargetId) {
      storageTargetId = (await getStorageTarget(c, body.storageTargetId)).id;
    } else {
      const managed = await ensureManagedTarget(orgId);
      if (!managed) {
        throw new SintryError(
          "storage_not_configured",
          "Add a storage target first: Sintry-managed storage is not configured on this deployment, so backups need a bucket of yours to land in.",
          400,
        );
      }
      storageTargetId = managed.id;
    }

    const intervalMinutes = body.intervalMinutes ?? DEFAULT_INTERVAL_MINUTES;
    const id = crypto.randomUUID();
    const encrypted = await encryptString(env.SINTRY_MASTER_KEY, body.connectionString);
    await db.query(
      `INSERT INTO databases
         (id, org_id, name, provider, connection_string_encrypted, host,
          interval_minutes, status, storage_target_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'watching', $8)`,
      [id, orgId, body.name, parsed.provider, encrypted, parsed.host, intervalMinutes, storageTargetId],
    );
    await db.query(
      `INSERT INTO policies
         (id, org_id, database_id, min_interval_minutes, keep_all_hours,
          daily_days, weekly_weeks, monthly_months, retention, verification_mode)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, 'every')`,
      [
        crypto.randomUUID(),
        orgId,
        id,
        15,
        DEFAULT_RETENTION.keepAllHours,
        DEFAULT_RETENTION.dailyDays,
        DEFAULT_RETENTION.weeklyWeeks,
        DEFAULT_RETENTION.monthlyMonths,
        JSON.stringify(DEFAULT_RETENTION),
      ],
    );
    await audit(c, "database.connected", "database", id, { provider: parsed.provider });
    // Turning on watch enqueues the first backup (and its verification) now.
    const row = await getDatabase(c, id);
    const { jobId, backupId } = await queueBackup(row, c.get("userId"));
    return c.json(
      { ...serializeDatabase(row), warnings: parsed.warnings, firstBackupJobId: jobId, firstBackupId: backupId },
      201,
    );
  });

  app.get("/v1/databases", async (c) => {
    const rows = await db.query<DatabaseRow>(
      `${DATABASE_SELECT} WHERE d.org_id = $1 ORDER BY d.created_at DESC LIMIT 100`,
      [c.get("orgId")],
    );
    return c.json({ databases: rows.map(serializeDatabase) });
  });

  app.get("/v1/databases/:id", async (c) => {
    return c.json(serializeDatabase(await getDatabase(c, paramId(c))));
  });

  app.patch("/v1/databases/:id", async (c) => {
    requireRole(c, "admin", "change databases");
    const id = paramId(c);
    const body = await parseBody(c, patchDatabaseSchema);
    const existing = await getDatabase(c, id); // 404 for another org's database
    if (body.storageTargetId) await getStorageTarget(c, body.storageTargetId);
    if (body.intervalMinutes !== undefined) {
      const policy = (
        await db.query<PolicyRow>(
          `SELECT id, database_id, min_interval_minutes, retention, verification_mode
             FROM policies WHERE database_id = $1 AND org_id = $2`,
          [id, c.get("orgId")],
        )
      )[0];
      const floor = policy?.min_interval_minutes ?? 15;
      if (body.intervalMinutes < floor) {
        throw new SintryError(
          "validation_error",
          `intervalMinutes: must be at least the policy floor of ${floor} minutes. Lower the floor in the backup policy first.`,
          400,
        );
      }
    }

    const assignments: string[] = [];
    const params: unknown[] = [id, c.get("orgId")];
    const set = (column: string, value: unknown) => {
      params.push(value);
      assignments.push(`${column} = $${params.length}`);
    };
    if (body.name !== undefined) set("name", body.name);
    if (body.intervalMinutes !== undefined) set("interval_minutes", body.intervalMinutes);
    if (body.storageTargetId !== undefined) set("storage_target_id", body.storageTargetId);
    if (body.status !== undefined) set("status", body.status);

    let warnings: string[] | undefined;
    if (body.connectionString !== undefined) {
      // Credential rotation: strict-parse, re-encrypt, update host/provider.
      const parsed = parseStrict(body.connectionString);
      warnings = parsed.warnings;
      set("connection_string_encrypted",
        await encryptString(env.SINTRY_MASTER_KEY, body.connectionString));
      set("host", parsed.host);
      set("provider", parsed.provider);
      if (existing.status === "broken" && body.status === undefined) {
        set("status", "watching");
      }
      set("last_error", null);
    }
    await db.query(
      `UPDATE databases SET ${assignments.join(", ")} WHERE id = $1 AND org_id = $2`,
      params,
    );
    if (body.connectionString !== undefined) {
      await audit(c, "database.connection_rotated", "database", id, { warnings });
    } else {
      await audit(c, "database.updated", "database", id, {
        fields: Object.keys(body),
      });
    }
    const row = await getDatabase(c, id);
    return c.json({
      ...serializeDatabase(row),
      ...(warnings ? { warnings, testWarnings: warnings } : {}),
    });
  });

  app.delete("/v1/databases/:id", async (c) => {
    requireRole(c, "owner", "delete databases");
    const id = paramId(c);
    const database = await getDatabase(c, id);
    const deleteBackupFiles = c.req.query("deleteBackupFiles") === "true";
    const backups = await db.query<{ id: string; object_key: string | null; storage_target_id: string | null }>(
      `SELECT id, object_key, storage_target_id FROM backups WHERE database_id = $1 AND org_id = $2`,
      [id, c.get("orgId")],
    );
    let filesDeleted = 0;
    if (deleteBackupFiles) {
      // Delete objects first: if storage fails, nothing is removed and the
      // owner can retry or choose to keep the files.
      const byTarget = new Map<string, string[]>();
      for (const b of backups) {
        if (!b.object_key || !b.storage_target_id) continue;
        const keys = byTarget.get(b.storage_target_id) ?? [];
        keys.push(b.object_key, `${b.object_key}.manifest.json`);
        byTarget.set(b.storage_target_id, keys);
      }
      try {
        for (const [targetId, keys] of byTarget) {
          const storage = await storageFor(await getStorageTarget(c, targetId));
          for (const key of keys) { await storage.deleteObject(key); filesDeleted++; }
        }
      } catch {
        throw new SintryError("storage_delete_failed",
          "Sintry could not delete the backup files from storage, so nothing was deleted. Check the bucket credentials, or delete keeping the files.", 502);
      }
    }
    // Cancel queued work, then remove backup records (RESTRICT FK) and the
    // database itself. Pause is a separate PATCH status action.
    await db.query(`DELETE FROM jobs WHERE database_id = $1 AND status = 'queued'`, [id]);
    await db.query(`DELETE FROM backups WHERE database_id = $1 AND org_id = $2`, [id, c.get("orgId")]);
    await db.query(`DELETE FROM databases WHERE id = $1 AND org_id = $2`, [id, c.get("orgId")]);
    await audit(c, "database.deleted", "database", id, {
      mode: "hard", name: database.name, backupsRemoved: backups.length,
      backupFiles: deleteBackupFiles ? "deleted" : "kept_in_bucket", filesDeleted,
    });
    return c.json({ id, deleted: true, backupsRemoved: backups.length,
      message: deleteBackupFiles
        ? "Database and its backup files deleted permanently."
        : "Database deleted permanently. Encrypted backup files remain in your bucket." });
  });

  app.post("/v1/databases/:id/backup-now", async (c) => {
    const id = paramId(c);
    const database = await getDatabase(c, id);
    if (database.status === "paused") {
      throw new SintryError(
        "database_paused",
        "Watching is paused for this database. Resume it before taking a backup.",
        409,
      );
    }
    const { jobId, backupId, deduped } = await queueBackup(database, c.get("userId"));
    await audit(c, "database.backup_requested", "database", id, { jobId, backupId, deduped });
    return c.json({ jobId, backupId, status: "queued", deduped }, 202);
  });

  app.get("/v1/databases/:id/backups", async (c) => {
    const id = paramId(c);
    await getDatabase(c, id);
    const { limit, cursor } = pageParams(c);
    const rows = await db.query<BackupRow>(
      `SELECT b.id, b.database_id, b.status, b.started_at, b.finished_at,
              b.size_bytes, b.sha256, b.object_key, b.manifest, b.error, b.created_at, b.kind, b.label,
              v.status AS verification_status,
              EXISTS (
                SELECT 1 FROM jobs j
                 WHERE j.kind = 'verify' AND j.status IN ('queued', 'running')
                   AND j.payload ->> 'backupId' = b.id::text
              ) AS verify_active
         FROM backups b
         JOIN databases d ON d.id = b.database_id
         LEFT JOIN LATERAL (
           SELECT status FROM verifications
            WHERE backup_id = b.id
            ORDER BY created_at DESC, id DESC LIMIT 1
         ) v ON true
        WHERE b.database_id = $1 AND d.org_id = $2
          AND ($3::timestamptz IS NULL OR (b.created_at, b.id) < ($3::timestamptz, $4::uuid))
        ORDER BY b.created_at DESC, b.id DESC LIMIT $5`,
      [id, c.get("orgId"), cursor?.createdAt ?? null, cursor?.id ?? null, limit + 1],
    );
    const { page, nextCursor } = pageOf(rows, limit, (r) => r.created_at ?? new Date(0));
    return c.json({ backups: page.map(serializeBackup), nextCursor });
  });

  app.get("/v1/databases/:id/policy", async (c) => {
    const id = paramId(c);
    const database = await getDatabase(c, id);
    const rows = await db.query<PolicyRow>(
      `SELECT id, database_id, min_interval_minutes, retention, verification_mode
         FROM policies WHERE database_id = $1 AND org_id = $2`,
      [id, c.get("orgId")],
    );
    const row = rows[0];
    if (row) return c.json(serializePolicy(row));
    return c.json({
      id: null,
      databaseId: id,
      intervalFloorMinutes: 15,
      intervalMinutes: database.interval_minutes,
      retention: { ...DEFAULT_RETENTION },
      verificationMode: "every",
    });
  });

  app.put("/v1/databases/:id/policy", async (c) => {
    requireRole(c, "admin", "change backup policies");
    const id = paramId(c);
    const database = await getDatabase(c, id);
    const body = await parseBody(c, putPolicySchema);

    const existing = (
      await db.query<PolicyRow>(
        `SELECT id, database_id, min_interval_minutes, retention, verification_mode
           FROM policies WHERE database_id = $1 AND org_id = $2`,
        [id, c.get("orgId")],
      )
    )[0];
    const currentRetention = retentionSchema.safeParse(parseJsonColumn(existing?.retention));
    const retention = {
      ...(currentRetention.success ? currentRetention.data : DEFAULT_RETENTION),
      ...body.retention,
    };
    const intervalFloor = body.intervalFloorMinutes ?? existing?.min_interval_minutes ?? 15;
    const verificationMode = body.verificationMode ?? existing?.verification_mode ?? "every";
    if (
      retention.keepAllHours === 0 && retention.dailyDays === 0 &&
      retention.weeklyWeeks === 0 && retention.monthlyMonths === 0
    ) {
      throw new SintryError(
        "validation_error",
        "retention: at least one tier must keep backups; an all-zero policy would prune everything.",
        400,
      );
    }
    if (intervalFloor > database.interval_minutes) {
      throw new SintryError(
        "validation_error",
        `intervalFloorMinutes: ${intervalFloor} is above this database's ${database.interval_minutes}-minute interval, so backups could never run on schedule. Raise the interval or lower the floor.`,
        400,
      );
    }

    const rows = await db.query<PolicyRow>(
      `INSERT INTO policies
         (id, org_id, database_id, min_interval_minutes, keep_all_hours,
          daily_days, weekly_weeks, monthly_months, retention, verification_mode)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10)
       ON CONFLICT (database_id) DO UPDATE SET
         min_interval_minutes = EXCLUDED.min_interval_minutes,
         keep_all_hours = EXCLUDED.keep_all_hours,
         daily_days = EXCLUDED.daily_days,
         weekly_weeks = EXCLUDED.weekly_weeks,
         monthly_months = EXCLUDED.monthly_months,
         retention = EXCLUDED.retention,
         verification_mode = EXCLUDED.verification_mode
       RETURNING id, database_id, min_interval_minutes, retention, verification_mode`,
      [
        existing?.id ?? crypto.randomUUID(),
        c.get("orgId"),
        id,
        intervalFloor,
        retention.keepAllHours,
        retention.dailyDays,
        retention.weeklyWeeks,
        retention.monthlyMonths,
        JSON.stringify(retention),
        verificationMode,
      ],
    );
    const row = rows[0];
    if (!row) throw new SintryError("policy_save_failed", "That policy could not be saved.", 500);
    await audit(c, "database.policy_updated", "database", id, {
      intervalFloorMinutes: intervalFloor, verificationMode,
    });
    return c.json(serializePolicy(row));
  });

  // -- storage targets -----------------------------------------------------------

  app.get("/v1/storage-targets", async (c) => {
    // Surface the managed target as soon as it is configured, so the
    // dashboard can offer it without a separate setup step.
    await ensureManagedTarget(c.get("orgId"));
    const rows = await db.query<StorageTargetRow>(
      `SELECT id, org_id, name, kind, bucket, endpoint, region
         FROM storage_targets WHERE org_id = $1 ORDER BY created_at ASC LIMIT 100`,
      [c.get("orgId")],
    );
    return c.json({ storageTargets: rows.map(serializeStorageTarget) });
  });

  app.post("/v1/storage-targets", async (c) => {
    requireRole(c, "admin", "manage storage targets");
    const body = await parseBody(c, createStorageTargetSchema);
    const orgId = c.get("orgId");
    if (body.kind === "managed") {
      const managed = await ensureManagedTarget(orgId);
      if (!managed) {
        throw new SintryError(
          "storage_not_configured",
          "Sintry-managed storage is not configured on this deployment. Add your own S3-compatible bucket instead.",
          400,
        );
      }
      return c.json(serializeStorageTarget(managed), 201);
    }
    validateHttpUrlTarget(body.endpoint, {
      allowPrivateHosts: env.SINTRY_ALLOW_PRIVATE_HOSTS,
      label: "Storage endpoint",
    });
    const storageCount = await countRows(
      `SELECT count(*)::int AS count FROM storage_targets WHERE org_id = $1`, [orgId],
    );
    if (storageCount >= 20) {
      throw new SintryError(
        "storage_limit",
        "This workspace already has 20 storage targets, the current limit.",
        409,
      );
    }
    const credentialsEncrypted = await encryptString(
      env.SINTRY_MASTER_KEY,
      JSON.stringify({ accessKeyId: body.accessKeyId, secretAccessKey: body.secretAccessKey }),
    );
    const row: StorageTargetRow = {
      id: crypto.randomUUID(),
      org_id: orgId,
      name: body.name ?? body.bucket,
      kind: "byo",
      bucket: body.bucket,
      endpoint: body.endpoint,
      region: body.region ?? null,
      credentials_encrypted: credentialsEncrypted,
    };
    await db.query(
      `INSERT INTO storage_targets
         (id, org_id, name, kind, bucket, endpoint, region, credentials_encrypted)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [row.id, row.org_id, row.name, row.kind, row.bucket, row.endpoint, row.region, credentialsEncrypted],
    );
    await audit(c, "storage.created", "storage_target", row.id, { kind: "byo", bucket: row.bucket });
    return c.json(serializeStorageTarget(row), 201);
  });

  app.patch("/v1/storage-targets/:id", async (c) => {
    requireRole(c, "admin", "manage storage targets");
    const id = paramId(c);
    const body = await parseBody(c, patchStorageTargetSchema);
    const target = await getStorageTarget(c, id);
    if (target.kind === "managed" &&
        (body.bucket !== undefined || body.endpoint !== undefined ||
         body.accessKeyId !== undefined)) {
      throw new SintryError(
        "validation_error",
        "Sintry-managed storage cannot change bucket, endpoint or credentials; add your own bucket instead.",
        400,
      );
    }
    if (body.endpoint !== undefined) {
      validateHttpUrlTarget(body.endpoint, {
        allowPrivateHosts: env.SINTRY_ALLOW_PRIVATE_HOSTS,
        label: "Storage endpoint",
      });
    }
    const assignments: string[] = [];
    const params: unknown[] = [id, c.get("orgId")];
    const set = (column: string, value: unknown) => {
      params.push(value);
      assignments.push(`${column} = $${params.length}`);
    };
    if (body.name !== undefined) set("name", body.name);
    if (body.bucket !== undefined) set("bucket", body.bucket);
    if (body.endpoint !== undefined) set("endpoint", body.endpoint);
    if (body.region !== undefined) set("region", body.region);
    if (body.accessKeyId !== undefined && body.secretAccessKey !== undefined) {
      set("credentials_encrypted", await encryptString(
        env.SINTRY_MASTER_KEY,
        JSON.stringify({ accessKeyId: body.accessKeyId, secretAccessKey: body.secretAccessKey }),
      ));
    }
    await db.query(
      `UPDATE storage_targets SET ${assignments.join(", ")} WHERE id = $1 AND org_id = $2`,
      params,
    );
    await audit(c, "storage.updated", "storage_target", id, { fields: Object.keys(body) });
    return c.json(serializeStorageTarget(await getStorageTarget(c, id)));
  });

  app.delete("/v1/storage-targets/:id", async (c) => {
    requireRole(c, "admin", "manage storage targets");
    const id = paramId(c);
    const target = await getStorageTarget(c, id);
    if (target.kind === "managed") {
      throw new SintryError(
        "validation_error",
        "Sintry-managed storage cannot be deleted; point databases at your own bucket instead.",
        400,
      );
    }
    const inUse =
      (await countRows(
        `SELECT count(*)::int AS count FROM databases WHERE storage_target_id = $1`, [id],
      )) +
      (await countRows(
        `SELECT count(*)::int AS count FROM backups WHERE storage_target_id = $1`, [id],
      ));
    if (inUse > 0) {
      throw new SintryError(
        "storage_in_use",
        "That storage target is still used by a database or existing backups, so it cannot be deleted yet.",
        409,
      );
    }
    await db.query(
      `DELETE FROM storage_targets WHERE id = $1 AND org_id = $2`,
      [id, c.get("orgId")],
    );
    await audit(c, "storage.deleted", "storage_target", id, { bucket: target.bucket });
    return c.json({ id, deleted: true });
  });

  app.post("/v1/storage-targets/:id/test", async (c) => {
    requireRole(c, "admin", "manage storage targets");
    const target = await getStorageTarget(c, paramId(c));
    checkCooldown(`storage-test:${target.id}`, 10_000, "Storage test");
    const storage = await storageFor(target);
    try {
      await storage.testWrite();
    } catch (err) {
      await audit(c, "storage.test_failed", "storage_target", target.id, {});
      // Surface the provider status/code (never credentials or bodies) so
      // the failure is diagnosable instead of a generic bucket message.
      const detail =
        err instanceof SintryError && err.code === "storage_error" ? ` ${err.message}` : "";
      throw new SintryError(
        "storage_test_failed",
        `Sintry could not write to that bucket.${detail} Check the endpoint, bucket name and credentials, and that the credentials may write objects.`,
        502,
      );
    }
    await audit(c, "storage.tested", "storage_target", target.id, {});
    return c.json({ ok: true, message: "Write test passed. Backups can land in that bucket." });
  });

  // -- backups, download, restore ------------------------------------------------

  app.get("/v1/backups/:id", async (c) => {
    const backup = await getBackup(c, paramId(c));
    return c.json({ ...serializeBackup(backup), databaseName: backup.database_name ?? null });
  });

  app.get("/v1/backups/:id/verifications", async (c) => {
    const id = paramId(c);
    await getBackup(c, id);
    const { limit, cursor } = pageParams(c);
    const rows = await db.query<VerificationRow>(
      `SELECT v.id, v.backup_id, v.status, v.started_at, v.finished_at,
              v.duration_ms, v.check_results, v.error, v.created_at
         FROM verifications v
         JOIN backups b ON b.id = v.backup_id
         JOIN databases d ON d.id = b.database_id
        WHERE v.backup_id = $1 AND d.org_id = $2
          AND ($3::timestamptz IS NULL OR (v.created_at, v.id) < ($3::timestamptz, $4::uuid))
        ORDER BY v.created_at DESC, v.id DESC LIMIT $5`,
      [id, c.get("orgId"), cursor?.createdAt ?? null, cursor?.id ?? null, limit + 1],
    );
    const { page, nextCursor } = pageOf(rows, limit, (r) => r.created_at ?? new Date(0));
    return c.json({
      verifications: page.map((row) => ({
        id: row.id,
        backupId: row.backup_id,
        status: row.status,
        startedAt: toIso(row.started_at),
        finishedAt: toIso(row.finished_at),
        durationMs: toNumberOrNull(row.duration_ms),
        checks: parseJsonColumn(row.check_results),
        error: row.error,
      })),
      nextCursor,
    });
  });

  /**
   * Full manifest incl. wrappedDataKey + objectKey: the decrypt exit path.
   * Owner-only, no-store, audited. Pair with scripts/decrypt-backup.ts.
   */
  app.get("/v1/backups/:id/manifest", async (c) => {
    requireRole(c, "owner", "download backup manifests");
    const id = paramId(c);
    const backup = await getBackup(c, id);
    const manifest = parseJsonColumn(backup.manifest);
    if (!manifest) {
      throw new SintryError(
        "manifest_missing",
        "That backup has no manifest recorded.",
        409,
      );
    }
    await audit(c, "backup.manifest_downloaded", "backup", id, {
      databaseId: backup.database_id,
    });
    return c.json({ manifest });
  });

  app.post("/v1/backups/:id/download", async (c) => {
    requireRole(c, "owner", "download backups");
    const id = paramId(c);
    checkCooldown(`download:${c.get("userId")}:${id}`, 5000, "Download link");
    const backup = await getBackup(c, id);
    if (backup.status !== "succeeded" || !backup.object_key) {
      throw new SintryError(
        "backup_not_downloadable",
        "That backup did not finish successfully, so there is no file to download.",
        409,
      );
    }
    if (!backup.storage_target_id) {
      throw new SintryError(
        "storage_not_configured",
        "That backup has no storage target recorded, so Sintry cannot sign a download for it.",
        409,
      );
    }
    const target = await getStorageTarget(c, backup.storage_target_id);
    const storage = await storageFor(target);
    const url = await storage.presignGet(backup.object_key, DOWNLOAD_TTL_SECONDS);
    await audit(c, "backup.downloaded", "backup", id, { databaseId: backup.database_id });
    return c.json({ url, expiresInSeconds: DOWNLOAD_TTL_SECONDS });
  });

  /**
   * Enqueue a restore. When it overwrites the source database, a labeled
   * pre-restore safety backup is queued first and its id rides in the
   * restore payload: the worker waits for it and blocks the destructive
   * restore if it fails, unless the owner explicitly skipped it. That
   * safety snapshot is itself a restore point, so a mistaken restore can
   * be rolled back.
   */
  async function enqueueRestore(
    c: AppContext,
    backup: BackupRow,
    opts: {
      targetConnectionStringEncrypted: string;
      overwritesSource: boolean;
      skipSafetyBackup?: boolean | undefined;
      action: "backup.restore_requested" | "backup.rollback_requested";
      targetHost?: string;
      targetDatabase?: string;
      warnings?: string[];
    },
  ) {
    // A second restore for the same backup while one is queued/running
    // would dedupe onto the first job and could bypass its safety
    // snapshot. Refuse clearly instead.
    const activeRestore = await db.query<{ id: string }>(
      `SELECT id, payload FROM jobs
        WHERE kind = $1 AND status IN ('queued', 'running')
          AND payload ->> $2::text = $3::text
        ORDER BY created_at ASC LIMIT 1`,
      ["restore", "backupId", backup.id],
    );
    if (activeRestore[0]) {
      throw new SintryError(
        "restore_in_progress",
        "A restore of this backup is already queued or running. Wait for it to finish before requesting another.",
        409,
      );
    }
    let safetyBackupId: string | null = null;
    if (opts.overwritesSource && !opts.skipSafetyBackup) {
      const database = await getDatabase(c, backup.database_id);
      const safety = await queueBackup(database, c.get("userId"), {
        kind: "pre_restore",
        label: `Pre-restore safety \u00b7 snapshot of current state before restore`,
      });
      safetyBackupId = safety.backupId;
    }
    const { jobId, deduped } = await enqueueIfAbsent(db, "restore", {
      backupId: backup.id,
      databaseId: backup.database_id,
      targetConnectionStringEncrypted: opts.targetConnectionStringEncrypted,
      requestedBy: c.get("userId"),
      ...(safetyBackupId ? { safetyBackupId } : {}),
      ...(opts.skipSafetyBackup ? { skipSafetyBackup: true } : {}),
    }, { orgId: c.get("orgId"), maxAttempts: safetyBackupId ? 5 : 1 });
    await audit(c, opts.action, "backup", backup.id, {
      databaseId: backup.database_id,
      jobId,
      safetyBackupId,
      skipSafetyBackup: opts.skipSafetyBackup ?? false,
      targetHost: opts.targetHost,
      targetDatabase: opts.targetDatabase,
      warnings: opts.warnings,
    });
    return { jobId, deduped, safetyBackupId };
  }

  app.post("/v1/backups/:id/restore", async (c) => {
    requireRole(c, "owner", "restore backups");
    const id = paramId(c);
    const body = await parseBody(c, restoreSchema);
    const backup = await getBackup(c, id);
    if (backup.status !== "succeeded") {
      throw new SintryError(
        "backup_not_restorable",
        "That backup did not finish successfully, so it cannot be restored.",
        409,
      );
    }
    const target = parseStrict(body.targetConnectionString);
    let sameDatabase = false;
    if (backup.connection_string_encrypted) {
      const sourcePlain = await decryptString(
        env.SINTRY_MASTER_KEY,
        backup.connection_string_encrypted,
      );
      const source = parseConnectionString(sourcePlain);
      sameDatabase =
        source.host === target.host &&
        source.port === target.port &&
        source.database === target.database;
      if (sameDatabase) {
        const typed = body.confirmDatabaseName;
        if (typed !== source.database && typed !== backup.database_name) {
          throw new SintryError(
            "restore_confirmation_required",
            `That target is the same database this backup came from. Restoring over it replaces its contents; type the database name (${source.database}) to confirm.`,
            400,
          );
        }
      }
    }
    const targetConnectionStringEncrypted = await encryptString(
      env.SINTRY_MASTER_KEY,
      body.targetConnectionString,
    );
    const result = await enqueueRestore(c, backup, {
      targetConnectionStringEncrypted,
      overwritesSource: sameDatabase,
      skipSafetyBackup: body.skipSafetyBackup,
      action: "backup.restore_requested",
      targetHost: target.host,
      targetDatabase: target.database,
      warnings: target.warnings,
    });
    return c.json({ ...result, status: "queued", warnings: target.warnings }, 202);
  });

  /**
   * Roll back the source database to this restore point. Uses the stored
   * source connection (never shown), typed-name confirmation, and the
   * same pre-restore safety snapshot so the rollback itself is undoable.
   * Restore points are discrete backups, not continuous WAL PITR.
   */
  app.post("/v1/backups/:id/rollback", async (c) => {
    requireRole(c, "owner", "roll back databases");
    const id = paramId(c);
    const body = await parseBody(c, rollbackSchema);
    const backup = await getBackup(c, id);
    if (backup.status !== "succeeded") {
      throw new SintryError(
        "backup_not_restorable",
        "That restore point did not finish successfully, so it cannot be rolled back to.",
        409,
      );
    }
    if (!backup.connection_string_encrypted) {
      throw new SintryError(
        "source_connection_missing",
        "Sintry no longer has the source connection for this database, so it cannot roll back in place. Use Restore with a target connection string instead.",
        409,
      );
    }
    const sourcePlain = await decryptString(
      env.SINTRY_MASTER_KEY,
      backup.connection_string_encrypted,
    );
    const source = parseConnectionString(sourcePlain);
    const typed = body.confirmDatabaseName;
    if (typed !== source.database && typed !== backup.database_name) {
      throw new SintryError(
        "restore_confirmation_required",
        `Rolling back replaces the current contents of ${backup.database_name ?? source.database}. Type the database name (${backup.database_name ?? source.database}) to confirm.`,
        400,
      );
    }
    const result = await enqueueRestore(c, backup, {
      // Stored source connection is already master-key encrypted in the
      // exact format the restore worker decrypts.
      targetConnectionStringEncrypted: backup.connection_string_encrypted,
      overwritesSource: true,
      skipSafetyBackup: body.skipSafetyBackup,
      action: "backup.rollback_requested",
      targetHost: source.host,
      targetDatabase: source.database,
      warnings: [],
    });
    return c.json({ ...result, status: "queued", warnings: [] }, 202);
  });

  // -- alerts ----------------------------------------------------------------------

  function serializeAlert(row: AlertRow) {
    return {
      id: row.id,
      databaseId: row.database_id,
      databaseName: row.database_name,
      rule: row.rule,
      status: row.status,
      message: row.message,
      openedAt: toIso(row.opened_at),
      resolvedAt: toIso(row.resolved_at),
      channelsNotified: parseJsonColumn(row.channels_notified),
    };
  }

  app.get("/v1/alerts", async (c) => {
    const { limit, cursor } = pageParams(c);
    const rows = await db.query<AlertRow>(
      `SELECT a.id, a.database_id, a.rule, a.status, a.message,
              a.opened_at, a.resolved_at, a.channels_notified,
              a.opened_at AS created_at,
              d.name AS database_name
         FROM alerts a
         JOIN databases d ON d.id = a.database_id
        WHERE d.org_id = $1
          AND ($2::timestamptz IS NULL OR (a.opened_at, a.id) < ($2::timestamptz, $3::uuid))
        ORDER BY a.opened_at DESC, a.id DESC LIMIT $4`,
      [c.get("orgId"), cursor?.createdAt ?? null, cursor?.id ?? null, limit + 1],
    );
    const { page, nextCursor } = pageOf(rows, limit, (r) => r.opened_at);
    return c.json({ alerts: page.map(serializeAlert), nextCursor });
  });

  async function getAlert(c: AppContext, id: string): Promise<AlertRow> {
    const rows = await db.query<AlertRow>(
      `SELECT a.id, a.database_id, a.rule, a.status, a.message,
              a.opened_at, a.resolved_at, a.channels_notified,
              d.name AS database_name
         FROM alerts a
         JOIN databases d ON d.id = a.database_id
        WHERE a.id = $1 AND d.org_id = $2`,
      [id, c.get("orgId")],
    );
    const row = rows[0];
    if (!row) throw notFound("Alert");
    return row;
  }

  app.post("/v1/alerts/:id/ack", async (c) => {
    requireRole(c, "admin", "acknowledge alerts");
    const id = paramId(c);
    const alert = await getAlert(c, id);
    if (alert.status === "resolved") {
      throw new SintryError("alert_resolved", "That alert is already resolved.", 409);
    }
    await db.query(
      `UPDATE alerts SET status = $3, acknowledged_at = $4, acknowledged_by = $5
        WHERE id = $1 AND org_id = $2 AND status = $6`,
      [id, c.get("orgId"), "acknowledged", new Date().toISOString(), c.get("userId"), "open"],
    );
    await audit(c, "alert.acknowledged", "alert", id, { rule: alert.rule });
    return c.json(serializeAlert({ ...alert, status: "acknowledged" }));
  });

  app.post("/v1/alerts/:id/resolve", async (c) => {
    requireRole(c, "admin", "resolve alerts");
    const id = paramId(c);
    const alert = await getAlert(c, id);
    if (alert.status !== "resolved") {
      await db.query(
        `UPDATE alerts SET status = $3, resolved_at = $4
          WHERE id = $1 AND org_id = $2 AND status IN ('open', 'acknowledged')`,
        [id, c.get("orgId"), "resolved", new Date().toISOString()],
      );
      await audit(c, "alert.resolved", "alert", id, { rule: alert.rule });
      // Notify webhooks (best-effort; resolution already committed).
      const hooks = await db.query<WebhookRow>(
        `SELECT id, org_id, url, secret_encrypted, events, enabled, created_at
           FROM webhooks WHERE org_id = $1 AND enabled = true LIMIT 100`,
        [c.get("orgId")],
      ).catch(() => [] as WebhookRow[]);
      for (const hook of hooks) {
        const events = Array.isArray(parseJsonColumn(hook.events))
          ? (parseJsonColumn(hook.events) as string[])
          : [];
        if (events.length > 0 && !events.includes("alert.resolved")) continue;
        const result = await deliverWebhook(
          env.SINTRY_MASTER_KEY,
          { id: hook.id, url: hook.url, secret_encrypted: hook.secret_encrypted ?? null, events },
          "alert.resolved",
          { alert: { id, databaseId: alert.database_id, rule: alert.rule, status: "resolved" } },
          { fetchFn, allowPrivateHosts: env.SINTRY_ALLOW_PRIVATE_HOSTS, retries: 3 },
        ).catch(() => null);
        if (result) {
          await db.query(
            `UPDATE webhooks SET last_delivered_at = $3, last_error = $4
              WHERE id = $1 AND org_id = $2`,
            [hook.id, c.get("orgId"),
             result.ok ? new Date().toISOString() : (hook.last_delivered_at ?? null),
             result.ok ? null : result.error],
          ).catch(() => {});
        }
      }
    }
    return c.json(serializeAlert({
      ...alert, status: "resolved", resolved_at: new Date().toISOString(),
    }));
  });

  // -- webhooks ----------------------------------------------------------------------

  function serializeWebhook(row: WebhookRow) {
    const events = parseJsonColumn(row.events);
    return {
      id: row.id,
      url: row.url,
      events: Array.isArray(events) ? events : [],
      enabled: row.enabled ?? true,
      lastDeliveredAt: toIso(row.last_delivered_at ?? null),
      lastError: row.last_error ?? null,
      createdAt: toIso(row.created_at),
    };
  }

  app.get("/v1/webhooks", async (c) => {
    const rows = await db.query<WebhookRow>(
      `SELECT id, org_id, url, events, enabled, last_delivered_at, last_error, created_at
         FROM webhooks
        WHERE org_id = $1 ORDER BY created_at DESC LIMIT 100`,
      [c.get("orgId")],
    );
    return c.json({ webhooks: rows.map(serializeWebhook) });
  });

  app.post("/v1/webhooks", async (c) => {
    requireRole(c, "admin", "manage webhooks");
    const body = await parseBody(c, createWebhookSchema);
    validateHttpUrlTarget(body.url, {
      requireHttps: true,
      allowPrivateHosts: env.SINTRY_ALLOW_PRIVATE_HOSTS,
      label: "Webhook URL",
    });
    const webhookCount = await countRows(
      `SELECT count(*)::int AS count FROM webhooks WHERE org_id = $1`, [c.get("orgId")],
    );
    if (webhookCount >= 20) {
      throw new SintryError(
        "webhook_limit",
        "This workspace already has 20 webhooks, the current limit.",
        409,
      );
    }
    const id = crypto.randomUUID();
    // Shown once, stored encrypted; receivers verify Sintry's signature with it.
    const secret = `whsec_${randomToken(32)}`;
    const secretEncrypted = await encryptString(env.SINTRY_MASTER_KEY, secret);
    const events = body.events ?? [];
    await db.query(
      `INSERT INTO webhooks (id, org_id, url, secret_encrypted, events)
       VALUES ($1, $2, $3, $4, $5::jsonb)`,
      [id, c.get("orgId"), body.url, secretEncrypted, JSON.stringify(events)],
    );
    await audit(c, "webhook.created", "webhook", id, { events });
    return c.json({ id, url: body.url, events, secret }, 201);
  });

  app.post("/v1/webhooks/:id/test", async (c) => {
    requireRole(c, "admin", "manage webhooks");
    const id = paramId(c);
    const rows = await db.query<WebhookRow>(
      `SELECT id, org_id, url, secret_encrypted, events, enabled,
              last_delivered_at, last_error, created_at
         FROM webhooks WHERE id = $1 AND org_id = $2`,
      [id, c.get("orgId")],
    );
    const hook = rows[0];
    if (!hook) throw notFound("Webhook");
    checkCooldown(`webhook-test:${id}`, 10_000, "Webhook test");
    const result = await deliverWebhook(
      env.SINTRY_MASTER_KEY,
      { id: hook.id, url: hook.url, secret_encrypted: hook.secret_encrypted ?? null },
      "webhook.test",
      { message: "Sintry webhook test. If you can read this, delivery works." },
      { fetchFn, allowPrivateHosts: env.SINTRY_ALLOW_PRIVATE_HOSTS, retries: 1 },
    );
    await db.query(
      `UPDATE webhooks SET last_delivered_at = $3, last_error = $4
        WHERE id = $1 AND org_id = $2`,
      [id, c.get("orgId"),
       result.ok ? new Date().toISOString() : (hook.last_delivered_at ?? null),
       result.ok ? null : result.error],
    ).catch(() => {});
    await audit(c, "webhook.tested", "webhook", id, { ok: result.ok, status: result.status });
    if (!result.ok) {
      throw new SintryError(
        "webhook_test_failed",
        `That webhook did not accept the test delivery${result.status ? ` (responded ${result.status})` : ""}. Check the URL is reachable over https.`,
        502,
      );
    }
    return c.json({ ok: true, status: result.status });
  });

  app.delete("/v1/webhooks/:id", async (c) => {
    requireRole(c, "admin", "manage webhooks");
    const id = paramId(c);
    const rows = await db.query<{ id: string }>(
      `DELETE FROM webhooks WHERE id = $1 AND org_id = $2 RETURNING id`,
      [id, c.get("orgId")],
    );
    if (!rows[0]) throw notFound("Webhook");
    await audit(c, "webhook.deleted", "webhook", id, {});
    return c.json({ id, deleted: true });
  });

  // -- jobs ---------------------------------------------------------------------------

  app.get("/v1/jobs/:id", async (c) => {
    const id = paramId(c);
    const rows = await db.query<{
      id: string; kind: string; status: string; attempts: number;
      max_attempts: number; run_at: string | Date | null;
      last_error: string | null; created_at: string | Date;
      completed_at: string | Date | null; payload: unknown;
      database_id: string | null;
    }>(
      `SELECT j.id, j.kind, j.status, j.attempts, j.max_attempts, j.run_at,
              j.last_error, j.created_at, j.completed_at, j.payload, j.database_id
         FROM jobs j
         LEFT JOIN databases d ON d.id = j.database_id
         LEFT JOIN backups b ON b.id::text = j.payload ->> 'backupId'
        WHERE j.id = $1
          AND (j.org_id = $2 OR d.org_id = $2 OR b.org_id = $2)`,
      [id, c.get("orgId")],
    );
    const job = rows[0];
    if (!job) throw notFound("Job");
    const payload = parseJsonColumn(job.payload);
    const p = (typeof payload === "object" && payload !== null ? payload : {}) as
      Record<string, unknown>;
    return c.json({
      id: job.id,
      kind: job.kind,
      status: job.status,
      attempts: job.attempts,
      maxAttempts: job.max_attempts,
      databaseId: job.database_id ?? (typeof p.databaseId === "string" ? p.databaseId : null),
      backupId: typeof p.backupId === "string" ? p.backupId : null,
      runAt: toIso(job.run_at ?? null),
      lastError: job.last_error,
      createdAt: toIso(job.created_at),
      completedAt: toIso(job.completed_at ?? null),
    });
  });

  // -- audit ---------------------------------------------------------------------------

  app.get("/v1/audit-events", async (c) => {
    const { limit, cursor } = pageParams(c, 100, 500);
    const rows = await db.query<AuditRow>(
      `SELECT a.id, a.org_id, a.actor_user_id, u.email AS actor_email,
              a.action, a.target_type, a.target_id, a.ip, a.created_at
         FROM audit_events a
         LEFT JOIN users u ON u.id = a.actor_user_id
        WHERE a.org_id = $1
          AND ($2::timestamptz IS NULL OR (a.created_at, a.id) < ($2::timestamptz, $3::uuid))
        ORDER BY a.created_at DESC, a.id DESC LIMIT $4`,
      [c.get("orgId"), cursor?.createdAt ?? null, cursor?.id ?? null, limit + 1],
    );
    const { page, nextCursor } = pageOf(rows, limit, (r) => r.created_at);
    return c.json({
      auditEvents: page.map((row) => ({
        id: row.id,
        actorId: row.actor_user_id,
        actorEmail: row.actor_email ?? null,
        action: row.action,
        targetType: row.target_type,
        targetId: row.target_id,
        ip: row.ip,
        createdAt: toIso(row.created_at),
      })),
      nextCursor,
    });
  });

  return app;
}
