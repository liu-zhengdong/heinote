import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import sharp from "sharp";
import { startServer } from "./helpers/go-server.ts";
import {
  Browser,
  githubConfig,
  startGithubStub,
  type GithubConfig,
  type GithubStub,
  type Json,
  type Reply,
  type StubIdentity,
} from "./helpers/github.ts";

type RunningServer = Awaited<ReturnType<typeof startServer>>;
const password = "Share-join-password-2026!";

function status(reply: Reply, expected: number): Json {
  assert.equal(reply.status, expected, `expected ${expected}, got ${reply.status}: ${JSON.stringify(reply.body)}`);
  return reply.body;
}

async function fixture(t: TestContext, options: { github?: GithubConfig | null; registrationOpen?: boolean } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "heinote-join-"));
  const server: RunningServer = await startServer({
    dataDir: directory,
    port: 0,
    host: "127.0.0.1",
    serveStatic: false,
    ...options,
  });
  t.after(async () => {
    await server.close();
    const target = resolve(directory);
    assert.equal(dirname(target), resolve(tmpdir()));
    assert.ok(basename(target).startsWith("heinote-join-"));
    await rm(target, { recursive: true, force: true });
  });
  return {
    directory,
    url: () => server.url,
    browser: () => new Browser(() => server.url),
    database<T>(work: (db: DatabaseSync) => T): T {
      const db = new DatabaseSync(join(directory, "notes.sqlite"), { readOnly: true });
      try {
        return work(db);
      } finally {
        db.close();
      }
    },
  };
}

async function register(browser: Browser, handle: string): Promise<Json> {
  return status(
    await browser.request("/api/auth/register", {
      method: "POST",
      body: { handle, displayName: handle.toUpperCase(), password },
    }),
    201,
  ).user;
}

function shareTokenFromUrl(url: string): string {
  return decodeURIComponent(new URL(url, "http://unused.invalid").pathname.split("/").at(-1) ?? "");
}

function pageRecord(id: string, author: string, title: string, fields: Record<string, unknown> = {}) {
  return {
    id,
    title_content: [{ text: title }],
    icon: "",
    kind: "document",
    created_at: "2026-12-04T00:00:00.000Z",
    updated_at: "2026-12-04T00:00:00.000Z",
    created_by: author,
    updated_by: author,
    ...fields,
  };
}

async function putRecord(browser: Browser, scope: string, collection: string, id: string, value: unknown) {
  return status(
    await browser.structure(`/api/records/${encodeURIComponent(scope)}/${collection}/${id}`, {
      method: "POST",
      body: { action: "put", value },
    }),
    200,
  );
}

async function createToken(browser: Browser, name = "test-agent"): Promise<string> {
  return status(
    await browser.request("/api/tokens", {
      method: "POST",
      body: { name, access: "write" },
    }),
    201,
  ).token as string;
}

async function followProvider(authorize: URL): Promise<string> {
  const providerReply = await fetch(authorize.href, { redirect: "manual" });
  await providerReply.arrayBuffer();
  assert.ok(providerReply.status >= 300 && providerReply.status < 400);
  const location = providerReply.headers.get("location");
  assert.ok(location);
  const callback = new URL(location);
  return callback.pathname + callback.search;
}

function redirectTo(reply: Reply): URL {
  assert.ok(reply.status >= 300 && reply.status < 400, `Expected redirect, got ${reply.status}`);
  const location = reply.headers.get("location");
  assert.ok(location);
  return new URL(location, "http://unused.invalid");
}

test("ITEM-78 AC-01: allowJoin defaults to true, PATCH toggles per-link, and closed links reject join requests", async (t) => {
  const f = await fixture(t);
  const owner = f.browser();
  const intruder = f.browser();
  await register(owner, "owner1");
  await register(intruder, "other1");

  const page = status(await owner.request("/api/v1/pages", { method: "POST", body: { title: "公开说明" } }), 201);
  const createdDefault = status(await owner.request("/api/shares", { method: "POST", body: { pageId: page.id } }), 201);
  assert.equal(createdDefault.allowJoin, true);

  const createdClosed = status(
    await owner.request("/api/shares", { method: "POST", body: { pageId: page.id, allowJoin: false } }),
    201,
  );
  assert.equal(createdClosed.allowJoin, false);

  const tokenDefault = shareTokenFromUrl(createdDefault.url);
  const tokenClosed = shareTokenFromUrl(createdClosed.url);

  // Non-owner cannot toggle.
  assert.equal(
    (await intruder.request(`/api/shares/${createdDefault.id}`, { method: "PATCH", body: { allowJoin: false } })).status,
    404,
  );

  // Closed link rejects join requests with 403 join_disabled.
  const disabledReply = await intruder.request(`/api/public/${encodeURIComponent(tokenClosed)}/join-requests`, {
    method: "POST",
    body: { note: "想加入" },
  });
  assert.equal(disabledReply.status, 403);
  assert.equal(disabledReply.body.code, "join_disabled");

  // Owner toggles default link off -> anonymous GET reports allowJoin=false & post returns 403.
  const toggledOff = status(
    await owner.request(`/api/shares/${createdDefault.id}`, { method: "PATCH", body: { allowJoin: false } }),
    200,
  );
  assert.equal(toggledOff.allowJoin, false);
  const pubOff = status(await f.browser().request(`/api/public/${encodeURIComponent(tokenDefault)}`), 200);
  assert.equal(pubOff.share.allowJoin, false);
  assert.equal(
    (await intruder.request(`/api/public/${encodeURIComponent(tokenDefault)}/join-requests`, { method: "POST", body: {} })).status,
    403,
  );

  // Owner toggles default link back on -> requests succeed again.
  const toggledOn = status(
    await owner.request(`/api/shares/${createdDefault.id}`, { method: "PATCH", body: { allowJoin: true } }),
    200,
  );
  assert.equal(toggledOn.allowJoin, true);
  const joined = status(
    await intruder.request(`/api/public/${encodeURIComponent(tokenDefault)}/join-requests`, {
      method: "POST",
      body: { note: "重开后申请" },
    }),
    201,
  );
  assert.equal(joined.status, "pending");
});

test("ITEM-78 AC-02 & AC-06: anonymous isolation, avatar redaction, dedup, cancel, reject, and reapply lifecycle", async (t) => {
  const f = await fixture(t);
  const owner = f.browser();
  const visitor = f.browser();
  const thirdUser = f.browser();
  const ownerUser = await register(owner, "owner2");
  await register(visitor, "visitor2");
  await register(thirdUser, "third2");

  // Upload local avatar on owner -> must never leak internal /api/account/avatars/... URL to public reader.
  const tinyPng = await sharp({ create: { width: 8, height: 8, channels: 3, background: { r: 40, g: 120, b: 220 } } })
    .png()
    .toBuffer();
  status(
    await owner.request("/api/account/avatar", { method: "PUT", raw: tinyPng, contentType: "image/png" }),
    200,
  );
  const refreshedOwner = status(await owner.request("/api/session"), 200).user;
  assert.ok(String(refreshedOwner.avatarUrl).startsWith("/api/account/avatars/"));

  const page = status(await owner.request("/api/v1/pages", { method: "POST", body: { title: "协作草案" } }), 201);
  const share = status(await owner.request("/api/shares", { method: "POST", body: { pageId: page.id } }), 201);
  const token = shareTokenFromUrl(share.url);

  // Anonymous GET returns share metadata & sanitized owner avatarUrl=null.
  const anonymous = f.browser();
  const pubAnon = status(await anonymous.request(`/api/public/${encodeURIComponent(token)}`), 200);
  assert.equal(pubAnon.share.pageId, page.id);
  assert.equal(pubAnon.share.owner.handle, ownerUser.handle);
  assert.equal(pubAnon.share.owner.avatarUrl, null);
  assert.equal(pubAnon.share.registrationOpen, true);
  assert.deepEqual(pubAnon.viewer, { user: null, membership: "none", joinRequest: null });

  // Anonymous POST & Agent bearer POST are rejected.
  assert.equal(
    (await anonymous.request(`/api/public/${encodeURIComponent(token)}/join-requests`, { method: "POST", body: {} })).status,
    401,
  );
  const visitorToken = await createToken(visitor, "visitor-agent");
  assert.equal(
    (await f.browser().request(`/api/public/${encodeURIComponent(token)}/join-requests`, {
      method: "POST",
      token: visitorToken,
      body: {},
    })).status,
    403,
  );

  // Visitor submits join request -> 201 created, then duplicate POST updates note cleanly without duplicating rows.
  const first = status(
    await visitor.request(`/api/public/${encodeURIComponent(token)}/join-requests`, {
      method: "POST",
      body: { note: "我是设计师，想参与排版" },
    }),
    201,
  );
  assert.equal(first.status, "pending");
  assert.equal(first.created, true);
  assert.equal(first.request.note, "我是设计师，想参与排版");

  const dup = status(
    await visitor.request(`/api/public/${encodeURIComponent(token)}/join-requests`, {
      method: "POST",
      body: { note: "补充：也可以帮忙审校" },
    }),
    200,
  );
  assert.equal(dup.created, false);
  assert.equal(dup.request.id, first.request.id);
  assert.equal(dup.request.note, "补充：也可以帮忙审校");

  let pending = status(await owner.request("/api/shares/join-requests"), 200);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].note, "补充：也可以帮忙审校");

  // Visitor cancels own request.
  status(await visitor.request(`/api/public/${encodeURIComponent(token)}/join-requests/mine`, { method: "DELETE" }), 200);
  assert.equal(status(await owner.request("/api/shares/join-requests"), 200).length, 0);
  const pubAfterCancel = status(await visitor.request(`/api/public/${encodeURIComponent(token)}`), 200);
  assert.equal(pubAfterCancel.viewer.joinRequest, null);

  // Reapply -> non-owner cannot resolve -> owner rejects -> viewer sees rejected -> reapplies -> owner approves.
  const reapplied = status(
    await visitor.request(`/api/public/${encodeURIComponent(token)}/join-requests`, {
      method: "POST",
      body: { note: "重新申请加入" },
    }),
    201,
  );
  assert.equal(
    (await thirdUser.request(`/api/shares/join-requests/${reapplied.request.id}/resolve`, {
      method: "POST",
      body: { decision: "approve", role: "editor" },
    })).status,
    404,
  );

  const rejected = status(
    await owner.request(`/api/shares/join-requests/${reapplied.request.id}/resolve`, {
      method: "POST",
      body: { decision: "reject" },
    }),
    200,
  );
  assert.equal(rejected.status, "rejected");

  const pubRejected = status(await visitor.request(`/api/public/${encodeURIComponent(token)}`), 200);
  assert.equal(pubRejected.viewer.joinRequest?.status, "rejected");

  const thirdReq = status(
    await visitor.request(`/api/public/${encodeURIComponent(token)}/join-requests`, {
      method: "POST",
      body: { note: "再次申请" },
    }),
    201,
  );
  const approved = status(
    await owner.request(`/api/shares/join-requests/${thirdReq.request.id}/resolve`, {
      method: "POST",
      body: { decision: "approve", role: "editor" },
    }),
    200,
  );
  assert.equal(approved.status, "approved");
  assert.equal(approved.promoted, true);
  assert.equal(approved.role, "editor");
  assert.ok(approved.spaceId);

  // Already a member: requesting again returns already_member instead of creating pending row.
  const memberRes = status(
    await visitor.request(`/api/public/${encodeURIComponent(token)}/join-requests`, {
      method: "POST",
      body: {},
    }),
    200,
  );
  assert.equal(memberRes.status, "already_member");
  assert.equal(memberRes.role, "editor");
});

test("ITEM-78 AC-05: approving personal page keeps /s/:token and /api/public/:token/files live, lets editor write, and admits 2nd joiner", async (t) => {
  const f = await fixture(t);
  const owner = f.browser();
  const joiner1 = f.browser();
  const joiner2 = f.browser();
  const ownerUser = await register(owner, "treeowner");
  await register(joiner1, "joiner1");
  await register(joiner2, "joiner2");

  const imageBytes = await sharp({ create: { width: 16, height: 16, channels: 3, background: { r: 220, g: 80, b: 40 } } })
    .png()
    .toBuffer();
  const blockImageBytes = await sharp({ create: { width: 12, height: 12, channels: 3, background: { r: 40, g: 180, b: 90 } } })
    .png()
    .toBuffer();
  status(
    await owner.request("/api/files/personal?path=files%2Fhero.png", {
      method: "PUT",
      raw: imageBytes,
      contentType: "image/png",
    }),
    200,
  );
  status(
    await owner.request("/api/files/personal?path=files%2Fblock.png", {
      method: "PUT",
      raw: blockImageBytes,
      contentType: "image/png",
    }),
    200,
  );

  const rootId = "root-page-1";
  const childId = "child-page-1";
  await putRecord(owner, "personal", "pages", rootId, pageRecord(rootId, ownerUser.id, "公开总览", {
    cover_image: {
      path: "files/hero.png",
      owner: ownerUser.id,
      name: "hero.png",
      size: imageBytes.byteLength,
      type: "image/png",
    },
  }));
  const blockRecId = `${rootId.length}_${rootId}_block-img-1`;
  await putRecord(owner, "personal", "blocks", blockRecId, {
    id: "block-img-1",
    page: rootId,
    kind: "file",
    order: 1,
    content: [{ text: "配图" }],
    file: {
      path: "files/block.png",
      owner: ownerUser.id,
      name: "block.png",
      size: blockImageBytes.byteLength,
      type: "image/png",
    },
  });
  await putRecord(owner, "personal", "pages", childId, pageRecord(childId, ownerUser.id, "公开子页", {
    parent_id: rootId,
  }));

  const share = status(await owner.request("/api/shares", { method: "POST", body: { pageId: rootId } }), 201);
  const token = shareTokenFromUrl(share.url);

  // Before promotion: public page + child page + cover & block attachment bytes all work.
  const pubBefore = status(await f.browser().request(`/api/public/${encodeURIComponent(token)}`), 200);
  assert.deepEqual(pubBefore.pages.map((p: Json) => p.id).sort(), [childId, rootId]);
  const fileBeforeRes = await fetch(`${f.url()}/api/public/${encodeURIComponent(token)}/files?path=files%2Fhero.png`);
  assert.equal(fileBeforeRes.status, 200);
  assert.deepEqual(Buffer.from(await fileBeforeRes.arrayBuffer()), imageBytes);
  const blockBeforeRes = await fetch(`${f.url()}/api/public/${encodeURIComponent(token)}/files?path=files%2Fblock.png`);
  assert.equal(blockBeforeRes.status, 200);
  assert.deepEqual(Buffer.from(await blockBeforeRes.arrayBuffer()), blockImageBytes);

  // Both visitors apply before promotion.
  const req1 = status(
    await joiner1.request(`/api/public/${encodeURIComponent(token)}/join-requests`, {
      method: "POST",
      body: { note: "第一位共建者" },
    }),
    201,
  ).request.id;
  const req2 = status(
    await joiner2.request(`/api/public/${encodeURIComponent(token)}/join-requests`, {
      method: "POST",
      body: { note: "第二位只读成员" },
    }),
    201,
  ).request.id;

  // Approve 1st joiner -> personal tree promotes to an ordinary share space while keeping token & attachment alive.
  const res1 = status(
    await owner.request(`/api/shares/join-requests/${req1}/resolve`, {
      method: "POST",
      body: { decision: "approve", role: "editor" },
    }),
    200,
  );
  assert.equal(res1.promoted, true);
  const spaceId = res1.spaceId as string;

  // Original /s/:token and /api/public/:token/files remain 200 for both cover and block files!
  const pubAfter = status(await f.browser().request(`/api/public/${encodeURIComponent(token)}`), 200);
  assert.deepEqual(pubAfter.pages.map((p: Json) => p.id).sort(), [childId, rootId]);
  const fileAfterRes = await fetch(`${f.url()}/api/public/${encodeURIComponent(token)}/files?path=files%2Fhero.png`);
  assert.equal(fileAfterRes.status, 200);
  assert.deepEqual(Buffer.from(await fileAfterRes.arrayBuffer()), imageBytes);
  const blockAfterRes = await fetch(`${f.url()}/api/public/${encodeURIComponent(token)}/files?path=files%2Fblock.png`);
  assert.equal(blockAfterRes.status, 200);
  assert.deepEqual(Buffer.from(await blockAfterRes.arrayBuffer()), blockImageBytes);

  // Joiner 1 now belongs to the new space, can read root/child/file, and can edit content via semantic ops.
  const spaces1 = status(await joiner1.request("/api/spaces"), 200);
  assert.ok(spaces1.some((s: Json) => s.spaceId === spaceId && s.role === "editor"));
  const spaceFileRes = await fetch(`${f.url()}/api/files/${encodeURIComponent(spaceId)}?path=files%2Fhero.png`, {
    headers: { Cookie: joiner1.cookie },
  });
  assert.equal(spaceFileRes.status, 200);
  assert.deepEqual(Buffer.from(await spaceFileRes.arrayBuffer()), imageBytes);

  const joinerToken = await createToken(joiner1, "joiner-writer");
  const detail = status(
    await joiner1.request(`/api/v1/pages/${encodeURIComponent(rootId)}`, { token: joinerToken }),
    200,
  );
  status(
    await joiner1.request(`/api/v1/pages/${encodeURIComponent(rootId)}/operations`, {
      method: "POST",
      token: joinerToken,
      body: {
        requestId: randomUUID(),
        epoch: detail.collaboration.epoch,
        baseSeq: detail.collaboration.seq,
        baseRevision: detail.revision,
        operations: [{ type: "insert_block", afterId: "block-img-1", text: "来自新协作者的新增段落" }],
      },
    }),
    200,
  );

  // Approve 2nd joiner -> joins the SAME spaceId cleanly (`promoted: false`) as viewer.
  const res2 = status(
    await owner.request(`/api/shares/join-requests/${req2}/resolve`, {
      method: "POST",
      body: { decision: "approve", role: "viewer" },
    }),
    200,
  );
  assert.equal(res2.promoted, false);
  assert.equal(res2.spaceId, spaceId);
  assert.equal(res2.role, "viewer");

  const pubJoiner2 = status(await joiner2.request(`/api/public/${encodeURIComponent(token)}`), 200);
  assert.equal(pubJoiner2.viewer.membership, "viewer");
  assert.ok(pubJoiner2.pages.some((p: Json) => JSON.stringify(p).includes("来自新协作者的新增段落")));
});

test("ITEM-78 AC-08: quota deduplication prevents false 413 when promoting personal page with attachment near limit", async (t) => {
  const f = await fixture(t);
  const owner = f.browser(); // first user -> admin
  const visitor = f.browser();
  const ownerUser = await register(owner, "quotaowner");
  await register(visitor, "quotajoiner");

  const payload = Buffer.alloc(24 * 1024, 0x41);
  status(
    await owner.request("/api/files/personal?path=files%2Fspec.bin", {
      method: "PUT",
      raw: payload,
      contentType: "application/octet-stream",
    }),
    200,
  );
  const pageId = "quota-page-1";
  await putRecord(owner, "personal", "pages", pageId, pageRecord(pageId, ownerUser.id, "近限额页面", {
    cover_image: {
      path: "files/spec.bin",
      owner: ownerUser.id,
      name: "spec.bin",
      size: payload.byteLength,
      type: "application/octet-stream",
    },
  }));
  const share = status(await owner.request("/api/shares", { method: "POST", body: { pageId } }), 201);
  const token = shareTokenFromUrl(share.url);

  // Read current usage and set a tight storage limit (> 1x usage, < 2x file payload + records).
  const users = status(await owner.request("/api/admin/users"), 200);
  const currentOwner = users.find((u: Json) => u.id === ownerUser.id);
  const tightLimit = Number(currentOwner.storageBytes) + 4_096;
  assert.ok(tightLimit < Number(currentOwner.storageBytes) + payload.byteLength);

  status(
    await owner.request(`/api/admin/users/${ownerUser.id}/limits`, {
      method: "PATCH",
      body: {
        storageLimit: tightLimit,
        base: {
          storageLimit: currentOwner.storageSource === "custom" ? currentOwner.storageLimit : null,
          teamCreationLimit: currentOwner.teamLimitSource === "custom" ? currentOwner.teamLimit : null,
        },
      },
    }),
    200,
  );

  const reqId = status(
    await visitor.request(`/api/public/${encodeURIComponent(token)}/join-requests`, {
      method: "POST",
      body: { note: "quota test" },
    }),
    201,
  ).request.id;

  const approved = status(
    await owner.request(`/api/shares/join-requests/${reqId}/resolve`, {
      method: "POST",
      body: { decision: "approve", role: "editor" },
    }),
    200,
  );
  assert.equal(approved.promoted, true);
});

test("ITEM-78 AC-07: revoking link, stop-share, trashing, and purge revoke pending requests cleanly", async (t) => {
  const f = await fixture(t);
  const owner = f.browser();
  const visitor = f.browser();
  await register(owner, "lifecycleowner");
  await register(visitor, "lifecyclejoiner");

  // 1. Revoking public link (DELETE /api/shares/:id) marks pending requests revoked.
  const pageA = status(await owner.request("/api/v1/pages", { method: "POST", body: { title: "页A" } }), 201);
  const shareA = status(await owner.request("/api/shares", { method: "POST", body: { pageId: pageA.id } }), 201);
  const tokenA = shareTokenFromUrl(shareA.url);
  const reqA = status(
    await visitor.request(`/api/public/${encodeURIComponent(tokenA)}/join-requests`, { method: "POST", body: {} }),
    201,
  ).request.id;
  status(await owner.request(`/api/shares/${shareA.id}`, { method: "DELETE" }), 200);
  assert.equal(status(await owner.request("/api/shares/join-requests"), 200).length, 0);
  const rowA = f.database((db) => db.prepare("SELECT status FROM share_join_requests WHERE id=?").get(reqA) as { status: string });
  assert.equal(rowA.status, "revoked");

  // 2. stop-share on shared page revokes pending requests.
  const pageB = status(await owner.request("/api/v1/pages", { method: "POST", body: { title: "页B" } }), 201);
  const shareB = status(await owner.request("/api/shares", { method: "POST", body: { pageId: pageB.id } }), 201);
  const tokenB = shareTokenFromUrl(shareB.url);
  const v2 = f.browser();
  await register(v2, "lifecyclejoiner2");
  const reqB1 = status(
    await visitor.request(`/api/public/${encodeURIComponent(tokenB)}/join-requests`, { method: "POST", body: {} }),
    201,
  ).request.id;
  status(
    await owner.request(`/api/shares/join-requests/${reqB1}/resolve`, {
      method: "POST",
      body: { decision: "approve", role: "editor" },
    }),
    200,
  );
  const reqB2 = status(
    await v2.request(`/api/public/${encodeURIComponent(tokenB)}/join-requests`, { method: "POST", body: {} }),
    201,
  ).request.id;
  status(
    await owner.request(`/api/pages/${pageB.id}/transfer`, { method: "POST", body: { action: "stop-share" } }),
    200,
  );
  assert.equal(status(await owner.request("/api/shares/join-requests"), 200).length, 0);
  const rowB2 = f.database((db) => db.prepare("SELECT status FROM share_join_requests WHERE id=?").get(reqB2) as { status: string });
  assert.equal(rowB2.status, "revoked");

  // 3. Archiving & purging target page revokes pending requests and rejects approval.
  const pageC = status(await owner.request("/api/v1/pages", { method: "POST", body: { title: "页C" } }), 201);
  const shareC = status(await owner.request("/api/shares", { method: "POST", body: { pageId: pageC.id } }), 201);
  const tokenC = shareTokenFromUrl(shareC.url);
  const reqC = status(
    await visitor.request(`/api/public/${encodeURIComponent(tokenC)}/join-requests`, { method: "POST", body: {} }),
    201,
  ).request.id;

  const personalRows = status(await owner.request("/api/records/personal/pages"), 200);
  const pageCRow = personalRows.find((r: Json) => r.id === pageC.id).value;
  await owner.structure(`/api/records/personal/pages/${pageC.id}`, {
    method: "POST",
    body: { action: "patch", patch: { archived: true, archived_at: new Date().toISOString() }, base: pageCRow },
  });

  // Approving while archived fails 409 and marks the request revoked.
  assert.equal(
    (await owner.request(`/api/shares/join-requests/${reqC}/resolve`, {
      method: "POST",
      body: { decision: "approve", role: "editor" },
    })).status,
    409,
  );
  const rowC = f.database((db) => db.prepare("SELECT status FROM share_join_requests WHERE id=?").get(reqC) as { status: string });
  assert.equal(rowC.status, "revoked");

  // Also verify purge revokes an active pending request before resolve is even attempted.
  const pageD = status(await owner.request("/api/v1/pages", { method: "POST", body: { title: "页D" } }), 201);
  const shareD = status(await owner.request("/api/shares", { method: "POST", body: { pageId: pageD.id } }), 201);
  const tokenD = shareTokenFromUrl(shareD.url);
  const reqD = status(
    await visitor.request(`/api/public/${encodeURIComponent(tokenD)}/join-requests`, { method: "POST", body: {} }),
    201,
  ).request.id;
  const pageDRow = status(await owner.request("/api/records/personal/pages"), 200).find((r: Json) => r.id === pageD.id).value;
  await owner.structure(`/api/records/personal/pages/${pageD.id}`, {
    method: "POST",
    body: { action: "patch", patch: { archived: true, archived_at: new Date().toISOString() }, base: pageDRow },
  });
  status(await owner.request(`/api/pages/${pageD.id}/purge`, { method: "POST", body: { scope: "personal" } }), 202);
  const rowD = f.database((db) => db.prepare("SELECT status FROM share_join_requests WHERE id=?").get(reqD) as { status: string });
  assert.equal(rowD.status, "revoked");
});

test("ITEM-78 AC-03: GitHub OAuth with share_join redirects back to /s/:token?join=1 and handles collisions via github_signup", async (t) => {
  const stub: GithubStub = await startGithubStub();
  t.after(() => stub.close());
  const f = await fixture(t, { github: githubConfig(stub), registrationOpen: true });

  const owner = f.browser();
  await register(owner, "ghowner");
  const page = status(await owner.request("/api/v1/pages", { method: "POST", body: { title: "GitHub 拉新页" } }), 201);
  const share = status(await owner.request("/api/shares", { method: "POST", body: { pageId: page.id } }), 201);
  const token = shareTokenFromUrl(share.url);

  // 1. Fresh GitHub identity redirects to /s/:token?join=1 with session cookie established.
  const ghGuest = f.browser();
  const identityFresh: StubIdentity = { id: 8001, login: "octojoiner", name: "Octo Joiner" };
  stub.queue.push(identityFresh);
  const authReply1 = await ghGuest.request(`/api/auth/github?share_join=${encodeURIComponent(token)}`);
  const provider1 = redirectTo(authReply1);
  const callback1 = await ghGuest.request(await followProvider(provider1));
  const dest1 = redirectTo(callback1);
  assert.equal(dest1.pathname, `/s/${token}`);
  assert.equal(dest1.searchParams.get("join"), "1");
  assert.equal(dest1.searchParams.get("github_signup"), null);
  assert.equal(dest1.searchParams.get("github"), null);
  status(await ghGuest.request(`/api/public/${encodeURIComponent(token)}/join-requests`, { method: "POST", body: { note: "GitHub 注册" } }), 201);

  // 2. Existing local handle collision returns /s/:token?join=1&github_signup=<ticket>, then signup+join succeeds.
  const collidingLocal = f.browser();
  await register(collidingLocal, "clashlogin");

  const ghClash = f.browser();
  stub.queue.push({ id: 8002, login: "clashlogin", name: "Clash User" });
  const authReply2 = await ghClash.request(`/api/auth/github?share_join=${encodeURIComponent(token)}`);
  const callback2 = await ghClash.request(await followProvider(redirectTo(authReply2)));
  const dest2 = redirectTo(callback2);
  assert.equal(dest2.pathname, `/s/${token}`);
  assert.equal(dest2.searchParams.get("join"), "1");
  const ticket = dest2.searchParams.get("github_signup");
  assert.ok(ticket);

  status(await ghClash.request("/api/auth/github/signup", { method: "POST", body: { ticket } }), 201);
  const joined2 = status(
    await ghClash.request(`/api/public/${encodeURIComponent(token)}/join-requests`, {
      method: "POST",
      body: { note: "同名冲突后加入" },
    }),
    201,
  );
  assert.equal(joined2.status, "pending");
});
