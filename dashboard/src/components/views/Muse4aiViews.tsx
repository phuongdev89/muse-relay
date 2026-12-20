import { useCallback, useEffect, useRef, useState, type DragEvent } from "react";
import { fmtFullTime, fmtTime } from "../../lib/format";
import { mergeAttachmentFiles } from "../../lib/resources";
import { newUuid } from "../../lib/uuid";
import { useLang } from "../../lib/i18n";
import {
  configureMuse4ai,
  createMuse4aiAccount,
  createMuse4aiProxy,
  deleteMuse4aiAccount,
  deleteMuse4aiProxy,
  directAssetUrl,
  listMuse4aiProxies,
  readDirectTurns,
  saveMuse4aiAccountModes,
  sendDirectTurn,
  testMuse4aiProxy,
  updateMuse4aiAccount,
  updateMuse4aiProxy,
  uploadDirectFile,
  type Muse4aiAccount,
  type Muse4aiFile,
  type Muse4aiModes,
  type Muse4aiProxy,
  type Muse4aiSettings,
  type Muse4aiTurn,
} from "../../lib/muse4ai";
import { ArrowDownIcon, BotIcon, DownloadIcon, EditIcon, MessageIcon, PaperclipIcon, RefreshIcon } from "../common/Icons";
import { Composer } from "../chat/Composer";
import { MarkdownBody } from "../chat/MarkdownBody";
import { MessageBubble, UrlPreviews } from "../chat/MessageBubble";
import { MarqueeText } from "../common/MarqueeText";
import type { ActionMode, MessageParams, RelayMessageAction } from "../../types";
import { ErrorMsg, Modal, toast } from "../common/ui";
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

function ProxySelect({ id, value, proxies, disabled, vi, onChange }: {
  id: string;
  value: string;
  proxies: Muse4aiProxy[];
  disabled?: boolean;
  vi: boolean;
  onChange: (value: string) => void;
}) {
  const selectable = proxies.filter((proxy) => !proxy.is_direct && proxy.scheme !== "direct");
  return (
    <select id={id} value={value} disabled={disabled} onChange={(event) => onChange(event.target.value)}>
      <option value="direct">{vi ? "Direct (Không qua proxy)" : "Direct (No proxy)"}</option>
      <option value="random">{vi ? "Ngẫu nhiên (Ưu tiên ít tài khoản nhất)" : "Random (Fewest accounts)"}</option>
      {selectable.map((proxy) => (
        <option key={proxy.id} value={proxy.id}>
          {proxy.label || `${proxy.host}:${proxy.port}`} ({proxy.health})
        </option>
      ))}
    </select>
  );
}

function Muse4aiCreateAccountModal({ proxies, onClose, onCreated }: {
  proxies: Muse4aiProxy[];
  onClose: () => void;
  onCreated: (account: Muse4aiAccount) => void;
}) {
  const { lang, t } = useLang();
  const vi = lang === "vi";
  const [alias, setAlias] = useState("");
  const [mode, setMode] = useState<"browser" | "cookie">("browser");
  const [cookies, setCookies] = useState("");
  const [proxy, setProxy] = useState("direct");
  const [mediaWhenStaffed, setMediaWhenStaffed] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  return (
    <Modal open dismissable={!saving} onClose={() => { if (!saving) onClose(); }} labelledBy="m4a-create-account-title">
      <form className="m4a-modal-form" onSubmit={async (event) => {
        event.preventDefault();
        if (saving) return;
        const cleanAlias = alias.trim();
        if (!cleanAlias) {
          setError(vi ? "Vui lòng nhập tên tài khoản." : "Please enter an account alias.");
          return;
        }
        if (mode === "cookie" && !cookies.trim()) {
          setError(vi ? "Vui lòng nhập cookie." : "Please enter cookies.");
          return;
        }
        setSaving(true);
        setError("");
        const result = await createMuse4aiAccount({
          alias: cleanAlias,
          mode,
          ...(mode === "cookie" ? { cookies: cookies.trim() } : {}),
          proxy,
          media_when_staffed: mediaWhenStaffed,
        });
        setSaving(false);
        if (!result.account || result.error) {
          setError(result.error || t("api.failed"));
          return;
        }
        toast(mode === "browser"
          ? (vi ? "Đã tạo bản nháp trong Muse4AI Desktop để đăng nhập." : "Draft created in Muse4AI Desktop for login.")
          : (vi ? "Đã thêm tài khoản Muse4AI." : "Muse4AI account added."));
        onCreated(result.account);
        onClose();
      }}>
        <h2 id="m4a-create-account-title">{vi ? "Thêm tài khoản Muse4AI" : "Add Muse4AI account"}</h2>
        <label htmlFor="m4a-new-alias">{vi ? "Tên hiển thị (Alias)" : "Alias"}</label>
        <input id="m4a-new-alias" type="text" required value={alias} disabled={saving}
          onChange={(event) => setAlias(event.target.value)} placeholder="Muse Account 1" />
        <label htmlFor="m4a-new-mode">{vi ? "Chế độ thêm" : "Onboarding mode"}</label>
        <select id="m4a-new-mode" value={mode} disabled={saving}
          onChange={(event) => setMode(event.target.value as "browser" | "cookie")}>
          <option value="browser">{vi ? "Trình duyệt (Tạo bản nháp đăng nhập trên M4A Desktop)" : "Browser (Create draft in M4A Desktop)"}</option>
          <option value="cookie">{vi ? "Cookie (Nhập cookie và xác thực ngay)" : "Cookie (Import cookies now)"}</option>
        </select>
        {mode === "cookie" && (
          <>
            <label htmlFor="m4a-new-cookies">Cookies</label>
            <textarea id="m4a-new-cookies" rows={4} required value={cookies} disabled={saving}
              onChange={(event) => setCookies(event.target.value)}
              placeholder={vi ? "Dán chuỗi cookie hoặc JSON…" : "Paste cookie header or JSON…"} />
          </>
        )}
        <label htmlFor="m4a-new-proxy">Proxy</label>
        <ProxySelect id="m4a-new-proxy" value={proxy} proxies={proxies} disabled={saving} vi={vi} onChange={setProxy} />
        <label className="m4a-check-row">
          <input type="checkbox" checked={mediaWhenStaffed} disabled={saving}
            onChange={(event) => setMediaWhenStaffed(event.target.checked)} />
          <span>{vi ? "Vẫn dùng để tạo ảnh/video khi gắn nhân viên" : "Allow image/video rotation when staffed"}</span>
        </label>
        <ErrorMsg text={error} />
        <div className="actions">
          <button type="submit" className="btn" disabled={saving}>{saving ? t("common.saving") : (vi ? "Thêm tài khoản" : "Add account")}</button>
          <button type="button" className="btn-ghost" disabled={saving} onClick={onClose}>{t("common.cancel")}</button>
        </div>
      </form>
    </Modal>
  );
}

function Muse4aiProxiesModal({ proxies, onClose, onChanged }: {
  proxies: Muse4aiProxy[];
  onClose: () => void;
  onChanged: (proxies: Muse4aiProxy[]) => void;
}) {
  const { lang, t } = useLang();
  const vi = lang === "vi";
  const [items, setItems] = useState<Muse4aiProxy[]>(proxies);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [scheme, setScheme] = useState<"http" | "https" | "socks5">("http");
  const [host, setHost] = useState("");
  const [port, setPort] = useState("8080");
  const [label, setLabel] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [clearAuth, setClearAuth] = useState(false);
  const [busy, setBusy] = useState(false);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [error, setError] = useState("");

  useEffect(() => { setItems(proxies); }, [proxies]);

  function resetForm() {
    setEditingId(null);
    setScheme("http");
    setHost("");
    setPort("8080");
    setLabel("");
    setUsername("");
    setPassword("");
    setClearAuth(false);
    setError("");
  }

  function startEdit(proxy: Muse4aiProxy) {
    setEditingId(proxy.id);
    setScheme(proxy.scheme === "direct" ? "http" : proxy.scheme);
    setHost(proxy.host);
    setPort(String(proxy.port));
    setLabel(proxy.label);
    setUsername("");
    setPassword("");
    setClearAuth(false);
    setError("");
  }

  async function refreshList() {
    const res = await listMuse4aiProxies();
    if (!res.error) {
      setItems(res.proxies);
      onChanged(res.proxies);
    }
  }

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (busy) return;
    const cleanHost = host.trim();
    const numericPort = Number(port);
    if (!cleanHost || !Number.isInteger(numericPort) || numericPort < 1 || numericPort > 65535) {
      setError(vi ? "Host hoặc port không hợp lệ (1–65535)." : "Invalid host or port (1–65535).");
      return;
    }
    setBusy(true);
    setError("");
    const result = editingId
      ? await updateMuse4aiProxy(editingId, {
        scheme,
        host: cleanHost,
        port: numericPort,
        label: label.trim(),
        ...(username ? { username } : {}),
        ...(password ? { password } : {}),
        ...(clearAuth ? { clear_auth: true } : {}),
      })
      : await createMuse4aiProxy({
        scheme,
        host: cleanHost,
        port: numericPort,
        ...(label.trim() ? { label: label.trim() } : {}),
        ...(username ? { username } : {}),
        ...(password ? { password } : {}),
      });
    setBusy(false);
    if (!result.proxy || result.error) {
      setError(result.error || t("api.failed"));
      return;
    }
    toast(editingId
      ? (vi ? "Đã cập nhật proxy." : "Proxy updated.")
      : (vi ? "Đã thêm proxy." : "Proxy added."));
    resetForm();
    await refreshList();
  }

  async function handleTest(proxyId: string) {
    if (testingId || busy) return;
    setTestingId(proxyId);
    setError("");
    const result = await testMuse4aiProxy(proxyId);
    setTestingId(null);
    if (!result.proxy || result.error) {
      setError(result.error || t("api.failed"));
      return;
    }
    const next = items.map((item) => item.id === result.proxy!.id ? result.proxy! : item);
    setItems(next);
    onChanged(next);
    if (result.proxy.health === "failed") {
      const msg = result.proxy.last_error || (vi ? "Kiểm tra proxy thất bại." : "Proxy test failed.");
      setError(msg);
      toast(msg);
    } else {
      toast(vi ? "Proxy hoạt động bình thường." : "Proxy is healthy.");
    }
  }

  async function handleDelete(proxyId: string) {
    if (busy || testingId) return;
    setBusy(true);
    setError("");
    const result = await deleteMuse4aiProxy(proxyId);
    setBusy(false);
    if (result.error) {
      setError(result.error);
      return;
    }
    if (editingId === proxyId) resetForm();
    toast(vi ? "Đã xóa proxy." : "Proxy deleted.");
    await refreshList();
  }

  const visibleProxies = items.filter((item) => !item.is_direct && item.scheme !== "direct");

  return (
    <Modal open dismissable={!busy && !testingId} onClose={() => { if (!busy && !testingId) onClose(); }} labelledBy="m4a-proxies-title">
      <div className="m4a-proxies-modal">
        <h2 id="m4a-proxies-title">{vi ? "Quản lý Proxy Muse4AI" : "Manage Muse4AI Proxies"}</h2>
        <form className="m4a-proxy-form" onSubmit={handleSubmit}>
          <div className="m4a-proxy-grid">
            <div>
              <label htmlFor="m4a-px-scheme">{vi ? "Giao thức" : "Scheme"}</label>
              <select id="m4a-px-scheme" value={scheme} disabled={busy}
                onChange={(event) => setScheme(event.target.value as "http" | "https" | "socks5")}>
                <option value="http">HTTP</option>
                <option value="https">HTTPS</option>
                <option value="socks5">SOCKS5</option>
              </select>
            </div>
            <div>
              <label htmlFor="m4a-px-host">Host</label>
              <input id="m4a-px-host" type="text" required value={host} disabled={busy}
                onChange={(event) => setHost(event.target.value)} placeholder="127.0.0.1" />
            </div>
            <div>
              <label htmlFor="m4a-px-port">Port</label>
              <input id="m4a-px-port" type="number" min={1} max={65535} required value={port} disabled={busy}
                onChange={(event) => setPort(event.target.value)} />
            </div>
            <div>
              <label htmlFor="m4a-px-label">{vi ? "Nhãn" : "Label"}</label>
              <input id="m4a-px-label" type="text" value={label} disabled={busy}
                onChange={(event) => setLabel(event.target.value)} placeholder="US-1" />
            </div>
            <div>
              <label htmlFor="m4a-px-user">{vi ? "Username (tùy chọn)" : "Username (optional)"}</label>
              <input id="m4a-px-user" type="text" value={username} disabled={busy || clearAuth} autoComplete="off"
                onChange={(event) => setUsername(event.target.value)} />
            </div>
            <div>
              <label htmlFor="m4a-px-pass">{vi ? "Password (tùy chọn)" : "Password (optional)"}</label>
              <input id="m4a-px-pass" type="password" value={password} disabled={busy || clearAuth} autoComplete="new-password"
                onChange={(event) => setPassword(event.target.value)} />
            </div>
          </div>
          {editingId && (
            <label className="m4a-check-row">
              <input type="checkbox" checked={clearAuth} disabled={busy}
                onChange={(event) => setClearAuth(event.target.checked)} />
              <span>{vi ? "Xóa thông tin đăng nhập proxy hiện có" : "Clear saved proxy credentials"}</span>
            </label>
          )}
          <div className="actions">
            <button type="submit" className="btn btn-sm" disabled={busy}>
              {editingId ? (vi ? "Cập nhật proxy" : "Update proxy") : (vi ? "Thêm proxy" : "Add proxy")}
            </button>
            {editingId && (
              <button type="button" className="btn-ghost btn-sm" disabled={busy} onClick={resetForm}>
                {vi ? "Hủy sửa" : "Cancel edit"}
              </button>
            )}
          </div>
        </form>
        <ErrorMsg text={error} />
        <div className="m4a-proxy-list">
          {visibleProxies.length === 0 ? (
            <p className="m4a-empty">{vi ? "Chưa có proxy nào." : "No proxies configured."}</p>
          ) : visibleProxies.map((proxy) => (
            <div key={proxy.id} className="m4a-proxy-row">
              <div className="m4a-proxy-info">
                <strong>{proxy.label || `${proxy.host}:${proxy.port}`}</strong>
                <span className="m4a-proxy-meta">
                  {proxy.scheme}://{proxy.host}:{proxy.port}
                  {proxy.has_auth ? (vi ? " · Có auth" : " · Auth") : ""}
                  {` · ${proxy.account_count} ${vi ? "tài khoản" : "accounts"}`}
                </span>
                <span className={`m4a-proxy-health health-${proxy.health}`}>
                  {proxy.health}
                  {proxy.exit_ip_masked ? ` · ${proxy.exit_ip_masked}` : ""}
                  {proxy.country ? ` (${proxy.country})` : ""}
                  {typeof proxy.latency_ms === "number" ? ` · ${proxy.latency_ms}ms` : ""}
                  {proxy.health === "failed" && proxy.last_error ? ` — ${proxy.last_error}` : ""}
                </span>
              </div>
              <div className="m4a-proxy-actions">
                <button type="button" className="btn-ghost btn-sm" disabled={Boolean(testingId) || busy}
                  onClick={() => void handleTest(proxy.id)}>
                  {testingId === proxy.id ? (vi ? "Đang thử…" : "Testing…") : (vi ? "Kiểm tra" : "Test")}
                </button>
                <button type="button" className="btn-ghost btn-sm" disabled={Boolean(testingId) || busy}
                  onClick={() => startEdit(proxy)}>
                  {t("common.edit")}
                </button>
                <button type="button" className="btn-ghost btn-sm" disabled={Boolean(testingId) || busy}
                  onClick={() => void handleDelete(proxy.id)}>
                  {vi ? "Xóa" : "Delete"}
                </button>
              </div>
            </div>
          ))}
        </div>
        <div className="actions">
          <button type="button" className="btn-ghost" disabled={busy || Boolean(testingId)} onClick={onClose}>
            {vi ? "Đóng" : "Close"}
          </button>
        </div>
      </div>
    </Modal>
  );
}

function Muse4aiAccountModesModal({ account, proxies, onClose, onSaved, onDeleted }: {
  account: Muse4aiAccount;
  proxies: Muse4aiProxy[];
  onClose: () => void;
  onSaved: (account: Muse4aiAccount) => void;
  onDeleted?: (accountId: string) => void;
}) {
  const { lang, t } = useLang();
  const vi = lang === "vi";
  const initialModes = account.configured_modes ?? { chat: true, image: true, video: true };
  const initialProxy = account.proxy_id || "direct";
  const initialPaused = account.group === "paused";
  const initialMediaWhenStaffed = account.media_when_staffed ?? true;
  const initialMaxConcurrent = account.max_concurrent ?? 3;

  const [modes, setModes] = useState<Muse4aiModes>(initialModes);
  const [alias, setAlias] = useState(account.alias);
  const [proxy, setProxy] = useState(initialProxy);
  const [paused, setPaused] = useState(initialPaused);
  const [mediaWhenStaffed, setMediaWhenStaffed] = useState(initialMediaWhenStaffed);
  const [maxConcurrent, setMaxConcurrent] = useState(String(initialMaxConcurrent));
  const [forceDelete, setForceDelete] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const modeLabels = {
    chat: t("composer.tabChat"),
    image: t("composer.tabImage"),
    video: t("composer.tabVideo"),
  };

  return (
    <Modal open dismissable={!saving} onClose={() => { if (!saving) onClose(); }} labelledBy="m4a-account-modes-title">
      <form className="m4a-modal-form" onSubmit={async (event) => {
        event.preventDefault();
        if (saving) return;
        const cleanAlias = alias.trim();
        if (!cleanAlias) {
          setError(vi ? "Tên tài khoản không được để trống." : "Account alias cannot be empty.");
          return;
        }
        const parsedConcurrent = Number(maxConcurrent);
        if (!Number.isInteger(parsedConcurrent) || parsedConcurrent < 1) {
          setError(vi ? "Số tác vụ đồng thời phải là số nguyên dương." : "Max concurrent must be a positive integer.");
          return;
        }
        const modesChanged =
          modes.chat !== initialModes.chat ||
          modes.image !== initialModes.image ||
          modes.video !== initialModes.video;
        const accountChanged =
          cleanAlias !== account.alias ||
          proxy !== initialProxy ||
          paused !== initialPaused ||
          mediaWhenStaffed !== initialMediaWhenStaffed ||
          parsedConcurrent !== initialMaxConcurrent;

        setSaving(true);
        setError("");
        let latestAccount = account;

        if (accountChanged) {
          const updated = await updateMuse4aiAccount(account.id, {
            alias: cleanAlias,
            proxy,
            paused,
            media_when_staffed: mediaWhenStaffed,
            max_concurrent: parsedConcurrent,
          });
          if (!updated.account || updated.error) {
            setSaving(false);
            setError(updated.error || t("api.failed"));
            return;
          }
          latestAccount = updated.account;
        }

        if (modesChanged) {
          const result = await saveMuse4aiAccountModes(account.id, modes);
          if (!result.account || result.error) {
            setSaving(false);
            if (accountChanged) onSaved(latestAccount);
            setError(result.error || t("api.failed"));
            return;
          }
          latestAccount = result.account;
        }

        setSaving(false);
        onSaved(latestAccount);
        onClose();
      }}>
        <h2 id="m4a-account-modes-title">{t("m4a.editAccount", { name: account.alias })}</h2>
        <fieldset className="m4a-account-modes">
          <legend>{t("m4a.directModes")}</legend>
          {(["chat", "image", "video"] as const).map((mode) => (
            <label key={mode}>
              <input type="checkbox" checked={modes[mode]} disabled={saving}
                onChange={(event) => setModes({ ...modes, [mode]: event.target.checked })} />
              <span>{modeLabels[mode]}</span>
              {account.supported_modes?.[mode] === false && <small>{t("m4a.modeUnavailable")}</small>}
            </label>
          ))}
        </fieldset>
        <label htmlFor="m4a-edit-alias">{vi ? "Tên hiển thị (Alias)" : "Alias"}</label>
        <input id="m4a-edit-alias" type="text" required value={alias} disabled={saving}
          onChange={(event) => setAlias(event.target.value)} />
        <label htmlFor="m4a-edit-proxy">Proxy</label>
        <ProxySelect id="m4a-edit-proxy" value={proxy} proxies={proxies} disabled={saving} vi={vi} onChange={setProxy} />
        <label htmlFor="m4a-edit-concurrent">{vi ? "Số tác vụ đồng thời tối đa" : "Max concurrent"}</label>
        <input id="m4a-edit-concurrent" type="number" min={1} max={20} required value={maxConcurrent} disabled={saving}
          onChange={(event) => setMaxConcurrent(event.target.value)} />
        <label className="m4a-check-row">
          <input type="checkbox" checked={paused} disabled={saving}
            onChange={(event) => setPaused(event.target.checked)} />
          <span>{vi ? "Tạm dừng tài khoản" : "Pause account"}</span>
        </label>
        <label className="m4a-check-row">
          <input type="checkbox" checked={mediaWhenStaffed} disabled={saving}
            onChange={(event) => setMediaWhenStaffed(event.target.checked)} />
          <span>{vi ? "Vẫn dùng để tạo ảnh/video khi gắn nhân viên" : "Allow image/video rotation when staffed"}</span>
        </label>
        {onDeleted && (
          <div className="m4a-delete-box">
            {!confirmDelete ? (
              <button type="button" className="btn-ghost btn-sm m4a-danger-btn" disabled={saving}
                onClick={() => setConfirmDelete(true)}>
                {vi ? "Xóa tài khoản" : "Delete account"}
              </button>
            ) : (
              <>
                <label className="m4a-check-row">
                  <input type="checkbox" checked={forceDelete} disabled={saving}
                    onChange={(event) => setForceDelete(event.target.checked)} />
                  <span>{vi ? "Buộc xóa (force) nếu đang gắn/bận" : "Force delete if busy or staffed"}</span>
                </label>
                <div className="actions">
                  <button type="button" className="btn btn-sm m4a-danger-btn" disabled={saving} onClick={async () => {
                    if (saving) return;
                    setSaving(true);
                    setError("");
                    const result = await deleteMuse4aiAccount(account.id, forceDelete);
                    setSaving(false);
                    if (result.error) {
                      setError(result.error);
                      return;
                    }
                    toast(vi ? "Đã xóa tài khoản." : "Account deleted.");
                    onDeleted(account.id);
                    onClose();
                  }}>
                    {vi ? "Xác nhận xóa" : "Confirm delete"}
                  </button>
                  <button type="button" className="btn-ghost btn-sm" disabled={saving}
                    onClick={() => setConfirmDelete(false)}>
                    {t("common.cancel")}
                  </button>
                </div>
              </>
            )}
          </div>
        )}
        <ErrorMsg text={error} />
        <div className="actions">
          <button type="submit" className="btn" disabled={saving}>{t(saving ? "common.saving" : "common.save")}</button>
          <button type="button" className="btn-ghost" disabled={saving} onClick={onClose}>{t("common.cancel")}</button>
        </div>
      </form>
    </Modal>
  );
}

export function Muse4aiAccountsView({ accounts, error, loading, onOpen, onRefresh, onAccountSaved, onAccountCreated, onAccountDeleted, viewMode, query = "" }: {
  accounts: Muse4aiAccount[];
  error: string;
  loading: boolean;
  onOpen: (id: string) => void;
  onRefresh?: () => void;
  onAccountSaved?: (account: Muse4aiAccount) => void;
  onAccountCreated?: (account: Muse4aiAccount) => void;
  onAccountDeleted?: (id: string) => void;
  viewMode?: "cards" | "table";
  query?: string;
}) {
  const { lang, t } = useLang();
  const vi = lang === "vi";
  const [localView, setView] = useState<"cards" | "table">("cards");
  const [accountToEdit, setAccountToEdit] = useState<Muse4aiAccount | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [proxiesOpen, setProxiesOpen] = useState(false);
  const [proxies, setProxies] = useState<Muse4aiProxy[]>([]);
  const canManage = Boolean(onAccountSaved);

  const loadProxies = useCallback(async () => {
    if (!canManage) return;
    const res = await listMuse4aiProxies();
    if (!res.error) setProxies(res.proxies);
  }, [canManage]);

  useEffect(() => {
    if (canManage) void loadProxies();
  }, [canManage, loadProxies]);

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
    const proxyText = account.proxy_label || (account.is_direct ? "Direct" : null);
    return [account.employee?.name, account.quota?.plan, proxyText].filter(Boolean).join(" · ");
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

  function accountActions(account: Muse4aiAccount) {
    return (
      <>
        {chatButton(account)}
        {onAccountSaved && (
          <button type="button" className="btn-ghost btn-sm m4a-with-icon"
            aria-label={t("m4a.editAccount", { name: account.alias })}
            onClick={() => setAccountToEdit(account)}>
            <EditIcon size={13} />{t("common.edit")}
          </button>
        )}
      </>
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
          {canManage && (
            <>
              <button type="button" className="btn-ghost btn-sm" onClick={() => { void loadProxies(); setProxiesOpen(true); }}>
                {vi ? "Quản lý Proxy" : "Proxies"}
              </button>
              <button type="button" className="btn btn-sm" onClick={() => { void loadProxies(); setCreateOpen(true); }}>
                {vi ? "+ Thêm tài khoản" : "+ Add account"}
              </button>
            </>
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
              <div className="agent-card-actions"><div className="agent-card-actions-row">{accountActions(account)}</div></div>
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
                <td>{accountActions(account)}</td>
              </tr>
            ))}</tbody>
          </table>
        </div>
      ))}
      {accountToEdit && onAccountSaved && (
        <Muse4aiAccountModesModal
          account={accountToEdit}
          proxies={proxies}
          onClose={() => setAccountToEdit(null)}
          onSaved={onAccountSaved}
          onDeleted={onAccountDeleted}
        />
      )}
      {createOpen && (
        <Muse4aiCreateAccountModal
          proxies={proxies}
          onClose={() => setCreateOpen(false)}
          onCreated={(created) => {
            onAccountCreated?.(created);
            void loadProxies();
          }}
        />
      )}
      {proxiesOpen && (
        <Muse4aiProxiesModal
          proxies={proxies}
          onClose={() => setProxiesOpen(false)}
          onChanged={(next) => {
            setProxies(next);
            onRefresh?.();
          }}
        />
      )}
    </section>
  );
}

const DIRECT_MODES: ActionMode[] = ["chat", "image", "video"];
const DIRECT_ATTACHMENT_LIMITS = {
  count: 10,
  megabytes: 20,
  accept: ".png,.jpg,.jpeg,.webp,.mp4,.txt,.md,.csv,.json,.pdf",
};

const TERMINAL_TURN_STATUSES = new Set(["done", "succeeded", "failed", "cancelled"]);

export function Muse4aiDirectView({ account }: { account: Muse4aiAccount }) {
  const { lang, t } = useLang();
  const vi = lang === "vi";
  const [turns, setTurns] = useState<Muse4aiTurn[]>([]);
  const [loadError, setLoadError] = useState("");
  const [loading, setLoading] = useState(true);
  const lastSend = useRef<{ fingerprint: string; id: string } | null>(null);
  const referenceIds = useRef(new WeakMap<File, Muse4aiFile>());
  const [attachedFiles, setAttachedFiles] = useState<File[]>([]);
  const [sending, setSending] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const [isNearBottom, setIsNearBottom] = useState(true);
  const transcript = useRef<HTMLDivElement>(null);
  const nearBottom = useRef(true);
  const dragDepth = useRef(0);
  const refreshVersion = useRef(0);

  const refresh = useCallback(async () => {
    const version = ++refreshVersion.current;
    const result = await readDirectTurns(account.id);
    if (version !== refreshVersion.current) return;
    setLoadError(result.error ?? "");
    setLoading(false);
    if (!result.error) setTurns(result.turns);
  }, [account.id]);

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => { if (!document.hidden) void refresh(); }, 4_000);
    return () => window.clearInterval(timer);
  }, [refresh]);

  const allowedModes = account.modes
    ? DIRECT_MODES.filter((mode) => account.modes?.[mode])
    : ["chat" as const];

  async function send(action: RelayMessageAction, params: MessageParams, files: File[]) {
    if ((action !== "chat" && action !== "image" && action !== "video") || !allowedModes.includes(action)) {
      throw new Error(vi ? "Chế độ này chưa được bật cho tài khoản." : "This mode is disabled for this account.");
    }
    setSending(true);
    try {
      const text = params.prompt?.trim() ?? "";
      const attachments: Muse4aiFile[] = [];
      for (const file of files) {
        let reference = referenceIds.current.get(file);
        if (!reference) {
          const result = await uploadDirectFile(account.id, file);
          if (!result.file) throw new Error(t("res.uploadErr", { name: file.name, err: result.error ?? "invalid_reference" }));
          reference = result.file;
          referenceIds.current.set(file, reference);
        }
        attachments.push(reference);
      }
      const fingerprint = JSON.stringify([action, text, attachments.map((file) => file.id)]);
      if (lastSend.current?.fingerprint !== fingerprint) {
        lastSend.current = { fingerprint, id: newUuid() };
      }
      const result = await sendDirectTurn(account.id, text, lastSend.current.id, attachments, action);
      if (result.error) throw new Error(result.error);
      lastSend.current = null;
      scrollToBottom();
      await refresh();
    } finally {
      setSending(false);
    }
  }

  const scrollToBottom = useCallback((smooth = false) => {
    const el = transcript.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: smooth ? "smooth" : "auto" });
    nearBottom.current = true;
    setIsNearBottom(true);
  }, []);

  const latestTurn = turns.at(-1);
  const latestUpdate = [latestTurn?.id, latestTurn?.status].join(":");
  useEffect(() => {
    if (nearBottom.current) scrollToBottom();
  }, [latestUpdate, scrollToBottom]);

  const pending = turns.some((turn) => !TERMINAL_TURN_STATUSES.has(turn.status));
  const disabled = loading || Boolean(loadError) || pending || sending || allowedModes.length === 0;

  function isFileDrag(event: DragEvent<HTMLElement>) {
    return Array.from(event.dataTransfer.types).includes("Files");
  }

  function handleDrop(event: DragEvent<HTMLElement>) {
    if (!isFileDrag(event)) return;
    event.preventDefault();
    dragDepth.current = 0;
    setIsDragging(false);
    if (disabled) return;
    const { files, rejectedLarge, overflowCount } = mergeAttachmentFiles(
      attachedFiles, Array.from(event.dataTransfer.files),
      DIRECT_ATTACHMENT_LIMITS.count, DIRECT_ATTACHMENT_LIMITS.megabytes * 1024 * 1024,
    );
    setAttachedFiles(files);
    if (rejectedLarge.length) {
      const { name } = rejectedLarge[0];
      const { megabytes } = DIRECT_ATTACHMENT_LIMITS;
      toast(vi ? `Tệp "${name}" phải có dung lượng từ 1 byte đến ${megabytes} MB.`
        : `"${name}" must be between 1 byte and ${megabytes} MB.`);
    } else if (overflowCount) {
      toast(t("composer.maxFilesErr", { max: DIRECT_ATTACHMENT_LIMITS.count }));
    }
  }

  return (
    <section
      className="room-pane fade"
      aria-label={t("museRoom.aria", { name: account.alias })}
      onDragEnter={(event) => {
        if (!isFileDrag(event)) return;
        event.preventDefault();
        if (disabled) return;
        dragDepth.current++;
        setIsDragging(true);
      }}
      onDragOver={(event) => {
        if (!isFileDrag(event)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = disabled ? "none" : "copy";
      }}
      onDragLeave={() => {
        if (dragDepth.current > 0) dragDepth.current--;
        if (dragDepth.current === 0) setIsDragging(false);
      }}
      onDrop={handleDrop}
    >
      {isDragging && !disabled && (
        <div className="drop-overlay" aria-hidden="true">
          <div className="drop-overlay-card">
            <PaperclipIcon size={24} />
            <strong>{t("res.dropTitle")}</strong>
            <span>{t("res.dropSub")}</span>
          </div>
        </div>
      )}
      <header className="pane-head">
        <div className="pane-title-group">
          <div className="pane-title-row">
            <h2 title={account.alias}><MarqueeText text={account.alias} /></h2>
            <AccountStatus account={account} vi={vi} />
          </div>
          {loadError && <span className="sub" role="alert">{t("museRoom.loadErr", { err: loadError })}</span>}
        </div>
        <span className="grow" />
        <div className="pane-actions">
          <button type="button" className="btn-ghost btn-icon-only" onClick={() => void refresh()}
            title={t("common.refresh")} aria-label={t("common.refresh")}>
            <RefreshIcon size={14} />
          </button>
        </div>
      </header>
      <div className="thread-wrap">
        <div className="thread" ref={transcript} aria-live="polite" onScroll={() => {
          const el = transcript.current;
          if (!el) return;
          const near = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
          nearBottom.current = near;
          setIsNearBottom(near);
        }}>
          <div className="thread-content">
            {loading && (
              <div className="thread-skeleton" aria-label={t("museRoom.loadingAria")}>
                <div className="skel-bubble owner" />
                <div className="skel-bubble muse" />
                <div className="skel-bubble owner short" />
                <div className="skel-bubble muse wide" />
              </div>
            )}
            {!loading && !loadError && turns.length === 0 && (
              <div className="thread-empty">{t("museRoom.empty", { name: account.alias })}</div>
            )}
            {turns.map((turn) => {
              const processing = !TERMINAL_TURN_STATUSES.has(turn.status);
              const failed = turn.status === "failed" || turn.status === "cancelled";
              const files = turn.files ?? [];
              return (
                <div className="exchange" key={turn.id}>
                  <MessageBubble side="owner" state={failed ? "failed" : processing ? "pending" : "done"}
                    failed={failed} timeLabel={fmtTime(turn.created_at, lang)}
                    timeTitle={fmtFullTime(turn.created_at, lang)} timeIso={turn.created_at}
                    copyValue={turn.prompt} footer={turn.kind === "image"
                      ? t("composer.tabImage") : turn.kind === "video" ? t("composer.tabVideo") : undefined}>
                    <div className="body">{turn.prompt}</div>
                  </MessageBubble>
                  {(turn.text || files.length > 0 || turn.error || processing) && (
                    <MessageBubble side="muse" who={account.alias}
                      state={failed ? "failed" : processing ? "processing" : "done"}
                      failed={failed} copyValue={turn.text || undefined}>
                      {turn.text && <><MarkdownBody text={turn.text} /><UrlPreviews text={turn.text} /></>}
                      {files.map((file) => (
                        <a className="m4a-file-link m4a-with-icon" key={file.id} href={directAssetUrl(account.id, file.id)}>
                          <DownloadIcon />{file.name}
                        </a>
                      ))}
                      {turn.error === "m4a_needs_review" ? (
                        <div className="statusline" role="status">
                          {vi ? "Cần kiểm tra trong Muse4AI." : "Review in Muse4AI."}
                        </div>
                      ) : (
                        <>
                          {turn.error && <div className="statusline err">{turn.error}</div>}
                          {processing && (
                            <div className="body typing-dots" role="status"
                              aria-label={t("museRoom.typingAria", { name: account.alias })}>
                              <span /><span /><span />
                            </div>
                          )}
                        </>
                      )}
                    </MessageBubble>
                  )}
                </div>
              );
            })}
          </div>
        </div>
        {!isNearBottom && turns.length > 0 && (
          <button type="button" className="scroll-bottom-btn" onClick={() => scrollToBottom(true)}
            aria-label={t("museRoom.scrollBottomAria")}>
            <ArrowDownIcon size={14} /><span>{t("museRoom.scrollBottom")}</span>
          </button>
        )}
      </div>
      <Composer
        placeholder={t("museRoom.composerPlaceholder", { name: account.alias })}
        onSend={send}
        allowedModes={allowedModes}
        hideOptions
        hideThreadInput
        allowAttachments
        files={attachedFiles}
        onFilesChange={setAttachedFiles}
        maxPromptLength={32_000}
        mediaMaxPromptLength={4_000}
        attachmentLimits={DIRECT_ATTACHMENT_LIMITS}
        waitForSend
        disabled={disabled}
        disabledBanner={allowedModes.length === 0 && (
          <div className="composer-lock-banner" role="status">
            <span className="composer-lock-text">
              {vi ? "Tài khoản này chưa bật chế độ nào." : "This account has no enabled modes."}
            </span>
          </div>
        )}
      />
    </section>
  );
}
