/** One HTTP application for Cloudflare Workers and the local Node listener. */
import {
  HEALTH_SYNC_BODY_TYPES,
  HEALTH_SYNC_METRICS,
  healthSyncValues,
  isHealthSyncMetric,
  metricValue,
  namedMetrics,
  readingHasMetricSql,
  observedMetrics,
  storedMeasures,
} from "./metrics.ts";
import {
  readingCandidateIds,
  refreshRecognitionWeight,
} from "./recognition.ts";
import {
  authorizationUrl,
  discover,
  exchangeCode,
  fetchUserinfo,
  groupsOf,
  normalizeIssuer,
  pkce,
  verifyIdToken,
  type Claims,
  type OidcConfig,
} from "./oidc.ts";
import { exportBackup, stageBackup, commitBackup } from "./backup.ts";
import { bodyTypeOf, isBodyType } from "./body_type.ts";
import {
  MAX_UPLOAD_BYTES,
  convertExport,
  exportFiles,
  importStatements,
  planImport,
  dropStagedImport,
  stageImport,
  stagedImport,
} from "./withings_import.ts";
import {
  firmwareObservation,
  firmwareVersion,
} from "./firmware_observation.ts";
import {
  firmwareWorkspace,
  scalesWorkspace,
  accountsSection,
  oidcSection,
  settingsWorkspace,
  syncPage,
} from "./integrated_ui.ts";
import {
  isLanguagePreference,
  resolveLanguage,
  translateMessage,
  translator,
  type MessageKey,
} from "./i18n.ts";
import { SCALE_MODELS, isBodyPlus, productName, scaleModel } from "./models.ts";
import {
  APPENDS_LOCAL_USERS,
  handleScaleRequest,
  zoneTriplet,
  roster,
  screenChoices,
  screenIds,
} from "./scale_api.ts";
import { chosenScreens, type ScreenChoice } from "./screens.ts";
import { saveSetting, setting } from "./settings.ts";
import { cmToFeet, feetToCm, kgToPounds, poundsToKg } from "./units.ts";
import {
  WEBHOOK_LAST_SETTING,
  WEBHOOK_URL_SETTING,
  parseWebhookResult,
  queueReadingWebhook,
  sendTestWebhook,
  webhookUrl,
  type WebhookEnv,
} from "./webhooks.ts";
import {
  accountPage,
  batteryOf,
  dashboardPage,
  syncTokenPage,
  escapeHtml,
  layout,
  loginPage,
  readingsPage,
  setupPage,
  severalScales,
  userReadingsPage,
  historyImportReview,
  usersPage,
} from "./ui.ts";

type Row = Record<string, any>;
type Value = string | number | null;
export interface AppEnv {
  bridgeRequest?: (
    request: Request,
    adminId: string | null,
  ) => Promise<Response>;
  DB: D1Database;
  ASSETS?: { fetch(request: Request): Promise<Response> };
  ALLOW_HTTP_SCALE?: boolean;
  YOW_BOOTSTRAP_TOKEN?: string;
  captureWithings?: (scale: Row) => Promise<string>;
  lookupFirmwareOffer?: (identity: Row) => Promise<Row>;
  /** Keeps reading-webhook deliveries alive after the response (Workers). */
  waitUntil?: WebhookEnv["waitUntil"];
  webhookFetch?: WebhookEnv["webhookFetch"];
  /** Fetch used for OIDC discovery, token and key requests (tests inject one). */
  oidcFetch?: typeof fetch;
}
const SCALE_PATHS = new Set([
  "/once",
  "/session",
  "/cgi-bin/once",
  "/cgi-bin/session",
  "/cgi-bin/measure",
  "/measure",
  "/v2/screen",
  "/v2/summary",
  "/v2/weather",
  "/v2/event",
  "/v2/measure",
  "/v2/feature",
]);
const SESSION_COOKIE = "yow_session";
const MAC = /^(?:[0-9a-f]{2}[:-]){5}[0-9a-f]{2}$|^[0-9a-f]{12}$/i;
const SHORT = /^[A-Za-z0-9]{1,3}$/;
const utf8 = new TextEncoder();
const now = () => Math.floor(Date.now() / 1000);
const randomHex = (bytes: number) =>
  Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
const hex = (bytes: Uint8Array) =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
async function digest(value: string): Promise<string> {
  return hex(
    new Uint8Array(await crypto.subtle.digest("SHA-256", utf8.encode(value))),
  );
}
function equal(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i++)
    difference |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return difference === 0;
}
async function pbkdf2(
  password: string,
  salt: Uint8Array<ArrayBuffer>,
  iterations: number,
): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    utf8.encode(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  return hex(
    new Uint8Array(
      await crypto.subtle.deriveBits(
        { name: "PBKDF2", hash: "SHA-256", salt, iterations },
        key,
        256,
      ),
    ),
  );
}
async function passwordHash(password: string): Promise<string> {
  if (password.length < 8 || password.length > 1024)
    throw new Error("Password must contain 8 to 1024 characters");
  const salt = crypto.getRandomValues(new Uint8Array(16));
  // Workers WebCrypto caps PBKDF2 at 100,000 iterations. Use the same
  // password-hash format in both Node and Worker deployments.
  return `pbkdf2_sha256$100000$${hex(salt)}$${await pbkdf2(password, salt, 100000)}`;
}
async function passwordMatches(
  password: string,
  encoded: string | null,
): Promise<boolean> {
  if (!encoded || password.length > 1024) return false;
  const [algorithm, count, salt, expected] = encoded.split("$");
  const iterations = Number(count);
  if (
    algorithm !== "pbkdf2_sha256" ||
    !Number.isInteger(iterations) ||
    iterations < 100000 ||
    iterations > 1000000 ||
    !/^[0-9a-f]{32}$/i.test(salt) ||
    !/^[0-9a-f]{64}$/i.test(expected)
  )
    return false;
  const bytes = Uint8Array.from(salt.match(/../g)!, (part) =>
    parseInt(part, 16),
  );
  return equal(
    await pbkdf2(password, bytes, iterations),
    expected.toLowerCase(),
  );
}
async function one<T extends Row>(
  db: D1Database,
  sql: string,
  ...args: Value[]
): Promise<T | null> {
  return db
    .prepare(sql)
    .bind(...args)
    .first<T>();
}
async function rows<T extends Row>(
  db: D1Database,
  sql: string,
  ...args: Value[]
): Promise<T[]> {
  return (
    await db
      .prepare(sql)
      .bind(...args)
      .all<T>()
  ).results;
}
async function run(
  db: D1Database,
  sql: string,
  ...args: Value[]
): Promise<D1Result> {
  return db
    .prepare(sql)
    .bind(...args)
    .run();
}
async function accountLinks(db: D1Database): Promise<Map<number, Set<number>>> {
  const links = new Map<number, Set<number>>();
  for (const row of await rows<{ account_id: number; user_id: number }>(
    db,
    "SELECT account_id,user_id FROM account_users",
  ))
    links.set(row.account_id, (links.get(row.account_id) ?? new Set()).add(row.user_id));
  return links;
}
/** Per-metric Health receipts of a reading `r` as a JSON object (metric -> synced_at),
 * as a subquery so a reading with several receipts stays one row. */
const HEALTH_SYNC_RECEIPTS_SQL =
  "(SELECT json_group_object(h.metric,h.synced_at) FROM health_sync_receipts h WHERE h.user_id=r.user_id AND h.reading_id=r.id) AS health_sync_receipts, (SELECT u.height_cm FROM users u WHERE u.id=r.user_id) AS user_height_cm";
/** ISO time of each Health receipt (metric -> time) of a reading row. */
function healthSyncReceiptTimes(r: Row): Record<string, string> {
  return Object.fromEntries(
    Object.entries(parseJson(r.health_sync_receipts) ?? {}).map(
      ([metric, at]) => [metric, new Date(Number(at) * 1000).toISOString()],
    ),
  );
}
async function scaleCount(db: D1Database): Promise<number> {
  return (
    (await one<{ count: number }>(db, "SELECT COUNT(*) AS count FROM scales"))
      ?.count ?? 0
  );
}
function html(body: string, status = 200, cookie?: string): Response {
  const headers = new Headers({
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy":
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'",
  });
  if (cookie) headers.set("Set-Cookie", cookie);
  return new Response(body, { status, headers });
}
function json(body: unknown, status = 200): Response {
  return Response.json(body, {
    status,
    headers: {
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
function redirect(path: string, notice = "", cookie?: string): Response {
  const url = new URL(path, "https://local.invalid");
  if (notice) url.searchParams.set("notice", notice.slice(0, 250));
  const headers = new Headers({
    Location: url.pathname + url.search + url.hash,
    "Cache-Control": "no-store",
  });
  if (cookie) headers.set("Set-Cookie", cookie);
  return new Response(null, { status: 303, headers });
}
function cookieValue(request: Request): string | null {
  return (
    /(?:^|;\s*)yow_session=([a-f0-9]{64})(?:;|$)/.exec(
      request.headers.get("Cookie") ?? "",
    )?.[1] ?? null
  );
}
type BrowserSession = {
  token_hash: string;
  csrf: string;
  is_admin: number;
  auth_version: number;
  expires_at: number;
  account_id?: number | null;
};
/** The signed-in browser account. `userIds` are the people it may see. */
export type Account = {
  id: number;
  username: string;
  role: "admin" | "user";
  /** Sees every person: an administrator who did not narrow their own view. */
  all: boolean;
  userIds: number[];
};
async function browserSession(
  db: D1Database,
  request: Request,
): Promise<{ row: BrowserSession; cookie?: string }> {
  const token = cookieValue(request);
  if (token) {
    const found = await one<BrowserSession>(
      db,
      "SELECT * FROM admin_sessions WHERE token_hash=? AND expires_at>?",
      await digest(token),
      now(),
    );
    if (found) return { row: found };
  }
  const fresh = randomHex(32);
  const row = {
    token_hash: await digest(fresh),
    csrf: randomHex(24),
    is_admin: 0,
    auth_version: 0,
    expires_at: now() + 86400,
  };
  await db.batch([
    db.prepare("DELETE FROM admin_sessions WHERE expires_at<=?").bind(now()),
    db
      .prepare(
        "INSERT INTO admin_sessions(token_hash,csrf,is_admin,auth_version,expires_at) VALUES(?,?,?,?,?)",
      )
      .bind(
        row.token_hash,
        row.csrf,
        row.is_admin,
        row.auth_version,
        row.expires_at,
      ),
  ]);
  return {
    row,
    cookie: `${SESSION_COOKIE}=${fresh}; HttpOnly; ${new URL(request.url).protocol === "https:" ? "Secure; " : ""}SameSite=Strict; Path=/; Max-Age=86400`,
  };
}
/** Turns the pre-accounts shared admin password into the account "admin". */
async function adminExists(db: D1Database): Promise<boolean> {
  if (await one(db, "SELECT 1 AS found FROM accounts WHERE role='admin' LIMIT 1"))
    return true;
  const legacy = await setting(db, "admin_password");
  if (!legacy) return false;
  await db.batch([
    db
      .prepare(
        "INSERT OR IGNORE INTO accounts(username,password_hash,role,created_at) VALUES('admin',?,'admin',?)",
      )
      .bind(legacy, now()),
    db.prepare("DELETE FROM settings WHERE key='admin_password'"),
  ]);
  return true;
}
async function currentAccount(
  db: D1Database,
  session: BrowserSession,
): Promise<Account | null> {
  if (
    session.is_admin !== 1 ||
    session.account_id == null ||
    session.auth_version !== Number((await setting(db, "auth_version")) ?? "0")
  )
    return null;
  const account = await one<{
    id: number;
    username: string;
    role: string;
    see_all: number;
  }>(
    db,
    "SELECT id,username,role,see_all FROM accounts WHERE id=? AND disabled=0",
    session.account_id,
  );
  if (!account) return null;
  const people = await rows<{ user_id: number }>(
    db,
    "SELECT user_id FROM account_users WHERE account_id=?",
    account.id,
  );
  return {
    id: account.id,
    username: account.username,
    role: account.role === "admin" ? "admin" : "user",
    all: account.role === "admin" && account.see_all === 1,
    userIds: people.map((row) => row.user_id),
  };
}
/** Person pages: administrators open every person, other accounts their own.
 * An administrator's narrowed view only affects the overviews (`userScope`). */
const canSeeUser = (account: Account, userId: number): boolean =>
  account.role === "admin" || account.userIds.includes(userId);
/** Largest request body accepted for a path: uploads get more room. */
export function requestLimit(path: string): number {
  if (path === "/api/backup/import") return 10 * 1024 * 1024;
  if (/^\/users\/\d+\/import$/.test(path)) return MAX_UPLOAD_BYTES + 65536;
  return 256000;
}
/** Scales a history import can be filed under: the person's own scales,
 * or every scale if they are on none yet. */
async function historyImportScales(db: D1Database, userId: number) {
  const own = await rows(
    db,
    "SELECT s.id,s.label FROM scales s JOIN scale_users su ON su.scale_id=s.id WHERE su.user_id=? ORDER BY s.label,s.id",
    userId,
  );
  return own.length
    ? own
    : rows(db, "SELECT id,label FROM scales ORDER BY label,id");
}
/** The person syncs to Apple Health if the shortcut confirmed a reading. */
async function usesHealthSync(db: D1Database, userId: number) {
  return !!(await one(
    db,
    "SELECT 1 FROM health_sync_receipts WHERE user_id=? LIMIT 1",
    userId,
  ));
}
/** SQL fragment limiting `column` to the people an account may see. */
const userScope = (account: Account, column: string): string =>
  account.all
    ? ""
    : ` AND ${column} IN (${account.userIds.map(Number).join(",") || "NULL"})`;
type OidcSettings = {
  enabled: boolean;
  name: string;
  issuer: string;
  clientId: string;
  hasSecret: boolean;
  autoCreate: boolean;
  /** Whether accounts with the role "user" may still sign in with a password. */
  passwordUsers: boolean;
  /** Members of this group are administrators; empty means roles are not synced. */
  adminGroup: string;
  groupsClaim: string;
  scopes: string;
  config: OidcConfig | null;
};
async function oidcSettings(db: D1Database): Promise<OidcSettings> {
  const issuer = (await setting(db, "oidc_issuer")) ?? "";
  const clientId = (await setting(db, "oidc_client_id")) ?? "";
  const secret = (await setting(db, "oidc_client_secret")) ?? "";
  const enabled =
    (await setting(db, "oidc_enabled")) === "1" &&
    !!issuer &&
    !!clientId &&
    !!secret;
  return {
    enabled,
    name: (await setting(db, "oidc_name")) || "OIDC",
    issuer,
    clientId,
    hasSecret: !!secret,
    autoCreate: (await setting(db, "oidc_auto_create")) === "1",
    passwordUsers: (await setting(db, "password_login_users")) !== "0",
    adminGroup: (await setting(db, "oidc_admin_group")) ?? "",
    groupsClaim: (await setting(db, "oidc_groups_claim")) || "groups",
    scopes: (await setting(db, "oidc_scopes")) || "openid profile email",
    config: enabled ? { issuer, clientId, clientSecret: secret } : null,
  };
}
const peopleByName = async (db: D1Database, name: string): Promise<number[]> =>
  (
    await rows<{ id: number }>(
      db,
      "SELECT id FROM users WHERE LOWER(name)=LOWER(?) OR LOWER(short_name)=LOWER(?)",
      name,
      name,
    )
  ).map((row) => row.id);
/**
 * The scopes to request. When a group decides the role, a scope named like the
 * claim is added if the provider lists it; others refuse unknown scopes.
 */
const oidcScope = (settings: OidcSettings, supported: string[]): string => {
  const scopes = settings.scopes.split(/\s+/).filter(Boolean);
  if (
    settings.adminGroup &&
    supported.includes(settings.groupsClaim) &&
    !scopes.includes(settings.groupsClaim)
  )
    scopes.push(settings.groupsClaim);
  return scopes.join(" ");
};
const oidcCookie = (value: string, maxAge: number, secure: boolean) =>
  `yow_oidc=${value}; HttpOnly; ${secure ? "Secure; " : ""}SameSite=Lax; Path=/login/oidc; Max-Age=${maxAge}`;
/** The account an OIDC identity signs in as: known subject, pre-provisioned name, or auto-created. */
async function oidcAccount(
  db: D1Database,
  claims: Claims,
  settings: OidcSettings,
): Promise<number> {
  const issuer = settings.issuer;
  const known = await one<{ id: number; disabled: number }>(
    db,
    "SELECT id,disabled FROM accounts WHERE oidc_issuer=? AND oidc_subject=?",
    issuer,
    claims.sub,
  );
  if (known) {
    if (known.disabled) throw new Error("This account is disabled");
    return known.id;
  }
  // A prepared account is claimed only by the e-mail address the provider
  // vouches for: users can often rename themselves, so preferred_username
  // must not decide who gets an account.
  const email =
    claims.email_verified === true && typeof claims.email === "string"
      ? claims.email.toLowerCase()
      : "";
  if (email) {
    const expected = await one<{ id: number; disabled: number }>(
      db,
      "SELECT id,disabled FROM accounts WHERE oidc_subject IS NULL AND LOWER(oidc_username)=? ORDER BY disabled,id",
      email,
    );
    if (expected?.disabled) throw new Error("This account is disabled");
    if (expected) {
      await run(
        db,
        "UPDATE accounts SET oidc_issuer=?,oidc_subject=? WHERE id=?",
        issuer,
        claims.sub,
        expected.id,
      );
      return expected.id;
    }
  }
  if (!settings.autoCreate)
    throw new Error(
      "No account is linked to this OIDC login. Ask an administrator.",
    );
  const base =
    (
      (typeof claims.preferred_username === "string" && claims.preferred_username) ||
      (typeof claims.email === "string" && claims.email.split("@")[0]) ||
      "user"
    )
      .replace(/[\s:\u0000-\u001f]+/gu, ".")
      .slice(0, 60) || "user";
  let username = base;
  for (let n = 2; await one(db, "SELECT id FROM accounts WHERE username=?", username); n++)
    username = `${base}${n}`;
  await run(
    db,
    "INSERT INTO accounts(username,password_hash,role,oidc_issuer,oidc_subject,oidc_username,created_at) VALUES(?,NULL,'user',?,?,?,?)",
    username,
    issuer,
    claims.sub,
    email || null,
    now(),
  );
  // New accounts start without people: an administrator links them.
  return (await one<{ id: number }>(
    db,
    "SELECT id FROM accounts WHERE username=?",
    username,
  ))!.id;
}
/** Another active administrator with a password remains besides `accountId`. */
async function otherPasswordAdminExists(
  db: D1Database,
  accountId: number,
): Promise<boolean> {
  return !!(await one(
    db,
    "SELECT 1 AS found FROM accounts WHERE role='admin' AND disabled=0 AND password_hash IS NOT NULL AND id<>? LIMIT 1",
    accountId,
  ));
}
/**
 * The admin group decides the role at every OIDC login. Group names are
 * compared exactly. A missing claim never changes a role (the caller passes
 * null then), and the last administrator with a password is never demoted.
 */
async function syncAdminRole(
  db: D1Database,
  accountId: number,
  groups: string[],
  adminGroup: string,
): Promise<void> {
  const wanted = groups.includes(adminGroup) ? "admin" : "user";
  const account = await one<{ role: string; password_hash: string | null }>(
    db,
    "SELECT role,password_hash FROM accounts WHERE id=?",
    accountId,
  );
  if (!account || account.role === wanted) return;
  if (
    wanted === "user" &&
    account.password_hash !== null &&
    !(await otherPasswordAdminExists(db, accountId))
  )
    return;
  await run(db, "UPDATE accounts SET role=? WHERE id=?", wanted, accountId);
}
async function oidcRoute(
  request: Request,
  env: AppEnv,
  db: D1Database,
  url: URL,
): Promise<Response> {
  const settings = await oidcSettings(db);
  const secure = url.protocol === "https:";
  const fail = (message: string) =>
    redirect("/login", message, undefined);
  if (!settings.config) return fail("OIDC sign-in is not enabled");
  const redirectUri = `${url.origin}/login/oidc/callback`;
  try {
    if (url.pathname === "/login/oidc") {
      const d = await discover(settings.config.issuer, env.oidcFetch);
      const state = randomHex(24);
      const nonce = randomHex(24);
      const { verifier, challenge } = await pkce();
      await db.batch([
        db.prepare("DELETE FROM oidc_logins WHERE expires_at<=?").bind(now()),
        db
          .prepare(
            "INSERT INTO oidc_logins(state_hash,nonce,verifier,expires_at) VALUES(?,?,?,?)",
          )
          .bind(await digest(state), nonce, verifier, now() + 600),
      ]);
      return new Response(null, {
        status: 303,
        headers: {
          Location: authorizationUrl(
            d,
            settings.config,
            redirectUri,
            state,
            nonce,
            challenge,
            oidcScope(settings, d.scopes_supported),
          ),
          "Cache-Control": "no-store",
          "Set-Cookie": oidcCookie(state, 600, secure),
        },
      });
    }
    // Callback: only the browser that started the login may finish it.
    if (await authLimit(db, request, "oidc"))
      return fail("Too many attempts; try again in ten minutes");
    const state = url.searchParams.get("state") ?? "";
    const code = url.searchParams.get("code") ?? "";
    const cookie =
      /(?:^|;\s*)yow_oidc=([a-f0-9]{48})(?:;|$)/.exec(
        request.headers.get("Cookie") ?? "",
      )?.[1] ?? "";
    const login = state
      ? await one<{ nonce: string; verifier: string }>(
          db,
          "SELECT nonce,verifier FROM oidc_logins WHERE state_hash=? AND expires_at>?",
          await digest(state),
          now(),
        )
      : null;
    // The state is single-use whatever happens next.
    if (state)
      await run(
        db,
        "DELETE FROM oidc_logins WHERE state_hash=?",
        await digest(state),
      );
    // Cancelled or refused at the provider: not a failed attempt here.
    if (url.searchParams.has("error"))
      return fail("OIDC sign-in failed; start again");
    // RFC 9207: a response that names another issuer is not for this login.
    const responseIssuer = url.searchParams.get("iss");
    if (
      !login ||
      !code ||
      !equal(cookie, state) ||
      (responseIssuer !== null &&
        responseIssuer.replace(/\/+$/, "") !== settings.config.issuer)
    )
      // Not counted: any website can send a browser here without a valid state.
      return fail("OIDC sign-in failed; start again");
    const d = await discover(settings.config.issuer, env.oidcFetch);
    const tokens = await exchangeCode(
      d,
      settings.config,
      redirectUri,
      code,
      login.verifier,
      env.oidcFetch,
    );
    const claims = await verifyIdToken(
      tokens.idToken,
      d,
      settings.config,
      login.nonce,
      env.oidcFetch,
    );
    // Many providers put only the subject into the ID token and the rest into
    // UserInfo. E-mail and its verified flag always come from the same source.
    let groups = settings.adminGroup ? groupsOf(claims, settings.groupsClaim) : null;
    if (
      tokens.accessToken &&
      (claims.email_verified === undefined || (settings.adminGroup && groups === null))
    ) {
      const info = await fetchUserinfo(d, tokens.accessToken, claims.sub, env.oidcFetch);
      if (claims.email_verified === undefined && typeof info.email === "string") {
        claims.email = info.email;
        claims.email_verified = info.email_verified === true;
      }
      if (claims.preferred_username === undefined && typeof info.preferred_username === "string")
        claims.preferred_username = info.preferred_username;
      if (settings.adminGroup && groups === null) groups = groupsOf(info, settings.groupsClaim);
    }
    const accountId = await oidcAccount(db, claims, settings);
    if (groups !== null) await syncAdminRole(db, accountId, groups, settings.adminGroup);
    await authLimit(db, request, "oidc", false);
    const { row } = await browserSession(db, request);
    const session = await rotateSession(db, row, accountId, secure);
    // A page instead of a redirect: the SameSite=Strict session cookie is not
    // sent while the navigation still started on the identity provider's site.
    const response = html(
      `<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=/"><title>YourOwnWeigh</title><p><a href="/">Continue</a></p>`,
      200,
      session,
    );
    response.headers.append("Set-Cookie", oidcCookie("", 0, secure));
    return response;
  } catch (error) {
    await authLimit(db, request, "oidc", true);
    // Network and parser errors may quote the provider's answer; keep those out.
    return fail(
      error instanceof Error && error.constructor === Error
        ? safeError(error)
        : "OIDC sign-in failed; start again",
    );
  }
}
function validUsername(value: string): string {
  const name = value.trim();
  if (!name || name.length > 64 || /[\s:\u0000-\u001f]/u.test(name))
    throw new Error("Invalid username");
  return name;
}
async function rotateSession(
  db: D1Database,
  old: BrowserSession,
  accountId: number | null,
  secure: boolean,
): Promise<string> {
  const token = randomHex(32);
  const authVersion =
    accountId !== null ? Number((await setting(db, "auth_version")) ?? "0") : 0;
  await db.batch([
    db
      .prepare("DELETE FROM admin_sessions WHERE token_hash=?")
      .bind(old.token_hash),
    db
      .prepare(
        "INSERT INTO admin_sessions(token_hash,csrf,is_admin,auth_version,account_id,expires_at) VALUES(?,?,?,?,?,?)",
      )
      .bind(
        await digest(token),
        randomHex(24),
        accountId !== null ? 1 : 0,
        authVersion,
        accountId,
        now() + 7 * 86400,
      ),
  ]);
  return `${SESSION_COOKIE}=${token}; HttpOnly; ${secure ? "Secure; " : ""}SameSite=Strict; Path=/; Max-Age=${7 * 86400}`;
}
function formText(form: FormData, key: string): string {
  const value = form.get(key);
  return typeof value === "string" ? value : "";
}
function formInteger(form: FormData, key: string, fallback?: number): number {
  const raw = formText(form, key);
  const value = raw === "" && fallback !== undefined ? fallback : Number(raw);
  if (!Number.isSafeInteger(value)) throw new Error(`Invalid ${key}`);
  return value;
}
function formNumber(form: FormData, key: string): number {
  const value = Number(formText(form, key));
  if (!Number.isFinite(value)) throw new Error(`Invalid ${key}`);
  return value;
}
/** One half of a two-part field such as stone and pounds. An empty or
 * oversized half would otherwise pass unnoticed inside a plausible total. */
function formPart(form: FormData, key: string, below: number): number {
  const value = formNumber(form, key);
  if (!formText(form, key).trim() || value < 0 || value >= below)
    throw new Error(`Invalid ${key}`);
  return value;
}
function canonicalMac(value: string): string {
  if (!MAC.test(value.trim())) throw new Error("Invalid MAC address");
  return value.replace(/[:-]/g, "").toUpperCase();
}
function parseJson(value: string): any {
  return JSON.parse(value);
}
function dateAge(value: string): number {
  const date = new Date(`${value}T00:00:00Z`);
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
    !Number.isFinite(date.valueOf()) ||
    date.toISOString().slice(0, 10) !== value ||
    date.valueOf() > Date.now()
  ) {
    throw new Error("Invalid birth date");
  }
  return (
    Math.round(((Date.now() - date.valueOf()) / 86400000 / 365.2425) * 10) / 10
  );
}
const readingOrder =
  "CASE WHEN r.time_quality='trusted' THEN r.meastime ELSE r.first_received_at END DESC,r.id DESC";
function safeError(error: unknown): string {
  return error instanceof Error
    ? error.message.slice(0, 180)
    : "Request failed";
}

async function activeMembers(db: D1Database, scaleId: number): Promise<Row[]> {
  return rows(
    db,
    "SELECT u.* FROM scale_users su JOIN users u ON u.id=su.user_id WHERE su.scale_id=? AND u.active=1 ORDER BY su.rank,u.id",
    scaleId,
  );
}
function safeRoster(scale: Row, users: Row[]): void {
  if (!scale.roster_snapshot || users.length < 1)
    throw new Error("Roster baseline or users missing");
  const baseline = parseJson(scale.roster_snapshot);
  if (
    !Array.isArray(baseline) ||
    new Set(baseline.map((item: Row) => item.id)).size !== baseline.length
  )
    throw new Error("Invalid roster baseline");
  for (const user of users)
    if (!baseline.some((item: Row) => item.id === user.id))
      throw new Error("User absent from roster baseline");
}
function validatedFixture(raw: string, endpoint: string): string | null {
  if (!raw.trim()) return null;
  const parsed = parseJson(raw);
  if (
    !parsed ||
    typeof parsed !== "object" ||
    parsed.status !== 0 ||
    !("body" in parsed)
  )
    throw new Error("Fixture must have status 0 and body");
  if (endpoint === "summary") {
    if (!Array.isArray(parsed.body))
      throw new Error("Summary body must be an array");
    for (const item of parsed.body) {
      const day = item?.t36?.d;
      if (
        day !== undefined &&
        (typeof day !== "string" || !/^\d{4}-\d{1,2}-\d{1,2}$/.test(day))
      )
        throw new Error("Invalid summary date");
    }
  }
  if (
    endpoint === "weather" &&
    (!Array.isArray(parsed.body?.series) || parsed.body.series.length > 8)
  )
    throw new Error("Invalid weather series");
  const compact = JSON.stringify(parsed);
  if (utf8.encode(compact).length > 16000)
    throw new Error("Fixture exceeds 16 KB");
  return compact;
}
function validatedRoster(raw: string): string | null {
  if (!raw.trim()) return null;
  const parsed = parseJson(raw);
  const required = [
    "id",
    "sn",
    "ht",
    "agt",
    "sx",
    "wt",
    "cr",
    "fm",
    "att",
    "cs",
    "ptf",
    "bd",
  ];
  if (
    !Array.isArray(parsed) ||
    parsed.length < 1 ||
    parsed.length > 8 ||
    new Set(parsed.map((item: Row) => item.id)).size !== parsed.length
  )
    throw new Error("Invalid roster baseline");
  for (const item of parsed) {
    if (
      !item ||
      typeof item !== "object" ||
      required.some((key) => !(key in item)) ||
      !Number.isInteger(item.id) ||
      item.id < 1 ||
      item.id > 2147483647 ||
      typeof item.cs !== "string" ||
      utf8.encode(item.cs).length >= 32
    )
      throw new Error("Invalid roster record");
  }
  return JSON.stringify(parsed);
}

function parseDeviceRecord(raw: string): Row {
  if (utf8.encode(raw).length < 1 || utf8.encode(raw).length > 4096)
    throw new Error("Device record must be at most 4 KB");
  const record = parseJson(raw);
  // Early WS-50 bridges exported the product name as the model code.
  if (record.model === "WS50") record.model = "WBS02";
  const model = scaleModel(record.model);
  if (
    !model ||
    record.format !== model.exportFormat ||
    typeof record.name !== "string" ||
    !new RegExp(model.namePattern, "i").test(record.name)
  )
    throw new Error("Unsupported device enrollment record");
  record.mac = canonicalMac(record.mac);
  if (!/^[a-f0-9]{16}$/i.test(record.session_secret ?? ""))
    throw new Error("Invalid device secret");
  for (const key of [
    "hardware_version",
    "bootloader_version",
    "firmware_version",
    "rescue_version",
    "captured_at",
  ]) {
    if (
      !Number.isInteger(record[key]) ||
      record[key] < 0 ||
      record[key] > 0xffffffff
    )
      throw new Error(`Invalid device ${key}`);
  }
  if (record.captured_at < 1 || record.captured_at > now() + 300)
    throw new Error("Invalid device capture time");
  if (
    model.transport === "ble" &&
    (record.hardware_version !== 0xffffff ||
      record.bootloader_version !== model.bootloader ||
      !model.enrolledFirmware.includes(record.firmware_version))
  ) {
    throw new Error(`BLE identity is outside the reviewed ${record.model} profile`);
  }
  if (
    model.transport === "classic" &&
    (record.bootloader_version !== model.bootloader ||
      !model.enrolledFirmware.includes(record.firmware_version))
  ) {
    throw new Error(
      `Classic identity is outside the reviewed ${model.label} profile`,
    );
  }
  if (
    record.wifi_ssid != null &&
    (typeof record.wifi_ssid !== "string" ||
      utf8.encode(record.wifi_ssid).length > 32)
  )
    throw new Error("Invalid Wi‑Fi SSID");
  if (record.owner_host != null) {
    if (
      typeof record.owner_host !== "string" ||
      !new RegExp(
        `^[a-z0-9.-]{1,${model.hostnameLimit}}$`,
        model.transport === "classic" ? "" : "i",
      ).test(record.owner_host) ||
      (model.transport === "classic"
        ? record.owner_transport !== "http" ||
          !model.ownerFirmware.includes(record.firmware_version)
        : !["http", "https"].includes(record.owner_transport))
    )
      throw new Error("Invalid owner target");
  } else if (record.owner_transport != null)
    throw new Error("Owner transport requires a host");
  return record;
}

type Capture = {
  format: string;
  mac: string;
  ctp?: Row;
  ind?: Row;
  sp?: { users: Row[] };
  screen_response?: Row;
  summary_response?: Row;
  weather_response?: Row;
};
function parseCapture(raw: string): Capture {
  if (utf8.encode(raw).length > 128000)
    throw new Error("Capture exceeds 128 KB");
  const capture = parseJson(raw) as Capture;
  if (!capture || capture.format !== "WBS06-Withings-readonly-baseline-v1")
    throw new Error("Unexpected capture format");
  capture.mac = canonicalMac(capture.mac);
  if (
    !capture.sp ||
    !Array.isArray(capture.sp.users) ||
    capture.sp.users.length < 1 ||
    capture.sp.users.length > 8
  )
    throw new Error("Capture has no valid roster");
  const ids = new Set<number>();
  for (const user of capture.sp.users) {
    if (
      !Number.isInteger(user.id) ||
      user.id < 1 ||
      user.id > 2147483647 ||
      ids.has(user.id) ||
      typeof user.sn !== "string" ||
      !SHORT.test(user.sn) ||
      ![0, 1].includes(user.sx) ||
      ![user.ht, user.agt, user.wt].every(
        (value) => typeof value === "number" && Number.isFinite(value),
      ) ||
      user.ht < 0.8 ||
      user.ht > 2.5 ||
      user.agt < 1 ||
      user.agt > 120 ||
      user.wt < 2 ||
      user.wt > 500
    ) {
      throw new Error("Capture contains an invalid user");
    }
    ids.add(user.id);
  }
  return capture;
}
async function reviewedCapture(
  db: D1Database,
  scaleId: number,
): Promise<{ digest: string; capture: Capture } | null> {
  const row = await one<{ digest: string; document: string }>(
    db,
    "SELECT digest,document FROM reviewed_captures WHERE scale_id=?",
    scaleId,
  );
  if (!row) return null;
  const capture = parseCapture(row.document);
  return { digest: row.digest, capture };
}
async function stageCapture(
  db: D1Database,
  scaleId: number,
  raw: string,
): Promise<void> {
  const scale = await one(db, "SELECT id,mac FROM scales WHERE id=?", scaleId);
  if (!scale) throw new Error("Choose a known scale");
  const capture = parseCapture(raw);
  if (capture.mac !== scale.mac)
    throw new Error("Capture belongs to a different scale");
  await run(
    db,
    "INSERT INTO reviewed_captures(scale_id,digest,document,captured_at) VALUES(?,?,?,?) ON CONFLICT(scale_id) DO UPDATE SET digest=excluded.digest,document=excluded.document,captured_at=excluded.captured_at",
    scale.id,
    await digest(raw),
    raw,
    now(),
  );
}
async function importCaptureUsers(
  db: D1Database,
  scale: Row,
  stored: { digest: string; capture: Capture },
  importSettings: boolean,
  timeZone: string | null,
  selected?: Set<number>,
): Promise<void> {
  const roster = stored.capture.sp!.users;
  const existing = await rows(db, "SELECT id,name,short_name,sex FROM users");
  const byId = new Map(existing.map((u) => [u.id, u]));
  const old = scale.roster_snapshot ? parseJson(scale.roster_snapshot) : [];
  if (!Array.isArray(old)) throw new Error("Saved roster is malformed");
  const currentIds = new Set(roster.map((u) => u.id));
  if (old.some((u: Row) => !currentIds.has(u.id)))
    throw new Error("Capture removes existing roster users; review separately");
  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        "UPDATE scales SET roster_snapshot=?,roster_enabled=0 WHERE id=?",
      )
      .bind(JSON.stringify(roster), scale.id),
  ];
  for (const [index, user] of roster.entries()) {
    const prior = byId.get(user.id);
    if (!prior && selected && !selected.has(user.id)) continue;
    if (!prior)
      statements.push(
        db
          .prepare(
            "INSERT INTO users(id,name,short_name,height_cm,age_years,sex,reference_weight_kg,created_at) VALUES(?,?,?,?,?,?,?,?)",
          )
          .bind(
            user.id,
            String(user.fn || user.sn)
              .trim()
              .slice(0, 100),
            user.sn,
            Math.round(user.ht * 100),
            user.agt,
            user.sx,
            user.wt,
            now(),
          ),
      );
    statements.push(
      db
        .prepare(
          "INSERT OR IGNORE INTO scale_users(scale_id,user_id,rank) VALUES(?,?,?)",
        )
        .bind(scale.id, user.id, index + 1),
    );
  }
  if (importSettings && scale.model === "WBS06") {
    if (
      scale.settings_ready ||
      scale.screen_response ||
      scale.summary_response ||
      scale.roster_enabled
    ) {
      throw new Error(
        "Scale settings are already active; review changes in Device Config",
      );
    }
    const { values } = captureSettings(stored.capture);
    if (
      scale.reported_feature_mask != null &&
      scale.reported_feature_mask !== values[3]
    ) {
      throw new Error(
        "Captured feature mask differs from authenticated scale request",
      );
    }
    if (timeZone) {
      if (timeZone.length > 100 || /^[./]/.test(timeZone))
        throw new Error("Invalid IANA time zone");
      zoneTriplet(timeZone);
    }
    statements.push(
      db
        .prepare(
          "UPDATE scales SET goff=?,dst=?,ngoff=?,feature_mask=?,debug_mask=?,beta_ws=?,temp_code=?,weight_code=?,screen_response=?,summary_response=?,weather_response=?,time_zone=?,settings_ready=1 WHERE id=? AND settings_ready=0 AND screen_response IS NULL AND summary_response IS NULL AND roster_enabled=0",
        )
        .bind(...values, timeZone, scale.id),
    );
  }
  await db.batch(statements);
}
function captureSettings(
  capture: Capture,
  requireFixtures = true,
): { values: Value[] } {
  const ctp = capture.ctp,
    ind = capture.ind;
  if (!ctp || !ind) throw new Error("Capture has no time or device settings");
  const integer = (
    value: unknown,
    lo: number,
    hi: number,
    key: string,
  ): number => {
    if (!Number.isInteger(value) || Number(value) < lo || Number(value) > hi)
      throw new Error(`Invalid ${key}`);
    return Number(value);
  };
  const goff = integer(ctp.goff, -86400, 86400, "ctp.goff");
  const dst = integer(ctp.dst, -(2 ** 31), 2 ** 31 - 1, "ctp.dst");
  const ngoff = integer(ctp.ngoff, -86400, 86400, "ctp.ngoff");
  const fm = integer(ind.fm, 0, 2147483647, "ind.fm");
  const ws = integer(ind.ws, 0, 1, "ind.ws");
  if (ws !== 0)
    throw new Error("Captured routing selector points to a Withings beta host");
  const tmp = integer(ind.tmp, 0, 255, "ind.tmp");
  const weight = integer(ind.w, 0, 255, "ind.w");
  const screen = capture.screen_response
    ? validatedFixture(JSON.stringify(capture.screen_response), "screen")
    : null;
  const summary = capture.summary_response
    ? validatedFixture(JSON.stringify(capture.summary_response), "summary")
    : null;
  const weather = capture.weather_response
    ? validatedFixture(JSON.stringify(capture.weather_response), "weather")
    : null;
  if (requireFixtures && (!screen || !summary))
    throw new Error("Capture lacks display responses");
  return {
    values: [
      goff,
      dst,
      ngoff,
      fm,
      0,
      ws,
      tmp,
      weight,
      screen,
      summary,
      weather,
    ],
  };
}

function snapshotIds(snapshot: string | null): number[] {
  if (!snapshot) return [];
  const entries = parseJson(snapshot);
  return Array.isArray(entries)
    ? entries.map((entry: Row) => Number(entry?.id))
    : [];
}
async function updateMemberships(
  db: D1Database,
  userId: number,
  requested: number[],
): Promise<D1PreparedStatement[]> {
  if (requested.length !== new Set(requested).size)
    throw new Error("Duplicate scale selection");
  const available = await rows<{ id: number }>(db, "SELECT id FROM scales");
  if (requested.some((id) => !available.some((scale) => scale.id === id)))
    throw new Error("Unknown scale");
  for (const id of requested) {
    const count = await one<{ count: number }>(
      db,
      "SELECT COUNT(*) AS count FROM scale_users su JOIN users u ON u.id=su.user_id WHERE su.scale_id=? AND su.user_id<>? AND u.active=1",
      id,
      userId,
    );
    if ((count?.count ?? 0) >= 8)
      throw new Error("A scale can have at most eight users");
    // WBS04/WBS06 also keep seed people that were never imported locally, and
    // their roster cannot exceed eight people in total (see roster()).
    const scale = await one<{ model: string; roster_snapshot: string | null }>(
      db,
      "SELECT model,roster_snapshot FROM scales WHERE id=?",
      id,
    );
    if (scale && APPENDS_LOCAL_USERS.has(scale.model) && scale.roster_snapshot) {
      const seed = parseJson(scale.roster_snapshot);
      // A seed with this user's own ID is overlaid, not kept beside them.
      const ids = Array.isArray(seed)
        ? seed.map((u: Row) => u.id).filter((id: number) => id !== userId)
        : [];
      const known = ids.length
        ? await rows<{ id: number }>(
            db,
            `SELECT id FROM users WHERE id IN (${ids.map(() => "?").join(",")})`,
            ...ids,
          )
        : [];
      const kept = ids.length - known.length;
      if ((count?.count ?? 0) + kept >= 8)
        throw new Error(
          `This scale already keeps ${kept} Withings ${kept === 1 ? "person" : "people"} not imported here; a scale can have at most eight users`,
        );
    }
  }
  const current = await rows<{ scale_id: number }>(
    db,
    "SELECT scale_id FROM scale_users WHERE user_id=?",
    userId,
  );
  const currentIds = new Set(current.map((item) => item.scale_id));
  const statements: D1PreparedStatement[] = [];
  for (const id of currentIds)
    if (!requested.includes(id))
      statements.push(
        db
          .prepare("DELETE FROM scale_users WHERE scale_id=? AND user_id=?")
          .bind(id, userId),
      );
  for (const id of requested)
    if (!currentIds.has(id))
      statements.push(
        db
          .prepare(
            "INSERT INTO scale_users(scale_id,user_id,rank) VALUES(?,?,(SELECT COALESCE(MAX(rank),0)+1 FROM scale_users WHERE scale_id=?))",
          )
          .bind(id, userId, id),
      );
  return statements;
}
/** Statements storing the screen choices submitted with the user form, for
 * the scales the person stays on. */
async function screenChoiceUpdates(
  db: D1Database,
  userId: number,
  form: FormData,
  scales: number[],
): Promise<D1PreparedStatement[]> {
  const statements: D1PreparedStatement[] = [];
  for (const scaleId of new Set(form.getAll("screens_scale").map(Number))) {
    if (!scales.includes(scaleId)) continue;
    const scale = await one(db, "SELECT * FROM scales WHERE id=?", scaleId);
    const current =
      scale && (await screenChoices({ DB: db }, scale as any)).get(userId);
    // The form was built from a list that is gone by now.
    if (!current) throw new Error("Invalid screen selection");
    statements.push(
      db
        .prepare(
          "UPDATE scale_users SET screens=? WHERE scale_id=? AND user_id=?",
        )
        .bind(
          chosenScreens(
            current.base,
            form.getAll(`screens_${scaleId}`).map(Number),
            current.offer,
          ),
          scaleId,
          userId,
        ),
    );
  }
  return statements;
}
/** People a Withings import lists as athletes, with the scales it was for. */
async function importedAthletes(
  db: D1Database,
): Promise<Map<number, number[]>> {
  const athletes = new Map<number, number[]>();
  for (const scale of await rows(
    db,
    "SELECT id,model,roster_snapshot FROM scales WHERE roster_snapshot IS NOT NULL",
  )) {
    const model = scaleModel(scale.model);
    // A scale with local users ignores a stored import.
    if (!model?.bodyTypes || model.localRoster) continue;
    const entries = parseJson(scale.roster_snapshot);
    for (const entry of Array.isArray(entries) ? entries : [])
      if (bodyTypeOf(entry?.fm) === "athlete")
        athletes.set(Number(entry.id), [
          ...(athletes.get(Number(entry.id)) ?? []),
          scale.id,
        ]);
  }
  return athletes;
}
/** People with the body type to show: their own choice, else athlete when a
 * scale they are on imported them as one. */
async function withBodyTypes(db: D1Database, users: Row[]): Promise<Row[]> {
  const athletes = await importedAthletes(db);
  const members = new Set(
    (await rows(db, "SELECT scale_id,user_id FROM scale_users")).map(
      (row) => `${row.scale_id}/${row.user_id}`,
    ),
  );
  return users.map((user) => ({
    ...user,
    body_type:
      user.body_type ??
      (athletes.get(user.id)?.some((id) => members.has(`${id}/${user.id}`))
        ? "athlete"
        : "standard"),
  }));
}
/** Statement storing the submitted body type. None when the form left the field
 * out because no scale uses it, or for a standard that nothing contradicts: any
 * other imported value then stays as it is. */
async function bodyTypeUpdate(
  db: D1Database,
  userId: number,
  form: FormData,
): Promise<D1PreparedStatement[]> {
  if (!form.has("body_type")) return [];
  const type = formText(form, "body_type");
  if (!isBodyType(type)) throw new Error("Invalid profile fields");
  if (type === "standard" && !(await importedAthletes(db)).has(userId)) {
    const user = await one(db, "SELECT body_type FROM users WHERE id=?", userId);
    if (!user?.body_type) return [];
  }
  return [
    db.prepare("UPDATE users SET body_type=? WHERE id=?").bind(type, userId),
  ];
}
/** The recognition weight in kilograms, whichever unit the form was shown in. */
function recognitionWeight(form: FormData): number {
  if (!form.has("reference_weight_lb"))
    return formNumber(form, "reference_weight_kg");
  const kg = form.has("reference_weight_st")
    ? poundsToKg(
        formPart(form, "reference_weight_lb", 14),
        formPart(form, "reference_weight_st", 100),
      )
    : poundsToKg(formNumber(form, "reference_weight_lb"));
  // An untouched field keeps the exact stored weight instead of its rounded one.
  const stored = Number(formText(form, "reference_weight_stored_kg"));
  return stored > 0 && kgToPounds(stored) === kgToPounds(kg) ? stored : kg;
}
/** The height in centimetres, whichever unit the form was shown in. */
function personHeight(form: FormData): number {
  if (!form.has("height_ft")) return Math.round(formNumber(form, "height_cm"));
  const feet = formPart(form, "height_ft", 10);
  const inches = formPart(form, "height_in", 12);
  // An untouched field keeps the stored height: an inch covers several of them.
  const stored = Number(formText(form, "height_stored_cm"));
  const shown = cmToFeet(stored);
  return stored > 0 && shown.feet === feet && shown.inches === inches
    ? Math.round(stored)
    : feetToCm(feet, inches);
}
function parsedUser(form: FormData): {
  name: string;
  short: string;
  height: number;
  age: number;
  dob: string | null;
  sex: number;
  weight: number;
  scales: number[];
} {
  const name = formText(form, "name").trim();
  const short = formText(form, "short_name").trim().toUpperCase();
  const height = personHeight(form);
  const dob = formText(form, "birth_date") || null;
  // An empty age field reads as 0, so say which of the two is missing.
  if (!dob && !formText(form, "age_years").trim())
    throw new Error("Enter a date of birth or an age");
  const age = dob ? dateAge(dob) : formNumber(form, "age_years");
  const sex = formInteger(form, "sex");
  const weight = recognitionWeight(form);
  const scales = form.getAll("scales").map((value) => Number(value));
  // Each check names its field; the form shows the same bounds.
  if (!name || name.length > 100)
    throw new Error("Enter a name of up to 100 characters");
  if (!SHORT.test(short))
    throw new Error("Short name must be one to three letters or digits");
  if (!(height >= 80 && height <= 250))
    throw new Error("Height must be between 80 and 250 cm");
  if (!(age >= 1 && age <= 120))
    throw new Error("Age must be between 1 and 120 years");
  if (!(weight >= 2 && weight <= 500))
    throw new Error("Recognition weight must be between 2 and 500 kg");
  if (
    ![0, 1].includes(sex) ||
    scales.some((id) => !Number.isInteger(id) || id < 1)
  )
    throw new Error("Invalid profile fields");
  return { name, short, height, age, dob, sex, weight, scales };
}
/** Active people with this short name, at most two (enough to spot a clash). */
function activeByShortName(
  db: D1Database,
  short: string,
  exceptId = 0,
  onlyIds: number[] | null = null,
): Promise<{ id: number; name: string }[]> {
  const only = onlyIds && JSON.stringify(onlyIds);
  return rows<{ id: number; name: string }>(
    db,
    "SELECT id,name FROM users WHERE UPPER(short_name)=? AND active=1 AND id<>? AND (? IS NULL OR id IN (SELECT value FROM json_each(?))) ORDER BY id LIMIT 2",
    short.toUpperCase(),
    exceptId,
    only,
    only,
  );
}
// The scale shows the short name to tell people apart, and the Readings API
// accepts it as a user reference, so adding, editing or naming a person
// refuses one another active person already has. Retired people keep theirs
// without blocking it. Imports (Withings, backup) are not checked and may
// still bring a duplicate; the Readings API answers that with 409.
async function assertShortNameFree(
  db: D1Database,
  short: string,
  exceptId = 0,
): Promise<void> {
  if ((await activeByShortName(db, short, exceptId)).length)
    throw new Error(`Short name ${short} is already used by another person`);
}
/** Checks an edited person's short name only when an active person changes it,
 * so people who already share one (from an import) can still be edited. */
async function assertChangedShortNameFree(
  db: D1Database,
  id: number,
  short: string,
): Promise<void> {
  const current = await one<{ short_name: string; active: number }>(
    db,
    "SELECT short_name,active FROM users WHERE id=?",
    id,
  );
  if (current?.active && current.short_name.toUpperCase() !== short)
    await assertShortNameFree(db, short, id);
}

// Failed attempts only: ordinary household polling never consumes this budget.
async function authLimit(
  db: D1Database,
  request: Request,
  purpose: string,
  failed?: boolean,
): Promise<boolean> {
  const ip =
    request.headers.get("X-YOW-Peer-IP") ??
    request.headers.get("CF-Connecting-IP") ??
    "unknown";
  const key = await digest(`${purpose}:${ip}`),
    timestamp = now(),
    cutoff = timestamp - 600;
  if (failed === false) {
    await run(db, "DELETE FROM browser_auth_limits WHERE key=?", key);
    return false;
  }
  if (failed === true) {
    await db.batch([
      db
        .prepare("DELETE FROM browser_auth_limits WHERE window_start<?")
        .bind(cutoff),
      db
        .prepare(
          "INSERT INTO browser_auth_limits(key,window_start,attempts) VALUES(?,?,1) ON CONFLICT(key) DO UPDATE SET attempts=CASE WHEN window_start<? THEN 1 ELSE attempts+1 END,window_start=CASE WHEN window_start<? THEN excluded.window_start ELSE window_start END",
        )
        .bind(key, timestamp, cutoff, cutoff),
    ]);
  }
  const row = await one(
    db,
    "SELECT attempts FROM browser_auth_limits WHERE key=? AND window_start>=?",
    key,
    cutoff,
  );
  return (row?.attempts ?? 0) >= 20;
}
/** Basic auth credentials as text: UTF-8, or Latin-1 from older clients. */
function decodeBasic(encoded: string): string {
  const latin1 = atob(encoded);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(
      Uint8Array.from(latin1, (char) => char.charCodeAt(0)),
    );
  } catch {
    return latin1;
  }
}
/** Who a Sync API caller is: the whole household or only some people. */
type SyncScope = { all: true } | { all: false; userIds: number[] };
/**
 * Basic auth with an account name and its password sees that account's people
 * (every person for an admin). The legacy name "reader" keeps whole-household
 * access with the Sync API password, or with an admin password when the Sync
 * API shares the admin login.
 */
async function readingsScope(
  db: D1Database,
  request: Request,
): Promise<SyncScope | null> {
  if (await authLimit(db, request, "sync")) return null;
  const authorization = request.headers.get("Authorization") ?? "";
  if (/^Basic /i.test(authorization)) {
    try {
      const decoded = decodeBasic(authorization.slice(6));
      const colon = decoded.indexOf(":");
      const name = colon > 0 ? decoded.slice(0, colon) : "";
      const password = colon > 0 ? decoded.slice(colon + 1) : "";
      const scope = name ? await syncScope(db, name, password) : null;
      await authLimit(db, request, "sync", !scope);
      return scope;
    } catch {
      /* Invalid base64 is unauthenticated. */
    }
  }
  await authLimit(db, request, "sync", true);
  return null;
}
async function syncScope(
  db: D1Database,
  name: string,
  password: string,
): Promise<SyncScope | null> {
  await adminExists(db); // folds a pre-accounts admin password into an account
  const mode = await setting(db, "sync_password_mode");
  const separate =
    mode === "separate" || (mode === null && !!(await setting(db, "api_password")));
  const account = await one<{
    id: number;
    role: string;
    see_all: number;
    password_hash: string | null;
    sync_token_hash: string | null;
  }>(
    db,
    "SELECT id,role,see_all,password_hash,sync_token_hash FROM accounts WHERE username=? AND disabled=0",
    name,
  );
  // The Sync token always works; the password only while it may sign in at all.
  const oidc = await oidcSettings(db);
  const passwordAllowed =
    account?.role === "admin" || !oidc.enabled || oidc.passwordUsers;
  if (
    account &&
    ((passwordAllowed &&
      (await passwordMatches(password, account.password_hash))) ||
      (!!account.sync_token_hash &&
        equal(await digest(password), account.sync_token_hash)))
  ) {
    if (account.role === "admin" && account.see_all === 1) return { all: true };
    const people = await rows<{ user_id: number }>(
      db,
      "SELECT user_id FROM account_users WHERE account_id=?",
      account.id,
    );
    return { all: false, userIds: people.map((row) => row.user_id) };
  }
  if (name !== "reader") return null;
  if (separate)
    return (await passwordMatches(password, await setting(db, "api_password")))
      ? { all: true }
      : null;
  for (const admin of await rows<{ password_hash: string | null }>(
    db,
    "SELECT password_hash FROM accounts WHERE role='admin' AND disabled=0",
  ))
    if (await passwordMatches(password, admin.password_hash))
      return { all: true };
  return null;
}
function readingsUnauthorized(): Response {
  return Response.json(
    { error: "readings API password required" },
    {
      status: 401,
      headers: {
        "WWW-Authenticate": 'Basic realm="WBS06 readings"',
        "Cache-Control": "no-store",
      },
    },
  );
}
async function resolveApiUser(
  db: D1Database,
  userRef: string,
  scope: SyncScope,
): Promise<{ id: number; name: string } | Response> {
  // An account never learns whether a person outside its scope exists, so only
  // its own people are looked up, also for an ambiguous short name.
  const onlyIds = scope.all ? null : scope.userIds;
  if (/^\d+$/.test(userRef)) {
    const id = Number(userRef);
    if (
      !Number.isSafeInteger(id) ||
      id < 1 ||
      id > 2147483647 ||
      (onlyIds && !onlyIds.includes(id))
    )
      return json({ error: "Unknown user" }, 404);
    return (
      (await one<{ id: number; name: string }>(
        db,
        "SELECT id,name FROM users WHERE id=?",
        id,
      )) ?? json({ error: "Unknown user" }, 404)
    );
  }
  const matches = await activeByShortName(db, userRef, 0, onlyIds);
  if (matches.length > 1)
    return json(
      { error: "ambiguous short name; use the numeric user ID" },
      409,
    );
  return matches[0] ?? json({ error: "Unknown user" }, 404);
}
async function readingsApi(
  db: D1Database,
  request: Request,
  url: URL,
  userRef: string,
  includeMetrics = false,
): Promise<Response> {
  const scope = await readingsScope(db, request);
  if (!scope) return readingsUnauthorized();
  const user = await resolveApiUser(db, userRef, scope);
  if (user instanceof Response) return user;
  const userId = user.id;
  const limit = Number(url.searchParams.get("limit") ?? "100");
  const before = Number(
    url.searchParams.get("before") ?? String(Number.MAX_SAFE_INTEGER),
  );
  if (
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 1000 ||
    !Number.isSafeInteger(before) ||
    before < 0
  )
    return json({ error: "invalid pagination" }, 400);
  const since = url.searchParams.get("since") ?? "1970-01-01",
    date = new Date(`${since}T00:00:00Z`);
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(since) ||
    !Number.isFinite(date.valueOf()) ||
    date.toISOString().slice(0, 10) !== since
  )
    return json({ error: "invalid since date" }, 400);
  const cursor = url.searchParams.get("cursor");
  const parts = cursor?.match(/^(\d+):(\d+)$/);
  if (
    cursor &&
    (!parts || !parts.slice(1).every((v) => Number.isSafeInteger(Number(v))))
  )
    return json({ error: "invalid cursor" }, 400);
  const cursorTime = parts ? Number(parts[1]) : Number.MAX_SAFE_INTEGER;
  const cursorId = parts ? Number(parts[2]) : Number.MAX_SAFE_INTEGER;
  const ordering =
    "(CASE WHEN r.time_quality='trusted' THEN r.meastime ELSE r.first_received_at END)";
  const matches = await rows(
    db,
    `SELECT r.*,s.label AS scale_label,${HEALTH_SYNC_RECEIPTS_SQL}
    FROM readings r JOIN scales s ON s.id=r.scale_id
    WHERE r.user_id=? ${includeMetrics ? "" : "AND r.weight_value IS NOT NULL"} AND ${ordering}<?
    AND ${ordering}>=? AND (${ordering}<? OR (${ordering}=? AND r.id<?))
    ORDER BY ${readingOrder} LIMIT ?`,
    userId,
    before,
    Math.floor(date.valueOf() / 1000),
    cursorTime,
    cursorTime,
    cursorId,
    limit + (includeMetrics ? 1 : 0),
  );
  const page = matches.slice(0, limit);
  const receiptTimes = page.map(healthSyncReceiptTimes);
  const last = page.at(-1);
  return json({
    user,
    ...(includeMetrics
      ? {
          available_metrics: await observedMetrics(db, userId),
          next_cursor:
            matches.length > limit && last
              ? `${last.time_quality === "trusted" ? last.meastime : last.first_received_at}:${last.id}`
              : null,
        }
      : {}),
    readings: page.map((r, i) => ({
      id: r.id,
      scale: r.scale_label,
      meastime: r.meastime,
      timestamp:
        r.time_quality === "trusted"
          ? new Date(r.meastime * 1000).toISOString()
          : null,
      time_quality: r.time_quality,
      received_at: new Date(r.first_received_at * 1000).toISOString(),
      ordering_time:
        r.time_quality === "trusted" ? r.meastime : r.first_received_at,
      weight_kg:
        r.weight_value === null
          ? null
          : metricValue(Number(r.weight_value), Number(r.weight_unit)),
      ...(includeMetrics
        ? {
            metrics: namedMetrics(r),
            measures: storedMeasures(r),
            group: r.group_json
              ? JSON.parse(r.group_json)
              : { meastime: r.meastime, measures: storedMeasures(r) },
          }
        : {}),
      value: r.weight_value,
      unit: r.weight_unit,
      attribution: r.attribution,
      candidate_ids: parseJson(r.candidate_ids),
      health_sync_acknowledged_at: receiptTimes[i].weight_kg ?? null,
      health_sync_acknowledged: receiptTimes[i],
    })),
  });
}

async function healthSyncApi(
  db: D1Database,
  request: Request,
  url: URL,
  userRef: string,
  operation: string,
): Promise<Response> {
  const scope = await readingsScope(db, request);
  if (!scope) return readingsUnauthorized();
  const user = await resolveApiUser(db, userRef, scope);
  if (user instanceof Response) return user;
  const userId = user.id;
  const heightCm = (
    await one<{ height_cm: number }>(
      db,
      "SELECT height_cm FROM users WHERE id=?",
      userId,
    )
  )?.height_cm;
  if (operation === "ack") {
    const readingId = Number(url.searchParams.get("reading_id"));
    if (!Number.isSafeInteger(readingId) || readingId < 1)
      return json({ error: "invalid reading_id" }, 400);
    const metric = url.searchParams.get("metric") ?? "weight_kg";
    if (!isHealthSyncMetric(metric))
      return json({ error: "invalid metric" }, 400);
    const reading = await one<Row>(
      db,
      "SELECT * FROM readings WHERE id=? AND user_id=?",
      readingId,
      userId,
    );
    if (!reading || healthSyncValues(reading, heightCm)[metric] === undefined)
      return json({ error: "Unknown reading" }, 404);
    await run(
      db,
      "INSERT OR IGNORE INTO health_sync_receipts(user_id,reading_id,metric,synced_at) VALUES(?,?,?,?)",
      userId,
      readingId,
      metric,
      now(),
    );
    return json({ ok: true, reading_id: readingId, metric });
  }
  const since = url.searchParams.get("since") ?? "1970-01-01";
  const sinceDate = new Date(`${since}T00:00:00Z`);
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(since) ||
    !Number.isFinite(sinceDate.valueOf()) ||
    sinceDate.toISOString().slice(0, 10) !== since
  )
    return json({ error: "invalid since date" }, 400);
  const sinceSeconds = Math.floor(sinceDate.valueOf() / 1000);
  // Metrics to offer: weight alone unless the client opts into more.
  const requested = new Set<string>();
  for (const metric of (url.searchParams.get("metrics") ?? "weight_kg").split(
    ",",
  ))
    if (isHealthSyncMetric(metric)) requested.add(metric);
    else return json({ error: "invalid metrics" }, 400);
  const bodyMetrics = HEALTH_SYNC_METRICS.map((m) => m.key).filter(
    (key) => key !== "weight_kg" && requested.has(key),
  );
  const receiptsOf = async (ids: number[]) => {
    const found = new Map<number, Set<string>>();
    if (!ids.length) return found;
    for (const r of await rows<{ reading_id: number; metric: string }>(
      db,
      `SELECT reading_id,metric FROM health_sync_receipts WHERE user_id=? AND reading_id IN (${ids.map(() => "?").join(",")})`,
      userId,
      ...ids,
    ))
      found.set(
        r.reading_id,
        (found.get(r.reading_id) ?? new Set()).add(r.metric),
      );
    return found;
  };
  // Pending requested metrics of a reading, in offer order.
  const pendingOf = (row: Row, receipts: Set<string> | undefined) => {
    const values = healthSyncValues(row, heightCm);
    return HEALTH_SYNC_METRICS.flatMap(({ key }) =>
      requested.has(key) && values[key] !== undefined && !receipts?.has(key)
        ? [[key, values[key]] as const]
        : [],
    );
  };
  // Phase 1: the oldest reading whose weight is not acknowledged yet.
  let row = requested.has("weight_kg")
    ? await one<Row>(
        db,
        `SELECT r.*,s.label AS scale_label FROM readings r JOIN scales s ON s.id=r.scale_id
    WHERE r.user_id=? AND r.weight_value IS NOT NULL AND r.first_received_at>=?
    AND NOT EXISTS (SELECT 1 FROM health_sync_receipts h WHERE h.user_id=r.user_id AND h.reading_id=r.id AND h.metric='weight_kg')
    ORDER BY r.id ASC LIMIT 1`,
        userId,
        sinceSeconds,
      )
    : null;
  let pending: Array<readonly [string, number]> = [];
  if (row) pending = pendingOf(row, (await receiptsOf([row.id])).get(row.id));
  else if (bodyMetrics.length) {
    // Phase 2: the oldest reading with a requested BMI or body composition
    // metric still to acknowledge. Batches in id order keep memory bounded
    // and the SQL plain for D1 (which allows few bound parameters per
    // statement). SQL skips readings whose receipts are complete; values are
    // confirmed in code.
    const noReceipt = (metric: string) =>
      `NOT EXISTS (SELECT 1 FROM health_sync_receipts h WHERE h.user_id=r.user_id AND h.reading_id=r.id AND h.metric='${metric}')`;
    const bodyKeys = bodyMetrics.filter((key) => key !== "bmi");
    const bodyTypes = bodyKeys.length ? HEALTH_SYNC_BODY_TYPES : [];
    const clauses = [
      ...(bodyMetrics.includes("bmi")
        ? [`(r.weight_value IS NOT NULL AND ${noReceipt("bmi")})`]
        : []),
      ...(bodyKeys.length
        ? [
            `(EXISTS (SELECT 1 FROM json_each(r.measures_json) m WHERE json_extract(m.value,'$.type') IN (${bodyTypes.map(() => "?").join(",")}))
            AND (${bodyKeys.map(noReceipt).join(" OR ")}))`,
          ]
        : []),
    ];
    let cursor = 0;
    while (!row) {
      const batch = await rows<Row>(
        db,
        `SELECT r.*,s.label AS scale_label FROM readings r JOIN scales s ON s.id=r.scale_id
        WHERE r.user_id=? AND r.first_received_at>=? AND r.id>?
        AND (${clauses.join(" OR ")})
        ORDER BY r.id ASC LIMIT 50`,
        userId,
        sinceSeconds,
        cursor,
        ...bodyTypes,
      );
      if (!batch.length) break;
      const receipts = await receiptsOf(batch.map((r) => r.id));
      for (const candidate of batch) {
        const found = pendingOf(candidate, receipts.get(candidate.id)).filter(
          ([key]) => key !== "weight_kg",
        );
        if (found.length) {
          row = candidate;
          pending = found;
          break;
        }
      }
      cursor = batch[batch.length - 1].id;
    }
  }
  return json({
    user,
    reading: row
      ? {
          id: row.id,
          scale: row.scale_label,
          // Shortcuts must receive JSON numbers: parsing decimal text as a
          // Health quantity depends on the phone's decimal/thousands separators.
          ...Object.fromEntries(pending),
          date: new Date(
            (row.time_quality === "trusted"
              ? row.meastime
              : row.first_received_at) * 1000,
          ).toISOString(),
          time_quality: row.time_quality,
        }
      : null,
  });
}

/** Apply the imported profile automatically, never copy Body display fields to WS-30. */
async function fetchAndApplyProfile(
  db: D1Database,
  scale: Row,
  fetcher: (scale: Row) => Promise<string>,
  zone: string | null,
) {
  if (scaleModel(scale.model)?.localRoster)
    throw new Error(
      `${scale.model} uses local users; choose them in Scales → Edit Settings`,
    );
  const raw = await fetcher(scale);
  const capture = parseCapture(raw),
    statements: D1PreparedStatement[] = [];
  // WBS04 builds its screen config from each user's `cs` screen IDs, so a
  // baseline without them would break every later screen request.
  if (
    scale.model === "WBS04" &&
    capture.sp!.users.some((user) => screenIds(user.cs) === null)
  )
    throw new Error("Capture is missing valid screen IDs (cs) for a user");
  await stageCapture(db, scale.id, raw);
  // Preserve an established local roster and locally edited users on refresh.
  if (!scale.roster_snapshot)
    statements.push(
      db
        .prepare("UPDATE scales SET roster_snapshot=? WHERE id=?")
        .bind(JSON.stringify(capture.sp!.users), scale.id),
    );
  if (zone) {
    zoneTriplet(zone);
    statements.push(
      db
        .prepare("UPDATE scales SET time_zone=? WHERE id=?")
        .bind(zone, scale.id),
    );
  }
  if (scale.model === "WBS06" && !scale.settings_ready) {
    const { values } = captureSettings(capture);
    if (
      scale.reported_feature_mask != null &&
      scale.reported_feature_mask !== values[3]
    )
      throw new Error(
        "Captured settings do not match this scale's reported feature mask",
      );
    statements.push(
      db
        .prepare(
          "UPDATE scales SET goff=?,dst=?,ngoff=?,feature_mask=?,debug_mask=?,beta_ws=?,temp_code=?,weight_code=?,screen_response=?,summary_response=?,weather_response=?,settings_ready=1 WHERE id=? AND settings_ready=0",
        )
        .bind(...values, scale.id),
    );
  }
  if (scale.model === "WBS04" && !scale.settings_ready) {
    // Body Cardio: import the captured clock + device settings (ctp/ind) so the
    // session sends the real offsets, unit codes and feature flags — but mark
    // ready without the WBS06 screen/summary display fixtures, which Withings
    // does not supply for this model (confirmed on hardware after flashing).
    const { values } = captureSettings(capture, false);
    if (
      scale.reported_feature_mask != null &&
      scale.reported_feature_mask !== values[3]
    )
      throw new Error(
        "Captured settings do not match this scale's reported feature mask",
      );
    statements.push(
      db
        .prepare(
          "UPDATE scales SET goff=?,dst=?,ngoff=?,feature_mask=?,debug_mask=?,beta_ws=?,temp_code=?,weight_code=?,screen_response=?,summary_response=?,weather_response=?,settings_ready=1 WHERE id=? AND settings_ready=0",
        )
        .bind(...values, scale.id),
    );
  }
  // Existing IDs mean the same person. Associate them without replacing edits.
  for (const [rank, user] of capture.sp!.users.entries())
    statements.push(
      db
        .prepare(
          "INSERT OR IGNORE INTO scale_users(scale_id,user_id,rank) SELECT ?,id,? FROM users WHERE id=?",
        )
        .bind(scale.id, rank + 1, user.id),
    );
  if (statements.length) await db.batch(statements);
  return previewProfile(db, scale.id);
}
async function previewProfile(db: D1Database, id: number) {
  const scale = await one(db, "SELECT * FROM scales WHERE id=?", id),
    stored = await reviewedCapture(db, id);
  const known = new Set(
    (await rows(db, "SELECT id FROM users")).map((u) => u.id),
  );
  return {
    scaleId: id,
    model: scale?.model,
    settingsReady: !!scaleModel(scale?.model)?.classicGates || scale?.settings_ready === 1,
    digest: stored?.digest,
    users:
      stored?.capture
        .sp!.users.filter((u) => !known.has(u.id))
        .map((u) => ({
          id: u.id,
          name: u.fn || u.sn,
          shortName: u.sn,
          sex: u.sx,
          heightCm: Math.round(u.ht * 100),
          age: u.agt,
          weightKg: u.wt,
        })) ?? [],
  };
}
async function enrollDevice(
  db: D1Database,
  record: Row,
  label: string,
  zone: string | null,
): Promise<Row> {
  label =
    label.trim() ||
    `${productName(record.model) ?? record.model} ${record.mac.slice(-4)}`;
  if (label.length > 80) throw new Error("Scale label is too long");
  if (zone) zoneTriplet(zone);
  const existing = await one(
    db,
    "SELECT * FROM scales WHERE mac=?",
    record.mac,
  );
  if (existing && !equal(existing.secret, record.session_secret))
    throw new Error("Enrolled scale has a different secret");
  if (
    existing?.ble_captured_at &&
    record.captured_at < existing.ble_captured_at
  )
    throw new Error("Device export is older than the saved one");
  const meta: Value[] = [
    record.name,
    record.probe_identifier ?? "",
    record.hardware_version,
    record.bootloader_version,
    record.firmware_version,
    record.rescue_version,
    record.wifi_ssid ?? null,
    record.owner_host ?? null,
    record.owner_transport ?? null,
    record.captured_at,
  ];
  if (existing) {
    await run(
      db,
      "UPDATE scales SET model=?,ble_name=?,ble_probe_identifier=?,ble_hardware_version=?,ble_bootloader_version=?,ble_firmware_version=?,ble_rescue_version=?,ble_wifi_ssid=?,ble_owner_host=?,ble_owner_transport=?,ble_captured_at=?,time_zone=COALESCE(time_zone,?) WHERE id=?",
      record.model,
      ...meta,
      zone,
      existing.id,
    );
  } else
    await run(
      db,
      "INSERT INTO scales(label,model,mac,secret,ble_name,ble_probe_identifier,ble_hardware_version,ble_bootloader_version,ble_firmware_version,ble_rescue_version,ble_wifi_ssid,ble_owner_host,ble_owner_transport,ble_captured_at,time_zone,feature_mask,temp_code,weight_code) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      label,
      record.model,
      record.mac,
      record.session_secret,
      ...meta,
      zone,
      // Body+ defaults observed in its stock v1651 vendor session: ordinary
      // features, Celsius and kilograms. No prior owner's roster is imported.
      ...(isBodyPlus(record.model) ? [3, 11, 1] : [0, 0, 0]),
    );
  const saved = (await one(
    db,
    "SELECT * FROM scales WHERE mac=?",
    record.mac,
  ))!;
  await firmwareObservation(
    db,
    saved.id,
    record.firmware_version,
    record.captured_at,
    "bluetooth",
  ).run();
  return saved;
}
async function queueRosterEdits(db: D1Database) {
  const classicRoster = Object.keys(SCALE_MODELS).filter(
    (model) => SCALE_MODELS[model].classicRoster,
  );
  for (const scale of await rows(
    db,
    "SELECT * FROM scales WHERE roster_snapshot IS NOT NULL AND " +
      "((model IN ('WBS06','WBS04') AND settings_ready=1) OR " +
      `model IN (${classicRoster.map(() => "?").join(",")}))`,
    ...classicRoster,
  )) {
    // WBS06 and WBS04 also carry local users outside their seed roster, so any
    // user change (added, edited, moved off this scale) may alter what they
    // receive. Classic-roster models never set settings_ready, and their
    // seed people are overlaid with the current user data on every session.
    try {
      await roster({ DB: db }, scale as any);
      await run(db, "UPDATE scales SET roster_enabled=1 WHERE id=?", scale.id);
    } catch {
      await run(db, "UPDATE scales SET roster_enabled=0 WHERE id=?", scale.id);
    }
  }
}
async function integratedApi(request: Request, env: AppEnv): Promise<Response> {
  const url = new URL(request.url),
    path = url.pathname,
    db = env.DB;
  if (path === "/api/devices" && request.method === "GET")
    return json({
      devices: await rows(
        db,
        "SELECT id,model,mac,label,last_session_at,settings_ready,time_zone,firmware_version,firmware_confirmed_at,firmware_source FROM scales ORDER BY id",
      ),
    });
  if (path === "/api/config/time" && request.method === "GET") {
    const zone = url.searchParams.get("zone") || "UTC";
    return json({ utcSeconds: now(), ...zoneTriplet(zone) });
  }
  const status = /^\/api\/scales\/(\d+)\/connection-status$/.exec(path);
  if (status && request.method === "GET") {
    const scale = await one(
      db,
      "SELECT id,last_session_at FROM scales WHERE id=?",
      Number(status[1]),
    );
    if (!scale) return json({ error: "Unknown scale" }, 404);
    const reading = await one(
      db,
      "SELECT MAX(first_received_at) AS lastReadingAt FROM readings WHERE scale_id=?",
      scale.id,
    );
    return json({ ...scale, ...reading });
  }
  if (request.method !== "POST") return json({ error: "Not found" }, 404);
  const body = (await request.json()) as Row;
  if (path === "/api/firmware/offer") {
    if (!env.lookupFirmwareOffer)
      return json({ error: "Firmware lookup is unavailable" }, 503);
    return json(await env.lookupFirmwareOffer(body));
  }
  const observation = /^\/api\/scales\/(\d+)\/firmware-observation$/.exec(path);
  if (observation) {
    const scale = await one(
      db,
      "SELECT id,mac,model FROM scales WHERE id=?",
      Number(observation[1]),
    );
    if (!scale) return json({ error: "Unknown scale" }, 404);
    if (
      typeof body.mac !== "string" ||
      canonicalMac(body.mac) !== scale.mac ||
      body.model !== scale.model
    )
      throw new Error("Probe identity does not match the registered scale");
    const version = firmwareVersion(body.firmwareVersion);
    const observedAt =
      typeof body.observedAt === "string"
        ? Math.floor(Date.parse(body.observedAt) / 1000)
        : NaN;
    if (version === null) throw new Error("Invalid firmware version");
    await firmwareObservation(
      db,
      scale.id,
      version,
      observedAt,
      "bluetooth",
    ).run();
    return json({ saved: true });
  }
  const timezone = /^\/api\/scales\/(\d+)\/time-zone$/.exec(path);
  if (timezone) {
    if (typeof body.timeZone !== "string" || !body.timeZone)
      throw new Error("Choose a time zone");
    zoneTriplet(body.timeZone);
    const id = Number(timezone[1]);
    if (!(await one(db, "SELECT id FROM scales WHERE id=?", id)))
      return json({ error: "Unknown scale" }, 404);
    await run(
      db,
      "UPDATE scales SET time_zone=? WHERE id=?",
      body.timeZone,
      id,
    );
    return json({ saved: true, timeZone: body.timeZone });
  }
  if (path === "/api/scales/enroll") {
    const record = parseDeviceRecord(JSON.stringify(body.device));
    const zone = typeof body.timeZone === "string" ? body.timeZone : null;
    const scale = await enrollDevice(
      db,
      record,
      String(body.label ?? ""),
      zone,
    );
    if (scaleModel(scale.model)?.localRoster)
      return json({
        scaleId: scale.id,
        localRoster: true,
        message:
          "Device saved. Choose its users in Scales → Edit Settings before its first sync.",
      });
    try {
      if (!env.captureWithings) throw new Error("Withings import unavailable");
      return json(
        await fetchAndApplyProfile(db, scale, env.captureWithings, zone),
      );
    } catch {
      return json({
        ...(await previewProfile(db, scale.id)),
        migrationIncomplete: true,
        message:
          "Device saved. Withings profile import is incomplete. Use Finish Device Import to retry.",
      });
    }
  }
  const migration = /^\/api\/scales\/(\d+)\/migration$/.exec(path);
  if (migration) {
    const scale = await one(
      db,
      "SELECT * FROM scales WHERE id=?",
      Number(migration[1]),
    );
    if (!scale || !env.captureWithings)
      throw new Error("Scale or Withings import unavailable");
    return json(
      await fetchAndApplyProfile(
        db,
        scale,
        env.captureWithings,
        scale.time_zone,
      ),
    );
  }
  const confirm = /^\/api\/scales\/(\d+)\/import-users$/.exec(path);
  if (confirm) {
    const scale = await one(
      db,
      "SELECT * FROM scales WHERE id=?",
      Number(confirm[1]),
    );
    const stored = scale ? await reviewedCapture(db, scale.id) : null;
    if (!scale || !stored || body.digest !== stored.digest)
      throw new Error("Imported profile changed; fetch it again");
    if (
      !Array.isArray(body.userIds) ||
      body.userIds.some(
        (id: unknown) =>
          !Number.isInteger(id) ||
          !stored.capture.sp!.users.some((u) => u.id === id),
      )
    )
      throw new Error("Choose users from this imported profile");
    await importCaptureUsers(
      db,
      scale,
      stored,
      false,
      null,
      new Set(body.userIds),
    );
    return json({ imported: true });
  }
  return json({ error: "Not found" }, 404);
}

export async function handleApp(
  request: Request,
  env: AppEnv,
): Promise<Response> {
  const db = env.DB;
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;
  if (
    [
      "/app.css",
      "/app.js",
      "/firmware.js",
      "/favicon.png",
      "/YourOwnWeigh-Sync.shortcut",
    ].includes(path) &&
    method === "GET"
  ) {
    return env.ASSETS
      ? env.ASSETS.fetch(request)
      : new Response("Not Found", { status: 404 });
  }
  if (SCALE_PATHS.has(path)) {
    if (method !== "POST") return new Response("Not Found", { status: 404 });
    if (
      url.protocol !== "https:" &&
      !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) &&
      !env.ALLOW_HTTP_SCALE
    )
      return new Response("HTTPS required", { status: 403 });
    return (
      (await handleScaleRequest(request, env)) ??
      new Response("Not Found", { status: 404 })
    );
  }
  if (
    url.protocol !== "https:" &&
    !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
  ) {
    const target = new URL(request.url);
    target.protocol = "https:";
    target.port = "";
    return new Response(null, {
      status: 308,
      headers: { Location: target.href },
    });
  }
  if (path === "/health" && method === "GET") {
    try {
      await db.prepare("SELECT 1 AS ready FROM admin_sessions LIMIT 1").first();
      return json({ ok: true, database: "ready" });
    } catch {
      return json({ ok: false, database: "migration required" }, 503);
    }
  }
  if (path === "/api/users" && method === "GET") {
    const scope = await readingsScope(db, request);
    if (!scope) return readingsUnauthorized();
    return json({
      users: (
        await rows<{ id: number; name: string; short_name: string }>(
          db,
          `SELECT id,name,short_name FROM users WHERE active=1${scope.all ? "" : ` AND id IN (${scope.userIds.map(Number).join(",") || "NULL"})`} ORDER BY id`,
        )
      ).map((u) => ({ id: u.id, name: u.name, short_name: u.short_name })),
    });
  }
  if (path === "/api/scales" && method === "GET") {
    const scope = await readingsScope(db, request);
    if (!scope) return readingsUnauthorized();
    return json({
      scales: (
        await rows(
          db,
          `SELECT id,label,model,firmware_version,battery_level,last_session_at FROM scales${scope.all ? "" : ` WHERE id IN (SELECT scale_id FROM scale_users WHERE user_id IN (${scope.userIds.map(Number).join(",") || "NULL"}))`} ORDER BY id`,
        )
      ).map((s) => ({
        id: s.id,
        name: s.label,
        model: s.model,
        model_name: productName(s.model),
        firmware_version: s.firmware_version ?? null,
        battery_pct: batteryOf(s),
        last_sync_at: s.last_session_at
          ? new Date(Number(s.last_session_at) * 1000).toISOString()
          : null,
      })),
    });
  }
  const api = /^\/api\/users\/(\d+|[A-Za-z]{3})\/(weights|readings)$/.exec(
    path,
  );
  if (api && method === "GET")
    return readingsApi(db, request, url, api[1], api[2] === "readings");
  const healthSync =
    /^\/api\/users\/(\d+|[A-Za-z]{3})\/health-sync\/(next|ack)$/.exec(path);
  if (
    healthSync &&
    ((healthSync[2] === "next" && method === "GET") ||
      (healthSync[2] === "ack" && method === "POST"))
  )
    return healthSyncApi(db, request, url, healthSync[1], healthSync[2]);
  if (
    request.headers.has("Content-Length") &&
    Number(request.headers.get("Content-Length")) > requestLimit(path)
  ) {
    return new Response("Request too large", { status: 413 });
  }

  if (["/api/bridge/exchange", "/api/bridge/socket"].includes(path)) {
    return env.bridgeRequest
      ? env.bridgeRequest(request, null)
      : json({ error: "Bridge is unavailable" }, 503);
  }
  if (
    method === "GET" &&
    (path === "/login/oidc" || path === "/login/oidc/callback")
  )
    return oidcRoute(request, env, db, url);
  const adminConfigured = await adminExists(db);
  if (!cookieValue(request) && path !== "/setup" && path !== "/login") {
    return redirect(adminConfigured ? "/login" : "/setup");
  }
  if (
    !adminConfigured &&
    path === "/setup" &&
    !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) &&
    (!env.YOW_BOOTSTRAP_TOKEN || env.YOW_BOOTSTRAP_TOKEN.length < 24)
  ) {
    return new Response(
      "Set YOW_BOOTSTRAP_TOKEN before public first-run setup",
      { status: 503 },
    );
  }
  const { row: browser, cookie } = await browserSession(db, request);
  const csrf = browser.csrf;
  const account = await currentAccount(db, browser);
  const loggedIn = account !== null;
  const isAdmin = account?.role === "admin";
  if (path.startsWith("/api/bridge/")) {
    if (!loggedIn) return json({ error: "Sign in first" }, 401);
    if (!isAdmin) return json({ error: "Administrator access required" }, 403);
    if (
      request.headers.get("Origin") !== url.origin &&
      (method === "POST" || path.endsWith("/ui/socket"))
    )
      return json({ error: "Invalid request origin" }, 403);
    if (
      method === "POST" &&
      !equal(request.headers.get("X-CSRF-Token") ?? "", csrf)
    )
      return json({ error: "Invalid CSRF token" }, 403);
    return env.bridgeRequest
      ? env.bridgeRequest(request, browser.token_hash)
      : json({ error: "Bridge is unavailable" }, 503);
  }
  if (
    path.startsWith("/api/scales/") ||
    path === "/api/firmware/offer" ||
    path === "/api/devices" ||
    path === "/api/config/time"
  ) {
    if (!loggedIn) return json({ error: "Sign in first" }, 401);
    if (!isAdmin) return json({ error: "Administrator access required" }, 403);
    if (
      method === "POST" &&
      (!equal(request.headers.get("X-CSRF-Token") ?? "", csrf) ||
        request.headers.get("Origin") !== url.origin)
    )
      return json({ error: "Invalid request origin or CSRF token" }, 403);
    try {
      return await integratedApi(request, env);
    } catch (error) {
      return json({ error: safeError(error) }, 400);
    }
  }
  const notice = (url.searchParams.get("notice") ?? "").slice(0, 250);
  const storedLanguage = await setting(db, "display_language");
  const languagePreference = isLanguagePreference(storedLanguage)
    ? storedLanguage
    : "auto";
  const language = resolveLanguage(
    languagePreference,
    request.headers.get("Accept-Language"),
  );
  const t = translator(language);
  const page = (title: string, body: string, active = "") =>
    html(
      layout(title, body, csrf, account, notice, active, language),
      200,
      cookie,
    );
  const go = (location: string, message = "") =>
    redirect(location, message, cookie);
  if (path.startsWith("/api/backup/")) {
    if (!loggedIn) return json({ error: "Sign in first" }, 401);
    if (!isAdmin) return json({ error: "Administrator access required" }, 403);
    try {
      if (path === "/api/backup/export" && method === "GET")
        return new Response(JSON.stringify(await exportBackup(db), null, 2), {
          headers: {
            "Content-Type": "application/json",
            "Cache-Control": "no-store",
            "Content-Disposition": `attachment; filename="yow-${new Date().toISOString().slice(0, 10)}.json"`,
          },
        });
      if (method !== "POST") return json({ error: "Not found" }, 404);
      const form = await request.formData();
      if (!equal(formText(form, "_csrf"), csrf))
        return json({ error: "Invalid CSRF token" }, 403);
      if (path === "/api/backup/import") {
        const file = form.get("backup");
        if (!(file instanceof File) || file.size > 10 * 1024 * 1024)
          throw new Error("Choose a backup file of at most 10 MiB");
        const staged = await stageBackup(
          db,
          await file.text(),
          browser.token_hash,
        );
        const T = (key: MessageKey) => escapeHtml(t(key));
        const section = (name: string) => {
          const key = `backup.section.${name}` as MessageKey;
          const label = t(key);
          return label === key ? name.replaceAll("_", " ") : label;
        };
        return page(
          t("backup.reviewTitle"),
          `<section><h1>${T("backup.reviewTitle")}</h1><dl>${Object.entries(
            staged.counts,
          )
            .map(
              ([name, count]) =>
                `<dt>${escapeHtml(section(name))}</dt><dd>${count}</dd>`,
            )
            .join(
              "",
            )}</dl><form action="/api/backup/commit" method="post"><input type="hidden" name="_csrf" value="${csrf}"><input type="hidden" name="import_id" value="${staged.id}"><input type="hidden" name="digest" value="${staged.digest}"><label><input type="radio" name="mode" value="merge" checked> ${T("backup.merge")}</label><label><input type="radio" name="mode" value="replace"> ${T("backup.replace")}</label><p>${T("backup.replaceHint")} <a href="/api/backup/export">${T("backup.exportFirst")}</a>.</p>${staged.hasAccess ? `<label><input type="checkbox" name="restore_access" value="1"> ${T("backup.restoreAccess")}</label>` : ""}<label><input type="checkbox" name="confirmed" value="1" required> ${T("backup.confirmed")}</label><div class="dialog-actions"><button>${T("backup.importButton")}</button><a href="/admin">${T("common.cancel")}</a></div></form></section>`,
          "/admin",
        );
      }
      if (path === "/api/backup/commit") {
        if (formText(form, "confirmed") !== "1")
          throw new Error("Confirm the reviewed import first");
        const restore = formText(form, "restore_access") === "1";
        await commitBackup(
          db,
          formText(form, "import_id"),
          formText(form, "digest"),
          browser.token_hash,
          formText(form, "mode") as "merge" | "replace",
          restore,
        );
        if (restore && env.bridgeRequest)
          await env.bridgeRequest(
            new Request(new URL("/api/bridge/revoke", url), { method: "POST" }),
            browser.token_hash,
          );
        return go(
          restore ? "/login" : "/admin",
          restore
            ? "Backup restored. Sign in with the backup’s admin password."
            : "Backup imported. Current passwords retained.",
        );
      }
    } catch (error) {
      return page(
        t("backup.failedTitle"),
        `<section><h1>${escapeHtml(t("backup.failedTitle"))}</h1><p>${escapeHtml(translateMessage(safeError(error), language))}</p><a href="/admin">${escapeHtml(t("backup.backToAdmin"))}</a></section>`,
        "/admin",
      );
    }
    return json({ error: "Not found" }, 404);
  }
  const historyImport = /^\/users\/(\d+)\/import(\/confirm)?$/.exec(path);
  if (historyImport && method === "POST") {
    if (!account) return go("/login");
    const form = await request.formData();
    if (!equal(formText(form, "_csrf"), csrf))
      return new Response("Invalid CSRF token", { status: 403 });
    const userId = Number(historyImport[1]);
    // An account that may not see the person gets its errors on the dashboard.
    const back = canSeeUser(account, userId)
      ? `/users/${userId}/readings`
      : "/";
    try {
      const user = await one(
        db,
        "SELECT id,name,short_name FROM users WHERE id=?",
        userId,
      );
      if (!user || !canSeeUser(account, userId))
        throw new Error("Unknown user");
      if (historyImport[2]) {
        const importId = formText(form, "import_id");
        const staged = await stagedImport(db, importId, browser.token_hash);
        if (staged.userId !== userId) throw new Error("Unknown user");
        // Check again: the scale may have uploaded since the preview.
        const { fresh } = await planImport(db, userId, staged.groups);
        const { inserts, receipts } = await importStatements(
          db,
          userId,
          staged.scaleId,
          fresh,
          staged.synced,
        );
        let imported = 0;
        for (let i = 0; i < inserts.length; i += 100)
          for (const result of await db.batch(inserts.slice(i, i + 100)))
            imported += result.meta.changes ?? 0;
        for (let i = 0; i < receipts.length; i += 100)
          await db.batch(receipts.slice(i, i + 100));
        await dropStagedImport(db, importId);
        await db.batch([refreshRecognitionWeight(db, userId)]);
        await queueRosterEdits(db);
        return go(back, `Imported ${imported} readings`);
      }
      const scales = await historyImportScales(db, userId);
      const scale =
        scales.length === 1
          ? scales[0]
          : scales.find((s) => s.id === formInteger(form, "scale_id"));
      if (!scale)
        throw new Error(scales.length ? "Choose a scale" : "Add a scale first");
      const zone = formText(form, "zone");
      try {
        new Intl.DateTimeFormat("en", { timeZone: zone || "-" });
      } catch {
        throw new Error("Unknown time zone");
      }
      const uploads = form
        .getAll("files")
        .filter((f): f is File => f instanceof File && f.size > 0);
      if (!uploads.length) throw new Error("Choose the export files");
      const files = await exportFiles(uploads);
      const owner = files.find((f) => f.owner)?.owner;
      const converted = convertExport(files, zone);
      const { fresh, duplicates } = await planImport(
        db,
        userId,
        converted.groups,
      );
      const synced = !(
        (await usesHealthSync(db, userId)) &&
        formText(form, "health_sync") === "1"
      );
      const importId = fresh.length
        ? await stageImport(db, {
            session: browser.token_hash,
            userId,
            scaleId: scale.id,
            synced,
            zone,
            groups: fresh,
          })
        : null;
      return page(
        t("import.title"),
        historyImportReview({
          user,
          csrf,
          importId,
          otherOwner:
            owner &&
            owner.toLowerCase() !== String(user.short_name ?? "").toLowerCase()
              ? owner
              : null,
          fresh,
          duplicates,
          pressureRows: converted.pressureRows,
          notes: converted.notes,
          zone,
          scale: scales.length > 1 ? String(scale.label) : null,
          synced,
          language,
        }),
        "/readings",
      );
    } catch (error) {
      return go(back, safeError(error));
    }
  }
  if (method === "POST") {
    const submitted = await request.formData();
    if (!equal(formText(submitted, "_csrf"), csrf))
      return new Response("Invalid CSRF token", { status: 403 });
    if (
      account &&
      path === "/account" &&
      formText(submitted, "purpose") === "sync_token"
    ) {
      // Shown once: only a hash is stored.
      const token = `yow_${randomHex(24)}`;
      await run(
        db,
        "UPDATE accounts SET sync_token_hash=? WHERE id=?",
        await digest(token),
        account.id,
      );
      return page(
        t("nav.account"),
        syncTokenPage(token, account.username, language),
        "/account",
      );
    }
    return browserPost(
      request,
      db,
      path,
      submitted,
      browser,
      account,
      cookie,
      env.YOW_BOOTSTRAP_TOKEN,
      env.captureWithings,
      env,
      env.oidcFetch,
    );
  }
  if (method !== "GET")
    return new Response("Method Not Allowed", { status: 405 });
  if (!adminConfigured) {
    if (path !== "/setup") return go("/setup");
    return page(
      t("setup.pageTitle"),
      setupPage(csrf, !!env.YOW_BOOTSTRAP_TOKEN, browser.is_admin === 2, t),
    );
  }
  if (path === "/setup") return go("/login");
  if (path === "/login") {
    if (loggedIn) return go("/");
    const oidc = await oidcSettings(db);
    return page(
      t("auth.signIn"),
      loginPage(
        csrf,
        t,
        oidc.enabled
          ? { name: oidc.name, passwordUsers: oidc.passwordUsers }
          : undefined,
      ),
    );
  }
  if (!account) return go("/login");
  if (
    !isAdmin &&
    !["/", "/readings", "/sync", "/account"].includes(path) &&
    !/^\/users\/\d+\/readings$/.test(path)
  )
    return go("/", "Administrator access required");
  if (path === "/admin") {
    const oidc = await oidcSettings(db);
    return page(
      t("nav.admin"),
      `<section class="page-heading"><h1>${escapeHtml(t("nav.admin"))}</h1></section>` +
        settingsWorkspace(
          csrf,
          (await setting(db, "display_weight_unit")) ?? "kg",
          (await setting(db, "sync_password_mode")) === "separate" ||
            ((await setting(db, "sync_password_mode")) === null &&
              !!(await setting(db, "api_password"))),
          languagePreference,
          language,
          (await setting(db, WEBHOOK_URL_SETTING)) ?? "",
          parseWebhookResult(await setting(db, WEBHOOK_LAST_SETTING)),
        ) +
        accountsSection(
          csrf,
          await rows(
            db,
            "SELECT id,username,role,disabled,see_all,oidc_username,oidc_subject IS NOT NULL AS oidc_linked,password_hash IS NOT NULL AS has_password FROM accounts ORDER BY username",
          ),
          await accountLinks(db),
          await rows(db, "SELECT id,name FROM users ORDER BY name,id"),
          account.id,
          language,
          oidc.enabled,
        ) +
        oidcSection(
          csrf,
          // The card shows the switch as saved, also while settings are missing.
          { ...oidc, enabled: (await setting(db, "oidc_enabled")) === "1" },
          `${url.origin}/login/oidc/callback`,
          language,
        ),
      "/admin",
    );
  }
  if (path === "/account")
    return page(
      t("nav.account"),
      accountPage(
        account,
        await withBodyTypes(
          db,
          await rows(
            db,
            `SELECT * FROM users WHERE 1=1${userScope(account, "id")} ORDER BY name,id`,
          ),
        ),
        csrf,
        language,
        (await setting(db, "display_weight_unit")) ?? "kg",
        !!(await one(
          db,
          "SELECT 1 AS found FROM accounts WHERE id=? AND sync_token_hash IS NOT NULL",
          account.id,
        )),
        !!(await one(
          db,
          "SELECT 1 AS found FROM accounts WHERE id=? AND password_hash IS NOT NULL",
          account.id,
        )),
        await rows(
          db,
          `SELECT su.user_id,s.label,s.model FROM scales s JOIN scale_users su ON su.scale_id=s.id WHERE 1=1${userScope(account, "su.user_id")} ORDER BY s.label,s.id`,
        ),
      ),
      "/account",
    );
  if (path === "/") {
    const users = await rows(
      db,
      `SELECT * FROM users WHERE active=1${userScope(account, "id")} ORDER BY id`,
    );
    const cards = [];
    for (const user of users) {
      const metrics = await observedMetrics(db, user.id);
      const metric =
        metrics.find(
          (m) => m.type === Number(url.searchParams.get(`metric_${user.id}`)),
        )?.type ?? 1;
      cards.push({
        user,
        metrics,
        metric,
        readings: await rows(
          db,
          `SELECT r.*,s.label AS scale_label FROM readings r JOIN scales s ON s.id=r.scale_id
      WHERE r.user_id=? AND ${readingHasMetricSql(metric)} ORDER BY ${readingOrder} LIMIT 5`,
          user.id,
          ...(metric === 1 ? [] : [metric]),
        ),
      });
    }
    return page(
      t("nav.dashboard"),
      dashboardPage(
        cards,
        (await setting(db, "display_weight_unit")) ?? "kg",
        await rows(
          db,
          account.all
            ? "SELECT label,model,battery_level,last_session_at FROM scales ORDER BY label,id"
            : `SELECT DISTINCT s.id,s.label,s.model,s.battery_level,s.last_session_at FROM scales s JOIN scale_users su ON su.scale_id=s.id WHERE 1=1${userScope(account, "su.user_id")} ORDER BY s.label,s.id`,
        ),
        language,
        severalScales(await scaleCount(db)),
        isAdmin,
      ),
      "/",
    );
  }
  if (path === "/readings") {
    const metrics = await observedMetrics(
      db,
      account.all ? undefined : { userIds: account.userIds, unassigned: true },
    );
    const metric =
      metrics.find((m) => m.type === Number(url.searchParams.get("metric")))
        ?.type ?? 1;
    const users = await rows(
      db,
      `SELECT id,name,active FROM users WHERE 1=1${isAdmin ? "" : userScope(account, "id")} ORDER BY name,id`,
    );
    const readings = await rows(
      db,
      `SELECT r.*,s.label AS scale_label,u.name AS user_name,
      ${HEALTH_SYNC_RECEIPTS_SQL} FROM readings r JOIN scales s ON s.id=r.scale_id
      LEFT JOIN users u ON u.id=r.user_id
      WHERE ${readingHasMetricSql(metric)}${account.all ? "" : account.userIds.length ? ` AND (r.user_id IS NULL OR r.user_id IN (${account.userIds.map(Number).join(",")}))` : " AND 0"}
      ORDER BY ${readingOrder} LIMIT 10`,
      ...(metric === 1 ? [] : [metric]),
    );
    return page(
      t("nav.readings"),
      readingsPage(
        readings,
        users,
        (await setting(db, "display_weight_unit")) ?? "kg",
        csrf,
        metrics,
        metric,
        language,
        severalScales(await scaleCount(db)),
        isAdmin,
        (
          await one<{ count: number }>(
            db,
            `SELECT COUNT(*) AS count FROM users WHERE 1=1${userScope(account, "id")}`,
          )
        )?.count ?? 0,
      ),
      "/readings",
    );
  }
  const userReadings = /^\/users\/(\d+)\/readings$/.exec(path);
  if (userReadings) {
    const id = Number(userReadings[1]);
    const user = await one(db, "SELECT * FROM users WHERE id=?", id);
    if (!user || !canSeeUser(account, id))
      return new Response("Not Found", { status: 404 });
    const metrics = await observedMetrics(db, id);
    const metric =
      metrics.find((m) => m.type === Number(url.searchParams.get("metric")))
        ?.type ?? 1;
    const readings = await rows(
      db,
      `SELECT r.*,s.label AS scale_label,${HEALTH_SYNC_RECEIPTS_SQL}
      FROM readings r JOIN scales s ON s.id=r.scale_id
      WHERE r.user_id=? AND ${readingHasMetricSql(metric)} ORDER BY ${readingOrder}`,
      id,
      ...(metric === 1 ? [] : [metric]),
    );
    return page(
      t("userReadings.title", { name: String(user.name) }),
      userReadingsPage(
        user,
        readings,
        (await setting(db, "display_weight_unit")) ?? "kg",
        metrics,
        metric,
        language,
        severalScales(await scaleCount(db)),
        {
          csrf,
          scales: await historyImportScales(db, id),
          healthSync: await usesHealthSync(db, id),
        },
      ),
      "/readings",
    );
  }
  if (path === "/firmware") {
    return page(
      t("nav.firmware"),
      firmwareWorkspace(csrf, language),
      "/firmware",
    );
  }
  if (path === "/scales" || /^\/scales\/\d+$/.test(path)) {
    const scales = await rows(db, "SELECT * FROM scales ORDER BY label,id");
    const captures = new Map<number, Row>();
    for (const scale of scales) {
      const capture = await reviewedCapture(db, scale.id);
      if (capture)
        captures.set(scale.id, {
          ctp: capture.capture.ctp,
          ind: capture.capture.ind,
        });
    }
    const localUsers = await rows(
      db,
      "SELECT id,name FROM users WHERE active=1 ORDER BY name,id",
    );
    for (const scale of scales)
      scale.userIds = (
        await rows(
          db,
          "SELECT user_id FROM scale_users WHERE scale_id=?",
          scale.id,
        )
      ).map((r) => r.user_id);
    return page(
      t("nav.scales"),
      scalesWorkspace(scales, csrf, localUsers, language),
      "/scales",
    );
  }
  if (path === "/users" || /^\/users\/\d+$/.test(path)) {
    const users = await rows(
      db,
      "SELECT * FROM users ORDER BY active DESC,name,id",
    );
    const scales = await rows(db, "SELECT * FROM scales ORDER BY label,id");
    const memberships = new Map<number, Set<number>>();
    for (const user of users)
      memberships.set(
        user.id,
        new Set(
          (
            await rows<{ scale_id: number }>(
              db,
              "SELECT scale_id FROM scale_users WHERE user_id=?",
              user.id,
            )
          ).map((item) => item.scale_id),
        ),
      );
    let preview:
      | {
          scale: Row;
          users: Row[];
          digest: string;
          settingsStatus: "available" | "configured" | "unavailable";
          settings?: {
            goff: number;
            dst: number;
            ngoff: number;
            featureMask: number;
            temperatureCode: number;
            weightCode: number;
            hasWeather: boolean;
          };
        }
      | undefined;
    const requested = Number(url.searchParams.get("preview_scale"));
    if (Number.isInteger(requested) && requested > 0) {
      const scale = scales.find((item) => item.id === requested);
      if (scale) {
        const reviewed = await reviewedCapture(db, scale.id);
        if (reviewed) {
          preview = {
            scale,
            users: reviewed.capture.sp!.users.filter(
              (item) => !users.some((user) => user.id === item.id),
            ),
            digest: reviewed.digest,
            settingsStatus: "unavailable",
          };
          if (
            scale.settings_ready ||
            scale.screen_response ||
            scale.summary_response ||
            scale.roster_enabled
          ) {
            preview.settingsStatus = "configured";
          } else {
            try {
              const { values } = captureSettings(reviewed.capture);
              if (
                scale.reported_feature_mask != null &&
                scale.reported_feature_mask !== values[3]
              ) {
                throw new Error("Captured feature mask differs from scale");
              }
              preview.settingsStatus = "available";
              preview.settings = {
                goff: Number(values[0]),
                dst: Number(values[1]),
                ngoff: Number(values[2]),
                featureMask: Number(values[3]),
                temperatureCode: Number(values[6]),
                weightCode: Number(values[7]),
                hasWeather: values[10] !== null,
              };
            } catch {
              /* Users can still be imported from an incomplete settings capture. */
            }
          }
        }
      }
    }
    const importScaleId = Number(url.searchParams.get("import_scale"));
    const screens = new Map<number, Map<number, ScreenChoice>>();
    for (const scale of scales)
      for (const [userId, { choice }] of await screenChoices(
        { DB: db },
        scale as any,
      ))
        screens.set(
          userId,
          (screens.get(userId) ?? new Map()).set(scale.id, choice),
        );
    return page(
      t("nav.users"),
      usersPage(
        await withBodyTypes(db, users),
        scales,
        memberships,
        csrf,
        preview,
        env.captureWithings ? "verified-tls" : undefined,
        scales.some((scale) => scale.id === importScaleId)
          ? importScaleId
          : undefined,
        language,
        screens,
        (await setting(db, "display_weight_unit")) ?? "kg",
      ),
      "/users",
    );
  }
  if (path === "/sync")
    return page(
      t("nav.sync"),
      syncPage(
        url.origin,
        await rows(
          db,
          `SELECT * FROM users WHERE active=1${userScope(account, "id")} ORDER BY name`,
        ),
        language,
        account.username,
        isAdmin,
      ),
      "/sync",
    );
  if (path === "/preferences" || path === "/settings") return go("/admin");
  return new Response("Not Found", { status: 404 });
}

async function verifyAccountPassword(
  db: D1Database,
  accountId: number,
  password: string,
): Promise<boolean> {
  const row = await one<{ password_hash: string | null }>(
    db,
    "SELECT password_hash FROM accounts WHERE id=? AND disabled=0",
    accountId,
  );
  return passwordMatches(password, row?.password_hash ?? null);
}
/** Sets a new password and signs the account out everywhere else. */
async function changeOwnPassword(
  db: D1Database,
  account: Account,
  session: BrowserSession,
  form: FormData,
): Promise<void> {
  if (
    !(await verifyAccountPassword(db, account.id, formText(form, "current")))
  )
    throw new Error("Current password is incorrect");
  if (formText(form, "new") !== formText(form, "confirm"))
    throw new Error("New passwords do not match");
  const encoded = await passwordHash(formText(form, "new"));
  await db.batch([
    db
      .prepare("UPDATE accounts SET password_hash=? WHERE id=?")
      .bind(encoded, account.id),
    db
      .prepare("DELETE FROM admin_sessions WHERE account_id=? AND token_hash<>?")
      .bind(account.id, session.token_hash),
  ]);
}
/** Keeps only ids of people that exist. */
async function existingPeople(
  db: D1Database,
  form: FormData,
): Promise<number[]> {
  const ids = [
    ...new Set(
      form
        .getAll("people")
        .map(Number)
        .filter((id) => Number.isSafeInteger(id) && id > 0),
    ),
  ];
  if (!ids.length) return [];
  const found = await rows<{ id: number }>(
    db,
    `SELECT id FROM users WHERE id IN (${ids.map(() => "?").join(",")})`,
    ...ids,
  );
  return found.map((row) => row.id);
}
const linkPeople = (db: D1Database, accountId: number, ids: number[]) =>
  ids.map((id) =>
    db
      .prepare("INSERT OR IGNORE INTO account_users(account_id,user_id) VALUES(?,?)")
      .bind(accountId, id),
  );
/** The verified e-mail an OIDC login must report to claim a prepared account. */
function oidcEmail(form: FormData): string {
  const email = formText(form, "oidc_username").trim().toLowerCase();
  if (email && (email.length > 254 || !/^[^\s@]+@[^\s@]+$/.test(email)))
    throw new Error("Enter the e-mail address the OIDC provider reports");
  return email;
}
/** Admin-only account management: create, edit and delete. */
async function accountsPost(
  db: D1Database,
  path: string,
  form: FormData,
  self: Account,
  go: (location: string, message?: string) => Response,
): Promise<Response> {
  if (path === "/accounts") {
    const username = validUsername(formText(form, "username"));
    const role = formText(form, "role") === "admin" ? "admin" : "user";
    const oidcName = oidcEmail(form);
    const password = formText(form, "password");
    // Without a password the account signs in through OIDC only.
    if (!password) {
      if (role === "admin" && !(await otherPasswordAdminExists(db, -1)))
        throw new Error("At least one administrator must have a password");
      if (!oidcName || !(await oidcSettings(db)).enabled)
        throw new Error(
          "A password, or an OIDC e-mail with OIDC enabled, is required",
        );
    }
    const encoded = password ? await passwordHash(password) : null;
    if (await one(db, "SELECT id FROM accounts WHERE username=?", username))
      throw new Error("Username is already taken");
    await run(
      db,
      "INSERT INTO accounts(username,password_hash,role,see_all,oidc_username,created_at) VALUES(?,?,?,?,?,?)",
      username,
      encoded,
      role,
      formText(form, "see_all") === "1" ? 1 : 0,
      oidcName || null,
      now(),
    );
    const created = (await one<{ id: number }>(
      db,
      "SELECT id FROM accounts WHERE username=?",
      username,
    ))!;
    let people = await existingPeople(db, form);
    // Nobody picked: link the people whose name or short name equals the username.
    if (!people.length && role === "user")
      people = await peopleByName(db, username);
    if (people.length) await db.batch(linkPeople(db, created.id, people));
    return go(
      "/admin",
      role === "user" && !people.length
        ? "Account saved. No person matches the username yet; link people by editing the account."
        : "Account created",
    );
  }
  const match = /^\/accounts\/(\d+)(\/delete)?$/.exec(path)!;
  const id = Number(match[1]);
  const target = await one<{
    id: number;
    role: string;
    disabled: number;
    password_hash: string | null;
    oidc_subject: string | null;
    oidc_username: string | null;
  }>(
    db,
    "SELECT id,role,disabled,password_hash,oidc_subject,oidc_username FROM accounts WHERE id=?",
    id,
  );
  if (!target) return new Response("Not Found", { status: 404 });
  const own = id === self.id;
  if (match[2]) {
    if (own) throw new Error("You cannot change your own role, block or delete your own account here");
    if (target.role === "admin" && !(await otherPasswordAdminExists(db, id)))
      throw new Error("At least one administrator must have a password");
    await db.batch([
      db.prepare("DELETE FROM admin_sessions WHERE account_id=?").bind(id),
      db.prepare("DELETE FROM accounts WHERE id=?").bind(id),
    ]);
    return go("/admin", "Account deleted");
  }
  const role = own
    ? target.role
    : formText(form, "role") === "admin"
      ? "admin"
      : "user";
  const disabled = own ? 0 : formText(form, "disabled") === "1" ? 1 : 0;
  if (
    target.role === "admin" &&
    (role !== "admin" || disabled) &&
    !(await otherPasswordAdminExists(db, id))
  )
    throw new Error("At least one administrator must have a password");
  // Your own password changes on the account page, which keeps this session.
  const password = own ? "" : formText(form, "password");
  const encoded = password ? await passwordHash(password) : null;
  // The form only has this field while OIDC is enabled; otherwise keep the value.
  const oidcName = form.has("oidc_username")
    ? oidcEmail(form)
    : target.oidc_username;
  const removePassword = formText(form, "remove_password") === "1";
  if (removePassword && password)
    throw new Error("Choose either a new password or removing the password");
  const unlink = formText(form, "unlink_oidc") === "1";
  if (
    removePassword &&
    (!(oidcName || (target.oidc_subject && !unlink)) ||
      !(await oidcSettings(db)).enabled)
  )
    throw new Error(
      "A password can only be removed when OIDC is enabled and the account has an OIDC login",
    );
  if (
    role === "admin" &&
    (removePassword || (!password && !target.password_hash)) &&
    !(await otherPasswordAdminExists(db, id))
  )
    throw new Error("At least one administrator must have a password");
  await db.batch([
    db
      .prepare(
        "UPDATE accounts SET role=?,disabled=?,see_all=?,oidc_username=? WHERE id=?",
      )
      .bind(
        role,
        disabled,
        formText(form, "see_all") === "1" ? 1 : 0,
        oidcName || null,
        id,
      ),
    ...(unlink
      ? [
          db
            .prepare(
              "UPDATE accounts SET oidc_issuer=NULL,oidc_subject=NULL,sync_token_hash=NULL WHERE id=?",
            )
            .bind(id),
          ...(own
            ? []
            : [db.prepare("DELETE FROM admin_sessions WHERE account_id=?").bind(id)]),
        ]
      : []),
    ...(removePassword
      ? [
          db
            .prepare("UPDATE accounts SET password_hash=NULL WHERE id=?")
            .bind(id),
          db.prepare("DELETE FROM admin_sessions WHERE account_id=?").bind(id),
        ]
      : []),
    ...(encoded
      ? [
          db
            .prepare(
              "UPDATE accounts SET password_hash=?,sync_token_hash=NULL WHERE id=?",
            )
            .bind(encoded, id),
          db.prepare("DELETE FROM admin_sessions WHERE account_id=?").bind(id),
        ]
      : []),
    db.prepare("DELETE FROM account_users WHERE account_id=?").bind(id),
    ...linkPeople(db, id, await existingPeople(db, form)),
  ]);
  return go("/admin", "Account saved");
}
async function browserPost(
  request: Request,
  db: D1Database,
  path: string,
  form: FormData,
  session: BrowserSession,
  account: Account | null,
  cookie?: string,
  bootstrapToken?: string,
  captureWithings?: (scale: Row) => Promise<string>,
  webhooks: WebhookEnv = { DB: db },
  oidcFetch?: typeof fetch,
): Promise<Response> {
  const go = (location: string, message = "", replacement = cookie) =>
    redirect(location, message, replacement);
  const secure = new URL(request.url).protocol === "https:";
  const loggedIn = account !== null;
  if (path === "/setup") {
    if (await adminExists(db)) return go("/login");
    if (bootstrapToken && session.is_admin !== 2) {
      if (await authLimit(db, request, "bootstrap"))
        return go("/setup", "Too many attempts; try again in ten minutes");
      if (!equal(formText(form, "bootstrap_token"), bootstrapToken)) {
        await authLimit(db, request, "bootstrap", true);
        return go("/setup", "Invalid bootstrap token");
      }
      await authLimit(db, request, "bootstrap", false);
      if (formText(form, "step") === "bootstrap") {
        const token = randomHex(32);
        await db.batch([
          db
            .prepare("DELETE FROM admin_sessions WHERE token_hash=?")
            .bind(session.token_hash),
          db
            .prepare(
              "INSERT INTO admin_sessions(token_hash,csrf,is_admin,auth_version,expires_at) VALUES(?,?,2,0,?)",
            )
            .bind(await digest(token), randomHex(24), now() + 600),
        ]);
        return go(
          "/setup",
          "",
          `${SESSION_COOKIE}=${token}; HttpOnly; ${secure ? "Secure; " : ""}SameSite=Strict; Path=/; Max-Age=600`,
        );
      }
    }
    if (formText(form, "password") !== formText(form, "confirm"))
      return go("/setup", "Passwords do not match");
    try {
      const username = validUsername(formText(form, "username") || "admin");
      const encoded = await passwordHash(formText(form, "password"));
      const separate = formText(form, "separate_sync") === "1";
      if (
        separate &&
        formText(form, "sync_password") !== formText(form, "sync_confirm")
      )
        throw new Error("Sync passwords do not match");
      const syncHash = separate
        ? await passwordHash(formText(form, "sync_password"))
        : null;
      const first =
        "(SELECT password_hash FROM accounts WHERE role='admin' ORDER BY id LIMIT 1)=?";
      const inserted = await db.batch([
        db
          .prepare(
            "INSERT INTO accounts(username,password_hash,role,created_at) SELECT ?,?,'admin',? WHERE NOT EXISTS (SELECT 1 FROM accounts WHERE role='admin')",
          )
          .bind(username, encoded, now()),
        db.prepare(
          "INSERT OR IGNORE INTO settings(key,value) VALUES('auth_version','1')",
        ),
        db
          .prepare(
            `INSERT OR IGNORE INTO settings(key,value) SELECT 'sync_password_mode',? WHERE ${first}`,
          )
          .bind(separate ? "separate" : "shared", encoded),
        ...(syncHash
          ? [
              db
                .prepare(
                  `INSERT OR IGNORE INTO settings(key,value) SELECT 'api_password',? WHERE ${first}`,
                )
                .bind(syncHash, encoded),
            ]
          : []),
      ]);
      if (inserted[0].meta.changes !== 1) return go("/login");
      const created = await one<{ id: number }>(
        db,
        "SELECT id FROM accounts WHERE username=?",
        username,
      );
      return go(
        "/",
        "Administration password set",
        await rotateSession(db, session, created!.id, secure),
      );
    } catch (error) {
      return go("/setup", safeError(error));
    }
  }
  if (path === "/login") {
    if (!(await adminExists(db))) return go("/setup");
    if (await authLimit(db, request, "login"))
      return go("/login", "Too many attempts; try again in ten minutes");
    const candidate = await one<{
      id: number;
      role: string;
      password_hash: string | null;
    }>(
      db,
      "SELECT id,role,password_hash FROM accounts WHERE username=? AND disabled=0",
      formText(form, "username").trim(),
    );
    const oidc = await oidcSettings(db);
    if (
      !candidate ||
      // Administrators always keep the password as a fallback.
      (candidate.role !== "admin" && oidc.enabled && !oidc.passwordUsers) ||
      !(await passwordMatches(
        formText(form, "password"),
        candidate.password_hash,
      ))
    ) {
      await authLimit(db, request, "login", true);
      return go("/login", "Invalid username or password");
    }
    await authLimit(db, request, "login", false);
    return go(
      "/",
      "Signed in",
      await rotateSession(db, session, candidate.id, secure),
    );
  }
  if (!account) return go("/login");
  if (path === "/logout")
    return go(
      "/login",
      "Signed out",
      await rotateSession(db, session, null, secure),
    );

  if (
    account.role !== "admin" &&
    path !== "/account" &&
    !/^\/readings\/\d+\/assign$/.test(path) &&
    !/^\/users\/\d+$/.test(path)
  )
    return go("/", "Administrator access required");

  // Where an error on /users/:id returns to: profiles are edited on the account page.
  let userErrorPage = account.role === "admin" ? "/users" : "/account";
  try {
    if (path === "/account") {
      if (formText(form, "purpose") === "sync_token_revoke") {
        await run(
          db,
          "UPDATE accounts SET sync_token_hash=NULL WHERE id=?",
          account.id,
        );
        return go("/account", "Sync token revoked");
      }
      if (formText(form, "purpose") === "username") {
        const username = validUsername(formText(form, "username"));
        if (
          await one(
            db,
            "SELECT id FROM accounts WHERE username=? AND id<>?",
            username,
            account.id,
          )
        )
          throw new Error("Username is already taken");
        await run(
          db,
          "UPDATE accounts SET username=? WHERE id=?",
          username,
          account.id,
        );
        return go("/account", "Username changed");
      }
      await changeOwnPassword(db, account, session, form);
      return go("/account", "Password changed; other sessions were signed out");
    }
    if (path === "/oidc") {
      const enabled = formText(form, "enabled") === "1";
      const issuerText = formText(form, "issuer").trim();
      const issuer = issuerText ? normalizeIssuer(issuerText) : "";
      const clientId = formText(form, "client_id").trim().slice(0, 256);
      const secret =
        formText(form, "client_secret") ||
        (await setting(db, "oidc_client_secret")) ||
        "";
      if (enabled) {
        if (!issuer || !clientId || !secret)
          throw new Error("OIDC needs an issuer, a client ID and a client secret");
        await discover(issuer, oidcFetch);
      }
      await db.batch([
        saveSetting(db, "oidc_enabled", enabled ? "1" : "0"),
        saveSetting(
          db,
          "oidc_name",
          formText(form, "name").trim().slice(0, 40) || "OIDC",
        ),
        saveSetting(db, "oidc_issuer", issuer),
        saveSetting(db, "oidc_client_id", clientId),
        saveSetting(db, "oidc_client_secret", secret),
        saveSetting(
          db,
          "oidc_auto_create",
          formText(form, "auto_create") === "1" ? "1" : "0",
        ),
        saveSetting(
          db,
          "password_login_users",
          formText(form, "password_users") === "1" ? "1" : "0",
        ),
        saveSetting(
          db,
          "oidc_admin_group",
          formText(form, "admin_group").trim().slice(0, 200),
        ),
        saveSetting(
          db,
          "oidc_groups_claim",
          formText(form, "groups_claim").trim().slice(0, 64) || "groups",
        ),
        saveSetting(
          db,
          "oidc_scopes",
          formText(form, "scopes").trim().slice(0, 200) ||
            "openid profile email",
        ),
      ]);
      return go("/admin", "OIDC settings saved");
    }
    if (path === "/accounts" || /^\/accounts\/\d+(\/delete)?$/.test(path))
      return await accountsPost(db, path, form, account, go);
    if (path === "/settings") {
      const purpose = formText(form, "purpose");
      if (purpose === "sync_password") {
        if (
          !(await verifyAccountPassword(
            db,
            account.id,
            formText(form, "current_admin"),
          ))
        )
          throw new Error("Current admin password is incorrect");
        const separate = formText(form, "separate") === "1";
        if (separate && formText(form, "new") !== formText(form, "confirm"))
          throw new Error("Passwords do not match");
        const encoded = separate
          ? await passwordHash(formText(form, "new"))
          : null;
        await db.batch([
          saveSetting(
            db,
            "sync_password_mode",
            separate ? "separate" : "shared",
          ),
          encoded
            ? saveSetting(db, "api_password", encoded)
            : db.prepare("DELETE FROM settings WHERE key='api_password'"),
        ]);
        return go(
          "/admin",
          separate
            ? "Separate Sync API password saved"
            : "Sync API now uses the admin password",
        );
      }
      if (purpose === "webhook" || purpose === "webhook_test") {
        const testing = purpose === "webhook_test";
        const current = (await setting(db, WEBHOOK_URL_SETTING)) ?? "";
        const target = form.has("url")
          ? webhookUrl(formText(form, "url"))
          : current;
        if (target === null)
          throw new Error(
            "Webhook URL must be an http:// or https:// address without a username or password",
          );
        if (testing && !target) throw new Error("Save a webhook URL first");
        // Send Test also saves an edited URL, so it never tests the old one.
        if (target !== current)
          await db.batch([
            target
              ? saveSetting(db, WEBHOOK_URL_SETTING, target)
              : db
                  .prepare("DELETE FROM settings WHERE key=?")
                  .bind(WEBHOOK_URL_SETTING),
            db
              .prepare("DELETE FROM settings WHERE key=?")
              .bind(WEBHOOK_LAST_SETTING),
          ]);
        if (!testing)
          return go("/admin", target ? "Webhook saved" : "Webhook removed");
        const result = await sendTestWebhook(webhooks);
        if (!result) throw new Error("Save a webhook URL first");
        return go(
          "/admin",
          result.ok
            ? `Test webhook delivered (HTTP ${result.status})`
            : `Test webhook failed: ${result.error ?? `HTTP ${result.status}`}`,
        );
      }
      if (!["admin_password", "api_password"].includes(purpose))
        return new Response("Bad Request", { status: 400 });
      if (purpose === "admin_password") {
        await changeOwnPassword(db, account, session, form);
        return go(
          "/account",
          "Admin password changed; other sessions were signed out",
        );
      }
      if (
        !(await verifyAccountPassword(
          db,
          account.id,
          formText(form, "current_admin"),
        ))
      )
        throw new Error("Current admin password is incorrect");
      if (formText(form, "new") !== formText(form, "confirm"))
        throw new Error("New passwords do not match");
      const encoded = await passwordHash(formText(form, "new"));
      await db.batch([
        saveSetting(db, "api_password", encoded),
        saveSetting(db, "sync_password_mode", "separate"),
      ]);
      return go("/admin", "Readings API password set");
    }
    if (path === "/preferences") {
      const unit = formText(form, "weight_unit");
      if (!["kg", "lb", "st"].includes(unit))
        throw new Error("Invalid display unit");
      const preference =
        formText(form, "language") ||
        ((await setting(db, "display_language")) ?? "auto");
      if (!isLanguagePreference(preference))
        throw new Error("Invalid display language");
      await db.batch([
        saveSetting(db, "display_weight_unit", unit),
        saveSetting(db, "display_language", preference),
      ]);
      return go("/admin", "Display settings saved");
    }
    if (path === "/scales") {
      const label = formText(form, "label").trim();
      const mac = canonicalMac(formText(form, "mac"));
      const secret = formText(form, "secret");
      if (!label || label.length > 80 || !secret || secret.length > 256)
        throw new Error("Supply a label and exact scale secret");
      const result = await run(
        db,
        "INSERT INTO scales(label,model,mac,secret) VALUES(?,?,?,?)",
        label,
        "WBS06",
        mac,
        secret,
      );
      return go(
        `/scales#scale-${result.meta.last_row_id}`,
        "Scale added. Import a reviewed capture to stage its settings and users.",
      );
    }
    if (path === "/scales/import-ble") {
      const file = form.get("record");
      if (!(file instanceof File))
        throw new Error("Choose a device enrollment JSON file");
      const record = parseDeviceRecord(await file.text());
      const scale = await enrollDevice(
        db,
        record,
        formText(form, "label"),
        formText(form, "time_zone") || null,
      );
      if (scaleModel(scale.model)?.localRoster)
        return go(
          `/scales#scale-${scale.id}`,
          "Scale saved. Choose its users in Edit Settings before its first sync.",
        );
      try {
        if (!captureWithings) throw new Error("Withings import is unavailable");
        await fetchAndApplyProfile(db, scale, captureWithings, scale.time_zone);
        return go(
          `/users?preview_scale=${scale.id}`,
          "Scale imported with settings. Choose any new users to add.",
        );
      } catch {
        return go(
          `/scales#scale-${scale.id}`,
          "Scale saved. Withings import is incomplete; use Finish Device Import to retry.",
        );
      }
    }

    if (path === "/users/fetch-withings") {
      if (!captureWithings)
        throw new Error(
          "Direct Withings capture is unavailable in this deployment",
        );
      const id = formInteger(form, "scale_id");
      const scale = await one(db, "SELECT * FROM scales WHERE id=?", id);
      if (!scale) throw new Error("Choose a known scale");
      await fetchAndApplyProfile(db, scale, captureWithings, scale.time_zone);
      return go(
        `/users?preview_scale=${id}`,
        "Device settings imported. Choose any new users to add.",
      );
    }
    const scaleCapture = /^\/scales\/(\d+)\/capture$/.exec(path);
    if (scaleCapture) {
      const file = form.get("capture");
      if (!(file instanceof File))
        throw new Error("Choose a capture JSON file");
      const id = Number(scaleCapture[1]);
      await stageCapture(db, id, await file.text());
      return go(
        `/users?preview_scale=${id}`,
        "Capture staged. Review users before import.",
      );
    }
    if (path === "/users/import-withings") {
      const id = formInteger(form, "scale_id");
      const file = form.get("capture");
      if (!(file instanceof File))
        throw new Error("Choose a capture JSON file");
      await stageCapture(db, id, await file.text());
      return go(
        `/users?preview_scale=${id}`,
        "Capture staged. Review users before import.",
      );
    }
    const scaleSettings = /^\/scales\/(\d+)\/capture-settings$/.exec(path);
    if (scaleSettings) {
      const id = Number(scaleSettings[1]);
      const scale = await one(db, "SELECT * FROM scales WHERE id=?", id);
      if (!scale) return new Response("Not Found", { status: 404 });
      if (
        scale.settings_ready ||
        scale.screen_response ||
        scale.summary_response ||
        scale.roster_enabled
      )
        throw new Error("Scale already has active settings or fixtures");
      const stored = await reviewedCapture(db, id);
      if (!stored || stored.capture.mac !== scale.mac)
        throw new Error("No reviewed capture for this scale");
      const { values } = captureSettings(stored.capture);
      if (
        scale.reported_feature_mask != null &&
        scale.reported_feature_mask !== values[3]
      )
        throw new Error(
          "Captured feature mask differs from authenticated scale request",
        );
      await run(
        db,
        "UPDATE scales SET goff=?,dst=?,ngoff=?,feature_mask=?,debug_mask=?,beta_ws=?,temp_code=?,weight_code=?,screen_response=?,summary_response=?,weather_response=?,settings_ready=1 WHERE id=? AND settings_ready=0",
        ...values,
        id,
      );
      return go(`/scales#scale-${id}`, "Captured scale settings imported");
    }
    const scalePath = /^\/scales\/(\d+)$/.exec(path);
    if (scalePath) {
      const id = Number(scalePath[1]);
      const scale = await one(db, "SELECT * FROM scales WHERE id=?", id);
      if (!scale) return new Response("Not Found", { status: 404 });
      const purpose = formText(form, "purpose");
      if (purpose === "device_config") {
        const label = formText(form, "label").trim();
        const zone = formText(form, "time_zone").trim() || null;
        if (!label || label.length > 80) throw new Error("Invalid scale name");
        if (zone) zoneTriplet(zone);
        // Preserve imported readiness, roster state and response fixtures.
        // Advanced fields are editable only for the model that consumes them.
        if (scaleModel(scale.model)?.localRoster) {
          const ids = [
            ...new Set(form.getAll("user_ids").map((v) => Number(v))),
          ];
          if (
            !ids.length ||
            ids.length > 8 ||
            ids.some((v) => !Number.isSafeInteger(v) || v < 1)
          )
            throw new Error("Choose one to eight users for this scale");
          const available = await rows(
            db,
            `SELECT id FROM users WHERE active=1 AND id IN (${ids.map(() => "?").join(",")})`,
            ...ids,
          );
          if (available.length !== ids.length)
            throw new Error("Choose active household users");
          // The list is rebuilt in the submitted order; people who stay on
          // the scale keep their screen choice.
          const kept = new Map(
            (
              await rows<{ user_id: number; screens: string | null }>(
                db,
                "SELECT user_id,screens FROM scale_users WHERE scale_id=?",
                id,
              )
            ).map((item) => [item.user_id, item.screens]),
          );
          await db.batch([
            db.prepare("DELETE FROM scale_users WHERE scale_id=?").bind(id),
            ...ids.map((user, rank) =>
              db
                .prepare(
                  "INSERT INTO scale_users(scale_id,user_id,rank,screens) VALUES(?,?,?,?)",
                )
                .bind(id, user, rank, kept.get(user) ?? null),
            ),
            db
              .prepare(
                "UPDATE scales SET label=?,time_zone=?,settings_ready=1 WHERE id=?",
              )
              .bind(label, zone || "UTC", id),
          ]);
        } else if (scaleModel(scale.model)?.classicGates) {
          await run(
            db,
            "UPDATE scales SET label=?,time_zone=? WHERE id=?",
            label,
            zone,
            id,
          );
        } else {
          const goff = formInteger(form, "goff"),
            dst = formInteger(form, "dst"),
            ngoff = formInteger(form, "ngoff");
          const fm = formInteger(form, "feature_mask"),
            beta = formInteger(form, "beta_ws");
          const temp = formInteger(form, "temp_code"),
            weight = formInteger(form, "weight_code");
          if (
            Math.abs(goff) > 86400 ||
            Math.abs(ngoff) > 86400 ||
            dst < 0 ||
            dst > 0xffffffff ||
            fm < 0 ||
            fm > 0x7fffffff ||
            ![0, 1].includes(beta) ||
            temp < 0 ||
            temp > 255 ||
            weight < 0 ||
            weight > 255
          )
            throw new Error("Invalid internal device settings");
          await run(
            db,
            "UPDATE scales SET label=?,time_zone=?,goff=?,dst=?,ngoff=?,feature_mask=?,beta_ws=?,temp_code=?,weight_code=? WHERE id=?",
            label,
            zone,
            goff,
            dst,
            ngoff,
            fm,
            beta,
            temp,
            weight,
            id,
          );
        }
        return go(
          `/scales#scale-${id}`,
          "Device saved. Time-zone changes apply on the next Wi-Fi sync.",
        );
      }
      if (purpose === "basic_config") {
        const label = formText(form, "label").trim(),
          zone = formText(form, "time_zone").trim() || null;
        if (!label || label.length > 80) throw new Error("Invalid scale name");
        if (zone) zoneTriplet(zone);
        await run(
          db,
          "UPDATE scales SET label=?,time_zone=? WHERE id=?",
          label,
          zone,
          id,
        );
        return go(
          `/scales#scale-${id}`,
          "Settings saved for the next Wi-Fi connection",
        );
      }
      if (purpose === "config") {
        const label = formText(form, "label").trim();
        const timeZone = formText(form, "time_zone").trim() || null;
        if (!label || label.length > 80) throw new Error("Invalid scale name");
        if (timeZone) {
          if (timeZone.length > 100 || /^[./]/.test(timeZone))
            throw new Error("Invalid IANA time zone");
          zoneTriplet(timeZone);
        }
        if (scaleModel(scale.model)?.classicGates) {
          if (formText(form, "roster_enabled") === "1") {
            if (!scaleModel(scale.model)?.classicRoster)
              throw new Error(
                "On-scale roster delivery is not implemented for this model",
              );
            await roster({ DB: db }, scale as any);
            await run(
              db,
              "UPDATE scales SET roster_enabled=1 WHERE id=?",
              id,
            );
          }
          await run(
            db,
            "UPDATE scales SET label=?,time_zone=? WHERE id=?",
            label,
            timeZone,
            id,
          );
          return go(
            `/scales#scale-${id}`,
            "Name and time zone saved; other on-scale settings are retained",
          );
        }
        const goff = formInteger(form, "goff"),
          dst = formInteger(form, "dst"),
          ngoff = formInteger(form, "ngoff");
        const fm = formInteger(form, "feature_mask"),
          ws = formInteger(form, "beta_ws");
        const tmp = formInteger(form, "temp_code"),
          weight = formInteger(form, "weight_code");
        if (
          Math.abs(goff) > 86400 ||
          Math.abs(ngoff) > 86400 ||
          dst < -(2 ** 31) ||
          dst >= 2 ** 31 ||
          fm < 0 ||
          fm > 2147483647 ||
          ![0, 1].includes(ws) ||
          tmp < 0 ||
          tmp > 255 ||
          weight < 0 ||
          weight > 255
        )
          throw new Error("Invalid scale settings");
        const rosterEnabled = formText(form, "roster_enabled") === "1" ? 1 : 0;
        if (rosterEnabled) safeRoster(scale, await activeMembers(db, id));
        await run(
          db,
          "UPDATE scales SET label=?,goff=?,dst=?,ngoff=?,time_zone=?,feature_mask=?,debug_mask=0,beta_ws=?,temp_code=?,weight_code=?,settings_ready=?,roster_enabled=? WHERE id=?",
          label,
          goff,
          dst,
          ngoff,
          timeZone,
          fm,
          ws,
          tmp,
          weight,
          formText(form, "settings_ready") === "1" ? 1 : 0,
          rosterEnabled,
          id,
        );
        return go(`/scales#scale-${id}`, "Scale configuration saved");
      }
      if (purpose === "secret") {
        const secret = formText(form, "secret");
        if (!secret || secret.length > 256)
          throw new Error("Secret must contain 1 to 256 characters");
        await db.batch([
          db.prepare("UPDATE scales SET secret=? WHERE id=?").bind(secret, id),
          db
            .prepare("UPDATE device_sessions SET deleted_at=? WHERE scale_id=?")
            .bind(now(), id),
        ]);
        return go(
          `/scales#scale-${id}`,
          "Scale secret replaced; sessions invalidated",
        );
      }
      if (purpose === "fixture") {
        const endpoint = formText(form, "endpoint");
        const column = {
          screen: "screen_response",
          summary: "summary_response",
          weather: "weather_response",
        }[endpoint as "screen" | "summary" | "weather"];
        if (!column) throw new Error("Unknown fixture endpoint");
        const raw = validatedFixture(formText(form, "fixture"), endpoint);
        await run(db, `UPDATE scales SET ${column}=? WHERE id=?`, raw, id);
        return go(`/scales#scale-${id}`, `${endpoint} fixture saved`);
      }
      if (purpose === "roster_snapshot") {
        await run(
          db,
          "UPDATE scales SET roster_snapshot=?,roster_enabled=0 WHERE id=?",
          validatedRoster(formText(form, "roster_snapshot")),
          id,
        );
        return go(
          `/scales#scale-${id}`,
          "Roster baseline saved; one-shot delivery remains off",
        );
      }
      return new Response("Bad Request", { status: 400 });
    }
    if (path === "/users/import-withings/confirm") {
      const id = formInteger(form, "scale_id");
      const scale = await one(db, "SELECT * FROM scales WHERE id=?", id);
      const stored = await reviewedCapture(db, id);
      if (
        !scale ||
        !stored ||
        stored.capture.mac !== scale.mac ||
        !equal(stored.digest, formText(form, "capture_digest"))
      )
        throw new Error("Reviewed capture has changed");
      const selected = form.getAll("user_ids").map(Number);
      if (
        selected.some(
          (value) => !stored.capture.sp!.users.some((u) => u.id === value),
        )
      )
        throw new Error("Unknown imported user");
      await importCaptureUsers(
        db,
        scale,
        stored,
        false,
        null,
        new Set(selected),
      );
      return go("/users", "Selected users imported; existing users retained");
    }

    if (path === "/users") {
      const user = parsedUser(form);
      await assertShortNameFree(db, user.short);
      const highest = await one<{ id: number }>(
        db,
        "SELECT COALESCE(MAX(id),0)+1 AS id FROM users",
      );
      // Seed people skipped during import keep their Withings IDs on the
      // scale; a local user with the same ID would replace them in roster().
      const seeds = new Set(
        (
          await rows<{ roster_snapshot: string }>(
            db,
            "SELECT roster_snapshot FROM scales WHERE roster_snapshot IS NOT NULL",
          )
        ).flatMap((scale) => snapshotIds(scale.roster_snapshot)),
      );
      let id = Math.max(
        highest?.id ?? 1,
        Number((await setting(db, "next_local_user_id")) ?? "1"),
      );
      while (seeds.has(id)) id++;
      if (id > 2147483647) throw new Error("No user IDs remain");
      const memberships = await updateMemberships(db, id, user.scales);
      await db.batch([
        db
          .prepare(
            "INSERT INTO users(id,name,short_name,height_cm,age_years,birth_date,sex,reference_weight_kg,created_at) VALUES(?,?,?,?,?,?,?,?,?)",
          )
          .bind(
            id,
            user.name,
            user.short,
            user.height,
            user.age,
            user.dob,
            user.sex,
            user.weight,
            now(),
          ),
        ...(await bodyTypeUpdate(db, id, form)),
        ...memberships,
        saveSetting(db, "next_local_user_id", String(id + 1)),
      ]);
      await queueRosterEdits(db);
      return go("/users", `User ${user.name} added as stable scale ID ${id}`);
    }
    const userDelete = /^\/users\/(\d+)\/delete$/.exec(path);
    if (userDelete) {
      const id = Number(userDelete[1]);
      const user = await one(db, "SELECT id FROM users WHERE id=?", id);
      if (!user) return new Response("Not Found", { status: 404 });
      const statements: D1PreparedStatement[] = [
        db
          .prepare(
            "UPDATE scales SET roster_enabled=0 WHERE id IN (SELECT scale_id FROM scale_users WHERE user_id=?)",
          )
          .bind(id),
      ];
      for (const scale of await rows(
        db,
        "SELECT id,roster_snapshot FROM scales WHERE roster_snapshot IS NOT NULL",
      )) {
        const roster = parseJson(scale.roster_snapshot);
        if (!Array.isArray(roster))
          throw new Error("Saved scale roster is malformed");
        const updated = roster.filter((entry: Row) => entry.id !== id);
        if (updated.length !== roster.length)
          statements.push(
            db
              .prepare(
                "UPDATE scales SET roster_snapshot=?,roster_enabled=0 WHERE id=?",
              )
              .bind(JSON.stringify(updated), scale.id),
          );
      }
      for (const reading of await rows(
        db,
        "SELECT id,candidate_ids FROM readings WHERE candidate_ids LIKE ?",
        `%${id}%`,
      )) {
        const candidates = parseJson(reading.candidate_ids);
        if (!Array.isArray(candidates))
          throw new Error("Reading candidate list is malformed");
        const updated = candidates.filter(
          (candidate: number) => candidate !== id,
        );
        if (updated.length !== candidates.length)
          statements.push(
            db
              .prepare("UPDATE readings SET candidate_ids=? WHERE id=?")
              .bind(JSON.stringify(updated), reading.id),
          );
      }
      statements.push(
        db
          .prepare(
            "UPDATE readings SET user_id=NULL,attribution='unassigned' WHERE user_id=?",
          )
          .bind(id),
        db.prepare("UPDATE events SET user_id=NULL WHERE user_id=?").bind(id),
        db.prepare("DELETE FROM scale_users WHERE user_id=?").bind(id),
        db.prepare("DELETE FROM users WHERE id=?").bind(id),
        saveSetting(
          db,
          "next_local_user_id",
          String(
            Math.max(
              Number((await setting(db, "next_local_user_id")) ?? "1"),
              id + 1,
            ),
          ),
        ),
      );
      await db.batch(statements);
      return go(
        "/users",
        "User deleted locally; their readings are now unassigned",
      );
    }
    const userPath = /^\/users\/(\d+)$/.exec(path);
    if (userPath) {
      const id = Number(userPath[1]);
      if (
        !(await one(db, "SELECT id FROM users WHERE id=?", id)) ||
        !canSeeUser(account, id)
      )
        return new Response("Not Found", { status: 404 });
      // The account page edits the profile only, also for administrators:
      // its form has no scale or screen fields, so they must stay untouched.
      if (account.role !== "admin" || formText(form, "purpose") === "profile") {
        userErrorPage = "/account";
        const profile = parsedUser(form);
        await assertChangedShortNameFree(db, id, profile.short);
        await db.batch([
          db
            .prepare(
              "UPDATE users SET name=?,short_name=?,height_cm=?,age_years=?,birth_date=?,sex=?,reference_weight_kg=? WHERE id=?",
            )
            .bind(
              profile.name,
              profile.short,
              profile.height,
              profile.age,
              profile.dob,
              profile.sex,
              profile.weight,
              id,
            ),
          ...(await bodyTypeUpdate(db, id, form)),
        ]);
        await queueRosterEdits(db);
        return go(
          "/account",
          "User updated; roster edits will be sent to supported scales on their next connection",
        );
      }
      if (formText(form, "purpose") === "retire") {
        await db.batch([
          db.prepare("UPDATE users SET active=0 WHERE id=?").bind(id),
          db.prepare("DELETE FROM scale_users WHERE user_id=?").bind(id),
        ]);
        await queueRosterEdits(db);
        return go("/users", "User retired; historical readings remain");
      }
      const user = parsedUser(form);
      await assertChangedShortNameFree(db, id, user.short);
      const memberships = await updateMemberships(db, id, user.scales);
      const screens = await screenChoiceUpdates(db, id, form, user.scales);
      await db.batch([
        db
          .prepare(
            "UPDATE users SET name=?,short_name=?,height_cm=?,age_years=?,birth_date=?,sex=?,reference_weight_kg=? WHERE id=?",
          )
          .bind(
            user.name,
            user.short,
            user.height,
            user.age,
            user.dob,
            user.sex,
            user.weight,
            id,
          ),
        ...(await bodyTypeUpdate(db, id, form)),
        ...memberships,
        ...screens,
      ]);
      await queueRosterEdits(db);
      return go(
        "/users",
        "User updated; roster edits will be sent to supported scales on their next connection",
      );
    }
    const readingAssign = /^\/readings\/(\d+)\/assign$/.exec(path);
    if (readingAssign) {
      const id = Number(readingAssign[1]),
        userId = formInteger(form, "user_id");
      if (
        !(await one(db, "SELECT id FROM users WHERE id=?", userId)) ||
        !canSeeUser(account, userId)
      )
        throw new Error("Unknown user");
      const [result] = await db.batch([
        db
          .prepare(
            "UPDATE readings SET user_id=?,attribution='manual' WHERE id=? AND user_id IS NULL",
          )
          .bind(userId, id),
        refreshRecognitionWeight(db, userId),
      ]);
      if (result.meta.changes !== 1)
        throw new Error("Reading is missing or already assigned");
      await queueRosterEdits(db);
      queueReadingWebhook(webhooks, "reading.assigned", "id", [id]);
      return go("/readings", "Reading assigned");
    }
    const readingNameScaleUser = /^\/readings\/(\d+)\/name-scale-user$/.exec(
      path,
    );
    if (readingNameScaleUser) {
      const id = Number(readingNameScaleUser[1]);
      const reading = await one(db, "SELECT * FROM readings WHERE id=?", id);
      if (!reading) return new Response("Not Found", { status: 404 });
      if (reading.user_id !== null)
        throw new Error("Reading is already assigned");
      const candidates = readingCandidateIds(reading.candidate_ids);
      const candidateId = formInteger(form, "candidate_id");
      if (
        candidateId < 1 ||
        candidateId > 2147483647 ||
        !candidates.includes(candidateId)
      )
        throw new Error("Choose a scale user from this reading");
      const existing = await one<{ id: number; name: string; active: number }>(
        db,
        "SELECT id,name,active FROM users WHERE id=?",
        candidateId,
      );
      if (existing && !existing.active)
        throw new Error("Choose a scale user from this reading");
      const user = existing ? null : parsedUser(form);
      if (user) await assertShortNameFree(db, user.short);
      // Keep every existing membership; naming a scale user from a second
      // scale's backlog must not remove them from the first scale. Scales
      // whose stored roster lists a new person keep them too: roster() drops
      // a local user without a membership.
      const currentMemberships = await rows<{ scale_id: number }>(
        db,
        "SELECT scale_id FROM scale_users WHERE user_id=?",
        candidateId,
      );
      // Only a newly named person picks up the scales whose stored roster
      // lists them. An existing person keeps exactly their memberships, so a
      // scale they were removed from does not come back from an old snapshot.
      const listing = existing
        ? []
        : (
            await rows<{ id: number; roster_snapshot: string }>(
              db,
              "SELECT id,roster_snapshot FROM scales WHERE roster_snapshot IS NOT NULL",
            )
          ).filter((scale) =>
            snapshotIds(scale.roster_snapshot).includes(candidateId),
          );
      const memberships = await updateMemberships(db, candidateId, [
        ...new Set([
          ...currentMemberships.map((row) => row.scale_id),
          ...listing.map((scale) => scale.id),
          reading.scale_id,
        ]),
      ]);
      const assign = (readingId: number) =>
        db
          .prepare(
            "UPDATE readings SET user_id=?,attribution='manual' WHERE id=? AND user_id IS NULL",
          )
          .bind(candidateId, readingId);
      const statements: D1PreparedStatement[] = [];
      if (user)
        statements.push(
          db
            .prepare(
              "INSERT INTO users(id,name,short_name,height_cm,age_years,birth_date,sex,reference_weight_kg,created_at) VALUES(?,?,?,?,?,?,?,?,?)",
            )
            .bind(
              candidateId,
              user.name,
              user.short,
              user.height,
              user.age,
              user.dob,
              user.sex,
              user.weight,
              now(),
            ),
        );
      statements.push(...memberships, assign(id));
      // Other unassigned readings from the same scale user should follow, but
      // only when the candidate is unambiguous. A reading with several
      // candidates is deliberately left for explicit per-reading assignment.
      for (const other of await rows(
        db,
        "SELECT id,candidate_ids FROM readings WHERE user_id IS NULL AND id<>? AND scale_id=?",
        id,
        reading.scale_id,
      )) {
        const otherCandidates = readingCandidateIds(other.candidate_ids);
        if (otherCandidates.length === 1 && otherCandidates[0] === candidateId)
          statements.push(assign(other.id));
      }
      statements.push(refreshRecognitionWeight(db, candidateId));
      await db.batch(statements);
      await queueRosterEdits(db);
      // Every reading assigned here belongs to this one person, so a single
      // id is enough for their one notification.
      queueReadingWebhook(webhooks, "reading.assigned", "id", [id]);
      return go(
        "/readings",
        existing
          ? `Reading assigned to ${existing.name}`
          : `Scale user ${candidateId} named ${user!.name}`,
      );
    }
    const readingDelete = /^\/readings\/(\d+)\/delete$/.exec(path);
    if (readingDelete) {
      const result = await run(
        db,
        "DELETE FROM readings WHERE id=? AND user_id IS NULL",
        Number(readingDelete[1]),
      );
      return go(
        "/readings",
        result.meta.changes
          ? "Unassigned reading deleted"
          : "Reading is missing or assigned",
      );
    }
    return new Response("Not Found", { status: 404 });
  } catch (error) {
    const destination = ["/settings", "/preferences", "/oidc"].includes(path) ||
      path.startsWith("/accounts")
      ? "/admin"
      : path.startsWith("/scales")
      ? "/scales"
      : path.startsWith("/users")
        ? userErrorPage
        : path.startsWith("/readings")
          ? "/readings"
          : path;
    return go(destination, safeError(error));
  }
}
