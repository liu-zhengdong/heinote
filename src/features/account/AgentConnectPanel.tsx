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
    <div className="agent-wb-section">
      <div className="agent-wb-head">
        <div>
          <h2 className="agent-wb-head__title">接入设备与 Agent</h2>
          <p className="agent-wb-head__sub">推荐把电脑连入本机中转，自动发现已安装的 CLI 并在聊天室直接 @ 唤醒；若只需远程读写笔记，则单独申请 API 令牌。</p>
        </div>
        {canToggleOrigin ? (
          <div className="seg agent-connect__seg" role="radiogroup" aria-label="接入地址类型">
            <button type="button" role="radio" aria-checked={addressScope === "local"} className={addressScope === "local" ? "is-on" : ""} onClick={() => onAddressScopeChange("local")}>本机</button>
            <button type="button" role="radio" aria-checked={addressScope === "lan"} className={addressScope === "lan" ? "is-on" : ""} onClick={() => onAddressScopeChange("lan")}>局域网</button>
          </div>
        ) : null}
      </div>

      <div className="agent-wb-inset">
        <div className="agent-wb-inset__row agent-wb-inset__row--col">
          <div className="agent-wb-inset__text">
            <strong>1. 连接我的电脑（推荐 · 免 Webhook）</strong>
            <p>在装有 Claude Code、Codex、Gemini CLI 等工具的电脑运行下方命令，或把接入指令发给本机 Agent 代为安装并启动常驻中转（首次未授权时会自动发起授权）。</p>
          </div>
          <div className="agent-wb-cmd-bar">
            <div className="agent-wb-cmd">
              <code>{serveCmd}</code>
              <button type="button" className="account-icon-btn" aria-label="复制启动命令" title="复制启动命令" onClick={() => onCopy(serveCmd, "启动命令")}>
                <Copy size={14} aria-hidden="true" />
              </button>
            </div>
            {agentOrigin ? (
              <button type="button" className="btn btn--primary" onClick={() => onCopy(buildComputerConnectPrompt(agentOrigin), "电脑接入指令")}>
                复制电脑接入指令
              </button>
            ) : null}
          </div>
        </div>

        {agentOrigin ? (
          <div className="agent-wb-inset__row agent-wb-inset__row--col">
            <div className="agent-wb-inset__text">
              <strong>2. 外部 / 远程 Agent 授权接入（仅 API 令牌）</strong>
              <p>
                {primaryLocalOrigin && (!canToggleOrigin || addressScope === "local")
                  ? "只需要单个 Agent 通过 API/CLI 读写笔记时，把地址或令牌指令发给它即可，不会启动本机中转；本机回环地址切换 Wi-Fi 也不会掉线。"
                  : "只需要远程或单个 Agent 通过 API/CLI 读写笔记时，把地址或令牌指令发给它，它会自动发起授权，你在此页批准即可生效。"}
              </p>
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
              <button type="button" className="btn" onClick={() => onCopy(agentOrigin, "接入地址")}>
                <Copy size={14} aria-hidden="true" />复制地址
              </button>
              <button type="button" className="btn" onClick={() => onCopy(buildAgentPrompt(agentOrigin), "令牌授权指令")}>
                复制令牌授权指令
              </button>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}
