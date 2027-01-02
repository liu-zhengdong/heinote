#!/usr/bin/env node
/**
 * Builds HeiNote desktop installer bundles for Windows (x64) and macOS (arm64 / x64).
 *
 * Output under release/:
 *   - darwin-arm64 / darwin-x64:
 *       HeiNote-<tag>-macos-<arch>.dmg (+ .sha256)
 *   - win-x64:
 *       HeiNote-<tag>-win-x64.zip (+ .sha256)
 *       HeiNote-Setup-<tag>-win-x64.exe (+ .sha256)   [via NSIS makensis (cross-platform) or Inno Setup ISCC]
 *
 * Usage:
 *   node scripts/build-desktop.mjs --target darwin-arm64 [--tag v0.1.85] [--skip-client-build]
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, closeSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { computeAndroidShellFingerprint } from "./android-shell-fingerprint.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DESKTOP_DIR = join(ROOT, "desktop");
const CLI_DIR = join(ROOT, "cli");
const RELEASE_DIR = join(ROOT, "release");

const TARGETS = {
  "darwin-arm64": { goos: "darwin", goarch: "arm64" },
  "darwin-x64": { goos: "darwin", goarch: "amd64" },
  "win-x64": { goos: "windows", goarch: "amd64" },
};

function defaultTargetForHost() {
  if (process.platform === "darwin") return process.arch === "arm64" ? "darwin-arm64" : "darwin-x64";
  if (process.platform === "win32") return "win-x64";
  return "win-x64";
}

function parseArgs(argv) {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  let target = defaultTargetForHost();
  let tag = `v${pkg.version}`;
  let skipClientBuild = false;
  let appBundlePath = null;
  let archivePath = null;
  let cliBinPath = null;
  let outDir = RELEASE_DIR;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--target" && argv[i + 1]) target = argv[++i];
    else if (arg === "--tag" && argv[i + 1]) tag = argv[++i];
    else if (arg === "--out" && argv[i + 1]) outDir = resolve(argv[++i]);
    else if (arg === "--app-bundle" && argv[i + 1]) appBundlePath = resolve(argv[++i]);
    else if (arg === "--archive" && argv[i + 1]) archivePath = resolve(argv[++i]);
    else if (arg === "--cli-bin" && argv[i + 1]) cliBinPath = resolve(argv[++i]);
    else if (arg === "--skip-client-build") skipClientBuild = true;
    else {
      console.error(`Unknown argument: ${arg}`);
      process.exit(2);
    }
  }
  if (!TARGETS[target]) {
    console.error(`Unsupported --target "${target}". Supported: ${Object.keys(TARGETS).join(", ")}`);
    process.exit(2);
  }
  return { target, tag, version: tag.replace(/^v/i, ""), skipClientBuild, appBundlePath, archivePath, cliBinPath, outDir };
}

function run(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, { stdio: "inherit", ...opts });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`${cmd} ${args.join(" ")} failed with exit code ${res.status}`);
  }
}

function writeSha256(filePath) {
  const digest = createHash("sha256").update(readFileSync(filePath)).digest("hex");
  const name = filePath.split(/[\\/]/).pop();
  writeFileSync(`${filePath}.sha256`, `${digest}  ${name}\n`, "utf8");
  return digest;
}

function buildGoLauncher({ target, version, outBinary }) {
  const spec = TARGETS[target];
  const ldflags = spec.goos === "windows"
    ? `-H=windowsgui -s -w -X main.Version=${version}`
    : `-s -w -X main.Version=${version}`;
  const env = {
    ...process.env,
    GOOS: spec.goos,
    GOARCH: spec.goarch,
  };
  if (spec.goos === "windows") {
    env.CGO_ENABLED = "0";
  } else if (spec.goos === "darwin") {
    env.CGO_ENABLED = "1";
    const clangArch = spec.goarch === "amd64" ? "x86_64" : "arm64";
    env.CGO_CFLAGS = `${env.CGO_CFLAGS ? `${env.CGO_CFLAGS} ` : ""}-arch ${clangArch}`;
    env.CGO_LDFLAGS = `${env.CGO_LDFLAGS ? `${env.CGO_LDFLAGS} ` : ""}-arch ${clangArch}`;
  }
  run("go", ["build", "-tags", "production", "-trimpath", "-ldflags", ldflags, "-o", outBinary, "."], {
    cwd: DESKTOP_DIR,
    env,
  });
}

function buildGoCli({ target, tag, version, outDir }) {
  const spec = TARGETS[target];
  const ext = spec.goos === "windows" ? ".exe" : "";
  const assetName = `heinote-cli-${tag}-${spec.goos}-${spec.goarch}${ext}`;
  mkdirSync(outDir, { recursive: true });
  const outBinary = join(outDir, assetName);
  run(
    "go",
    ["build", "-trimpath", "-ldflags", `-s -w -X main.Version=${version}`, "-o", outBinary, "."],
    {
      cwd: CLI_DIR,
      env: {
        ...process.env,
        CGO_ENABLED: "0",
        GOOS: spec.goos,
        GOARCH: spec.goarch,
      },
    },
  );
  if (spec.goos !== "windows") {
    chmodSync(outBinary, 0o755);
  }
  // Intentionally omit a static .sha256 file here: macOS ad-hoc `codesign --deep`
  // mutates Mach-O binaries inside Contents/Resources/, and the embedded backend
  // hashes the exact on-disk binary bytes directly (cached by size + mtime).
  console.log(`Bundled host CLI binary: ${assetName}`);
  return outBinary;
}

function generateMacIcns(outIcnsPath) {
  const iconset = mkdtempSync(join(tmpdir(), "heinote-iconset-"));
  const dir = join(iconset, "AppIcon.iconset");
  mkdirSync(dir, { recursive: true });
  // Use the Apple HIG padded icon (80.5% body + transparent safe margin) so
  // Finder, Applications, and the macOS Dock match native app icon sizing.
  const sourceIcon = join(DESKTOP_DIR, "assets", "appicon_macos.png");
  try {
    const entries = [
      [16, "icon_16x16.png"],
      [32, "icon_16x16@2x.png"],
      [32, "icon_32x32.png"],
      [64, "icon_32x32@2x.png"],
      [128, "icon_128x128.png"],
      [256, "icon_128x128@2x.png"],
      [256, "icon_256x256.png"],
      [512, "icon_256x256@2x.png"],
      [512, "icon_512x512.png"],
      [1024, "icon_512x512@2x.png"],
    ];
    for (const [size, dst] of entries) {
      run("sips", ["-z", String(size), String(size), sourceIcon, "--out", join(dir, dst)], {
        stdio: "ignore",
      });
    }
    run("iconutil", ["-c", "icns", dir, "-o", outIcnsPath]);
  } finally {
    rmSync(iconset, { recursive: true, force: true });
  }
}

function findMakensis() {
  const candidates = [
    process.env.MAKENSIS_PATH,
    process.platform === "win32" ? "makensis.exe" : "makensis",
    "/opt/homebrew/bin/makensis",
    "/usr/local/bin/makensis",
    "/usr/bin/makensis",
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (candidate === "makensis" || candidate === "makensis.exe") {
      const check = spawnSync(process.platform === "win32" ? "where" : "which", [candidate], { encoding: "utf8" });
      if (check.status === 0 && check.stdout.trim()) return check.stdout.trim().split(/\r?\n/)[0];
    } else if (existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function findISCC() {
  const candidates = [
    process.env.ISCC_PATH,
    "ISCC.exe",
    "C:\\Program Files (x86)\\Inno Setup 6\\ISCC.exe",
    "C:\\Program Files\\Inno Setup 6\\ISCC.exe",
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (candidate === "ISCC.exe") {
      const check = spawnSync("where", ["ISCC.exe"], { encoding: "utf8" });
      if (check.status === 0 && check.stdout.trim()) return check.stdout.trim().split(/\r?\n/)[0];
    } else if (existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

async function buildMacInstaller({ target, tag, version, appBundleDir, outDir }) {
  if (process.platform !== "darwin") {
    throw new Error(`Building ${target} (.app + .dmg) requires macOS.`);
  }
  const archLabel = target === "darwin-arm64" ? "arm64" : "x64";
  const stage = mkdtempSync(join(tmpdir(), `heinote-mac-${archLabel}-`));
  try {
    const appPath = join(stage, "HeiNote.app");
    const macosDir = join(appPath, "Contents", "MacOS");
    const resourcesDir = join(appPath, "Contents", "Resources");
    mkdirSync(macosDir, { recursive: true });
    mkdirSync(resourcesDir, { recursive: true });

    const launcherBin = join(macosDir, "HeiNote");
    buildGoLauncher({ target, version, outBinary: launcherBin });
    chmodSync(launcherBin, 0o755);

    cpSync(appBundleDir, join(resourcesDir, "app"), { recursive: true });

    generateMacIcns(join(resourcesDir, "AppIcon.icns"));
    const plistTmpl = readFileSync(join(DESKTOP_DIR, "packaging", "Info.plist.tmpl"), "utf8");
    writeFileSync(
      join(appPath, "Contents", "Info.plist"),
      plistTmpl.replaceAll("__VERSION__", version),
      "utf8",
    );

    // Ad-hoc sign locally so Apple Silicon macOS accepts the assembled bundle without corrupt-signature errors.
    run("codesign", ["--force", "--deep", "--sign", "-", appPath]);

    // Stage DMG layout with Applications symlink.
    const dmgStage = join(stage, "dmg-root");
    mkdirSync(dmgStage, { recursive: true });
    cpSync(appPath, join(dmgStage, "HeiNote.app"), { recursive: true });
    symlinkSync("/Applications", join(dmgStage, "Applications"));

    mkdirSync(outDir, { recursive: true });
    const dmgPath = join(outDir, `HeiNote-${tag}-macos-${archLabel}.dmg`);
    rmSync(dmgPath, { force: true });
    run("hdiutil", [
      "create",
      "-volname", "HeiNote",
      "-srcfolder", dmgStage,
      "-ov",
      "-format", "ULMO",
      dmgPath,
    ]);
    const sha = writeSha256(dmgPath);
    console.log(`\nBuilt macOS DMG: ${dmgPath}`);
    console.log(`SHA-256: ${sha}`);
    return [dmgPath, `${dmgPath}.sha256`];
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

async function buildWindowsInstaller({ target, tag, version, appBundleDir, outDir }) {
  const stage = mkdtempSync(join(tmpdir(), "heinote-win-x64-"));
  try {
    const payloadDir = join(stage, "HeiNote");
    mkdirSync(payloadDir, { recursive: true });

    buildGoLauncher({ target, version, outBinary: join(payloadDir, "HeiNote.exe") });
    cpSync(appBundleDir, join(payloadDir, "app"), { recursive: true });
    cpSync(join(DESKTOP_DIR, "assets", "tray.ico"), join(payloadDir, "heinote.ico"));

    mkdirSync(outDir, { recursive: true });
    const outputs = [];

    // 1. Always produce a portable zip archive (works without admin rights).
    const zipPath = join(outDir, `HeiNote-${tag}-win-x64.zip`);
    rmSync(zipPath, { force: true });
    if (process.platform === "win32") {
      run("powershell", [
        "-NoProfile",
        "-Command",
        `Compress-Archive -Path '${payloadDir}' -DestinationPath '${zipPath}' -Force`,
      ]);
    } else {
      run("zip", ["-rq", zipPath, "HeiNote"], { cwd: stage });
    }
    const zipSha = writeSha256(zipPath);
    console.log(`\nBuilt Windows portable ZIP: ${zipPath}`);
    console.log(`SHA-256: ${zipSha}`);
    outputs.push(zipPath, `${zipPath}.sha256`);

    // 2. Produce Windows Setup .exe installer: prefer cross-platform NSIS (`makensis`,
    //    works natively on macOS/Linux/Windows), falling back to Inno Setup (`ISCC.exe`) on Windows.
    const setupBase = `HeiNote-Setup-${tag}-win-x64`;
    const setupPath = join(outDir, `${setupBase}.exe`);
    const makensis = findMakensis();
    const iscc = !makensis && process.platform === "win32" ? findISCC() : null;
    if (makensis) {
      rmSync(setupPath, { force: true });
      const flagPrefix = process.platform === "win32" ? "/" : "-";
      const defFlag = `${flagPrefix}D`;
      const hasUtf8Locale = /utf-?8/i.test(process.env.LC_ALL || process.env.LC_CTYPE || process.env.LANG || "");
      const nsisEnv = process.platform !== "win32" && !hasUtf8Locale
        ? { ...process.env, LC_CTYPE: "en_US.UTF-8" }
        : process.env;
      run(makensis, [
        `${flagPrefix}INPUTCHARSET`, "UTF8",
        `${defFlag}APP_VERSION=${version}`,
        `${defFlag}STAGE_DIR=${payloadDir}`,
        `${defFlag}OUT_FILE=${setupPath}`,
        `${defFlag}ICON_FILE=${join(DESKTOP_DIR, "assets", "tray.ico")}`,
        join(DESKTOP_DIR, "packaging", "heinote.nsi"),
      ], { env: nsisEnv });
      const exeSha = writeSha256(setupPath);
      console.log(`Built Windows Setup EXE (NSIS): ${setupPath}`);
      console.log(`SHA-256: ${exeSha}`);
      outputs.push(setupPath, `${setupPath}.sha256`);
    } else if (iscc) {
      rmSync(setupPath, { force: true });
      run(iscc, [
        `/DAppVersion=${version}`,
        `/DStageDir=${payloadDir}`,
        `/DOutDir=${outDir}`,
        `/DOutBase=${setupBase}`,
        `/DIconFile=${join(DESKTOP_DIR, "assets", "tray.ico")}`,
        join(DESKTOP_DIR, "packaging", "heinote.iss"),
      ]);
      const exeSha = writeSha256(setupPath);
      console.log(`Built Windows Setup EXE (Inno Setup): ${setupPath}`);
      console.log(`SHA-256: ${exeSha}`);
      outputs.push(setupPath, `${setupPath}.sha256`);
    } else {
      console.log("Neither makensis (NSIS) nor ISCC.exe (Inno Setup) found; skipped .exe installer (portable .zip built).");
    }
    return outputs;
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

const WEB_BUNDLE = "heinote-desktop-web";
const versionPattern = /^[0-9]+[.][0-9]+[.][0-9]+(?:-[A-Za-z0-9.-]+)?$/;
// Vite copies `public/` into `dist/` during build; omit `public/` to avoid duplicating brand assets.
const webFiles = ["dist", "changelog.json"];

// A web-only hot update must explicitly declare compatibility with older
// launchers. By default the release needs its matching embedded Go backend.
export function buildDesktopBundle({ outDir, tag, skipClientBuild = false }) {
  const version = (tag || JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version).replace(/^v/i, "");
  const minLauncherVersion = (process.env.HEINOTE_MIN_LAUNCHER_VERSION || version).replace(/^v/i, "");
  if (!versionPattern.test(version) || !versionPattern.test(minLauncherVersion)) {
    throw new Error("Expected a desktop version and minimum launcher version in x.y.z format");
  }
  if (!skipClientBuild || !existsSync(join(ROOT, "dist", "index.html"))) {
    run("npm", ["run", "build"], { cwd: ROOT, shell: process.platform === "win32" });
  }
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  for (const name of webFiles) {
    const src = join(ROOT, name);
    if (existsSync(src)) cpSync(src, join(outDir, name), { recursive: true });
  }
  const androidShellFingerprint = computeAndroidShellFingerprint(ROOT);
  const manifest = {
    name: WEB_BUNDLE,
    version,
    minLauncherVersion,
    ...(androidShellFingerprint ? { androidShellFingerprint } : {}),
  };
  writeFileSync(join(outDir, "desktop-app-manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  return outDir;
}

function prepareAppBundle({ appBundlePath, outDir, tag, skipClientBuild }) {
  if (!appBundlePath) return buildDesktopBundle({ outDir, tag, skipClientBuild });
  if (!existsSync(appBundlePath)) {
    throw new Error(`Prebuilt --app-bundle not found: ${appBundlePath}`);
  }
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  if (statSync(appBundlePath).isDirectory()) {
    cpSync(appBundlePath, outDir, { recursive: true });
  } else {
    // Stream the tarball via stdin into `cwd: outDir` so neither `-f` nor `-C`
    // ever passes a Windows drive path ("C:\..." / "D:\...") to Git Bash GNU tar.
    const fd = openSync(appBundlePath, "r");
    try {
      const res = spawnSync("tar", ["-xz"], {
        cwd: outDir,
        stdio: [fd, "inherit", "inherit"],
      });
      if (res.error) throw res.error;
      if (res.status !== 0) {
        throw new Error(`tar -xz < ${appBundlePath} failed with exit code ${res.status}`);
      }
    } finally {
      closeSync(fd);
    }
  }
  const manifest = JSON.parse(readFileSync(join(outDir, "desktop-app-manifest.json"), "utf8"));
  if (manifest.name !== WEB_BUNDLE || manifest.version !== tag.replace(/^v/i, "") ||
      !versionPattern.test(manifest.minLauncherVersion || "") || !existsSync(join(outDir, "dist", "index.html"))) {
    throw new Error("Incompatible prebuilt desktop web bundle");
  }
  const allowed = new Set([...webFiles, "desktop-app-manifest.json"]);
  for (const name of readdirSync(outDir)) {
    if (!allowed.has(name)) throw new Error(`Unexpected desktop bundle entry: ${name}`);
  }
  console.log(`Using prebuilt app bundle: ${appBundlePath}`);
  return outDir;
}

function stagePrebuiltCli({ target, tag, cliBinPath, outDir }) {
  if (!existsSync(cliBinPath)) {
    throw new Error(`Prebuilt --cli-bin not found: ${cliBinPath}`);
  }
  const spec = TARGETS[target];
  const ext = spec.goos === "windows" ? ".exe" : "";
  const assetName = `heinote-cli-${tag}-${spec.goos}-${spec.goarch}${ext}`;
  mkdirSync(outDir, { recursive: true });
  const outBinary = join(outDir, assetName);
  cpSync(cliBinPath, outBinary);
  if (spec.goos !== "windows") chmodSync(outBinary, 0o755);
  console.log(`Bundled prebuilt CLI binary: ${assetName}`);
  return outBinary;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const workDir = mkdtempSync(join(tmpdir(), "heinote-desktop-build-"));
  try {
    const appBundleDir = join(workDir, "app");
    if (args.archivePath) {
      buildDesktopBundle({ outDir: appBundleDir, tag: args.tag, skipClientBuild: args.skipClientBuild });
      mkdirSync(dirname(args.archivePath), { recursive: true });
      rmSync(args.archivePath, { force: true });
      run("tar", ["-czf", args.archivePath, "-C", appBundleDir, "."]);
      const digest = writeSha256(args.archivePath);
      console.log(`Desktop web archive ready: ${args.archivePath}`);
      console.log(`SHA-256: ${digest}`);
      return;
    }
    prepareAppBundle({
      appBundlePath: args.appBundlePath,
      outDir: appBundleDir,
      tag: args.tag,
      skipClientBuild: args.skipClientBuild,
    });
    if (args.cliBinPath) {
      stagePrebuiltCli({ target: args.target, tag: args.tag, cliBinPath: args.cliBinPath, outDir: join(appBundleDir, "cli") });
    } else {
      buildGoCli({ target: args.target, tag: args.tag, version: args.version, outDir: join(appBundleDir, "cli") });
    }

    if (args.target.startsWith("darwin-")) {
      await buildMacInstaller({ ...args, appBundleDir });
    } else {
      await buildWindowsInstaller({ ...args, appBundleDir });
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main();
}
