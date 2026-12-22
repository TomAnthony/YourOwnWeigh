/** OpenID Connect (authorization code + PKCE) on plain WebCrypto, for Node and Workers. */
type FetchLike = typeof fetch;
export type OidcConfig = {
  issuer: string;
  clientId: string;
  clientSecret: string;
};
export type Discovery = {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  userinfo_endpoint?: string;
  scopes_supported: string[];
};
export type Claims = {
  iss: string;
  sub: string;
  aud: string | string[];
  exp: number;
  iat?: number;
  nonce?: string;
  azp?: string;
  preferred_username?: string;
  email?: string;
  email_verified?: boolean;
  name?: string;
  [claim: string]: unknown;
};

const utf8 = new TextEncoder();
export const b64u = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
const fromB64u = (value: string): Uint8Array<ArrayBuffer> =>
  Uint8Array.from(
    atob(value.replace(/-/g, "+").replace(/_/g, "/")),
    (c) => c.charCodeAt(0),
  );
const local = (host: string) =>
  ["localhost", "127.0.0.1", "[::1]"].includes(host);

/** An https URL (http only for localhost) without query or fragment. */
function endpoint(value: unknown, what: string): string {
  let url: URL;
  try {
    url = new URL(String(value));
  } catch {
    throw new Error(`OIDC ${what} is not a valid URL`);
  }
  if (
    (url.protocol !== "https:" &&
      !(url.protocol === "http:" && local(url.hostname))) ||
    url.username ||
    url.password ||
    url.hash
  )
    throw new Error(`OIDC ${what} must be an https URL`);
  return url.toString();
}
export function normalizeIssuer(value: string): string {
  const url = new URL(endpoint(value.trim(), "issuer"));
  if (url.search) throw new Error("OIDC issuer must not have a query");
  return url.toString().replace(/\/+$/, "");
}
/** Redirects are never followed ("manual": a 3xx is not ok); Workers reject "error". */
export async function discover(
  issuer: string,
  fetchImpl: FetchLike = fetch,
): Promise<Discovery> {
  const response = await fetchImpl(
    `${issuer}/.well-known/openid-configuration`,
    { signal: AbortSignal.timeout(10000), redirect: "manual" },
  );
  if (!response.ok) throw new Error("OIDC discovery failed");
  const doc = (await response.json()) as Record<string, unknown>;
  if (normalizeIssuer(String(doc.issuer ?? "")) !== issuer)
    throw new Error("OIDC issuer does not match the discovery document");
  return {
    issuer,
    authorization_endpoint: endpoint(
      doc.authorization_endpoint,
      "authorization endpoint",
    ),
    token_endpoint: endpoint(doc.token_endpoint, "token endpoint"),
    jwks_uri: endpoint(doc.jwks_uri, "JWKS URI"),
    ...(doc.userinfo_endpoint
      ? { userinfo_endpoint: endpoint(doc.userinfo_endpoint, "UserInfo endpoint") }
      : {}),
    scopes_supported: groupsOf(doc, "scopes_supported") ?? [],
  };
}
export async function pkce(): Promise<{ verifier: string; challenge: string }> {
  const verifier = b64u(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64u(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", utf8.encode(verifier)),
    ),
  );
  return { verifier, challenge };
}
export function authorizationUrl(
  d: Discovery,
  config: OidcConfig,
  redirectUri: string,
  state: string,
  nonce: string,
  challenge: string,
  scope = "openid profile email",
): string {
  const url = new URL(d.authorization_endpoint);
  for (const [key, value] of Object.entries({
    response_type: "code",
    client_id: config.clientId,
    redirect_uri: redirectUri,
    scope,
    state,
    nonce,
    code_challenge: challenge,
    code_challenge_method: "S256",
  }))
    url.searchParams.set(key, value);
  return url.toString();
}
export async function exchangeCode(
  d: Discovery,
  config: OidcConfig,
  redirectUri: string,
  code: string,
  verifier: string,
  fetchImpl: FetchLike = fetch,
): Promise<{ idToken: string; accessToken?: string }> {
  const response = await fetchImpl(d.token_endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
      client_id: config.clientId,
      client_secret: config.clientSecret,
      code_verifier: verifier,
    }),
    signal: AbortSignal.timeout(10000),
    redirect: "manual",
  });
  if (!response.ok) throw new Error("OIDC token request failed");
  const body = (await response.json()) as {
    id_token?: unknown;
    access_token?: unknown;
  };
  if (typeof body.id_token !== "string")
    throw new Error("OIDC provider returned no ID token");
  return {
    idToken: body.id_token,
    ...(typeof body.access_token === "string"
      ? { accessToken: body.access_token }
      : {}),
  };
}
/**
 * Claims from the UserInfo endpoint; its `sub` must be the ID token's subject.
 * It only adds to a verified ID token, so an unreachable endpoint or another
 * format than JSON means "nothing to add" instead of a failed login.
 */
export async function fetchUserinfo(
  d: Discovery,
  accessToken: string,
  subject: string,
  fetchImpl: FetchLike = fetch,
): Promise<Record<string, unknown>> {
  if (!d.userinfo_endpoint) return {};
  let info: Record<string, unknown> | null;
  try {
    const response = await fetchImpl(d.userinfo_endpoint, {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(10000),
      redirect: "manual",
    });
    if (!response.ok) return {};
    info = (await response.json()) as Record<string, unknown> | null;
  } catch {
    return {};
  }
  if (info?.sub !== subject) throw new Error("UserInfo does not match the ID token");
  return info;
}
/**
 * The values of a groups claim: a list of strings, or one string separated by
 * commas (a space may be part of a name). Returns null when the claim is absent, so that a missing
 * claim is never mistaken for "member of no group".
 */
export function groupsOf(
  claims: Record<string, unknown>,
  name: string,
): string[] | null {
  const value = claims[name];
  if (Array.isArray(value))
    return value.filter((item): item is string => typeof item === "string");
  if (typeof value === "string")
    return value.split(",").map((item) => item.trim()).filter(Boolean);
  return null;
}

type Jwk = JsonWebKey & { kid?: string; use?: string; alg?: string };
type Scheme = {
  kty: string;
  crv?: string;
  importAlgorithm: AlgorithmIdentifier | RsaHashedImportParams | EcKeyImportParams;
  verifyAlgorithm: AlgorithmIdentifier | EcdsaParams;
};
/** The ID token signature algorithms accepted, with their WebCrypto parameters. */
const SCHEMES: Record<string, Scheme> = {
  RS256: { kty: "RSA", importAlgorithm: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, verifyAlgorithm: "RSASSA-PKCS1-v1_5" },
  RS384: { kty: "RSA", importAlgorithm: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-384" }, verifyAlgorithm: "RSASSA-PKCS1-v1_5" },
  RS512: { kty: "RSA", importAlgorithm: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-512" }, verifyAlgorithm: "RSASSA-PKCS1-v1_5" },
  ES256: { kty: "EC", crv: "P-256", importAlgorithm: { name: "ECDSA", namedCurve: "P-256" }, verifyAlgorithm: { name: "ECDSA", hash: "SHA-256" } },
  ES384: { kty: "EC", crv: "P-384", importAlgorithm: { name: "ECDSA", namedCurve: "P-384" }, verifyAlgorithm: { name: "ECDSA", hash: "SHA-384" } },
  ES512: { kty: "EC", crv: "P-521", importAlgorithm: { name: "ECDSA", namedCurve: "P-521" }, verifyAlgorithm: { name: "ECDSA", hash: "SHA-512" } },
  EdDSA: { kty: "OKP", crv: "Ed25519", importAlgorithm: { name: "Ed25519" }, verifyAlgorithm: { name: "Ed25519" } },
};
async function verifySignature(
  scheme: Scheme,
  jwk: Jwk,
  signature: Uint8Array<ArrayBuffer>,
  data: Uint8Array<ArrayBuffer>,
): Promise<boolean> {
  try {
    const key = await crypto.subtle.importKey(
      "jwk",
      jwk,
      scheme.importAlgorithm,
      false,
      ["verify"],
    );
    return await crypto.subtle.verify(scheme.verifyAlgorithm, key, signature, data);
  } catch {
    return false;
  }
}
/** Checks signature, issuer, audience, expiry and nonce; returns the claims. */
export async function verifyIdToken(
  token: string,
  d: Discovery,
  config: OidcConfig,
  nonce: string,
  fetchImpl: FetchLike = fetch,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<Claims> {
  const parts = token.split(".");
  if (parts.length !== 3) throw new Error("Invalid ID token");
  const [head, body, sig] = parts;
  let header: { alg?: string; kid?: string };
  let claims: Claims;
  try {
    header = JSON.parse(new TextDecoder().decode(fromB64u(head)));
    claims = JSON.parse(new TextDecoder().decode(fromB64u(body)));
  } catch {
    throw new Error("Invalid ID token");
  }
  const scheme =
    header.alg && Object.hasOwn(SCHEMES, header.alg)
      ? SCHEMES[header.alg]
      : undefined;
  if (!scheme) throw new Error("Unsupported ID token algorithm");
  const response = await fetchImpl(d.jwks_uri, {
    signal: AbortSignal.timeout(10000),
    redirect: "manual",
  });
  if (!response.ok) throw new Error("OIDC key request failed");
  const keys = ((await response.json()) as { keys?: Jwk[] }).keys ?? [];
  const candidates = keys.filter(
    (key) =>
      key.kty === scheme.kty &&
      (scheme.crv === undefined || key.crv === scheme.crv) &&
      (key.use === undefined || key.use === "sig") &&
      (!header.kid || key.kid === header.kid),
  );
  const data = utf8.encode(`${head}.${body}`);
  const signature = fromB64u(sig);
  let valid = false;
  for (const key of candidates)
    if (await verifySignature(scheme, key, signature, data)) {
      valid = true;
      break;
    }
  if (!valid) throw new Error("ID token signature is invalid");
  const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (
    normalizeIssuer(String(claims.iss ?? "")) !== d.issuer ||
    !audience.includes(config.clientId) ||
    (audience.length > 1 && claims.azp !== config.clientId) ||
    !Number.isFinite(claims.exp) ||
    claims.exp < nowSeconds - 60 ||
    (claims.iat !== undefined && claims.iat > nowSeconds + 300) ||
    claims.nonce !== nonce ||
    typeof claims.sub !== "string" ||
    !claims.sub ||
    claims.sub.length > 255
  )
    throw new Error("ID token is not valid for this login");
  return claims;
}
