#!/usr/bin/env node
/**
 * Packages the deployable pure-Go server runtime for GitHub Releases (UC-32).
 * Usage: node scripts/package-runtime.mjs <tag> [--skip-build] [--arch amd64|arm64]
 * Builds dist and a zero-CGO Linux heinote-server binary, writes a .tar.gz archive
 * and its SHA-256 under release/.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { computeAndroidShellFingerprint } from "./android-shell-fingerprint.mjs";

const args = process.argv.slice(2);
const skipBuild = args.includes("--skip-build");
const archIdx = args.indexOf("--arch");
const goarch = archIdx !== -1 && args[archIdx + 1] ? args[archIdx + 1] : "amd64";
const tag = args.find((arg, i) => !arg.startsWith("--") && (archIdx === -1 || i !== archIdx + 1));
if (!tag) {
  console.error("usage: node scripts/package-runtime.mjs <tag> [--skip-build] [--arch amd64|arm64]");
  process.exit(2);
}
const version = tag.replace(/^v/i, "");
const root = resolve(process.cwd());
const run = (cmd, argv, opts = {}) => {
  const result = spawnSync(cmd, argv, { encoding: "utf8", stdio: "inherit", ...opts });
  if (result.status !== 0) process.exit(result.status ?? 1);
};

if (!skipBuild || !existsSync(join(root, "dist", "index.html"))) {
  run("npm", ["run", "build"], { cwd: root });
}

const staging = mkdtempSync(join(tmpdir(), "heinote-runtime-"));
try {
  const androidShellFingerprint = computeAndroidShellFingerprint(root);
  const outBin = join(staging, "heinote-server");
  const ldflags = [
    "-s -w",
    `-X main.Version=${version}`,
    ...(androidShellFingerprint ? [`-X main.AndroidShellFingerprint=${androidShellFingerprint}`] : []),
  ].join(" ");
  run(
    "go",
    ["build", "-trimpath", "-ldflags", ldflags, "-o", outBin, "./cmd/heinote-server"],
    {
      cwd: join(root, "backend"),
      env: { ...process.env, CGO_ENABLED: "0", GOOS: "linux", GOARCH: goarch },
    },
  );
  chmodSync(outBin, 0o755);

  cpSync(join(root, "dist"), join(staging, "dist"), { recursive: true });
  if (existsSync(join(root, "public"))) {
    cpSync(join(root, "public"), join(staging, "public"), { recursive: true });
  }
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  writeFileSync(join(staging, "package.json"), JSON.stringify({
    name: pkg.name,
    version,
    private: true,
    repository: pkg.repository,
  }, null, 2));
  writeFileSync(join(staging, "runtime-manifest.json"), JSON.stringify({
    name: "heinote",
    version,
    arch: `linux-${goarch}`,
    ...(androidShellFingerprint ? { androidShellFingerprint } : {}),
    files: ["heinote-server", "dist", "public", "package.json", "runtime-manifest.json"],
  }, null, 2));

  const out = join(root, "release");
  mkdirSync(out, { recursive: true });
  const archive = join(out, `heinote-runtime-${tag}.tar.gz`);
  run("tar", ["-czf", archive, "-C", staging, "."], { cwd: root });
  const digest = createHash("sha256").update(readFileSync(archive)).digest("hex");
  writeFileSync(`${archive}.sha256`, `${digest}  ${archive.split("/").pop()}\n`);

  console.log(`\nArchive: ${archive}`);
  console.log(`SHA-256: ${digest}`);
  console.log(`\nAttach to the release:`);
  console.log(`  gh release upload ${tag} "${archive}" "${archive}.sha256"`);
} finally {
  rmSync(staging, { recursive: true, force: true });
}
