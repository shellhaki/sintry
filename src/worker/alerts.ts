import type { Db } from "../contracts.ts";
import type { Env } from "../env.ts";
import { deliverWebhook, webhookWantsEvent } from "../webhooks.ts";
import { errorMessage, sanitizeMessage, type FetchFn } from "./shared.ts";

/**
 * Alert dispatch: open/dedupe an alert row, POST signed webhooks, send email.
 *
 * Rules (docs/spec/backup-and-verification.md#alerts):
 *   backup_failed | backup_overdue | size_anomaly |
 *   verification_failed | connection_broken
 *
 * Delivery honesty: channels_notified is written AFTER delivery attempts
 * and only lists channels that actually succeeded. Webhook rows record
 * last_delivered_at / last_error. Webhooks honor their events filter
 * (empty = all). Webhook and email delivery retry up to 3 attempts with
 * timeouts. dispatchAlert and resolveAlert never throw into the job path.
 */

export type AlertRule =
  | "backup_failed"
  | "backup_overdue"
  | "size_anomaly"
  | "verification_failed"
  | "connection_broken";

export interface AlertInput {
  databaseId: string;
  orgId: string;
  rule: AlertRule | string;
  message: string;
}

export interface AlertDispatchSummary {
  alertId: string | null;
  /** False when an identical unresolved alert already existed (deduped). */
  created: boolean;
  webhookDeliveries: number;
  emailSent: boolean;
  errors: string[];
}

interface AlertRow extends Record<string, unknown> {
  id: string;
  org_id?: string;
  database_id?: string;
  rule?: string;
}

interface WebhookRow extends Record<string, unknown> {
  id: string;
  url: string;
  secret_encrypted: string | null;
  events?: unknown;
  enabled?: boolean;
  last_delivered_at?: string | Date | null;
}

interface UserEmailRow extends Record<string, unknown> {
  email: string;
}

const RESEND_EMAILS_URL = "https://api.resend.com/emails";

function parseEvents(raw: unknown): string[] {
  const value = typeof raw === "string" ? safeJson(raw) : raw;
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

async function recordWebhookResult(
  db: Db,
  webhook: WebhookRow,
  ok: boolean,
  error: string | null,
): Promise<void> {
  await db
    .query(
      `UPDATE webhooks SET last_delivered_at = $2, last_error = $3 WHERE id = $1`,
      [
        webhook.id,
        ok ? new Date().toISOString() : (webhook.last_delivered_at ?? null),
        ok ? null : error,
      ],
    )
    .catch(() => {});
}

async function sendToWebhooks(
  db: Db,
  env: Env,
  orgId: string,
  event: string,
  payload: Record<string, unknown>,
  fetchFn: FetchFn | undefined,
  summary: AlertDispatchSummary,
): Promise<number> {
  const webhooks = await db.query<WebhookRow>(
    `SELECT id, url, secret_encrypted, events, enabled, last_delivered_at
       FROM webhooks WHERE org_id = $1 AND enabled = true`,
    [orgId],
  );
  let deliveries = 0;
  for (const webhook of webhooks) {
    const events = parseEvents(webhook.events);
    if (!webhookWantsEvent({ ...webhook, events }, event)) continue;
    const result = await deliverWebhook(
      env.SINTRY_MASTER_KEY,
      { id: webhook.id, url: webhook.url, secret_encrypted: webhook.secret_encrypted, events },
      event,
      payload,
      {
        fetchFn,
        allowPrivateHosts: env.SINTRY_ALLOW_PRIVATE_HOSTS,
        retries: 3,
        // Tests inject fetchFn and should not wait out real backoff.
        sleepMs: fetchFn ? async () => {} : undefined,
      },
    );
    await recordWebhookResult(db, webhook, result.ok, result.error);
    if (result.ok) {
      deliveries++;
    } else {
      summary.errors.push(`webhook ${webhook.id} failed: ${result.error ?? "unknown"}`);
    }
  }
  return deliveries;
}

export async function dispatchAlert(
  db: Db,
  env: Env | undefined,
  alert: AlertInput,
  fetchFn?: FetchFn,
): Promise<AlertDispatchSummary> {
  const summary: AlertDispatchSummary = {
    alertId: null,
    created: false,
    webhookDeliveries: 0,
    emailSent: false,
    errors: [],
  };
  const doFetch: FetchFn = fetchFn ?? ((url, init) => fetch(url, init));

  try {
    // Dedupe: one unresolved (open or acknowledged) alert per (database,
    // rule). Re-notifying on every retry would spam.
    const existing = await db.query<AlertRow>(
      `SELECT id FROM alerts
        WHERE database_id = $1 AND rule = $2
          AND status IN ('open', 'acknowledged')
        ORDER BY opened_at DESC LIMIT 1`,
      [alert.databaseId, alert.rule],
    );
    if (existing[0]) {
      summary.alertId = existing[0].id;
      return summary;
    }

    const openedAt = new Date();
    const inserted = await db.query<AlertRow>(
      `INSERT INTO alerts (org_id, database_id, rule, status, message,
                           opened_at, channels_notified)
       VALUES ($1, $2, $3, 'open', $4, $5, $6::jsonb)
       RETURNING id`,
      [
        alert.orgId,
        alert.databaseId,
        alert.rule,
        alert.message,
        openedAt.toISOString(),
        JSON.stringify([]),
      ],
    );
    summary.alertId = inserted[0]?.id ?? null;
    summary.created = true;

    const channels: string[] = [];
    if (env) {
      summary.webhookDeliveries = await sendToWebhooks(
        db,
        env,
        alert.orgId,
        "alert.opened",
        {
          alert: {
            id: summary.alertId,
            databaseId: alert.databaseId,
            orgId: alert.orgId,
            rule: alert.rule,
            message: alert.message,
            openedAt: openedAt.toISOString(),
          },
        },
        fetchFn,
        summary,
      );
      if (summary.webhookDeliveries > 0) channels.push("webhook");

      if (env.EMAIL_PROVIDER_API_KEY && env.ALERT_FROM_EMAIL) {
        try {
          const users = await db.query<UserEmailRow>(
            `SELECT email FROM users WHERE org_id = $1`,
            [alert.orgId],
          );
          const recipients = users.map((u) => u.email).filter((e) => e.includes("@"));
          if (recipients.length > 0) {
            for (let attempt = 1; attempt <= 3 && !summary.emailSent; attempt++) {
              try {
                const res = await doFetch(RESEND_EMAILS_URL, {
                  method: "POST",
                  headers: {
                    "content-type": "application/json",
                    authorization: `Bearer ${env.EMAIL_PROVIDER_API_KEY}`,
                  },
                  body: JSON.stringify({
                    from: env.ALERT_FROM_EMAIL,
                    to: recipients,
                    subject: `Sintry alert: ${alert.rule.replaceAll("_", " ")}`,
                    text: `${alert.message}\n\nDatabase: ${alert.databaseId}\nRule: ${alert.rule}\nOpened: ${openedAt.toISOString()}\n`,
                  }),
                  signal: AbortSignal.timeout(10_000),
                });
                if (res.ok) {
                  summary.emailSent = true;
                } else if (attempt === 3) {
                  summary.errors.push(`email provider responded ${res.status}`);
                }
              } catch (err) {
                if (attempt === 3) {
                  summary.errors.push(`email failed: ${sanitizeMessage(errorMessage(err))}`);
                }
              }
            }
            if (summary.emailSent) channels.push("email");
          }
        } catch (err) {
          summary.errors.push(`email failed: ${sanitizeMessage(errorMessage(err))}`);
        }
      }
    }

    if (summary.alertId) {
      await db
        .query(`UPDATE alerts SET channels_notified = $2::jsonb WHERE id = $1`, [
          summary.alertId,
          JSON.stringify(channels),
        ])
        .catch(() => {});
    }
  } catch (err) {
    summary.errors.push(sanitizeMessage(errorMessage(err)));
  }
  return summary;
}

/**
 * Resolves any unresolved alert for (database, rule) and, when env is
 * supplied, sends alert.resolved webhooks. Returns how many were
 * resolved. Never throws.
 */
export async function resolveAlert(
  db: Db,
  databaseId: string,
  rule: AlertRule | string,
  env?: Env,
  fetchFn?: FetchFn,
): Promise<number> {
  try {
    const rows = await db.query<AlertRow>(
      `UPDATE alerts
          SET status = 'resolved', resolved_at = now()
        WHERE database_id = $1 AND rule = $2
          AND status IN ('open', 'acknowledged')
        RETURNING id, org_id, database_id, rule`,
      [databaseId, rule],
    );
    if (env && rows.length > 0) {
      const summary: AlertDispatchSummary = {
        alertId: rows[0]?.id ?? null,
        created: false,
        webhookDeliveries: 0,
        emailSent: false,
        errors: [],
      };
      for (const row of rows) {
        if (!row.org_id) continue;
        await sendToWebhooks(
          db,
          env,
          row.org_id,
          "alert.resolved",
          {
            alert: {
              id: row.id,
              databaseId: row.database_id ?? databaseId,
              rule: row.rule ?? rule,
              status: "resolved",
            },
          },
          fetchFn,
          summary,
        ).catch(() => 0);
      }
    }
    return rows.length;
  } catch {
    return 0;
  }
}
