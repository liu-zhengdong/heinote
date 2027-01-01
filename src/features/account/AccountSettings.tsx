import { Archive, ArrowUpRight, Bot, ChevronLeft, ChevronRight, Inbox, LogOut, QrCode, Settings2, ShieldCheck, X } from "lucide-react";
import { useEffect, useId, useRef, useState, useSyncExternalStore, type KeyboardEvent } from "react";
import { Modal } from "../../components/Modal";
import { personName, ProfileAvatar } from "../../components/ProfileAvatar";
import { useWorkspace } from "../../workspace/workspace-context";
import { githubMessages, type GithubResult } from "../../core/github-auth";
import { applyAppUpdate, getAppUpdateState, subscribeAppUpdateState } from "../../platform/app-update";
import { isAndroidApp } from "../../platform/android-bridge";
import { useSession } from "./AuthGate";
import { useUi, type AccountSettingsSection } from "../../workspace/ui-context";
import { errorMessage } from "./api";
import type { TokenSecret } from "./account-panel";
import { ProfileSettings } from "./ProfileSettings";
import { PreferenceSettings } from "./PreferenceSettings";
import { Invitations } from "./Invitations";
import { AgentTokens } from "./AgentTokens";
import { DataExport } from "./DataExport";
import { SpaceAttachmentsPanel } from "./SpaceAttachmentsPanel";
import { GithubLoginMethods } from "./GithubLoginMethods";
import { PasswordLoginMethod } from "./PasswordLoginMethod";
import { ChangelogModal, describeAppUpdateUi } from "./ChangelogModal";
import "./settings.css";

type SectionId = AccountSettingsSection;
type Action =
  | { type: "section"; id: SectionId }
  | { type: "close" | "logout" | "back" | "admin" }
  | { type: "external"; run(): void };
type Confirmation = { kind: "secret" | "draft"; action: Action };

const SECTIONS: ReadonlyArray<{
  id: SectionId;
  label: string;
  title: string;
  group: "personal" | "workspace";
  icon: typeof Inbox | null;
}> = [
  { id: "profile", label: "我的账号", title: "账号", group: "personal", icon: null },
  { id: "preferences", label: "偏好", title: "偏好", group: "personal", icon: Settings2 },
  { id: "tokens", label: "Agent 令牌", title: "Agent 令牌", group: "workspace", icon: Bot },
  { id: "data", label: "数据", title: "数据", group: "workspace", icon: Archive },
  { id: "invitations", label: "邀请", title: "邀请", group: "workspace", icon: Inbox },
];

const exitsSettings = (action: Action) =>
  action.type === "close" || action.type === "logout" || action.type === "admin" || action.type === "external";

function SettingsPanelBody({
  sectionKey,
  active,
  notice,
  methodsVersion,
  secret,
  attachmentSpaces,
  onBusyChange,
  onDirtyChange,
  onPasswordChanged,
  onRequestExternal,
  onSecretChange,
  onOpenPage,
  onOpenMobileConnect,
}: {
  sectionKey: SectionId;
  active: boolean;
  notice: GithubResult | null;
  methodsVersion: number;
  secret: TokenSecret | null;
  attachmentSpaces: ReadonlyArray<{ id: string; label: string }>;
  onBusyChange(busy: boolean): void;
  onDirtyChange(dirty: boolean): void;
  onPasswordChanged(): void;
  onRequestExternal(run: () => void): void;
  onSecretChange(secret: TokenSecret | null): void;
  onOpenPage(pageId: string): void;
  onOpenMobileConnect(): void;
}) {
  if (sectionKey === "profile") {
    return (
      <>
        <ProfileSettings onBusyChange={onBusyChange} onDirtyChange={onDirtyChange} />
        <section className="settings-sec" aria-label="登录方式" tabIndex={-1} data-setting="methods">
          <div className="settings-sec__head">
            <h2 className="settings-sec__title">登录方式</h2>
          </div>
          <div className="settings-card">
            <PasswordLoginMethod onBusyChange={onBusyChange} onPasswordChanged={onPasswordChanged} />
            <GithubLoginMethods
              active={active}
              refreshKey={methodsVersion}
              onBusyChange={onBusyChange}
              requestExternal={onRequestExternal}
              notice={notice ? githubMessages[notice] : undefined}
              noticeError={notice !== "linked"}
            />
            {!isAndroidApp() ? (
              <button type="button" className="settings-row settings-row--nav" onClick={onOpenMobileConnect}>
                <div className="settings-row__lead">
                  <span className="settings-row__ico settings-row__ico--blue" aria-hidden="true"><QrCode size={15} /></span>
                  <div className="settings-row__text">
                    <div className="settings-row__title">手机扫码连接</div>
                    <div className="settings-row__sub">生成站点地址或一次性免密登录二维码，手机扫完直连</div>
                  </div>
                </div>
                <ChevronRight size={15} className="settings-row__chev" aria-hidden="true" />
              </button>
            ) : null}
          </div>
        </section>
      </>
    );
  }
  if (sectionKey === "preferences") return <PreferenceSettings onBusyChange={onBusyChange} />;
  if (sectionKey === "invitations") {
    return (
      <div data-setting="invitations" tabIndex={-1}>
        <Invitations active={active} onBusyChange={onBusyChange} />
      </div>
    );
  }
  if (sectionKey === "tokens") {
    return (
      <div data-setting="tokens" tabIndex={-1}>
        <AgentTokens
          active={active}
          onBusyChange={onBusyChange}
          secret={secret}
          onSecretChange={onSecretChange}
          onOpenPage={onOpenPage}
        />
      </div>
    );
  }
  return (
    <div data-setting="data" tabIndex={-1} className="settings-stack">
      <DataExport onBusyChange={onBusyChange} onOpenPage={onOpenPage} />
      <section className="settings-sec" aria-label="空间附件" tabIndex={-1} data-setting="attachments">
        <SpaceAttachmentsPanel scope="personal" spaces={attachmentSpaces} onOpenPage={onOpenPage} />
      </section>
    </div>
  );
}

export function AccountSettings({
  onClose,
  notice,
  initialSection,
}: {
  onClose(): void;
  notice: GithubResult | null;
  initialSection?: SectionId | null;
}) {
  const { user, logout, refresh } = useSession();
  const { openAdmin } = useUi();
  const { document: workspaceDocument, spaces, selectPage, saveNow } = useWorkspace();
  const appUpdate = useSyncExternalStore(subscribeAppUpdateState, getAppUpdateState, getAppUpdateState);
  const updateUi = describeAppUpdateUi(appUpdate);
  const [changelogOpen, setChangelogOpen] = useState(false);
  const [updatingApp, setUpdatingApp] = useState(false);
  const [updateAppError, setUpdateAppError] = useState("");
  const startSection: SectionId = initialSection && SECTIONS.some((s) => s.id === initialSection) ? initialSection : "profile";
  const [section, setSection] = useState<SectionId>(startSection);
  const [visited, setVisited] = useState<SectionId[]>([startSection]);
  const [busy, setBusy] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [methodsVersion, setMethodsVersion] = useState(0);
  const [secret, setSecret] = useState<TokenSecret | null>(null);
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const [error, setError] = useState("");
  const [narrow, setNarrow] = useState(() => window.matchMedia("(max-width: 719px)").matches);
  const [mobileDetail, setMobileDetail] = useState(Boolean(notice || initialSection));
  const scope = useRef<HTMLDivElement>(null);
  const prompt = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const id = useId();
  const attachmentSpaces = [
    { id: "personal", label: "个人空间" },
    ...Object.values(spaces).map((space) => ({ id: space.spaceId, label: space.name || "共享空间" })),
  ];
  const selected = SECTIONS.find((item) => item.id === section) ?? SECTIONS[0]!;

  useEffect(() => {
    const media = window.matchMedia("(max-width: 719px)");
    const update = () => setNarrow(media.matches);
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);

  useEffect(() => {
    const previous = document.activeElement;
    const frame = requestAnimationFrame(() => {
      const initial = scope.current?.querySelector<HTMLElement>('[aria-selected="true"]')
        ?? scope.current?.querySelector<HTMLElement>(".settings-nav__item");
      initial?.focus();
    });
    return () => {
      cancelAnimationFrame(frame);
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, []);

  useEffect(() => {
    if (!confirmation) return;
    const previous = document.activeElement;
    prompt.current?.querySelector<HTMLButtonElement>("button")?.focus();
    return () => { if (previous instanceof HTMLElement && previous.isConnected) previous.focus(); };
  }, [confirmation]);

  useEffect(() => {
    const checkSession = () => { void refresh().catch(() => undefined); };
    window.addEventListener("focus", checkSession);
    return () => window.removeEventListener("focus", checkSession);
  }, [refresh]);

  const navigate = (next: SectionId) => {
    setSection(next);
    setVisited((old) => (old.includes(next) ? old : [...old, next]));
    setMobileDetail(true);
    content.current?.scrollTo({ top: 0 });
    requestAnimationFrame(() => {
      if (narrow) content.current?.querySelector<HTMLElement>("h1")?.focus();
    });
  };

  const perform = (action: Action) => {
    if (action.type === "section") navigate(action.id);
    else if (action.type === "back") {
      setMobileDetail(false);
      requestAnimationFrame(() => scope.current?.querySelector<HTMLElement>(`#${CSS.escape(`${id}-nav-${section}`)}`)?.focus());
    } else if (action.type === "close") onClose();
    else if (action.type === "admin") { onClose(); openAdmin(); }
    else if (action.type === "external") action.run();
    else {
      setBusy(true);
      setError("");
      void (async () => { await workspaceDocument?.flush(); await logout(); })()
        .catch((reason) => { setError(errorMessage(reason)); setBusy(false); });
    }
  };

  const request = (action: Action) => {
    if (busy) return;
    if (secret && (action.type !== "section" || action.id !== "tokens")) setConfirmation({ kind: "secret", action });
    else if (dirty && exitsSettings(action)) setConfirmation({ kind: "draft", action });
    else perform(action);
  };

  const confirmLeave = () => {
    if (!confirmation) return;
    if (confirmation.kind === "secret") {
      setSecret(null);
      if (dirty && exitsSettings(confirmation.action)) {
        setConfirmation({ kind: "draft", action: confirmation.action });
        return;
      }
    }
    const action = confirmation.action;
    setConfirmation(null);
    perform(action);
  };

  const cancelLeave = () => {
    const wasDraft = confirmation?.kind === "draft";
    setConfirmation(null);
    if (wasDraft) {
      navigate("profile");
      requestAnimationFrame(() => scope.current?.querySelector<HTMLElement>('[data-setting="displayName"]')?.focus());
    }
  };

  const close = () => { if (confirmation) cancelLeave(); else request({ type: "close" }); };

  const trapFocus = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Tab") return;
    const root = prompt.current ?? scope.current;
    const controls = Array.from(root?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), a[href], [tabindex="0"]') ?? [])
      .filter((element) => element.tabIndex >= 0 && element.getClientRects().length > 0 && !element.closest("[inert]"));
    const first = controls[0];
    const last = controls.at(-1);
    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
  };

  const navigateKey = (event: KeyboardEvent, index: number) => {
    if (narrow || !["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const next = event.key === "Home" ? 0 : event.key === "End" ? SECTIONS.length - 1
      : (index + (event.key === "ArrowDown" ? 1 : -1) + SECTIONS.length) % SECTIONS.length;
    request({ type: "section", id: SECTIONS[next]!.id });
    scope.current?.querySelector<HTMLElement>(`#${CSS.escape(`${id}-nav-${SECTIONS[next]!.id}`)}`)?.focus();
  };

  if (!user) return null;
  const openPageAndClose = (pageId: string) => { selectPage(pageId); perform({ type: "close" }); };
  const openMobileConnect = () => {
    request({ type: "section", id: "preferences" });
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        const el = content.current?.querySelector<HTMLElement>('[data-setting="mobile-connect"]');
        el?.scrollIntoView({ behavior: "smooth", block: "nearest" });
        el?.focus({ preventScroll: true });
      });
    });
  };

  return (
    <>
      <Modal open label="账号设置" className="account-settings" mobilePresentation="fullscreen" onClose={close}>
        <div className="settings-scope" ref={scope} onKeyDown={trapFocus}>
          <div className="settings-layout" data-detail={mobileDetail} inert={confirmation ? true : undefined}>
            <aside className="settings-nav">
              <div className="settings-nav__title">设置</div>
              <div
                className="settings-nav__items"
                role={narrow ? "navigation" : "tablist"}
                aria-label="账号设置分类"
                aria-orientation={narrow ? undefined : "vertical"}
              >
                {SECTIONS.map((item, index) => {
                  const Icon = item.icon;
                  const showSep = index > 0 && SECTIONS[index - 1]!.group !== item.group;
                  return (
                    <div key={item.id}>
                      {showSep ? <div className="settings-nav__sep" role="separator" /> : null}
                      <button
                        type="button"
                        id={`${id}-nav-${item.id}`}
                        role={narrow ? undefined : "tab"}
                        aria-label={item.label}
                        aria-selected={narrow ? undefined : section === item.id}
                        aria-current={narrow && section === item.id ? "page" : undefined}
                        aria-controls={`${id}-panel-${item.id}`}
                        disabled={busy}
                        tabIndex={narrow || section === item.id ? 0 : -1}
                        className={`settings-nav__item${section === item.id ? " is-selected" : ""}`}
                        onClick={() => request({ type: "section", id: item.id })}
                        onKeyDown={(event) => navigateKey(event, index)}
                      >
                        {Icon ? <Icon size={16} aria-hidden="true" /> : <ProfileAvatar src={user.avatarUrl} name={personName(user)} size={19} />}
                        <span>{item.id === "profile" ? personName(user) : item.label}</span>
                      </button>
                    </div>
                  );
                })}
              </div>
              <div className="settings-nav__foot">
                {user.siteRole === "admin" ? (
                  <button
                    type="button"
                    className="settings-nav__action"
                    aria-label="后台管理"
                    disabled={busy}
                    onClick={() => request({ type: "admin" })}
                  >
                    <ShieldCheck size={15} aria-hidden="true" />
                    <span className="settings-nav__action-label">后台管理</span>
                    <ArrowUpRight size={13} className="settings-nav__ext" aria-hidden="true" />
                  </button>
                ) : null}
                <button
                  type="button"
                  className="settings-nav__action"
                  disabled={busy}
                  onClick={() => request({ type: "logout" })}
                >
                  <LogOut size={15} aria-hidden="true" />
                  <span className="settings-nav__action-label">退出登录</span>
                </button>
                <div className="settings-nav__meta">
                  {appUpdate.currentVersion ? (
                    <span className="settings-nav__version">v{appUpdate.currentVersion.replace(/^v/i, "")}</span>
                  ) : <span />}
                  <button type="button" className="settings-nav__changelog" disabled={busy} onClick={() => setChangelogOpen(true)}>
                    {appUpdate.available ? "有新版本" : "更新日志"}
                  </button>
                </div>
              </div>
            </aside>

            <div className="settings-main">
              <header className="settings-head">
                {narrow ? (
                  <button type="button" className="settings-back" disabled={busy} onClick={() => request({ type: "back" })}>
                    <ChevronLeft size={17} aria-hidden="true" />返回设置
                  </button>
                ) : null}
                <h1 tabIndex={-1}>{selected.title}</h1>
                <button type="button" className="icon-btn settings-close" aria-label="关闭设置" disabled={busy} onClick={close}>
                  <X size={17} aria-hidden="true" />
                </button>
              </header>
              <div className="settings-body scroller" ref={content}>
                {SECTIONS.map(({ id: key, title }) => {
                  const active = key === section && (!narrow || mobileDetail);
                  return (
                    <section
                      key={key}
                      id={`${id}-panel-${key}`}
                      role={narrow ? "region" : "tabpanel"}
                      aria-label={title}
                      hidden={key !== section}
                      className="settings-panel"
                    >
                      {visited.includes(key) ? (
                        <SettingsPanelBody
                          sectionKey={key}
                          active={active}
                          notice={notice}
                          methodsVersion={methodsVersion}
                          secret={secret}
                          attachmentSpaces={attachmentSpaces}
                          onBusyChange={setBusy}
                          onDirtyChange={setDirty}
                          onPasswordChanged={() => setMethodsVersion((v) => v + 1)}
                          onRequestExternal={(run) => request({ type: "external", run })}
                          onSecretChange={setSecret}
                          onOpenPage={openPageAndClose}
                          onOpenMobileConnect={openMobileConnect}
                        />
                      ) : null}
                    </section>
                  );
                })}
                {error ? <p className="account-error" role="alert">{error}</p> : null}
              </div>
            </div>

            {narrow && !mobileDetail ? (
              <button type="button" className="icon-btn settings-close settings-close--nav" aria-label="关闭设置" disabled={busy} onClick={close}>
                <X size={18} aria-hidden="true" />
              </button>
            ) : null}
          </div>

          {confirmation ? (
            <div className="settings-confirm-scrim">
              <div
                ref={prompt}
                className="settings-confirm"
                role="alertdialog"
                aria-modal="true"
                aria-labelledby={`${id}-confirm-title`}
                aria-describedby={`${id}-confirm-description`}
              >
                <h2 id={`${id}-confirm-title`}>{confirmation.kind === "secret" ? "隐藏新令牌？" : "放弃未保存的修改？"}</h2>
                <p id={`${id}-confirm-description`}>
                  {confirmation.kind === "secret" ? "离开后无法再次查看令牌；令牌仍有效。" : "显示名尚未保存。放弃后不会修改账号资料。"}
                </p>
                <div className="settings-confirm__actions">
                  <button type="button" className="btn btn--soft" onClick={cancelLeave}>
                    {confirmation.kind === "secret" ? "继续保存" : "继续编辑"}
                  </button>
                  <button type="button" className="btn btn--danger" onClick={confirmLeave}>
                    {confirmation.kind === "secret" ? "离开并隐藏" : "放弃修改"}
                  </button>
                </div>
              </div>
            </div>
          ) : null}
        </div>
      </Modal>
      <ChangelogModal
        open={changelogOpen}
        mode="history"
        currentVersion={updateUi.currentVersion}
        targetVersion={appUpdate.latestVersion}
        updateKind={updateUi.updateKind}
        updating={updatingApp}
        updatingLabel={updateUi.modalBusyLabel}
        actionError={updateUi.actionError(updateAppError)}
        onClose={() => { setUpdateAppError(""); setChangelogOpen(false); }}
        onConfirmUpdate={appUpdate.available ? () => {
          if (updatingApp) return;
          setUpdatingApp(true);
          setUpdateAppError("");
          void applyAppUpdate(saveNow)
            .then(() => {
              if (updateUi.unlocksOnResolve) setUpdatingApp(false);
            })
            .catch((reason) => {
              setUpdateAppError(errorMessage(reason));
              setUpdatingApp(false);
            });
        } : undefined}
      />
    </>
  );
}
