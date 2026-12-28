import { timingSafeEqual } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { Request, Response } from "express";
import { z } from "zod";
import { hash, secret, type Store } from "./store.ts";
import { BoundedRateLimiter, clientIpFromRequest, readTextWithLimit } from "./rate-limit.ts";

export const OAUTH_RATE_WINDOW_MS = 10 * 60_000;
export const DCR_PER_IP = 60;
const MAX_CLIENTS = 2000;
const CIMD_TIMEOUT_MS = 5000;
const CIMD_MAX_BYTES = 64 * 1024;
const CIMD_CACHE_TTL_MS = 5 * 60_000;
const CIMD_CACHE_MAX_ENTRIES = 500;

export type OAuthClientRecord = {
  id: string;
  name: string;
  redirectUris: string[];
  tokenEndpointAuthMethod: "none" | "client_secret_post" | "client_secret_basic";
  secretHash: string | null;
};

export type CimdFetcher = (url: string) => Promise<unknown>;

export type ExtractedClientCredentials = {
  conflict: boolean;
  clientId: string;
  clientSecret: string | undefined;
  usedBasic: boolean;
};

const registerSchema = z.object({
  client_name: z.string().trim().min(1).max(100).optional(),
  redirect_uris: z.array(z.string().min(1).max(2048)).min(1).max(20),
  token_endpoint_auth_method: z.enum(["none", "client_secret_post", "client_secret_basic"]).default("none"),
  grant_types: z.array(z.string()).optional(),
  response_types: z.array(z.string()).optional(),
  scope: z.string().max(500).optional(),
}).passthrough();

const cimdDocumentSchema = z.object({
  client_id: z.string().min(1).max(2048),
  client_name: z.string().trim().min(1).max(100).optional(),
  redirect_uris: z.array(z.string().min(1).max(2048)).min(1).max(20),
  token_endpoint_auth_method: z.enum(["none", "client_secret_post", "client_secret_basic"]).optional(),
}).passthrough();

const isLoopbackHost = (hostname: string): boolean => {
  const lower = hostname.toLowerCase();
  return lower === "localhost" || lower === "127.0.0.1" || lower === "[::1]" || lower === "::1";
};

export const isValidRedirectUri = (raw: string): boolean => {
  try {
    const parsed = new URL(raw);
    if (parsed.hash) return false;
    if (parsed.protocol === "https:") return true;
    if (parsed.protocol === "http:" && isLoopbackHost(parsed.hostname)) return true;
    return false;
  } catch {
    return false;
  }
};

const isPrivateOrReservedIp = (ip: string): boolean => {
  if (isIP(ip) === 4) {
    const parts = ip.split(".").map(Number);
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
    return false;
  }
  if (isIP(ip) === 6) {
    const lower = ip.toLowerCase();
    if (lower === "::" || lower === "::1") return true;
    if (lower.startsWith("fe80:") || lower.startsWith("fc") || lower.startsWith("fd")) return true;
    if (lower.startsWith("::ffff:")) return isPrivateOrReservedIp(lower.slice(7));
    return false;
  }
  return true;
};

const isSafeCimdUrl = (raw: string): URL | null => {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:") return null;
    if (!parsed.pathname || parsed.pathname === "/") return null;
    if (parsed.username || parsed.password || parsed.hash) return null;
    const host = parsed.hostname.toLowerCase();
    if (!host || host === "localhost" || host.endsWith(".local") || host.endsWith(".internal")) return null;
    if (isIP(host.replace(/^\[|\]$/g, ""))) return null;
    return parsed;
  } catch {
    return null;
  }
};

export const safeHexEqual = (a: string, b: string): boolean => {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
};

const defaultCimdFetch: CimdFetcher = async (targetUrl: string) => {
  const parsed = new URL(targetUrl);
  const records = await lookup(parsed.hostname, { all: true });
  if (!records.length || records.some((entry) => isPrivateOrReservedIp(entry.address))) {
    throw new Error("CIMD 目标地址解析为受限网络地址。");
  }
  const response = await fetch(targetUrl, {
    method: "GET",
    redirect: "error",
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(CIMD_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error("无法获取客户端元数据文档。");
  const contentLength = Number(response.headers.get("content-length") ?? "0");
  if (contentLength > CIMD_MAX_BYTES) throw new Error("客户端元数据文档过大。");
  const text = await readTextWithLimit(response, CIMD_MAX_BYTES, { throwOnExceed: true });
  if (Buffer.byteLength(text, "utf8") > CIMD_MAX_BYTES) throw new Error("客户端元数据文档过大。");
  return JSON.parse(text) as unknown;
};

function evictCimdCache(
  cache: Map<string, { client: OAuthClientRecord; expiresAt: number }>,
  nowTs: number,
): void {
  if (cache.size < CIMD_CACHE_MAX_ENTRIES) return;
  for (const [key, entry] of cache) {
    if (entry.expiresAt <= nowTs) cache.delete(key);
  }
  while (cache.size >= CIMD_CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

export function createClientResolver(
  store: Store,
  cimdFetcher?: CimdFetcher,
): (clientId: string) => Promise<OAuthClientRecord | null> {
  const cimdCache = new Map<string, { client: OAuthClientRecord; expiresAt: number }>();
  const fetchCimd = cimdFetcher ?? defaultCimdFetch;

  return async (clientId: string): Promise<OAuthClientRecord | null> => {
    if (!clientId) return null;
    const row = store.one("SELECT * FROM oauth_clients WHERE id=?", clientId);
    if (row) {
      return {
        id: String(row.id),
        name: String(row.name),
        redirectUris: JSON.parse(String(row.redirect_uris)) as string[],
        tokenEndpointAuthMethod: String(row.token_endpoint_auth_method) as OAuthClientRecord["tokenEndpointAuthMethod"],
        secretHash: row.secret_hash == null ? null : String(row.secret_hash),
      };
    }

    const cimdUrl = isSafeCimdUrl(clientId);
    if (!cimdUrl) return null;
    const cached = cimdCache.get(clientId);
    if (cached && cached.expiresAt > Date.now()) return cached.client;

    try {
      const raw = await fetchCimd(cimdUrl.toString());
      const doc = cimdDocumentSchema.parse(raw);
      if (doc.client_id !== clientId) return null;
      if (doc.redirect_uris.some((uri) => !isValidRedirectUri(uri))) return null;
      const client: OAuthClientRecord = {
        id: clientId,
        name: doc.client_name ?? cimdUrl.hostname,
        redirectUris: doc.redirect_uris,
        tokenEndpointAuthMethod: "none",
        secretHash: null,
      };
      const nowTs = Date.now();
      evictCimdCache(cimdCache, nowTs);
      cimdCache.set(clientId, { client, expiresAt: nowTs + CIMD_CACHE_TTL_MS });
      return client;
    } catch {
      return null;
    }
  };
}

export function registerOAuthClient(
  store: Store,
  dcrLimiter: BoundedRateLimiter,
  req: Request,
  res: Response,
): void {
  const ip = clientIpFromRequest(req);
  const now = Date.now();
  if (!dcrLimiter.allowed(ip, now)) {
    res.status(429).json({ error: "too_many_requests", error_description: "注册请求过于频繁，请稍后再试。" });
    return;
  }
  const parsed = registerSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "invalid_client_metadata", error_description: parsed.error.issues[0]?.message ?? "客户端元数据无效。" });
    return;
  }
  const input = parsed.data;
  if (input.redirect_uris.some((uri) => !isValidRedirectUri(uri))) {
    res.status(400).json({ error: "invalid_redirect_uri", error_description: "回调地址必须为 HTTPS 或本机回环 HTTP，且不能包含片段 #。" });
    return;
  }
  const totalClients = Number(store.one("SELECT COUNT(*) AS n FROM oauth_clients")?.n ?? 0);
  if (totalClients >= MAX_CLIENTS) {
    res.status(429).json({ error: "too_many_requests", error_description: "已注册客户端数量达到上限。" });
    return;
  }
  dcrLimiter.record(ip, now);

  const clientId = `mcp_${secret().slice(0, 18)}`;
  const clientName = input.client_name ?? new URL(input.redirect_uris[0]).hostname;
  const authMethod = input.token_endpoint_auth_method;
  const clientSecret = authMethod === "none" ? undefined : `mcp_sec_${secret()}`;
  const issuedAt = Math.floor(now / 1000);

  store.db.prepare(
    "INSERT INTO oauth_clients(id,name,redirect_uris,token_endpoint_auth_method,secret_hash,created_at) VALUES(?,?,?,?,?,?)",
  ).run(clientId, clientName, JSON.stringify(input.redirect_uris), authMethod, clientSecret ? hash(clientSecret) : null, new Date(now).toISOString());

  res.status(201).json({
    client_id: clientId,
    client_name: clientName,
    redirect_uris: input.redirect_uris,
    token_endpoint_auth_method: authMethod,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    client_id_issued_at: issuedAt,
    ...(clientSecret ? { client_secret: clientSecret, client_secret_expires_at: 0 } : {}),
  });
}

export function extractClientCredentials(req: Request, body: Record<string, unknown>): ExtractedClientCredentials {
  let basicId: string | undefined;
  let basicSecret: string | undefined;
  const auth = req.headers.authorization ?? "";
  const match = /^Basic\s+(.+)$/i.exec(auth);
  if (match) {
    const decoded = Buffer.from(match[1], "base64").toString("utf8");
    const sep = decoded.indexOf(":");
    if (sep >= 0) {
      basicId = decodeURIComponent(decoded.slice(0, sep));
      basicSecret = decodeURIComponent(decoded.slice(sep + 1));
    }
  }
  const bodyId = typeof body.client_id === "string" ? body.client_id : undefined;
  const bodySecret = typeof body.client_secret === "string" ? body.client_secret : undefined;
  if (basicId && bodyId && basicId !== bodyId) {
    return { conflict: true, clientId: "", clientSecret: undefined, usedBasic: true };
  }
  return {
    conflict: false,
    clientId: basicId ?? bodyId ?? "",
    clientSecret: basicSecret ?? bodySecret,
    usedBasic: Boolean(basicId),
  };
}

export function verifyClientSecret(
  client: OAuthClientRecord | null,
  clientSecret: string | undefined,
  usedBasic: boolean,
): boolean {
  if (!client) return true; // CIMD public clients are stored with authMethod='none' when resolved
  if (client.tokenEndpointAuthMethod === "none") return true;
  if (client.tokenEndpointAuthMethod === "client_secret_basic" && !usedBasic) return false;
  if (!client.secretHash || !clientSecret) return false;
  return safeHexEqual(hash(clientSecret), client.secretHash);
}
