#!/usr/bin/env node
/**
 * Build, unit-test, sign-verify, and optionally ADB-install the HeiNote Android APK.
 * Zero third-party dependencies. Auto-discovers JDK 17, Android SDK, Gradle 8.11+,
 * and `~/.config/heinote/android-signing.env`.
 *
 * Usage:
 *   node scripts/build-android.mjs --test-only
 *   node scripts/build-android.mjs [--variant debug|release] [--require-signing] [--tag vX.Y.Z] [--install]
 */
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { computeAndroidShellFingerprint } from "./android-shell-fingerprint.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ANDROID_DIR = join(ROOT, "android");
const RELEASE_DIR = join(ROOT, "release");
const DEFAULT_SIGNING_ENV = join(homedir(), ".config", "heinote", "android-signing.env");

function parseArgs(argv) {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  const opts = {
    variant: "debug",
    requireSigning: false,
    testOnly: false,
    install: false,
    tag: `v${pkg.version}`,
    signingEnv: process.env.HEINOTE_ANDROID_SIGNING_ENV || DEFAULT_SIGNING_ENV,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--variant" && argv[i + 1]) opts.variant = argv[++i].toLowerCase();
    else if (a === "--require-signing") opts.requireSigning = true;
    else if (a === "--test-only") opts.testOnly = true;
    else if (a === "--install") opts.install = true;
    else if (a === "--tag" && argv[i + 1]) opts.tag = argv[++i];
    else if (a === "--signing-env" && argv[i + 1]) opts.signingEnv = resolve(argv[++i]);
    else if (a === "--help" || a === "-h") {
      console.log("Usage: node scripts/build-android.mjs [--test-only] [--variant debug|release] [--require-signing] [--tag vX.Y.Z] [--install]");
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${a}`);
    }
  }
  if (opts.variant !== "debug" && opts.variant !== "release") {
    throw new Error(`Invalid --variant "${opts.variant}" (expected debug or release)`);
  }
  return opts;
}

function tryCapture(cmd, args) {
  const res = spawnSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  return res.status === 0 ? res.stdout.trim() : "";
}

function firstExisting(candidates) {
  for (const c of candidates) {
    if (c && existsSync(c)) return c;
  }
  return "";
}

function loadEnvFile(filePath) {
  const out = {};
  if (!filePath || !existsSync(filePath)) return out;
  for (const rawLine of readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const k = line.slice(0, eq).trim();
    let v = line.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    out[k] = v;
  }
  return out;
}

function resolveToolchain() {
  const miseJava = tryCapture("mise", ["where", "java@temurin-17"]);
  const javaHome = firstExisting([
    process.env.ANDROID_JAVA_HOME,
    process.env.JAVA_HOME,
    miseJava,
    "/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home",
    "/usr/local/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home",
  ]);
  const sdkDir = firstExisting([
    process.env.ANDROID_SDK_ROOT,
    process.env.ANDROID_HOME,
    "/opt/homebrew/share/android-commandlinetools",
    join(homedir(), "Library", "Android", "sdk"),
  ]);
  if (!sdkDir) {
    throw new Error("Android SDK not found; set ANDROID_SDK_ROOT or install android-commandlinetools.");
  }

  const miseGradle = tryCapture("mise", ["where", "gradle@8.11.1"]);
  const miseGradleNested = [];
  if (miseGradle && existsSync(miseGradle)) {
    for (const entry of readdirSync(miseGradle)) {
      if (entry.startsWith("gradle-")) {
        miseGradleNested.push(join(miseGradle, entry, "bin", "gradle"));
      }
    }
  }
  const gradleBin = firstExisting([
    join(ANDROID_DIR, "gradlew"),
    miseGradle ? join(miseGradle, "bin", "gradle") : "",
    ...miseGradleNested,
    tryCapture("which", ["gradle"]),
  ]);
  if (!gradleBin) {
    throw new Error("Gradle not found; install gradle 8.11+ or provide android/gradlew.");
  }

  let apksigner = "";
  const btDir = join(sdkDir, "build-tools");
  if (existsSync(btDir)) {
    const versions = readdirSync(btDir).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    for (let i = versions.length - 1; i >= 0; i -= 1) {
      const cand = join(btDir, versions[i], "apksigner");
      if (existsSync(cand)) { apksigner = cand; break; }
    }
  }
  return { javaHome, sdkDir, gradleBin, apksigner };
}

function sha256File(filePath) {
  const hash = createHash("sha256").update(readFileSync(filePath)).digest("hex");
  return hash;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const { javaHome, sdkDir, gradleBin, apksigner } = resolveToolchain();
  const fileSigning = !process.env.HEINOTE_ANDROID_KEYSTORE ? loadEnvFile(opts.signingEnv) : {};
  const env = {
    ...process.env,
    ...fileSigning,
    ...(javaHome ? { JAVA_HOME: javaHome } : {}),
    ANDROID_SDK_ROOT: sdkDir,
    ANDROID_HOME: sdkDir,
  };

  if (opts.testOnly) {
    execFileSync(gradleBin, ["--no-daemon", "testDebugUnitTest"], { cwd: ANDROID_DIR, env, stdio: "inherit" });
    return;
  }

  const versionName = opts.tag.replace(/^v/i, "");
  const shellFingerprint = computeAndroidShellFingerprint(ROOT);
  const task = opts.variant === "release" ? "assembleRelease" : "assembleDebug";
  const gradleArgs = [
    "--no-daemon",
    `-PheinoteVersionName=${versionName}`,
    `-PheinoteShellFingerprint=${shellFingerprint}`,
  ];
  if (opts.requireSigning) gradleArgs.push("-PheinoteRequireReleaseSigning=true");
  gradleArgs.push(task);

  execFileSync(gradleBin, gradleArgs, { cwd: ANDROID_DIR, env, stdio: "inherit" });

  const builtApk = join(
    ANDROID_DIR,
    "app",
    "build",
    "outputs",
    "apk",
    opts.variant,
    opts.variant === "release" ? "app-release.apk" : "app-debug.apk",
  );
  if (!existsSync(builtApk)) {
    throw new Error(`Expected APK not found at ${builtApk}`);
  }

  mkdirSync(RELEASE_DIR, { recursive: true });
  const outName = opts.variant === "release" ? `HeiNote-${opts.tag}-android.apk` : "HeiNote-debug-android.apk";
  const outPath = join(RELEASE_DIR, outName);
  copyFileSync(builtApk, outPath);

  if (opts.variant === "release" && opts.requireSigning) {
    if (!apksigner) {
      throw new Error("apksigner not found in Android SDK build-tools; cannot verify release signature.");
    }
    const certInfo = execFileSync(apksigner, ["verify", "--print-certs", outPath], {
      cwd: ROOT,
      env,
      encoding: "utf8",
    });
    if (certInfo.includes("CN=Android Debug")) {
      throw new Error("Refusing release APK signed with Android Debug key.");
    }
  }

  const digest = sha256File(outPath);
  writeFileSync(`${outPath}.sha256`, `${digest}  ${outName}\n`, "utf8");
  console.log(`[android] Built ${outPath} (shell: ${shellFingerprint || "none"}, sha256: ${digest.slice(0, 16)}...)`);

  if (opts.install) {
    execFileSync("adb", ["install", "-r", outPath], { cwd: ROOT, env, stdio: "inherit" });
  }
}

try {
  main();
} catch (err) {
  console.error(`[android] FAIL: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
