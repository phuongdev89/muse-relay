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

export function Muse4aiAccountsView({ accounts, error, loading, onOpen, onRefresh }: {
  accounts: Muse4aiAccount[];
  error: string;
  loading: boolean;
  onOpen: (id: string) => void;
  onRefresh?: () => void;
}) {
  const { lang } = useLang();
  const vi = lang === "vi";
  return (
    <section className="m4a-pane" aria-labelledby="m4a-accounts-heading">
      <div className="m4a-heading">
        <h2 id="m4a-accounts-heading">{vi ? "Agent Muse4AI" : "Muse4AI agents"}</h2>
        {onRefresh && <button type="button" className="btn-ghost" onClick={onRefresh} disabled={loading}>
          {vi ? "Làm mới" : "Refresh"}
        </button>}
      </div>
      <ErrorMsg text={error} />
      {loading && <p role="status">{vi ? "Đang tải tài khoản…" : "Loading accounts…"}</p>}
      {accounts.length === 0 && !loading && !error && <p className="muted">{vi ? "Muse4AI chưa có tài khoản." : "There are no Muse4AI accounts."}</p>}
      <div className="m4a-accounts">
        {accounts.map((account) => (
          <article key={account.id} className="m4a-account">
            <div>
              <h3>{account.alias}</h3>
              <span className="muted">{ACCOUNT_LABELS[account.group]?.[vi ? 0 : 1] ?? account.group}</span>
            </div>
            <dl>
              {account.employee && <><dt>{vi ? "Nhân viên đã gán" : "Assigned employee"}</dt><dd>{account.employee.name}</dd></>}
              {account.quota?.plan && <><dt>{vi ? "Gói" : "Plan"}</dt><dd>{account.quota.plan}</dd></>}
              {typeof account.quota?.weekly_used_percent === "number" && <>
                <dt>{vi ? "Hạn mức tuần đã dùng" : "Weekly quota used"}</dt>
                <dd>{account.quota.weekly_used_percent}%{account.quota.stale ? (vi ? " (số liệu cũ)" : " (stale)") : ""}</dd>
              </>}
              {account.quota?.weekly_resets_at && <>
                <dt>{vi ? "Đặt lại hạn mức" : "Quota resets"}</dt>
                <dd>{new Date(account.quota.weekly_resets_at).toLocaleString(lang)}</dd>
              </>}
              {account.quota?.additional_remaining_label && <>
                <dt>{vi ? "Token bổ sung còn lại" : "Additional tokens left"}</dt><dd>{account.quota.additional_remaining_label}</dd>
              </>}
              {account.execution && <>
                <dt>{vi ? "Tác vụ đang chạy" : "Running jobs"}</dt>
                <dd>{account.execution.running_http + account.execution.running_ui}/{account.execution.max_concurrent}</dd>
                {account.execution.active_path && <><dt>{vi ? "Đường thực thi" : "Execution path"}</dt><dd>{account.execution.active_path}</dd></>}
              </>}
              {account.waiting_until && <>
                <dt>{vi ? "Chờ đến" : "Waiting until"}</dt>
                <dd>{new Date(account.waiting_until).toLocaleString(lang)}</dd>
              </>}
            </dl>
            <button type="button" className="btn" onClick={() => onOpen(account.id)}>
              {vi ? "Mở kênh trực tiếp" : "Open direct chat"}
            </button>
          </article>
        ))}
      </div>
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
    <section className="m4a-pane m4a-direct" aria-labelledby="m4a-direct-heading">
      <header><h2 id="m4a-direct-heading">{account.alias}</h2></header>
      <div>
        <ErrorMsg text={loadError} />
        {loading && <p role="status">{vi ? "Đang tải hội thoại…" : "Loading conversation…"}</p>}
      </div>
      <ol ref={transcript} className="m4a-transcript" aria-label={vi ? "Hội thoại" : "Conversation"}>
        {turns.map((turn) => (
          <li key={turn.id}>
            <div className="m4a-message m4a-owner">
              <time dateTime={turn.created_at}>{new Date(turn.created_at).toLocaleString(lang)}</time>
              <p>{turn.prompt}</p>
            </div>
            <div className="m4a-message">
              {turn.text && <p>{turn.text}</p>}
              {turn.files?.map((file) => <a key={file.id} href={directAssetUrl(account.id, file.id)}>{file.name}</a>)}
              {turn.error && <ErrorMsg text={turn.error} />}
              {!TERMINAL_TURN_STATUSES.has(turn.status) && <small role="status">
                {turn.status === "needs_review"
                  ? (vi ? "Cần kiểm tra trong Muse4AI." : "Review in Muse4AI.")
                  : (vi ? "Đang xử lý…" : "Processing…")}
              </small>}
            </div>
          </li>
        ))}
      </ol>
      <form className="m4a-composer" onSubmit={(event) => { event.preventDefault(); void send(); }}>
        <label htmlFor="m4a-chat-prompt">{vi ? "Tin nhắn" : "Message"}</label>
        <textarea id="m4a-chat-prompt" ref={promptInput} value={prompt} onChange={(event) => setPrompt(event.target.value)}
          rows={3} maxLength={32_000} disabled={busy} />
        <label htmlFor="m4a-chat-files">{vi ? "Tệp đính kèm" : "Attachments"}</label>
        <input id="m4a-chat-files" type="file" multiple accept=".png,.jpg,.jpeg,.webp,.mp4,.txt,.md,.csv,.json,.pdf"
          disabled={uploading || busy || files.length >= 10}
          onChange={(event) => { void addFiles(event.target.files); event.currentTarget.value = ""; }} />
        {uploading && <p role="status">{vi ? "Đang tải tệp…" : "Uploading…"}</p>}
        {files.length > 0 && <ul className="m4a-attachments">{files.map((file) => (
          <li key={file.id}>
            <button type="button" className="btn-ghost" disabled={busy || uploading}
              aria-label={(vi ? "Gỡ " : "Remove ") + file.name}
              onClick={() => setFiles((current) => current.filter((item) => item.id !== file.id))}>
              {file.name} ×
            </button>
          </li>
        ))}</ul>}
        <ErrorMsg text={actionError} />
        <button type="submit" className="btn" disabled={!prompt.trim() || loading || Boolean(loadError) || pending || busy || uploading}>
          {vi ? "Gửi" : "Send"}
        </button>
      </form>
    </section>
  );
}
