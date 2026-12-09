import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { startServer } from "../server/index.ts";
import { Store } from "../server/store.ts";
import { Browser, type Json, type Reply } from "./helpers/github.ts";

type RunningServer = Awaited<ReturnType<typeof startServer>>;
const password = "Chat-room-password-2026!";

function status(reply: Reply, expected: number): Json {
  assert.equal(reply.status, expected, `expected ${expected}, got ${reply.status}: ${JSON.stringify(reply.body)}`);
  return reply.body;
}

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "heinote-chat-"));
  const server: RunningServer = await startServer({
    dataDir: directory,
    port: 0,
    host: "127.0.0.1",
    serveStatic: false,
  });
  t.after(async () => {
    await server.close();
    const target = resolve(directory);
    assert.equal(dirname(target), resolve(tmpdir()));
    assert.ok(basename(target).startsWith("heinote-chat-"));
    await rm(target, { recursive: true, force: true });
  });
  return {
    directory,
    server,
    url: () => server.url,
    browser: () => new Browser(() => server.url),
    database<T>(work: (db: DatabaseSync) => T): T {
      const db = new DatabaseSync(join(directory, "notes.sqlite"), { readOnly: true });
      try { return work(db); }
      finally { db.close(); }
    },
  };
}

async function register(browser: Browser, handle: string, displayName = handle.toUpperCase()): Promise<Json> {
  return status(
    await browser.request("/api/auth/register", {
      method: "POST",
      body: { handle, displayName, password },
    }),
    201,
  ).user;
}

function tokenOf(shareUrl: string): string {
  const m = shareUrl.match(/\/s\/([^/?#]+)/);
  assert.ok(m?.[1], `invalid share url: ${shareUrl}`);
  return decodeURIComponent(m[1]);
}

test("AC-01 & AC-02: 文档/数据库/行/小应用支持聊天 CRUD、回复、段落引用、置顶、反应、提及与附件，闪念与待办被拒", async (t) => {
  const f = await fixture(t);
  const alice = f.browser();
  const aliceUser = await register(alice, "alice", "Alice");

  // Create document, database + row, app, memo, todo
  const doc = status(await alice.request("/api/v1/pages", { method: "POST", body: { title: "产品架构文档", markdown: "第一段内容" } }), 201);
  const refDoc = status(await alice.request("/api/v1/pages", { method: "POST", body: { title: "参考资料页" } }), 201);
  const db = status(await alice.request("/api/v1/databases", { method: "POST", body: { title: "需求看板", requestId: "req-db-1" } }), 201);
  const dbId = String(db.id ?? db.database?.id);
  const dbInfo = status(await alice.request(`/api/v1/databases/${dbId}`), 200);
  const row = status(await alice.request(`/api/v1/databases/${dbId}/rows`, {
    method: "POST",
    body: { title: "需求卡片 1", requestId: "req-row-1", baseRevision: dbInfo.revision },
  }), 201);
  const rowId = String(row.id ?? row.row?.id);
  const appPage = status(await alice.request("/api/v1/pages", { method: "POST", body: { title: "演示应用", kind: "app" } }), 201);
  const memo = status(await alice.request("/api/v1/memos", { method: "POST", body: { markdown: "一条闪念" } }), 201);
  const todo = status(await alice.request("/api/v1/todos", { method: "POST", body: { title: "一条待办" } }), 201);

  // Unsupported kinds rejected
  status(await alice.request(`/api/v1/pages/${memo.id}/messages`), 400);
  status(await alice.request(`/api/v1/pages/${todo.id}/messages`), 400);

  // Supported kinds all allow chat
  for (const pid of [doc.id, dbId, rowId, appPage.id]) {
    const sent = status(await alice.request(`/api/v1/pages/${pid}/messages`, {
      method: "POST",
      body: { body: `讨论 ${pid}` },
    }), 201);
    assert.equal(sent.pageId, pid);
  }

  // Upload chat attachment to personal scope
  status(await alice.request(`/api/files/personal?path=${encodeURIComponent("chat/spec.txt")}`, {
    method: "PUT",
    raw: Buffer.from("hello chat attachment"),
    contentType: "text/plain",
  }), 200);

  // Post message with page mention, user mention, quote block, and attachment
  const m1 = status(await alice.request(`/api/v1/pages/${doc.id}/messages`, {
    method: "POST",
    body: {
      body: `参考 [[page:${refDoc.id}]] 请 @[user:${aliceUser.id}:Alice] 核对`,
      quoteBlockId: "blk-1",
      quotePreview: "第一段内容",
      quoteSnapshot: {
        selected: "第一段内容",
        blockText: "这是第一段内容的完整原文。",
        sectionTitle: "核心设计",
        before: "前情提要",
        after: "后续步骤",
      },
      attachments: [{
        path: "chat/spec.txt",
        owner: aliceUser.id,
        name: "spec.txt",
        size: 21,
        type: "text/plain",
      }],
    },
  }), 201);
  assert.equal(m1.resolvedPages[refDoc.id].title, "参考资料页");
  assert.equal(m1.resolvedUsers[aliceUser.id].displayName, "Alice");
  assert.equal(m1.attachments.length, 1);
  assert.equal(m1.quoteBlockId, "blk-1");
  assert.deepEqual(m1.quoteSnapshot, {
    selected: "第一段内容",
    blockText: "这是第一段内容的完整原文。",
    sectionTitle: "核心设计",
    before: "前情提要",
    after: "后续步骤",
  });

  // Reply, immutable body check, pin, react, and context lookup (?around=<id>)
  const m2 = status(await alice.request(`/api/v1/pages/${doc.id}/messages`, {
    method: "POST",
    body: { body: "收到，我来改", replyToId: m1.id },
  }), 201);
  assert.equal(m2.quoteSnapshot, null);
  assert.equal(m2.replyTo.id, m1.id);
  assert.equal(m2.replyTo.deleted, false);
  assert.equal(m2.canEdit, false);

  // Editing sent message body is rejected (messages are immutable once sent)
  status(await alice.request(`/api/v1/pages/${doc.id}/messages/${m2.id}`, {
    method: "PATCH",
    body: { body: "试图篡改已发消息" },
  }), 400);

  // Pinning still succeeds without altering body
  const pinned = status(await alice.request(`/api/v1/pages/${doc.id}/messages/${m2.id}`, {
    method: "PATCH",
    body: { pinned: true },
  }), 200);
  assert.equal(pinned.body, "收到，我来改");
  assert.equal(pinned.pinned, true);
  assert.equal(pinned.editedAt, null);

  const reacted = status(await alice.request(`/api/v1/pages/${doc.id}/messages/${m1.id}/reactions`, {
    method: "POST",
    body: { emoji: "👍" },
  }), 200);
  assert.equal(reacted.reactions.length, 1);
  assert.equal(reacted.reactions[0].emoji, "👍");
  assert.equal(reacted.reactions[0].count, 1);

  // Toggle same emoji off
  const unreacted = status(await alice.request(`/api/v1/pages/${doc.id}/messages/${m1.id}/reactions`, {
    method: "POST",
    body: { emoji: "👍" },
  }), 200);
  assert.equal(unreacted.reactions.length, 0);

  // List messages: pinnedMessages & blockCounts populated, pagination & around-context work
  const list = status(await alice.request(`/api/v1/pages/${doc.id}/messages?limit=2`), 200);
  assert.equal(list.messages.length, 2);
  assert.equal(list.hasMore, true);
  assert.equal(list.pinnedMessages.length, 1);
  assert.equal(list.blockCounts["blk-1"], 1);

  const around = status(await alice.request(`/api/v1/pages/${doc.id}/messages?around=${encodeURIComponent(m1.id)}&limit=3`), 200);
  assert.equal(around.messages.length, 3);
  assert.equal((around.messages as Json[]).some((m) => m.id === m1.id), true);
  assert.equal(around.messages[1].id, m1.id);
  status(await alice.request(`/api/v1/pages/${doc.id}/messages?around=msg_does_not_exist`), 404);

  const older = status(await alice.request(`/api/v1/pages/${doc.id}/messages?limit=2&before=${encodeURIComponent(list.nextBefore)}`), 200);
  assert.equal(older.messages.length, 1);
  assert.equal(older.hasMore, false);

  // Maintenance GC must NOT delete chat attachment
  const directStore = new Store(f.directory);
  try {
    const sweep = directStore.maintenance.sweepFiles({ graceMs: 0 });
    assert.equal(sweep.removedRows, 0);
  } finally {
    directStore.maintenance.stop();
    directStore.purge.stop();
    directStore.db.close();
  }

  // Delete m1 -> m2 reply preview cleanly marks deleted
  status(await alice.request(`/api/v1/pages/${doc.id}/messages/${m1.id}`, { method: "DELETE" }), 200);
  const afterDel = status(await alice.request(`/api/v1/pages/${doc.id}/messages`), 200);
  const m2After = (afterDel.messages as Json[]).find((m) => m.id === m2.id);
  assert.equal(m2After.replyTo.deleted, true);
});

test("AC-03, AC-04 & AC-05: 权限边界、公开页三档开关、未公开页面脱敏、注册直聊与限频", async (t) => {
  const f = await fixture(t);
  const owner = f.browser();
  const viewer = f.browser();
  const guest = f.browser();
  const outsider = f.browser();

  await register(owner, "owner", "Owner");
  const viewerUser = await register(viewer, "viewer", "Viewer");
  await register(outsider, "outsider", "Outsider");

  const root = status(await owner.request("/api/v1/pages", { method: "POST", body: { title: "公开文章" } }), 201);
  const child = status(await owner.request("/api/v1/pages", { method: "POST", body: { title: "公开子页", parentId: root.id } }), 201);
  const secretDoc = status(await owner.request("/api/v1/pages", { method: "POST", body: { title: "机密薪资表" } }), 201);

  // Share root into a space with viewer as read-only
  const space = status(await owner.request("/api/spaces", { method: "POST", body: { name: "团队空间" } }), 201);
  const spaceId = String(space.spaceId ?? space.id);
  status(await owner.request(`/api/pages/${root.id}/transfer`, { method: "POST", body: { action: "share", spaceId } }), 200);
  status(await owner.request(`/api/spaces/${spaceId}/invitations`, {
    method: "POST",
    body: { handle: "viewer", role: "viewer" },
  }), 200);
  const pendingInvs = status(await viewer.request("/api/invitations"), 200) as Json[];
  assert.ok(pendingInvs.length >= 1);
  status(await viewer.request(`/api/invitations/${pendingInvs[0].id}`, { method: "POST", body: { accept: true } }), 200);

  // Unshared publicly -> Viewer cannot post in workspace chat
  const viewerRead = status(await viewer.request(`/api/v1/pages/${root.id}/messages`), 200);
  assert.equal(viewerRead.canPost, false);
  status(await viewer.request(`/api/v1/pages/${root.id}/messages`, { method: "POST", body: { body: "只读尝试发话" } }), 403);

  // Owner posts message mentioning both public child and private secretDoc, plus an attachment
  status(await owner.request(`/api/files/${encodeURIComponent(spaceId)}?path=${encodeURIComponent("chat/diagram.png")}`, {
    method: "PUT",
    raw: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    contentType: "image/png",
  }), 200);
  status(await owner.request(`/api/v1/pages/${root.id}/messages`, {
    method: "POST",
    body: {
      body: `先看 [[page:${child.id}]]，内部参考 [[page:${secretDoc.id}]]`,
      attachments: [{ path: "chat/diagram.png", name: "diagram.png", size: 8, type: "image/png" }],
    },
  }), 201);

  // Create public share link (default chatMode='open')
  const share = status(await owner.request("/api/shares", { method: "POST", body: { pageId: root.id } }), 201);
  assert.equal(share.chatMode, "open");
  const token = tokenOf(share.url);

  // Now that public chat is open, Viewer can post text in workspace chat, but NOT upload attachments
  const viewerWhenOpen = status(await viewer.request(`/api/v1/pages/${root.id}/messages`), 200);
  assert.equal(viewerWhenOpen.canPost, true);
  assert.equal(viewerWhenOpen.canUpload, false);
  status(await viewer.request(`/api/v1/pages/${root.id}/messages`, { method: "POST", body: { body: "只读成员在公开讨论页发言" } }), 201);
  status(await viewer.request(`/api/v1/pages/${root.id}/messages`, {
    method: "POST",
    body: { body: "想传文件", attachments: [{ path: "chat/diagram.png", name: "diagram.png", size: 8, type: "image/png" }] },
  }), 403);

  // Anonymous guest reads public share + public chat: secretDoc title is completely redacted
  const pubMeta = status(await guest.request(`/api/public/${token}`), 200);
  assert.equal(pubMeta.share.chatMode, "open");
  assert.equal(pubMeta.share.chatCounts[root.id], 2);

  const pubChat = status(await guest.request(`/api/public/${token}/messages?pageId=${root.id}`), 200);
  assert.equal(pubChat.canPost, false);
  assert.equal(pubChat.messages.length, 2);
  const firstMsg = pubChat.messages[0];
  assert.ok(firstMsg.body.includes(`[[page:${child.id}]]`));
  assert.ok(firstMsg.body.includes("[[private-page]]"));
  assert.equal(firstMsg.body.includes(secretDoc.id), false);
  assert.equal(JSON.stringify(pubChat).includes("机密薪资表"), false);

  // Public chat attachment is readable through /api/public/:token/files
  const pubFile = await fetch(`${f.url()}/api/public/${token}/files?path=${encodeURIComponent("chat/diagram.png")}`);
  assert.equal(pubFile.status, 200);

  // Anonymous cannot post
  status(await guest.request(`/api/public/${token}/messages`, { method: "POST", body: { pageId: root.id, body: "匿名发不了" } }), 401);

  // Signed-in outsider can post directly on public share without join approval (with quoteSnapshot persisted)
  const extMsg = status(await outsider.request(`/api/public/${token}/messages`, {
    method: "POST",
    body: {
      pageId: root.id,
      body: `写得真好！参见 [[page:${child.id}]]`,
      quoteBlockId: "blk-pub-1",
      quotePreview: "公开段落摘要",
      quoteSnapshot: {
        selected: "公开段落摘要",
        blockText: "公开段落摘要的完整内容。",
        sectionTitle: "公开章节",
      },
    },
  }), 201);
  assert.equal(extMsg.source, "public");
  assert.equal(extMsg.canEdit, false);
  assert.deepEqual(extMsg.quoteSnapshot, {
    selected: "公开段落摘要",
    blockText: "公开段落摘要的完整内容。",
    sectionTitle: "公开章节",
  });

  // Public messages cannot be edited
  status(await outsider.request(`/api/public/${token}/messages/${extMsg.id}`, {
    method: "PATCH",
    body: { body: "不允许改内容" },
  }), 404);

  // Outsider cannot mention private page outside share tree
  status(await outsider.request(`/api/public/${token}/messages`, {
    method: "POST",
    body: { pageId: root.id, body: `探测 [[page:${secretDoc.id}]]` },
  }), 403);

  // Owner sees unread count from outsider's public post
  const ownerUnread = status(await owner.request("/api/v1/chat/unread"), 200);
  assert.ok(ownerUnread.totalUnread >= 2);
  const rootUnread = (ownerUnread.pages as Json[]).find((p) => p.pageId === root.id);
  assert.ok(rootUnread);
  assert.equal(rootUnread.publicCount >= 1, true);

  // Mark read clears owner's unread count
  status(await owner.request(`/api/v1/pages/${root.id}/chat/read`, { method: "POST", body: {} }), 200);
  const ownerUnreadAfter = status(await owner.request("/api/v1/chat/unread"), 200);
  assert.equal(ownerUnreadAfter.totalUnread, 0);

  // Rate limit triggers 429 on 7th post in 1 minute
  for (let i = 0; i < 5; i += 1) {
    status(await outsider.request(`/api/public/${token}/messages`, {
      method: "POST",
      body: { pageId: root.id, body: `正常讨论 ${i}` },
    }), 201);
  }
  status(await outsider.request(`/api/public/${token}/messages`, {
    method: "POST",
    body: { pageId: root.id, body: "刷屏触发限频" },
  }), 429);

  // Owner can delete outsider's message
  status(await owner.request(`/api/v1/pages/${root.id}/messages/${extMsg.id}`, { method: "DELETE" }), 200);

  // Switch chatMode to readonly -> outsider can view but cannot post
  const patchedReadonly = status(await owner.request(`/api/shares/${share.id}`, {
    method: "PATCH",
    body: { chatMode: "readonly" },
  }), 200);
  assert.equal(patchedReadonly.chatMode, "readonly");
  status(await outsider.request(`/api/public/${token}/messages`), 200);
  status(await outsider.request(`/api/public/${token}/messages`, { method: "POST", body: { pageId: root.id, body: "只读禁发" } }), 403);

  // Switch chatMode to hidden -> public chat and public chat file return 403/404, search empty
  const patchedHidden = status(await owner.request(`/api/shares/${share.id}`, {
    method: "PATCH",
    body: { chatMode: "hidden" },
  }), 200);
  assert.equal(patchedHidden.chatMode, "hidden");
  status(await guest.request(`/api/public/${token}/messages`), 403);
  const hiddenSearch = status(await guest.request(`/api/public/${token}/messages/search?q=${encodeURIComponent("讨论")}`), 200);
  assert.deepEqual(hiddenSearch.hits, []);
  const pubFileHidden = await fetch(`${f.url()}/api/public/${token}/files?path=${encodeURIComponent("chat/diagram.png")}`);
  assert.equal(pubFileHidden.status, 404);

  void viewerUser;
});

test("AC-06, AC-08 & AC-09: 树迁移与彻底删除、搜索含聊天/导出与复制不含聊天、Agent 独立身份读写", async (t) => {
  const f = await fixture(t);
  const alice = f.browser();
  const aliceUser = await register(alice, "alice", "Alice");

  const doc = status(await alice.request("/api/v1/pages", { method: "POST", body: { title: "迁移测试页", markdown: "正文只有普通文字" } }), 201);

  // Upload chat file in personal scope & send message with unique search keyword
  status(await alice.request(`/api/files/personal?path=${encodeURIComponent("chat/note.txt")}`, {
    method: "PUT",
    raw: Buffer.from("migrated payload"),
    contentType: "text/plain",
  }), 200);

  const msg = status(await alice.request(`/api/v1/pages/${doc.id}/messages`, {
    method: "POST",
    body: {
      body: "核心暗语量子飞船协议",
      attachments: [{ path: "chat/note.txt", owner: aliceUser.id, name: "note.txt", size: 16, type: "text/plain" }],
    },
  }), 201);

  // Search finds chat keyword; Markdown export & copy do NOT include chat
  const searchRes = status(await alice.request(`/api/v1/search?q=${encodeURIComponent("量子飞船协议")}`), 200);
  assert.equal(searchRes.hits.length, 1);
  assert.equal(searchRes.hits[0].id, doc.id);
  assert.equal(searchRes.hits[0].chatMatch, true);
  assert.equal(searchRes.hits[0].chatMessageId, msg.id);

  const md = status(await alice.request(`/api/v1/pages/${doc.id}/markdown`), 200);
  assert.equal(String(md.markdown).includes("量子飞船协议"), false);

  const copied = status(await alice.request(`/api/v1/pages/${doc.id}/copy`, { method: "POST", body: { requestId: "req-copy-1" } }), 201);
  const copiedId = String(copied.id ?? copied.pageId);
  const copyChat = status(await alice.request(`/api/v1/pages/${copiedId}/messages`), 200);
  assert.equal(copyChat.totalCount, 0);

  // Agent token posts with distinct Agent identity; read-only token cannot post
  const writeTok = status(await alice.request("/api/tokens", {
    method: "POST",
    body: { name: "Reviewer Bot", displayName: "审稿助手", access: "write" },
  }), 201).token as string;
  const readTok = status(await alice.request("/api/tokens", {
    method: "POST",
    body: { name: "Reader Bot", displayName: "只读助手", access: "read" },
  }), 201).token as string;

  const agentPostRes = await fetch(`${f.url()}/api/v1/pages/${doc.id}/messages`, {
    method: "POST",
    headers: { Authorization: `Bearer ${writeTok}`, "Content-Type": "application/json" },
    body: JSON.stringify({ body: "Agent 审稿完成，结构清晰" }),
  });
  assert.equal(agentPostRes.status, 201);
  const agentMsg = (await agentPostRes.json()) as Json;
  assert.equal(agentMsg.author.isAgent, true);
  assert.equal(agentMsg.author.name, "审稿助手");

  // Agent message counts as unread for human user
  const unreadForAlice = status(await alice.request("/api/v1/chat/unread"), 200);
  assert.equal(unreadForAlice.totalUnread, 1);

  const readAttempt = await fetch(`${f.url()}/api/v1/pages/${doc.id}/messages`, {
    method: "POST",
    headers: { Authorization: `Bearer ${readTok}`, "Content-Type": "application/json" },
    body: JSON.stringify({ body: "只读令牌不能写" }),
  });
  assert.equal(readAttempt.status, 403);

  // Share personal page to a team space -> chat messages & chat attachment migrate atomically
  const space = status(await alice.request("/api/spaces", { method: "POST", body: { name: "协作空间" } }), 201);
  const spaceId = String(space.spaceId ?? space.id);
  status(await alice.request(`/api/pages/${doc.id}/transfer`, {
    method: "POST",
    body: { action: "share", spaceId },
  }), 200);

  const afterShare = status(await alice.request(`/api/v1/pages/${doc.id}/messages`), 200);
  assert.equal(afterShare.scope, spaceId);
  assert.equal(afterShare.totalCount, 2);
  assert.equal(afterShare.messages[0].attachments[0].space, spaceId);
  status(await alice.request(`/api/files/${encodeURIComponent(spaceId)}?path=${encodeURIComponent("chat/note.txt")}`, {
    rawResponse: true,
  }), 200);

  // Stop sharing -> chat migrates back to personal scope
  status(await alice.request(`/api/pages/${doc.id}/transfer`, {
    method: "POST",
    body: { action: "stop-share" },
  }), 200);
  const afterStop = status(await alice.request(`/api/v1/pages/${doc.id}/messages`), 200);
  assert.equal(afterStop.scope, "personal");
  assert.equal(afterStop.totalCount, 2);

  // Trash -> read-only; Permanent purge -> cascades messages, reactions, and reads
  status(await alice.request("/api/v1/pages/trash", { method: "POST", body: { pageIds: [doc.id], requestId: "req-trash-1" } }), 200);
  status(await alice.request(`/api/v1/pages/${doc.id}/messages`, { method: "POST", body: { body: "回收站不能发" } }), 409);

  status(await alice.request(`/api/pages/${doc.id}/purge`, { method: "POST", body: {} }), 202);
  for (let i = 0; i < 40; i += 1) {
    const queued = f.database((db) => Number((db.prepare("SELECT COUNT(*) AS n FROM purge_queue").get() as { n: number }).n));
    if (queued === 0) break;
    await new Promise((r) => setTimeout(r, 25));
  }

  const remaining = f.database((db) => ({
    msgs: Number((db.prepare("SELECT COUNT(*) AS n FROM page_messages WHERE page_id=?").get(doc.id) as { n: number }).n),
    reads: Number((db.prepare("SELECT COUNT(*) AS n FROM page_chat_reads WHERE page_id=?").get(doc.id) as { n: number }).n),
  }));
  assert.equal(remaining.msgs, 0);
  assert.equal(remaining.reads, 0);
});

test("page chat quotes endpoint (read-only, no markRead) and blockId filter in workspace and public share", async (t) => {
  const f = await fixture(t);
  const alice = f.browser();
  const bob = f.browser();
  await register(alice, "alice_q", "AliceQ");
  await register(bob, "bob_q", "BobQ");

  const doc = status(await alice.request("/api/v1/pages", {
    method: "POST",
    body: {
      title: "引用锚点测试页",
      markdown: "第一段包含核心关键词算法。\n\n第二段描述存储引擎细节。",
      requestId: "req-quotes-doc",
    },
  }), 201);
  const secretDoc = status(await alice.request("/api/v1/pages", {
    method: "POST",
    body: { title: "机密文档", markdown: "不可公开内容", requestId: "req-quotes-secret" },
  }), 201);

  const pageDetail = status(await alice.request(`/api/v1/pages/${doc.id}`), 200);
  const blockIds = (Object.values(pageDetail.page.block_tree.by_id) as Array<{ id: string; order: number }>)
    .sort((a, b) => a.order - b.order)
    .map((b) => b.id);
  assert.ok(blockIds.length >= 2);
  const [blk1, blk2] = blockIds;

  // Alice posts a quote on blk2 and an unquoted message first
  const q2 = status(await alice.request(`/api/v1/pages/${doc.id}/messages`, {
    method: "POST",
    body: {
      body: "第二段整段讨论",
      quoteBlockId: blk2,
      quotePreview: "第二段描述存储引擎细节。",
      quoteSnapshot: {
        selected: "第二段描述存储引擎细节。",
        blockText: "第二段描述存储引擎细节。",
      },
    },
  }), 201);
  status(await alice.request(`/api/v1/pages/${doc.id}/messages`, {
    method: "POST",
    body: { body: "普通消息不带引用" },
  }), 201);

  // Agent posts a quoted message AFTER Alice's messages so it is unread for Alice
  const writeTok = status(await alice.request("/api/tokens", {
    method: "POST",
    body: { name: "Quote Agent", displayName: "引用助手", access: "write" },
  }), 201).token as string;

  await new Promise((r) => setTimeout(r, 15));
  const q1Res = await fetch(`${f.url()}/api/v1/pages/${doc.id}/messages`, {
    method: "POST",
    headers: { Authorization: `Bearer ${writeTok}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      body: `关于这段，参考 [[page:${secretDoc.id}]] 里的约束`,
      quoteBlockId: blk1,
      quotePreview: "核心关键词算法",
      quoteSnapshot: {
        selected: "核心关键词算法",
        blockText: "第一段包含核心关键词算法。",
      },
    }),
  });
  assert.equal(q1Res.status, 201);
  const q1 = (await q1Res.json()) as Json;

  // 1. Workspace GET /chat/quotes returns both quoted anchors and preserves unread state
  const quotesRes = status(await alice.request(`/api/v1/pages/${doc.id}/chat/quotes`), 200);
  assert.equal(quotesRes.totalCount, 3);
  assert.equal(quotesRes.quotes.length, 2);
  assert.equal(quotesRes.quotes[0].messageId, q2.id);
  assert.equal(quotesRes.quotes[0].blockId, blk2);
  assert.equal(quotesRes.quotes[0].unread, false);
  assert.equal(quotesRes.quotes[1].messageId, q1.id);
  assert.equal(quotesRes.quotes[1].blockId, blk1);
  assert.equal(quotesRes.quotes[1].selected, "核心关键词算法");
  assert.equal(quotesRes.quotes[1].unread, true);
  assert.equal(quotesRes.quotes[1].author.isAgent, true);

  // Verify GET /chat/quotes did NOT mark messages as read
  const unreadStill = status(await alice.request("/api/v1/chat/unread"), 200);
  assert.equal(unreadStill.totalUnread, 1);

  // 2. Workspace GET /messages?blockId=... filters to only messages quoting that block
  const blk1Msgs = status(await alice.request(`/api/v1/pages/${doc.id}/messages?blockId=${encodeURIComponent(blk1)}`), 200);
  assert.equal(blk1Msgs.messages.length, 1);
  assert.equal(blk1Msgs.messages[0].id, q1.id);

  // 3. Public share quotes endpoint redacts private page mention & supports ?blockId=
  const share = status(await alice.request("/api/shares", {
    method: "POST",
    body: { pageId: doc.id, chatMode: "open" },
  }), 201);
  const pubToken = tokenOf(share.url);

  const pubQuotes = status(await bob.request(`/api/public/${pubToken}/chat/quotes?pageId=${doc.id}`), 200);
  assert.equal(pubQuotes.quotes.length, 2);
  const pubQ1 = (pubQuotes.quotes as Json[]).find((item) => item.messageId === q1.id);
  assert.ok(pubQ1);
  assert.equal(pubQ1.blockId, blk1);
  assert.equal(String(pubQ1.excerpt).includes("机密文档"), false);
  assert.equal(String(pubQ1.excerpt).includes("未公开页面"), true);

  const pubBlk2Msgs = status(
    await bob.request(`/api/public/${pubToken}/messages?pageId=${doc.id}&blockId=${encodeURIComponent(blk2)}`),
    200,
  );
  assert.equal(pubBlk2Msgs.messages.length, 1);
  assert.equal(pubBlk2Msgs.messages[0].id, q2.id);

  // Hidden public chat returns 403 on quotes endpoint
  status(await alice.request(`/api/shares/${share.id}`, {
    method: "PATCH",
    body: { chatMode: "hidden" },
  }), 200);
  status(await bob.request(`/api/public/${pubToken}/chat/quotes?pageId=${doc.id}`), 403);
});
