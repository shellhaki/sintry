import { createHmac } from "node:crypto";
import type { Db } from "../contracts.ts";
import { decryptString } from "../crypto/index.ts";
import type { Env } from "../env.ts";
import { errorMessage, sanitizeMessage, type FetchFn } from "./shared.ts";

/**
 * Alert dispatch: open/dedupe an alert row, POST signed webhooks, send email.
 *
 * Rules (docs/spec/backup-and-verification.md#alerts):
 *   backup_failed | backup_overdue | size_anomaly |
 *   verification_failed | connection_broken
 *
 * dispatchAlert and resolveAlert never throw into the job path: a broken
 * webhook or email provider must not fail a backup. Failures are collected
 * in the returned summary instead.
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
  /** False when an identical open alert already existed (deduped, not re-sent). */
  created: boolean;
  webhookDeliveries: number;
  emailSent: boolean;
  errors: string[];
}

interface AlertRow extends Record<string, unknown> {
  id: string;
}

interface WebhookRow extends Record<string, unknown> {
  id: string;
  url: string;
  secret_encrypted: string | null;
}

interface UserEmailRow extends Record<string, unknown> {
  email: string;
}

const RESEND_EMAILS_URL = "https://api.resend.com/emails";

export async function dispatchAlert(
  db: Db,
  env: Env,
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
    // Dedupe: one open alert per (database, rule). Re-notifying on every
    // retry would spam; the alert resolves when the condition clears.
    const existing = await db.query<AlertRow>(
      `SELECT id FROM alerts
        WHERE database_id = $1 AND rule = $2 AND status = 'open'
        ORDER BY opened_at DESC LIMIT 1`,
      [alert.databaseId, alert.rule],
    );
    if (existing[0]) {
      summary.alertId = existing[0].id;
      return summary;
    }

    const webhooks = await db.query<WebhookRow>(
      `SELECT id, url, secret_encrypted FROM webhooks WHERE org_id = $1 AND enabled = true`,
      [alert.orgId],
    );
    const emailConfigured = Boolean(env.EMAIL_PROVIDER_API_KEY && env.ALERT_FROM_EMAIL);
    const channels: string[] = [];
    if (webhooks.length > 0) channels.push("webhook");
    if (emailConfigured) channels.push("email");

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
        JSON.stringify(channels),
      ],
    );
    summary.alertId = inserted[0]?.id ?? null;
    summary.created = true;

    const body = JSON.stringify({
      type: "alert.opened",
      alert: {
        id: summary.alertId,
        databaseId: alert.databaseId,
        orgId: alert.orgId,
        rule: alert.rule,
        message: alert.message,
        openedAt: openedAt.toISOString(),
      },
    });

    for (const webhook of webhooks) {
      try {
        if (!webhook.secret_encrypted) {
          // Webhooks are always signed (security.md); without a secret we
          // refuse to send an unsigned payload a receiver cannot verify.
          summary.errors.push(`webhook ${webhook.id} has no signing secret; skipped`);
          continue;
        }
        const secret = await decryptString(env.SINTRY_MASTER_KEY, webhook.secret_encrypted);
        // HMAC-SHA256 hex over the raw JSON body; receivers verify before parsing.
        const signature = createHmac("sha256", secret).update(body).digest("hex");
        const res = await doFetch(webhook.url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-sintry-signature": signature,
            "x-sintry-event": "alert.opened",
          },
          body,
        });
        if (res.ok) {
          summary.webhookDeliveries += 1;
        } else {
          summary.errors.push(`webhook ${webhook.id} responded ${res.status}`);
        }
      } catch (err) {
        summary.errors.push(`webhook ${webhook.id} failed: ${sanitizeMessage(errorMessage(err))}`);
      }
    }

    if (emailConfigured) {
      try {
        const users = await db.query<UserEmailRow>(
          `SELECT email FROM users WHERE org_id = $1`,
          [alert.orgId],
        );
        const recipients = users.map((u) => u.email).filter((e) => e.includes("@"));
        if (recipients.length > 0) {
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
          });
          if (res.ok) {
            summary.emailSent = true;
          } else {
            summary.errors.push(`email provider responded ${res.status}`);
          }
        }
      } catch (err) {
        summary.errors.push(`email failed: ${sanitizeMessage(errorMessage(err))}`);
      }
    }
  } catch (err) {
    summary.errors.push(sanitizeMessage(errorMessage(err)));
  }
  return summary;
}

/** Resolves any open alert for (database, rule). Returns how many were resolved. Never throws. */
export async function resolveAlert(
  db: Db,
  databaseId: string,
  rule: AlertRule | string,
): Promise<number> {
  try {
    const rows = await db.query<AlertRow>(
      `UPDATE alerts
          SET status = 'resolved', resolved_at = now()
        WHERE database_id = $1 AND rule = $2 AND status = 'open'
        RETURNING id`,
      [databaseId, rule],
    );
    return rows.length;
  } catch {
    return 0;
  }
}
