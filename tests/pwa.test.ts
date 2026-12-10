import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { startServer } from "../server/index.ts";

type RunningServer = Awaited<ReturnType<typeof startServer>>;

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "heinote-pwa-"));
  const server: RunningServer = await startServer({ dataDir: directory, port: 0, host: "127.0.0.1" });
  t.after(async () => {
    await server.close();
    const target = resolve(directory);
    assert.equal(dirname(target), resolve(tmpdir()));
    assert.ok(basename(target).startsWith("heinote-pwa-"));
    await rm(target, { recursive: true, force: true });
  });
  return server;
}

test("UC-72: manifest.webmanifest 与 sw.js 带 no-cache 响应头与正确类型", async (t) => {
  const server = await fixture(t);

  const manifestRes = await fetch(`${server.url}/manifest.webmanifest`);
  assert.equal(manifestRes.status, 200);
  assert.equal(manifestRes.headers.get("cache-control"), "no-cache");
  assert.match(manifestRes.headers.get("content-type") ?? "", /application\/manifest\+json/);

  const manifest = await manifestRes.json() as {
    id: string;
    start_url: string;
    display: string;
    launch_handler?: { client_mode?: string[] };
    protocol_handlers?: Array<{ protocol: string; url: string }>;
    icons: Array<{ src: string; sizes: string; purpose?: string }>;
    shortcuts: Array<{ url: string }>;
    share_target: { action: string; method: string; enctype: string };
  };
  assert.equal(manifest.id, "/");
  assert.equal(manifest.start_url, "/");
  assert.equal(manifest.display, "standalone");
  assert.ok(manifest.launch_handler?.client_mode?.includes("focus-existing"));
  assert.ok(manifest.protocol_handlers?.some((item) => item.protocol === "web+heinote" && item.url === "/?protocol=%s"));
  assert.ok(manifest.icons.some((icon) => icon.sizes === "192x192" && icon.purpose === "any"));
  assert.ok(manifest.icons.some((icon) => icon.sizes === "512x512" && icon.purpose === "any"));
  assert.ok(manifest.icons.some((icon) => icon.sizes === "192x192" && icon.purpose === "maskable"));
  assert.ok(manifest.icons.some((icon) => icon.sizes === "512x512" && icon.purpose === "maskable"));
  assert.ok(manifest.shortcuts.some((item) => item.url === "/?action=memo"));
  assert.ok(manifest.shortcuts.some((item) => item.url === "/?action=new"));
  assert.equal(manifest.share_target.action, "/share-target");
  assert.equal(manifest.share_target.method, "POST");

  const swRes = await fetch(`${server.url}/sw.js`);
  assert.equal(swRes.status, 200);
  assert.equal(swRes.headers.get("cache-control"), "no-cache");
  assert.equal(swRes.headers.get("service-worker-allowed"), "/");
  assert.match(swRes.headers.get("content-type") ?? "", /javascript/);
  const swText = await swRes.text();
  assert.match(swText, /Accept:\s*"text\/html"/);
  assert.match(swText, /\/api\//);
});

test("UC-72: GET / 保持内容协商且 HTML 包含 manifest 与移动元标签", async (t) => {
  const distIndex = resolve(process.cwd(), "dist/index.html");
  if (!existsSync(distIndex)) {
    t.skip("dist/index.html not built yet");
    return;
  }
  const server = await fixture(t);

  const htmlRes = await fetch(`${server.url}/`, { headers: { Accept: "text/html" } });
  assert.equal(htmlRes.status, 200);
  assert.match(htmlRes.headers.get("content-type") ?? "", /text\/html/);
  const html = await htmlRes.text();
  assert.match(html, /<link rel="manifest" href="\/manifest\.webmanifest"/);
  assert.match(html, /apple-mobile-web-app-capable/);

  const mdRes = await fetch(`${server.url}/`, { headers: { Accept: "*/*" } });
  assert.equal(mdRes.status, 200);
  assert.match(mdRes.headers.get("content-type") ?? "", /text\/markdown/);
});

test("UC-72: /share-target 服务端兜底允许跨站表单并 303 重定向至 /?action=share", async (t) => {
  const server = await fixture(t);

  const body = new URLSearchParams({
    title: "分享标题",
    text: "分享正文",
    url: "https://example.com/article",
  });
  const postRes = await fetch(`${server.url}/share-target`, {
    method: "POST",
    redirect: "manual",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "Sec-Fetch-Site": "cross-site",
      Origin: "https://external-app.example",
    },
    body,
  });
  assert.equal(postRes.status, 303);
  const location = postRes.headers.get("location") ?? "";
  const target = new URL(location, server.url);
  assert.equal(target.pathname, "/");
  assert.equal(target.searchParams.get("action"), "share");
  assert.equal(target.searchParams.get("title"), "分享标题");
  assert.equal(target.searchParams.get("text"), "分享正文");
  assert.equal(target.searchParams.get("url"), "https://example.com/article");
});
