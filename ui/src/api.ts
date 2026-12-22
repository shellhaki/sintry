import type { HealthState } from "./format.ts";
import { resolveApiUrl } from "./api-url.ts";

// Injected at build time by scripts/build-ui.ts (SINTRY_API_BASE_URL).
// "" = same-origin (preview/dev/single-Worker); production split sets
// e.g. "https://api.sintry.nikka.boxd.sh".
declare const __SINTRY_API_BASE__: string;
const API_BASE = typeof __SINTRY_API_BASE__ === "string" ? __SINTRY_API_BASE__ : "";

export interface User { id: string; email: string; name: string | null; role: string }
export interface Org { id: string; name: string; plan: string }
export interface Me { user: User; org: Org; inviteNotice?: string }
export type Role = "owner" | "admin" | "member";
export function roleAtLeast(me: Me, min: Role): boolean {
  const rank: Record<string, number> = { member: 1, admin: 2, owner: 3 };
  return (rank[me.user.role] ?? 0) >= (rank[min] ?? 99);
}
export type Provider = "neon" | "supabase" | "generic";
export interface Database {
  id: string; name: string; provider: Provider; postgresVersion: string | null;
  intervalMinutes: number; status: string; storageTargetId: string | null;
  health: HealthState; lastBackupAt: string | null; lastSuccessfulBackupAt: string | null;
  lastVerifiedBackupAt: string | null; lastDumpDurationMs: number | null; sizeBytes: number | null;
  lastError: string | null;
}
export interface Retention { keepAllHours: number; dailyDays: number; weeklyWeeks: number; monthlyMonths: number }
export interface Policy {
  id: string | null; databaseId: string; intervalFloorMinutes: number;
  retention: Retention; verificationMode: string;
}
export interface Manifest {
  postgresVersion?: string; durationMs?: number;
  schemaFingerprint?: { tables: number; indexes: number; sequences: number; estimatedRows?: number };
  [key: string]: unknown;
}
export interface Backup {
  id: string; databaseId: string; status: string; startedAt: string | null;
  finishedAt: string | null; sizeBytes: number | null; sha256: string | null;
  manifest: Manifest | null; error: string | null;
  databaseName?: string | null;
  stage?: string; verificationStatus?: string | null;
  kind?: string; label?: string | null; createdAt?: string | null;
}
export interface VerificationCheck { passed?: boolean; [key: string]: unknown }
export interface Verification {
  id: string; backupId: string; status: string; startedAt: string | null;
  finishedAt: string | null; durationMs: number | null;
  checks: Record<string, VerificationCheck> | null; error: string | null;
}
export interface StorageTarget {
  id: string; name: string; kind: string; bucket: string | null;
  endpoint: string | null; region: string | null;
}
export interface Alert {
  id: string; databaseId: string; databaseName: string; rule: string; status: string;
  message: string | null; openedAt: string; resolvedAt: string | null; channelsNotified: unknown;
}
export interface Webhook {
  id: string; url: string; createdAt: string; events: string[];
  enabled: boolean; lastDeliveredAt: string | null; lastError: string | null;
}
export interface TeamMember {
  id: string; email: string; name: string | null; role: string;
  lastLoginAt: string | null; createdAt: string | null; isYou: boolean;
}
export interface TeamInvite {
  id: string; email: string; role: string; status: string;
  expiresAt: string | null; createdAt: string | null;
}
export interface AuditEvent {
  id: string; actorId: string | null; actorEmail: string | null; action: string; targetType: string | null;
  targetId: string | null; ip: string | null; createdAt: string;
}
export interface TestConnectionResult {
  provider: Provider; host: string; port: number; database: string;
  username: string; sslmode: string | null; warnings: string[]; liveTest: string;
}

export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
    this.name = "ApiError";
  }
}

export function apiErrorMessage(status: number, body: unknown): string {
  if (body && typeof body === "object" && "error" in body) {
    const error = (body as { error?: unknown }).error;
    if (error && typeof error === "object" && "message" in error) {
      const message = (error as { message?: unknown }).message;
      if (typeof message === "string" && message) return message;
    }
  }
  return `Request failed (${status}). Try again.`;
}

function apiErrorCode(body: unknown): string {
  if (body && typeof body === "object" && "error" in body) {
    const error = (body as { error?: unknown }).error;
    if (error && typeof error === "object" && "code" in error) {
      const code = (error as { code?: unknown }).code;
      if (typeof code === "string") return code;
    }
  }
  return "request_failed";
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  let response: Response;
  try {
    response = await fetch(resolveApiUrl(path, API_BASE), {
      ...init,
      credentials: "include",
      headers: { "content-type": "application/json", ...(init.headers ?? {}) },
    });
  } catch {
    throw new ApiError(0, "network", "Could not reach Sintry. Check your connection and try again.");
  }
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) throw new ApiError(response.status, apiErrorCode(body), apiErrorMessage(response.status, body));
  return body as T;
}

const post = <T>(path: string, data?: unknown) =>
  request<T>(path, { method: "POST", ...(data === undefined ? {} : { body: JSON.stringify(data) }) });

export const api = {
  me: () => request<Me>("/v1/me"),
  requestCode: (email: string) => post<{ message: string }>("/v1/auth/request-code", { email }),
  verifyCode: (email: string, code: string) => post<Me>("/v1/auth/verify", { email, code }),
  logout: () => post<{ message: string }>("/v1/auth/logout"),
  patchOrg: (name: string) => request<Org>("/v1/org", { method: "PATCH", body: JSON.stringify({ name }) }),
  databases: () => request<{ databases: Database[] }>("/v1/databases"),
  database: (id: string) => request<Database>(`/v1/databases/${encodeURIComponent(id)}`),
  testConnection: (connectionString: string) =>
    post<TestConnectionResult>("/v1/databases/test-connection", { connectionString }),
  createDatabase: (data: { name: string; connectionString: string; storageTargetId?: string; intervalMinutes?: number }) =>
    post<Database & { warnings: string[]; firstBackupJobId: string }>("/v1/databases", data),
  patchDatabase: (id: string, data: { name?: string; intervalMinutes?: number; storageTargetId?: string; status?: "watching" | "paused"; connectionString?: string }) =>
    request<Database & { warnings?: string[] }>(`/v1/databases/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(data) }),
  deleteDatabase: (id: string, deleteBackupFiles = false) =>
    request<{ id: string; deleted: boolean; backupsRemoved?: number; message?: string }>(
      `/v1/databases/${encodeURIComponent(id)}${deleteBackupFiles ? "?deleteBackupFiles=true" : ""}`,
      { method: "DELETE" }),
  backupNow: (id: string) => post<{ jobId: string; backupId: string | null; status: string; deduped: boolean }>(`/v1/databases/${encodeURIComponent(id)}/backup-now`),
  backups: (id: string, cursor?: string) =>
    request<{ backups: Backup[]; nextCursor: string | null }>(
      `/v1/databases/${encodeURIComponent(id)}/backups${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`),
  policy: (id: string) => request<Policy>(`/v1/databases/${encodeURIComponent(id)}/policy`),
  putPolicy: (id: string, data: { intervalFloorMinutes?: number; retention?: Partial<Retention>; verificationMode?: "every" | "sampled" }) =>
    request<Policy>(`/v1/databases/${encodeURIComponent(id)}/policy`, { method: "PUT", body: JSON.stringify(data) }),
  storageTargets: () => request<{ storageTargets: StorageTarget[] }>("/v1/storage-targets"),
  createStorageTarget: (data: Record<string, string>) => post<StorageTarget>("/v1/storage-targets", data),
  testStorageTarget: (id: string) => post<{ ok: boolean; message: string }>(`/v1/storage-targets/${encodeURIComponent(id)}/test`),
  patchStorageTarget: (id: string, data: Record<string, string>) =>
    request<StorageTarget>(`/v1/storage-targets/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(data) }),
  deleteStorageTarget: (id: string) =>
    request<{ id: string; deleted: boolean }>(`/v1/storage-targets/${encodeURIComponent(id)}`, { method: "DELETE" }),
  verifications: (backupId: string) =>
    request<{ verifications: Verification[] }>(`/v1/backups/${encodeURIComponent(backupId)}/verifications`),
  download: (backupId: string) =>
    post<{ url: string; expiresInSeconds: number }>(`/v1/backups/${encodeURIComponent(backupId)}/download`),
  restore: (backupId: string, data: { targetConnectionString: string; confirmDatabaseName?: string; skipSafetyBackup?: boolean }) =>
    post<{ jobId: string; status: string; warnings: string[]; safetyBackupId: string | null }>(`/v1/backups/${encodeURIComponent(backupId)}/restore`, data),
  rollback: (backupId: string, data: { confirmDatabaseName?: string; skipSafetyBackup?: boolean }) =>
    post<{ jobId: string; status: string; warnings: string[]; safetyBackupId: string | null }>(`/v1/backups/${encodeURIComponent(backupId)}/rollback`, data),
  alerts: () => request<{ alerts: Alert[]; nextCursor: string | null }>("/v1/alerts"),
  ackAlert: (id: string) => post<Alert>(`/v1/alerts/${encodeURIComponent(id)}/ack`),
  resolveAlert: (id: string) => post<Alert>(`/v1/alerts/${encodeURIComponent(id)}/resolve`),
  webhooks: () => request<{ webhooks: Webhook[] }>("/v1/webhooks"),
  createWebhook: (url: string) => post<{ id: string; url: string; secret: string }>("/v1/webhooks", { url }),
  testWebhook: (id: string) => post<{ ok: boolean; status: number }>(`/v1/webhooks/${encodeURIComponent(id)}/test`),
  deleteWebhook: (id: string) =>
    request<{ id: string; deleted: boolean }>(`/v1/webhooks/${encodeURIComponent(id)}`, { method: "DELETE" }),
  auditEvents: (limit = 100, cursor?: string) =>
    request<{ auditEvents: AuditEvent[]; nextCursor: string | null }>(
      `/v1/audit-events?limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`),
  patchMe: (name: string) => request<Me>("/v1/me", { method: "PATCH", body: JSON.stringify({ name }) }),
  team: () => request<{ members: TeamMember[]; invites: TeamInvite[] }>("/v1/team"),
  inviteMember: (email: string, role: "admin" | "member") =>
    post<{ invite: TeamInvite; emailSent: boolean }>("/v1/team/invites", { email, role }),
  revokeInvite: (id: string) =>
    request<{ id: string; deleted: boolean }>(`/v1/team/invites/${encodeURIComponent(id)}`, { method: "DELETE" }),
  removeMember: (id: string) =>
    request<{ id: string; deleted: boolean }>(`/v1/team/members/${encodeURIComponent(id)}`, { method: "DELETE" }),
};
