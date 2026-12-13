// Minimal OAuth 2.1 authorization server so claude.ai can connect to /api/mcp.
//
// - Dynamic Client Registration is stateless: the client_id is a signed token
//   holding the client's redirect URIs.
// - Users sign in with their normal admin account (the `users` collection).
// - Codes and access tokens are short-lived signed tokens; refresh tokens rotate,
//   and every code / refresh token can be used only once (tracked in Mongo).
//
// Everything here is signed with a key derived from JWT_SECRET, never with
// JWT_SECRET itself, so none of these tokens is accepted by requireAdmin.

import { createHash, createHmac, randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { MongoClient } from "mongodb";
import { requireEnv } from "../_envGuard.js";

export const MCP_SCOPE = "soundwalk:admin";
const ACCESS_TTL_SECONDS = 60 * 60;
const REFRESH_TTL_SECONDS = 60 * 60 * 24 * 30;
const CODE_TTL_SECONDS = 5 * 60;

const ALLOWED_HTTPS_REDIRECTS = new Set([
  "https://claude.ai/api/mcp/auth_callback",
  "https://claude.com/api/mcp/auth_callback",
]);

let client: MongoClient | null = null;

async function getDb() {
  const uri = requireEnv("MONGODB_URI");
  const dbName = requireEnv("MONGODB_DB");
  if (!client) {
    client = new MongoClient(uri);
    await client.connect();
  }
  return client.db(dbName);
}

function oauthKey() {
  return createHmac("sha256", requireEnv("JWT_SECRET")).update("soundwalk-mcp-oauth-v1").digest();
}

type TokenType = "client" | "code" | "access" | "refresh";

function sign(typ: TokenType, payload: Record<string, unknown>, expiresIn?: number) {
  return jwt.sign({ ...payload, typ }, oauthKey(), {
    algorithm: "HS256",
    ...(expiresIn ? { expiresIn } : {}),
  });
}

function verify<T>(typ: TokenType, token: string): (T & { typ: TokenType; jti?: string }) | null {
  try {
    const decoded = jwt.verify(token, oauthKey(), { algorithms: ["HS256"] }) as T & {
      typ: TokenType;
    };
    return decoded.typ === typ ? decoded : null;
  } catch {
    return null;
  }
}

// ---------- Base URLs ----------

export function getBaseUrl(req: { headers?: Record<string, string | string[] | undefined> }) {
  const configured = process.env.MCP_BASE_URL?.trim();
  if (configured) return configured.replace(/\/+$/, "");
  const header = (name: string) => {
    const v = req.headers?.[name];
    return (Array.isArray(v) ? v[0] : v)?.split(",")[0]?.trim();
  };
  const host = header("x-forwarded-host") || header("host") || "soundwalk.uk";
  const isLocal = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host);
  const proto = isLocal ? header("x-forwarded-proto") || "http" : "https";
  return `${proto}://${host}`;
}

export function resourceUrl(base: string) {
  return `${base}/api/mcp`;
}

export function protectedResourceMetadata(base: string) {
  return {
    resource: resourceUrl(base),
    authorization_servers: [base],
    scopes_supported: [MCP_SCOPE],
    bearer_methods_supported: ["header"],
    resource_name: "Soundwalk",
  };
}

export function authorizationServerMetadata(base: string) {
  return {
    issuer: base,
    authorization_endpoint: `${base}/api/oauth/authorize`,
    token_endpoint: `${base}/api/oauth/token`,
    registration_endpoint: `${base}/api/oauth/register`,
    scopes_supported: [MCP_SCOPE],
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
  };
}

// ---------- Clients (stateless DCR) ----------

export function isAllowedRedirectUri(uri: string) {
  if (ALLOWED_HTTPS_REDIRECTS.has(uri)) return true;
  try {
    const url = new URL(uri);
    // Claude Code uses a loopback redirect on a random port.
    return (
      url.protocol === "http:" &&
      (url.hostname === "localhost" || url.hostname === "127.0.0.1") &&
      !url.username &&
      !url.password
    );
  } catch {
    return false;
  }
}

function sameRedirect(registered: string, requested: string) {
  if (registered === requested) return true;
  try {
    const a = new URL(registered);
    const b = new URL(requested);
    const loopback = (u: URL) => u.protocol === "http:" && ["localhost", "127.0.0.1"].includes(u.hostname);
    // Loopback redirects match regardless of port (RFC 8252 §7.3).
    return loopback(a) && loopback(b) && a.hostname === b.hostname && a.pathname === b.pathname;
  } catch {
    return false;
  }
}

export function registerClient(body: unknown) {
  const input = (body && typeof body === "object" ? body : {}) as {
    redirect_uris?: unknown;
    client_name?: unknown;
  };
  const redirectUris = Array.isArray(input.redirect_uris)
    ? input.redirect_uris.filter((u): u is string => typeof u === "string")
    : [];
  if (redirectUris.length === 0) {
    return { error: "invalid_redirect_uri", error_description: "redirect_uris is required" } as const;
  }
  const bad = redirectUris.filter((u) => !isAllowedRedirectUri(u));
  if (bad.length) {
    return {
      error: "invalid_redirect_uri",
      error_description: `Redirect URI not allowed: ${bad.join(", ")}`,
    } as const;
  }
  const clientName = typeof input.client_name === "string" ? input.client_name.slice(0, 100) : "MCP client";
  const clientId = sign("client", { redirect_uris: redirectUris, client_name: clientName });
  return {
    client: {
      client_id: clientId,
      client_id_issued_at: Math.floor(Date.now() / 1000),
      client_name: clientName,
      redirect_uris: redirectUris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    },
  } as const;
}

type ClientClaims = { redirect_uris: string[]; client_name: string };

export function lookupClient(clientId: string | undefined) {
  if (!clientId) return null;
  return verify<ClientClaims>("client", clientId);
}

// ---------- Authorization ----------

export type AuthorizeParams = {
  client_id: string;
  redirect_uri: string;
  state?: string;
  code_challenge: string;
  code_challenge_method: string;
  scope?: string;
  resource?: string;
};

export type ValidatedAuthorize = AuthorizeParams & { client: ClientClaims };

// Returns either a validated request, a redirectable OAuth error, or a fatal
// error that must be shown to the user (never redirect to an unverified URI).
export function validateAuthorizeRequest(params: Record<string, unknown>, base: string):
  | { ok: ValidatedAuthorize }
  | { fatal: string }
  | { redirectError: string; description: string; params: AuthorizeParams } {
  const str = (k: string) => (typeof params[k] === "string" ? (params[k] as string) : "");
  const p: AuthorizeParams = {
    client_id: str("client_id"),
    redirect_uri: str("redirect_uri"),
    state: str("state") || undefined,
    code_challenge: str("code_challenge"),
    code_challenge_method: str("code_challenge_method"),
    scope: str("scope") || undefined,
    resource: str("resource") || undefined,
  };

  const client = lookupClient(p.client_id);
  if (!client) return { fatal: "Unknown client. Remove the connector in Claude and add it again." };
  if (!client.redirect_uris.some((r) => sameRedirect(r, p.redirect_uri))) {
    return { fatal: "This redirect address isn't registered for this client." };
  }
  if (str("response_type") !== "code") {
    return { redirectError: "unsupported_response_type", description: "Only 'code' is supported", params: p };
  }
  if (!p.code_challenge || p.code_challenge_method !== "S256") {
    return { redirectError: "invalid_request", description: "PKCE with S256 is required", params: p };
  }
  if (p.resource && p.resource.replace(/\/+$/, "") !== resourceUrl(base)) {
    return { redirectError: "invalid_target", description: "Unknown resource", params: p };
  }
  return { ok: { ...p, client: { redirect_uris: client.redirect_uris, client_name: client.client_name } } };
}

export function buildRedirect(redirectUri: string, values: Record<string, string | undefined>) {
  const url = new URL(redirectUri);
  for (const [k, v] of Object.entries(values)) if (v !== undefined) url.searchParams.set(k, v);
  return url.toString();
}

export async function checkCredentials(username: string, password: string) {
  if (!username || !password) return null;
  const db = await getDb();
  const user = await db
    .collection("users")
    .findOne<{ _id: { toString(): string }; user_id: string; passwordHash?: string }>({ user_id: username });
  if (!user?.passwordHash) return null;
  if (!(await bcrypt.compare(password, user.passwordHash))) return null;
  return { id: user._id.toString(), username: user.user_id };
}

export function issueCode(req: ValidatedAuthorize, user: { id: string; username: string }) {
  return sign(
    "code",
    {
      cid: hashClientId(req.client_id),
      redirect_uri: req.redirect_uri,
      code_challenge: req.code_challenge,
      sub: user.id,
      username: user.username,
      jti: randomUUID(),
    },
    CODE_TTL_SECONDS,
  );
}

function hashClientId(clientId: string) {
  return createHash("sha256").update(clientId).digest("base64url");
}

// ---------- Token endpoint ----------

type TokenError = { status: number; body: { error: string; error_description?: string } };
type TokenSuccess = { status: 200; body: Record<string, unknown> };

async function consumeOnce(jti: string | undefined, expiresInSeconds: number) {
  if (!jti) return false;
  const db = await getDb();
  const col = db.collection<{ _id: string; expiresAt: Date }>("oauth_used_tokens");
  await col.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }).catch(() => {});
  try {
    await col.insertOne({ _id: jti, expiresAt: new Date(Date.now() + expiresInSeconds * 1000) });
    return true;
  } catch {
    return false; // duplicate key: already used
  }
}

async function userStillExists(username: string) {
  const db = await getDb();
  return !!(await db.collection("users").findOne({ user_id: username }, { projection: { _id: 1 } }));
}

function issueTokens(base: string, clientId: string, user: { sub: string; username: string }) {
  const accessToken = sign(
    "access",
    { sub: user.sub, username: user.username, aud: resourceUrl(base), scope: MCP_SCOPE },
    ACCESS_TTL_SECONDS,
  );
  const refreshToken = sign(
    "refresh",
    { sub: user.sub, username: user.username, cid: hashClientId(clientId), jti: randomUUID() },
    REFRESH_TTL_SECONDS,
  );
  return {
    access_token: accessToken,
    token_type: "Bearer",
    expires_in: ACCESS_TTL_SECONDS,
    refresh_token: refreshToken,
    scope: MCP_SCOPE,
  };
}

export async function handleTokenRequest(
  body: Record<string, unknown>,
  base: string,
): Promise<TokenError | TokenSuccess> {
  const str = (k: string) => (typeof body[k] === "string" ? (body[k] as string) : "");
  const invalidGrant = (d: string): TokenError => ({
    status: 400,
    body: { error: "invalid_grant", error_description: d },
  });

  const clientId = str("client_id");
  if (!lookupClient(clientId)) {
    return { status: 401, body: { error: "invalid_client" } };
  }

  if (str("grant_type") === "authorization_code") {
    const code = verify<{ cid: string; redirect_uri: string; code_challenge: string; sub: string; username: string }>(
      "code",
      str("code"),
    );
    if (!code) return invalidGrant("Code is invalid or expired");
    if (code.cid !== hashClientId(clientId)) return invalidGrant("Code was issued to another client");
    if (code.redirect_uri !== str("redirect_uri")) return invalidGrant("redirect_uri mismatch");
    const verifier = str("code_verifier");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    if (!verifier || challenge !== code.code_challenge) return invalidGrant("PKCE verification failed");
    if (!(await consumeOnce(code.jti, CODE_TTL_SECONDS))) return invalidGrant("Code already used");
    return { status: 200, body: issueTokens(base, clientId, code) };
  }

  if (str("grant_type") === "refresh_token") {
    const refresh = verify<{ cid: string; sub: string; username: string }>("refresh", str("refresh_token"));
    if (!refresh) return invalidGrant("Refresh token is invalid or expired");
    if (refresh.cid !== hashClientId(clientId)) return invalidGrant("Refresh token was issued to another client");
    if (!(await consumeOnce(refresh.jti, REFRESH_TTL_SECONDS))) return invalidGrant("Refresh token already used");
    if (!(await userStillExists(refresh.username))) return invalidGrant("User no longer exists");
    return { status: 200, body: issueTokens(base, clientId, refresh) };
  }

  return { status: 400, body: { error: "unsupported_grant_type" } };
}

// ---------- Resource server ----------

export function verifyAccessToken(authorization: string | undefined, base: string) {
  const [scheme, token] = (authorization ?? "").split(" ");
  if (scheme !== "Bearer" || !token) return null;
  const claims = verify<{ sub: string; username: string; aud: string; scope: string }>("access", token);
  if (!claims || claims.aud !== resourceUrl(base)) return null;
  return claims;
}
