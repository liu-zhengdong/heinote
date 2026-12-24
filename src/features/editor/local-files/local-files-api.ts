export interface LocalFileSummary {
  id: string;
  path: string;
  name: string;
  dir: string;
  openedAt: string;
  exists: boolean;
  size: number;
  mtimeMs: number;
}

export interface LocalFileDocument extends LocalFileSummary {
  content: string;
  hash: string;
}

export interface LocalFilesListResponse {
  managed: boolean;
  files: LocalFileSummary[];
}

export interface LocalFilePickResponse {
  cancelled: boolean;
  files?: LocalFileSummary[];
  error?: string;
}

export type LocalFileSaveResponse =
  | { ok: true; doc: LocalFileDocument }
  | { ok: false; conflict: true; error: string; disk: LocalFileDocument };

export interface LocalFileImportResponse {
  pageId: string;
  title: string;
  path: string;
}

async function readErrorText(res: Response, fallback: string): Promise<string> {
  const payload = (await res.json().catch(() => null)) as { error?: string } | null;
  return payload?.error?.trim() || fallback;
}

export async function listLocalFiles(signal?: AbortSignal): Promise<LocalFilesListResponse> {
  const res = await fetch("/api/desktop/local-files", {
    credentials: "same-origin",
    headers: { Accept: "application/json" },
    ...(signal ? { signal } : {}),
  });
  if (!res.ok) return { managed: false, files: [] };
  const payload = (await res.json()) as Partial<LocalFilesListResponse>;
  return {
    managed: Boolean(payload.managed),
    files: Array.isArray(payload.files) ? payload.files : [],
  };
}

export async function pickLocalFilesApi(): Promise<LocalFilePickResponse> {
  const res = await fetch("/api/desktop/local-files/pick", {
    method: "POST",
    credentials: "same-origin",
    headers: { Accept: "application/json" },
  });
  if (!res.ok) throw new Error(await readErrorText(res, "打开文件选择器失败。"));
  return (await res.json()) as LocalFilePickResponse;
}

export async function readLocalFileApi(id: string, signal?: AbortSignal): Promise<LocalFileDocument> {
  const res = await fetch(`/api/desktop/local-files/${encodeURIComponent(id)}`, {
    credentials: "same-origin",
    headers: { Accept: "application/json" },
    ...(signal ? { signal } : {}),
  });
  if (!res.ok) throw new Error(await readErrorText(res, "读取本地文件失败。"));
  return (await res.json()) as LocalFileDocument;
}

export async function saveLocalFileApi(
  id: string,
  input: { content: string; expectedHash?: string; force?: boolean },
): Promise<LocalFileSaveResponse> {
  const res = await fetch(`/api/desktop/local-files/${encodeURIComponent(id)}`, {
    method: "PUT",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(input),
  });
  if (res.status === 409) {
    const payload = (await res.json().catch(() => null)) as { error?: string; disk?: LocalFileDocument } | null;
    if (payload?.disk) {
      return {
        ok: false,
        conflict: true,
        error: payload.error || "磁盘上的原文件已被其他程序修改。",
        disk: payload.disk,
      };
    }
    throw new Error(payload?.error || "磁盘上的原文件已被其他程序修改。");
  }
  if (!res.ok) throw new Error(await readErrorText(res, "保存本地文件失败。"));
  return { ok: true, doc: (await res.json()) as LocalFileDocument };
}

export async function closeLocalFileApi(id: string): Promise<void> {
  const res = await fetch(`/api/desktop/local-files/${encodeURIComponent(id)}`, {
    method: "DELETE",
    credentials: "same-origin",
    headers: { Accept: "application/json" },
  });
  if (!res.ok) throw new Error(await readErrorText(res, "关闭本地文件失败。"));
}

export async function revealLocalFileApi(id: string): Promise<void> {
  const res = await fetch(`/api/desktop/local-files/${encodeURIComponent(id)}/reveal`, {
    method: "POST",
    credentials: "same-origin",
    headers: { Accept: "application/json" },
  });
  if (!res.ok) throw new Error(await readErrorText(res, "定位本地文件失败。"));
}

export async function importLocalFileApi(id: string, markdown?: string): Promise<LocalFileImportResponse> {
  const res = await fetch(`/api/desktop/local-files/${encodeURIComponent(id)}/import`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(markdown !== undefined ? { markdown } : {}),
  });
  if (!res.ok) throw new Error(await readErrorText(res, "存入个人空间失败。"));
  return (await res.json()) as LocalFileImportResponse;
}
