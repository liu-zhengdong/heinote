import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer } from "./helpers/go-server.ts";

test("/api/session exposes LAN shareOrigin when opened via 127.0.0.1", async () => {
  const dir = mkdtempSync(join(tmpdir(), "heinote-net-"));
  const server = await startServer({
    dataDir: dir,
    host: "127.0.0.1",
    port: 0,
    serveStatic: false,
    publicUrl: null,
    lanAddresses: [{ address: "10.66.77.88", iface: "en0", virtual: false, preferred: true }],
  });
  try {
    const res = await fetch(`${server.url}/api/session`);
    assert.equal(res.status, 200);
    const body = await res.json() as { shareOrigin: string | null; shareOriginSource: string; lanOrigins: string[] };
    assert.equal(body.shareOrigin, `http://10.66.77.88:${server.port}`);
    assert.equal(body.shareOriginSource, "lan");
    assert.deepEqual(body.lanOrigins, [`http://10.66.77.88:${server.port}`]);
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("/api/session stays loopback_only when server binds strictly to 127.0.0.1 without lanAddresses", async () => {
  const dir = mkdtempSync(join(tmpdir(), "heinote-net-loopback-"));
  const server = await startServer({
    dataDir: dir,
    host: "127.0.0.1",
    port: 0,
    serveStatic: false,
    publicUrl: null,
  });
  try {
    const res = await fetch(`${server.url}/api/session`);
    assert.equal(res.status, 200);
    const body = await res.json() as { shareOrigin: string | null; shareOriginSource: string; lanOrigins: string[] };
    assert.equal(body.shareOrigin, null);
    assert.equal(body.shareOriginSource, "loopback_only");
    assert.deepEqual(body.lanOrigins, []);
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
