/** Outgoing reading notification: a small JSON POST saying a new reading was
 * stored and for which user, so a receiver can fetch it from the authenticated
 * Readings API. Delivery happens after the scale's upload has been committed
 * and never changes the reply to the scale. No measurement values are sent;
 * see contracts/webhooks/v1/README.md.
 */
import { saveSetting, setting } from "./settings.ts";

export const WEBHOOK_URL_SETTING = "reading_webhook_url";
export const WEBHOOK_LAST_SETTING = "reading_webhook_last";
export const WEBHOOK_VERSION = 1;
const TIMEOUT_MS = 10_000;

export type WebhookEvent = "reading.created" | "reading.assigned" | "test";
export interface WebhookEnv {
  DB: D1Database;
  /** Keeps the delivery alive after the response (Workers `ctx.waitUntil`). */
  waitUntil?: (task: Promise<unknown>) => void;
  /** Test seam; production uses the runtime's fetch. */
  webhookFetch?: typeof fetch;
}
export type WebhookResult = {
  at: number;
  event: WebhookEvent;
  ok: boolean;
  status?: number;
  error?: string;
};

type Row = Record<string, any>;

/** Returns the normalised URL, "" to disable, or null when unusable. */
export function webhookUrl(raw: string): string | null {
  const text = raw.trim();
  if (!text) return "";
  if (text.length > 2048) return null;
  try {
    const url = new URL(text);
    // fetch() refuses URLs with credentials in Node, so reject them up front.
    if (url.username || url.password) return null;
    return ["http:", "https:"].includes(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}

async function post(
  env: WebhookEnv,
  url: string,
  event: WebhookEvent,
  body: object,
): Promise<WebhookResult> {
  const result: WebhookResult = {
    at: Math.floor(Date.now() / 1000),
    event,
    ok: false,
  };
  try {
    const response = await (env.webhookFetch ?? fetch)(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": "YourOwnWeigh-Webhook/1",
      },
      body: JSON.stringify(body),
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    await response.body?.cancel();
    result.status = response.status;
    result.ok = response.status >= 200 && response.status < 300;
  } catch (cause) {
    // Never record the URL: it is the receiver's credential.
    result.error =
      cause instanceof Error && cause.name === "TimeoutError"
        ? "timed out"
        : "connection failed";
  }
  return result;
}

/** Keeps the outcome unless the URL changed while the delivery was running. */
async function remember(
  db: D1Database,
  url: string,
  result: WebhookResult,
): Promise<void> {
  if ((await setting(db, WEBHOOK_URL_SETTING)) === url)
    await saveSetting(db, WEBHOOK_LAST_SETTING, JSON.stringify(result)).run();
}

async function deliver(
  env: WebhookEnv,
  event: WebhookEvent,
  column: "payload_hash" | "id",
  keys: (string | number)[],
): Promise<void> {
  const url = await setting(env.DB, WEBHOOK_URL_SETTING);
  if (!url || !keys.length) return;
  // One notification per distinct affected user (not per reading): the body
  // carries no values, so a receiver re-syncs that user from the Readings API.
  const { results } = await env.DB.prepare(
    `SELECT DISTINCT r.user_id AS user_id,u.name AS user_name,u.short_name AS user_short_name
     FROM readings r LEFT JOIN users u ON u.id=r.user_id
     WHERE r.${column} IN (${keys.map(() => "?").join(",")})
     ORDER BY r.user_id`,
  )
    .bind(...keys)
    .all<Row>();
  let last: WebhookResult | undefined;
  for (const row of results ?? []) {
    last = await post(env, url, event, {
      version: WEBHOOK_VERSION,
      event,
      user:
        row.user_id === null
          ? null
          : {
              id: row.user_id,
              name: row.user_name,
              short_name: row.user_short_name,
            },
    });
    if (!last.ok) break;
  }
  if (last) await remember(env.DB, url, last);
}

/** Start delivery without delaying or failing the caller. */
export function queueReadingWebhook(
  env: WebhookEnv,
  event: "reading.created" | "reading.assigned",
  column: "payload_hash" | "id",
  keys: (string | number)[],
): void {
  if (!keys.length) return;
  const task = deliver(env, event, column, keys).catch(() => {
    console.error("Reading webhook delivery failed");
  });
  env.waitUntil?.(task);
}

/** Synchronous delivery for the Settings page's Send Test button. */
export async function sendTestWebhook(
  env: WebhookEnv,
): Promise<WebhookResult | null> {
  const url = await setting(env.DB, WEBHOOK_URL_SETTING);
  if (!url) return null;
  const result = await post(env, url, "test", {
    version: WEBHOOK_VERSION,
    event: "test",
    user: null,
  });
  await remember(env.DB, url, result);
  return result;
}

export function parseWebhookResult(raw: string | null): WebhookResult | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw);
    return typeof value?.at === "number" && typeof value?.ok === "boolean"
      ? value
      : null;
  } catch {
    return null;
  }
}
