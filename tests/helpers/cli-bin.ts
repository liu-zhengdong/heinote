import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const cliDir = join(repoRoot, "cli");

const builtCache = new Map<string, string>();

export function hostGoPlatform(): { os: string; arch: string; ext: string } {
  const osMap: Record<string, string> = { darwin: "darwin", linux: "linux", win32: "windows" };
  const archMap: Record<string, string> = { arm64: "arm64", x64: "amd64" };
  const os = osMap[process.platform] ?? process.platform;
  const arch = archMap[process.arch] ?? process.arch;
  return { os, arch, ext: os === "windows" ? ".exe" : "" };
}

/** Build a real Go `heinote` CLI binary with the requested `main.Version` at `outPath`. */
export function buildCliBinaryTo(outPath: string, version = "dev"): string {
  mkdirSync(dirname(outPath), { recursive: true });
  const tmpOut = `${outPath}.tmp-${process.pid}-${Math.random().toString(16).slice(2, 8)}`;
  try {
    execFileSync(
      "go",
      ["build", "-trimpath", "-ldflags", `-s -w -X main.Version=${version}`, "-o", tmpOut, "."],
      {
        cwd: cliDir,
        stdio: "pipe",
        env: { ...process.env, CGO_ENABLED: "0" },
      },
    );
    renameSync(tmpOut, outPath);
    return outPath;
  } catch (err) {
    rmSync(tmpOut, { force: true });
    throw err;
  }
}

/** Lazily build once per process and return the path to a runnable Go `heinote` binary. */
export function ensureCliBinary(version = "dev"): string {
  const cached = builtCache.get(version);
  if (cached && existsSync(cached)) return cached;
  const { ext } = hostGoPlatform();
  const dir = join(tmpdir(), `heinote-test-cli-${process.pid}`);
  const binPath = join(dir, `heinote-${version.replace(/[^a-zA-Z0-9._-]/g, "_")}${ext}`);
  buildCliBinaryTo(binPath, version);
  builtCache.set(version, binPath);
  return binPath;
}
