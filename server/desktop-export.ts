import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import type { Express, Request } from "express";
import { z } from "zod";
import { downloadFileName, validStoredFilePath } from "../src/core/files.ts";
import { isLoopbackAddress } from "./desktop-auth.ts";
import { writeExport } from "./export.ts";
import { fsyncFile } from "./files.ts";
import { fail, HttpError, type Actor, type Store, type User } from "./store.ts";

const DIALOG_TIMEOUT_MS = 5 * 60_000;
const REVEAL_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_SAVE_BYTES = 512 * 1024 * 1024;
const MAX_REVEAL_ENTRIES = 128;

export type DesktopSaveDialogResult =
  | { cancelled: true }
  | { cancelled: false; path: string };

export interface DesktopExportRunner {
  pickSavePath(options: { defaultFileName: string; initialDir?: string }): Promise<DesktopSaveDialogResult>;
  revealPath(filePath: string): Promise<void>;
}

export interface DesktopExportDeps {
  enabled: boolean;
  store: Store;
  admin: (req: Request) => Actor;
  sessionUser: (req: Request) => User | undefined;
  runner?: Partial<DesktopExportRunner>;
  maxBytes?: number;
  defaultDir?: string;
}

export interface DesktopExportSavedDto {
  saved: true;
  cancelled: false;
  path: string;
  fileName: string;
  bytes: number;
  revealToken: string;
}

export interface DesktopExportCancelledDto {
  saved: false;
  cancelled: true;
}

const accountExportSchema = z.object({
  space: z.string().trim().min(1).max(256).optional(),
}).strict();

const storedFileExportSchema = z.object({
  scope: z.string().trim().min(1).max(256).optional().default("personal"),
  path: z.string().min(1).max(320).refine(
    (value) => validStoredFilePath(value) || (value.startsWith("chat/") && validStoredFilePath(`files/${value}`)),
    "附件路径无效。",
  ),
  name: z.string().max(255).optional(),
}).strict();

const revealSchema = z.object({
  token: z.string().trim().min(1).max(128).optional(),
  path: z.string().trim().min(1).max(4096).optional(),
}).strict().refine((v) => Boolean(v.token || v.path), "需要提供文件定位凭证。");

/** Strips control chars, path separators, invalid Windows chars, and reserved device names. */
export function sanitizeExportFileName(raw: string, fallback = "export"): string {
  const stripped = String(raw ?? "").replace(/[\u0000-\u001f\u007f]/g, "");
  const parts = stripped.split(/[\\/]+/).filter(Boolean);
  let base = (parts.at(-1) ?? "").replace(/[<>:"/\\|?*]/g, "-").trim();
  base = base.replace(/[. ]+$/g, "");
  if (!base || base === "." || base === "..") return fallback;
  const extMatch = /(\.[A-Za-z0-9]{1,16})$/.exec(base);
  const ext = extMatch ? extMatch[1] : "";
  let stem = ext ? base.slice(0, -ext.length) : base;
  if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(stem)) {
    stem = `_${stem}`;
  }
  const maxStem = Math.max(1, 180 - ext.length);
  if (stem.length > maxStem) {
    stem = stem.slice(0, maxStem).replace(/[. ]+$/g, "") || "export";
  }
  return `${stem}${ext}`;
}

/** Strict loopback check: verifies raw TCP peer is loopback and rejects any proxy-forwarded request. */
export function isStrictLoopbackRequest(req: Pick<Request, "socket" | "headers">): boolean {
  const remoteAddress = req.socket?.remoteAddress;
  if (!isLoopbackAddress(remoteAddress)) return false;
  const headers = req.headers ?? {};
  if (headers["x-forwarded-for"] || headers["forwarded"] || headers["x-real-ip"]) return false;
  return true;
}

function escapeAppleScriptString(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f]/g, "").replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

export function buildMacSaveDialogScript(defaultFileName: string, initialDir?: string): string {
  const safeName = escapeAppleScriptString(sanitizeExportFileName(defaultFileName));
  const parts = [
    `choose file name with prompt "另存为"`,
    `default name "${safeName}"`,
  ];
  const dir = (initialDir ?? "").trim();
  if (dir) {
    parts.push(`default location (POSIX file "${escapeAppleScriptString(dir)}")`);
  }
  return `POSIX path of (${parts.join(" ")})`;
}

export function isMacDialogCancelled(message: string): boolean {
  const lower = message.toLowerCase();
  return lower.includes("-128") || lower.includes("user canceled") || lower.includes("user cancelled");
}

export function buildWindowsSaveDialogSpec(
  defaultFileName: string,
  initialDir?: string,
): { script: string; env: Record<string, string> } {
  const safeName = sanitizeExportFileName(defaultFileName);
  const extMatch = /\.([A-Za-z0-9]{1,12})$/.exec(safeName);
  const ext = extMatch ? extMatch[1].toLowerCase() : "";
  const filter = ext
    ? `${ext.toUpperCase()} 文件 (*.${ext})|*.${ext}|所有文件 (*.*)|*.*`
    : "所有文件 (*.*)|*.*";
  const script = [
    `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8`,
    `Add-Type -AssemblyName System.Windows.Forms`,
    `[System.Windows.Forms.Application]::EnableVisualStyles()`,
    `$dlg = New-Object System.Windows.Forms.SaveFileDialog`,
    `$dlg.Title = '另存为'`,
    `$dlg.OverwritePrompt = $true`,
    `$dlg.AddExtension = $true`,
    `if ($env:HEINOTE_EXPORT_NAME) { $dlg.FileName = $env:HEINOTE_EXPORT_NAME }`,
    `if ($env:HEINOTE_EXPORT_EXT) { $dlg.DefaultExt = $env:HEINOTE_EXPORT_EXT }`,
    `if ($env:HEINOTE_EXPORT_FILTER) { $dlg.Filter = $env:HEINOTE_EXPORT_FILTER }`,
    `if ($env:HEINOTE_EXPORT_DIR -and (Test-Path -LiteralPath $env:HEINOTE_EXPORT_DIR)) { $dlg.InitialDirectory = $env:HEINOTE_EXPORT_DIR }`,
    `$owner = New-Object System.Windows.Forms.Form`,
    `$owner.TopMost = $true`,
    `$owner.StartPosition = 'CenterScreen'`,
    `$owner.ShowInTaskbar = $false`,
    `$result = $dlg.ShowDialog($owner)`,
    `$owner.Dispose()`,
    `if ($result -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Write($dlg.FileName) }`,
  ].join("; ");
  const env: Record<string, string> = {
    HEINOTE_EXPORT_NAME: safeName,
    HEINOTE_EXPORT_EXT: ext,
    HEINOTE_EXPORT_FILTER: filter,
  };
  if (initialDir?.trim()) env.HEINOTE_EXPORT_DIR = initialDir.trim();
  return { script, env };
}

function runExecFile(
  file: string,
  args: string[],
  options: { env?: NodeJS.ProcessEnv; timeout: number; windowsHide?: boolean },
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolveRun, rejectRun) => {
    execFile(file, args, {
      encoding: "utf8",
      maxBuffer: 1024 * 1024,
      timeout: options.timeout,
      windowsHide: options.windowsHide ?? true,
      ...(options.env ? { env: options.env } : {}),
    }, (error, stdout, stderr) => {
      if (error) {
        const enriched = error as Error & { stdout?: string; stderr?: string; killed?: boolean; code?: string | number };
        enriched.stdout = stdout;
        enriched.stderr = stderr;
        rejectRun(enriched);
        return;
      }
      resolveRun({ stdout, stderr });
    });
  });
}

function isExistingDir(dirPath: string | undefined): dirPath is string {
  if (!dirPath) return false;
  try {
    return statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function resolveDefaultExportDir(overrideDir?: string, lastDir?: string): string | undefined {
  if (isExistingDir(lastDir)) return lastDir;
  if (isExistingDir(overrideDir)) return overrideDir;
  const downloads = join(homedir(), "Downloads");
  if (isExistingDir(downloads)) return downloads;
  const home = homedir();
  if (isExistingDir(home)) return home;
  return undefined;
}

async function defaultPickSavePath(options: { defaultFileName: string; initialDir?: string }): Promise<DesktopSaveDialogResult> {
  if (process.platform === "darwin") {
    const dir = isExistingDir(options.initialDir) ? options.initialDir : undefined;
    const script = buildMacSaveDialogScript(options.defaultFileName, dir);
    try {
      const { stdout } = await runExecFile("osascript", ["-e", script], { timeout: DIALOG_TIMEOUT_MS });
      const chosen = stdout.replace(/[\r\n]+$/, "");
      if (!chosen) return { cancelled: true };
      return { cancelled: false, path: chosen };
    } catch (error) {
      const err = error as Error & { stdout?: string; stderr?: string; killed?: boolean };
      const combined = `${err.stderr ?? ""}\n${err.stdout ?? ""}\n${err.message ?? ""}`;
      if (err.killed || isMacDialogCancelled(combined)) return { cancelled: true };
      fail(500, `打开保存对话框失败：${(err.stderr || err.message || "未知错误").trim()}`, "desktop_dialog_failed");
    }
  }

  if (process.platform === "win32") {
    const dir = isExistingDir(options.initialDir) ? options.initialDir : undefined;
    const spec = buildWindowsSaveDialogSpec(options.defaultFileName, dir);
    try {
      const { stdout } = await runExecFile(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-STA", "-Command", spec.script],
        { env: { ...process.env, ...spec.env }, timeout: DIALOG_TIMEOUT_MS, windowsHide: true },
      );
      const chosen = stdout.replace(/[\r\n]+$/, "");
      if (!chosen) return { cancelled: true };
      return { cancelled: false, path: chosen };
    } catch (error) {
      const err = error as Error & { killed?: boolean; stderr?: string };
      if (err.killed) return { cancelled: true };
      fail(500, `打开保存对话框失败：${(err.stderr || err.message || "未知错误").trim()}`, "desktop_dialog_failed");
    }
  }

  fail(501, "当前桌面平台暂不支持原生保存对话框。", "desktop_dialog_unsupported");
}

async function defaultRevealPath(filePath: string): Promise<void> {
  if (process.platform === "darwin") {
    await runExecFile("open", ["-R", filePath], { timeout: REVEAL_TIMEOUT_MS });
    return;
  }
  if (process.platform === "win32") {
    try {
      await runExecFile("explorer.exe", [`/select,${filePath}`], { timeout: REVEAL_TIMEOUT_MS, windowsHide: true });
    } catch (error) {
      // explorer.exe often exits with code 1 even when the window opened successfully.
      const code = (error as { code?: string | number }).code;
      if (code === "ENOENT") throw error;
    }
    return;
  }
  fail(501, "当前桌面平台暂不支持打开所在文件夹。", "desktop_reveal_unsupported");
}

async function streamRequestBodyToTempFile(req: Request, maxBytes: number): Promise<{ tempPath: string; bytes: number }> {
  const tempPath = join(tmpdir(), `heinote-export-${randomUUID()}.tmp`);
  let bytes = 0;
  const out = createWriteStream(tempPath, { flags: "wx", mode: 0o600 });
  try {
    await new Promise<void>((resolveWrite, rejectWrite) => {
      let settled = false;
      const finishErr = (err: Error) => {
        if (settled) return;
        settled = true;
        out.destroy();
        rejectWrite(err);
      };
      out.on("error", finishErr);
      req.on("error", finishErr);
      req.on("aborted", () => finishErr(new HttpError(400, "导出传输已中断。", "bad_request")));
      req.on("data", (chunk: Buffer) => {
        if (settled) return;
        bytes += chunk.length;
        if (bytes > maxBytes) {
          req.pause();
          finishErr(new HttpError(413, "导出文件超出大小上限。", "too_large"));
          return;
        }
        if (!out.write(chunk)) {
          req.pause();
          out.once("drain", () => { if (!settled) req.resume(); });
        }
      });
      req.on("end", () => {
        if (settled) return;
        out.end(() => {
          if (!settled) {
            settled = true;
            resolveWrite();
          }
        });
      });
    });
    fsyncFile(tempPath);
    return { tempPath, bytes };
  } catch (error) {
    rmSync(tempPath, { force: true });
    throw error;
  }
}

async function commitTempFileToTarget(sourceTempPath: string, targetPath: string): Promise<void> {
  const dir = dirname(targetPath);
  mkdirSync(dir, { recursive: true });
  try {
    renameSync(sourceTempPath, targetPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
    const siblingTemp = join(dir, `.heinote-export-${randomUUID()}.tmp`);
    try {
      await pipeline(createReadStream(sourceTempPath), createWriteStream(siblingTemp, { flags: "wx", mode: 0o644 }));
      fsyncFile(siblingTemp);
      renameSync(siblingTemp, targetPath);
      rmSync(sourceTempPath, { force: true });
    } catch (copyError) {
      rmSync(siblingTemp, { force: true });
      throw copyError;
    }
    return;
  }
  if (process.platform !== "win32") {
    try { chmodSync(targetPath, 0o644); } catch { /* ignore on non-POSIX filesystems */ }
  }
}

async function writeStreamAtomicallyToTarget(
  targetPath: string,
  writer: (out: NodeJS.WritableStream) => Promise<void>,
): Promise<number> {
  const dir = dirname(targetPath);
  mkdirSync(dir, { recursive: true });
  const tempPath = join(dir, `.heinote-export-${randomUUID()}.tmp`);
  const out = createWriteStream(tempPath, { flags: "wx", mode: 0o644 });
  try {
    const finished = new Promise<void>((resolveFinish, rejectFinish) => {
      out.once("finish", resolveFinish);
      out.once("error", rejectFinish);
    });
    await writer(out);
    if (!out.writableEnded) out.end();
    await finished;
    fsyncFile(tempPath);
    const bytes = statSync(tempPath).size;
    renameSync(tempPath, targetPath);
    return bytes;
  } catch (error) {
    out.destroy();
    rmSync(tempPath, { force: true });
    throw error;
  }
}

function readRequestedFileName(req: Request, fallback: string): string {
  const fromQuery = typeof req.query.name === "string" ? req.query.name : "";
  const rawHeader = typeof req.headers["x-file-name"] === "string" ? req.headers["x-file-name"] : "";
  let fromHeader = rawHeader;
  if (rawHeader) {
    try { fromHeader = decodeURIComponent(rawHeader); } catch { fromHeader = rawHeader; }
  }
  return sanitizeExportFileName(fromQuery || fromHeader, fallback);
}

interface DesktopExportState {
  deps: DesktopExportDeps;
  revealPath: DesktopExportRunner["revealPath"];
  maxBytes: number;
  revealAllowlist: Map<string, string>;
  requireDesktopOwner: (req: Request) => Actor;
  chooseTargetPath: (defaultFileName: string) => Promise<string | null>;
  registerSavedPath: (targetPath: string) => string;
  accountExportBusy: boolean;
}

async function handleSaveUpload(state: DesktopExportState, req: Request): Promise<DesktopExportSavedDto | DesktopExportCancelledDto> {
  let stagedTempPath = "";
  try {
    state.requireDesktopOwner(req);
    req.setTimeout(0);
    const defaultName = readRequestedFileName(req, "export.bin");
    const staged = await streamRequestBodyToTempFile(req, state.maxBytes);
    stagedTempPath = staged.tempPath;

    const targetPath = await state.chooseTargetPath(defaultName);
    if (!targetPath) {
      rmSync(stagedTempPath, { force: true });
      stagedTempPath = "";
      return { saved: false, cancelled: true };
    }

    await commitTempFileToTarget(stagedTempPath, targetPath);
    stagedTempPath = "";
    const revealToken = state.registerSavedPath(targetPath);
    return {
      saved: true,
      cancelled: false,
      path: targetPath,
      fileName: basename(targetPath),
      bytes: staged.bytes,
      revealToken,
    };
  } catch (error) {
    if (stagedTempPath) rmSync(stagedTempPath, { force: true });
    throw error;
  }
}

async function handleSaveAccountExport(state: DesktopExportState, req: Request): Promise<DesktopExportSavedDto | DesktopExportCancelledDto> {
  let locked = false;
  try {
    const who = state.requireDesktopOwner(req);
    const input = accountExportSchema.parse(req.body ?? {});
    const onlyScope = input.space !== undefined
      ? state.deps.store.scope(who, input.space === "personal" ? "personal" : input.space)
      : undefined;
    if (state.accountExportBusy) {
      fail(429, "你已有一个导出任务正在进行，请等待完成后重试。", "export_busy");
    }
    req.setTimeout(0);
    const defaultName = `notes-export-${new Date().toISOString().slice(0, 10)}.zip`;
    const targetPath = await state.chooseTargetPath(defaultName);
    if (!targetPath) return { saved: false, cancelled: true };
    if (state.accountExportBusy) {
      fail(429, "你已有一个导出任务正在进行，请等待完成后重试。", "export_busy");
    }
    state.accountExportBusy = true;
    locked = true;
    const bytes = await writeStreamAtomicallyToTarget(targetPath, async (out) => {
      await writeExport(out, state.deps.store, who, { onlyScope });
    });
    const revealToken = state.registerSavedPath(targetPath);
    return {
      saved: true,
      cancelled: false,
      path: targetPath,
      fileName: basename(targetPath),
      bytes,
      revealToken,
    };
  } finally {
    if (locked) state.accountExportBusy = false;
  }
}

async function handleSaveStoredFile(state: DesktopExportState, req: Request): Promise<DesktopExportSavedDto | DesktopExportCancelledDto> {
  const who = state.requireDesktopOwner(req);
  const input = storedFileExportSchema.parse(req.body ?? {});
  const scope = state.deps.store.scope(who, input.scope, false);
  const meta = state.deps.store.files.stat(scope, input.path);
  if (!meta) fail(404, "附件不存在。", "not_found");
  const suggested = sanitizeExportFileName(
    input.name || downloadFileName({ path: input.path, type: meta.type }),
    "attachment",
  );
  req.setTimeout(0);
  const targetPath = await state.chooseTargetPath(suggested);
  if (!targetPath) return { saved: false, cancelled: true };
  const file = state.deps.store.files.read(scope, input.path);
  if (!file) fail(404, "附件不存在。", "not_found");
  const bytes = await writeStreamAtomicallyToTarget(targetPath, async (out) => {
    await pipeline(file.stream, out);
  });
  const revealToken = state.registerSavedPath(targetPath);
  return {
    saved: true,
    cancelled: false,
    path: targetPath,
    fileName: basename(targetPath),
    bytes,
    revealToken,
  };
}

async function handleRevealFile(state: DesktopExportState, req: Request): Promise<{ ok: true; path: string }> {
  state.requireDesktopOwner(req);
  const input = revealSchema.parse(req.body ?? {});
  let targetPath: string | undefined;
  if (input.token) {
    targetPath = state.revealAllowlist.get(input.token);
  } else if (input.path) {
    const candidate = resolve(input.path);
    for (const allowed of state.revealAllowlist.values()) {
      if (allowed === candidate) {
        targetPath = allowed;
        break;
      }
    }
  }
  if (!targetPath) {
    fail(403, "仅允许定位本次会话通过小黑笔记导出的文件。", "reveal_not_allowed");
  }
  if (!existsSync(targetPath)) {
    fail(404, "导出的文件已被移动或删除。", "not_found");
  }
  await state.revealPath(targetPath);
  return { ok: true, path: targetPath };
}

export function attachDesktopExportRoutes(app: Express, deps: DesktopExportDeps): void {
  const pickSavePath = deps.runner?.pickSavePath ?? defaultPickSavePath;
  const revealPath = deps.runner?.revealPath ?? defaultRevealPath;
  const revealAllowlist = new Map<string, string>();
  let lastExportDir: string | undefined;
  let dialogOpen = false;

  const state: DesktopExportState = {
    deps,
    revealPath,
    maxBytes: deps.maxBytes ?? DEFAULT_MAX_SAVE_BYTES,
    revealAllowlist,
    accountExportBusy: false,
    requireDesktopOwner: (req: Request): Actor => {
      const who = deps.admin(req);
      if (!deps.sessionUser(req) || who.tokenId !== undefined) {
        fail(403, "桌面端原生保存仅限本机登录会话调用。", "forbidden");
      }
      if (!deps.enabled) {
        fail(409, "当前运行环境不是受桌面启动器托管的实例。", "desktop_export_unavailable");
      }
      if (!isStrictLoopbackRequest(req)) {
        fail(403, "桌面端原生保存仅限本机客户端调用。", "desktop_loopback_required");
      }
      return who;
    },
    registerSavedPath: (targetPath: string): string => {
      const resolved = resolve(targetPath);
      lastExportDir = dirname(resolved);
      while (revealAllowlist.size >= MAX_REVEAL_ENTRIES) {
        const oldest = revealAllowlist.keys().next().value;
        if (oldest === undefined) break;
        revealAllowlist.delete(oldest);
      }
      const token = randomUUID();
      revealAllowlist.set(token, resolved);
      return token;
    },
    chooseTargetPath: async (defaultFileName: string): Promise<string | null> => {
      if (dialogOpen) {
        fail(409, "已有另存为窗口正在等待确认，请先完成或取消。", "desktop_dialog_busy");
      }
      dialogOpen = true;
      try {
        const initialDir = resolveDefaultExportDir(deps.defaultDir, lastExportDir);
        const picked = await pickSavePath({ defaultFileName, initialDir });
        if (picked.cancelled || !picked.path?.trim()) return null;
        return resolve(picked.path.trim());
      } finally {
        dialogOpen = false;
      }
    },
  };

  app.post("/api/admin/desktop-export/save", async (req, res, next) => {
    try { res.setTimeout(0); res.json(await handleSaveUpload(state, req)); }
    catch (error) { next(error); }
  });

  app.post("/api/admin/desktop-export/account", async (req, res, next) => {
    try { res.setTimeout(0); res.json(await handleSaveAccountExport(state, req)); }
    catch (error) { next(error); }
  });

  app.post("/api/admin/desktop-export/file", async (req, res, next) => {
    try { res.setTimeout(0); res.json(await handleSaveStoredFile(state, req)); }
    catch (error) { next(error); }
  });

  app.post("/api/admin/desktop-export/reveal", async (req, res, next) => {
    try { res.json(await handleRevealFile(state, req)); }
    catch (error) { next(error); }
  });
}
