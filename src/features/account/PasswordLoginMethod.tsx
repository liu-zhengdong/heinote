import { Eye, EyeOff, KeyRound } from "lucide-react";
import { useId, useState, type FormEvent } from "react";
import { useUi } from "../../workspace/ui-context";
import { useSession } from "./AuthGate";
import { api, errorMessage } from "./api";
import type { AccountPanelProps } from "./account-panel";

/** Manage password login for the signed-in account: set an initial password
 *  for passwordless desktop/GitHub accounts, or rotate an existing password. */
export function PasswordLoginMethod({ onBusyChange, onPasswordChanged }: AccountPanelProps & {
  onPasswordChanged?(): void;
}) {
  const { user, hasPassword, desktopMode, refresh } = useSession();
  const { toast } = useUi();
  const [editing, setEditing] = useState(false);
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [showCurrent, setShowCurrent] = useState(false);
  const [showNew, setShowNew] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const fieldId = useId();

  if (!user) return null;

  const resetForm = () => {
    setEditing(false);
    setCurrentPassword("");
    setNewPassword("");
    setConfirmPassword("");
    setShowCurrent(false);
    setShowNew(false);
    setError("");
  };

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending) return;
    if (hasPassword && !currentPassword) { setError("请输入当前密码"); return; }
    if (newPassword.length < 10) { setError("新密码至少需要 10 位"); return; }
    if (newPassword !== confirmPassword) { setError("两次输入的新密码不一致"); return; }
    setPending(true);
    onBusyChange(true);
    setError("");
    try {
      await api<{ ok: boolean; hasPassword: boolean }>("/api/account/password", {
        method: "PUT",
        body: JSON.stringify({ ...(hasPassword ? { currentPassword } : {}), newPassword }),
      });
      await refresh();
      onPasswordChanged?.();
      toast(hasPassword ? "密码已更新" : "密码已设置", "success");
      resetForm();
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setPending(false);
      onBusyChange(false);
    }
  };

  return (
    <div className="settings-card-split" data-setting="password">
      <ul className="account-list" aria-label="密码登录方式" aria-busy={pending}>
        <li className="settings-row">
          <div className="settings-row__lead">
            <span className="settings-row__ico" aria-hidden="true"><KeyRound size={16} /></span>
            <div className="settings-row__text">
              <div className="settings-row__title">密码登录</div>
              <div className="settings-row__sub">
                {hasPassword
                  ? "已设置密码"
                  : desktopMode
                    ? "本机桌面端免密进入；跨设备登录需先设置密码"
                    : "未设置密码"}
              </div>
            </div>
          </div>
          <div className="settings-row__right">
            <button
              type="button"
              className="btn btn--soft"
              disabled={pending}
              onClick={() => { if (editing) resetForm(); else { setEditing(true); setError(""); } }}
            >
              {editing ? "取消" : hasPassword ? "修改密码" : "设置密码"}
            </button>
          </div>
        </li>
      </ul>
      {editing ? (
        <form className="account-form account-password-form" onSubmit={(event) => void submit(event)} noValidate>
          <p className="account-hint">
            {hasPassword
              ? `修改后，其他已登录设备需要用 @${user.handle} 和新密码重新登录。`
              : `设置后，可在手机或其他电脑使用账号 @${user.handle} 与密码登录。`}
          </p>
          {hasPassword ? (
            <div className="account-field">
              <label htmlFor={`${fieldId}-current`}>当前密码</label>
              <div className="account-password">
                <input
                  id={`${fieldId}-current`}
                  name="currentPassword"
                  type={showCurrent ? "text" : "password"}
                  autoComplete="current-password"
                  value={currentPassword}
                  onChange={(event) => { setCurrentPassword(event.target.value); setError(""); }}
                  disabled={pending}
                  maxLength={256}
                  autoFocus
                />
                <button
                  type="button"
                  className="account-password__toggle"
                  aria-label={showCurrent ? "隐藏当前密码" : "显示当前密码"}
                  aria-pressed={showCurrent}
                  disabled={pending}
                  onClick={() => setShowCurrent(!showCurrent)}
                >
                  {showCurrent ? <EyeOff size={15} aria-hidden="true" /> : <Eye size={15} aria-hidden="true" />}
                </button>
              </div>
            </div>
          ) : null}
          <div className="account-field">
            <label htmlFor={`${fieldId}-next`}>新密码</label>
            <div className="account-password">
              <input
                id={`${fieldId}-next`}
                name="newPassword"
                type={showNew ? "text" : "password"}
                autoComplete="new-password"
                value={newPassword}
                onChange={(event) => { setNewPassword(event.target.value); setError(""); }}
                disabled={pending}
                minLength={10}
                maxLength={256}
                aria-describedby={`${fieldId}-hint`}
                autoFocus={!hasPassword}
              />
              <button
                type="button"
                className="account-password__toggle"
                aria-label={showNew ? "隐藏新密码" : "显示新密码"}
                aria-pressed={showNew}
                disabled={pending}
                onClick={() => setShowNew(!showNew)}
              >
                {showNew ? <EyeOff size={15} aria-hidden="true" /> : <Eye size={15} aria-hidden="true" />}
              </button>
            </div>
            <small id={`${fieldId}-hint`} className="account-hint">至少 10 位</small>
          </div>
          <div className="account-field">
            <label htmlFor={`${fieldId}-confirm`}>确认新密码</label>
            <input
              id={`${fieldId}-confirm`}
              name="confirmPassword"
              type={showNew ? "text" : "password"}
              autoComplete="new-password"
              value={confirmPassword}
              onChange={(event) => { setConfirmPassword(event.target.value); setError(""); }}
              disabled={pending}
              maxLength={256}
            />
          </div>
          {error ? <p className="account-error" role="alert">{error}</p> : null}
          <div className="account-password-form__actions">
            <button type="submit" className="btn btn--primary" disabled={pending}>
              {pending ? "保存中…" : hasPassword ? "更新密码" : "保存密码"}
            </button>
            <button type="button" className="btn btn--soft" disabled={pending} onClick={resetForm}>取消</button>
          </div>
        </form>
      ) : null}
    </div>
  );
}
