#!/usr/bin/env npx tsx
/**
 * HeiNote Server / SQLite / FTS5 / OT / HTTP hot-path micro-benchmark runner.
 * Exercises the pure-Go backend binary and frontend OT kernel in an isolated
 * temporary workspace; zero third-party benchmark libraries.
 *
 * Output: JSON payload to stdout (or --out <file>) consumed by `scripts/bench/run.mjs`
 * and `scripts/bench/record.mjs`.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance, PerformanceObserver } from "node:perf_hooks";
import { applyTextOps, diffRichText, transformTextPair } from "../../src/collaboration/ot/text.ts";
import type { RichText } from "../../src/core/types.ts";
import { startServer } from "../../tests/helpers/go-server.ts";

interface BenchSample {
  ns: number;
  iters: number;
}

interface BenchResult {
  ns: number;
  bytes: number;
  samples: number;
}

function parseArgs(argv: string[]) {
  const opts = { count: 3, benchMs: 250, filter: "", out: "" };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--count" && argv[i + 1]) opts.count = Math.max(1, Number(argv[++i]) || 3);
    else if (a === "--benchms" && argv[i + 1]) opts.benchMs = Math.max(50, Number(argv[++i]) || 250);
    else if (a === "--bench" && argv[i + 1]) opts.filter = argv[++i];
    else if (a === "--out" && argv[i + 1]) opts.out = argv[++i];
  }
  return opts;
}

function median(vals: number[]): number {
  const s = [...vals].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[m] : (s[m - 1] + s[m]) / 2;
}

async function measureBytesPerOp(fn: () => void | Promise<void>, probes = 3): Promise<number> {
  const hasGc = typeof globalThis.gc === "function";
  const gcTimes: number[] = [];
  const obs = new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) gcTimes.push(entry.startTime);
  });
  obs.observe({ entryTypes: ["gc"] });

  const readings: number[] = [];
  let batch = 8;
  try {
    for (let p = 0; p < probes; p++) {
      let measured: number | null = null;
      for (let attempt = 0; attempt < 5; attempt++) {
        if (hasGc) {
          globalThis.gc!();
          globalThis.gc!();
        }
        const probeStart = performance.now();
        const memBefore = process.memoryUsage().heapUsed;
        for (let i = 0; i < batch; i++) {
          await fn();
        }
        const memAfter = process.memoryUsage().heapUsed;
        const probeEnd = performance.now();
        await new Promise<void>((r) => setTimeout(r, 5));
        const gcInProbe = gcTimes.some((t) => t >= probeStart && t <= probeEnd);
        if (!gcInProbe && memAfter >= memBefore) {
          measured = Math.round((memAfter - memBefore) / batch);
          break;
        }
        if (batch > 1) batch = Math.max(1, Math.floor(batch / 2));
      }
      if (measured !== null) readings.push(measured);
    }
  } finally {
    obs.disconnect();
  }
  return readings.length ? Math.round(median(readings)) : 0;
}

async function runOne(
  fn: () => void | Promise<void>,
  count: number,
  benchMs: number,
): Promise<BenchResult> {
  for (let i = 0; i < 3; i++) await fn();

  const calStart = performance.now();
  let calIters = 0;
  while (performance.now() - calStart < 40 && calIters < 5000) {
    await fn();
    calIters++;
  }
  const calElapsed = Math.max(1, performance.now() - calStart);
  const targetIters = Math.max(2, Math.min(20000, Math.round((calIters / calElapsed) * benchMs)));

  const samples: BenchSample[] = [];
  for (let s = 0; s < count; s++) {
    if (typeof globalThis.gc === "function") globalThis.gc();
    const t0 = process.hrtime.bigint();
    for (let i = 0; i < targetIters; i++) {
      await fn();
    }
    const elapsedNs = Number(process.hrtime.bigint() - t0);
    samples.push({ ns: elapsedNs / targetIters, iters: targetIters });
  }

  const bytes = await measureBytesPerOp(fn, Math.max(3, count));
  return {
    ns: Math.round(median(samples.map((s) => s.ns))),
    bytes,
    samples: samples.length,
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const filterRe = opts.filter ? new RegExp(opts.filter, "i") : null;

  const dir = mkdtempSync(join(tmpdir(), "heinote-bench-srv-"));
  const server = await startServer({ dataDir: dir, port: 0, host: "127.0.0.1", serveStatic: false });

  try {
    const regRes = await fetch(`${server.url}/api/auth/register`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: server.url },
      body: JSON.stringify({ handle: "bench", displayName: "Bench User", password: "Bench-Password-2026!" }),
    });
    if (!regRes.ok) throw new Error(`Register failed: ${regRes.status}`);
    const cookie = (regRes.headers.get("set-cookie") ?? "").split(";")[0];

    const now = new Date().toISOString();
    const hotPageId = "bench-hot-page";
    const writes: Array<Record<string, unknown>> = [];

    for (let i = 0; i < 300; i++) {
      const pageId = i === 0 ? hotPageId : `bench-page-${String(i).padStart(4, "0")}`;
      writes.push({
        scope: "personal",
        collection: "pages",
        id: pageId,
        action: "put",
        base: null,
        value: {
          id: pageId,
          title_content: [{ text: `Benchmark Note ${i} Architecture Spec` }],
          icon: "",
          kind: i % 10 === 0 ? "memo" : "document",
          created_at: now,
          updated_at: now,
          created_by: "Bench User",
          updated_by: "Bench User",
        },
      });
      writes.push({
        scope: "personal",
        collection: "blocks",
        id: `${pageId.length}_${pageId}_b0`,
        action: "put",
        base: null,
        value: {
          id: "b0",
          page: pageId,
          kind: "text",
          order: 1024,
          content: [{ text: `Paragraph ${i} discussing sqlite_trigram_query and semantic collaboration.` }],
        },
      });
    }
    for (let b = 1; b <= 200; b++) {
      const blockId = `b${String(b).padStart(4, "0")}`;
      const bid = `${hotPageId.length}_${hotPageId}_${blockId}`;
      writes.push({
        scope: "personal",
        collection: "blocks",
        id: bid,
        action: "put",
        base: null,
        value: {
          id: blockId,
          page: hotPageId,
          kind: "text",
          order: (b + 1) * 1024,
          content: [{ text: `Hot page block ${b} with rich markdown content and sqlite_trigram_query token.` }],
        },
      });
    }

    const seedRes = await fetch(`${server.url}/api/records/batch`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie, origin: server.url },
      body: JSON.stringify({ writes }),
    });
    if (!seedRes.ok) throw new Error(`Seed failed: ${seedRes.status} ${await seedRes.text()}`);

    // Warm FTS5 index once before timing
    const warmSearch = await fetch(`${server.url}/api/v1/search?q=sqlite_trigram_query`, { headers: { cookie } });
    if (!warmSearch.ok) throw new Error(`Warm search failed: ${warmSearch.status}`);
    await warmSearch.text();

    const baseText: RichText = [
      { text: "HeiNote semantic OT engine transforms concurrent edits deterministically across " },
      { text: "rich formatted spans", bold: true },
      { text: " without external CRDT dependencies in single-page transactions." },
    ];
    const editA = diffRichText(baseText, [
      { text: "HeiNote v2 semantic OT engine transforms concurrent edits deterministically across " },
      { text: "rich formatted spans", bold: true },
      { text: " without external CRDT dependencies in single-page transactions!" },
    ]);
    const editB = diffRichText(baseText, [
      { text: "HeiNote semantic OT engine transforms live edits deterministically across " },
      { text: "rich formatted inline spans", bold: true, italic: true },
      { text: " without external CRDT dependencies in single-page transactions." },
    ]);

    const cases: Array<{ name: string; fn: () => void | Promise<void> }> = [
      {
        name: "SQLiteListPages300",
        fn: async () => {
          const res = await fetch(`${server.url}/api/records/personal/pages`, { headers: { cookie } });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const rows = (await res.json()) as unknown[];
          if (rows.length < 270) throw new Error("unexpected page count");
        },
      },
      {
        name: "SQLiteLoadPageBlocks200",
        fn: async () => {
          const res = await fetch(
            `${server.url}/api/records/personal/blocks?after=0&pages=${encodeURIComponent(hotPageId)}:0`,
            { headers: { cookie } },
          );
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const body = (await res.json()) as { rows: unknown[] };
          if (body.rows.length < 200) throw new Error("unexpected block count");
        },
      },
      {
        name: "FTS5Search300Pages",
        fn: async () => {
          const res = await fetch(`${server.url}/api/v1/search?q=sqlite_trigram_query&limit=50`, {
            headers: { cookie },
          });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const body = (await res.json()) as { total: number };
          if (body.total < 200) throw new Error("unexpected fts hits");
        },
      },
      {
        name: "CollabSnapshot200Blocks",
        fn: async () => {
          const res = await fetch(`${server.url}/api/collaboration/personal/${encodeURIComponent(hotPageId)}`, {
            headers: { cookie },
          });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const snap = (await res.json()) as { records: { blocks: unknown[] } };
          if (snap.records.blocks.length < 200) throw new Error("unexpected snapshot blocks");
        },
      },
      {
        name: "OTTransformBatch100",
        fn: () => {
          let doc = baseText;
          for (let i = 0; i < 100; i++) {
            const [aPrime, bPrime] = transformTextPair(editA, editB, "left");
            const applied = applyTextOps(applyTextOps(baseText, editA), bPrime);
            doc = applyTextOps(applyTextOps(baseText, editB), aPrime);
            if (applied.length !== doc.length) throw new Error("OT convergence mismatch");
          }
        },
      },
      {
        name: "HTTPListPages300",
        fn: async () => {
          const res = await fetch(`${server.url}/api/records/personal/pages`, { headers: { cookie } });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          await res.text();
        },
      },
    ];

    const metrics: Record<string, BenchResult> = {};
    for (const c of cases) {
      if (filterRe && !filterRe.test(c.name)) continue;
      metrics[c.name] = await runOne(c.fn, opts.count, opts.benchMs);
    }

    const payload = {
      version: 1,
      memEpoch: typeof globalThis.gc === "function" ? 2 : 1,
      ts: Math.floor(Date.now() / 1000),
      node: process.version,
      platform: `${process.platform}/${process.arch}`,
      metrics,
    };
    const json = JSON.stringify(payload, null, 2) + "\n";
    if (opts.out) {
      writeFileSync(opts.out, json, "utf8");
    } else {
      process.stdout.write(json);
    }
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
