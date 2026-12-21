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
import { enqueue } from "../queue/index.ts";
import { S3Storage } from "../storage/index.ts";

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
type WebhookRow = { id: string; org_id: string; url: string; created_at: string | Date };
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

function serializeBackup(row: BackupRow) {
  return {
    id: row.id,
    databaseId: row.database_id,
    status: row.status,
    startedAt: toIso(row.started_at),
    finishedAt: toIso(row.finished_at),
    sizeBytes: toNumberOrNull(row.size_bytes),
    sha256: row.sha256,
    objectKey: row.object_key,
    manifest: parseJsonColumn(row.manifest),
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
  })
  .strict();
const createWebhookSchema = z
  .object({
    url: z
      .string()
      .trim()
      .url()
      .max(2048)
      .refine((v) => v.startsWith("https://"), "Webhook URLs must use https."),
  })
  .strict();

async function parseBody<T>(c: AppContext, schema: z.ZodType<T>): Promise<T> {
  let raw: unknown;
  try {
    raw = await c.req.json();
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
         d.last_backup_at, d.last_dump_duration_ms, d.measured_size_bytes,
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
           WHERE a.database_id = d.id AND a.status = 'open') AS has_open_alert
    FROM databases d`;

export function createApp(deps: AppDeps): Hono<{ Variables: Variables }> {
  const { db, env } = deps;
  const fetchFn = deps.fetchFn ?? fetch;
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

  /** Owner/admin gate for team management. */
  function requireTeamManager(c: AppContext): void {
    if (c.get("role") !== "owner" && c.get("role") !== "admin") {
      throw new SintryError("forbidden", "Only workspace owners and admins can manage the team.", 403);
    }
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
    const bucket = target.bucket ?? env.STORAGE_BUCKET;
    const endpoint = target.endpoint ?? env.STORAGE_ENDPOINT;
    const region = target.region ?? env.STORAGE_REGION;
    let accessKeyId = env.STORAGE_ACCESS_KEY_ID;
    let secretAccessKey = env.STORAGE_SECRET_ACCESS_KEY;
    if (target.credentials_encrypted) {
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
    return new S3Storage(
      { endpoint, bucket, accessKeyId, secretAccessKey, ...(region ? { region } : {}) },
      fetchFn,
    );
  }

  async function getBackup(c: AppContext, id: string): Promise<BackupRow> {
    const rows = await db.query<BackupRow>(
      `SELECT b.id, b.database_id, b.status, b.started_at, b.finished_at,
              b.size_bytes, b.sha256, b.object_key, b.manifest, b.error,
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

    const recent = await db.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM login_codes
        WHERE email = $1 AND created_at > $2`,
      [email, new Date(now.getTime() - 60 * 60 * 1000).toISOString()],
    );
    if ((recent[0]?.count ?? 0) >= LOGIN_CODE_MAX_PER_HOUR) return c.json(generic);

    const code = randomLoginCode();
    const codeHash = await hmacHex(env.SESSION_SECRET, `login-code:${email}:${code}`);
    await db.query(
      `UPDATE login_codes SET consumed_at = $2 WHERE email = $1 AND consumed_at IS NULL`,
      [email, now.toISOString()],
    );
    await db.query(
      `INSERT INTO login_codes (id, email, code_hash, expires_at) VALUES ($1, $2, $3, $4)`,
      [crypto.randomUUID(), email, codeHash, new Date(now.getTime() + LOGIN_CODE_TTL_MS).toISOString()],
    );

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
      // Count the guess; burn the code after 5 wrong tries.
      await db.query(
        `UPDATE login_codes
            SET attempts = attempts + 1,
                consumed_at = CASE WHEN attempts + 1 >= 5 THEN $2::timestamptz ELSE consumed_at END
          WHERE id = $1`,
        [loginCode.id, now.toISOString()],
      );
      throw invalid;
    }
    await db.query(`UPDATE login_codes SET consumed_at = $2 WHERE id = $1`, [
      loginCode.id,
      now.toISOString(),
    ]);

    // First login creates the user and their org (owner role) — unless a
    // pending team invite for this email says otherwise, in which case the
    // user joins the inviting org with the invited role.
    let user = (
      await db.query<UserRow>(`SELECT id, org_id, email, name, role FROM users WHERE email = $1`, [email])
    )[0];
    if (!user) {
      const invites = await db.query<InviteRow>(
        `SELECT id, org_id, email, role, status, invited_by, expires_at, created_at
           FROM org_invites WHERE email = $1 AND status = $2
          ORDER BY created_at DESC LIMIT 1`,
        [email, "pending"],
      );
      const invite = invites[0];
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
      httpOnly: true,
      path: "/",
      sameSite: "Lax",
      maxAge: SESSION_TTL_MS / 1000,
      secure: !(env.APP_URL ?? "").startsWith("http://"),
    });
    const org = await getOrg(user.org_id);
    return c.json({
      user: { id: user.id, email: user.email, name: user.name ?? null, role: user.role },
      org: { id: org.id, name: org.name, plan: org.plan },
    });
  });

  app.post("/v1/auth/logout", async (c) => {
    const cookie = getCookie(c, SESSION_COOKIE);
    const token = cookie?.split(".")[0];
    if (token) {
      const tokenHash = await hmacHex(env.SESSION_SECRET, `session:${token}`);
      await db.query(`DELETE FROM sessions WHERE token_hash = $1`, [tokenHash]);
    }
    deleteCookie(c, SESSION_COOKIE, { path: "/" });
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
    const { name } = await parseBody(c, patchOrgSchema);
    const rows = await db.query<OrgRow>(
      `UPDATE orgs SET name = $2 WHERE id = $1 RETURNING id, name, plan`,
      [c.get("orgId"), name],
    );
    const org = rows[0];
    if (!org) throw notFound("Organisation");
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
    const members = await db.query<UserRow>(
      `SELECT id, org_id, email, name, role, last_login_at, created_at
         FROM users WHERE org_id = $1 ORDER BY created_at ASC`,
      [c.get("orgId")],
    );
    const invites = await db.query<InviteRow>(
      `SELECT id, org_id, email, role, status, invited_by, expires_at, created_at
         FROM org_invites WHERE org_id = $1 AND status = $2
        ORDER BY created_at DESC`,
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
    const pending = await db.query<InviteRow>(
      `SELECT id, org_id, email, role, status, invited_by, expires_at, created_at
         FROM org_invites WHERE email = $1 AND status = $2
        ORDER BY created_at DESC LIMIT 1`,
      [body.email, "pending"],
    );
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
    const { connectionString } = await parseBody(c, testConnectionSchema);
    const parsed = parseConnectionString(connectionString);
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
    const body = await parseBody(c, createDatabaseSchema);
    const parsed = parseConnectionString(body.connectionString);
    const orgId = c.get("orgId");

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
    const jobId = await enqueue(db, "backup", { databaseId: id, requestedBy: c.get("userId") });
    const row = await getDatabase(c, id);
    return c.json(
      { ...serializeDatabase(row), warnings: parsed.warnings, firstBackupJobId: jobId },
      201,
    );
  });

  app.get("/v1/databases", async (c) => {
    const rows = await db.query<DatabaseRow>(
      `${DATABASE_SELECT} WHERE d.org_id = $1 ORDER BY d.created_at DESC`,
      [c.get("orgId")],
    );
    return c.json({ databases: rows.map(serializeDatabase) });
  });

  app.get("/v1/databases/:id", async (c) => {
    return c.json(serializeDatabase(await getDatabase(c, paramId(c))));
  });

  app.patch("/v1/databases/:id", async (c) => {
    const id = paramId(c);
    const body = await parseBody(c, patchDatabaseSchema);
    await getDatabase(c, id); // 404 for another org's database
    if (body.storageTargetId) await getStorageTarget(c, body.storageTargetId);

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
    await db.query(
      `UPDATE databases SET ${assignments.join(", ")} WHERE id = $1 AND org_id = $2`,
      params,
    );
    return c.json(serializeDatabase(await getDatabase(c, id)));
  });

  app.delete("/v1/databases/:id", async (c) => {
    const id = paramId(c);
    await getDatabase(c, id);
    // Backup metadata is RESTRICT-protected: deleting a database must not
    // silently drop the record of objects in a customer bucket. With backups
    // present, stop watching (pause) and keep the history; without, delete.
    const counts = await db.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM backups WHERE database_id = $1`,
      [id],
    );
    if ((counts[0]?.count ?? 0) > 0) {
      await db.query(
        `UPDATE databases SET status = $3 WHERE id = $1 AND org_id = $2`,
        [id, c.get("orgId"), "paused"],
      );
      await audit(c, "database.deleted", "database", id, { mode: "paused_backups_kept" });
      return c.json({
        id,
        deleted: false,
        status: "paused",
        message:
          "Watching stopped. This database has backups, so its history was kept; backup files in your bucket are untouched.",
      });
    }
    await db.query(`DELETE FROM databases WHERE id = $1 AND org_id = $2`, [id, c.get("orgId")]);
    await audit(c, "database.deleted", "database", id, { mode: "hard" });
    return c.json({ id, deleted: true });
  });

  app.post("/v1/databases/:id/backup-now", async (c) => {
    const id = paramId(c);
    await getDatabase(c, id);
    const jobId = await enqueue(db, "backup", { databaseId: id, requestedBy: c.get("userId") });
    await audit(c, "database.backup_requested", "database", id, { jobId });
    return c.json({ jobId, status: "queued" }, 202);
  });

  app.get("/v1/databases/:id/backups", async (c) => {
    const id = paramId(c);
    await getDatabase(c, id);
    const rows = await db.query<BackupRow>(
      `SELECT b.id, b.database_id, b.status, b.started_at, b.finished_at,
              b.size_bytes, b.sha256, b.object_key, b.manifest, b.error
         FROM backups b
         JOIN databases d ON d.id = b.database_id
        WHERE b.database_id = $1 AND d.org_id = $2
        ORDER BY b.created_at DESC LIMIT 100`,
      [id, c.get("orgId")],
    );
    return c.json({ backups: rows.map(serializeBackup) });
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
    const id = paramId(c);
    await getDatabase(c, id);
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
    return c.json(serializePolicy(row));
  });

  // -- storage targets -----------------------------------------------------------

  app.get("/v1/storage-targets", async (c) => {
    // Surface the managed target as soon as it is configured, so the
    // dashboard can offer it without a separate setup step.
    await ensureManagedTarget(c.get("orgId"));
    const rows = await db.query<StorageTargetRow>(
      `SELECT id, org_id, name, kind, bucket, endpoint, region
         FROM storage_targets WHERE org_id = $1 ORDER BY created_at ASC`,
      [c.get("orgId")],
    );
    return c.json({ storageTargets: rows.map(serializeStorageTarget) });
  });

  app.post("/v1/storage-targets", async (c) => {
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
    return c.json(serializeStorageTarget(row), 201);
  });

  app.post("/v1/storage-targets/:id/test", async (c) => {
    const target = await getStorageTarget(c, paramId(c));
    const storage = await storageFor(target);
    try {
      await storage.testWrite();
    } catch {
      throw new SintryError(
        "storage_test_failed",
        "Sintry could not write to that bucket. Check the endpoint, bucket name and credentials, and that the credentials may write objects.",
        502,
      );
    }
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
    const rows = await db.query<VerificationRow>(
      `SELECT v.id, v.backup_id, v.status, v.started_at, v.finished_at,
              v.duration_ms, v.check_results, v.error
         FROM verifications v
         JOIN backups b ON b.id = v.backup_id
         JOIN databases d ON d.id = b.database_id
        WHERE v.backup_id = $1 AND d.org_id = $2
        ORDER BY v.created_at DESC LIMIT 100`,
      [id, c.get("orgId")],
    );
    return c.json({
      verifications: rows.map((row) => ({
        id: row.id,
        backupId: row.backup_id,
        status: row.status,
        startedAt: toIso(row.started_at),
        finishedAt: toIso(row.finished_at),
        durationMs: toNumberOrNull(row.duration_ms),
        checks: parseJsonColumn(row.check_results),
        error: row.error,
      })),
    });
  });

  app.post("/v1/backups/:id/download", async (c) => {
    const id = paramId(c);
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

  app.post("/v1/backups/:id/restore", async (c) => {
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
    const target = parseConnectionString(body.targetConnectionString);

    // Restoring over the source database needs the typed database name.
    if (backup.connection_string_encrypted) {
      const sourcePlain = await decryptString(
        env.SINTRY_MASTER_KEY,
        backup.connection_string_encrypted,
      );
      const source = parseConnectionString(sourcePlain);
      const sameDatabase =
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
    const jobId = await enqueue(db, "restore", {
      backupId: id,
      databaseId: backup.database_id,
      targetConnectionStringEncrypted,
      requestedBy: c.get("userId"),
    });
    await audit(c, "backup.restore_requested", "backup", id, {
      databaseId: backup.database_id,
      jobId,
      targetHost: target.host,
      targetDatabase: target.database,
      warnings: target.warnings,
    });
    return c.json({ jobId, status: "queued", warnings: target.warnings }, 202);
  });

  // -- alerts ----------------------------------------------------------------------

  app.get("/v1/alerts", async (c) => {
    const rows = await db.query<AlertRow>(
      `SELECT a.id, a.database_id, a.rule, a.status, a.message,
              a.opened_at, a.resolved_at, a.channels_notified,
              d.name AS database_name
         FROM alerts a
         JOIN databases d ON d.id = a.database_id
        WHERE d.org_id = $1
        ORDER BY a.opened_at DESC LIMIT 100`,
      [c.get("orgId")],
    );
    return c.json({
      alerts: rows.map((row) => ({
        id: row.id,
        databaseId: row.database_id,
        databaseName: row.database_name,
        rule: row.rule,
        status: row.status,
        message: row.message,
        openedAt: toIso(row.opened_at),
        resolvedAt: toIso(row.resolved_at),
        channelsNotified: parseJsonColumn(row.channels_notified),
      })),
    });
  });

  // -- webhooks ----------------------------------------------------------------------

  app.get("/v1/webhooks", async (c) => {
    const rows = await db.query<WebhookRow>(
      `SELECT id, org_id, url, created_at FROM webhooks
        WHERE org_id = $1 ORDER BY created_at DESC`,
      [c.get("orgId")],
    );
    return c.json({
      webhooks: rows.map((row) => ({
        id: row.id,
        url: row.url,
        createdAt: toIso(row.created_at),
      })),
    });
  });

  app.post("/v1/webhooks", async (c) => {
    const body = await parseBody(c, createWebhookSchema);
    const id = crypto.randomUUID();
    // Shown once, stored encrypted; receivers verify Sintry's signature with it.
    const secret = `whsec_${randomToken(32)}`;
    const secretEncrypted = await encryptString(env.SINTRY_MASTER_KEY, secret);
    await db.query(
      `INSERT INTO webhooks (id, org_id, url, secret_encrypted) VALUES ($1, $2, $3, $4)`,
      [id, c.get("orgId"), body.url, secretEncrypted],
    );
    return c.json({ id, url: body.url, secret }, 201);
  });

  app.delete("/v1/webhooks/:id", async (c) => {
    const id = paramId(c);
    const rows = await db.query<{ id: string }>(
      `DELETE FROM webhooks WHERE id = $1 AND org_id = $2 RETURNING id`,
      [id, c.get("orgId")],
    );
    if (!rows[0]) throw notFound("Webhook");
    return c.json({ id, deleted: true });
  });

  // -- audit ---------------------------------------------------------------------------

  app.get("/v1/audit-events", async (c) => {
    const limitParam = c.req.query("limit");
    const limitResult = z.coerce.number().int().min(1).max(500).safeParse(limitParam ?? 100);
    if (!limitResult.success) {
      throw new SintryError("validation_error", "limit: must be a whole number from 1 to 500", 400);
    }
    const rows = await db.query<AuditRow>(
      `SELECT a.id, a.org_id, a.actor_user_id, u.email AS actor_email,
              a.action, a.target_type, a.target_id, a.ip, a.created_at
         FROM audit_events a
         LEFT JOIN users u ON u.id = a.actor_user_id
        WHERE a.org_id = $1
        ORDER BY a.created_at DESC LIMIT $2`,
      [c.get("orgId"), limitResult.data],
    );
    return c.json({
      auditEvents: rows.map((row) => ({
        id: row.id,
        actorId: row.actor_user_id,
        actorEmail: row.actor_email ?? null,
        action: row.action,
        targetType: row.target_type,
        targetId: row.target_id,
        ip: row.ip,
        createdAt: toIso(row.created_at),
      })),
    });
  });

  return app;
}
