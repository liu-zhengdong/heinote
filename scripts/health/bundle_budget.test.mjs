import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { evaluateBundleBudget, measureEntryBundle, resolveBundleLimits } from "./bundle_budget.mjs";

test("measureEntryBundle counts deduplicated entry JS/CSS gzip sizes and ignores lazy chunks", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "heinote-bundle-budget-"));
  try {
    fs.mkdirSync(path.join(dir, "assets"), { recursive: true });
    fs.writeFileSync(path.join(dir, "assets/index.js"), "console.log('entry');\n".repeat(40));
    fs.writeFileSync(path.join(dir, "assets/lazy.js"), "console.log('lazy');\n".repeat(500));
    fs.writeFileSync(path.join(dir, "assets/index.css"), "body { color: #111; }\n".repeat(20));
    fs.writeFileSync(
      path.join(dir, "index.html"),
      `<!doctype html><html><head>
        <link rel="stylesheet" href="/assets/index.css">
        <link rel="modulepreload" href="./assets/index.js">
        <script type="module" src="/assets/index.js"></script>
      </head></html>`,
    );

    const metrics = measureEntryBundle(dir);
    assert.equal(metrics.entryFiles.length, 2);
    assert.ok(metrics.entryJsGzipBytes > 0);
    assert.ok(metrics.entryCssGzipBytes > 0);
    assert.equal(evaluateBundleBudget(metrics, { maxEntryJsGzipKB: 10, maxEntryCssGzipKB: 10 }).passed, true);
    assert.equal(evaluateBundleBudget(metrics, { maxEntryJsGzipKB: 0.001, maxEntryCssGzipKB: 10 }).passed, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveBundleLimits reads CatScoop custom caps with buffer and falls back cleanly", () => {
  assert.deepEqual(
    resolveBundleLimits({
      custom: {
        entryJsGzipKB: { direction: "lower", limit: 100.6, buffer: 5 },
        entryCssGzipKB: { direction: "lower", limit: 7.1, buffer: 1.5 },
      },
    }),
    { maxEntryJsGzipKB: 105.6, maxEntryCssGzipKB: 8.6 },
  );
  assert.deepEqual(resolveBundleLimits({}), { maxEntryJsGzipKB: 130, maxEntryCssGzipKB: 16 });
});
