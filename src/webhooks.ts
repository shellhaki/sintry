import { decryptString } from "./crypto/index.ts";
import { validateHttpUrlTarget } from "./ssrf.ts";

/**
 * Signed webhook delivery shared by the API (test/resolved) and the worker
 * (alert dispatch). HMAC-SHA256 hex over the raw JSON body in
 * x-sintry-signature; x-sintry-event, x-sintry-event-id and
 * x-sintry-timestamp headers let receivers dedupe and reject replays.
 * Redirects are never followed (a 3xx to an internal address is an SSRF
 * bounce) and every attempt times out.
 */
export type WebhookFetchFn = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body: string;
    redirect?: "manual";
    signal?: AbortSignal;
  },
) => Promise<{ ok: boolean; status: number }>;

export interface WebhookTarget {
  id: string;
  url: string;
  secret_encrypted: string | null;
  events?: unknown | undefined;
  enabled?: boolean | undefined;
}

export const WEBHOOK_TIMEOUT_MS = 10_000;

export function webhookWantsEvent(target: WebhookTarget, event: string): boolean {
  const events = Array.isArray(target.events) ? target.events : [];
  return events.length === 0 || events.includes(event);
}

async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(message),
  );
  return [...new Uint8Array(signature)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export interface WebhookDeliveryResult {
  ok: boolean;
  status: number | null;
  error: string | null;
  attempts: number;
}

export async function deliverWebhook(
  masterKey: string,
  target: WebhookTarget,
  event: string,
  payload: Record<string, unknown>,
  opts: {
    fetchFn?: WebhookFetchFn | undefined;
    allowPrivateHosts?: boolean | undefined;
    retries?: number | undefined;
    timeoutMs?: number | undefined;
    sleepMs?: ((ms: number) => Promise<void>) | undefined;
  } = {},
): Promise<WebhookDeliveryResult> {
  const fetchFn: WebhookFetchFn =
    opts.fetchFn ?? ((url, init) => fetch(url, init));
  const retries = opts.retries ?? 1;
  const timeoutMs = opts.timeoutMs ?? WEBHOOK_TIMEOUT_MS;
  const sleep =
    opts.sleepMs ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  // Re-validate at dispatch time: a URL stored before SSRF rules (or edited
  // in the DB) must not become an internal request.
  try {
    validateHttpUrlTarget(target.url, {
      requireHttps: true,
      allowPrivateHosts: opts.allowPrivateHosts,
      label: "Webhook URL",
    });
  } catch {
    return { ok: false, status: null, error: "webhook URL blocked by SSRF guard", attempts: 0 };
  }
  if (!target.secret_encrypted) {
    return { ok: false, status: null, error: "webhook has no signing secret", attempts: 0 };
  }
  const secret = await decryptString(masterKey, target.secret_encrypted);
  const eventId = crypto.randomUUID();
  const body = JSON.stringify({ id: eventId, type: event, ...payload });
  const signature = await hmacHex(secret, body);

  let lastError: string | null = null;
  let lastStatus: number | null = null;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const res = await fetchFn(target.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-sintry-signature": signature,
          "x-sintry-event": event,
          "x-sintry-event-id": eventId,
          "x-sintry-timestamp": new Date().toISOString(),
        },
        body,
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
      lastStatus = res.status;
      if (res.ok) return { ok: true, status: res.status, error: null, attempts: attempt };
      lastError = `responded ${res.status}`;
      // 4xx (except 429) will not heal by retrying.
      if (res.status >= 400 && res.status < 500 && res.status !== 429) break;
    } catch (err) {
      lastStatus = null;
      lastError = err instanceof Error ? err.name : "network error";
    }
    if (attempt < retries) await sleep(Math.min(1000 * 2 ** (attempt - 1), 8000));
  }
  return { ok: false, status: lastStatus, error: lastError, attempts: retries };
}
