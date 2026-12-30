import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import WebSocket from "ws";
import { startServer } from "./helpers/go-server.ts";
import { Browser, type Json, type Reply } from "./helpers/github.ts";

// ITEM-89: Cross-instance remote knowledge base & database mounting, Ed25519
// Browser Messenger mount handshake, Origin-bound CORS, single-space isolation,
// WS + media ticket auth, approval queue, and instant revocation.

type RunningServer = Awaited<ReturnType<typeof startServer>>;
const password = "Correct-horse-battery-2026!";

function status(reply: Reply, expected: number): Json {
  assert.equal(reply.status, expected, JSON.stringify(reply.body));
  return reply.body;
}

async function fixture(t: TestContext, label: string, opts: Parameters<typeof startServer>[0] = {}) {
  const directory = await mkdtemp(join(tmpdir(), `heinote-item89-${label}-`));
  const server: RunningServer = await startServer({
    dataDir: directory,
    port: 0,
    host: "127.0.0.1",
    serveStatic: false,
    ...opts,
  });
  t.after(async () => {
    await server.close();
    const target = resolve(directory);
    assert.equal(dirname(target), resolve(tmpdir()));
    assert.ok(basename(target).startsWith(`heinote-item89-${label}-`));
    await rm(target, { recursive: true, force: true });
  });
  return { server, browser: () => new Browser(() => server.url) };
}

async function register(browser: Browser, handle: string, displayName = handle.toUpperCase()): Promise<Json> {
  status(await browser.request("/api/auth/register", {
    method: "POST",
    body: { handle, displayName, password },
  }), 201);
  return status(await browser.request("/api/session"), 200).user;
}

async function mountFetch(
  baseUrl: string,
  token: string,
  origin: string,
  path: string,
  init: { method?: string; body?: unknown; rawBody?: Uint8Array; contentType?: string } = {},
) {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    Origin: origin,
    "Sec-Fetch-Site": "cross-site",
  };
  let body: BodyInit | undefined;
  if (init.rawBody !== undefined) {
    headers["Content-Type"] = init.contentType ?? "application/octet-stream";
    body = Buffer.from(init.rawBody);
  } else if (init.body !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(init.body);
  }
  const res = await fetch(`${baseUrl}${path}`, {
    method: init.method ?? "GET",
    headers,
    body,
  });
  const text = await res.text();
  let parsed: Json = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
  return { status: res.status, body: parsed, headers: res.headers };
}

async function performMountHandshake(
  browserA: Browser,
  originA: string,
  browserBAnon: Browser,
  linkToken: string,
  note = "",
) {
  const start = status(await browserBAnon.request("/api/mount/start", {
    method: "POST",
    body: { linkToken, peerUrl: originA, note },
  }), 200);
  const redirect = new URL(start.redirectUrl);
  assert.equal(redirect.origin, originA);
  assert.equal(redirect.searchParams.get("peer_handoff"), "1");
  assert.equal(redirect.searchParams.get("mode"), "mount");

  const sign = status(await browserA.request("/api/auth/peer/sign", {
    method: "POST",
    body: {
      aud: redirect.searchParams.get("aud"),
      nonce: redirect.searchParams.get("nonce"),
      returnTo: redirect.searchParams.get("return_to"),
    },
  }), 200);
  const complete = status(await browserBAnon.request("/api/mount/complete", {
    method: "POST",
    body: { assertion: sign.assertion },
  }), 200);
  return complete;
}

test("ITEM-89 AC-01: 团队知识库免审批跨实例挂载、CORS/单空间隔离、附件/WS 共编与即时吊销", async (t) => {
  const instA = await fixture(t, "instA");
  const instB = await fixture(t, "instB");

  const u1A = instA.browser();
  const u2B = instB.browser();
  const u1BAnon = instB.browser();

  await register(u1A, "xiaohong", "小红");
  await register(u2B, "captain", "队长");

  // U2 creates two KBs on B: one shared via mount link, one strictly private.
  const sharedKb = status(await u2B.request("/api/knowledge-bases", {
    method: "POST",
    body: { requestId: randomUUID(), name: "团队研发知识库", description: "共享协作" },
  }), 201);
  const privateKb = status(await u2B.request("/api/knowledge-bases", {
    method: "POST",
    body: { requestId: randomUUID(), name: "队长私密库", description: "仅队长可见" },
  }), 201);

  // U2 enables instant-join cross-instance mount link on sharedKb.
  const linkRes = status(await u2B.request("/api/v1/mount-links", {
    method: "POST",
    body: { spaceId: sharedKb.spaceId, defaultRole: "editor", requireApproval: false },
  }), 201);
  assert.equal(linkRes.link.spaceKind, "knowledge_base");
  assert.equal(linkRes.link.rootPageId, sharedKb.knowledgeBase.homePageId);
  const linkToken = String(linkRes.link.token);

  // Public preview exposes only safe metadata (no page body).
  const preview = status(await u1BAnon.request(`/api/public/mount/${encodeURIComponent(linkToken)}`), 200);
  assert.equal(preview.spaceName, "团队研发知识库");
  assert.equal(preview.requireApproval, false);

  // Browser Messenger Ed25519 mount handshake A <-> B.
  const completed = await performMountHandshake(u1A, instA.server.url, u1BAnon, linkToken);
  assert.equal(completed.status, "granted");
  assert.ok(String(completed.mount.mountToken).startsWith("hm_"));
  assert.ok(String(completed.redirectUrl).startsWith(`${instA.server.url}/?mount_complete=1#grant=`));
  const mountToken = String(completed.mount.mountToken);

  // U1 saves mount pointer on Instance A; Agent metadata API must never leak mountToken.
  const savedOnA = status(await u1A.request("/api/remote-mounts", {
    method: "POST",
    body: {
      remoteOrigin: completed.mount.remoteOrigin,
      remoteSpaceId: completed.mount.remoteSpaceId,
      remoteRootPageId: completed.mount.remoteRootPageId,
      spaceName: completed.mount.spaceName,
      spaceKind: completed.mount.spaceKind,
      remoteRole: completed.mount.remoteRole,
      remoteUserId: completed.mount.remoteUserId,
      mountToken,
      allowAgent: completed.mount.allowAgent,
    },
  }), 201);
  assert.equal(savedOnA.mount.mountToken, mountToken);

  const agentMounts = status(await u1A.request("/api/v1/remote-mounts"), 200);
  assert.equal(agentMounts.mounts.length, 1);
  assert.equal(agentMounts.mounts[0].mountToken, undefined);

  // CORS preflight succeeds for authorized peer origin A, denied for unknown origin.
  const preflightOk = await fetch(`${instB.server.url}/api/records/batch`, {
    method: "OPTIONS",
    headers: {
      Origin: instA.server.url,
      "Access-Control-Request-Method": "POST",
      "Access-Control-Request-Headers": "authorization, content-type",
    },
  });
  assert.equal(preflightOk.status, 204);
  assert.equal(preflightOk.headers.get("access-control-allow-origin"), instA.server.url);

  const evilRes = await mountFetch(instB.server.url, mountToken, "https://evil.example", "/api/mount/bootstrap");
  assert.equal(evilRes.status, 403);
  assert.equal(evilRes.body.code, "origin_mismatch");
  assert.equal(evilRes.headers.get("access-control-allow-origin"), null);

  // Bootstrap from A returns space summary + short-lived WS & media tickets.
  const boot = await mountFetch(instB.server.url, mountToken, instA.server.url, "/api/mount/bootstrap");
  assert.equal(boot.status, 200);
  assert.equal(boot.headers.get("access-control-allow-origin"), instA.server.url);
  assert.equal(boot.body.space.spaceId, sharedKb.spaceId);
  assert.ok(boot.body.wsTicket);
  assert.ok(boot.body.mediaTicket);

  // U1 can read KB pages, upload/download attachments via Bearer & media ticket, and chat.
  const pagesRes = await mountFetch(
    instB.server.url,
    mountToken,
    instA.server.url,
    `/api/records/${encodeURIComponent(sharedKb.spaceId)}/pages?after=0`,
  );
  assert.equal(pagesRes.status, 200);
  assert.ok(pagesRes.body.rows.some((r: Json) => r.id === sharedKb.knowledgeBase.homePageId));

  const filePayload = new TextEncoder().encode("hello cross-instance attachment");
  const putFile = await mountFetch(
    instB.server.url,
    mountToken,
    instA.server.url,
    `/api/files/${encodeURIComponent(sharedKb.spaceId)}?path=notes/demo.txt`,
    { method: "PUT", rawBody: filePayload, contentType: "text/plain" },
  );
  assert.equal(putFile.status, 200);

  const ticketDownload = await fetch(
    `${instB.server.url}/api/files/${encodeURIComponent(sharedKb.spaceId)}?path=notes/demo.txt&mount_ticket=${encodeURIComponent(boot.body.mediaTicket)}`,
    { headers: { Origin: instA.server.url } },
  );
  assert.equal(ticketDownload.status, 200);
  assert.equal(await ticketDownload.text(), "hello cross-instance attachment");

  const chatRes = await mountFetch(
    instB.server.url,
    mountToken,
    instA.server.url,
    `/api/v1/pages/${encodeURIComponent(sharedKb.knowledgeBase.homePageId)}/messages`,
    { method: "POST", body: { body: "小红从 A 实例发来协作消息" } },
  );
  assert.equal(chatRes.status, 201);
  assert.equal(chatRes.body.author.name, "小红");

  // WebSocket with wsTicket & Origin: A receives live document snapshot and rejects wrong origin.
  const wsUrl = `${instB.server.url.replace(/^http/, "ws")}/api/collaboration?mount_ticket=${encodeURIComponent(boot.body.wsTicket)}`;
  const ws = new WebSocket(wsUrl, { headers: { Origin: instA.server.url } });
  const wsDoc = await new Promise<Json>((resolveWs, rejectWs) => {
    const timer = setTimeout(() => rejectWs(new Error("WS snapshot timeout")), 5000);
    ws.on("open", () => {
      ws.send(JSON.stringify({
        type: "subscribe",
        scope: sharedKb.spaceId,
        pageId: sharedKb.knowledgeBase.homePageId,
      }));
    });
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString()) as Json;
      if (msg.type === "document") {
        clearTimeout(timer);
        resolveWs(msg);
      }
    });
    ws.on("error", (err) => { clearTimeout(timer); rejectWs(err); });
  });
  assert.equal(wsDoc.snapshot.pageId, sharedKb.knowledgeBase.homePageId);
  assert.equal(wsDoc.snapshot.canEdit, true);

  // Strict single-space isolation: cannot touch personal space, privateKb, admin, tokens, memos, or mount-links.
  for (const [method, path] of [
    ["GET", "/api/records/personal/pages?after=0"],
    ["GET", `/api/records/${encodeURIComponent(privateKb.spaceId)}/pages?after=0`],
    ["GET", "/api/tokens"],
    ["GET", "/api/admin/overview"],
    ["GET", "/api/v1/memos"],
    ["GET", "/api/v1/todos"],
    ["GET", "/api/v1/mount-links"],
    ["GET", "/api/v1/remote-mounts"],
  ] as const) {
    const blocked = await mountFetch(instB.server.url, mountToken, instA.server.url, path, { method });
    assert.equal(blocked.status, 403, `${method} ${path} should be 403, got ${blocked.status}`);
  }

  // U2 revokes U1's grant -> HTTP immediately returns 401 mount_revoked WITH CORS header, and WS closes.
  const linksNow = status(await u2B.request(`/api/v1/mount-links?space=${encodeURIComponent(sharedKb.spaceId)}`), 200);
  assert.equal(linksNow.grants.length, 1);
  const grantId = String(linksNow.grants[0].id);

  const wsClosed = new Promise<number>((resolveClose) => {
    ws.once("close", (code) => resolveClose(code));
  });
  status(await u2B.request(`/api/mount-links/grants/${encodeURIComponent(grantId)}`, { method: "DELETE" }), 200);
  const closeCode = await wsClosed;
  assert.equal(closeCode, 1008);

  const afterRevoke = await mountFetch(instB.server.url, mountToken, instA.server.url, "/api/mount/bootstrap");
  assert.equal(afterRevoke.status, 401);
  assert.equal(afterRevoke.body.code, "mount_revoked");
  assert.equal(afterRevoke.headers.get("access-control-allow-origin"), instA.server.url);
});

test("ITEM-89 AC-02: 队长个人 Database 自动升格共享、需审批挂载、队员跨实例填表与自助卸载", async (t) => {
  const instA = await fixture(t, "teamA");
  const instB = await fixture(t, "teamB");

  const memberA = instA.browser();
  const captainB = instB.browser();
  const memberBAnon = instB.browser();

  await register(memberA, "member1", "队员小黑");
  await register(captainB, "captain", "队长");

  // Captain creates a personal Database on B.
  const db = status(await captainB.request("/api/v1/databases", {
    method: "POST",
    body: {
      requestId: randomUUID(),
      title: "比赛进度表",
      database: {
        properties: [
          { id: "prop_stage", name: "状态", type: "text" },
        ],
      },
    },
  }), 201);
  const dbId = String(db.id);

  // Captain enables approval-required mount link directly from the personal Database pageId.
  const linkRes = status(await captainB.request("/api/v1/mount-links", {
    method: "POST",
    body: { pageId: dbId, defaultRole: "editor", requireApproval: true },
  }), 201);
  assert.equal(linkRes.promoted, true);
  assert.equal(linkRes.link.spaceKind, "database");
  assert.equal(linkRes.link.rootPageId, dbId);
  const linkToken = String(linkRes.link.token);

  // Member attempts mount -> enters pending approval state (no mount token issued yet).
  const firstAttempt = await performMountHandshake(memberA, instA.server.url, memberBAnon, linkToken, "申请加入比赛表");
  assert.equal(firstAttempt.status, "pending");
  assert.equal(firstAttempt.mount, undefined);

  // Captain inspects pending mount join requests and approves as editor.
  const pendingList = status(await captainB.request("/api/mount-links/join-requests"), 200);
  assert.equal(pendingList.requests.length, 1);
  assert.equal(pendingList.requests[0].requester.displayName, "队员小黑");
  assert.equal(pendingList.requests[0].note, "申请加入比赛表");

  const resolved = status(await captainB.request(`/api/mount-links/join-requests/${encodeURIComponent(pendingList.requests[0].id)}/resolve`, {
    method: "POST",
    body: { decision: "approve", role: "editor" },
  }), 200);
  assert.equal(resolved.status, "approved");

  // Member completes mount handshake -> immediately granted!
  const secondAttempt = await performMountHandshake(memberA, instA.server.url, memberBAnon, linkToken);
  assert.equal(secondAttempt.status, "granted");
  const mountToken = String(secondAttempt.mount.mountToken);

  // Member reads Captain's Database schema & revision and adds a progress row using the mount token.
  const dbInfo = await mountFetch(
    instB.server.url,
    mountToken,
    instA.server.url,
    `/api/v1/databases/${encodeURIComponent(dbId)}`,
  );
  assert.equal(dbInfo.status, 200);
  const createdRow = await mountFetch(
    instB.server.url,
    mountToken,
    instA.server.url,
    `/api/v1/databases/${encodeURIComponent(dbId)}/rows`,
    {
      method: "POST",
      body: {
        requestId: randomUUID(),
        baseRevision: dbInfo.body.revision,
        title: "完成基线模型训练",
        properties: { prop_stage: "已提交" },
      },
    },
  );
  assert.equal(createdRow.status, 201, JSON.stringify(createdRow.body));

  // Captain queries their Database on B and immediately sees member's row.
  const queryRows = status(await captainB.request(`/api/v1/databases/${encodeURIComponent(dbId)}/query`, {
    method: "POST",
    body: {},
  }), 200);
  assert.equal(queryRows.rows.length, 1);
  assert.equal(queryRows.rows[0].title, "完成基线模型训练");
  assert.equal(queryRows.rows[0].values.prop_stage, "已提交");

  // Member self-revokes on B & unmounts on A.
  const saved = status(await memberA.request("/api/remote-mounts", {
    method: "POST",
    body: {
      remoteOrigin: secondAttempt.mount.remoteOrigin,
      remoteSpaceId: secondAttempt.mount.remoteSpaceId,
      remoteRootPageId: secondAttempt.mount.remoteRootPageId,
      spaceName: secondAttempt.mount.spaceName,
      spaceKind: secondAttempt.mount.spaceKind,
      remoteRole: secondAttempt.mount.remoteRole,
      remoteUserId: secondAttempt.mount.remoteUserId,
      mountToken,
    },
  }), 201);
  const selfRevoke = await mountFetch(instB.server.url, mountToken, instA.server.url, "/api/mount/revoke", {
    method: "POST",
    body: { leave: true },
  });
  assert.equal(selfRevoke.status, 200);
  status(await memberA.request(`/api/v1/remote-mounts/${encodeURIComponent(saved.mount.id)}`, { method: "DELETE" }), 200);

  const afterSelfRevoke = await mountFetch(instB.server.url, mountToken, instA.server.url, "/api/mount/bootstrap");
  assert.equal(afterSelfRevoke.status, 401);
});

test("ITEM-89 AC-03: 链接更新轮换与级联吊销、拒绝申请、票据续签及 A 端指针 CRUD", async (t) => {
  const instA = await fixture(t, "crudA");
  const instB = await fixture(t, "crudB");

  const userA = instA.browser();
  const ownerB = instB.browser();
  const anonB = instB.browser();

  await register(userA, "guest", "访客");
  await register(ownerB, "host", "房主");

  const kb = status(await ownerB.request("/api/knowledge-bases", {
    method: "POST",
    body: { requestId: randomUUID(), name: "测试共享库" },
  }), 201);

  // Create link with approval required, then inspect list and rotate token.
  const created = status(await ownerB.request("/api/v1/mount-links", {
    method: "POST",
    body: { spaceId: kb.spaceId, defaultRole: "viewer", requireApproval: true },
  }), 201);
  const allLinks = status(await ownerB.request("/api/v1/mount-links"), 200);
  assert.equal(allLinks.links.length, 1);
  const byPage = status(await ownerB.request(`/api/v1/mount-links?page=${encodeURIComponent(kb.knowledgeBase.homePageId)}`), 200);
  assert.equal(byPage.spaceId, kb.spaceId);

  const rotated = status(await ownerB.request("/api/v1/mount-links", {
    method: "POST",
    body: { spaceId: kb.spaceId, rotateToken: true, requireApproval: true },
  }), 201);
  assert.notEqual(rotated.link.token, created.link.token);

  // Invalid assertion on async /api/mount/complete returns clean 4xx via Express error handler.
  const badComplete = await anonB.request("/api/mount/complete", {
    method: "POST",
    body: { assertion: "invalid-assertion-payload-that-fails-verification-0123456789" },
  });
  assert.equal(badComplete.status, 400);

  // Pending request -> owner rejects.
  const pending = await performMountHandshake(userA, instA.server.url, anonB, String(rotated.link.token), "初次申请");
  assert.equal(pending.status, "pending");
  const rejected = status(await ownerB.request(`/api/mount-links/join-requests/${encodeURIComponent(pending.requestId)}/resolve`, {
    method: "POST",
    body: { decision: "reject" },
  }), 200);
  assert.equal(rejected.status, "rejected");

  // Switch link to instant-join, grant token, mint fresh tickets, and exercise A-side pointer CRUD.
  status(await ownerB.request("/api/v1/mount-links", {
    method: "POST",
    body: { spaceId: kb.spaceId, requireApproval: false },
  }), 201);
  const granted = await performMountHandshake(userA, instA.server.url, anonB, String(rotated.link.token));
  assert.equal(granted.status, "granted");
  const token = String(granted.mount.mountToken);

  const tickets = await mountFetch(instB.server.url, token, instA.server.url, "/api/mount/ticket", { method: "POST" });
  assert.equal(tickets.status, 200);
  assert.ok(tickets.body.wsTicket && tickets.body.mediaTicket && tickets.body.expiresAt);

  const saved = status(await userA.request("/api/remote-mounts", {
    method: "POST",
    body: {
      remoteOrigin: granted.mount.remoteOrigin,
      remoteSpaceId: granted.mount.remoteSpaceId,
      remoteRootPageId: granted.mount.remoteRootPageId,
      spaceName: granted.mount.spaceName,
      spaceKind: granted.mount.spaceKind,
      remoteRole: granted.mount.remoteRole,
      remoteUserId: granted.mount.remoteUserId,
      mountToken: token,
    },
  }), 201);
  const listed = status(await userA.request("/api/remote-mounts"), 200);
  assert.equal(listed.mounts.length, 1);
  const patched = status(await userA.request(`/api/remote-mounts/${encodeURIComponent(saved.mount.id)}`, {
    method: "PATCH",
    body: { spaceName: "重命名后的远端库", allowAgent: true },
  }), 200);
  assert.equal(patched.mount.spaceName, "重命名后的远端库");
  assert.equal(patched.mount.allowAgent, true);
  status(await userA.request(`/api/remote-mounts/${encodeURIComponent(saved.mount.id)}`, { method: "DELETE" }), 200);
  assert.equal(status(await userA.request("/api/remote-mounts"), 200).mounts.length, 0);

  // Deleting mount link with revokeGrants=1 immediately revokes active mount token.
  status(await ownerB.request(`/api/v1/mount-links/${encodeURIComponent(rotated.link.id)}?revokeGrants=1`, { method: "DELETE" }), 200);
  const afterDelete = await mountFetch(instB.server.url, token, instA.server.url, "/api/mount/ticket", { method: "POST" });
  assert.equal(afterDelete.status, 401);
  assert.equal(afterDelete.body.code, "mount_revoked");
});
