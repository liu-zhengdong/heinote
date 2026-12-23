import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import type { IncomingMessage } from "node:http";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  buildMacSaveDialogScript,
  buildWindowsSaveDialogSpec,
  isMacDialogCancelled,
  isStrictLocalMachineRequest,
  sanitizeExportFileName,
} from "../server/desktop-export.ts";
import { detectLanAddresses } from "../server/network.ts";
import { startServer } from "../server/index.ts";

async function registerAndCookie(baseUrl: string, handle: string, displayName: string): Promise<string> {
  const res = await fetch(`${baseUrl}/api/auth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ handle, displayName, password: "strong-password-123" }),
  });
  assert.equal(res.status, 201, `register ${handle} failed`);
  const setCookie = res.headers.get("set-cookie") ?? "";
  const match = /notes_session=([^;]+)/.exec(setCookie);
  assert.ok(match, "expected session cookie");
  return `notes_session=${match[1]}`;
}

function listZipEntryNames(buffer: Buffer): string[] {
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.length);
  let eocd = -1;
  for (let at = buffer.length - 22; at >= Math.max(0, buffer.length - 22 - 65536); at--) {
    if (view.getUint32(at, true) === 0x06054b50) { eocd = at; break; }
  }
  assert.ok(eocd >= 0, "valid zip EOCD expected");
  const count = view.getUint16(eocd + 10, true);
  const offset = view.getUint32(eocd + 16, true);
  const names: string[] = [];
  let at = offset;
  for (let i = 0; i < count; i += 1) {
    assert.equal(view.getUint32(at, true), 0x02014b50);
    const nameLen = view.getUint16(at + 28, true);
    const extraLen = view.getUint16(at + 30, true);
    const commentLen = view.getUint16(at + 32, true);
    names.push(buffer.subarray(at + 46, at + 46 + nameLen).toString("utf8"));
    at += 46 + nameLen + extraLen + commentLen;
  }
  return names;
}

test("desktop-export helpers: filename sanitization and dialog command generation", () => {
  assert.equal(sanitizeExportFileName("stevedb.sql"), "stevedb.sql");
  assert.equal(sanitizeExportFileName("../../etc/passwd"), "passwd");
  assert.equal(sanitizeExportFileName("C:\\Windows\\System32\\evil.exe"), "evil.exe");
  assert.equal(sanitizeExportFileName("a/b/.."), "export");
  assert.equal(sanitizeExportFileName("   \r\n\t\0  ", "fallback.txt"), "fallback.txt");
  assert.equal(sanitizeExportFileName("con.sql"), "_con.sql");
  assert.equal(sanitizeExportFileName("NUL"), "_NUL");
  assert.equal(sanitizeExportFileName("报告:2026?<测试>.pdf"), "报告-2026--测试-.pdf");
  const veryLong = sanitizeExportFileName(`${"a".repeat(260)}.sql`);
  assert.ok(veryLong.length <= 180 && veryLong.endsWith(".sql"));

  const macScript = buildMacSaveDialogScript('stevedb "quote" \\test.sql', "/Users/alice/Downloads");
  assert.match(macScript, /^POSIX path of \(choose file name with prompt "另存为"/);
  assert.ok(macScript.includes('default location (POSIX file "/Users/alice/Downloads" as alias)'));
  assert.equal(isMacDialogCancelled("execution error: User canceled. (-128)"), true);
  assert.equal(isMacDialogCancelled("用户已取消。 (-128)"), true);
  assert.equal(isMacDialogCancelled("permission denied"), false);
  assert.equal(isMacDialogCancelled("permission denied: report-128.txt (-54)"), false);

  if (process.platform === "darwin") {
    // Non-interactive syntax validation on macOS (never executes or opens any dialog).
    execFileSync("osacompile", ["-o", "/dev/null", "-e", macScript], { stdio: "pipe" });
    const macNoDir = buildMacSaveDialogScript("中文笔记 (1).md");
    execFileSync("osacompile", ["-o", "/dev/null", "-e", macNoDir], { stdio: "pipe" });
  }

  const winSpec = buildWindowsSaveDialogSpec("stevedb.sql", "C:\\Users\\Alice\\Downloads");
  assert.ok(winSpec.script.includes("System.Windows.Forms.SaveFileDialog"));
  assert.ok(winSpec.script.includes("[System.Text.Encoding]::UTF8"));
  assert.ok(winSpec.script.includes("$owner.TopMost = $true"));
  assert.equal(winSpec.env.HEINOTE_EXPORT_NAME, "stevedb.sql");
  assert.equal(winSpec.env.HEINOTE_EXPORT_EXT, "sql");
  assert.equal(winSpec.env.HEINOTE_EXPORT_FILTER, "SQL 文件 (*.sql)|*.sql|所有文件 (*.*)|*.*");
  assert.equal(winSpec.env.HEINOTE_EXPORT_DIR, "C:\\Users\\Alice\\Downloads");

  const winNoExt = buildWindowsSaveDialogSpec("README");
  assert.equal(winNoExt.env.HEINOTE_EXPORT_EXT, "");
  assert.equal(winNoExt.env.HEINOTE_EXPORT_FILTER, "所有文件 (*.*)|*.*");
});

test("desktop-export only accepts direct connections from this machine", () => {
  const direct = (remoteAddress?: string, localAddress?: string, headers = {}) =>
    isStrictLocalMachineRequest({ socket: { remoteAddress, localAddress } as never, headers });
  for (const address of ["127.0.0.1", "127.255.255.254", "::1", " ::FFFF:127.0.0.2 "]) {
    assert.equal(direct(address), true, address);
  }
  assert.equal(direct("::ffff:192.168.1.42", "192.168.1.42"), true);
  assert.equal(direct(" FE80::A%en0 ", "fe80::a"), true);
  for (const address of [undefined, "", "127.bad", "::", "0.0.0.0"]) {
    assert.equal(direct(address, address), false);
  }
  for (const header of ["x-forwarded-for", "forwarded", "x-real-ip"]) {
    assert.equal(direct("127.0.0.1", "::1", { [header]: "" }), false);
  }
});

test("desktop-export routes: disabled on non-desktop servers (409)", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "heinote-desktop-export-off-"));
  const started = await startServer({
    dataDir,
    host: "127.0.0.1",
    port: 0,
    serveStatic: false,
    registrationOpen: true,
  });
  t.after(async () => {
    await started.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  const baseUrl = `http://127.0.0.1:${started.port}`;
  const adminCookie = await registerAndCookie(baseUrl, "admin_off", "Admin");

  const saveRes = await fetch(`${baseUrl}/api/admin/desktop-export/save?name=a.sql`, {
    method: "POST",
    headers: { cookie: adminCookie, "content-type": "text/plain" },
    body: "SELECT 1;",
  });
  assert.equal(saveRes.status, 409);

  const accountRes = await fetch(`${baseUrl}/api/admin/desktop-export/account`, {
    method: "POST",
    headers: { cookie: adminCookie, "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(accountRes.status, 409);

  const revealRes = await fetch(`${baseUrl}/api/admin/desktop-export/reveal`, {
    method: "POST",
    headers: { cookie: adminCookie, "content-type": "application/json" },
    body: JSON.stringify({ token: "any" }),
  });
  assert.equal(revealRes.status, 409);
});

test("desktop-export: loopback with a secret-only launcher", (t) => exerciseExports(t));

const lan = detectLanAddresses()[0]?.address;
test("desktop-export: real LAN connection to the desktop listener", { skip: !lan }, (t) => {
  // The peer can also belong to a different local interface than the destination.
  assert.ok(isStrictLocalMachineRequest({
    socket: { remoteAddress: `::ffff:${lan}`, localAddress: "127.0.0.1" } as never, headers: {},
  }));
  return exerciseExports(t, lan);
});

async function exerciseExports(t: TestContext, address?: string) {
  const dataDir = await mkdtemp(join(tmpdir(), "heinote-desktop-export-data-"));
  const outDir = await mkdtemp(join(tmpdir(), "heinote-desktop-export-out-"));
  const secondDir = await mkdtemp(join(tmpdir(), "heinote-desktop-export-out2-"));
  const secret = "desktop-export-secret-0123456789abcdef";

  let nextPickMode: "save" | "cancel" = "save";
  let targetBaseDir = outDir;
  const pickCalls: Array<{ defaultFileName: string; initialDir?: string }> = [];
  const revealedPaths: string[] = [];

  const started = await startServer({
    dataDir,
    host: address ? "0.0.0.0" : "127.0.0.1",
    port: 0,
    serveStatic: false,
    registrationOpen: true,
    desktopSecret: secret,
    desktopControlUrl: address ? "http://127.0.0.1:49999" : "",
    desktopExport: {
      defaultDir: outDir,
      runner: {
        pickSavePath: async (opts) => {
          pickCalls.push(opts);
          if (nextPickMode === "cancel") return { cancelled: true };
          return { cancelled: false, path: join(targetBaseDir, opts.defaultFileName) };
        },
        revealPath: async (filePath) => {
          revealedPaths.push(filePath);
        },
      },
    },
  });
  t.after(async () => {
    await started.close();
    await rm(dataDir, { recursive: true, force: true });
    await rm(outDir, { recursive: true, force: true });
    await rm(secondDir, { recursive: true, force: true });
  });

  const loopback = `http://127.0.0.1:${started.port}`;
  const baseUrl = address ? `http://${address}:${started.port}` : loopback;
  const adminCookie = await registerAndCookie(loopback, "owner", "Desktop Owner");
  const guestCookie = await registerAndCookie(loopback, "guest", "LAN Guest");

  if (address) {
    const ticket = await fetch(`${baseUrl}/api/auth/desktop/ticket`, {
      method: "POST", headers: { "x-desktop-secret": secret },
    });
    assert.equal(ticket.status, 403, "launcher-only endpoints still require loopback");
  }

  // Create an admin API token to verify bearer tokens are rejected on desktop-export routes.
  const tokRes = await fetch(`${baseUrl}/api/tokens`, {
    method: "POST",
    headers: { cookie: adminCookie, "content-type": "application/json" },
    body: JSON.stringify({ name: "cli", access: "write" }),
  });
  assert.equal(tokRes.status, 201);
  const { token: bearerToken } = (await tokRes.json()) as { token: string };

  // Seed one page and one stored attachment for account export & attachment export tests.
  const pageRes = await fetch(`${baseUrl}/api/v1/pages`, {
    method: "POST",
    headers: { authorization: `Bearer ${bearerToken}`, "content-type": "application/json" },
    body: JSON.stringify({ title: "数据库备份说明", text: "桌面原生导出实测正文。" }),
  });
  assert.equal(pageRes.status, 201);

  const attachBytes = Buffer.from("ATTACHMENT-BINARY-CONTENT-12345");
  const putFile = await fetch(`${baseUrl}/api/files/personal?path=${encodeURIComponent("files/demo-attach.bin")}`, {
    method: "PUT",
    headers: { cookie: adminCookie, "content-type": "application/octet-stream" },
    body: attachBytes,
  });
  assert.equal(putFile.status, 200);

  // 1. Auth & proxy-spoofing gates
  assert.equal((await fetch(`${baseUrl}/api/admin/desktop-export/save?name=a.sql`, { method: "POST", body: "x" })).status, 401);
  assert.equal((await fetch(`${baseUrl}/api/admin/desktop-export/save?name=a.sql`, {
    method: "POST",
    headers: { cookie: guestCookie },
    body: "x",
  })).status, 403);
  assert.equal((await fetch(`${baseUrl}/api/admin/desktop-export/save?name=a.sql`, {
    method: "POST",
    headers: { authorization: `Bearer ${bearerToken}` },
    body: "x",
  })).status, 403);
  const expectDenied = async (headers: Record<string, string>) => {
    const res = await fetch(`${baseUrl}/api/admin/desktop-export/save?name=a.sql`, {
      method: "POST", headers: { cookie: adminCookie, connection: "close", ...headers }, body: "x",
    });
    assert.equal(res.status, 403);
    assert.equal((await res.json()).code, "desktop_loopback_required");
  };
  for (const header of ["x-forwarded-for", "forwarded", "x-real-ip"]) {
    await expectDenied({ [header]: "127.0.0.1" });
  }

  // Substitute the TCP peer on one-shot test sockets, without forwarding headers.
  const requests = channel("http.server.request.start");
  for (const remoteAddress of ["192.168.254.253", "203.0.113.42"]) {
    const setPeer = (event: unknown) => {
      const { request } = event as { request: IncomingMessage };
      if (request.socket.localPort === started.port) {
        Object.defineProperty(request.socket, "remoteAddress", { value: remoteAddress });
      }
    };
    requests.subscribe(setPeer);
    try { await expectDenied({}); } finally { requests.unsubscribe(setPeer); }
  }
  assert.equal(pickCalls.length, 0, "rejected requests must never invoke OS dialog");

  // 2. Cancelled Save As dialog writes nothing
  nextPickMode = "cancel";
  const cancelRes = await fetch(`${baseUrl}/api/admin/desktop-export/save?name=cancelled.sql`, {
    method: "POST",
    headers: { cookie: adminCookie, "content-type": "text/plain" },
    body: "SELECT 1;",
  });
  assert.equal(cancelRes.status, 200);
  assert.deepEqual(await cancelRes.json(), { saved: false, cancelled: true });
  assert.equal(existsSync(join(outDir, "cancelled.sql")), false);

  // 3. Accepted Save As dialog sanitizes filename, atomically writes bytes, and remembers last directory
  nextPickMode = "save";
  targetBaseDir = secondDir;
  const sqlBody = "CREATE TABLE t (id INT);\nSELECT * FROM t;\n";
  const saveRes = await fetch(`${baseUrl}/api/admin/desktop-export/save?name=${encodeURIComponent("../../stevedb.sql")}`, {
    method: "POST",
    headers: { cookie: adminCookie, "content-type": "text/plain;charset=utf-8" },
    body: sqlBody,
  });
  assert.equal(saveRes.status, 200);
  const savedDto = (await saveRes.json()) as {
    saved: boolean;
    cancelled: boolean;
    path: string;
    fileName: string;
    bytes: number;
    revealToken: string;
  };
  assert.equal(savedDto.saved, true);
  assert.equal(savedDto.cancelled, false);
  assert.equal(savedDto.fileName, "stevedb.sql");
  assert.equal(savedDto.path, join(secondDir, "stevedb.sql"));
  assert.equal(savedDto.bytes, Buffer.byteLength(sqlBody));
  assert.equal(await readFile(savedDto.path, "utf8"), sqlBody);
  assert.equal(pickCalls.at(-1)?.defaultFileName, "stevedb.sql");

  // Empty 0-byte export also succeeds and receives remembered directory as initialDir
  const emptyRes = await fetch(`${baseUrl}/api/admin/desktop-export/save?name=empty.txt`, {
    method: "POST",
    headers: { cookie: adminCookie, "content-type": "text/plain" },
    body: "",
  });
  assert.equal(emptyRes.status, 200);
  const emptyDto = (await emptyRes.json()) as { saved: boolean; path: string; bytes: number };
  assert.equal(emptyDto.saved, true);
  assert.equal(emptyDto.bytes, 0);
  assert.equal(await readFile(emptyDto.path, "utf8"), "");
  assert.equal(pickCalls.at(-1)?.initialDir, secondDir);

  // 4. Full account export streams valid ZIP directly to disk
  targetBaseDir = outDir;
  const accRes = await fetch(`${baseUrl}/api/admin/desktop-export/account`, {
    method: "POST",
    headers: { cookie: adminCookie, "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(accRes.status, 200);
  const accDto = (await accRes.json()) as { saved: boolean; path: string; fileName: string; revealToken: string };
  assert.equal(accDto.saved, true);
  assert.match(accDto.fileName, /^notes-export-\d{4}-\d{2}-\d{2}\.zip$/);
  const zipBuf = await readFile(accDto.path);
  const entries = listZipEntryNames(zipBuf);
  assert.ok(entries.includes("export.json"));
  assert.ok(entries.some((name) => name.endsWith("数据库备份说明.md")));

  // 5. Stored attachment direct streaming export
  const missingFileRes = await fetch(`${baseUrl}/api/admin/desktop-export/file`, {
    method: "POST",
    headers: { cookie: adminCookie, "content-type": "application/json" },
    body: JSON.stringify({ scope: "personal", path: "files/missing.bin" }),
  });
  assert.equal(missingFileRes.status, 404);

  const fileRes = await fetch(`${baseUrl}/api/admin/desktop-export/file`, {
    method: "POST",
    headers: { cookie: adminCookie, "content-type": "application/json" },
    body: JSON.stringify({ scope: "personal", path: "files/demo-attach.bin", name: "原始附件.bin" }),
  });
  assert.equal(fileRes.status, 200);
  const fileDto = (await fileRes.json()) as { saved: boolean; path: string; fileName: string };
  assert.equal(fileDto.saved, true);
  assert.equal(fileDto.fileName, "原始附件.bin");
  assert.deepEqual(await readFile(fileDto.path), attachBytes);

  // 6. Reveal allowlist security: rejects forged tokens & arbitrary existing files
  const roguePath = join(outDir, "unexported-secret.txt");
  await writeFile(roguePath, "secret");

  assert.equal((await fetch(`${baseUrl}/api/admin/desktop-export/reveal`, {
    method: "POST",
    headers: { cookie: adminCookie, "content-type": "application/json" },
    body: JSON.stringify({ token: "forged-token-123" }),
  })).status, 403);

  assert.equal((await fetch(`${baseUrl}/api/admin/desktop-export/reveal`, {
    method: "POST",
    headers: { cookie: adminCookie, "content-type": "application/json" },
    body: JSON.stringify({ path: roguePath }),
  })).status, 403);
  assert.equal(revealedPaths.length, 0);

  // Valid token reveals the exact saved path
  const okReveal = await fetch(`${baseUrl}/api/admin/desktop-export/reveal`, {
    method: "POST",
    headers: { cookie: adminCookie, "content-type": "application/json" },
    body: JSON.stringify({ token: savedDto.revealToken }),
  });
  assert.equal(okReveal.status, 200);
  assert.deepEqual(revealedPaths, [savedDto.path]);

  // Deleted exported file returns 404 on reveal
  await unlink(savedDto.path);
  const deletedReveal = await fetch(`${baseUrl}/api/admin/desktop-export/reveal`, {
    method: "POST",
    headers: { cookie: adminCookie, "content-type": "application/json" },
    body: JSON.stringify({ token: savedDto.revealToken }),
  });
  assert.equal(deletedReveal.status, 404);
}
