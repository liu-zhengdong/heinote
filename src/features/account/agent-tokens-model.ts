import { isLoopbackOrigin } from "../../core/share-origin";

export type WebhookEventType =
  | "chat.mention"
  | "chat.message"
  | "database.row.created"
  | "database.row.updated"
  | "memo.created"
  | "todo.created"
  | "todo.completed";

export interface WebhookConfig {
  url: string;
  events: WebhookEventType[];
  enabled: boolean;
  sharedTrigger: boolean;
  failCount: number;
  pausedReason: string | null;
  lastStatus: number | null;
  lastAt: string | null;
  hasSecret: boolean;
}

export interface AgentToken {
  id: string;
  name: string;
  displayName: string;
  avatar: string;
  access: "read" | "write";
  embed: boolean;
  adminRead?: boolean;
  allowedScopes?: string[] | null;
  deviceId?: string | null;
  deviceName?: string | null;
  createdAt: string;
  lastUsedAt: string | null;
  webhook: WebhookConfig | null;
  sseOnline?: boolean;
}

export interface RunnerDevice {
  connectionId: string;
  deviceId: string;
  deviceName: string;
  platform: string;
  cliVersion: string;
  connectedAt: string;
  agentCount: number;
}

export interface RunnerAgentItem {
  id: string;
  deviceId: string;
  deviceName: string;
  key: string;
  adapter: string;
  displayName: string;
  avatar: string;
  protocol: string;
  sharedTrigger: boolean;
  online: boolean;
  supportsSteer: boolean;
  version: string | null;
  createdAt: string;
  lastSeenAt: string;
}

export interface SpaceOption {
  id: string;
  name: string;
}

export interface WebhookDelivery {
  id: string;
  tokenId: string;
  event: string;
  scope: string;
  pageId: string;
  messageId: string | null;
  targetUrl: string;
  status: "pending" | "delivering" | "delivered" | "failed" | "cancelled";
  attempts: number;
  httpStatus: number | null;
  durationMs: number | null;
  errorMessage: string | null;
  responseExcerpt: string | null;
  createdAt: string;
  completedAt: string | null;
}

export interface WebhookPingResult {
  ok: boolean;
  deliveryId: string;
  httpStatus: number | null;
  durationMs: number;
  error: string | null;
  responseExcerpt: string | null;
}

export interface TokenEvent {
  id: string;
  action: string;
  pageId: string;
  pageTitle: string;
  versionId: string | null;
  createdAt: string;
}

export interface PendingAgentRequest {
  id: string;
  name: string;
  displayName?: string;
  deviceId?: string | null;
  deviceName?: string | null;
  access: "read" | "write";
  ip: string;
  webhookUrl: string | null;
  webhookEvents: WebhookEventType[];
  createdAt: string;
  expiresAt: string;
}

export interface WebhookDraft {
  url: string;
  events: WebhookEventType[];
  enabled: boolean;
  sharedTrigger: boolean;
}

export interface DeviceGroup {
  deviceId: string;
  deviceName: string;
  platform: string;
  cliVersion: string;
  online: boolean;
  agents: RunnerAgentItem[];
  tokens: AgentToken[];
}

export const CHAT_WEBHOOK_EVENTS: ReadonlyArray<{
  id: WebhookEventType;
  createLabel: string;
  detailLabel: string;
}> = [
  { id: "chat.mention", createLabel: "页面聊天室 @提及与回复", detailLabel: "页面聊天室 @提及与回复（chat.mention）" },
  { id: "chat.message", createLabel: "页面聊天室全部新消息", detailLabel: "页面聊天室全部新消息（chat.message）" },
];

const ACTIONS: Record<string, string> = {
  create: "创建",
  edit: "修改",
  propose: "提案", // 历史提案事件兼容
  checkpoint: "检查点",
  restore: "恢复",
  database: "数据库",
  delete: "删除",
  webhook_update: "修改 Webhook",
  webhook_delete: "删除 Webhook",
};

export const DELIVERY_STATUS_LABEL: Record<WebhookDelivery["status"], string> = {
  pending: "待发送",
  delivering: "发送中",
  delivered: "已送达",
  failed: "失败",
  cancelled: "已取消",
};

export function formatRequesterIp(ip: string): string {
  const cleaned = ip.trim().toLowerCase();
  if (!cleaned || cleaned === "127.0.0.1" || cleaned === "::1" || cleaned === "::ffff:127.0.0.1" || cleaned.startsWith("127.")) {
    return "本机";
  }
  return cleaned.replace(/^::ffff:/, "");
}

export function buildComputerServeCommand(origin: string): string {
  return origin ? `heinote --url ${origin} agent serve` : "heinote agent serve";
}

export function buildComputerConnectPrompt(origin: string): string {
  return `请帮我把这台电脑接入小黑笔记（${origin}）的本机 Agent 中转服务。先访问 ${origin} 获取接入说明，确保已安装最新版 heinote CLI，再运行 \`${buildComputerServeCommand(origin)}\` 把本机 CLI Agent 接入并保持后台常驻（如尚未授权请先按指引完成授权，我在小黑笔记里批准后确认本机设备已上线）。`;
}

export function buildAgentPrompt(origin: string): string {
  return `请为自己申请小黑笔记（${origin}）的 API 访问令牌（用于读写笔记，无需启动本机中转）。先访问 ${origin} 获取接入说明，按指引发起授权请求，我在小黑笔记里批准后即可开始使用。`;
}

export function formatTokenTime(value: string): string {
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toLocaleString("zh-CN", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "";
}

export function activityLabel(item: TokenEvent): string {
  return ACTIONS[item.action] ?? item.action;
}

export function draftFromToken(item: AgentToken): WebhookDraft {
  return {
    url: item.webhook?.url ?? "",
    events: item.webhook?.events.length ? [...item.webhook.events] : ["chat.mention"],
    enabled: item.webhook ? item.webhook.enabled : true,
    sharedTrigger: item.webhook ? item.webhook.sharedTrigger : true,
  };
}

export function toggleWebhookEvent(events: WebhookEventType[], target: WebhookEventType): WebhookEventType[] {
  if (events.includes(target)) {
    return events.length > 1 ? events.filter((event) => event !== target) : events;
  }
  return [...events, target];
}

export function resolveAgentOrigin(opts: {
  shareOrigin?: string | null;
  browserOrigin: string;
  desktopMode: boolean;
  localOrigin?: string | null;
  addressScope: "local" | "lan";
}): { agentOrigin: string; primaryLocalOrigin: string | null; canToggleOrigin: boolean } {
  const lanOrigin = opts.shareOrigin && !isLoopbackOrigin(opts.shareOrigin)
    ? opts.shareOrigin
    : (!isLoopbackOrigin(opts.browserOrigin) ? opts.browserOrigin : null);
  const primaryLocalOrigin = opts.desktopMode
    ? (opts.localOrigin || (isLoopbackOrigin(opts.browserOrigin) ? opts.browserOrigin : null))
    : null;
  const canToggleOrigin = Boolean(primaryLocalOrigin && lanOrigin && primaryLocalOrigin !== lanOrigin);
  const agentOrigin = canToggleOrigin
    ? (opts.addressScope === "lan" ? lanOrigin! : primaryLocalOrigin!)
    : (primaryLocalOrigin || lanOrigin || opts.browserOrigin);
  return { agentOrigin, primaryLocalOrigin, canToggleOrigin };
}

/** Group online devices, authorized device tokens, and persisted runner/CLI agent profiles by deviceId. */
export function buildDeviceGroups(
  runnerDevices: RunnerDevice[],
  deviceTokens: AgentToken[],
  runnerAgents: RunnerAgentItem[],
): DeviceGroup[] {
  const map = new Map<string, DeviceGroup>();
  for (const dev of runnerDevices) {
    map.set(dev.deviceId, {
      deviceId: dev.deviceId,
      deviceName: dev.deviceName,
      platform: dev.platform,
      cliVersion: dev.cliVersion,
      online: true,
      agents: [],
      tokens: [],
    });
  }
  for (const tok of deviceTokens) {
    const did = tok.deviceId;
    if (!did) continue;
    let group = map.get(did);
    if (!group) {
      group = {
        deviceId: did,
        deviceName: tok.deviceName || tok.displayName || tok.name,
        platform: "",
        cliVersion: "",
        online: false,
        agents: [],
        tokens: [],
      };
      map.set(did, group);
    }
    group.tokens.push(tok);
  }
  for (const ra of runnerAgents) {
    let group = map.get(ra.deviceId);
    if (!group) {
      group = {
        deviceId: ra.deviceId,
        deviceName: ra.deviceName,
        platform: "",
        cliVersion: "",
        online: ra.online,
        agents: [],
        tokens: [],
      };
      map.set(ra.deviceId, group);
    }
    group.agents.push(ra);
    if (ra.online) group.online = true;
  }
  return [...map.values()].sort((a, b) => {
    if (a.online !== b.online) return a.online ? -1 : 1;
    if ((a.tokens.length > 0) !== (b.tokens.length > 0)) return a.tokens.length > 0 ? -1 : 1;
    return a.deviceName.localeCompare(b.deviceName, "zh-CN");
  });
}

export function resolveEffectiveKey(
  selectedKey: string,
  deviceGroups: DeviceGroup[],
  regularTokens: AgentToken[],
): string {
  if (selectedKey === "create") return "create";
  if (selectedKey === "connect") return "connect";
  if (selectedKey.startsWith("device:")) {
    const did = selectedKey.slice("device:".length);
    if (deviceGroups.some((g) => g.deviceId === did)) return selectedKey;
  }
  if (selectedKey.startsWith("token:")) {
    const tid = selectedKey.slice("token:".length);
    if (regularTokens.some((t) => t.id === tid)) return selectedKey;
  }
  if (deviceGroups.length > 0) return `device:${deviceGroups[0]!.deviceId}`;
  if (regularTokens.length > 0) return `token:${regularTokens[0]!.id}`;
  return "connect";
}

export function latestTokenUseTime(tokens: AgentToken[]): string | null {
  return tokens
    .map((t) => t.lastUsedAt)
    .filter((v): v is string => Boolean(v))
    .sort((a, b) => a.localeCompare(b))
    .pop() ?? null;
}
