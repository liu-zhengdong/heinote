import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import sharp from "sharp";
import { startServer } from "./helpers/go-server.ts";
import { blockRecordId } from "../src/platform/record-ids.ts";
import { Browser, type Json, type Reply } from "./helpers/github.ts";

type RunningServer = Awaited<ReturnType<typeof startServer>>;
const PASSWORD = "Public-site-password-2026!";

const TEST_HTML_TEMPLATE = `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="UTF-8" />
    <title>小黑笔记</title>
    <meta name="description" content="默认描述" />
  </head>
  <body><div id="root"></div></body>
</html>`;

function status(reply: Reply, expected: number): Json {
  assert.equal(reply.status, expected, `expected ${expected}, got ${reply.status}: ${JSON.stringify(reply.body)}`);
  return reply.body;
}

async function fixture(t: TestContext, options: { publicUrl?: string; trustProxy?: boolean } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "heinote-public-site-"));
  const server: RunningServer = await startServer({
    dataDir: directory,
    port: 0,
    host: "127.0.0.1",
    serveStatic: false,
    htmlTemplate: TEST_HTML_TEMPLATE,
    registrationOpen: true,
    trustProxy: true,
    ...options,
  });
  t.after(async () => {
    await server.close();
    const target = resolve(directory);
    assert.equal(dirname(target), resolve(tmpdir()));
    assert.ok(basename(target).startsWith("heinote-public-site-"));
    await rm(target, { recursive: true, force: true });
  });
  return {
    url: () => server.url,
    browser: () => new Browser(() => server.url),
  };
}

async function register(browser: Browser, handle: string): Promise<Json> {
  return status(
    await browser.request("/api/auth/register", {
      method: "POST",
      body: { handle, displayName: handle.toUpperCase(), password: PASSWORD },
    }),
    201,
  ).user;
}

function pageRecord(id: string, author: string, title: string, fields: Record<string, unknown> = {}) {
  return {
    id,
    title_content: [{ text: title }],
    icon: "",
    kind: "document",
    created_at: "2026-12-11T00:00:00.000Z",
    updated_at: "2026-12-11T00:00:00.000Z",
    created_by: author,
    updated_by: author,
    ...fields,
  };
}

function blockRecord(id: string, page: string, order: number, text: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    page,
    kind: "text",
    order,
    content: [{ text }],
    ...extra,
  };
}

async function putRecord(browser: Browser, scope: string, collection: string, id: string, value: unknown, base?: unknown) {
  return status(
    await browser.structure(`/api/records/${encodeURIComponent(scope)}/${collection}/${id}`, {
      method: "POST",
      body: { action: "put", value, ...(base !== undefined ? { base } : {}) },
    }),
    200,
  );
}

async function fetchHtml(baseUrl: string, path: string, headers: Record<string, string> = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    headers: { Accept: "text/html,application/xhtml+xml", ...headers },
  });
  return { status: res.status, headers: res.headers, text: await res.text() };
}

test("自定义短链：创建、校验边界、冲突 409、与原 token 双通访问及清空", async (t) => {
  const f = await fixture(t);
  const admin = f.browser();
  const user = await register(admin, "alice");
  await putRecord(admin, "personal", "pages", "home-root", pageRecord("home-root", user.id, "小黑官网"));
  await putRecord(admin, "personal", "pages", "other-page", pageRecord("other-page", user.id, "另一页"));

  // Invalid slugs and reserved slugs must be rejected with 400.
  for (const badSlug of ["a", "-home", "home-", "bad--slug", "中文", "has space", "login", "api", "admin"]) {
    status(
      await admin.request("/api/shares", {
        method: "POST",
        body: { pageId: "home-root", slug: badSlug },
      }),
      400,
    );
  }

  // Valid slug normalizes to lowercase and returns clean /s/<slug> url.
  const share = status(
    await admin.request("/api/shares", {
      method: "POST",
      body: { pageId: "home-root", slug: "  HeiNote-Home  " },
    }),
    201,
  );
  assert.equal(share.slug, "heinote-home");
  assert.equal(share.url, "/s/heinote-home");
  assert.ok(typeof share.token === "string" && share.token.length >= 16);

  // Duplicate slug across shares returns 409.
  status(
    await admin.request("/api/shares", {
      method: "POST",
      body: { pageId: "other-page", slug: "heinote-home" },
    }),
    409,
  );

  // Both /api/public/<slug> and /api/public/<token> resolve the same published page.
  const guest = f.browser();
  const bySlug = status(await guest.request("/api/public/heinote-home"), 200);
  const byToken = status(await guest.request(`/api/public/${encodeURIComponent(share.token)}`), 200);
  assert.equal(bySlug.title, "小黑官网");
  assert.equal(byToken.title, "小黑官网");
  assert.equal(bySlug.share.slug, "heinote-home");
  assert.equal(bySlug.share.token, share.token);

  // Update slug, then clear slug back to random token URL.
  const renamed = status(
    await admin.request(`/api/shares/${share.id}`, {
      method: "PATCH",
      body: { slug: "docs" },
    }),
    200,
  );
  assert.equal(renamed.slug, "docs");
  assert.equal(renamed.url, "/s/docs");
  status(await guest.request("/api/public/heinote-home"), 404);
  status(await guest.request("/api/public/docs"), 200);

  const cleared = status(
    await admin.request(`/api/shares/${share.id}`, {
      method: "PATCH",
      body: { slug: "" },
    }),
    200,
  );
  assert.equal(cleared.slug, null);
  assert.equal(cleared.url, `/s/${share.token}`);
  status(await guest.request("/api/public/docs"), 404);
  status(await guest.request(`/api/public/${encodeURIComponent(share.token)}`), 200);
});

test("网站模式与站点公开首页：去共建入口、管理员权限校验、未登录根路径渲染与安全降级", async (t) => {
  const f = await fixture(t);
  const proxyHeaders = { "X-Forwarded-Proto": "https", "X-Forwarded-Host": "site.example.com" };
  const admin = f.browser();
  const adminUser = await register(admin, "owner");
  const member = f.browser();
  const memberUser = await register(member, "bob");
  assert.equal(adminUser.siteRole, "admin");
  assert.equal(memberUser.siteRole, "user");

  const rootRec = pageRecord("site-root", adminUser.id, "小黑笔记官网");
  await putRecord(admin, "personal", "pages", "site-root", rootRec);
  await putRecord(
    admin,
    "personal",
    "blocks",
    blockRecordId("site-root", "b-root"),
    blockRecord("b-root", "site-root", 1, "数据完全归自己的自托管知识库与 AI Agent 工作台。"),
  );
  await putRecord(admin, "personal", "pages", "site-guide", pageRecord("site-guide", adminUser.id, "快速部署", { parent_id: "site-root" }));
  await putRecord(
    admin,
    "personal",
    "blocks",
    blockRecordId("site-guide", "b-guide"),
    blockRecord("b-guide", "site-guide", 1, "使用 Docker 一键启动，五分钟部署你的个人知识库。"),
  );
  await putRecord(member, "personal", "pages", "bob-page", pageRecord("bob-page", memberUser.id, "Bob 笔记"));

  // Non-admin cannot set site home.
  status(
    await member.request("/api/shares", {
      method: "POST",
      body: { pageId: "bob-page", isSiteHome: true },
    }),
    403,
  );
  const bobShare = status(
    await member.request("/api/shares", {
      method: "POST",
      body: { pageId: "bob-page" },
    }),
    201,
  );
  status(
    await member.request(`/api/shares/${bobShare.id}`, {
      method: "PATCH",
      body: { isSiteHome: true },
    }),
    403,
  );

  // Admin creates a site-mode share and sets it as site home.
  const siteShare = status(
    await admin.request("/api/shares", {
      method: "POST",
      body: { pageId: "site-root", slug: "home", presentation: "site", chatMode: "hidden", isSiteHome: true },
    }),
    201,
  );
  assert.equal(siteShare.presentation, "site");
  assert.equal(siteShare.isSiteHome, true);

  // Site mode disables public join requests on both metadata and endpoint.
  const pub = status(await member.request("/api/public/home"), 200);
  assert.equal(pub.share.presentation, "site");
  assert.equal(pub.share.allowJoin, false);
  assert.equal(pub.share.isSiteHome, true);
  const joinBlocked = status(
    await member.request("/api/public/home/join-requests", { method: "POST", body: { note: "hi" } }),
    403,
  );
  assert.equal(joinBlocked.code, "join_disabled");

  // Unauthenticated GET / serves the public site HTML with OG Meta and boot meta.
  const rootHtml = await fetchHtml(f.url(), "/", proxyHeaders);
  assert.equal(rootHtml.status, 200);
  assert.equal(rootHtml.headers.get("x-heinote-public-share"), "1");
  assert.match(rootHtml.headers.get("cache-control") ?? "", /no-store/i);
  assert.match(rootHtml.text, /<title>小黑笔记官网<\/title>/);
  assert.match(rootHtml.text, /<meta property="og:title" content="小黑笔记官网" \/>/);
  assert.match(rootHtml.text, /<meta property="og:description" content="数据完全归自己的自托管知识库与 AI Agent 工作台。" \/>/);
  assert.match(rootHtml.text, /<meta property="og:url" content="https:\/\/site\.example\.com\/" \/>/);
  assert.match(rootHtml.text, /<meta name="heinote-public-share" content="home" \/>/);

  // Unauthenticated GET /?page=site-guide serves subpage-specific OG Meta.
  const subHtml = await fetchHtml(f.url(), "/?page=site-guide", proxyHeaders);
  assert.equal(subHtml.status, 200);
  assert.match(subHtml.text, /<title>快速部署 · 小黑笔记官网<\/title>/);
  assert.match(subHtml.text, /<meta property="og:description" content="使用 Docker 一键启动，五分钟部署你的个人知识库。" \/>/);
  assert.match(subHtml.text, /<meta property="og:url" content="https:\/\/site\.example\.com\/\?page=site-guide" \/>/);

  // Agent Accept: text/markdown on GET / still receives llms.txt onboarding.
  const agentGuide = await fetch(`${f.url()}/`, { headers: { Accept: "text/markdown" } });
  assert.equal(agentGuide.status, 200);
  assert.match(agentGuide.headers.get("content-type") ?? "", /text\/markdown/i);

  // Unauthenticated GET /login never injects heinote-public-share so owners can always sign in.
  const loginHtml = await fetchHtml(f.url(), "/login");
  assert.equal(loginHtml.status, 200);
  assert.doesNotMatch(loginHtml.text, /heinote-public-share/);

  // Workspace auth/action queries on / are never hijacked by public site home.
  const authReqHtml = await fetchHtml(f.url(), "/?auth_request=req12345678");
  assert.equal(authReqHtml.status, 200);
  assert.doesNotMatch(authReqHtml.text, /heinote-public-share/);

  // Signed-in owner visiting GET / gets the normal workspace shell, not the public site.
  const signedInRoot = await fetchHtml(f.url(), "/", { Cookie: admin.cookie });
  assert.equal(signedInRoot.status, 200);
  assert.doesNotMatch(signedInRoot.text, /heinote-public-share/);

  // Moving the root page to trash gracefully falls back to normal shell (no 500).
  const trashedRoot = pageRecord("site-root", adminUser.id, "小黑笔记官网", { archived: true, archived_at: "2026-12-11T01:00:00.000Z" });
  await putRecord(admin, "personal", "pages", "site-root", trashedRoot, rootRec);
  const trashedFallback = await fetchHtml(f.url(), "/");
  assert.equal(trashedFallback.status, 200);
  assert.doesNotMatch(trashedFallback.text, /heinote-public-share/);

  // Deleting the site-home share clears publicHomeShareId cleanly.
  await putRecord(admin, "personal", "pages", "site-root", rootRec, trashedRoot);
  status(await admin.request(`/api/shares/${siteShare.id}`, { method: "DELETE" }), 200);
  const afterDelete = await fetchHtml(f.url(), "/");
  assert.equal(afterDelete.status, 200);
  assert.doesNotMatch(afterDelete.text, /heinote-public-share/);
});

test("服务端 OG Meta：封面图/正文图提取、无图兜底与 HTML 属性 XSS 转义", async (t) => {
  const f = await fixture(t);
  const proxyHeaders = { "X-Forwarded-Proto": "https", "X-Forwarded-Host": "notes.example.com" };
  const owner = f.browser();
  const user = await register(owner, "carol");

  const png = await sharp({
    create: { width: 8, height: 8, channels: 4, background: { r: 79, g: 138, b: 81, alpha: 1 } },
  }).png().toBuffer();

  const upload = await owner.request("/api/files/personal?path=files%2Fhero.png", {
    method: "PUT",
    raw: png,
    contentType: "image/png",
  });
  status(upload, 200);
  const storedCover = {
    path: "files/hero.png",
    name: "hero.png",
    type: "image/png",
    size: png.length,
    owner: user.id,
  };

  await putRecord(
    owner,
    "personal",
    "pages",
    "xss-root",
    pageRecord("xss-root", user.id, `演示 "引用" <script>alert(1)</script>`, { cover_image: storedCover }),
  );
  await putRecord(
    owner,
    "personal",
    "blocks",
    blockRecordId("xss-root", "b-xss"),
    blockRecord("b-xss", "xss-root", 1, `简介包含 <img onerror="x"> & 引号 "test"`),
  );
  await putRecord(
    owner,
    "personal",
    "pages",
    "plain-child",
    pageRecord("plain-child", user.id, "纯文字子页", { parent_id: "xss-root" }),
  );

  status(
    await owner.request("/api/shares", {
      method: "POST",
      body: { pageId: "xss-root", slug: "showcase" },
    }),
    201,
  );

  // Root page uses cover_image with summary_large_image and escapes all HTML/attribute chars.
  const rootHtml = await fetchHtml(f.url(), "/s/showcase", proxyHeaders);
  assert.equal(rootHtml.status, 200);
  assert.doesNotMatch(rootHtml.text, /<script>alert\(1\)<\/script>/);
  assert.match(rootHtml.text, /<title>演示 "引用" &lt;script&gt;alert\(1\)&lt;\/script&gt; · 小黑笔记<\/title>/);
  assert.match(rootHtml.text, /<meta name="twitter:card" content="summary_large_image" \/>/);
  assert.match(
    rootHtml.text,
    new RegExp(`og:image" content="https://notes\\.example\\.com/api/public/showcase/files\\?path=${encodeURIComponent(storedCover.path).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`),
  );
  assert.match(rootHtml.text, /简介包含 &lt;img onerror=&quot;x&quot;&gt; &amp; 引号 &quot;test&quot;/);

  // Child page without own image inherits root cover_image; canonical reflects ?page=.
  const childHtml = await fetchHtml(f.url(), "/s/showcase?page=plain-child", proxyHeaders);
  assert.equal(childHtml.status, 200);
  assert.match(childHtml.text, /<title>纯文字子页 · 小黑笔记<\/title>/);
  assert.match(childHtml.text, /<link rel="canonical" href="https:\/\/notes\.example\.com\/s\/showcase\?page=plain-child" \/>/);

  // Standalone page without any image falls back to apple-touch-icon + summary card.
  await putRecord(owner, "personal", "pages", "no-img", pageRecord("no-img", user.id, "无图文档"));
  status(
    await owner.request("/api/shares", {
      method: "POST",
      body: { pageId: "no-img", slug: "plain-doc" },
    }),
    201,
  );
  const plainHtml = await fetchHtml(f.url(), "/s/plain-doc", proxyHeaders);
  assert.equal(plainHtml.status, 200);
  assert.match(plainHtml.text, /<meta name="twitter:card" content="summary" \/>/);
  assert.match(plainHtml.text, /<meta property="og:image" content="https:\/\/notes\.example\.com\/brand\/apple-touch-icon\.png" \/>/);
});

test("公开分享加载与 SEO：SSR 语义正文、首屏内联数据、封面预加载、JSON-LD、Markdown 协商、robots/sitemap 与缓存失效", async (t) => {
  const f = await fixture(t);
  const proxyHeaders = { "X-Forwarded-Proto": "https", "X-Forwarded-Host": "site.example.com" };
  const admin = f.browser();
  const user = await register(admin, "seoowner");

  const png = await sharp({
    create: { width: 8, height: 8, channels: 4, background: { r: 79, g: 138, b: 81, alpha: 1 } },
  }).png().toBuffer();
  status(
    await admin.request("/api/files/personal?path=files%2Fcover.png", {
      method: "PUT",
      raw: png,
      contentType: "image/png",
    }),
    200,
  );
  const cover = {
    path: "files/cover.png",
    name: "cover.png",
    type: "image/png",
    size: png.length,
    owner: user.id,
  };

  const rootRec = pageRecord("seo-root", user.id, "小黑笔记官网", { cover_image: cover });
  await putRecord(admin, "personal", "pages", "seo-root", rootRec);
  const rootBlock = blockRecord("b-seo-root", "seo-root", 1, "面向 AI Agent 的原生自托管知识库。");
  await putRecord(admin, "personal", "blocks", blockRecordId("seo-root", "b-seo-root"), rootBlock);
  await putRecord(admin, "personal", "pages", "seo-child", pageRecord("seo-child", user.id, "安装指南", { parent_id: "seo-root" }));
  await putRecord(
    admin,
    "personal",
    "blocks",
    blockRecordId("seo-child", "b-seo-child"),
    blockRecord("b-seo-child", "seo-child", 1, "运行 docker compose up -d 即可启动。"),
  );
  // Create a normal private-token share that must NOT leak into sitemap.xml.
  await putRecord(admin, "personal", "pages", "unlisted-page", pageRecord("unlisted-page", user.id, "私密分享草稿"));
  const unlistedShare = status(
    await admin.request("/api/shares", {
      method: "POST",
      body: { pageId: "unlisted-page" },
    }),
    201,
  );

  // Publish site-mode share with slug "home" (not siteRoot yet).
  status(
    await admin.request("/api/shares", {
      method: "POST",
      body: { pageId: "seo-root", slug: "home", presentation: "site", chatMode: "hidden" },
    }),
    201,
  );

  // 1. Anonymous HTML contains SSR semantic content, nav links, hero preload, JSON-LD, and inline bootstrap JSON.
  const html = await fetchHtml(f.url(), "/s/home", proxyHeaders);
  assert.equal(html.status, 200);
  assert.match(html.headers.get("vary") ?? "", /Accept/i);
  assert.match(html.headers.get("vary") ?? "", /Cookie/i);
  assert.match(html.text, /<h1>小黑笔记官网<\/h1>/);
  assert.match(html.text, /<p>面向 AI Agent 的原生自托管知识库。<\/p>/);
  assert.match(html.text, /<a href="\/s\/home\?page=seo-child">安装指南<\/a>/);
  assert.match(html.text, /<link rel="preload" as="image" href="\/api\/public\/home\/files\?path=files%2Fcover\.png" fetchpriority="high" \/>/);
  assert.match(html.text, /<link rel="alternate" type="text\/markdown" href="https:\/\/site\.example\.com\/s\/home\?format=md" \/>/);
  assert.match(html.text, /<script type="application\/ld\+json">[\s\S]*"@type":"WebSite"[\s\S]*"@type":"Article"[\s\S]*<\/script>/);
  assert.match(html.text, /<script id="heinote-public-bootstrap" type="application\/json">[\s\S]*"title":"小黑笔记官网"[\s\S]*<\/script>/);
  assert.doesNotMatch(html.text, /<noscript>/);

  // 2. Subpage HTML contains BreadcrumbList JSON-LD and subpage SSR content.
  const childHtml = await fetchHtml(f.url(), "/s/home?page=seo-child", proxyHeaders);
  assert.equal(childHtml.status, 200);
  assert.match(childHtml.text, /<h1>安装指南<\/h1>/);
  assert.match(childHtml.text, /运行 docker compose up -d 即可启动。/);
  assert.match(childHtml.text, /"@type":"BreadcrumbList"/);

  // 3. Signed-in viewer does NOT receive anonymous bootstrap JSON (avoids caching personalized viewer state).
  const signedInHtml = await fetchHtml(f.url(), "/s/home", { ...proxyHeaders, Cookie: admin.cookie });
  assert.equal(signedInHtml.status, 200);
  assert.doesNotMatch(signedInHtml.text, /id="heinote-public-bootstrap"/);

  // 4. Explicit Markdown negotiation (`Accept: text/markdown` and `?format=md`), while `*/*` still gets HTML.
  const mdByAccept = await fetch(`${f.url()}/s/home`, { headers: { ...proxyHeaders, Accept: "text/markdown" } });
  assert.equal(mdByAccept.status, 200);
  assert.match(mdByAccept.headers.get("content-type") ?? "", /text\/markdown/i);
  const mdBody = await mdByAccept.text();
  assert.match(mdBody, /^# 小黑笔记官网/);
  assert.match(mdBody, /面向 AI Agent 的原生自托管知识库。/);
  assert.match(mdBody, /\[安装指南\]\(https:\/\/site\.example\.com\/s\/home\?page=seo-child\)/);

  const mdByQuery = await fetch(`${f.url()}/s/home?format=md`, { headers: { ...proxyHeaders, Accept: "text/html" } });
  assert.equal(mdByQuery.status, 200);
  assert.match(mdByQuery.headers.get("content-type") ?? "", /text\/markdown/i);

  const wildcardRes = await fetch(`${f.url()}/s/home`, { headers: { ...proxyHeaders, Accept: "*/*" } });
  assert.equal(wildcardRes.status, 200);
  assert.match(wildcardRes.headers.get("content-type") ?? "", /text\/html/i);
  assert.match(await wildcardRes.text(), /<meta property="og:title" content="小黑笔记官网" \/>/);

  // 5. Public file serves public cache header and succeeds via O(1) cached file ref map.
  const fileRes = await fetch(`${f.url()}/api/public/home/files?path=files%2Fcover.png`);
  assert.equal(fileRes.status, 200);
  assert.match(fileRes.headers.get("cache-control") ?? "", /public/i);
  assert.match(fileRes.headers.get("cache-control") ?? "", /max-age=3600/);

  // 6. robots.txt and sitemap.xml return proper MIME types and never leak unlisted shares.
  const robotsRes = await fetch(`${f.url()}/robots.txt`, { headers: proxyHeaders });
  assert.equal(robotsRes.status, 200);
  assert.match(robotsRes.headers.get("content-type") ?? "", /text\/plain/i);
  const robotsText = await robotsRes.text();
  assert.match(robotsText, /Disallow: \/api\//);
  assert.match(robotsText, /Sitemap: https:\/\/site\.example\.com\/sitemap\.xml/);

  const sitemapRes = await fetch(`${f.url()}/sitemap.xml`, { headers: proxyHeaders });
  assert.equal(sitemapRes.status, 200);
  assert.match(sitemapRes.headers.get("content-type") ?? "", /application\/xml/i);
  const sitemapXml = await sitemapRes.text();
  assert.match(sitemapXml, /<loc>https:\/\/site\.example\.com\/s\/home<\/loc>/);
  assert.match(sitemapXml, /<loc>https:\/\/site\.example\.com\/s\/home\?page=seo-child<\/loc>/);
  assert.doesNotMatch(sitemapXml, new RegExp(String(unlistedShare.token)));
  assert.doesNotMatch(sitemapXml, /unlisted-page/);

  // 7. Share-tree cache invalidates immediately when a block is updated.
  const updatedBlock = blockRecord("b-seo-root", "seo-root", 1, "已实时更新的最新首页介绍。");
  await putRecord(admin, "personal", "blocks", blockRecordId("seo-root", "b-seo-root"), updatedBlock, rootBlock);
  const freshHtml = await fetchHtml(f.url(), "/s/home", proxyHeaders);
  assert.match(freshHtml.text, /已实时更新的最新首页介绍。/);
  assert.doesNotMatch(freshHtml.text, /面向 AI Agent 的原生自托管知识库。/);
});
