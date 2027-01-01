import { createId } from "../../core/ids";
import { formatFileSize, getFileUploadLimits } from "../../core/files";
import type { StoredFile } from "../../core/types";
import { buildScopeUrl, getRemoteMount, requestForScope, wireScopeOf } from "../../platform/remote-mounts";

function sanitizeFileName(name: string): string {
  return (name || "file").replace(/[^a-zA-Z0-9._\-\u4e00-\u9fa5]/g, "_").slice(0, 80) || "file";
}

function measureImageFile(file: File): Promise<{ width?: number; height?: number }> {
  if (!file.type.startsWith("image/")) return Promise.resolve({});
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const dims = img.naturalWidth > 0 && img.naturalHeight > 0
        ? { width: img.naturalWidth, height: img.naturalHeight }
        : {};
      URL.revokeObjectURL(url);
      resolve(dims);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      resolve({});
    };
    img.src = url;
  });
}

async function readUploadError(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { error?: string };
    if (body.error) return body.error;
  } catch { /* ignore */ }
  return "附件上传失败。";
}

export async function uploadChatAttachment(
  file: File,
  scope: string,
  ownerId: string,
): Promise<StoredFile> {
  const limits = getFileUploadLimits();
  if (file.size > limits.maxFileBytes) {
    throw new Error(`单个聊天附件不能超过 ${formatFileSize(limits.maxFileBytes)}。`);
  }
  const safe = sanitizeFileName(file.name);
  const path = `chat/${createId("att")}-${safe}`;
  const targetScope = scope || "personal";
  const wireTargetScope = wireScopeOf(targetScope);
  const remoteMount = getRemoteMount(targetScope);
  const mediaType = file.type || "application/octet-stream";
  const authHeader: Record<string, string> = remoteMount ? { Authorization: `Bearer ${remoteMount.token}` } : {};
  const credentials: RequestCredentials = remoteMount ? "omit" : "same-origin";

  if (file.size > limits.chunkThresholdBytes) {
    const init = await requestForScope<{ id: string; partSize: number; totalParts: number }>(targetScope, "/api/files/uploads", {
      method: "POST",
      body: JSON.stringify({ scope: wireTargetScope, path, name: file.name || safe, type: mediaType, size: file.size, partSize: limits.partSizeBytes }),
    });
    for (let index = 0; index < init.totalParts; index += 1) {
      const start = index * init.partSize;
      const end = Math.min(file.size, start + init.partSize);
      const partRes = await fetch(buildScopeUrl(targetScope, `/api/files/uploads/${encodeURIComponent(init.id)}/parts/${index}`), {
        method: "PUT",
        credentials,
        headers: { "Content-Type": "application/octet-stream", ...authHeader },
        body: file.slice(start, end),
      });
      if (!partRes.ok) throw new Error(await readUploadError(partRes));
    }
    await requestForScope(targetScope, `/api/files/uploads/${encodeURIComponent(init.id)}/complete`, { method: "POST", body: JSON.stringify({}) });
  } else {
    const response = await fetch(
      buildScopeUrl(targetScope, `/api/files/${encodeURIComponent(wireTargetScope)}?path=${encodeURIComponent(path)}`),
      {
        method: "PUT",
        credentials,
        headers: { "Content-Type": mediaType, ...authHeader },
        body: file,
      },
    );
    if (!response.ok) throw new Error(await readUploadError(response));
  }
  const dims = await measureImageFile(file);
  return {
    path,
    owner: ownerId,
    ...(targetScope === "personal" ? {} : { space: targetScope }),
    name: file.name || safe,
    size: file.size,
    type: mediaType,
    ...dims,
  };
}
