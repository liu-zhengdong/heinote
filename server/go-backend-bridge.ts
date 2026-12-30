import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { StartServerOptions } from "./index.ts";

let cachedPkg: { version?: string; repository?: string | { url?: string }; author?: string | { email?: string } } | undefined;
function readPackageMeta() {
  if (!cachedPkg) {
    try { cachedPkg = JSON.parse(readFileSync(resolve("package.json"), "utf8")); }
    catch { cachedPkg = {}; }
  }
  const version = cachedPkg?.version ?? "";
  const rawRepo = cachedPkg?.repository;
  const repo = typeof rawRepo === "string" ? rawRepo : (rawRepo?.url ?? "");
  const rawAuthor = cachedPkg?.author;
  const contact = typeof rawAuthor === "string" ? (/<([^>\s]+@[^>\s]+)>/.exec(rawAuthor)?.[1] ?? "") : (rawAuthor?.email ?? "");
  return { version, repo, contact };
}

/**
 * Test-time black-box bridge activated ONLY when `HEINOTE_BACKEND=go`.
 * Spawns the compiled Go server binary (`HEINOTE_GO_BIN`) and adapts its
 * lifecycle to `startServer`'s return shape so existing HTTP/WS/E2E suites
 * exercise the Go backend with zero test modifications.
 */
export async function startGoServerBridge(options: StartServerOptions) {
  const binPath = resolve(process.env.HEINOTE_GO_BIN || "backend/bin/heinote-server");
  if (!existsSync(binPath)) {
    throw new Error(`HEINOTE_BACKEND=go requires compiled binary at ${binPath}`);
  }
  const pkg = readPackageMeta();
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    DATA_DIR: options.dataDir ?? process.env.DATA_DIR ?? "data",
    HOST: options.host ?? process.env.HOST ?? "127.0.0.1",
    PORT: String(options.port ?? process.env.PORT ?? 0),
    REGISTRATION_OPEN: options.registrationOpen === false ? "false" : "true",
    APP_VERSION: options.appVersion ?? pkg.version,
    APP_REPOSITORY: pkg.repo,
    APP_CONTACT: pkg.contact,
    HEINOTE_EXIT_ON_STDIN_EOF: "1",
  };
  if (options.publicUrl === null) delete env.PUBLIC_URL;
  else if (options.publicUrl) env.PUBLIC_URL = options.publicUrl;
  if (options.buildId !== undefined) env.BUILD_ID = options.buildId;
  if (options.trustProxy !== undefined) env.TRUST_PROXY = String(options.trustProxy);
  if (options.desktopSecret) env.HEINOTE_DESKTOP_SECRET = options.desktopSecret;
  if (options.lanAddresses !== undefined) env.HEINOTE_LAN_ADDRESSES = JSON.stringify(options.lanAddresses);
  if (options.github !== undefined) env.HEINOTE_GITHUB_CONFIG = JSON.stringify(options.github);
  if (options.qrLoginTtlMs !== undefined) env.HEINOTE_QR_TTL_MS = String(options.qrLoginTtlMs);
  if (options.authRequestTtlMs !== undefined) env.HEINOTE_AUTH_REQUEST_TTL_MS = String(options.authRequestTtlMs);
  if (options.webhooks?.allowPrivateNet !== undefined) env.WEBHOOK_ALLOW_PRIVATE_NET = options.webhooks.allowPrivateNet ? "true" : "false";

  const child = spawn(binPath, [], { env, stdio: ["pipe", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });

  const { url, shareOrigin } = await new Promise<{ url: string; shareOrigin: string | null }>((resolveReady, rejectReady) => {
    let stdout = "";
    let resolvedUrl = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      rejectReady(new Error(`Go server failed to start within 10s. stderr: ${stderr}`));
    }, 10_000);

    child.once("exit", (code) => {
      if (!resolvedUrl) {
        clearTimeout(timer);
        rejectReady(new Error(`Go server exited early (${code}). stderr: ${stderr}`));
      }
    });
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
      const lines = stdout.split(/\r?\n/);
      for (const line of lines) {
        const m = /^HeiNote:\s+(https?:\/\/\S+)/.exec(line.trim());
        if (m && !resolvedUrl) {
          resolvedUrl = m[1];
          clearTimeout(timer);
          resolveReady({ url: resolvedUrl, shareOrigin: resolvedUrl });
          return;
        }
      }
    });
  });

  const parsed = new URL(url);
  const port = Number(parsed.port) || (parsed.protocol === "https:" ? 443 : 80);

  return {
    url,
    port,
    shareOrigin,
    lanOrigins: [] as string[],
    webhooks: undefined as never,
    runners: undefined as never,
    async close() {
      if (child.exitCode !== null) return;
      child.kill("SIGTERM");
      await new Promise<void>((done) => {
        const t = setTimeout(() => { child.kill("SIGKILL"); done(); }, 3000);
        child.once("exit", () => { clearTimeout(t); done(); });
      });
    },
  };
}
