import { execFileSync, spawn } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const BACKEND_DIR = join(REPO_ROOT, "backend");
const DEFAULT_BIN_PATH = join(
  REPO_ROOT,
  ".cache",
  process.platform === "win32" ? "heinote-server.exe" : "heinote-server",
);

export interface LanAddress {
  address: string;
  iface: string;
  virtual: boolean;
  preferred: boolean;
}

export interface GithubConfigOption {
  clientId: string;
  clientSecret: string;
  publicUrl?: string;
  endpoints?: {
    authorize: string;
    token: string;
    user: string;
  };
  now?: () => number;
}

export interface StartServerOptions {
  dataDir?: string;
  host?: string;
  port?: number;
  serveStatic?: boolean;
  serveClient?: boolean;
  htmlTemplate?: string;
  dev?: boolean;
  github?: GithubConfigOption | null;
  registrationOpen?: boolean;
  appVersion?: string;
  buildId?: string;
  update?: {
    apiBase?: string;
    runnerPath?: string;
  };
  backupRetryDelays?: number[];
  authRequestTtlMs?: number;
  qrLoginTtlMs?: number;
  webhooks?: {
    allowPrivateNet?: boolean;
    retryDelaysMs?: number[];
    timeoutMs?: number;
    maxConsecutiveFailures?: number;
    rateLimitPerMinute?: number;
    sseHeartbeatMs?: number;
    allowedHosts?: string[];
    maxAgentHop?: number;
  };
  cliDistribution?: {
    repository?: string;
    releaseBaseUrl?: string;
    localBinDir?: string;
  };
  publicUrl?: string | null;
  lanAddresses?: LanAddress[];
  desktopSecret?: string;
  desktopControlUrl?: string;
  desktopExport?: {
    defaultDir?: string;
    maxBytes?: number;
  };
  trustProxy?: boolean | number | string;
}

export interface StartedServer {
  url: string;
  port: number;
  shareOrigin: string | null;
  lanOrigins: string[];
  close(): Promise<void>;
}

let cachedPkg:
  | { version?: string; repository?: string | { url?: string }; author?: string | { email?: string } }
  | undefined;

function readPackageMeta() {
  if (!cachedPkg) {
    try {
      cachedPkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));
    } catch {
      cachedPkg = {};
    }
  }
  const version = cachedPkg?.version ?? "";
  const rawRepo = cachedPkg?.repository;
  const repo = typeof rawRepo === "string" ? rawRepo : (rawRepo?.url ?? "");
  const rawAuthor = cachedPkg?.author;
  const contact =
    typeof rawAuthor === "string"
      ? (/<([^>\s]+@[^>\s]+)>/.exec(rawAuthor)?.[1] ?? "")
      : (rawAuthor?.email ?? "");
  return { version, repo, contact };
}

function newestBackendSourceMtime(dir: string): number {
  let latest = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === ".git" || entry.name === "bin" || entry.name === "node_modules") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      const sub = newestBackendSourceMtime(full);
      if (sub > latest) latest = sub;
      continue;
    }
    if (entry.name.endsWith("_test.go")) continue;
    if (
      entry.name.endsWith(".go") ||
      entry.name === "go.mod" ||
      entry.name === "go.sum" ||
      entry.name.endsWith(".wasm") ||
      full.includes(`${join("internal", "site", "assets")}`)
    ) {
      const mtime = statSync(full).mtimeMs;
      if (mtime > latest) latest = mtime;
    }
  }
  return latest;
}

function sleepSync(ms: number) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

let verifiedBinPath: string | null = null;

/**
 * Ensures a fresh `CGO_ENABLED=0` Go `heinote-server` binary is available.
 * Honors `HEINOTE_GO_BIN` when explicitly provided; otherwise lazily compiles
 * and caches the binary under `.cache/heinote-server` (process-safe across
 * parallel test workers).
 */
export function ensureGoServerBinary(): string {
  const explicit = process.env.HEINOTE_GO_BIN?.trim();
  if (explicit) {
    const resolved = resolve(explicit);
    if (!existsSync(resolved)) {
      throw new Error(`HEINOTE_GO_BIN points to missing binary: ${resolved}`);
    }
    return resolved;
  }

  if (verifiedBinPath && existsSync(verifiedBinPath)) {
    return verifiedBinPath;
  }

  const sourceMtime = newestBackendSourceMtime(BACKEND_DIR);
  const isUpToDate = () => {
    try {
      return statSync(DEFAULT_BIN_PATH).mtimeMs >= sourceMtime;
    } catch {
      return false;
    }
  };

  if (isUpToDate()) {
    verifiedBinPath = DEFAULT_BIN_PATH;
    return DEFAULT_BIN_PATH;
  }

  mkdirSync(dirname(DEFAULT_BIN_PATH), { recursive: true });
  const lockPath = `${DEFAULT_BIN_PATH}.lock`;
  const deadline = Date.now() + 180_000;

  while (true) {
    if (isUpToDate()) {
      verifiedBinPath = DEFAULT_BIN_PATH;
      return DEFAULT_BIN_PATH;
    }
    let lockFd: number | null = null;
    try {
      lockFd = openSync(lockPath, "wx");
      writeFileSync(lockFd, `${process.pid}\n`);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      try {
        if (Date.now() - statSync(lockPath).mtimeMs > 120_000) {
          unlinkSync(lockPath);
          continue;
        }
      } catch {
        // Lock disappeared between checks; retry immediately.
      }
      if (Date.now() > deadline) {
        throw new Error(`Timed out waiting for Go server build lock: ${lockPath}`);
      }
      sleepSync(80);
      continue;
    }

    try {
      if (!isUpToDate()) {
        const tmpOut = `${DEFAULT_BIN_PATH}.tmp-${process.pid}-${Math.random().toString(16).slice(2, 8)}`;
        try {
          execFileSync(
            "go",
            ["build", "-trimpath", "-ldflags=-s -w", "-o", tmpOut, "./cmd/heinote-server"],
            {
              cwd: BACKEND_DIR,
              stdio: ["ignore", "pipe", "pipe"],
              env: { ...process.env, CGO_ENABLED: "0" },
            },
          );
          renameSync(tmpOut, DEFAULT_BIN_PATH);
        } catch (err) {
          rmSync(tmpOut, { force: true });
          const execErr = err as { stderr?: Buffer | string; message?: string };
          const detail = execErr.stderr ? String(execErr.stderr) : (execErr.message ?? String(err));
          throw new Error(`Failed to build Go server binary: ${detail}`);
        }
      }
      verifiedBinPath = DEFAULT_BIN_PATH;
      return DEFAULT_BIN_PATH;
    } finally {
      try {
        closeSync(lockFd);
      } catch {
        // ignore
      }
      try {
        unlinkSync(lockPath);
      } catch {
        // ignore
      }
    }
  }
}

/**
 * Starts the compiled pure-Go HeiNote server as an isolated child process.
 * Works out of the box with zero environment variables across HTTP, WS, and Playwright tests.
 */
export async function startServer(options: StartServerOptions = {}): Promise<StartedServer> {
  const binPath = ensureGoServerBinary();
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
  else if (options.dev) env.BUILD_ID = "dev";
  if (options.trustProxy !== undefined) env.TRUST_PROXY = String(options.trustProxy);

  const serveStatic = options.serveStatic ?? options.serveClient;
  if (serveStatic !== undefined) env.HEINOTE_SERVE_STATIC = serveStatic ? "true" : "false";
  if (options.htmlTemplate !== undefined) env.HEINOTE_HTML_TEMPLATE = options.htmlTemplate;
  if (options.desktopSecret !== undefined) env.HEINOTE_DESKTOP_SECRET = options.desktopSecret;
  if (options.desktopControlUrl !== undefined) env.HEINOTE_DESKTOP_CONTROL_URL = options.desktopControlUrl;
  if (options.desktopExport?.defaultDir) env.HEINOTE_DESKTOP_EXPORT_DEFAULT_DIR = options.desktopExport.defaultDir;
  if (options.desktopExport?.maxBytes !== undefined) {
    env.HEINOTE_DESKTOP_EXPORT_MAX_BYTES = String(options.desktopExport.maxBytes);
  }
  if (options.update?.apiBase) env.HEINOTE_UPDATE_API_BASE = options.update.apiBase;
  if (options.update?.runnerPath) env.HEINOTE_UPDATE_RUNNER_PATH = options.update.runnerPath;
  if (options.cliDistribution?.repository !== undefined) env.APP_REPOSITORY = options.cliDistribution.repository;
  if (options.cliDistribution?.releaseBaseUrl !== undefined) {
    env.HEINOTE_CLI_RELEASE_BASE_URL = options.cliDistribution.releaseBaseUrl;
    if (options.cliDistribution.releaseBaseUrl === "") delete env.CLI_RELEASE_BASE_URL;
  }
  if (options.cliDistribution?.localBinDir !== undefined) {
    env.HEINOTE_CLI_LOCAL_BIN_DIR = options.cliDistribution.localBinDir;
  }
  if (options.backupRetryDelays !== undefined) {
    env.HEINOTE_BACKUP_RETRY_DELAYS = JSON.stringify(options.backupRetryDelays);
  }
  if (options.lanAddresses !== undefined) {
    env.HEINOTE_LAN_ADDRESSES = JSON.stringify(options.lanAddresses);
  }
  if (options.github !== undefined) {
    env.HEINOTE_GITHUB_CONFIG = JSON.stringify(options.github);
  }
  if (options.qrLoginTtlMs !== undefined) env.HEINOTE_QR_TTL_MS = String(options.qrLoginTtlMs);
  if (options.authRequestTtlMs !== undefined) env.HEINOTE_AUTH_REQUEST_TTL_MS = String(options.authRequestTtlMs);
  if (options.webhooks?.allowPrivateNet !== undefined) {
    env.WEBHOOK_ALLOW_PRIVATE_NET = options.webhooks.allowPrivateNet ? "true" : "false";
  }
  if (options.webhooks?.retryDelaysMs !== undefined) {
    env.HEINOTE_WEBHOOK_RETRY_DELAYS = JSON.stringify(options.webhooks.retryDelaysMs);
  }
  if (options.webhooks?.timeoutMs !== undefined) {
    env.HEINOTE_WEBHOOK_TIMEOUT_MS = String(options.webhooks.timeoutMs);
  }
  if (options.webhooks?.maxConsecutiveFailures !== undefined) {
    env.HEINOTE_WEBHOOK_MAX_FAILURES = String(options.webhooks.maxConsecutiveFailures);
  }
  if (options.webhooks?.rateLimitPerMinute !== undefined) {
    env.HEINOTE_WEBHOOK_RATE_LIMIT = String(options.webhooks.rateLimitPerMinute);
  }
  if (options.webhooks?.sseHeartbeatMs !== undefined) {
    env.HEINOTE_WEBHOOK_SSE_HEARTBEAT_MS = String(options.webhooks.sseHeartbeatMs);
  }
  if (options.webhooks?.allowedHosts !== undefined) {
    env.HEINOTE_WEBHOOK_ALLOWED_HOSTS = JSON.stringify(options.webhooks.allowedHosts);
  }
  if (options.webhooks?.maxAgentHop !== undefined) {
    env.WEBHOOK_MAX_AGENT_HOP = String(options.webhooks.maxAgentHop);
  }

  const child = spawn(binPath, [], { cwd: REPO_ROOT, env, stdio: ["pipe", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });

  const { url, shareOrigin, lanOrigins } = await new Promise<{
    url: string;
    shareOrigin: string | null;
    lanOrigins: string[];
  }>((resolveReady, rejectReady) => {
    let stdout = "";
    let resolvedUrl = "";
    let lanOrigin = "";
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
      for (const line of stdout.split(/\r?\n/)) {
        const trimmed = line.trim();
        const lanMatch = /^HeiNote LAN:\s+(https?:\/\/\S+)/.exec(trimmed);
        if (lanMatch) lanOrigin = lanMatch[1];
        const m = /^HeiNote:\s+(https?:\/\/\S+)/.exec(trimmed);
        if (m && !resolvedUrl) {
          resolvedUrl = m[1];
          clearTimeout(timer);
          resolveReady({
            url: resolvedUrl,
            shareOrigin: lanOrigin || resolvedUrl,
            lanOrigins: lanOrigin ? [lanOrigin] : [],
          });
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
    lanOrigins,
    async close() {
      if (child.exitCode !== null) return;
      child.kill("SIGTERM");
      await new Promise<void>((done) => {
        const t = setTimeout(() => {
          child.kill("SIGKILL");
          done();
        }, 3000);
        child.once("exit", () => {
          clearTimeout(t);
          done();
        });
      });
    },
  };
}
