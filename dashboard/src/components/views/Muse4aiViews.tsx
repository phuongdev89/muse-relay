import { useCallback, useEffect, useRef, useState } from "react";
import { newUuid } from "../../lib/uuid";
import { useLang } from "../../lib/i18n";
import {
  configureMuse4ai,
  directAssetUrl,
  readDirectTurns,
  sendDirectTurn,
  uploadDirectFile,
  type Muse4aiAccount,
  type Muse4aiFile,
  type Muse4aiSettings,
  type Muse4aiTurn,
} from "../../lib/muse4ai";
import { BotIcon, DownloadIcon, MessageIcon, RefreshIcon } from "../common/Icons";
import { Composer } from "../chat/Composer";
import type { ActionMode, MessageParams, RelayMessageAction } from "../../types";
import { ErrorMsg } from "../common/ui";
import "./Muse4aiViews.css";

export function Muse4aiSettingsView({ settings, onSaved, onOpenAccounts }: {
  settings: Muse4aiSettings | null;
  onSaved: (settings: Muse4aiSettings) => void;
  onOpenAccounts?: () => void;
}) {
  const { lang } = useLang();
  const vi = lang === "vi";
  const [endpoint, setEndpoint] = useState(settings?.endpoint ?? "");
  const [apiKey, setApiKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [feedback, setFeedback] = useState("");

  async function save(testOnly: boolean) {
    if (busy) return;
    setBusy(true);
    setError("");
    setFeedback("");
    const result = await configureMuse4ai(endpoint.trim(), apiKey.trim(), testOnly);
    setBusy(false);
    if (result.error || !result.settings) {
      setError(result.error ?? (vi ? "Phản hồi không hợp lệ" : "Invalid response"));
      return;
    }
    setFeedback(testOnly
      ? (vi ? "Kết nối Muse4AI thành công." : "Connected to Muse4AI.")
      : (vi ? "Đã lưu cấu hình Muse4AI." : "Muse4AI settings saved."));
    if (!testOnly) {
      setApiKey("");
      onSaved(result.settings);
    }
  }

  const ready = Boolean(endpoint.trim()) && (Boolean(apiKey.trim()) || settings?.endpoint === endpoint.trim());

  return (
    <section className="m4a-pane m4a-settings-page" aria-labelledby="m4a-settings-heading">
      <header className="m4a-settings-header">
        <h2 id="m4a-settings-heading">{vi ? "Kết nối Muse4AI" : "Connect Muse4AI"}</h2>
        <p>{vi ? "Nhập địa chỉ API và khóa quyền Staff để tải danh sách agent và mở kênh trực tiếp."
          : "Enter the API endpoint and a Staff key to load agents and open direct channels."}</p>
        {settings?.configured && onOpenAccounts && (
          <button type="button" className="btn-ghost" onClick={onOpenAccounts}>
            {vi ? "Xem tài khoản Muse4AI" : "View Muse4AI accounts"}
          </button>
        )}
      </header>
      <form className="m4a-settings" onSubmit={(event) => { event.preventDefault(); void save(false); }}>
        <label htmlFor="m4a-endpoint">{vi ? "Địa chỉ API" : "API endpoint"}</label>
        <input type="url" id="m4a-endpoint" required value={endpoint} onChange={(event) => setEndpoint(event.target.value)}
          placeholder="http://127.0.0.1:47821" autoComplete="off" spellCheck={false} disabled={busy} />
        <label htmlFor="m4a-api-key">API key</label>
        <input type="password" id="m4a-api-key" required={!settings?.configured || settings.endpoint !== endpoint.trim()}
          aria-describedby="m4a-key-hint" value={apiKey} onChange={(event) => setApiKey(event.target.value)} autoComplete="new-password"
          placeholder={settings?.configured ? (vi ? "Để trống để giữ khóa đã lưu" : "Leave blank to keep the saved key") : undefined}
          disabled={busy} />
        <small id="m4a-key-hint">{vi ? "Khóa được lưu trên server Relay." : "The key is stored on the Relay server."}</small>
        <ErrorMsg text={error} />
        {feedback && <p className="m4a-settings-feedback" role="status">{feedback}</p>}
        <div className="m4a-actions">
          <button type="button" className="btn-ghost" disabled={busy || !ready} onClick={() => void save(true)}>
            {vi ? "Kiểm tra kết nối" : "Test connection"}
          </button>
          <button type="submit" className="btn" disabled={busy || !ready}>
            {busy ? (vi ? "Đang kết nối…" : "Connecting…") : (vi ? "Lưu kết nối" : "Save connection")}
          </button>
        </div>
      </form>
    </section>
  );
}

const ACCOUNT_LABELS: Record<string, [string, string]> = {
  ready: ["Sẵn sàng", "Ready"],
  busy: ["Đang bận", "Busy"],
  waiting: ["Đang chờ", "Waiting"],
  needs_user: ["Cần kiểm tra", "Needs attention"],
  paused: ["Tạm dừng", "Paused"],
};

function AccountAvatar({ alias }: { alias: string }) {
  const initials = alias.trim().split(/[\s._-]+/u).slice(0, 2).map((part) => Array.from(part)[0]).join("");
  return <span className="m4a-avatar" aria-hidden="true">{initials || <BotIcon />}</span>;
}

function AccountStatus({ account, vi }: { account: Muse4aiAccount; vi: boolean }) {
  return (
    <span className="m4a-status" data-state={account.group}>
      {ACCOUNT_LABELS[account.group]?.[vi ? 0 : 1] ?? account.group}
    </span>
  );
}

export function Muse4aiAccountsView({ accounts, error, loading, onOpen, onRefresh, viewMode, query = "" }: {
  accounts: Muse4aiAccount[];
  error: string;
  loading: boolean;
  onOpen: (id: string) => void;
  onRefresh?: () => void;
  viewMode?: "cards" | "table";
  query?: string;
}) {
  const { lang, t } = useLang();
  const vi = lang === "vi";
  const [localView, setView] = useState<"cards" | "table">("cards");
  const view = viewMode ?? localView;
  const search = query.trim().toLowerCase();
  const visibleAccounts = accounts.filter((account) =>
    [account.alias, account.id, account.employee?.name].some((value) => value?.toLowerCase().includes(search)));
  const labels = {
    name: vi ? "Tài khoản" : "Account",
    status: vi ? "Trạng thái" : "Status",
    quota: vi ? "Quota tuần đã dùng" : "Weekly quota used",
    jobs: vi ? "Tác vụ" : "Jobs",
    chat: t("agents.openDirectRoom"),
  };

  function agentDetails(account: Muse4aiAccount) {
    return [account.employee?.name, account.quota?.plan].filter(Boolean).join(" · ");
  }

  function quota(account: Muse4aiAccount) {
    const used = account.quota?.weekly_used_percent;
    const percent = typeof used === "number" ? Math.min(100, Math.max(0, used)) : null;
    return (
      <div className="m4a-agent-quota">
        <div className="m4a-quota-label">
          <span>{labels.quota}</span><strong>{percent === null ? "—" : `${percent}%`}</strong>
        </div>
        {percent !== null && <progress aria-label={labels.quota} value={percent} max={100} />}
        {account.quota?.stale && <small>{vi ? "Số liệu cũ" : "Stale data"}</small>}
        {account.quota?.weekly_resets_at && (
          <small>{vi ? "Đặt lại" : "Resets"} · {new Date(account.quota.weekly_resets_at).toLocaleString(lang)}</small>
        )}
        {account.quota?.additional_remaining_label && (
          <small>{vi ? "Token bổ sung" : "Additional tokens"} · {account.quota.additional_remaining_label}</small>
        )}
      </div>
    );
  }

  function jobs(account: Muse4aiAccount) {
    const execution = account.execution;
    return (
      <div className="m4a-agent-execution">
        {execution && (
          <span>{execution.running_http + execution.running_ui}/{execution.max_concurrent}
            {execution.active_path && ` · ${execution.active_path}`}</span>
        )}
        {account.waiting_until && (
          <small>{vi ? "Chờ đến" : "Waiting until"} · {new Date(account.waiting_until).toLocaleString(lang)}</small>
        )}
        {!execution && !account.waiting_until && "—"}
      </div>
    );
  }

  function chatButton(account: Muse4aiAccount) {
    return (
      <button type="button" className="btn-ghost btn-sm agent-btn-primary m4a-with-icon"
        aria-label={`${vi ? "Mở kênh trực tiếp" : "Open direct chat"} · ${account.alias}`}
        onClick={() => onOpen(account.id)}>
        <MessageIcon size={13} />{labels.chat}
      </button>
    );
  }

  if (search && !visibleAccounts.length && !error && !loading) {
    return <p className="m4a-empty">{t("agents.emptyFiltered")}</p>;
  }

  return (
    <section className="ov-section m4a-agent-section" aria-labelledby="m4a-accounts-heading">
      <header className="ov-section-head">
        <h3 id="m4a-accounts-heading">{vi ? "Agent Muse4AI" : "Muse4AI agents"} ({accounts.length})</h3>
        <div className="m4a-agent-actions">
          {viewMode === undefined && accounts.length > 0 && (
            <div className="filter-bar" role="group" aria-label={t("agents.viewMode")}>
              {(["cards", "table"] as const).map((mode) => (
                <button key={mode} type="button" className={`filter-bar-tab${view === mode ? " on" : ""}`}
                  aria-pressed={view === mode} onClick={() => setView(mode)}>
                  {t(mode === "cards" ? "agents.viewCards" : "agents.viewTable")}
                </button>
              ))}
            </div>
          )}
          {onRefresh && (
            <button type="button" className="btn-ghost btn-sm m4a-with-icon" onClick={onRefresh} disabled={loading}>
              <RefreshIcon size={14} />{t("common.refresh")}
            </button>
          )}
        </div>
      </header>
      <ErrorMsg text={error} />
      {accounts.length === 0 && !error && (
        <p className="m4a-empty" role="status">
          {loading
            ? (vi ? "Đang tải tài khoản…" : "Loading accounts…")
            : (vi ? "Muse4AI chưa có tài khoản." : "There are no Muse4AI accounts.")}
        </p>
      )}
      {visibleAccounts.length > 0 && (view === "cards" ? (
        <div className="agent-admin-grid" aria-busy={loading}>
          {visibleAccounts.map((account) => (
            <article key={account.id} className={`agent-card m4a-agent-card edge-${
              account.group === "ready" ? "ok" : account.group === "busy" ? "busy"
                : account.group === "waiting" ? "wait" : account.group === "needs_user" ? "bad" : "idle"
            }`}>
              <div className="agent-card-head">
                <div className="fleet-identity">
                  <AccountAvatar alias={account.alias} />
                  <div className="fleet-name-wrap">
                    <h4 className="fleet-name">{account.alias}</h4>
                    {agentDetails(account) && <span className="agent-table-secondary">{agentDetails(account)}</span>}
                  </div>
                </div>
                <AccountStatus account={account} vi={vi} />
              </div>
              <div className="agent-meta-block">
                {quota(account)}
                <div className="agent-meta-pair m4a-agent-job-line">
                  <span className="agent-meta-k">{labels.jobs}</span>{jobs(account)}
                </div>
              </div>
              <div className="agent-card-actions"><div className="agent-card-actions-row">{chatButton(account)}</div></div>
            </article>
          ))}
        </div>
      ) : (
        <div className="agent-table-scroll" tabIndex={0} role="region" aria-label={t("agents.viewTable")} aria-busy={loading}>
          <table className="agent-table m4a-agent-table">
            <thead><tr>{Object.entries(labels).map(([key, label]) => <th key={key} scope="col">{label}</th>)}</tr></thead>
            <tbody>{visibleAccounts.map((account) => (
              <tr key={account.id}>
                <th scope="row"><strong>{account.alias}</strong>
                  {agentDetails(account) && <span className="agent-table-secondary">{agentDetails(account)}</span>}
                </th>
                <td><AccountStatus account={account} vi={vi} /></td>
                <td>{quota(account)}</td>
                <td>{jobs(account)}</td>
                <td>{chatButton(account)}</td>
              </tr>
            ))}</tbody>
          </table>
        </div>
      ))}
    </section>
  );
}

const DIRECT_CHAT_MODES: ActionMode[] = ["chat"];

const TERMINAL_TURN_STATUSES = new Set(["done", "succeeded", "failed", "cancelled"]);

export function Muse4aiDirectView({ account }: { account: Muse4aiAccount }) {
  const { lang } = useLang();
  const vi = lang === "vi";
  const [turns, setTurns] = useState<Muse4aiTurn[]>([]);
  const [loadError, setLoadError] = useState("");
  const [loading, setLoading] = useState(true);
  const lastSend = useRef<{ fingerprint: string; id: string } | null>(null);
  const referenceIds = useRef(new WeakMap<File, Muse4aiFile>());
  const transcript = useRef<HTMLOListElement>(null);

  const refresh = useCallback(async () => {
    const result = await readDirectTurns(account.id);
    setLoadError(result.error ?? "");
    setLoading(false);
    if (!result.error) setTurns(result.turns);
  }, [account.id]);

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => { if (!document.hidden) void refresh(); }, 4_000);
    return () => window.clearInterval(timer);
  }, [refresh]);

  async function send(action: RelayMessageAction, params: MessageParams, files: File[]) {
    if (action !== "chat") throw new Error(vi ? "Kênh trực tiếp chỉ gửi chat." : "Direct channels only send chat.");
    const text = params.prompt?.trim() ?? "";
    const attachments: Muse4aiFile[] = [];
    for (const file of files) {
      let reference = referenceIds.current.get(file);
      if (!reference) {
        const result = await uploadDirectFile(account.id, file);
        if (!result.file) throw new Error(result.error ?? "invalid_reference");
        reference = result.file;
        referenceIds.current.set(file, reference);
      }
      attachments.push(reference);
    }
    const fingerprint = JSON.stringify([text, attachments.map((file) => file.id)]);
    if (lastSend.current?.fingerprint !== fingerprint) {
      lastSend.current = { fingerprint, id: newUuid() };
    }
    const result = await sendDirectTurn(account.id, text, lastSend.current.id, attachments);
    if (result.error) throw new Error(result.error);
    lastSend.current = null;
    await refresh();
  }

  const latestTurn = turns.at(-1);
  const latestUpdate = [latestTurn?.id, latestTurn?.status].join(":");
  useEffect(() => {
    if (transcript.current) transcript.current.scrollTop = transcript.current.scrollHeight;
  }, [latestUpdate]);

  const pending = turns.some((turn) => !TERMINAL_TURN_STATUSES.has(turn.status));

  return (
    <section className="m4a-direct" aria-labelledby="m4a-direct-heading">
      <header className="m4a-chat-header">
        <AccountAvatar alias={account.alias} />
        <div>
          <h2 id="m4a-direct-heading">{account.alias}</h2>
          <AccountStatus account={account} vi={vi} />
        </div>
      </header>
      <div className="m4a-chat-history">
        <ErrorMsg text={loadError} />
        {turns.length === 0 && !loadError && (
          <div className="m4a-chat-empty" role="status">
            <MessageIcon size={24} />
            <p>{loading
              ? (vi ? "Đang tải hội thoại…" : "Loading conversation…")
              : (vi ? "Gửi tin nhắn để bắt đầu." : "Send a message to get started.")}</p>
          </div>
        )}
        <ol ref={transcript} className="m4a-transcript" aria-label={vi ? "Hội thoại" : "Conversation"}>
          {turns.map((turn) => {
            const processing = !TERMINAL_TURN_STATUSES.has(turn.status);
            return (
              <li key={turn.id}>
                <div className="m4a-owner">
                  <div className="m4a-message"><p>{turn.prompt}</p></div>
                  <time dateTime={turn.created_at}>{new Date(turn.created_at).toLocaleString(lang)}</time>
                </div>
                {(turn.text || turn.files?.length > 0 || turn.error || processing) && (
                  <div className="m4a-chat-reply">
                    <AccountAvatar alias={account.alias} />
                    <div className="m4a-message">
                      {turn.text && <p>{turn.text}</p>}
                      {turn.files?.map((file) => (
                        <a className="m4a-file-link m4a-with-icon" key={file.id} href={directAssetUrl(account.id, file.id)}>
                          <DownloadIcon />{file.name}
                        </a>
                      ))}
                      {turn.error && <ErrorMsg text={turn.error} />}
                      {processing && <small role="status">
                        {turn.status === "needs_review"
                          ? (vi ? "Cần kiểm tra trong Muse4AI." : "Review in Muse4AI.")
                          : (vi ? "Đang xử lý…" : "Processing…")}
                      </small>}
                    </div>
                  </div>
                )}
              </li>
            );
          })}
        </ol>
      </div>
      <Composer
        placeholder={vi ? `Nhắn tin cho ${account.alias}…` : `Message ${account.alias}…`}
        onSend={send}
        allowedModes={DIRECT_CHAT_MODES}
        mediaModes={false}
        showChatMode
        hideThreadInput
        allowAttachments
        maxPromptLength={32_000}
        attachmentLimits={{ count: 10, megabytes: 20, accept: ".png,.jpg,.jpeg,.webp,.mp4,.txt,.md,.csv,.json,.pdf" }}
        waitForSend
        disabled={loading || Boolean(loadError) || pending}
      />
    </section>
  );
}
