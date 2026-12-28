import { createHash } from "node:crypto";
import express, { type Express, type Request, type Response } from "express";
import { z } from "zod";
import { fail, hash, id, secret, type Actor, type Row, type Store, type User } from "./store.ts";
import { parseAllowedScopes, presetForName, tokenAvatarUrl } from "./token-identity.ts";
import { BoundedRateLimiter, clientIpFromRequest } from "./rate-limit.ts";
import {
  DCR_PER_IP,
  OAUTH_RATE_WINDOW_MS,
  createClientResolver,
  extractClientCredentials,
  isValidRedirectUri,
  registerOAuthClient,
  safeHexEqual,
  verifyClientSecret,
  type CimdFetcher,
  type OAuthClientRecord,
} from "./mcp-oauth-clients.ts";

export { isValidRedirectUri, type CimdFetcher, type OAuthClientRecord };

const ACCESS_TTL_MS = 24 * 60 * 60_000;
const REFRESH_TTL_MS = 90 * 86_400_000;
const AUTH_REQUEST_TTL_MS = 10 * 60_000;
const AUTH_CODE_TTL_MS = 5 * 60_000;
const MAX_PENDING_AUTH_REQUESTS = 500;
const OAUTH_AUTHORIZE_PER_IP = 60;
const OAUTH_TOKEN_PER_IP = 120;

export interface McpOAuthOptions {
  store: Store;
  sessionUser: (req: Request) => User | undefined;
  publicUrl?: string;
  cimdFetcher?: CimdFetcher;
  onAgentActivity?: (userId: string) => void;
  resolveDelegatedToken?: (rawToken: string) => Actor | null;
}

interface OAuthContext {
  store: Store;
  sessionUser: (req: Request) => User | undefined;
  publicOrigin: (req: Request) => string;
  resolveClient: (clientId: string) => Promise<OAuthClientRecord | null>;
  dcrLimiter: BoundedRateLimiter;
  authorizeLimiter: BoundedRateLimiter;
  tokenLimiter: BoundedRateLimiter;
}

const decisionSchema = z.object({
  approve: z.boolean(),
  access: z.enum(["read", "write"]).optional(),
}).strict();

const normalizeResource = (value: string): string => value.trim().replace(/\/+$/, "");

const matchesMcpResource = (resource: string, origin: string, expectedBound?: string | null): boolean =>
  expectedBound ? resource === expectedBound : resource === `${origin}/mcp` || resource === origin;

const parseScopeAccess = (scopeText: string): "read" | "write" => {
  const tokens = scopeText.split(/\s+/).filter(Boolean);
  if (tokens.includes("mcp:read") && !tokens.includes("mcp:write")) return "read";
  return "write";
};

const setCorsHeaders = (res: Response) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type, Accept, MCP-Protocol-Version, Mcp-Session-Id");
  res.setHeader("Access-Control-Expose-Headers", "WWW-Authenticate, MCP-Protocol-Version, Mcp-Session-Id");
};

const appendQueryParams = (baseUri: string, params: Record<string, string | undefined>): string => {
  const url = new URL(baseUri);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) url.searchParams.set(key, value);
  }
  return url.toString();
};

const escapeHtml = (value: string): string =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const errorPageHtml = (title: string, message: string) => `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)} — 小黑笔记</title>
<style>body{font-family:system-ui,-apple-system,sans-serif;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0;background:#f7f7f5;color:#1f2328}
.card{max-width:420px;padding:28px;background:#fff;border:1px solid #e5e7eb;border-radius:12px;box-shadow:0 4px 20px rgba(0,0,0,.04)}
h1{margin:0 0 10px;font-size:18px}p{margin:0;color:#57606a;font-size:14px;line-height:1.6}</style></head>
<body><div class="card"><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p></div></body></html>`;

function sendHtmlError(res: Response, status: number, title: string, message: string): void {
  res.status(status).setHeader("Content-Type", "text/html; charset=utf-8").send(errorPageHtml(title, message));
}

function sendOAuthError(res: Response, status: number, error: string, error_description: string): void {
  res.status(status).json({ error, error_description });
}

function buildTokenResponse(accessToken: string, refreshToken: string, scope: string) {
  return {
    access_token: accessToken,
    token_type: "Bearer",
    expires_in: Math.floor(ACCESS_TTL_MS / 1000),
    refresh_token: refreshToken,
    scope,
  };
}

function resolvePublicOrigin(req: Request, publicUrl?: string): string {
  if (publicUrl) return new URL(publicUrl).origin;
  const proto = req.get("x-forwarded-proto")?.split(",")[0]?.trim() || req.protocol;
  const host = req.get("x-forwarded-host")?.split(",")[0]?.trim() || req.get("host");
  return `${proto}://${host}`;
}

function cookieUser(sessionUser: (req: Request) => User | undefined, req: Request): User {
  if (req.headers.authorization) fail(403, "授权确认必须使用浏览器登录会话。", "forbidden");
  const user = sessionUser(req);
  if (!user) fail(401, "请先登录。", "unauthorized");
  return user;
}

function loadPendingAuthRequest(store: Store, requestId: string): Row {
  const row = store.one("SELECT * FROM oauth_auth_requests WHERE id=?", requestId);
  if (!row) fail(404, "授权请求不存在。", "not_found");
  if (Number(row.expires) <= Date.now()) fail(410, "授权请求已过期。", "gone");
  if (row.status !== "pending") fail(409, "该授权请求已被处理。", "conflict");
  return row;
}

function revokeTokenById(store: Store, tokenId: string): void {
  store.transaction(() => {
    store.db.prepare("DELETE FROM token_events WHERE token_id=?").run(tokenId);
    store.db.prepare("DELETE FROM webhook_deliveries WHERE token_id=?").run(tokenId);
    store.db.prepare("UPDATE agent_auth_requests SET token_id=NULL, granted_token=NULL, granted_webhook_secret=NULL WHERE token_id=?").run(tokenId);
    store.db.prepare("UPDATE oauth_codes SET token_id=NULL WHERE token_id=?").run(tokenId);
    store.db.prepare("DELETE FROM oauth_grants WHERE token_id=?").run(tokenId);
    store.db.prepare("DELETE FROM sessions WHERE token_id=?").run(tokenId);
    store.db.prepare("DELETE FROM tokens WHERE id=?").run(tokenId);
    store.collaboration.notifyPermissionChange({ tokenId });
  });
}

async function handleAuthorize(ctx: OAuthContext, req: Request, res: Response): Promise<void> {
  if (!ctx.authorizeLimiter.hit(clientIpFromRequest(req))) {
    sendHtmlError(res, 429, "请求过于频繁", "授权请求过于频繁，请稍后再试。");
    return;
  }
  const q = (key: string) => (typeof req.query[key] === "string" ? String(req.query[key]) : "");
  const clientId = q("client_id");
  const redirectUri = q("redirect_uri");
  const responseType = q("response_type");
  const codeChallenge = q("code_challenge");
  const codeChallengeMethod = q("code_challenge_method");
  const state = q("state") || undefined;
  const scope = q("scope").trim() || "mcp:read mcp:write";
  const resource = q("resource").trim();

  const client = await ctx.resolveClient(clientId);
  if (!client || !redirectUri || !client.redirectUris.includes(redirectUri)) {
    sendHtmlError(res, 400, "无效的授权请求", "客户端未注册或回调地址不匹配，已拦截重定向。");
    return;
  }

  const redirectError = (error: string, description: string) => {
    res.redirect(302, appendQueryParams(redirectUri, { error, error_description: description, state }));
  };

  if (responseType !== "code") {
    redirectError("unsupported_response_type", "只支持 response_type=code。");
    return;
  }
  if (codeChallengeMethod !== "S256" || !/^[A-Za-z0-9_-]{43,128}$/.test(codeChallenge)) {
    redirectError("invalid_request", "必须提供有效的 S256 code_challenge。");
    return;
  }

  let normalizedResource: string | null = null;
  if (resource) {
    const cleaned = normalizeResource(resource);
    if (!matchesMcpResource(cleaned, ctx.publicOrigin(req))) {
      redirectError("invalid_target", "请求的 resource 与本 MCP 服务不匹配。");
      return;
    }
    normalizedResource = cleaned;
  }

  const requestId = id();
  const now = Date.now();
  ctx.store.db.prepare("DELETE FROM oauth_auth_requests WHERE expires <= ?").run(now);
  const pendingCount = Number(
    ctx.store.one("SELECT COUNT(*) AS n FROM oauth_auth_requests WHERE status='pending' AND expires > ?", now)?.n ?? 0,
  );
  if (pendingCount >= MAX_PENDING_AUTH_REQUESTS) {
    sendHtmlError(res, 429, "请求过多", "当前待处理的授权请求过多，请稍后再试。");
    return;
  }

  ctx.store.db.prepare(
    `INSERT INTO oauth_auth_requests(id,client_id,client_name,redirect_uri,state,scope,resource,code_challenge,code_challenge_method,status,created_at,expires)
     VALUES(?,?,?,?,?,?,?,?,?,'pending',?,?)`,
  ).run(
    requestId,
    client.id,
    client.name,
    redirectUri,
    state ?? null,
    scope,
    normalizedResource,
    codeChallenge,
    codeChallengeMethod,
    new Date(now).toISOString(),
    now + AUTH_REQUEST_TTL_MS,
  );

  res.redirect(302, `/?oauth_request=${encodeURIComponent(requestId)}`);
}

function handleGetAuthRequest(ctx: OAuthContext, req: Request, res: Response): void {
  cookieUser(ctx.sessionUser, req);
  const row = loadPendingAuthRequest(ctx.store, String(req.params.id));
  const redirectUri = String(row.redirect_uri);
  res.json({
    id: String(row.id),
    clientName: String(row.client_name),
    redirectUri,
    redirectHost: new URL(redirectUri).host,
    defaultAccess: parseScopeAccess(String(row.scope)),
    expiresAt: new Date(Number(row.expires)).toISOString(),
  });
}

function handleAuthDecision(ctx: OAuthContext, req: Request, res: Response): void {
  const user = cookieUser(ctx.sessionUser, req);
  const input = decisionSchema.parse(req.body ?? {});
  const requestId = String(req.params.id);

  const redirectTo = ctx.store.transaction(() => {
    const row = loadPendingAuthRequest(ctx.store, requestId);
    const redirectUri = String(row.redirect_uri);
    const state = row.state == null ? undefined : String(row.state);

    if (!input.approve) {
      const update = ctx.store.db.prepare("UPDATE oauth_auth_requests SET status='denied' WHERE id=? AND status='pending'").run(requestId);
      if (Number(update.changes) !== 1) fail(409, "该授权请求已被处理。", "conflict");
      return appendQueryParams(redirectUri, { error: "access_denied", error_description: "用户拒绝了访问授权。", state });
    }

    const access = input.access ?? parseScopeAccess(String(row.scope));
    const scope = access === "read" ? "mcp:read" : "mcp:read mcp:write";
    const code = secret();
    const now = Date.now();
    const update = ctx.store.db.prepare("UPDATE oauth_auth_requests SET status='approved' WHERE id=? AND status='pending'").run(requestId);
    if (Number(update.changes) !== 1) fail(409, "该授权请求已被处理。", "conflict");

    ctx.store.db.prepare(
      `INSERT INTO oauth_codes(code_hash,client_id,client_name,user_id,redirect_uri,access,scope,resource,code_challenge,used,token_id,expires)
       VALUES(?,?,?,?,?,?,?,?,?,0,NULL,?)`,
    ).run(
      hash(code),
      String(row.client_id),
      String(row.client_name),
      user.id,
      redirectUri,
      access,
      scope,
      row.resource == null ? null : String(row.resource),
      String(row.code_challenge),
      now + AUTH_CODE_TTL_MS,
    );

    return appendQueryParams(redirectUri, { code, state });
  });

  res.json({ redirectTo });
}

function exchangeAuthorizationCode(
  ctx: OAuthContext,
  req: Request,
  res: Response,
  body: Record<string, unknown>,
  clientId: string,
): void {
  const code = typeof body.code === "string" ? body.code : "";
  const redirectUri = typeof body.redirect_uri === "string" ? body.redirect_uri : "";
  const codeVerifier = typeof body.code_verifier === "string" ? body.code_verifier : "";
  const resource = typeof body.resource === "string" ? normalizeResource(body.resource) : "";
  if (!code || !redirectUri || !codeVerifier) {
    return sendOAuthError(res, 400, "invalid_request", "缺少 code、redirect_uri 或 code_verifier。");
  }

  const codeHash = hash(code);
  const row = ctx.store.one("SELECT * FROM oauth_codes WHERE code_hash=?", codeHash);
  if (!row) return sendOAuthError(res, 400, "invalid_grant", "授权码无效。");

  // OAuth 2.1 replay protection: revoke the previously minted grant on second use.
  if (Number(row.used) === 1) {
    if (row.token_id) revokeTokenById(ctx.store, String(row.token_id));
    return sendOAuthError(res, 400, "invalid_grant", "检测到授权码重放，已撤销相关会话。");
  }
  if (Number(row.expires) <= Date.now()) return sendOAuthError(res, 400, "invalid_grant", "授权码已过期。");
  if (String(row.client_id) !== clientId || String(row.redirect_uri) !== redirectUri) {
    return sendOAuthError(res, 400, "invalid_grant", "授权码与客户端或回调地址不匹配。");
  }

  const rowResource = row.resource == null ? null : String(row.resource);
  if (resource && !matchesMcpResource(resource, ctx.publicOrigin(req), rowResource)) {
    return sendOAuthError(res, 400, "invalid_target", "resource 参数与授权时不一致。");
  }

  const computedChallenge = createHash("sha256").update(codeVerifier).digest("base64url");
  if (!safeHexEqual(computedChallenge, String(row.code_challenge))) {
    return sendOAuthError(res, 400, "invalid_grant", "PKCE 校验失败。");
  }

  const now = Date.now();
  const accessToken = `notes_mcp_${secret()}`;
  const refreshToken = `notes_rt_${secret()}`;
  const tokenId = id();
  const clientName = String(row.client_name);
  const preset = presetForName(clientName);
  const avatar = preset ? `preset:${preset}` : "initial";

  const minted = ctx.store.transaction(() => {
    const consumed = ctx.store.db.prepare("UPDATE oauth_codes SET used=1 WHERE code_hash=? AND used=0").run(codeHash);
    if (Number(consumed.changes) !== 1) return false;
    ctx.store.db.prepare(
      "INSERT INTO tokens(id,hash,user_id,name,display_name,avatar,access,created_at,last_used_at,embed) VALUES(?,?,?,?,?,?,?,?,NULL,0)",
    ).run(tokenId, hash(accessToken), String(row.user_id), clientName, null, avatar, String(row.access), new Date(now).toISOString());
    ctx.store.db.prepare(
      "INSERT INTO oauth_grants(token_id,client_id,refresh_hash,scope,resource,access_expires,refresh_expires) VALUES(?,?,?,?,?,?,?)",
    ).run(tokenId, String(row.client_id), hash(refreshToken), String(row.scope), rowResource, now + ACCESS_TTL_MS, now + REFRESH_TTL_MS);
    ctx.store.db.prepare("UPDATE oauth_codes SET token_id=? WHERE code_hash=?").run(tokenId, codeHash);
    return true;
  });

  if (!minted) return sendOAuthError(res, 400, "invalid_grant", "授权码已被使用。");
  res.json(buildTokenResponse(accessToken, refreshToken, String(row.scope)));
}

function exchangeRefreshToken(
  store: Store,
  res: Response,
  body: Record<string, unknown>,
  clientId: string,
): void {
  const refreshToken = typeof body.refresh_token === "string" ? body.refresh_token : "";
  if (!refreshToken) return sendOAuthError(res, 400, "invalid_request", "缺少 refresh_token。");

  const grant = store.one(
    `SELECT g.*, t.user_id, t.access FROM oauth_grants g
     JOIN tokens t ON t.id = g.token_id
     WHERE g.refresh_hash=?`,
    hash(refreshToken),
  );
  if (!grant) return sendOAuthError(res, 400, "invalid_grant", "刷新令牌无效或已撤销。");
  if (store.isUserDisabled(String(grant.user_id))) return sendOAuthError(res, 403, "invalid_grant", "此账号已被管理员停用。");
  if (Number(grant.refresh_expires) <= Date.now()) return sendOAuthError(res, 400, "invalid_grant", "刷新令牌已过期。");
  if (String(grant.client_id) !== clientId) return sendOAuthError(res, 400, "invalid_grant", "刷新令牌不属于该客户端。");

  const now = Date.now();
  const nextAccess = `notes_mcp_${secret()}`;
  const nextRefresh = `notes_rt_${secret()}`;
  const tokenId = String(grant.token_id);

  store.transaction(() => {
    store.db.prepare("UPDATE tokens SET hash=? WHERE id=?").run(hash(nextAccess), tokenId);
    store.db.prepare(
      "UPDATE oauth_grants SET refresh_hash=?, access_expires=?, refresh_expires=? WHERE token_id=?",
    ).run(hash(nextRefresh), now + ACCESS_TTL_MS, now + REFRESH_TTL_MS, tokenId);
  });

  res.json(buildTokenResponse(nextAccess, nextRefresh, String(grant.scope)));
}

async function handleTokenRequest(ctx: OAuthContext, req: Request, res: Response): Promise<void> {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Pragma", "no-cache");

  if (!ctx.tokenLimiter.hit(clientIpFromRequest(req))) {
    return sendOAuthError(res, 429, "too_many_requests", "令牌请求过于频繁，请稍后再试。");
  }

  const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
  const grantType = typeof body.grant_type === "string" ? body.grant_type : "";
  const creds = extractClientCredentials(req, body);
  if (creds.conflict) return sendOAuthError(res, 400, "invalid_request", "客户端标识不一致。");
  if (!creds.clientId) return sendOAuthError(res, 400, "invalid_request", "缺少 client_id。");

  const client = await ctx.resolveClient(creds.clientId);
  if (!client) return sendOAuthError(res, 401, "invalid_client", "无效的客户端。");
  if (!verifyClientSecret(client, creds.clientSecret, creds.usedBasic)) {
    return sendOAuthError(res, 401, "invalid_client", "客户端凭据校验失败。");
  }

  if (grantType === "authorization_code") {
    exchangeAuthorizationCode(ctx, req, res, body, creds.clientId);
    return;
  }
  if (grantType === "refresh_token") {
    exchangeRefreshToken(ctx.store, res, body, creds.clientId);
    return;
  }
  sendOAuthError(res, 400, "unsupported_grant_type", "不支持的 grant_type。");
}

function handleRevokeRequest(store: Store, req: Request, res: Response): void {
  const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
  const token = typeof body.token === "string" ? body.token : "";
  if (token) {
    const tokenHash = hash(token);
    const byAccess = store.one("SELECT id FROM tokens WHERE hash=?", tokenHash);
    const byRefresh = byAccess ? undefined : store.one("SELECT token_id AS id FROM oauth_grants WHERE refresh_hash=?", tokenHash);
    const targetId = byAccess?.id ?? byRefresh?.id;
    if (targetId) revokeTokenById(store, String(targetId));
  }
  res.status(200).json({});
}

function denyMcpAuth(
  res: Response,
  metadataUrl: string,
  err?: string,
  headerDescription?: string,
  bodyMessage?: string,
): null {
  const parts = [`Bearer resource_metadata="${metadataUrl}"`, 'scope="mcp:read mcp:write"'];
  if (err) parts.push(`error="${err}"`);
  if (headerDescription) parts.push(`error_description="${headerDescription.replace(/"/g, "'")}"`);
  res.setHeader("WWW-Authenticate", parts.join(", "));
  res.status(401).json({ error: bodyMessage ?? "需要 Bearer 令牌访问 MCP。", code: "unauthorized" });
  return null;
}

function createMcpAuthenticator(
  options: McpOAuthOptions,
  publicOrigin: (req: Request) => string,
): (req: Request, res: Response) => Actor | null {
  const { store } = options;
  return (req: Request, res: Response): Actor | null => {
    const origin = publicOrigin(req);
    const metadataUrl = `${origin}/.well-known/oauth-protected-resource/mcp`;
    const bearer = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? "")?.[1]?.trim();
    if (!bearer) return denyMcpAuth(res, metadataUrl);

    const delegated = options.resolveDelegatedToken?.(bearer);
    if (delegated) {
      options.onAgentActivity?.(delegated.user.id);
      return delegated;
    }

    const row = store.one("SELECT * FROM tokens WHERE hash=?", hash(bearer)) as Row | undefined;
    if (!row) return denyMcpAuth(res, metadataUrl, "invalid_token", "Invalid or revoked token", "令牌无效或已撤销。");

    const tokenId = String(row.id);
    const grant = store.one("SELECT * FROM oauth_grants WHERE token_id=?", tokenId);
    if (grant) {
      if (Number(grant.access_expires) <= Date.now()) {
        return denyMcpAuth(res, metadataUrl, "invalid_token", "Access token expired", "访问令牌已过期。");
      }
      if (grant.resource && !matchesMcpResource(normalizeResource(String(grant.resource)), origin)) {
        return denyMcpAuth(res, metadataUrl, "invalid_token", "Token resource mismatch", "令牌资源范围不匹配。");
      }
    }

    const user = store.userById(String(row.user_id));
    if (!user) return denyMcpAuth(res, metadataUrl, "invalid_token", "Account not found", "账号不存在。");
    if (store.isUserDisabled(user.id)) return denyMcpAuth(res, metadataUrl, "invalid_token", "Account disabled", "此账号已被管理员停用。");

    store.db.prepare("UPDATE tokens SET last_used_at=? WHERE id=?").run(new Date().toISOString(), tokenId);
    options.onAgentActivity?.(user.id);
    const avatar = String(row.avatar ?? "initial");
    return {
      user,
      tokenId,
      tokenAccess: row.access as "read" | "write",
      tokenAllowedScopes: parseAllowedScopes(row.allowed_scopes),
      displayName: row.display_name == null ? String(row.name) : String(row.display_name),
      avatar: tokenAvatarUrl(tokenId, avatar) ?? avatar,
    };
  };
}

export function attachMcpOAuth(app: Express, options: McpOAuthOptions) {
  const { store, sessionUser, publicUrl, cimdFetcher } = options;
  const publicOrigin = (req: Request): string => resolvePublicOrigin(req, publicUrl);
  const ctx: OAuthContext = {
    store,
    sessionUser,
    publicOrigin,
    resolveClient: createClientResolver(store, cimdFetcher),
    dcrLimiter: new BoundedRateLimiter({ windowMs: OAUTH_RATE_WINDOW_MS, max: DCR_PER_IP }),
    authorizeLimiter: new BoundedRateLimiter({ windowMs: OAUTH_RATE_WINDOW_MS, max: OAUTH_AUTHORIZE_PER_IP }),
    tokenLimiter: new BoundedRateLimiter({ windowMs: OAUTH_RATE_WINDOW_MS, max: OAUTH_TOKEN_PER_IP }),
  };

  // CORS + no-store for OAuth & MCP endpoints
  app.use(["/.well-known", "/oauth", "/mcp"], (req, res, next) => {
    setCorsHeaders(res);
    if (req.path !== "/" && !req.path.startsWith("/.well-known")) {
      res.setHeader("Cache-Control", "no-store");
    }
    if (req.method === "OPTIONS") {
      res.status(204).end();
      return;
    }
    next();
  });

  // RFC 9728 Protected Resource Metadata
  const sendProtectedResource = (req: Request, res: Response) => {
    const origin = publicOrigin(req);
    res.json({
      resource: `${origin}/mcp`,
      authorization_servers: [origin],
      bearer_methods_supported: ["header"],
      scopes_supported: ["mcp:read", "mcp:write"],
      resource_name: "小黑笔记 (HeiNote)",
    });
  };
  app.get("/.well-known/oauth-protected-resource", sendProtectedResource);
  app.get("/.well-known/oauth-protected-resource/mcp", sendProtectedResource);

  // RFC 8414 Authorization Server Metadata (and OIDC Discovery alias)
  const sendAuthServerMetadata = (req: Request, res: Response) => {
    const origin = publicOrigin(req);
    res.json({
      issuer: origin,
      authorization_endpoint: `${origin}/oauth/authorize`,
      token_endpoint: `${origin}/oauth/token`,
      registration_endpoint: `${origin}/oauth/register`,
      revocation_endpoint: `${origin}/oauth/revoke`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
      code_challenge_methods_supported: ["S256"],
      scopes_supported: ["mcp:read", "mcp:write"],
      client_id_metadata_document_supported: true,
    });
  };
  app.get("/.well-known/oauth-authorization-server", sendAuthServerMetadata);
  app.get("/.well-known/openid-configuration", sendAuthServerMetadata);

  const oauthBodyParser = express.urlencoded({ extended: false, limit: "64kb" });
  app.post("/oauth/register", (req, res) => registerOAuthClient(store, ctx.dcrLimiter, req, res));
  app.get("/oauth/authorize", async (req, res) => handleAuthorize(ctx, req, res));
  app.get("/api/oauth/requests/:id", (req, res) => handleGetAuthRequest(ctx, req, res));
  app.post("/api/oauth/requests/:id/decision", (req, res) => handleAuthDecision(ctx, req, res));
  app.post("/oauth/token", oauthBodyParser, async (req, res) => handleTokenRequest(ctx, req, res));
  app.post("/oauth/revoke", oauthBodyParser, (req, res) => handleRevokeRequest(store, req, res));

  const isOAuthToken = (tokenId: string): boolean =>
    Boolean(store.one("SELECT 1 FROM oauth_grants WHERE token_id=?", tokenId));
  const authenticateMcp = createMcpAuthenticator(options, publicOrigin);

  return { authenticateMcp, isOAuthToken, publicOrigin };
}
