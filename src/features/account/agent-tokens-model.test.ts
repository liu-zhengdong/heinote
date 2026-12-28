import { describe, expect, it } from "vitest";
import {
  activityLabel,
  buildAgentPrompt,
  buildComputerConnectPrompt,
  buildComputerServeCommand,
  buildDeviceGroups,
  draftFromToken,
  formatRequesterIp,
  latestTokenUseTime,
  resolveAgentOrigin,
  resolveEffectiveKey,
  toggleWebhookEvent,
  type AgentToken,
  type RunnerAgentItem,
  type RunnerDevice,
} from "./agent-tokens-model";

function makeToken(overrides: Partial<AgentToken> = {}): AgentToken {
  return {
    id: "tok-1",
    name: "Claude",
    displayName: "Claude",
    avatar: "preset:claude",
    access: "write",
    embed: false,
    createdAt: "2026-01-01T00:00:00.000Z",
    lastUsedAt: null,
    webhook: null,
    ...overrides,
  };
}

function makeRunnerDevice(overrides: Partial<RunnerDevice> = {}): RunnerDevice {
  return {
    connectionId: "conn-1",
    deviceId: "dev-1",
    deviceName: "Mac Mini",
    platform: "darwin",
    cliVersion: "0.1.0",
    connectedAt: "2026-01-01T00:00:00.000Z",
    agentCount: 1,
    ...overrides,
  };
}

function makeRunnerAgent(overrides: Partial<RunnerAgentItem> = {}): RunnerAgentItem {
  return {
    id: "ra-1",
    deviceId: "dev-1",
    deviceName: "Mac Mini",
    key: "claude",
    adapter: "claude",
    displayName: "Claude Code",
    avatar: "preset:claude",
    protocol: "acp",
    sharedTrigger: false,
    online: false,
    supportsSteer: true,
    version: "1.0.0",
    createdAt: "2026-01-01T00:00:00.000Z",
    lastSeenAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("agent-tokens-model", () => {
  it("formats loopback and mapped IPv6 addresses", () => {
    expect(formatRequesterIp("")).toBe("本机");
    expect(formatRequesterIp("127.0.0.1")).toBe("本机");
    expect(formatRequesterIp("127.0.1.5")).toBe("本机");
    expect(formatRequesterIp("::1")).toBe("本机");
    expect(formatRequesterIp("::ffff:127.0.0.1")).toBe("本机");
    expect(formatRequesterIp("::ffff:192.168.1.20")).toBe("192.168.1.20");
    expect(formatRequesterIp(" 10.0.0.8 ")).toBe("10.0.0.8");
  });

  it("resolves local/LAN origins and toggle eligibility in desktop vs browser modes", () => {
    const desktopLocal = resolveAgentOrigin({
      shareOrigin: "http://192.168.50.88:3456",
      browserOrigin: "http://127.0.0.1:3456",
      desktopMode: true,
      localOrigin: "http://127.0.0.1:3456",
      addressScope: "local",
    });
    expect(desktopLocal).toEqual({
      agentOrigin: "http://127.0.0.1:3456",
      primaryLocalOrigin: "http://127.0.0.1:3456",
      canToggleOrigin: true,
    });

    const desktopLan = resolveAgentOrigin({
      shareOrigin: "http://192.168.50.88:3456",
      browserOrigin: "http://127.0.0.1:3456",
      desktopMode: true,
      localOrigin: "http://127.0.0.1:3456",
      addressScope: "lan",
    });
    expect(desktopLan.agentOrigin).toBe("http://192.168.50.88:3456");

    const webRemote = resolveAgentOrigin({
      shareOrigin: "https://notes.example.com",
      browserOrigin: "https://notes.example.com",
      desktopMode: false,
      localOrigin: null,
      addressScope: "local",
    });
    expect(webRemote).toEqual({
      agentOrigin: "https://notes.example.com",
      primaryLocalOrigin: null,
      canToggleOrigin: false,
    });
  });

  it("groups and sorts online devices, bound offline devices, and cached runner profiles", () => {
    const groups = buildDeviceGroups(
      [makeRunnerDevice({ deviceId: "dev-online", deviceName: "在线工作站" })],
      [
        makeToken({ id: "dt-1", deviceId: "dev-online", deviceName: "在线工作站" }),
        makeToken({ id: "dt-2", deviceId: "dev-bound", deviceName: "已授权离线电脑" }),
      ],
      [
        makeRunnerAgent({ id: "ra-1", deviceId: "dev-online", deviceName: "在线工作站", online: true }),
        makeRunnerAgent({ id: "ra-2", deviceId: "dev-cached", deviceName: "缓存离线电脑", online: false }),
      ],
    );

    expect(groups.map((g) => g.deviceId)).toEqual(["dev-online", "dev-bound", "dev-cached"]);
    expect(groups[0]!.online).toBe(true);
    expect(groups[0]!.tokens).toHaveLength(1);
    expect(groups[0]!.agents).toHaveLength(1);
    expect(groups[1]!.online).toBe(false);
    expect(groups[1]!.tokens).toHaveLength(1);
    expect(groups[2]!.tokens).toHaveLength(0);
    expect(groups[2]!.agents).toHaveLength(1);
  });

  it("resolves effective workbench key with graceful fallback when target disappears", () => {
    const groups = buildDeviceGroups([makeRunnerDevice({ deviceId: "d1" })], [], []);
    const tokens = [makeToken({ id: "t1" }), makeToken({ id: "t2" })];

    expect(resolveEffectiveKey("create", groups, tokens)).toBe("create");
    expect(resolveEffectiveKey("connect", groups, tokens)).toBe("connect");
    expect(resolveEffectiveKey("token:t2", groups, tokens)).toBe("token:t2");
    expect(resolveEffectiveKey("token:deleted", groups, tokens)).toBe("device:d1");
    expect(resolveEffectiveKey("device:deleted", [], tokens)).toBe("token:t1");
    expect(resolveEffectiveKey("", [], [])).toBe("connect");
  });

  it("builds webhook drafts and protects the last remaining webhook event", () => {
    expect(draftFromToken(makeToken())).toEqual({
      url: "",
      events: ["chat.mention"],
      enabled: true,
      sharedTrigger: true,
    });
    expect(draftFromToken(makeToken({
      webhook: {
        url: "https://example.com/hook",
        events: [],
        enabled: false,
        sharedTrigger: false,
        failCount: 0,
        pausedReason: null,
        lastStatus: null,
        lastAt: null,
        hasSecret: true,
      },
    }))).toEqual({
      url: "https://example.com/hook",
      events: ["chat.mention"],
      enabled: false,
      sharedTrigger: false,
    });

    expect(toggleWebhookEvent(["chat.mention"], "chat.mention")).toEqual(["chat.mention"]);
    expect(toggleWebhookEvent(["chat.mention"], "chat.message")).toEqual(["chat.mention", "chat.message"]);
    expect(toggleWebhookEvent(["chat.mention", "chat.message"], "chat.mention")).toEqual(["chat.message"]);
  });

  it("extracts latest token usage time and builds CLI prompts and labels", () => {
    expect(latestTokenUseTime([makeToken(), makeToken({ id: "t2" })])).toBeNull();
    expect(latestTokenUseTime([
      makeToken({ id: "t1", lastUsedAt: "2026-03-01T10:00:00.000Z" }),
      makeToken({ id: "t2", lastUsedAt: "2026-03-05T10:00:00.000Z" }),
      makeToken({ id: "t3", lastUsedAt: "2026-03-02T10:00:00.000Z" }),
    ])).toBe("2026-03-05T10:00:00.000Z");

    expect(buildComputerServeCommand("")).toBe("heinote agent serve");
    expect(buildComputerServeCommand("http://127.0.0.1:3000")).toBe("heinote --url http://127.0.0.1:3000 agent serve");
    expect(buildComputerConnectPrompt("http://127.0.0.1:3000")).toContain("heinote --url http://127.0.0.1:3000 agent serve");
    expect(buildAgentPrompt("https://notes.example.com")).toContain("https://notes.example.com");
    expect(activityLabel({ id: "e1", action: "webhook_update", pageId: "", pageTitle: "", versionId: null, createdAt: "" })).toBe("修改 Webhook");
    expect(activityLabel({ id: "e2", action: "custom_action", pageId: "", pageTitle: "", versionId: null, createdAt: "" })).toBe("custom_action");
  });
});
