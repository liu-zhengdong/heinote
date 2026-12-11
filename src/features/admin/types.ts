import type { Person } from "../../core/types";

export type QuotaSource = "default" | "custom";

export interface AdminUser extends Person {
  siteRole: "admin" | "user";
  createdAt: string | null;
  disabled: boolean;
  disabledAt: string | null;
  lastLoginAt: string | null;
  lastActiveAt: string | null;
  hasPassword: boolean;
  hasGithub: boolean;
  githubLogin: string | null;
  activeSessions: number;
  tokenCount: number;
  pageCount: number;
  memoCount: number;
  todoCount: number;
  fileCount: number;
  storageBytes: number;
  storageLimit: number;
  storageSource: QuotaSource;
  storageOver: number;
  teamCount: number;
  teamLimit: number;
  teamLimitSource: QuotaSource;
}

export interface AdminUserDetail {
  user: AdminUser;
  assets: {
    documents: number;
    databases: number;
    apps: number;
    memos: number;
    todosActive: number;
    todosCompleted: number;
    trashed: number;
    shares: number;
    files: number;
    fileBytes: number;
  };
  teams: {
    spaceId: string;
    name: string;
    role: string;
    archived: boolean;
    createdAt: string;
  }[];
  sessions: {
    createdAt: string | null;
    lastSeenAt: string | null;
    expiresAt: string;
    userAgent: string;
  }[];
  tokens: {
    id: string;
    name: string;
    displayName: string;
    access: "read" | "write";
    createdAt: string;
    lastUsedAt: string | null;
    isMcp: boolean;
    webhookEnabled: boolean;
    webhookPausedReason: string | null;
    webhookLastStatus: number | null;
  }[];
  recentLogins: {
    id: string;
    method: string;
    ip: string;
    userAgent: string;
    createdAt: string;
  }[];
}

export interface AdminTeam {
  spaceId: string;
  name: string;
  description: string;
  ownerId: string;
  ownerHandle: string;
  ownerName: string;
  memberCount: number;
  archived: boolean;
  createdAt: string;
  pageCount: number;
  fileCount: number;
  lastActivityAt: string | null;
  storageBytes: number;
  storageLimit: number;
  storageSource: QuotaSource;
  storageOver: number;
}

export interface AdminTeamDetail {
  team: AdminTeam;
  members: {
    userId: string;
    handle: string;
    displayName: string;
    avatarUrl: string | null;
    disabled: boolean;
    role: string;
  }[];
  assets: {
    documents: number;
    databases: number;
    apps: number;
    trashed: number;
    files: number;
    fileBytes: number;
    recordsBytes: number;
    shares: number;
    chatMessages: number;
  };
}

export interface Overview {
  timezone: string;
  users: number;
  newToday: number;
  teams: { active: number; archived: number };
  quotaBytes: { personal: number; teams: number; total: number };
  disk: { databaseBytes: number; attachmentsBytes: number; freeBytes: number | null };
  over: { kind: "user" | "kb"; id: string; used: number; limit: number; source: QuotaSource; over: number; label: string }[];
  activeUsers?: {
    dau: number;
    wau: number;
    mau: number;
    onlineNow: number;
    connections: number;
    disabled: number;
  };
  content?: {
    pages: number;
    databases: number;
    apps: number;
    memos: number;
    todos: number;
    shares: number;
    chatMessages: number;
  };
  agents?: {
    tokens: number;
    active7d: number;
    mcpGrants: number;
    webhooksEnabled: number;
    webhooksPaused: number;
  };
  registrationOpen?: boolean;
  pendingApprovals?: { agentAuth: number; shareJoin: number };
}

export interface AnalyticsActivityPoint {
  day: string;
  dauWeb: number;
  dauAgent: number;
  dauTotal: number;
  newUsers: number;
  pagesCreated: number;
  memosCreated: number;
  todosCreated: number;
  chatMessages: number;
}

export interface AdminAnalytics {
  days: number;
  timezone: string;
  activitySeries: AnalyticsActivityPoint[];
  userBreakdown: {
    total: number;
    active7d: number;
    active30d: number;
    dormant30d: number;
    disabled: number;
    admins: number;
    githubBound: number;
    passwordOnly: number;
  };
  contentBreakdown: {
    documents: number;
    databases: number;
    apps: number;
    memos: number;
    todosActive: number;
    todosCompleted: number;
    shelved: number;
    trashed: number;
    shares: number;
    chatMessages: number;
  };
  storageBreakdown: {
    recordsBytes: number;
    versionsBytes: number;
    filesBytes: number;
    databaseBytes: number;
    attachmentsBytes: number;
    freeBytes: number | null;
    fileTypes: {
      category: "image" | "video" | "audio" | "document" | "archive" | "other";
      label: string;
      count: number;
      bytes: number;
    }[];
    topUsers: { id: string; label: string; used: number; limit: number; over: number }[];
    topTeams: { id: string; label: string; used: number; limit: number; over: number }[];
    largestFiles: {
      scope: string;
      ownerKind: "user" | "kb";
      ownerId: string;
      ownerLabel: string;
      fileName: string;
      category: string;
      type: string;
      size: number;
      createdAt: string | null;
    }[];
  };
  agentEcosystem: {
    totalTokens: number;
    active7dTokens: number;
    mcpClients: number;
    mcpGrants: number;
    webhooksEnabled: number;
    webhooksPaused: number;
    deliveriesWindow: { total: number; delivered: number; failed: number; pending: number };
    topTokens: {
      id: string;
      name: string;
      userId: string;
      userLabel: string;
      access: "read" | "write";
      isMcp: boolean;
      lastUsedAt: string | null;
      webhookEnabled: boolean;
      webhookPausedReason: string | null;
      webhookFailCount: number;
    }[];
  };
}

export interface AdminSiteSettings {
  registrationOpen: boolean;
  webhookAllowPrivateNet: boolean;
  runtime: {
    onlineUsers: number;
    wsConnections: number;
    purgeQueueCount: number;
    schemaVersion: number;
    maxAttachmentBytes: number;
    timezone: string;
    startedAt: string;
    version: string;
  };
}

export interface AdminAuditLog {
  id: string;
  actorId: string;
  actorHandle: string;
  action: string;
  targetType: string;
  targetId: string;
  targetLabel: string;
  detail: string;
  createdAt: string;
}

export interface QuotaSettings {
  personalStorageBytes: number;
  teamStorageBytes: number;
  teamCreation: number;
}

export interface QuotaImpact {
  affected: number;
  newlyOver: number;
  overIds: string[];
}

export interface About {
  name: string;
  version: string;
  repository: string;
  contact?: string;
  node: string;
  timezone: string;
  startedAt: string;
}

export interface UpdateCheck {
  tag: string;
  name: string;
  notes: string;
  asset: string | null;
  newer: boolean;
}

export type UpdateStep = "download" | "verify" | "unpack" | "install" | "switch" | "restart" | "check";
export interface UpdateStatus {
  status: "idle" | "running" | "failed" | "applied";
  step?: UpdateStep;
  version?: string;
  error?: string;
  startedAt?: string;
  finishedAt?: string;
}

export interface BackupMaskedConfig {
  enabled: boolean;
  webdav: { url: string; user: string; passwordSet: boolean };
  schedule: { hour: number; minute: number };
  retention: number;
  chunkBytes: number;
}

export type BackupResultKind = "ok" | "auth" | "network" | "other" | "interrupted";

export interface BackupState {
  running: boolean;
  runningSince: string | null;
  lastStartedAt: string | null;
  lastFinishedAt: string | null;
  lastResult: BackupResultKind | null;
  lastError: string | null;
  lastArchiveId: string | null;
  remoteCount: number | null;
  pending: { archiveId: string; file: string; url: string; user: string } | null;
}

export interface BackupStatus {
  config: BackupMaskedConfig;
  state: BackupState;
}

export interface BackupTestResult {
  ok: boolean;
  warning?: string;
  kind?: string;
  error?: string;
}

export interface AccountQuota {
  storage: { used: number; limit: number; source: QuotaSource; over: number };
  teams: { count: number; limit: number; source: QuotaSource };
  managed: { spaceId: string; name: string; used: number; limit: number; over: number }[];
}

export interface DesktopStorageStatus {
  managed: boolean;
  supported: boolean;
  currentDir: string;
  defaultDir: string;
  isCustom: boolean;
  dataBytes: number;
  freeBytes: number;
  state: "idle" | "migrating" | "error";
  phase?: string;
  targetDir?: string;
  copiedBytes?: number;
  totalBytes?: number;
  copiedFiles?: number;
  totalFiles?: number;
  error?: string;
  warning?: string;
  lastMigratedFrom?: string;
}

export interface DesktopStorageInspectResult {
  valid: boolean;
  resolvedDir: string;
  suggestedDir?: string;
  nonEmpty?: boolean;
  reason?: string;
  freeBytes: number;
  sourceBytes: number;
  requiredBytes: number;
}

export interface DesktopStoragePickResult {
  cancelled: boolean;
  path?: string;
  suggestedDir?: string;
  nonEmpty?: boolean;
  error?: string;
}

export function formatBytes(bytes: number): string {
  const GB = 1_000_000_000;
  if (bytes >= GB) return `${Math.round((bytes / GB) * 10) / 10} GB`;
  if (bytes >= 1_000_000) return `${Math.round((bytes / 1_000_000) * 10) / 10} MB`;
  if (bytes >= 1_000) return `${Math.round(bytes / 1_000)} KB`;
  return `${bytes} B`;
}

export function parseBytesInput(text: string): number | null {
  const value = Number(text.trim());
  if (!Number.isFinite(value) || value <= 0) return null;
  return Math.round(value * 1_000_000_000);
}

export function formatDate(iso: string | null): string {
  if (!iso) return "未知";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "未知";
  return date.toLocaleDateString("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit" });
}

export function formatDateTime(iso: string | null): string {
  if (!iso) return "未知";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "未知";
  return date.toLocaleString("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
}

export function formatRelativeTime(iso: string | null): string {
  if (!iso) return "从未";
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return "未知";
  const diff = Date.now() - ms;
  if (diff < 60_000) return "刚刚";
  const mins = Math.floor(diff / 60_000);
  if (mins < 60) return `${mins} 分钟前`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days} 天前`;
  return formatDate(iso);
}

export function summarizeUserAgent(ua: string): string {
  const text = ua.trim();
  if (!text) return "未知设备";
  let browser = "浏览器";
  if (/Edg\//i.test(text)) browser = "Edge";
  else if (/Chrome\//i.test(text) && !/Chromium/i.test(text)) browser = "Chrome";
  else if (/Firefox\//i.test(text)) browser = "Firefox";
  else if (/Safari\//i.test(text) && !/Chrome\//i.test(text)) browser = "Safari";
  else if (/curl|node|undici|go-http/i.test(text)) browser = "HTTP 客户端";

  let os = "";
  if (/iPhone|iPad/i.test(text)) os = "iOS";
  else if (/Android/i.test(text)) os = "Android";
  else if (/Mac OS X|Macintosh/i.test(text)) os = "macOS";
  else if (/Windows/i.test(text)) os = "Windows";
  else if (/Linux/i.test(text)) os = "Linux";

  return os ? `${browser} · ${os}` : browser;
}
