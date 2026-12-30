import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { startServer } from "./helpers/go-server.ts";

class TestClient {
  cookie = "";
  constructor(private readonly baseUrl: () => string) {}

  async json(path: string, opts: { method?: string; body?: unknown; token?: string } = {}) {
    const res = await fetch(this.baseUrl() + path, {
      method: opts.method ?? "GET",
      headers: {
        Origin: this.baseUrl(),
        ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : this.cookie ? { Cookie: this.cookie } : {}),
        ...(opts.body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      redirect: "manual",
    });
    if (!opts.token) {
      for (const entry of res.headers.getSetCookie()) {
        const first = entry.split(";", 1)[0];
        if (first.startsWith("notes_session=")) this.cookie = /max-age=0/i.test(entry) ? "" : first;
      }
    }
    const text = await res.text();
    return { status: res.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : null, raw: text, headers: res.headers };
  }

  async text(path: string, token: string) {
    const res = await fetch(this.baseUrl() + path, {
      headers: { Authorization: `Bearer ${token}` },
    });
    return { status: res.status, text: await res.text(), contentType: res.headers.get("content-type") ?? "" };
  }
}

async function setupServer(t: TestContext) {
  const dataDir = await mkdtemp(join(tmpdir(), "heinote-slides-test-"));
  const handle = await startServer({ dataDir, port: 0, host: "127.0.0.1", serveStatic: false });
  const baseUrl = `http://127.0.0.1:${handle.port}`;
  const client = new TestClient(() => baseUrl);
  t.after(async () => {
    await handle.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  const reg = await client.json("/api/auth/register", {
    method: "POST",
    body: { handle: "presenter", password: "password123", displayName: "Presenter" },
  });
  assert.equal(reg.status, 201);

  const tok = await client.json("/api/tokens", {
    method: "POST",
    body: { name: "slides-agent", access: "write" },
  });
  assert.equal(tok.status, 201);
  return { client, token: String(tok.body!.token) };
}

test("Agent can create multi-slide deck, inspect geometry lint, render SVG, semantically edit, and chat with slide quote", async (t) => {
  const { client, token } = await setupServer(t);

  // 1. Create a 2-slide deck atomically
  const created = await client.json("/api/v1/pages", {
    method: "POST",
    token,
    body: {
      kind: "slides",
      title: "季度技术分享",
      slides: { theme: "sand", transition: "slide", show_public_notes: true },
      deck: [
        { title: "零依赖共编引擎", layout: "cover", subtitle: "2026 Q4 架构分享", notes: "开场 1 分钟介绍背景" },
        {
          title: "性能对比",
          layout: "table",
          columns: ["指标", "旧方案", "新方案"],
          rows: [["体积", "68 KB", "7.9 KB"], ["延迟", "41 ms", "3.8 ms"]],
          notes: "重点讲延迟降低 10 倍",
        },
      ],
    },
  });
  assert.equal(created.status, 201);
  const pageId = String(created.body!.id);

  // 2. Structured GET /slides
  const deckRes = await client.json(`/api/v1/pages/${pageId}/slides`, { token });
  assert.equal(deckRes.status, 200);
  assert.equal(deckRes.body!.theme, "sand");
  assert.equal(deckRes.body!.slideCount, 2);
  const slides = deckRes.body!.slides as Array<Record<string, unknown>>;
  assert.equal(slides.length, 2);
  assert.deepEqual(slides[0].warnings, []);
  assert.equal(slides[1].notes, "重点讲延迟降低 10 倍");

  // 3. Vector SVG visual preview endpoint
  const svgRes = await client.text(`/api/v1/pages/${pageId}/slides/2/svg`, token);
  assert.equal(svgRes.status, 200);
  assert.ok(svgRes.contentType.includes("image/svg+xml"));
  assert.ok(svgRes.text.includes("<svg "));
  assert.ok(svgRes.text.includes("7.9 KB"));

  // 4. Markdown projection includes both slides & speaker notes
  const mdRes = await client.json(`/api/v1/pages/${pageId}/markdown`, { token });
  assert.equal(mdRes.status, 200);
  const md = String(mdRes.body!.markdown);
  assert.ok(md.includes("## 第 1 页"));
  assert.ok(md.includes("## 第 2 页"));
  assert.ok(md.includes("重点讲延迟降低 10 倍"));

  // 5. Semantic mutations: add slide, upsert anchored edge, trigger overlap warning, then relayout to fix
  const editRes = await client.json(`/api/v1/pages/${pageId}/slides`, {
    method: "POST",
    token,
    body: {
      requestId: "slides-req-1",
      operations: [
        { type: "add_slide", slide: { id: "sld_arch", title: "架构图解", layout: "split-left", body: "- 左图右文说明", notes: "拖图试箭头" } },
        {
          type: "upsert_element",
          slide: "sld_arch",
          element: { id: "el_box", kind: "shape", shape: "rect", text: "重点框", frame: { x: 100, y: 200, w: 400, h: 120, z: 5 } },
        },
      ],
    },
  });
  assert.equal(editRes.status, 200);
  assert.equal(editRes.body!.slideCount, 3);
  const s3 = (editRes.body!.slides as Array<Record<string, unknown>>)[2];
  assert.ok((s3.warnings as unknown[]).length >= 1, "expected overlap warning when placing shape on top of media card");

  // Fix via relayout_slide
  const fixedRes = await client.json(`/api/v1/pages/${pageId}/slides`, {
    method: "POST",
    token,
    body: {
      operations: [{ type: "relayout_slide", slide: "sld_arch", layout: "split-right" }],
    },
  });
  assert.equal(fixedRes.status, 200);
  const s3Fixed = (fixedRes.body!.slides as Array<Record<string, unknown>>)[2];
  assert.equal(s3Fixed.layout, "split-right");
  assert.deepEqual(s3Fixed.warnings, []);

  // 6. Reuse page chat room on slides page with quote anchored to slide block
  const msgRes = await client.json(`/api/v1/pages/${pageId}/messages`, {
    method: "POST",
    token,
    body: { body: "第 3 页右图左文很清晰！", quoteBlockId: "sld_arch" },
  });
  assert.equal(msgRes.status, 201);
});

test("Agent can build brief consulting slide with structured colored runs and frameless SVG graphics embedded in preview", async (t) => {
  const { client, token } = await setupServer(t);

  // Upload a transparent SVG graphic attachment
  const svgBytes = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 120"><polygon points="30,10 370,10 400,110 0,110" fill="#eef0f3"/></svg>`;
  const uploadRes = await fetch(
    (client as unknown as { baseUrl: () => string }).baseUrl() + "/api/v1/files/personal?name=platform.svg",
    {
      method: "PUT",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "image/svg+xml" },
      body: svgBytes,
    },
  );
  assert.equal(uploadRes.status, 201);
  const uploadedFile = (await uploadRes.json()) as Record<string, unknown>;

  const created = await client.json("/api/v1/pages", {
    method: "POST",
    token,
    body: {
      kind: "slides",
      title: "咨询汇报页",
      slides: { theme: "brief", transition: "none" },
      deck: [
        {
          id: "sld_exec",
          title: "AI 价值兑现",
          layout: "blank",
          elements: [
            {
              id: "hdr",
              kind: "card",
              color: "red",
              frame: { x: 60, y: 42, w: 1480, h: 64, z: 3 },
              blocks: [{ kind: "heading1", text: "AI价值兑现需要重构人机组织" }],
            },
            {
              id: "kpi_band",
              kind: "shape",
              shape: "rect",
              color: "gray_background",
              frame: { x: 60, y: 150, w: 1480, h: 68, z: 1 },
            },
            {
              id: "kpi_text",
              kind: "card",
              frame: { x: 80, y: 162, w: 460, h: 46, z: 3 },
              blocks: [
                {
                  kind: "heading4",
                  runs: [
                    { text: "80% ", marks: { bold: true, color: "red" } },
                    { text: "受访者自报个人生产率提高", marks: { bold: true } },
                  ],
                },
              ],
            },
            {
              id: "trapezoid_svg",
              kind: "image",
              frame: { x: 60, y: 630, w: 1480, h: 190, z: 1 },
              file: uploadedFile,
            },
            {
              id: "pillar_1",
              kind: "card",
              frame: { x: 140, y: 660, w: 300, h: 130, z: 3 },
              blocks: [
                { kind: "heading4", align: "center", text: "聚焦高价值业务域" },
                { kind: "text", align: "center", text: "重构流程与运营" },
              ],
            },
          ],
        },
      ],
    },
  });
  assert.equal(created.status, 201);
  const pageId = String(created.body!.id);

  const deckRes = await client.json(`/api/v1/pages/${pageId}/slides`, { token });
  assert.equal(deckRes.status, 200);
  assert.equal(deckRes.body!.theme, "brief");
  const slide1 = (deckRes.body!.slides as Array<Record<string, unknown>>)[0];
  assert.deepEqual(slide1.warnings, []);

  const svgRes = await client.text(`/api/v1/pages/${pageId}/slides/1/svg`, token);
  assert.equal(svgRes.status, 200);
  assert.ok(svgRes.text.includes("#b81d24"), "brief theme red accent expected in SVG");
  assert.ok(svgRes.text.includes("data:image/svg+xml;base64,"), "uploaded SVG graphic should be embedded in slide preview");
  assert.ok(svgRes.text.includes("聚焦高价值业务域"));

  // Add the 3 consulting skeletons and verify zero geometry lint warnings + .pptx export endpoint
  const skelRes = await client.json(`/api/v1/pages/${pageId}/slides`, {
    method: "POST",
    token,
    body: {
      operations: [
        { type: "add_slide", slide: { title: "KPI 总览", layout: "kpi-strip" } },
        { type: "add_slide", slide: { title: "标杆案例", layout: "brief-case" } },
        { type: "add_slide", slide: { title: "四支柱落位", layout: "pillars" } },
      ],
    },
  });
  assert.equal(skelRes.status, 200);
  const allSlides = skelRes.body!.slides as Array<Record<string, unknown>>;
  assert.equal(allSlides.length, 4);
  for (const s of allSlides) {
    assert.deepEqual(s.warnings, [], `expected 0 warnings on slide ${String(s.title)}`);
  }

  const pptxRes = await fetch(
    (client as unknown as { baseUrl: () => string }).baseUrl() + `/api/v1/pages/${pageId}/slides/pptx`,
    { headers: { Authorization: `Bearer ${token}` } },
  );
  assert.equal(pptxRes.status, 200);
  assert.ok((pptxRes.headers.get("content-type") ?? "").includes("presentationml.presentation"));
  const pptxBytes = new Uint8Array(await pptxRes.arrayBuffer());
  assert.equal(pptxBytes[0], 0x50); // 'P'
  assert.equal(pptxBytes[1], 0x4b); // 'K'
  const textView = new TextDecoder("latin1").decode(pptxBytes);
  assert.ok(textView.includes("ppt/slides/slide1.xml"));
  assert.ok(textView.includes("ppt/slides/slide4.xml"));
  assert.ok(textView.includes("ppt/media/image1.svg"));
});
