/** Optional Apple push wake-up for native clients of the Readings API.
 * A client registers its device token for one user; after a reading for that
 * user is stored, the server asks Apple to wake the app, which then fetches
 * the reading itself. The push carries no reading, user or scale data.
 * Off unless the operator supplies an APNs key. See contracts/push/v1/README.md.
 */
export const PUSH_DEVICES_SETTING = "push_devices";
export const PUSH_LAST_SETTING = "push_last";
const MAX_DEVICES = 50;
const TIMEOUT_MS = 10_000;
const TOKEN_LIFETIME_S = 45 * 60; // Apple accepts 20 to 60 minutes.

export interface ApnsConfig {
  /** Ten-character key ID and team ID from the Apple developer account. */
  keyId: string;
  teamId: string;
  /** The .p8 file's text (PKCS#8 PEM, P-256). */
  privateKey: string;
}
export type ApnsReply = { status: number; reason?: string };
/** One HTTP/2 POST to Apple. Node needs its own transport (apns_node.ts). */
export type ApnsSend = (
  origin: string,
  path: string,
  headers: Record<string, string>,
  body: string,
) => Promise<ApnsReply>;
export interface PushEnv {
  DB: D1Database;
  waitUntil?: (task: Promise<unknown>) => void;
  apns?: ApnsConfig;
  /** Test seam and Node transport; the default uses the runtime's fetch. */
  apnsSend?: ApnsSend;
}
export interface PushDevice {
  token: string;
  user_id: number;
  topic: string;
  environment: "development" | "production";
  updated_at: number;
}
export type PushResult = {
  at: number;
  devices: number;
  delivered: number;
  error?: string;
};

const ORIGINS = {
  development: "https://api.sandbox.push.apple.com",
  production: "https://api.push.apple.com",
};

export function validDevice(
  token: string,
  userId: number,
  body: any,
): PushDevice | null {
  const topic = body?.topic,
    environment = body?.environment;
  if (
    !/^[0-9a-f]{64,200}$/.test(token) ||
    typeof topic !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9.-]{0,154}$/.test(topic) ||
    (environment !== "development" && environment !== "production")
  )
    return null;
  return {
    token,
    user_id: userId,
    topic,
    environment,
    updated_at: Math.floor(Date.now() / 1000),
  };
}

async function devices(db: D1Database): Promise<PushDevice[]> {
  const row = await db
    .prepare("SELECT value FROM settings WHERE key=?")
    .bind(PUSH_DEVICES_SETTING)
    .first<{ value: string }>();
  try {
    const list = JSON.parse(row?.value ?? "[]");
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

const save = (db: D1Database, key: string, value: unknown) =>
  db
    .prepare(
      "INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
    )
    .bind(key, JSON.stringify(value))
    .run();

/** A token belongs to one user at a time; registering again moves it. */
export async function registerDevice(
  db: D1Database,
  device: PushDevice,
): Promise<void> {
  const list = (await devices(db)).filter((d) => d.token !== device.token);
  list.push(device);
  // Oldest registrations fall off; clients re-register on every launch.
  list.sort((a, b) => a.updated_at - b.updated_at);
  await save(db, PUSH_DEVICES_SETTING, list.slice(-MAX_DEVICES));
}

export async function removeDevices(
  db: D1Database,
  tokens: string[],
): Promise<void> {
  if (!tokens.length) return;
  const list = await devices(db),
    kept = list.filter((d) => !tokens.includes(d.token));
  if (kept.length !== list.length) await save(db, PUSH_DEVICES_SETTING, kept);
}

const base64url = (bytes: Uint8Array | string) =>
  btoa(
    typeof bytes === "string" ? bytes : String.fromCharCode(...bytes),
  ).replace(/[+/=]/g, (c) => ({ "+": "-", "/": "_", "=": "" })[c]!);

let cached: { for: string; jwt: string; issued: number } | undefined;

/** Provider token (ES256 JWT), reused until it nears Apple's one-hour limit. */
export async function providerToken(
  config: ApnsConfig,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<string> {
  const owner = `${config.teamId}/${config.keyId}`;
  if (
    cached?.for === owner &&
    nowSeconds - cached.issued < TOKEN_LIFETIME_S &&
    nowSeconds >= cached.issued
  )
    return cached.jwt;
  const der = Uint8Array.from(
    atob(config.privateKey.replace(/-----[A-Z ]+-----|\s/g, "")),
    (c) => c.charCodeAt(0),
  );
  const key = await crypto.subtle.importKey(
    "pkcs8",
    der,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
  const unsigned = `${base64url(JSON.stringify({ alg: "ES256", kid: config.keyId }))}.${base64url(JSON.stringify({ iss: config.teamId, iat: nowSeconds }))}`;
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    new TextEncoder().encode(unsigned),
  );
  const jwt = `${unsigned}.${base64url(new Uint8Array(signature))}`;
  cached = { for: owner, jwt, issued: nowSeconds };
  return jwt;
}

const fetchSend: ApnsSend = async (origin, path, headers, body) => {
  const response = await fetch(origin + path, {
    method: "POST",
    headers,
    body,
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const text = await response.text();
  let reason: string | undefined;
  try {
    reason = JSON.parse(text).reason;
  } catch {
    /* Success has an empty body. */
  }
  return { status: response.status, reason };
};

async function wake(
  env: PushEnv,
  column: "payload_hash" | "id",
  keys: (string | number)[],
): Promise<void> {
  const config = env.apns;
  if (!config) return;
  const all = await devices(env.DB);
  if (!all.length) return;
  const { results } = await env.DB.prepare(
    `SELECT DISTINCT user_id FROM readings WHERE user_id IS NOT NULL AND ${column} IN (${keys.map(() => "?").join(",")})`,
  )
    .bind(...keys)
    .all<{ user_id: number }>();
  const users = new Set((results ?? []).map((r) => r.user_id));
  const targets = all.filter((d) => users.has(d.user_id));
  if (!targets.length) return;
  const result: PushResult = {
    at: Math.floor(Date.now() / 1000),
    devices: targets.length,
    delivered: 0,
  };
  const gone: string[] = [];
  try {
    const jwt = await providerToken(config);
    const send = env.apnsSend ?? fetchSend;
    for (const device of targets) {
      const reply = await send(
        ORIGINS[device.environment],
        `/3/device/${device.token}`,
        {
          authorization: `bearer ${jwt}`,
          "apns-topic": device.topic,
          "apns-push-type": "background",
          "apns-priority": "5",
          "apns-collapse-id": "readings",
          "content-type": "application/json",
        },
        '{"aps":{"content-available":1}}',
      );
      if (reply.status === 200) result.delivered++;
      else {
        // Never record the device token: it addresses someone's phone.
        result.error = `${reply.status} ${reply.reason ?? ""}`.trim();
        if (
          reply.status === 410 ||
          reply.reason === "BadDeviceToken" ||
          reply.reason === "DeviceTokenNotForTopic"
        )
          gone.push(device.token);
      }
    }
  } catch (cause) {
    result.error =
      cause instanceof Error && cause.name === "TimeoutError"
        ? "timed out"
        : cause instanceof Error && cause.name === "DataError"
          ? "invalid APNs key"
          : "connection failed";
  }
  await removeDevices(env.DB, gone);
  await save(env.DB, PUSH_LAST_SETTING, result);
}

/** Start the wake-up without delaying or failing the caller. */
export function queueReadingPush(
  env: PushEnv,
  column: "payload_hash" | "id",
  keys: (string | number)[],
): void {
  if (!env.apns || !keys.length) return;
  const task = wake(env, column, keys).catch(() => {
    console.error("Reading push failed");
  });
  env.waitUntil?.(task);
}
