import { Copy } from "lucide-react";
import { buildAgentPrompt, buildComputerConnectPrompt, buildComputerServeCommand } from "./agent-tokens-model";

export interface AgentConnectPanelProps {
  agentOrigin: string;
  primaryLocalOrigin: string | null;
  canToggleOrigin: boolean;
  addressScope: "local" | "lan";
  onAddressScopeChange(scope: "local" | "lan"): void;
  onCopy(value: string, label: string): void;
}

export function AgentConnectPanel({
  agentOrigin,
  primaryLocalOrigin,
  canToggleOrigin,
  addressScope,
  onAddressScopeChange,
  onCopy,
}: AgentConnectPanelProps) {
  const serveCmd = buildComputerServeCommand(agentOrigin);
  return (
    <section className="settings-sec" aria-label="接入设备与 Agent">
      {canToggleOrigin ? (
        <div className="settings-sec__head">
          <span className="settings-sec__title">接入方式</span>
          <div className="settings-seg" role="radiogroup" aria-label="接入地址类型">
            <button type="button" role="radio" aria-checked={addressScope === "local"} className={addressScope === "local" ? "is-on" : ""} onClick={() => onAddressScopeChange("local")}>本机</button>
            <button type="button" role="radio" aria-checked={addressScope === "lan"} className={addressScope === "lan" ? "is-on" : ""} onClick={() => onAddressScopeChange("lan")}>局域网</button>
          </div>
        </div>
      ) : null}

      <div className="settings-card">
        <div className="settings-row agent-connect-row">
          <div className="settings-row__text">
            <div className="settings-row__title">
              连接我的电脑
              <span className="settings-pill settings-pill--blue">推荐 · 免 Webhook</span>
            </div>
            <div className="settings-row__sub">
              自动发现本机 Claude Code、Codex、Gemini CLI，聊天室直接 @ 唤醒（首次自动发起授权）。
            </div>
          </div>
          <div className="agent-wb-cmd-bar">
            <div className="agent-wb-cmd">
              <code>{serveCmd}</code>
              <button type="button" className="account-icon-btn" aria-label="复制启动命令" title="复制启动命令" onClick={() => onCopy(serveCmd, "启动命令")}>
                <Copy size={14} aria-hidden="true" />
              </button>
            </div>
            {agentOrigin ? (
              <button type="button" className="btn btn--soft" onClick={() => onCopy(buildComputerConnectPrompt(agentOrigin), "电脑接入指令")}>
                复制电脑接入指令
              </button>
            ) : null}
          </div>
        </div>

        {agentOrigin ? (
          <div className="settings-row agent-connect-row">
            <div className="settings-row__text">
              <div className="settings-row__title">外部 / 远程 Agent 授权接入</div>
              <div className="settings-row__sub">
                {primaryLocalOrigin && (!canToggleOrigin || addressScope === "local")
                  ? "只需单个 Agent 通过 API/CLI 读写笔记时，把地址或指令发给它即可；本机回环地址切换 Wi-Fi 不掉线。"
                  : "把接入地址或指令发给外部 Agent，它会自动发起授权，你在此页批准即可生效。"}
              </div>
            </div>
            <div className="agent-connect__line">
              <input
                className="agent-connect__url"
                aria-label="Agent 接入地址"
                value={agentOrigin}
                readOnly
                spellCheck={false}
                onFocus={(event) => event.target.select()}
              />
              <button type="button" className="btn btn--soft" onClick={() => onCopy(agentOrigin, "接入地址")}>
                <Copy size={13} aria-hidden="true" />复制地址
              </button>
              <button type="button" className="btn btn--soft" onClick={() => onCopy(buildAgentPrompt(agentOrigin), "令牌授权指令")}>
                复制授权指令
              </button>
            </div>
          </div>
        ) : null}
      </div>
    </section>
  );
}
