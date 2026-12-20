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
import { BotIcon, DownloadIcon, MessageIcon, PaperclipIcon, RefreshIcon, SendIcon, XIcon } from "../common/Icons";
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

export function Muse4aiAccountsView({ accounts, error, loading, onOpen, onRefresh }: {
  accounts: Muse4aiAccount[];
  error: string;
  loading: boolean;
  onOpen: (id: string) => void;
  onRefresh?: () => void;
}) {
  const { lang } = useLang();
  const vi = lang === "vi";
  const chatLabel = vi ? "Mở kênh trực tiếp" : "Open direct chat";
  return (
    <section className="m4a-pane m4a-directory" aria-labelledby="m4a-accounts-heading">
      <header className="m4a-heading">
        <h2 id="m4a-accounts-heading">{vi ? "Agent Muse4AI" : "Muse4AI agents"}</h2>
        {onRefresh && (
          <button type="button" className="btn-ghost m4a-with-icon" onClick={onRefresh} disabled={loading}>
            <RefreshIcon />{vi ? "Làm mới" : "Refresh"}
          </button>
        )}
      </header>
      <ErrorMsg text={error} />
      {accounts.length === 0 && !error && (
        <p className="m4a-empty" role="status">
          {loading
            ? (vi ? "Đang tải tài khoản…" : "Loading accounts…")
            : (vi ? "Muse4AI chưa có tài khoản." : "There are no Muse4AI accounts.")}
        </p>
      )}
      {accounts.length > 0 && (
        <ul className="m4a-accounts" aria-busy={loading}>
          {accounts.map((account) => {
            const used = account.quota?.weekly_used_percent;
            const percent = typeof used === "number" ? Math.min(100, Math.max(0, used)) : null;
            const quotaLabel = vi ? "Quota tuần đã dùng" : "Weekly quota used";
            const running = account.execution
              ? account.execution.running_http + account.execution.running_ui
              : null;
            return (
              <li key={account.id} className="m4a-account">
                <div className="m4a-account-identity">
                  <AccountAvatar alias={account.alias} />
                  <div>
                    <h3>{account.alias}</h3>
                    <AccountStatus account={account} vi={vi} />
                    {(account.employee || account.quota?.plan) && (
                      <p>{[account.employee?.name, account.quota?.plan].filter(Boolean).join(" · ")}</p>
                    )}
                  </div>
                </div>
                <div className="m4a-account-usage">
                  <div className="m4a-quota-label">
                    <span>{quotaLabel}</span>
                    <strong>{percent === null ? "—" : `${percent}%`}</strong>
                  </div>
                  {percent !== null && <progress aria-label={quotaLabel} value={percent} max={100} />}
                  {account.quota?.stale && <small>{vi ? "Số liệu cũ" : "Stale data"}</small>}
                  {account.quota?.weekly_resets_at && (
                    <small>{vi ? "Đặt lại" : "Resets"} · {new Date(account.quota.weekly_resets_at).toLocaleString(lang)}</small>
                  )}
                  {account.quota?.additional_remaining_label && (
                    <small>{vi ? "Token bổ sung" : "Additional tokens"} · {account.quota.additional_remaining_label}</small>
                  )}
                </div>
                <div className="m4a-account-execution">
                  {running !== null && account.execution && (
                    <div><strong>{running}/{account.execution.max_concurrent}</strong> {vi ? "tác vụ" : "jobs"}</div>
                  )}
                  {account.execution?.active_path && <small>{account.execution.active_path}</small>}
                  {account.waiting_until && (
                    <small>{vi ? "Chờ đến" : "Waiting until"} · {new Date(account.waiting_until).toLocaleString(lang)}</small>
                  )}
                </div>
                <button type="button" className="btn-ghost m4a-with-icon m4a-account-chat"
                  aria-label={`${chatLabel} · ${account.alias}`} onClick={() => onOpen(account.id)}>
                  <MessageIcon />{vi ? "Nhắn tin" : "Chat"}
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

const TERMINAL_TURN_STATUSES = new Set(["done", "succeeded", "failed", "cancelled"]);

export function Muse4aiDirectView({ account }: { account: Muse4aiAccount }) {
  const { lang } = useLang();
  const vi = lang === "vi";
  const [turns, setTurns] = useState<Muse4aiTurn[]>([]);
  const [prompt, setPrompt] = useState("");
  const [files, setFiles] = useState<Muse4aiFile[]>([]);
  const [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [actionError, setActionError] = useState("");
  const [loading, setLoading] = useState(true);
  const lastSend = useRef<{ fingerprint: string; id: string } | null>(null);
  const promptInput = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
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

  async function send() {
    const text = prompt.trim();
    if (!text || busy || uploading) return;
    const fingerprint = JSON.stringify([text, files.map((file) => file.id)]);
    if (lastSend.current?.fingerprint !== fingerprint) {
      lastSend.current = { fingerprint, id: newUuid() };
    }
    setBusy(true);
    setActionError("");
    const result = await sendDirectTurn(account.id, text, lastSend.current.id, files);
    if (result.error) setActionError(result.error);
    else {
      lastSend.current = null;
      setPrompt("");
      setFiles([]);
      await refresh();
    }
    setBusy(false);
    promptInput.current?.focus();
  }

  async function addFiles(selected: FileList | null) {
    if (!selected?.length || uploading || busy) return;
    setUploading(true);
    setActionError("");
    const remaining = 10 - files.length;
    if (selected.length > remaining) setActionError(vi ? "Tối đa 10 tệp đính kèm." : "Attach up to 10 files.");
    for (const file of Array.from(selected).slice(0, remaining)) {
      const result = await uploadDirectFile(account.id, file);
      if (result.error) setActionError(result.error);
      else if (result.file) {
        const attachedFile = result.file;
        setFiles((current) => current.some((item) => item.id === attachedFile.id) ? current : [...current, attachedFile]);
      }
    }
    setUploading(false);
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
      <form className="m4a-composer" onSubmit={(event) => { event.preventDefault(); void send(); }}>
        <textarea id="m4a-chat-prompt" ref={promptInput} value={prompt} onChange={(event) => setPrompt(event.target.value)}
          aria-label={vi ? "Tin nhắn" : "Message"}
          placeholder={vi ? `Nhắn tin cho ${account.alias}…` : `Message ${account.alias}…`}
          rows={2} maxLength={32_000} disabled={busy} />
        {files.length > 0 && <ul className="m4a-attachments">{files.map((file) => (
          <li key={file.id}>
            <button type="button" className="btn-ghost m4a-with-icon" disabled={busy || uploading}
              aria-label={(vi ? "Gỡ " : "Remove ") + file.name}
              onClick={() => setFiles((current) => current.filter((item) => item.id !== file.id))}>
              <span>{file.name}</span><XIcon />
            </button>
          </li>
        ))}</ul>}
        <ErrorMsg text={actionError} />
        <div className="m4a-composer-tools">
          <input ref={fileInput} hidden type="file" multiple accept=".png,.jpg,.jpeg,.webp,.mp4,.txt,.md,.csv,.json,.pdf"
            aria-label={vi ? "Tệp đính kèm" : "Attachments"}
            onChange={(event) => { void addFiles(event.target.files); event.currentTarget.value = ""; }} />
          <button type="button" className="btn-ghost m4a-with-icon" disabled={uploading || busy || files.length >= 10}
            onClick={() => fileInput.current?.click()}>
            <PaperclipIcon />{uploading ? (vi ? "Đang tải tệp…" : "Uploading…") : (vi ? "Đính kèm" : "Attach")}
          </button>
          <button type="submit" className="btn m4a-with-icon" disabled={!prompt.trim() || loading || Boolean(loadError) || pending || busy || uploading}>
            <SendIcon />{vi ? "Gửi" : "Send"}
          </button>
        </div>
      </form>
    </section>
  );
}
