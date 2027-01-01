#!/usr/bin/env node
/**
 * Isolated HeiNote fixture server for Chrome CDP web feel benchmarks.
 * Seeds 40 docs including 2 heavy 120-block documents against the Go backend,
 * prints READY JSON, and stays alive until SIGTERM.
 */
import { startServer } from "../../tests/helpers/go-server.ts";

async function main() {
  const dataDir = process.env.HEINOTE_BENCH_DATA_DIR;
  if (!dataDir) {
    throw new Error("Missing HEINOTE_BENCH_DATA_DIR");
  }

  const server = await startServer({ dataDir, port: 0, host: "127.0.0.1", serveStatic: true });
  const reg = await fetch(`${server.url}/api/auth/register`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: server.url },
    body: JSON.stringify({ handle: "perfuser", displayName: "Perf User", password: "Perf-Password-2026!" }),
  });
  const cookie = (reg.headers.get("set-cookie") || "").split(";")[0];

  const now = new Date().toISOString();
  const heavyIds = ["heavy-page-a", "heavy-page-b"];
  const writes: Array<Record<string, unknown>> = [];

  for (const hid of heavyIds) {
    writes.push({
      scope: "personal",
      collection: "pages",
      id: hid,
      action: "put",
      base: null,
      value: {
        id: hid,
        title_content: [{ text: hid === "heavy-page-a" ? "Heavy Alpha Spec" : "Heavy Beta Spec" }],
        icon: "",
        kind: "document",
        created_at: now,
        updated_at: now,
        created_by: "Perf User",
        updated_by: "Perf User",
      },
    });
    for (let b = 0; b < 120; b++) {
      const bareId = `b${String(b).padStart(4, "0")}`;
      const bid = `${hid.length}_${hid}_${bareId}`;
      writes.push({
        scope: "personal",
        collection: "blocks",
        id: bid,
        action: "put",
        base: null,
        value: {
          id: bareId,
          page: hid,
          kind: b % 12 === 0 ? "heading2" : b % 7 === 0 ? "code" : "text",
          order: (b + 1) * 1024,
          content: [
            {
              text: `${hid} block ${b} — Lorem ipsum performance measurement paragraph for rendering & scroll latency.`,
            },
          ],
        },
      });
    }
  }
  for (let i = 0; i < 38; i++) {
    const pid = `doc-${String(i).padStart(3, "0")}`;
    writes.push({
      scope: "personal",
      collection: "pages",
      id: pid,
      action: "put",
      base: null,
      value: {
        id: pid,
        title_content: [{ text: `Workspace Doc ${i}` }],
        icon: "",
        kind: "document",
        created_at: now,
        updated_at: now,
        created_by: "Perf User",
        updated_by: "Perf User",
      },
    });
    writes.push({
      scope: "personal",
      collection: "blocks",
      id: `${pid.length}_${pid}_b0`,
      action: "put",
      base: null,
      value: {
        id: "b0",
        page: pid,
        kind: "text",
        order: 1024,
        content: [{ text: `Short body for doc ${i}` }],
      },
    });
  }

  const batchRes = await fetch(`${server.url}/api/records/batch`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie, origin: server.url },
    body: JSON.stringify({ writes }),
  });
  if (!batchRes.ok) {
    throw new Error(`Batch seed failed: ${batchRes.status} ${await batchRes.text()}`);
  }

  // Trigger initial FTS5 index sync
  await fetch(`${server.url}/api/v1/search?q=performance`, { headers: { cookie } });

  process.stdout.write(`READY:${JSON.stringify({ url: server.url, cookie, heavyIds })}\n`);

  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    await server.close();
    process.exit(0);
  };
  process.once("SIGTERM", () => void shutdown());
  process.once("SIGINT", () => void shutdown());
  process.stdin.resume();
  process.stdin.once("end", () => void shutdown());
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
