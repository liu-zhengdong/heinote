import type { Express, Request } from "express";
import { z } from "zod";
import { importDesktopMarkdownToPersonal } from "./desktop-auth.ts";
import { isLocalMachineAddress } from "./network.ts";
import { fail, type Store, type User } from "./store.ts";

export interface LocalFileSummaryDto {
  id: string;
  path: string;
  name: string;
  dir: string;
  openedAt: string;
  exists: boolean;
  size: number;
  mtimeMs: number;
}

export interface LocalFileDocumentDto extends LocalFileSummaryDto {
  content: string;
  hash: string;
}

export interface LocalFilePickDto {
  cancelled: boolean;
  files?: LocalFileSummaryDto[];
  error?: string;
}

export interface LocalFileSaveOutcome {
  ok: true;
  doc: LocalFileDocumentDto;
}

export interface LocalFileSaveConflict {
  ok: false;
  conflict: true;
  error: string;
  disk: LocalFileDocumentDto;
}

export interface DesktopLocalFilesBridge {
  readonly enabled: boolean;
  list(): Promise<LocalFileSummaryDto[]>;
  pick(): Promise<LocalFilePickDto>;
  read(id: string): Promise<LocalFileDocumentDto>;
  save(id: string, input: { content: string; expectedHash?: string; force?: boolean }): Promise<LocalFileSaveOutcome | LocalFileSaveConflict>;
  close(id: string): Promise<{ ok: boolean; closed: boolean }>;
  reveal(id: string): Promise<void>;
  readAsset(id: string, ref: string): Promise<{ bytes: Buffer; contentType: string }>;
  importPayload(id: string, markdown?: string): Promise<unknown>;
}

const LOCAL_FILE_ID = /^lf_[a-f0-9]{8,32}$/;
const MAX_LOCAL_MD_CHARS = 4_000_000;

function normalizeControlBase(raw: string | undefined): string {
  const trimmed = String(raw ?? "").trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:") return "";
    if (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost" && parsed.hostname !== "[::1]") {
      return "";
    }
    return parsed.origin;
  } catch {
    return "";
  }
}

function assertValidLocalFileId(raw: unknown): string {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (!LOCAL_FILE_ID.test(value)) {
    fail(400, "无效的本地文件标识。", "invalid_local_file_id");
  }
  return value;
}

async function parseErrorMessage(res: globalThis.Response, fallback: string): Promise<string> {
  const payload = (await res.json().catch(() => null)) as { error?: string } | null;
  return payload?.error?.trim() || fallback;
}

type ControlRequester = (
  path: string,
  method: "GET" | "POST",
  timeoutMs: number,
  body?: unknown,
) => Promise<globalThis.Response>;

function createDisabledLocalFilesBridge(): DesktopLocalFilesBridge {
  const unavailable = (): never =>
    fail(409, "当前运行环境不支持本地 Markdown 文件直连。", "desktop_local_files_unavailable");
  return {
    enabled: false,
    list: async () => [],
    pick: async () => unavailable(),
    read: async () => unavailable(),
    save: async () => unavailable(),
    close: async () => unavailable(),
    reveal: async () => unavailable(),
    readAsset: async () => unavailable(),
    importPayload: async () => unavailable(),
  };
}

function makeControlRequester(base: string, secret: string): ControlRequester {
  return async (path, method, timeoutMs, body) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const headers: Record<string, string> = {
        "X-Desktop-Secret": secret,
        Accept: "application/json",
      };
      let encoded: string | undefined;
      if (body !== undefined) {
        headers["Content-Type"] = "application/json";
        encoded = JSON.stringify(body);
      }
      return await fetch(`${base}${path}`, {
        method,
        headers,
        ...(encoded !== undefined ? { body: encoded } : {}),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  };
}

function rethrowOrUnreachable(error: unknown): never {
  if (error && typeof error === "object" && "status" in error) throw error;
  fail(503, "无法连接桌面端本地文件服务，请稍后重试。", "desktop_control_unreachable");
}

export function createDesktopLocalFilesBridge(options: {
  controlUrl?: string;
  secret?: string;
}): DesktopLocalFilesBridge {
  const base = normalizeControlBase(options.controlUrl);
  const secret = String(options.secret ?? "").trim();
  if (!base || secret.length < 16) return createDisabledLocalFilesBridge();
  const requestControl = makeControlRequester(base, secret);

  return {
    enabled: true,
    async list(): Promise<LocalFileSummaryDto[]> {
      try {
        const res = await requestControl("/desktop/local-files", "GET", 4000);
        if (res.status === 404) return [];
        if (!res.ok) fail(502, await parseErrorMessage(res, "读取本地文件列表失败。"), "desktop_control_error");
        const payload = (await res.json()) as { files?: LocalFileSummaryDto[] };
        return Array.isArray(payload.files) ? payload.files : [];
      } catch (error) {
        return rethrowOrUnreachable(error);
      }
    },

    async pick(): Promise<LocalFilePickDto> {
      try {
        const res = await requestControl("/desktop/local-files/pick", "POST", 310_000);
        if (res.status === 404) fail(501, "当前桌面端版本较旧，请更新桌面客户端。", "desktop_launcher_upgrade_required");
        if (!res.ok) fail(502, await parseErrorMessage(res, "打开文件选择器失败。"), "desktop_control_error");
        return (await res.json()) as LocalFilePickDto;
      } catch (error) {
        return rethrowOrUnreachable(error);
      }
    },

    async read(id: string): Promise<LocalFileDocumentDto> {
      try {
        const res = await requestControl(`/desktop/local-files/read?id=${encodeURIComponent(id)}`, "GET", 8000);
        if (res.status === 404) fail(404, await parseErrorMessage(res, "未找到该本地文件。"), "not_found");
        if (res.status === 413) fail(413, await parseErrorMessage(res, "本地 Markdown 文件过大。"), "payload_too_large");
        if (!res.ok) fail(502, await parseErrorMessage(res, "读取本地文件失败。"), "desktop_control_error");
        return (await res.json()) as LocalFileDocumentDto;
      } catch (error) {
        return rethrowOrUnreachable(error);
      }
    },

    async save(id: string, input): Promise<LocalFileSaveOutcome | LocalFileSaveConflict> {
      try {
        const res = await requestControl("/desktop/local-files/save", "POST", 10_000, {
          id,
          content: input.content,
          expectedHash: input.expectedHash ?? "",
          force: Boolean(input.force),
        });
        if (res.status === 409) {
          const payload = (await res.json().catch(() => null)) as { error?: string; disk?: LocalFileDocumentDto } | null;
          if (payload?.disk) {
            return {
              ok: false,
              conflict: true,
              error: payload.error || "磁盘上的原文件已被外部修改。",
              disk: payload.disk,
            };
          }
          fail(409, payload?.error || "磁盘上的原文件已被外部修改。", "conflict");
        }
        if (res.status === 404) fail(404, await parseErrorMessage(res, "未找到该本地文件。"), "not_found");
        if (res.status === 413) fail(413, await parseErrorMessage(res, "保存内容超过上限。"), "payload_too_large");
        if (!res.ok) fail(502, await parseErrorMessage(res, "保存本地文件失败。"), "desktop_control_error");
        return { ok: true, doc: (await res.json()) as LocalFileDocumentDto };
      } catch (error) {
        return rethrowOrUnreachable(error);
      }
    },

    async close(id: string): Promise<{ ok: boolean; closed: boolean }> {
      try {
        const res = await requestControl("/desktop/local-files/close", "POST", 4000, { id });
        if (!res.ok) fail(502, await parseErrorMessage(res, "关闭本地文件失败。"), "desktop_control_error");
        return (await res.json()) as { ok: boolean; closed: boolean };
      } catch (error) {
        return rethrowOrUnreachable(error);
      }
    },

    async reveal(id: string): Promise<void> {
      try {
        const res = await requestControl("/desktop/local-files/reveal", "POST", 4000, { id });
        if (res.status === 404) fail(404, await parseErrorMessage(res, "未找到该本地文件。"), "not_found");
        if (!res.ok) fail(502, await parseErrorMessage(res, "定位本地文件失败。"), "desktop_control_error");
      } catch (error) {
        return rethrowOrUnreachable(error);
      }
    },

    async readAsset(id: string, ref: string): Promise<{ bytes: Buffer; contentType: string }> {
      try {
        const query = `id=${encodeURIComponent(id)}&ref=${encodeURIComponent(ref)}`;
        const res = await requestControl(`/desktop/local-files/asset?${query}`, "GET", 10_000);
        if (res.status === 400 || res.status === 403 || res.status === 404 || res.status === 413) {
          fail(res.status, await parseErrorMessage(res, "无法读取本地图片。"), "local_asset_error");
        }
        if (!res.ok) fail(502, await parseErrorMessage(res, "读取本地图片失败。"), "desktop_control_error");
        const buf = Buffer.from(await res.arrayBuffer());
        return { bytes: buf, contentType: res.headers.get("content-type") || "application/octet-stream" };
      } catch (error) {
        return rethrowOrUnreachable(error);
      }
    },

    async importPayload(id: string, markdown?: string): Promise<unknown> {
      try {
        const res = await requestControl("/desktop/local-files/import-payload", "POST", 15_000, {
          id,
          ...(markdown !== undefined ? { markdown } : {}),
        });
        if (res.status === 404) fail(404, await parseErrorMessage(res, "未找到该本地文件。"), "not_found");
        if (!res.ok) fail(502, await parseErrorMessage(res, "读取导入内容失败。"), "desktop_control_error");
        return await res.json();
      } catch (error) {
        return rethrowOrUnreachable(error);
      }
    },
  };
}

export function attachDesktopLocalFilesRoutes(
  app: Express,
  deps: {
    store: Store;
    sessionUser(req: Request): User | null | undefined;
    desktopOwnerId(): string | undefined;
    bridge: DesktopLocalFilesBridge;
  },
): void {
  const { store, sessionUser, desktopOwnerId, bridge } = deps;

  const isLocalDesktopOwner = (req: Request): User | null => {
    if (!bridge.enabled) return null;
    if (!isLocalMachineAddress(req.socket.remoteAddress)) return null;
    const user = sessionUser(req);
    const ownerId = desktopOwnerId();
    if (!user || !ownerId || user.id !== ownerId) return null;
    return user;
  };

  const requireLocalDesktopOwner = (req: Request): User => {
    const user = isLocalDesktopOwner(req);
    if (!user) {
      fail(403, "仅本机桌面端主账号可访问本地文件。", "desktop_local_files_forbidden");
    }
    return user;
  };

  app.get("/api/desktop/local-files", async (req, res, next) => {
    try {
      res.set("Cache-Control", "no-store");
      if (!isLocalDesktopOwner(req)) {
        res.json({ managed: false, files: [] });
        return;
      }
      const files = await bridge.list();
      res.json({ managed: true, files });
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/desktop/local-files/pick", async (req, res, next) => {
    try {
      requireLocalDesktopOwner(req);
      res.set("Cache-Control", "no-store");
      res.json(await bridge.pick());
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/desktop/local-files/:id", async (req, res, next) => {
    try {
      requireLocalDesktopOwner(req);
      res.set("Cache-Control", "no-store");
      res.json(await bridge.read(assertValidLocalFileId(req.params.id)));
    } catch (error) {
      next(error);
    }
  });

  app.put("/api/desktop/local-files/:id", async (req, res, next) => {
    try {
      requireLocalDesktopOwner(req);
      const fileId = assertValidLocalFileId(req.params.id);
      const body = z.object({
        content: z.string().max(MAX_LOCAL_MD_CHARS),
        expectedHash: z.string().max(128).optional(),
        force: z.boolean().optional(),
      }).strict().parse(req.body);
      res.set("Cache-Control", "no-store");
      const result = await bridge.save(fileId, body);
      if (!result.ok) {
        res.status(409).json({
          code: "conflict",
          error: result.error,
          conflict: true,
          disk: result.disk,
        });
        return;
      }
      res.json(result.doc);
    } catch (error) {
      next(error);
    }
  });

  app.delete("/api/desktop/local-files/:id", async (req, res, next) => {
    try {
      requireLocalDesktopOwner(req);
      res.set("Cache-Control", "no-store");
      res.json(await bridge.close(assertValidLocalFileId(req.params.id)));
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/desktop/local-files/:id/reveal", async (req, res, next) => {
    try {
      requireLocalDesktopOwner(req);
      res.set("Cache-Control", "no-store");
      await bridge.reveal(assertValidLocalFileId(req.params.id));
      res.json({ ok: true });
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/desktop/local-files/:id/asset", async (req, res, next) => {
    try {
      requireLocalDesktopOwner(req);
      const fileId = assertValidLocalFileId(req.params.id);
      const ref = typeof req.query.ref === "string" ? req.query.ref : "";
      const { bytes, contentType } = await bridge.readAsset(fileId, ref);
      res.set("Cache-Control", "no-store");
      res.set("X-Content-Type-Options", "nosniff");
      res.type(contentType);
      res.send(bytes);
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/desktop/local-files/:id/import", async (req, res, next) => {
    try {
      const owner = requireLocalDesktopOwner(req);
      const fileId = assertValidLocalFileId(req.params.id);
      const body = z.object({
        markdown: z.string().max(MAX_LOCAL_MD_CHARS).optional(),
      }).strict().parse(req.body ?? {});
      const payload = await bridge.importPayload(fileId, body.markdown);
      const created = importDesktopMarkdownToPersonal(store, owner, payload);
      res.status(201).json(created);
    } catch (error) {
      next(error);
    }
  });
}
