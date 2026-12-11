import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Express, Request, Response } from "express";
import { z } from "zod";
import { prepareAvatarAsset } from "./avatars.ts";
import type { LoginMethod } from "./desktop-auth.ts";
import { BoundedRateLimiter, clientIpFromRequest } from "./rate-limit.ts";
import { fail, hash, id, secret, type Store, type User } from "./store.ts";

/** ITEM-86: Cross-instance "Browser Messenger" Ed25519 identity handoff.
 *
 *  Zero server-to-server HTTP calls: the user's browser carries a short-lived,
 *  Ed25519-signed assertion from Instance A (even on localhost/LAN) back to
 *  Instance B via URL fragment, and Instance B verifies the signature offline
 *  against the embedded public key plus a single-use browser-bound nonce. */

const FLOW_TTL_MS = 10 * 60 * 1000;
const ASSERTION_TTL_MS = 2 * 60 * 1000;
const CLOCK_SKEW_MS = 30 * 1000;
const MAX_FLOWS = 1000;
const MAX_ASSERTION_AVATAR_BYTES = 32 * 1024;
const PEER_BROWSER_COOKIE = "notes_peer_browser";
const AVATAR_DATA_RE = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/;

export interface PeerAuthContext {
  store: Store;
  publicUrl?: string;
  secure: boolean;
  session(req: Request): { user: User | undefined; key: string | undefined };
  establish(req: Request, res: Response, userId: string, method?: LoginMethod): void;
  registrationAllowed(): boolean;
  now?: () => number;
}

interface PendingPeerFlow {
  browserHash: string;
  aud: string;
  peerOrigin: string;
  authRequest?: string;
  oauthRequest?: string;
  shareJoin?: string;
  expires: number;
}

interface PeerAssertionPayload {
  v: 1;
  pub: string;
  iss: string;
  aud: string;
  nonce: string;
  iat: number;
  exp: number;
  profile: {
    handle: string;
    displayName: string;
    avatarData?: string;
  };
}

const startSchema = z.object({
  peerUrl: z.string().trim().min(1).max(512),
  authRequest: z.string().regex(/^[\w-]{8,40}$/).optional(),
  oauthRequest: z.string().regex(/^[\w-]{8,64}$/).optional(),
  shareJoin: z.string().regex(/^[A-Za-z0-9_-]{8,128}$/).optional(),
}).strict();

const signSchema = z.object({
  aud: z.string().trim().min(1).max(512),
  nonce: z.string().trim().min(16).max(256),
  returnTo: z.string().trim().min(1).max(1024),
}).strict();

const completeSchema = z.object({
  assertion: z.string().trim().min(32).max(120_000),
}).strict();

const payloadSchema = z.object({
  v: z.literal(1),
  pub: z.string().min(16).max(256),
  iss: z.string().min(1).max(512),
  aud: z.string().min(1).max(512),
  nonce: z.string().min(16).max(256),
  iat: z.number().finite(),
  exp: z.number().finite(),
  profile: z.object({
    handle: z.string().trim().min(1).max(64),
    displayName: z.string().trim().min(1).max(100),
    avatarData: z.string().max(70_000).optional(),
  }).strict(),
}).strict();

const cookieValue = (req: Request): string | undefined =>
  /(?:^|;\s*)notes_peer_browser=([A-Za-z0-9_-]{20,128})(?:;|$)/.exec(req.headers.cookie ?? "")?.[1];

export function parseHttpOrigin(raw: string, label: string): string {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    fail(400, `${label} 必须是完整的 http:// 或 https:// 地址。`, "bad_request");
  }
  if (!["http:", "https:"].includes(u.protocol) || u.username || u.password) {
    fail(400, `${label} 仅支持 http:// 或 https:// 地址，不能包含账号密码。`, "bad_request");
  }
  return u.origin;
}

function sanitizeHandle(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, "_")
    .replace(/^[^a-z0-9]+/, "")
    .slice(0, 32);
  if (cleaned.length >= 2) return cleaned;
  return `user_${id().slice(0, 6)}`;
}

function pickAvailableHandle(store: Store, preferred: string): string {
  const base = sanitizeHandle(preferred);
  if (!store.one("SELECT 1 FROM users WHERE handle=?", base)) return base;
  for (let suffix = 2; suffix < 1000; suffix++) {
    const candidate = `${base.slice(0, 35)}_${suffix}`;
    if (!store.one("SELECT 1 FROM users WHERE handle=?", candidate)) return candidate;
  }
  return `user_${id().slice(0, 10)}`;
}

function ensureUserIdentityKey(store: Store, userId: string): { publicKey: string; privateKey: string } {
  const existing = store.one("SELECT public_key, private_key FROM user_identity_keys WHERE user_id=?", userId);
  if (existing?.public_key && existing?.private_key) {
    return { publicKey: String(existing.public_key), privateKey: String(existing.private_key) };
  }
  const pair = generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "der" },
    privateKeyEncoding: { type: "pkcs8", format: "der" },
  });
  const publicKey = (pair.publicKey as Buffer).toString("base64url");
  const privateKey = (pair.privateKey as Buffer).toString("base64url");
  store.db.prepare(
    "INSERT OR IGNORE INTO user_identity_keys(user_id, public_key, private_key, created_at) VALUES(?,?,?,?)",
  ).run(userId, publicKey, privateKey, new Date().toISOString());
  const stored = store.one("SELECT public_key, private_key FROM user_identity_keys WHERE user_id=?", userId)!;
  return { publicKey: String(stored.public_key), privateKey: String(stored.private_key) };
}

function readCompactUserAvatarData(store: Store, userId: string): string | undefined {
  const row = store.one("SELECT path FROM avatars WHERE user_id=?", userId);
  if (!row?.path) return undefined;
  const path = String(row.path);
  const meta = store.files.stat(`avatar:${userId}`, path);
  if (!meta || meta.size <= 0 || meta.size > MAX_ASSERTION_AVATAR_BYTES) return undefined;
  let bytes: Buffer;
  try {
    bytes = readFileSync(meta.location);
  } catch {
    return undefined;
  }
  if (!bytes.length || bytes.length > MAX_ASSERTION_AVATAR_BYTES) return undefined;
  const contentType = meta.type || (path.endsWith(".webp") ? "image/webp" : path.endsWith(".png") ? "image/png" : "image/jpeg");
  if (!["image/webp", "image/png", "image/jpeg"].includes(contentType)) return undefined;
  return `data:${contentType};base64,${bytes.toString("base64")}`;
}

async function decodeAndPrepareAssertionAvatar(raw: string | undefined) {
  if (!raw) return null;
  const match = AVATAR_DATA_RE.exec(raw.trim());
  if (!match) return null;
  const contentType = match[1]!;
  const bytes = Buffer.from(match[2]!, "base64");
  if (!bytes.length || bytes.length > MAX_ASSERTION_AVATAR_BYTES) return null;
  try {
    return await prepareAvatarAsset(bytes, contentType);
  } catch {
    return null;
  }
}

export function verifyPeerAssertion(
  rawAssertion: string,
  expectedAud: string,
  ts: number,
): { payload: PeerAssertionPayload; pubKeyHash: string } {
  const parts = rawAssertion.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    fail(400, "身份凭证格式无效。", "invalid_assertion");
  }
  const [payloadB64, sigB64] = parts;

  let rawPayload: unknown;
  try {
    rawPayload = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
  } catch {
    fail(400, "身份凭证无法解析。", "invalid_assertion");
  }
  const payloadResult = payloadSchema.safeParse(rawPayload);
  if (!payloadResult.success) {
    fail(400, "身份凭证字段不完整。", "invalid_assertion");
  }
  const payload = payloadResult.data;

  if (payload.exp <= ts) fail(400, "身份凭证已过期，请重新发起跨实例操作。", "expired");
  if (payload.iat > ts + CLOCK_SKEW_MS) fail(400, "身份凭证签发时间异常。", "invalid_assertion");
  if (payload.aud !== expectedAud) {
    fail(403, "身份凭证目标站点不匹配。", "audience_mismatch");
  }

  let verified = false;
  try {
    const pubKeyObj = createPublicKey({
      key: Buffer.from(payload.pub, "base64url"),
      format: "der",
      type: "spki",
    });
    if (pubKeyObj.asymmetricKeyType === "ed25519") {
      verified = verify(null, Buffer.from(payloadB64, "ascii"), pubKeyObj, Buffer.from(sigB64, "base64url"));
    }
  } catch {
    verified = false;
  }
  if (!verified) {
    fail(403, "身份签名校验失败。", "invalid_signature");
  }
  return { payload, pubKeyHash: hash(payload.pub) };
}

export async function upsertPeerUser(
  store: Store,
  options: {
    payload: PeerAssertionPayload;
    pubKeyHash: string;
    ts: number;
    allowProvision: boolean;
    denyProvisionMessage?: string;
  },
): Promise<{ userId: string; user: User; created: boolean }> {
  const { payload, pubKeyHash, ts, allowProvision, denyProvisionMessage } = options;
  const preparedAvatar = await decodeAndPrepareAssertionAvatar(payload.profile.avatarData);
  const nowIso = new Date(ts).toISOString();

  let userId: string;
  let created = false;
  const existing = store.one("SELECT user_id FROM peer_identities WHERE public_key_hash=?", pubKeyHash);
  if (existing?.user_id) {
    userId = String(existing.user_id);
    if (store.isUserDisabled(userId)) {
      fail(403, "此账号已被管理员停用。", "account_disabled");
    }
    store.transaction(() => {
      store.db.prepare("UPDATE users SET display_name=? WHERE id=?")
        .run(payload.profile.displayName, userId);
      store.db.prepare(
        "UPDATE peer_identities SET issuer_origin=?, remote_handle=?, last_login_at=? WHERE public_key_hash=?",
      ).run(payload.iss, payload.profile.handle, nowIso, pubKeyHash);
      if (preparedAvatar) {
        store.avatars.put(userId, preparedAvatar.bytes, { ext: preparedAvatar.ext, contentType: preparedAvatar.contentType });
      }
    });
  } else {
    if (!allowProvision) {
      fail(403, denyProvisionMessage ?? "当前站点暂未开放公开注册，请通过协作者分享链接加入。", "registration_closed");
    }
    created = true;
    userId = id();
    const firstUser = !store.one("SELECT id FROM users LIMIT 1");
    const assignedHandle = pickAvailableHandle(store, payload.profile.handle);
    store.transaction(() => {
      store.db.prepare(
        "INSERT INTO users(id, handle, display_name, password, site_role, created_at) VALUES(?,?,?,?,?,?)",
      ).run(userId, assignedHandle, payload.profile.displayName, "", firstUser ? "admin" : "user", nowIso);
      store.db.prepare(
        `INSERT INTO peer_identities(public_key_hash, public_key, user_id, issuer_origin, remote_handle, created_at, last_login_at)
         VALUES(?,?,?,?,?,?,?)`,
      ).run(pubKeyHash, payload.pub, userId, payload.iss, payload.profile.handle, nowIso, nowIso);
      if (preparedAvatar) {
        store.avatars.put(userId, preparedAvatar.bytes, { ext: preparedAvatar.ext, contentType: preparedAvatar.contentType });
      }
    });
  }
  const user = store.userById(userId)!;
  return { userId, user, created };
}

export function attachPeerAuth(app: Express, ctx: PeerAuthContext): void {
  const { store } = ctx;
  const now = ctx.now ?? Date.now;
  const flows = new Map<string, PendingPeerFlow>();

  const selfOrigin = (req: Request): string =>
    ctx.publicUrl ? new URL(ctx.publicUrl).origin : `${req.protocol}://${req.get("host")}`;

  const requireBrowserUser = (req: Request): User => {
    if (req.headers.authorization) fail(403, "跨实例身份签发仅支持浏览器会话。", "forbidden");
    const user = ctx.session(req).user;
    if (!user) fail(401, "请先登录你的小黑笔记实例。", "unauthorized");
    return user;
  };

  const pruneFlows = () => {
    const ts = now();
    for (const [k, flow] of flows) {
      if (flow.expires <= ts) flows.delete(k);
    }
  };

  /** Instance A: read (and lazily initialize) current user's Ed25519 identity fingerprint. */
  app.get("/api/auth/peer/identity", (req, res) => {
    const user = requireBrowserUser(req);
    const key = ensureUserIdentityKey(store, user.id);
    res.json({
      publicKeyHash: hash(key.publicKey),
      handle: user.handle,
      displayName: user.displayName,
      avatarUrl: user.avatarUrl ?? null,
      origin: selfOrigin(req),
    });
  });

  const peerStartLimiter = new BoundedRateLimiter({ windowMs: FLOW_TTL_MS, max: 30 });
  const peerCompleteLimiter = new BoundedRateLimiter({ windowMs: FLOW_TTL_MS, max: 30 });

  /** Instance B: start a cross-instance login flow by issuing a browser-bound
   *  one-time nonce and returning the redirect URL to Instance A. */
  app.post("/api/auth/peer/start", (req, res) => {
    peerStartLimiter.consume(clientIpFromRequest(req), "跨实例登录请求过于频繁，请稍后重试。");
    const parsed = startSchema.safeParse(req.body ?? {});
    if (!parsed.success) fail(400, parsed.error.issues[0]?.message ?? "请求参数无效。", "bad_request");
    const input = parsed.data;
    const peerOrigin = parseHttpOrigin(input.peerUrl, "小黑笔记实例地址");
    const aud = selfOrigin(req);
    if (peerOrigin === aud) {
      fail(400, "不能填入当前站点自身地址，请填写你的另一个小黑笔记实例地址。", "same_origin");
    }

    pruneFlows();
    if (flows.size >= MAX_FLOWS) fail(429, "跨实例登录请求过多，请稍后重试。", "rate_limited");

    const browser = cookieValue(req) ?? secret();
    const nonce = secret();
    flows.set(hash(nonce), {
      browserHash: hash(browser),
      aud,
      peerOrigin,
      authRequest: input.authRequest,
      oauthRequest: input.oauthRequest,
      shareJoin: input.shareJoin,
      expires: now() + FLOW_TTL_MS,
    });

    res.cookie(PEER_BROWSER_COOKIE, browser, {
      httpOnly: true,
      sameSite: "lax",
      secure: ctx.secure,
      maxAge: FLOW_TTL_MS,
      path: "/api/auth/peer",
    });

    const returnTo = `${aud}/?peer_callback=1`;
    const redirect = new URL(peerOrigin);
    redirect.searchParams.set("peer_handoff", "1");
    redirect.searchParams.set("aud", aud);
    redirect.searchParams.set("nonce", nonce);
    redirect.searchParams.set("return_to", returnTo);
    res.json({
      redirectUrl: redirect.toString(),
      peerOrigin,
      aud,
    });
  });

  /** Instance A: after the user clicks explicit approval on Instance A, sign a
   *  short-lived Ed25519 assertion carrying their public key and profile. */
  app.post("/api/auth/peer/sign", (req, res) => {
    const user = requireBrowserUser(req);
    const parsed = signSchema.safeParse(req.body ?? {});
    if (!parsed.success) fail(400, parsed.error.issues[0]?.message ?? "签发参数无效。", "bad_request");
    const input = parsed.data;

    const aud = parseHttpOrigin(input.aud, "目标实例地址");
    let returnUrl: URL;
    try {
      returnUrl = new URL(input.returnTo);
    } catch {
      fail(400, "回调地址无效。", "bad_request");
    }
    if (!["http:", "https:"].includes(returnUrl.protocol) || returnUrl.origin !== aud) {
      fail(400, "回调地址与目标实例域名不一致。", "bad_request");
    }

    const key = ensureUserIdentityKey(store, user.id);
    const ts = now();
    const avatarData = readCompactUserAvatarData(store, user.id);
    const payload: PeerAssertionPayload = {
      v: 1,
      pub: key.publicKey,
      iss: selfOrigin(req),
      aud,
      nonce: input.nonce,
      iat: ts,
      exp: ts + ASSERTION_TTL_MS,
      profile: {
        handle: user.handle,
        displayName: user.displayName,
        ...(avatarData ? { avatarData } : {}),
      },
    };
    const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
    const privateKeyObj = createPrivateKey({
      key: Buffer.from(key.privateKey, "base64url"),
      format: "der",
      type: "pkcs8",
    });
    const sigB64 = sign(null, Buffer.from(payloadB64, "ascii"), privateKeyObj).toString("base64url");
    const assertion = `${payloadB64}.${sigB64}`;

    returnUrl.hash = `assertion=${assertion}`;
    res.json({
      assertion,
      redirectUrl: returnUrl.toString(),
      aud,
    });
  });

  /** Instance B: verify the Ed25519 assertion completely offline against its
   *  embedded public key + single-use browser-bound nonce, then log in or
   *  auto-provision the account according to B's registration/share policy. */
  app.post("/api/auth/peer/complete", async (req, res) => {
    peerCompleteLimiter.consume(clientIpFromRequest(req), "跨实例登录请求过于频繁，请稍后重试。");
    const parsed = completeSchema.safeParse(req.body ?? {});
    if (!parsed.success) fail(400, "身份凭证格式无效。", "bad_request");

    const ts = now();
    const expectedAud = selfOrigin(req);
    const { payload, pubKeyHash } = verifyPeerAssertion(parsed.data.assertion, expectedAud, ts);

    const browser = cookieValue(req);
    const flowKey = hash(payload.nonce);
    const flow = flows.get(flowKey);
    if (!flow || !browser || flow.browserHash !== hash(browser)) {
      fail(403, "跨实例登录会话已失效或浏览器不匹配，请重新发起。", "invalid_request");
    }
    // Single-use synchronous consumption prevents replay.
    flows.delete(flowKey);
    if (flow.expires <= ts || flow.aud !== expectedAud) {
      fail(400, "跨实例登录请求已过期，请重新发起。", "expired");
    }

    // ITEM-86 confirmed policy: when public registration is closed, only
    // allow auto-provisioning if arriving through a valid share link.
    let shareAllowsProvision = false;
    if (flow.shareJoin) {
      const share = store.one(
        "SELECT allow_join, chat_mode FROM shares WHERE token=?",
        flow.shareJoin,
      );
      if (share && (Number(share.allow_join ?? 0) === 1 || String(share.chat_mode ?? "open") === "open")) {
        shareAllowsProvision = true;
      }
    }
    const { userId, user, created } = await upsertPeerUser(store, {
      payload,
      pubKeyHash,
      ts,
      allowProvision: ctx.registrationAllowed() || shareAllowsProvision,
    });

    ctx.establish(req, res, userId, "peer");
    res.clearCookie(PEER_BROWSER_COOKIE, { path: "/api/auth/peer" });
    const redirectTo = flow.shareJoin
      ? `/s/${encodeURIComponent(flow.shareJoin)}?join=1`
      : flow.authRequest
        ? `/?auth_request=${encodeURIComponent(flow.authRequest)}`
        : flow.oauthRequest
          ? `/?oauth_request=${encodeURIComponent(flow.oauthRequest)}`
          : "/";

    res.json({
      user,
      created,
      redirectTo,
      issuerOrigin: payload.iss,
    });
  });
}
