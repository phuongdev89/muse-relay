import { museDisplayName } from "../../lib/museDisplayName";
import { useCallback, useEffect, useRef, useState, type DragEvent } from "react";
import { fmtFullTime, fmtTime } from "../../lib/format";
import { directResourcePath, mergeAttachmentFiles } from "../../lib/resources";
import { newUuid } from "../../lib/uuid";
import { useLang } from "../../lib/i18n";
import {
  createMuse4aiAccount,
  createMuse4aiEmployee,
  createMuse4aiProxy,
  deleteMuse4aiAccount,
  deleteMuse4aiEmployee,
  deleteMuse4aiProxy,
  detachMuse4aiEmployeeAccount,
  listMuse4aiEmployees,
  listMuse4aiProxies,
  readDirectTurns,
  refreshMuse4aiAccountQuota,
  saveMuse4aiAccountModes,
  sendDirectTurn,
  setMuse4aiEmployeeAccount,
  syncMuse4aiEmployee,
  testMuse4aiProxy,
  updateMuse4aiAccount,
  updateMuse4aiEmployee,
  updateMuse4aiProxy,
  uploadDirectFile,
  type Muse4aiAccount,
  type Muse4aiEmployee,
  type Muse4aiFile,
  type Muse4aiModes,
  type Muse4aiProxy,
  type Muse4aiTurn,
} from "../../lib/muse4ai";
import { ActivityIcon, ArrowDownIcon, EditIcon, LinkIcon, LockIcon, MessageIcon, PaperclipIcon, PlusIcon, RefreshIcon, SearchIcon, SlidersIcon, TrashIcon, UsersIcon, XIcon } from "../common/Icons";
import { Muse4aiAvatar } from "../common/Muse4aiAvatar";
import { Composer } from "../chat/Composer";
import { MarkdownBody } from "../chat/MarkdownBody";
import { MessageBubble, ResourceCards, UrlPreviews } from "../chat/MessageBubble";
import { MarqueeText } from "../common/MarqueeText";
import type { ActionMode, MessageParams, RelayMessageAction } from "../../types";
import { ErrorMsg, Modal, toast } from "../common/ui";
import "./Muse4aiViews.css";

const ACCOUNT_LABELS: Record<string, [string, string]> = {
  ready: ["Sẵn sàng", "Ready"],
  busy: ["Đang bận", "Busy"],
  waiting: ["Đang chờ", "Waiting"],
  needs_user: ["Cần kiểm tra", "Needs attention"],
  paused: ["Tạm dừng", "Paused"],
};

function AccountAvatar({ alias, avatar }: { alias: string; avatar?: number | null }) {
  return <Muse4aiAvatar alias={alias} avatar={avatar} />;
}

function AccountRoute({ account, now, vi }: { account: Muse4aiAccount; now: number; vi: boolean }) {
  const activeAt = account.last_active_at;
  const elapsed = typeof activeAt === "number" && Number.isFinite(activeAt) && activeAt > 0
    ? Math.floor(Math.max(0, now - activeAt) / 1000)
    : null;
  const timer = elapsed === null ? null : [
    Math.floor(elapsed / 3600),
    Math.floor(elapsed / 60) % 60,
    elapsed % 60,
  ].map((value) => String(value).padStart(2, "0")).join(":");
  const proxy = account.is_direct ? "Direct" : account.proxy_label ||
    (account.proxy_id ? (vi ? "Đã gán proxy" : "Proxy assigned") : (vi ? "Chưa gán proxy" : "No proxy"));

  return (
    <div className="m4a-agent-route">
      <span className="m4a-agent-proxy" data-assigned={Boolean(account.proxy_id || account.is_direct)} title={proxy}>
        <LinkIcon size={12} />
        <span>{proxy}</span>
      </span>
      {timer && (
        <span className="m4a-agent-clock" title={new Date(activeAt ?? 0).toLocaleString()}>
          <span>{vi ? "Hoạt động trước" : "Last active"}</span>
          <span role="timer">{timer}</span>
        </span>
      )}
    </div>
  );
}

function AccountStatus({ account, vi }: { account: Muse4aiAccount; vi: boolean }) {
  return (
    <span className="m4a-status" data-state={account.group}>
      {ACCOUNT_LABELS[account.group]?.[vi ? 0 : 1] ?? account.group}
    </span>
  );
}

function ProxyPicker({ name, value, proxies, disabled, vi, onChange }: {
  name: string;
  value: string;
  proxies: Muse4aiProxy[];
  disabled?: boolean;
  vi: boolean;
  onChange: (value: string) => void;
}) {
  const [search, setSearch] = useState("");
  const selectable = proxies.filter((proxy) => !proxy.is_direct && proxy.scheme !== "direct");
  const q = search.trim().toLowerCase();
  const filtered = q
    ? selectable.filter((item) =>
        [item.label, item.host, String(item.port), item.scheme, item.country, item.region, item.health]
          .some((field) => field?.toLowerCase().includes(q)),
      )
    : selectable;

  return (
    <fieldset className="m4a-radio-group">
      <legend>{vi ? "Chọn Proxy" : "Select Proxy"}</legend>
      <div className="m4a-proxy-quick-row" role="radiogroup" aria-label={vi ? "Chế độ proxy nhanh" : "Quick proxy options"}>
        <label className={`m4a-proxy-quick-pill${value === "direct" ? " is-active" : ""}`}>
          <input type="radio" name={name} value="direct" checked={value === "direct"} disabled={disabled}
            onChange={() => onChange("direct")} />
          <span><strong>Direct</strong> <small>{vi ? "Không proxy" : "No proxy"}</small></span>
        </label>
        <label className={`m4a-proxy-quick-pill${value === "random" ? " is-active" : ""}`}>
          <input type="radio" name={name} value="random" checked={value === "random"} disabled={disabled}
            onChange={() => onChange("random")} />
          <span><strong>{vi ? "Ngẫu nhiên" : "Random"}</strong> <small>{vi ? "Ít tải nhất" : "Least used"}</small></span>
        </label>
      </div>

      {selectable.length > 0 && (
        <div className="m4a-proxy-search-wrap">
          <SearchIcon size={14} className="m4a-proxy-search-icon" />
          <input
            type="search"
            className="m4a-proxy-search-input"
            value={search}
            disabled={disabled}
            onChange={(event) => setSearch(event.target.value)}
            placeholder={vi ? `Tìm trong ${selectable.length} proxy (tên, host, port)…` : `Search ${selectable.length} proxies (label, host, port)…`}
            aria-label={vi ? "Tìm proxy" : "Search proxies"}
          />
          {search && (
            <button type="button" className="m4a-proxy-search-clear" onClick={() => setSearch("")}
              aria-label={vi ? "Xóa tìm kiếm" : "Clear search"}>
              <XIcon size={13} />
            </button>
          )}
        </div>
      )}

      {selectable.length > 0 && (
        <div className="m4a-proxy-radio-list m4a-proxy-radio-compact" role="radiogroup" aria-label="Proxy">
          {filtered.length === 0 ? (
            <p className="m4a-proxy-empty">
              {vi ? "Không tìm thấy proxy phù hợp." : "No matching proxies."}
            </p>
          ) : filtered.map((item) => (
            <label key={item.id} className={`m4a-proxy-radio-item${value === item.id ? " is-active" : ""}`}>
              <input type="radio" name={name} value={item.id} checked={value === item.id} disabled={disabled}
                onChange={() => onChange(item.id)} />
              <span className="m4a-proxy-radio-main">
                <strong>{item.label || `${item.host}:${item.port}`}</strong>
                <small>{item.scheme}://{item.host}:{item.port}</small>
              </span>
              <span className="m4a-proxy-radio-badges">
                <span className="m4a-proxy-count-badge">{item.account_count}</span>
                <span className={`m4a-proxy-health health-${item.health}`}>{item.health}</span>
              </span>
            </label>
          ))}
        </div>
      )}
    </fieldset>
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
      <form className="m4a-modal-form m4a-create-form" onSubmit={async (event) => {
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
          setError(result.error === "muse4ai_selected_proxy_unhealthy"
            ? (vi ? "Proxy đã chọn chưa kết nối được. Kiểm tra lại proxy rồi thử lại."
              : "The selected proxy could not connect. Check the proxy and try again.")
            : result.error || t("api.failed"));
          return;
        }
        toast(mode === "browser"
          ? (vi ? "Đã tạo bản nháp trong Muse4AI Desktop để đăng nhập." : "Draft created in Muse4AI Desktop for login.")
          : (vi ? "Đã thêm tài khoản Muse4AI." : "Muse4AI account added."));
        onCreated(result.account);
        onClose();
      }}>
        <div className="m4a-modal-head">
          <h2 id="m4a-create-account-title">{vi ? "Thêm tài khoản Muse4AI" : "Add Muse4AI account"}</h2>
          <p className="m4a-modal-sub">
            {vi
              ? "Tạo bản nháp trình duyệt trên Desktop hoặc nhập cookie để kích hoạt ngay."
              : "Create a browser draft on M4A Desktop or import cookies to verify immediately."}
          </p>
        </div>

        <div className="m4a-field">
          <label htmlFor="m4a-new-alias">{vi ? "Tên hiển thị (Alias)" : "Alias"}</label>
          <input id="m4a-new-alias" type="text" required value={alias} disabled={saving}
            onChange={(event) => setAlias(event.target.value)} placeholder="Muse Account 1" />
        </div>

        <fieldset className="m4a-radio-group">
          <legend>{vi ? "Chế độ thêm" : "Onboarding mode"}</legend>
          <div className="m4a-seg-switch" role="radiogroup" aria-label={vi ? "Chế độ thêm" : "Onboarding mode"}>
            <label className={`m4a-seg-option${mode === "browser" ? " is-active" : ""}`}>
              <input type="radio" name="m4a-add-mode" value="browser" checked={mode === "browser"} disabled={saving}
                onChange={() => setMode("browser")} />
              <span>{vi ? "Trình duyệt" : "Browser"}</span>
            </label>
            <label className={`m4a-seg-option${mode === "cookie" ? " is-active" : ""}`}>
              <input type="radio" name="m4a-add-mode" value="cookie" checked={mode === "cookie"} disabled={saving}
                onChange={() => setMode("cookie")} />
              <span>Cookies</span>
            </label>
          </div>
          <small className="m4a-paste-hint">
            {mode === "browser"
              ? (vi ? "Tạo bản nháp trên Muse4AI Desktop để đăng nhập thủ công." : "Creates a draft on Muse4AI Desktop for manual login.")
              : (vi ? "Nhập chuỗi Cookie header hoặc JSON export của muse.meta.ai để xác thực ngay." : "Paste Cookie header or JSON export for muse.meta.ai to verify immediately.")}
          </small>
        </fieldset>

        {mode === "cookie" && (
          <div className="m4a-field">
            <label htmlFor="m4a-new-cookies">Cookies</label>
            <textarea id="m4a-new-cookies" rows={3} required value={cookies} disabled={saving}
              onChange={(event) => setCookies(event.target.value)}
              onBlur={() => setCookies((value) => value.trim())}
              placeholder={vi ? "Dán chuỗi name=value; ... hoặc JSON cookie…" : "Paste name=value; ... header or JSON cookies…"} />
          </div>
        )}

        <ProxyPicker name="m4a-new-proxy" value={proxy} proxies={proxies} disabled={saving} vi={vi} onChange={setProxy} />

        <div className="m4a-edit-toggles">
          <label className="m4a-check-row">
            <input type="checkbox" checked={mediaWhenStaffed} disabled={saving}
              onChange={(event) => setMediaWhenStaffed(event.target.checked)} />
            <span>{vi ? "Vẫn dùng để tạo ảnh/video khi gắn nhân viên" : "Allow image/video rotation when staffed"}</span>
          </label>
        </div>
        <ErrorMsg text={error} />
        <div className="m4a-modal-footer">
          <span />
          <div className="actions">
            <button type="button" className="btn-ghost" disabled={saving} onClick={onClose}>{t("common.cancel")}</button>
            <button type="submit" className="btn" disabled={saving}>{saving ? t("common.saving") : (vi ? "Thêm tài khoản" : "Add account")}</button>
          </div>
        </div>
      </form>
    </Modal>
  );
}

interface ParsedProxyString {
  scheme?: "http" | "https" | "socks5";
  host: string;
  port: string;
  username?: string;
  password?: string;
}

function parseProxyPaste(raw: string): ParsedProxyString | null {
  let text = raw.trim();
  if (!text || /\s/.test(text)) return null;

  let scheme: ParsedProxyString["scheme"];
  const schemeMatch = text.match(/^(https?|socks5):\/\/(.+)$/i);
  if (schemeMatch) {
    scheme = schemeMatch[1].toLowerCase() as "http" | "https" | "socks5";
    text = schemeMatch[2];
  }

  const atIndex = text.lastIndexOf("@");
  if (atIndex > 0) {
    const creds = text.slice(0, atIndex);
    const addr = text.slice(atIndex + 1);
    const colonInCreds = creds.indexOf(":");
    const addrMatch = addr.match(/^([^:]+):(\d{1,5})$/);
    if (colonInCreds > 0 && addrMatch) {
      const portNum = Number(addrMatch[2]);
      if (portNum >= 1 && portNum <= 65535) {
        return {
          ...(scheme ? { scheme } : {}),
          host: addrMatch[1],
          port: String(portNum),
          username: creds.slice(0, colonInCreds),
          password: creds.slice(colonInCreds + 1),
        };
      }
    }
  }

  const fourPart = text.match(/^([^:]+):(\d{1,5}):([^:]+):(.+)$/);
  if (fourPart) {
    const portNum = Number(fourPart[2]);
    if (portNum >= 1 && portNum <= 65535) {
      return {
        ...(scheme ? { scheme } : {}),
        host: fourPart[1],
        port: String(portNum),
        username: fourPart[3],
        password: fourPart[4],
      };
    }
  }

  const twoPart = text.match(/^([^:]+):(\d{1,5})$/);
  if (twoPart) {
    const portNum = Number(twoPart[2]);
    if (portNum >= 1 && portNum <= 65535) {
      return {
        ...(scheme ? { scheme } : {}),
        host: twoPart[1],
        port: String(portNum),
      };
    }
  }

  return null;
}

function Muse4aiProxyModal({ proxyToEdit, onClose, onSaved }: {
  proxyToEdit: Muse4aiProxy | null;
  onClose: () => void;
  onSaved: () => Promise<void> | void;
}) {
  const { lang, t } = useLang();
  const vi = lang === "vi";
  const [addMode, setAddMode] = useState<"single" | "bulk">("single");
  const [label, setLabel] = useState(proxyToEdit?.label ?? "");
  const [scheme, setScheme] = useState<"http" | "https" | "socks5">(
    proxyToEdit && proxyToEdit.scheme !== "direct" ? proxyToEdit.scheme : "http",
  );
  const [host, setHost] = useState(proxyToEdit?.host ?? "");
  const [port, setPort] = useState(proxyToEdit ? String(proxyToEdit.port) : "8080");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [clearAuth, setClearAuth] = useState(false);
  const [bulkText, setBulkText] = useState("");
  const [bulkProgress, setBulkProgress] = useState<{ done: number; total: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const bulkLines = bulkText
    .split(/\r?\n/)
    .map((raw, idx) => ({ lineNumber: idx + 1, raw: raw.trim() }))
    .filter((entry) => entry.raw.length > 0)
    .map((entry) => ({ ...entry, parsed: parseProxyPaste(entry.raw) }));
  const validBulk = bulkLines.filter((entry): entry is { lineNumber: number; raw: string; parsed: ParsedProxyString } => Boolean(entry.parsed));
  const invalidBulk = bulkLines.filter((entry) => !entry.parsed);

  function handleFieldPaste(event: React.ClipboardEvent<HTMLInputElement>) {
    const text = event.clipboardData.getData("text");
    const parsed = parseProxyPaste(text);
    if (!parsed) return;
    event.preventDefault();
    if (parsed.scheme) setScheme(parsed.scheme);
    setHost(parsed.host);
    setPort(parsed.port);
    if (parsed.username !== undefined) {
      setUsername(parsed.username);
      setClearAuth(false);
    }
    if (parsed.password !== undefined) {
      setPassword(parsed.password);
      setClearAuth(false);
    }
    toast(vi ? "Đã tự tách thông tin proxy." : "Parsed proxy string.");
  }

  function proxyError(code?: string | null) {
    if (code === "muse4ai_proxy_test_failed") {
      return vi ? "Proxy không qua kiểm tra kết nối." : "The proxy failed its connection test.";
    }
    if (code === "muse4ai_proxy_test_unconfirmed") {
      return vi ? "Chưa xác nhận được kết nối. Kiểm tra danh sách proxy trước khi thử lại."
        : "Connection could not be confirmed. Check the proxy list before retrying.";
    }
    return code || t("api.failed");
  }

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (busy) return;

    if (!proxyToEdit && addMode === "bulk") {
      if (bulkLines.length === 0) {
        setError(vi ? "Vui lòng nhập ít nhất 1 dòng proxy." : "Please enter at least 1 proxy line.");
        return;
      }
      if (invalidBulk.length > 0) {
        setError(vi
          ? `Có ${invalidBulk.length} dòng không đúng định dạng (dòng ${invalidBulk.slice(0, 3).map((i) => i.lineNumber).join(", ")}).`
          : `${invalidBulk.length} invalid line(s) (line ${invalidBulk.slice(0, 3).map((i) => i.lineNumber).join(", ")}).`);
        return;
      }
      setBusy(true);
      setError("");
      setBulkProgress({ done: 0, total: validBulk.length });
      const labelPrefix = label.trim();
      const failedLines: string[] = [];
      const failErrors: string[] = [];
      let addedCount = 0;

      for (let i = 0; i < validBulk.length; i += 1) {
        const { raw, parsed } = validBulk[i];
        const res = await createMuse4aiProxy({
          scheme: parsed.scheme ?? scheme,
          host: parsed.host,
          port: Number(parsed.port),
          ...(labelPrefix ? { label: `${labelPrefix}-${i + 1}` } : {}),
          ...(parsed.username ? { username: parsed.username } : {}),
          ...(parsed.password ? { password: parsed.password } : {}),
        });
        if (res.proxy && !res.error) {
          addedCount += 1;
        } else {
          failedLines.push(raw);
          failErrors.push(`${i + 1}. ${proxyError(res.error)}`);
        }
        setBulkProgress({ done: i + 1, total: validBulk.length });
      }

      setBusy(false);
      setBulkProgress(null);
      if (addedCount > 0) {
        await onSaved();
      }
      if (failedLines.length === 0) {
        toast(vi ? `Đã thêm ${addedCount} proxy.` : `Added ${addedCount} proxies.`);
        onClose();
      } else {
        setBulkText(failedLines.join("\n"));
        setError(vi
          ? `Đã thêm ${addedCount}/${validBulk.length} proxy. Lỗi: ${failErrors.slice(0, 3).join("; ")}`
          : `Added ${addedCount}/${validBulk.length} proxies. Failed: ${failErrors.slice(0, 3).join("; ")}`);
      }
      return;
    }

    const cleanHost = host.trim();
    const numericPort = Number(port);
    if (!cleanHost || !Number.isInteger(numericPort) || numericPort < 1 || numericPort > 65535) {
      setError(vi ? "Host hoặc port không hợp lệ (1–65535)." : "Invalid host or port (1–65535).");
      return;
    }
    setBusy(true);
    setError("");
    const result = proxyToEdit
      ? await updateMuse4aiProxy(proxyToEdit.id, {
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
      setError(proxyError(result.error));
      return;
    }
    toast(proxyToEdit
      ? (vi ? "Đã cập nhật proxy." : "Proxy updated.")
      : (vi ? "Đã thêm proxy." : "Proxy added."));
    await onSaved();
    onClose();
  }

  return (
    <Modal open dismissable={!busy} onClose={() => { if (!busy) onClose(); }} labelledBy="m4a-proxy-modal-title">
      <form className="m4a-modal-form m4a-proxy-vertical-form" onSubmit={handleSubmit}>
        <h2 id="m4a-proxy-modal-title">
          {proxyToEdit ? (vi ? "Sửa proxy" : "Edit proxy") : (vi ? "Thêm proxy mới" : "Add new proxy")}
        </h2>
        {!proxyToEdit && (
          <div className="m4a-seg-switch" role="radiogroup" aria-label={vi ? "Kiểu thêm proxy" : "Proxy add mode"}>
            <label className={`m4a-seg-option${addMode === "single" ? " is-active" : ""}`}>
              <input type="radio" name="m4a-proxy-add-mode" value="single" checked={addMode === "single"} disabled={busy}
                onChange={() => { setAddMode("single"); setError(""); }} />
              <span>{vi ? "Thêm 1 proxy" : "Single"}</span>
            </label>
            <label className={`m4a-seg-option${addMode === "bulk" ? " is-active" : ""}`}>
              <input type="radio" name="m4a-proxy-add-mode" value="bulk" checked={addMode === "bulk"} disabled={busy}
                onChange={() => { setAddMode("bulk"); setError(""); }} />
              <span>{vi ? "Thêm nhiều (từng dòng)" : "Bulk (line by line)"}</span>
            </label>
          </div>
        )}

        {!proxyToEdit && addMode === "bulk" ? (
          <>
            <div className="m4a-edit-row-2">
              <div className="m4a-field">
                <label htmlFor="m4a-px-bulk-label">{vi ? "Tiền tố nhãn (tùy chọn)" : "Label prefix (optional)"}</label>
                <input id="m4a-px-bulk-label" type="text" value={label} disabled={busy}
                  onChange={(event) => setLabel(event.target.value)} placeholder="US (→ US-1, US-2…)" />
              </div>
              <div className="m4a-field">
                <label htmlFor="m4a-px-bulk-scheme">{vi ? "Giao thức mặc định" : "Default scheme"}</label>
                <select id="m4a-px-bulk-scheme" value={scheme} disabled={busy}
                  onChange={(event) => setScheme(event.target.value as "http" | "https" | "socks5")}>
                  <option value="http">HTTP</option>
                  <option value="https">HTTPS</option>
                  <option value="socks5">SOCKS5</option>
                </select>
              </div>
            </div>
            <div className="m4a-field">
              <label htmlFor="m4a-px-bulk-text">{vi ? "Danh sách proxy (mỗi dòng 1 proxy)" : "Proxy list (one per line)"}</label>
              <textarea
                id="m4a-px-bulk-text"
                rows={7}
                value={bulkText}
                disabled={busy}
                onChange={(event) => setBulkText(event.target.value)}
                placeholder={"1.2.3.4:8080:user:pass\nsocks5://user:pass@5.6.7.8:1080\n9.10.11.12:3128"}
              />
              <small className="m4a-paste-hint">
                {bulkLines.length === 0
                  ? (vi ? "Hỗ trợ host:port, host:port:user:pass, user:pass@host:port, hoặc scheme://..." : "Supports host:port, host:port:user:pass, user:pass@host:port, or scheme://...")
                  : (vi
                    ? `Đã nhận diện ${validBulk.length}/${bulkLines.length} dòng hợp lệ${invalidBulk.length ? ` · ${invalidBulk.length} dòng lỗi (dòng ${invalidBulk.slice(0, 3).map((i) => i.lineNumber).join(", ")})` : ""}.`
                    : `Parsed ${validBulk.length}/${bulkLines.length} valid line(s)${invalidBulk.length ? ` · ${invalidBulk.length} invalid (line ${invalidBulk.slice(0, 3).map((i) => i.lineNumber).join(", ")})` : ""}.`)}
              </small>
            </div>
          </>
        ) : (
          <>
            <div className="m4a-field">
              <label htmlFor="m4a-px-label">{vi ? "Nhãn" : "Label"}</label>
              <input id="m4a-px-label" type="text" value={label} disabled={busy}
                onPaste={handleFieldPaste}
                onChange={(event) => setLabel(event.target.value)} placeholder="US-1" />
            </div>
            <div className="m4a-field">
              <label htmlFor="m4a-px-scheme">{vi ? "Giao thức" : "Scheme"}</label>
              <select id="m4a-px-scheme" value={scheme} disabled={busy}
                onChange={(event) => setScheme(event.target.value as "http" | "https" | "socks5")}>
                <option value="http">HTTP</option>
                <option value="https">HTTPS</option>
                <option value="socks5">SOCKS5</option>
              </select>
            </div>
            <div className="m4a-field">
              <label htmlFor="m4a-px-host">Host</label>
              <input id="m4a-px-host" type="text" required value={host} disabled={busy}
                onPaste={handleFieldPaste}
                onChange={(event) => setHost(event.target.value)} placeholder="127.0.0.1" />
            </div>
            <div className="m4a-field">
              <label htmlFor="m4a-px-port">Port</label>
              <input id="m4a-px-port" type="number" min={1} max={65535} required value={port} disabled={busy}
                onPaste={handleFieldPaste}
                onChange={(event) => setPort(event.target.value)} />
            </div>
            <div className="m4a-field">
              <label htmlFor="m4a-px-user">{vi ? "Username (tùy chọn)" : "Username (optional)"}</label>
              <input id="m4a-px-user" type="text" value={username} disabled={busy || clearAuth} autoComplete="off"
                onPaste={handleFieldPaste}
                onChange={(event) => setUsername(event.target.value)} />
            </div>
            <div className="m4a-field">
              <label htmlFor="m4a-px-pass">{vi ? "Password (tùy chọn)" : "Password (optional)"}</label>
              <input id="m4a-px-pass" type="password" value={password} disabled={busy || clearAuth} autoComplete="new-password"
                onPaste={handleFieldPaste}
                onChange={(event) => setPassword(event.target.value)} />
            </div>
            <small className="m4a-paste-hint">
              {vi
                ? "Mẹo: Dán trực tiếp chuỗi host:port:user:pass hoặc user:pass@host:port vào bất kỳ ô nào."
                : "Tip: Paste host:port:user:pass or user:pass@host:port into any field."}
            </small>
            {proxyToEdit && (
              <label className="m4a-check-row">
                <input type="checkbox" checked={clearAuth} disabled={busy}
                  onChange={(event) => setClearAuth(event.target.checked)} />
                <span>{vi ? "Xóa thông tin đăng nhập proxy hiện có" : "Clear saved proxy credentials"}</span>
              </label>
            )}
          </>
        )}
        <ErrorMsg text={error} />
        <div className="m4a-modal-footer">
          <span />
          <div className="actions">
            <button type="button" className="btn-ghost" disabled={busy} onClick={onClose}>
              {t("common.cancel")}
            </button>
            <button type="submit" className="btn" disabled={busy || (addMode === "bulk" && !proxyToEdit && validBulk.length === 0)}>
              {busy
                ? (bulkProgress
                  ? (vi ? `Đang thêm ${bulkProgress.done}/${bulkProgress.total}…` : `Adding ${bulkProgress.done}/${bulkProgress.total}…`)
                  : t("common.saving"))
                : proxyToEdit
                  ? (vi ? "Cập nhật proxy" : "Update proxy")
                  : addMode === "bulk"
                    ? (vi ? `Thêm ${validBulk.length} proxy` : `Add ${validBulk.length} proxies`)
                    : (vi ? "Thêm proxy" : "Add proxy")}
            </button>
          </div>
        </div>
      </form>
    </Modal>
  );
}

export function Muse4aiProxiesView({ ready, refreshTick = 0, createOpen = false, onCloseCreate, onConnect, onChanged }: {
  ready: boolean;
  refreshTick?: number;
  createOpen?: boolean;
  onCloseCreate?: () => void;
  onConnect?: () => void;
  onChanged?: () => void;
}) {
  const { lang, t } = useLang();
  const vi = lang === "vi";
  const [items, setItems] = useState<Muse4aiProxy[]>([]);
  const [loading, setLoading] = useState(false);
  const [viewMode, setViewMode] = useState<"cards" | "table">("cards");
  const [healthFilter, setHealthFilter] = useState<"all" | "healthy" | "failed" | "untested">("all");
  const [query, setQuery] = useState("");
  const [proxyToEdit, setProxyToEdit] = useState<Muse4aiProxy | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [busy, setBusy] = useState(false);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [error, setError] = useState("");

  const refreshList = useCallback(async () => {
    if (!ready) return;
    setLoading(true);
    const res = await listMuse4aiProxies();
    setLoading(false);
    if (res.error) {
      setError(res.error);
      return;
    }
    setError("");
    setItems(res.proxies);
    setSelectedIds((prev) => {
      if (prev.size === 0) return prev;
      const valid = new Set(res.proxies.map((p) => p.id));
      const next = new Set([...prev].filter((id) => valid.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [ready]);

  useEffect(() => {
    void refreshList();
  }, [refreshList, refreshTick]);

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
    setItems((prev) => prev.map((item) => item.id === result.proxy!.id ? result.proxy! : item));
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
    setSelectedIds((prev) => {
      if (!prev.has(proxyId)) return prev;
      const next = new Set(prev);
      next.delete(proxyId);
      return next;
    });
    toast(vi ? "Đã xóa proxy." : "Proxy deleted.");
    await refreshList();
    onChanged?.();
  }

  if (!ready) {
    return (
      <section className="m4a-pane">
        <button type="button" className="btn" onClick={onConnect}>
          {vi ? "Kết nối Muse4AI" : "Connect Muse4AI"}
        </button>
      </section>
    );
  }

  function detectIpVersion(value: string | null | undefined): "IPv4" | "IPv6" | null {
    const clean = value?.trim();
    if (!clean) return null;
    if (/^\d{1,3}\.\d{1,3}\.[\dx*]+\.[\dx*]+$/i.test(clean)) return "IPv4";
    if (clean.includes(":") && /^[0-9a-f:.*x]+$/i.test(clean)) return "IPv6";
    return null;
  }

  function resolveIpInfo(proxy: Muse4aiProxy): { ip: string | null; version: "IPv4" | "IPv6" | null } {
    const exitIp = proxy.exit_ip_masked?.trim() || null;
    if (exitIp) return { ip: exitIp, version: detectIpVersion(exitIp) };
    const hostVer = detectIpVersion(proxy.host);
    if (hostVer) return { ip: proxy.host, version: hostVer };
    return { ip: null, version: null };
  }

  function resolveRegion(proxy: Muse4aiProxy): string | null {
    return proxy.region?.trim() || proxy.country?.trim() || null;
  }

  const allProxies = items.filter((item) => !item.is_direct && item.scheme !== "direct");
  const healthyCount = allProxies.filter((p) => p.health === "healthy").length;
  const failedCount = allProxies.filter((p) => p.health === "failed").length;
  const untestedCount = allProxies.filter((p) => p.health === "untested" || p.health === "testing").length;
  const authCount = allProxies.filter((p) => p.has_auth).length;
  const totalAssignedAccounts = allProxies.reduce((sum, p) => sum + (p.account_count || 0), 0);

  const search = query.trim().toLowerCase();
  const visibleProxies = allProxies.filter((proxy) => {
    if (healthFilter === "healthy" && proxy.health !== "healthy") return false;
    if (healthFilter === "failed" && proxy.health !== "failed") return false;
    if (healthFilter === "untested" && proxy.health !== "untested" && proxy.health !== "testing") return false;
    if (!search) return true;
    return [proxy.label, proxy.host, String(proxy.port), proxy.scheme, proxy.health, proxy.country, proxy.region, proxy.exit_ip_masked]
      .some((val) => val?.toLowerCase().includes(search));
  });

  const visibleSelectedCount = visibleProxies.filter((proxy) => selectedIds.has(proxy.id)).length;
  const allVisibleSelected = visibleProxies.length > 0 && visibleSelectedCount === visibleProxies.length;

  function toggleOne(proxyId: string, checked: boolean) {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (checked) next.add(proxyId);
      else next.delete(proxyId);
      return next;
    });
  }

  function toggleAllVisible(checked: boolean) {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      for (const proxy of visibleProxies) {
        if (checked) next.add(proxy.id);
        else next.delete(proxy.id);
      }
      return next;
    });
  }

  async function handleBulkDelete() {
    if (busy || testingId || selectedIds.size === 0) return;
    const ids = [...selectedIds];
    setBusy(true);
    setError("");
    let failed = 0;
    let lastError = "";
    for (const id of ids) {
      const result = await deleteMuse4aiProxy(id);
      if (result.error) {
        failed += 1;
        lastError = result.error;
      }
    }
    setBusy(false);
    setSelectedIds(new Set());
    if (failed > 0) {
      setError(lastError || (vi ? `Không thể xóa ${failed} proxy.` : `Failed to delete ${failed} proxies.`));
    } else {
      toast(vi ? `Đã xóa ${ids.length} proxy.` : `Deleted ${ids.length} proxies.`);
    }
    await refreshList();
    onChanged?.();
  }

  function renderHealth(proxy: Muse4aiProxy) {
    const healthLabel = proxy.health === "healthy"
      ? (vi ? "Hoạt động" : "Healthy")
      : proxy.health === "failed"
        ? (vi ? "Lỗi" : "Failed")
        : proxy.health === "testing"
          ? (vi ? "Đang thử" : "Testing")
          : (vi ? "Chưa thử" : "Untested");

    return (
      <div className="m4a-proxy-status-wrap">
        <div className="m4a-proxy-badges">
          <span className={`m4a-badge m4a-badge-health health-${proxy.health}`}>
            <span className="m4a-badge-dot" aria-hidden="true" />
            {healthLabel}
          </span>
          {typeof proxy.latency_ms === "number" && (
            <span className="m4a-badge m4a-badge-metric">{proxy.latency_ms}ms</span>
          )}
        </div>
        {proxy.health === "failed" && proxy.last_error && (
          <div className="m4a-proxy-error-note" title={proxy.last_error}>{proxy.last_error}</div>
        )}
      </div>
    );
  }

  function renderActions(proxy: Muse4aiProxy) {
    return (
      <div className="m4a-proxy-actions">
        <button type="button" className="btn-ghost btn-sm m4a-with-icon" disabled={Boolean(testingId) || busy}
          onClick={() => void handleTest(proxy.id)}>
          <ActivityIcon size={13} />
          <span>{testingId === proxy.id ? (vi ? "Đang check…" : "Checking…") : "Check region"}</span>
        </button>
        <button type="button" className="btn-ghost btn-sm m4a-with-icon" disabled={Boolean(testingId) || busy}
          onClick={() => setProxyToEdit(proxy)}>
          <EditIcon size={13} />
          <span>{t("common.edit")}</span>
        </button>
        <button type="button" className="btn-ghost btn-sm m4a-with-icon m4a-danger-btn" disabled={Boolean(testingId) || busy}
          onClick={() => void handleDelete(proxy.id)}>
          <TrashIcon size={13} />
          <span>{vi ? "Xóa" : "Delete"}</span>
        </button>
      </div>
    );
  }

  return (
    <section className="admin-pane fade m4a-proxies-page" aria-label={t("mc.tabProxies")}>
      <div className="overview-scroll">
        <div className="admin-kpi-grid">
          <div className="admin-kpi-card">
            <span className="admin-kpi-label">{vi ? "Tổng số Proxy" : "Total Proxies"}</span>
            <strong className="admin-kpi-value">{allProxies.length}</strong>
            <span className="admin-kpi-sub">
              {vi ? `${authCount} có xác thực · ${allProxies.length - authCount} không auth` : `${authCount} with auth · ${allProxies.length - authCount} open`}
            </span>
          </div>
          <div className="admin-kpi-card tone-ok">
            <span className="admin-kpi-label">{vi ? "Đang hoạt động" : "Healthy"}</span>
            <strong className="admin-kpi-value">{healthyCount}</strong>
            <span className="admin-kpi-sub">
              {allProxies.length > 0
                ? `${Math.round((healthyCount / allProxies.length) * 100)}% ${vi ? "khả dụng" : "available"}`
                : (vi ? "Chưa có dữ liệu" : "No data")}
            </span>
          </div>
          <div className={`admin-kpi-card ${failedCount > 0 ? "tone-bad" : "tone-wait"}`}>
            <span className="admin-kpi-label">{vi ? "Lỗi / Chưa thử" : "Failed / Untested"}</span>
            <strong className="admin-kpi-value">{failedCount + untestedCount}</strong>
            <span className="admin-kpi-sub">
              {vi ? `${failedCount} lỗi · ${untestedCount} chưa thử` : `${failedCount} failed · ${untestedCount} untested`}
            </span>
          </div>
          <div className="admin-kpi-card tone-busy">
            <span className="admin-kpi-label">{vi ? "Tài khoản đã gắn" : "Assigned Accounts"}</span>
            <strong className="admin-kpi-value">{totalAssignedAccounts}</strong>
            <span className="admin-kpi-sub">
              {vi ? "Tổng lượt gán trên các proxy" : "Total accounts routed via proxies"}
            </span>
          </div>
        </div>

        <div className="admin-toolbar">
          <div className="filter-bar" role="tablist" aria-label={vi ? "Lọc trạng thái proxy" : "Filter proxy health"}>
            {([
              ["all", vi ? "Tất cả" : "All", allProxies.length],
              ["healthy", vi ? "Hoạt động" : "Healthy", healthyCount],
              ["failed", vi ? "Lỗi" : "Failed", failedCount],
              ["untested", vi ? "Chưa thử" : "Untested", untestedCount],
            ] as const).map(([key, label, count]) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={healthFilter === key}
                className={`filter-bar-tab${healthFilter === key ? " on" : ""}`}
                onClick={() => setHealthFilter(key)}
              >
                <span>{label}</span>
                <span className="filter-bar-count">{count}</span>
              </button>
            ))}
          </div>

          <div className="filter-bar" role="group" aria-label={t("agents.viewMode")}>
            {(["cards", "table"] as const).map((mode) => (
              <button
                key={mode}
                type="button"
                className={`filter-bar-tab${viewMode === mode ? " on" : ""}`}
                aria-pressed={viewMode === mode}
                onClick={() => setViewMode(mode)}
              >
                {t(mode === "cards" ? "agents.viewCards" : "agents.viewTable")}
              </button>
            ))}
          </div>

          <div className="admin-search">
            <SearchIcon size={14} className="admin-search-icon" />
            <input
              type="search"
              value={query}
              placeholder={vi ? "Tìm proxy theo nhãn, host, IP, quốc gia…" : "Search proxies by label, host, IP, country…"}
              aria-label={vi ? "Tìm kiếm proxy" : "Search proxies"}
              onChange={(event) => setQuery(event.target.value)}
            />
          </div>
        </div>

        <ErrorMsg text={error} />

        {visibleProxies.length > 0 && (viewMode === "cards" || selectedIds.size > 0) && (
          <div className="m4a-proxy-select-strip">
            {viewMode === "cards" ? (
              <label className="m4a-check-row m4a-proxy-select-all">
                <input
                  type="checkbox"
                  checked={allVisibleSelected}
                  disabled={busy || Boolean(testingId)}
                  onChange={(event) => toggleAllVisible(event.target.checked)}
                />
                <span>{vi ? `Chọn tất cả (${visibleProxies.length})` : `Select all (${visibleProxies.length})`}</span>
              </label>
            ) : (
              <span className="m4a-proxy-selected-label">
                {vi ? `Đã chọn ${selectedIds.size} proxy` : `${selectedIds.size} selected`}
              </span>
            )}
            {selectedIds.size > 0 && (
              <div className="m4a-proxy-bulk-actions">
                <button
                  type="button"
                  className="btn-ghost btn-sm"
                  disabled={busy || Boolean(testingId)}
                  onClick={() => setSelectedIds(new Set())}
                >
                  {vi ? "Bỏ chọn" : "Clear"}
                </button>
                <button
                  type="button"
                  className="btn-ghost btn-sm m4a-with-icon m4a-danger-btn"
                  disabled={busy || Boolean(testingId)}
                  onClick={() => void handleBulkDelete()}
                >
                  <TrashIcon size={13} />
                  <span>{vi ? `Xóa đã chọn (${selectedIds.size})` : `Delete selected (${selectedIds.size})`}</span>
                </button>
              </div>
            )}
          </div>
        )}

        {loading && allProxies.length === 0 ? (
          <p className="m4a-empty">{vi ? "Đang tải danh sách proxy…" : "Loading proxies…"}</p>
        ) : allProxies.length === 0 ? (
          <p className="m4a-empty">{vi ? "Chưa có proxy nào." : "No proxies configured."}</p>
        ) : visibleProxies.length === 0 ? (
          <p className="m4a-empty">{vi ? "Không tìm thấy proxy phù hợp." : "No matching proxies found."}</p>
        ) : viewMode === "cards" ? (
          <div className="agent-admin-grid m4a-proxy-card-grid" aria-busy={loading}>
            {visibleProxies.map((proxy) => {
              const checked = selectedIds.has(proxy.id);
              const healthLabel = proxy.health === "healthy"
                ? (vi ? "Hoạt động" : "Healthy")
                : proxy.health === "failed"
                  ? (vi ? "Lỗi" : "Failed")
                  : proxy.health === "testing"
                    ? (vi ? "Đang thử" : "Testing")
                    : (vi ? "Chưa thử" : "Untested");
              const fullAddress = `${proxy.scheme}://${proxy.host}:${proxy.port}`;
              const ipInfo = resolveIpInfo(proxy);
              const regionText = resolveRegion(proxy);
              return (
                <article key={proxy.id} className={`agent-card m4a-proxy-card${checked ? " is-selected" : ""} edge-${
                  proxy.health === "healthy" ? "ok" : proxy.health === "failed" ? "bad" : "idle"
                }`}>
                  <div className="m4a-proxy-card-top">
                    <label className="m4a-proxy-select-wrap">
                      <input
                        type="checkbox"
                        className="m4a-proxy-check"
                        checked={checked}
                        disabled={busy || Boolean(testingId)}
                        aria-label={vi ? `Chọn proxy ${proxy.label || proxy.host}` : `Select proxy ${proxy.label || proxy.host}`}
                        onChange={(event) => toggleOne(proxy.id, event.target.checked)}
                      />
                      <span className="m4a-proxy-name" title={proxy.label || `${proxy.host}:${proxy.port}`}>
                        {proxy.label || `${proxy.host}:${proxy.port}`}
                      </span>
                    </label>
                    <span className={`m4a-badge m4a-badge-health health-${proxy.health}`}>
                      <span className="m4a-badge-dot" aria-hidden="true" />
                      {healthLabel}
                    </span>
                  </div>

                  <div className="m4a-proxy-endpoint-line">
                    <span className="m4a-proxy-scheme-tag">{proxy.scheme.toUpperCase()}</span>
                    <code className="m4a-proxy-addr" title={fullAddress}>{proxy.host}:{proxy.port}</code>
                    {proxy.has_auth && (
                      <span className="m4a-proxy-auth-tag" title={vi ? "Có xác thực" : "Authenticated"}>
                        <LockIcon size={11} />
                        <span>Auth</span>
                      </span>
                    )}
                  </div>

                  <div className="m4a-proxy-ip-line">
                    <span className="m4a-badge m4a-badge-ipver">{ipInfo.version ?? "IP"}</span>
                    <code className="m4a-proxy-ip-text" title={ipInfo.ip ?? undefined}>
                      {ipInfo.ip ?? "—"}
                    </code>
                  </div>

                  <div className="m4a-proxy-stats-row">
                    <span className="m4a-proxy-stat-chip m4a-proxy-stat-fixed">
                      <UsersIcon size={12} />
                      <strong>{proxy.account_count}</strong>
                      <span>{vi ? "tài khoản" : "accounts"}</span>
                    </span>
                    {typeof proxy.latency_ms === "number" && (
                      <span className="m4a-proxy-stat-chip m4a-proxy-stat-fixed is-mono">
                        {proxy.latency_ms}ms
                      </span>
                    )}
                    <span
                      className="m4a-proxy-stat-chip m4a-proxy-stat-flex"
                      title={regionText ?? undefined}
                    >
                      {regionText ?? (vi ? "Chưa rõ region" : "Unknown region")}
                    </span>
                  </div>

                  {proxy.health === "failed" && proxy.last_error && (
                    <div className="m4a-proxy-error-banner" title={proxy.last_error}>
                      {proxy.last_error}
                    </div>
                  )}

                  <div className="m4a-proxy-card-footer">
                    <button type="button" className="btn-ghost btn-sm m4a-with-icon" disabled={Boolean(testingId) || busy}
                      onClick={() => void handleTest(proxy.id)}>
                      <ActivityIcon size={13} />
                      <span>{testingId === proxy.id ? (vi ? "Đang check…" : "Checking…") : "Check region"}</span>
                    </button>
                    <div className="m4a-proxy-footer-right">
                      <button type="button" className="btn-ghost btn-sm m4a-with-icon" disabled={Boolean(testingId) || busy}
                        onClick={() => setProxyToEdit(proxy)}>
                        <EditIcon size={13} />
                        <span>{t("common.edit")}</span>
                      </button>
                      <button type="button" className="btn-ghost btn-sm m4a-with-icon m4a-danger-btn" disabled={Boolean(testingId) || busy}
                        onClick={() => void handleDelete(proxy.id)}>
                        <TrashIcon size={13} />
                        <span>{vi ? "Xóa" : "Delete"}</span>
                      </button>
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        ) : (
          <div className="agent-table-scroll" tabIndex={0} role="region" aria-label={t("agents.viewTable")} aria-busy={loading}>
            <table className="agent-table m4a-proxy-table">
              <thead>
                <tr>
                  <th scope="col" className="m4a-proxy-check-col">
                    <input
                      type="checkbox"
                      className="m4a-proxy-check"
                      checked={allVisibleSelected}
                      disabled={busy || Boolean(testingId)}
                      aria-label={vi ? "Chọn tất cả proxy" : "Select all proxies"}
                      onChange={(event) => toggleAllVisible(event.target.checked)}
                    />
                  </th>
                  <th scope="col">{vi ? "Nhãn" : "Label"}</th>
                  <th scope="col">{vi ? "Địa chỉ" : "Address"}</th>
                  <th scope="col">IP</th>
                  <th scope="col">Region</th>
                  <th scope="col">{vi ? "Tài khoản" : "Accounts"}</th>
                  <th scope="col">{vi ? "Trạng thái" : "Health"}</th>
                  <th scope="col">{vi ? "Thao tác" : "Actions"}</th>
                </tr>
              </thead>
              <tbody>
                {visibleProxies.map((proxy) => {
                  const checked = selectedIds.has(proxy.id);
                  const fullAddress = `${proxy.scheme}://${proxy.host}:${proxy.port}`;
                  const ipInfo = resolveIpInfo(proxy);
                  const regionText = resolveRegion(proxy);
                  return (
                    <tr key={proxy.id} className={checked ? "is-selected" : undefined}>
                      <td className="m4a-proxy-check-col">
                        <input
                          type="checkbox"
                          className="m4a-proxy-check"
                          checked={checked}
                          disabled={busy || Boolean(testingId)}
                          aria-label={vi ? `Chọn proxy ${proxy.label || proxy.host}` : `Select proxy ${proxy.label || proxy.host}`}
                          onChange={(event) => toggleOne(proxy.id, event.target.checked)}
                        />
                      </td>
                      <th scope="row">
                        <div className="m4a-proxy-title-row">
                          <strong className="m4a-proxy-cell-ellipsis" title={proxy.label || `${proxy.host}:${proxy.port}`}>
                            {proxy.label || `${proxy.host}:${proxy.port}`}
                          </strong>
                          <span className="m4a-badge m4a-badge-scheme">{proxy.scheme.toUpperCase()}</span>
                          {proxy.has_auth && (
                            <span className="m4a-badge m4a-badge-auth">
                              <LockIcon size={10} />
                              Auth
                            </span>
                          )}
                        </div>
                      </th>
                      <td>
                        <code className="m4a-proxy-addr m4a-proxy-addr-table" title={fullAddress}>
                          {proxy.host}:{proxy.port}
                        </code>
                      </td>
                      <td>
                        <div className="m4a-proxy-ip-cell">
                          <span className="m4a-badge m4a-badge-ipver">{ipInfo.version ?? "IP"}</span>
                          <code className="m4a-proxy-ip-text" title={ipInfo.ip ?? undefined}>{ipInfo.ip ?? "—"}</code>
                        </div>
                      </td>
                      <td>
                        <span className="m4a-proxy-cell-ellipsis" title={regionText ?? undefined}>
                          {regionText ?? "—"}
                        </span>
                      </td>
                      <td>
                        <span className="m4a-badge m4a-badge-count">
                          <UsersIcon size={12} />
                          <span>{proxy.account_count} {vi ? "tài khoản" : "accounts"}</span>
                        </span>
                      </td>
                      <td>{renderHealth(proxy)}</td>
                      <td>{renderActions(proxy)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {(createOpen || proxyToEdit) && (
        <Muse4aiProxyModal
          proxyToEdit={proxyToEdit}
          onClose={() => {
            if (proxyToEdit) setProxyToEdit(null);
            if (createOpen) onCloseCreate?.();
          }}
          onSaved={async () => {
            await refreshList();
            onChanged?.();
          }}
        />
      )}
    </section>
  );
}

function Muse4aiAccountRoutingModal({ account, onClose, onSaved }: {
  account: Muse4aiAccount;
  onClose: () => void;
  onSaved: (account: Muse4aiAccount) => void;
}) {
  const { lang, t } = useLang();
  const vi = lang === "vi";
  const initialModes = account.configured_modes ?? { chat: true, image: true, video: true };
  const [modes, setModes] = useState<Muse4aiModes>(initialModes);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const modeLabels = {
    chat: t("composer.tabChat"),
    image: t("composer.tabImage"),
    video: t("composer.tabVideo"),
  };

  return (
    <Modal open dismissable={!saving} onClose={() => { if (!saving) onClose(); }} labelledBy="m4a-account-routing-title">
      <form className="m4a-modal-form" onSubmit={async (event) => {
        event.preventDefault();
        if (saving) return;
        const modesChanged =
          modes.chat !== initialModes.chat ||
          modes.image !== initialModes.image ||
          modes.video !== initialModes.video;
        if (!modesChanged) {
          onClose();
          return;
        }
        setSaving(true);
        setError("");
        const result = await saveMuse4aiAccountModes(account.id, modes);
        setSaving(false);
        if (!result.account || result.error) {
          setError(result.error || t("api.failed"));
          return;
        }
        toast(vi ? "Đã cập nhật định tuyến." : "Routing updated.");
        onSaved(result.account);
        onClose();
      }}>
        <div className="m4a-modal-head">
          <h2 id="m4a-account-routing-title">{vi ? `Định tuyến · ${museDisplayName(account.alias)}` : `Routing · ${museDisplayName(account.alias)}`}</h2>
          <p className="m4a-modal-sub">
            {vi
              ? "Chọn các chế độ được phép chạy trên tài khoản này trong kênh trực tiếp."
              : "Choose which direct modes are enabled for this account."}
          </p>
        </div>

        <div className="m4a-field">
          <span className="m4a-field-label">{t("m4a.directModes")}</span>
          <div className="m4a-mode-pills">
            {(["chat", "image", "video"] as const).map((mode) => (
              <label key={mode} className={`m4a-mode-pill${modes[mode] ? " is-on" : ""}`}>
                <input type="checkbox" checked={modes[mode]} disabled={saving}
                  onChange={(event) => setModes({ ...modes, [mode]: event.target.checked })} />
                <span>{modeLabels[mode]}</span>
                {account.supported_modes?.[mode] === false && <small>{t("m4a.modeUnavailable")}</small>}
              </label>
            ))}
          </div>
        </div>

        <ErrorMsg text={error} />
        <div className="m4a-modal-footer">
          <span />
          <div className="actions">
            <button type="button" className="btn-ghost" disabled={saving} onClick={onClose}>{t("common.cancel")}</button>
            <button type="submit" className="btn" disabled={saving}>{t(saving ? "common.saving" : "common.save")}</button>
          </div>
        </div>
      </form>
    </Modal>
  );
}

function Muse4aiAccountEditModal({ account, proxies, onClose, onSaved, onDeleted }: {
  account: Muse4aiAccount;
  proxies: Muse4aiProxy[];
  onClose: () => void;
  onSaved: (account: Muse4aiAccount) => void;
  onDeleted?: (accountId: string) => void;
}) {
  const { lang, t } = useLang();
  const vi = lang === "vi";
  const initialProxy = account.proxy_id || "direct";
  const initialPaused = account.group === "paused";
  const initialMediaWhenStaffed = account.media_when_staffed ?? true;
  const initialMaxConcurrent = account.max_concurrent ?? 10;
  const initialExecMode = (account.execution?.mode === "http" || account.execution?.mode === "ui" ? account.execution.mode : "auto") as "auto" | "http" | "ui";
  const initialUiMaxConcurrent = account.execution?.ui_max_concurrent ?? 2;

  const [alias, setAlias] = useState(account.alias);
  const [proxy, setProxy] = useState(initialProxy);
  const [paused, setPaused] = useState(initialPaused);
  const [mediaWhenStaffed, setMediaWhenStaffed] = useState(initialMediaWhenStaffed);
  const [maxConcurrent, setMaxConcurrent] = useState(String(initialMaxConcurrent));
  const [execMode, setExecMode] = useState<"auto" | "http" | "ui">(initialExecMode);
  const [uiMaxConcurrent, setUiMaxConcurrent] = useState(String(initialUiMaxConcurrent));
  const [cookies, setCookies] = useState("");
  const [forceUpdate, setForceUpdate] = useState(false);
  const [forceDelete, setForceDelete] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  return (
    <Modal open dismissable={!saving} onClose={() => { if (!saving) onClose(); }} labelledBy="m4a-account-edit-title">
      <form className="m4a-modal-form" onSubmit={async (event) => {
        event.preventDefault();
        if (saving) return;
        const cleanAlias = alias.trim();
        if (!cleanAlias) {
          setError(vi ? "Tên tài khoản không được để trống." : "Account alias cannot be empty.");
          return;
        }
        const parsedConcurrent = Number(maxConcurrent);
        if (!Number.isInteger(parsedConcurrent) || parsedConcurrent < 1 || parsedConcurrent > 20) {
          setError(vi ? "Số tác vụ đồng thời phải từ 1 đến 20." : "Max concurrent must be an integer between 1 and 20.");
          return;
        }
        const parsedUiConcurrent = Number(uiMaxConcurrent);
        if (!Number.isInteger(parsedUiConcurrent) || parsedUiConcurrent < 1 || parsedUiConcurrent > 5) {
          setError(vi ? "Số tác vụ giao diện (UI) phải từ 1 đến 5." : "UI max concurrent must be an integer between 1 and 5.");
          return;
        }
        const cleanCookies = cookies.trim();
        const accountChanged =
          cleanAlias !== account.alias ||
          proxy !== initialProxy ||
          paused !== initialPaused ||
          mediaWhenStaffed !== initialMediaWhenStaffed ||
          parsedConcurrent !== initialMaxConcurrent ||
          execMode !== initialExecMode ||
          parsedUiConcurrent !== initialUiMaxConcurrent ||
          Boolean(cleanCookies);

        if (!accountChanged) {
          onClose();
          return;
        }

        setSaving(true);
        setError("");
        const updated = await updateMuse4aiAccount(account.id, {
          alias: cleanAlias,
          proxy,
          paused,
          media_when_staffed: mediaWhenStaffed,
          max_concurrent: parsedConcurrent,
          exec_mode: execMode,
          ui_max_concurrent: parsedUiConcurrent,
          ...(forceUpdate ? { force: true } : {}),
          ...(cleanCookies ? { cookies: cleanCookies } : {}),
        });
        setSaving(false);
        if (!updated.account || updated.error) {
          setError(updated.error || t("api.failed"));
          return;
        }
        toast(vi ? "Đã cập nhật tài khoản." : "Account updated.");
        onSaved(updated.account);
        onClose();
      }}>
        <h2 id="m4a-account-edit-title">{t("m4a.editAccount", { name: museDisplayName(account.alias) })}</h2>

        <div className="m4a-edit-row-2">
          <div className="m4a-field">
            <label htmlFor="m4a-edit-alias">{vi ? "Tên hiển thị (Alias)" : "Alias"}</label>
            <input id="m4a-edit-alias" type="text" required value={alias} disabled={saving}
              onChange={(event) => setAlias(event.target.value)} />
          </div>
          <div className="m4a-field">
            <label htmlFor="m4a-edit-exec-mode">{vi ? "Kênh thực thi" : "Execution mode"}</label>
            <select id="m4a-edit-exec-mode" value={execMode} disabled={saving}
              onChange={(event) => setExecMode(event.target.value as "auto" | "http" | "ui")}>
              <option value="auto">{vi ? "Tự động (Auto)" : "Auto"}</option>
              <option value="http">HTTP</option>
              <option value="ui">UI (Browser)</option>
            </select>
          </div>
        </div>

        <div className="m4a-edit-row-2">
          <div className="m4a-field">
            <label htmlFor="m4a-edit-concurrent">{vi ? "Đồng thời tối đa (1–20)" : "Max concurrent (1–20)"}</label>
            <input id="m4a-edit-concurrent" type="number" min={1} max={20} required value={maxConcurrent} disabled={saving}
              onChange={(event) => setMaxConcurrent(event.target.value)} />
          </div>
          <div className="m4a-field">
            <label htmlFor="m4a-edit-ui-concurrent">{vi ? "Tối đa qua UI (1–5)" : "UI max concurrent (1–5)"}</label>
            <input id="m4a-edit-ui-concurrent" type="number" min={1} max={5} required value={uiMaxConcurrent} disabled={saving}
              onChange={(event) => setUiMaxConcurrent(event.target.value)} />
          </div>
        </div>

        <ProxyPicker name="m4a-edit-proxy" value={proxy} proxies={proxies} disabled={saving} vi={vi} onChange={setProxy} />

        <div className="m4a-field">
          <label htmlFor="m4a-edit-cookies">{vi ? "Cập nhật Cookies (tùy chọn)" : "Replace Cookies (optional)"}</label>
          <textarea id="m4a-edit-cookies" rows={2} value={cookies} disabled={saving}
            onChange={(event) => setCookies(event.target.value)}
            onBlur={() => setCookies((value) => value.trim())}
            placeholder={vi ? "Để trống nếu giữ phiên hiện tại; dán JSON hoặc name=value để xác thực lại ngay" : "Leave empty to keep current session; paste JSON or name=value to verify now"} />
        </div>

        <div className="m4a-edit-toggles">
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
          <label className="m4a-check-row">
            <input type="checkbox" checked={forceUpdate} disabled={saving}
              onChange={(event) => setForceUpdate(event.target.checked)} />
            <span>{vi ? "Buộc đổi proxy ngay cả khi đang chạy lượt (force)" : "Force proxy change if busy"}</span>
          </label>
        </div>

        {confirmDelete && onDeleted && (
          <div className="m4a-delete-confirm">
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
          </div>
        )}

        <ErrorMsg text={error} />
        <div className="m4a-modal-footer">
          {onDeleted && !confirmDelete ? (
            <button type="button" className="btn-ghost btn-sm m4a-danger-btn" disabled={saving}
              onClick={() => setConfirmDelete(true)}>
              {vi ? "Xóa tài khoản" : "Delete account"}
            </button>
          ) : <span />}
          <div className="actions">
            <button type="button" className="btn-ghost" disabled={saving} onClick={onClose}>{t("common.cancel")}</button>
            <button type="submit" className="btn" disabled={saving}>{t(saving ? "common.saving" : "common.save")}</button>
          </div>
        </div>
      </form>
    </Modal>
  );
}

function Muse4aiEmployeeModal({ employeeToEdit, accounts, onClose, onSaved, onDeleted }: {
  employeeToEdit: Muse4aiEmployee | null;
  accounts: Muse4aiAccount[];
  onClose: () => void;
  onSaved: (employee: Muse4aiEmployee, isNew: boolean) => void;
  onDeleted?: (employeeId: string) => void;
}) {
  const { lang, t } = useLang();
  const vi = lang === "vi";
  const isEdit = Boolean(employeeToEdit);

  const [name, setName] = useState(employeeToEdit?.name ?? "");
  const [handle, setHandle] = useState(employeeToEdit?.handle ?? "");
  const [description, setDescription] = useState(employeeToEdit?.description ?? "");
  const [swapMode, setSwapMode] = useState<"merge" | "clean">(employeeToEdit?.swap_mode ?? "merge");
  const [autoSwap, setAutoSwap] = useState(employeeToEdit?.auto_swap ?? false);
  const [accountRef, setAccountRef] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const availableAccounts = accounts.filter((acc) => acc.available);

  return (
    <Modal open dismissable={!saving} onClose={() => { if (!saving) onClose(); }} labelledBy="m4a-employee-modal-title">
      <form className="m4a-modal-form" onSubmit={async (event) => {
        event.preventDefault();
        if (saving) return;
        const cleanName = name.trim();
        if (!cleanName || cleanName.length > 60) {
          setError(vi ? "Tên nhân viên phải từ 1 đến 60 ký tự." : "Employee name must be 1–60 characters.");
          return;
        }
        if (description.length > 280) {
          setError(vi ? "Mô tả tối đa 280 ký tự." : "Description must be at most 280 characters.");
          return;
        }
        setSaving(true);
        setError("");
        const cleanHandle = handle.trim().replace(/^@+/, "");
        if (isEdit && employeeToEdit) {
          const res = await updateMuse4aiEmployee(employeeToEdit.id, {
            name: cleanName,
            ...(cleanHandle ? { handle: cleanHandle } : {}),
            description,
            swap_mode: swapMode,
            auto_swap: autoSwap,
          });
          setSaving(false);
          if (!res.employee || res.error) {
            setError(res.error || t("api.failed"));
            return;
          }
          toast(vi ? "Đã cập nhật nhân viên." : "Employee updated.");
          onSaved(res.employee, false);
          onClose();
        } else {
          const res = await createMuse4aiEmployee({
            name: cleanName,
            ...(cleanHandle ? { handle: cleanHandle } : {}),
            ...(description.trim() ? { description: description.trim() } : {}),
            swap_mode: swapMode,
            auto_swap: autoSwap,
            ...(accountRef ? { account: accountRef } : {}),
          });
          setSaving(false);
          if (!res.employee || res.error) {
            setError(res.error || t("api.failed"));
            return;
          }
          toast(vi ? "Đã tạo nhân viên Muse4AI." : "Muse4AI employee created.");
          onSaved(res.employee, true);
          onClose();
        }
      }}>
        <h2 id="m4a-employee-modal-title">
          {isEdit
            ? (vi ? `Chỉnh sửa nhân viên · @${employeeToEdit?.handle}` : `Edit employee · @${employeeToEdit?.handle}`)
            : (vi ? "Thêm nhân viên Muse4AI" : "Add Muse4AI employee")}
        </h2>

        <div className="m4a-edit-row-2">
          <div className="m4a-field">
            <label htmlFor="m4a-emp-name">{vi ? "Tên nhân viên" : "Name"}</label>
            <input id="m4a-emp-name" type="text" required maxLength={60} value={name} disabled={saving}
              onChange={(event) => setName(event.target.value)} placeholder="Scriptwriter" />
          </div>
          <div className="m4a-field">
            <label htmlFor="m4a-emp-handle">{vi ? "Handle (tùy chọn)" : "Handle (optional)"}</label>
            <input id="m4a-emp-handle" type="text" value={handle} disabled={saving}
              onChange={(event) => setHandle(event.target.value)} placeholder="scriptwriter" />
          </div>
        </div>

        <div className="m4a-field">
          <label htmlFor="m4a-emp-desc">{vi ? "Mô tả vai trò (tối đa 280 ký tự)" : "Description (max 280 chars)"}</label>
          <textarea id="m4a-emp-desc" rows={2} maxLength={280} value={description} disabled={saving}
            onChange={(event) => setDescription(event.target.value)}
            placeholder={vi ? "Vai trò, phong cách hoặc nhiệm vụ chính…" : "Role, style or primary responsibility…"} />
        </div>

        <div className="m4a-edit-row-2">
          <div className="m4a-field">
            <label htmlFor="m4a-emp-swap-mode">{vi ? "Chế độ đổi tài khoản" : "Account swap mode"}</label>
            <select id="m4a-emp-swap-mode" value={swapMode} disabled={saving}
              onChange={(event) => setSwapMode(event.target.value as "merge" | "clean")}>
              <option value="merge">{vi ? "Nạp thêm (merge)" : "Merge (keep account files)"}</option>
              <option value="clean">{vi ? "Làm sạch rồi nạp (clean)" : "Clean (empty account first)"}</option>
            </select>
          </div>
          {!isEdit && (
            <div className="m4a-field">
              <label htmlFor="m4a-emp-account">{vi ? "Gắn tài khoản trống (tùy chọn)" : "Attach loose account (optional)"}</label>
              <select id="m4a-emp-account" value={accountRef} disabled={saving}
                onChange={(event) => setAccountRef(event.target.value)}>
                <option value="">{vi ? "Chưa gắn tài khoản" : "No account yet"}</option>
                {availableAccounts.map((acc) => (
                  <option key={acc.id} value={acc.id}>{museDisplayName(acc.alias)}</option>
                ))}
              </select>
            </div>
          )}
        </div>

        <label className="m4a-check-row">
          <input type="checkbox" checked={autoSwap} disabled={saving}
            onChange={(event) => setAutoSwap(event.target.checked)} />
          <span>{vi ? "Tự động chuyển sang tài khoản trống khác khi tài khoản hiện tại gặp sự cố" : "Auto-swap to a loose account if current account is lost"}</span>
        </label>

        {isEdit && confirmDelete && onDeleted && employeeToEdit && (
          <div className="m4a-delete-confirm">
            <p className="m4a-delete-warn">
              {vi ? `Xóa nhân viên "${employeeToEdit.name}"? Tài khoản đang gắn (nếu có) sẽ trở thành tài khoản trống.` : `Delete employee "${employeeToEdit.name}"? Its attached account (if any) will become loose.`}
            </p>
            <div className="actions">
              <button type="button" className="btn btn-sm m4a-danger-btn" disabled={saving} onClick={async () => {
                if (saving) return;
                setSaving(true);
                setError("");
                const res = await deleteMuse4aiEmployee(employeeToEdit.id);
                setSaving(false);
                if (res.error) {
                  setError(res.error);
                  return;
                }
                toast(vi ? "Đã xóa nhân viên." : "Employee deleted.");
                onDeleted(employeeToEdit.id);
                onClose();
              }}>
                {vi ? "Xác nhận xóa" : "Confirm delete"}
              </button>
              <button type="button" className="btn-ghost btn-sm" disabled={saving} onClick={() => setConfirmDelete(false)}>
                {t("common.cancel")}
              </button>
            </div>
          </div>
        )}

        <ErrorMsg text={error} />
        <div className="m4a-modal-footer">
          {isEdit && onDeleted && !confirmDelete ? (
            <button type="button" className="btn-ghost btn-sm m4a-danger-btn" disabled={saving}
              onClick={() => setConfirmDelete(true)}>
              {vi ? "Xóa nhân viên" : "Delete employee"}
            </button>
          ) : <span />}
          <div className="actions">
            <button type="button" className="btn-ghost" disabled={saving} onClick={onClose}>{t("common.cancel")}</button>
            <button type="submit" className="btn" disabled={saving}>
              {saving ? t("common.saving") : (isEdit ? t("common.save") : (vi ? "Tạo nhân viên" : "Create employee"))}
            </button>
          </div>
        </div>
      </form>
    </Modal>
  );
}

function Muse4aiEmployeeAccountModal({ employee, accounts, onClose, onUpdated }: {
  employee: Muse4aiEmployee;
  accounts: Muse4aiAccount[];
  onClose: () => void;
  onUpdated: (employee: Muse4aiEmployee) => void;
}) {
  const { lang, t } = useLang();
  const vi = lang === "vi";
  const availableAccounts = accounts.filter((acc) => acc.available);
  const [accountRef, setAccountRef] = useState(
    employee.suggested_account?.alias ?? availableAccounts[0]?.id ?? "",
  );
  const [mode, setMode] = useState<"merge" | "clean">(employee.swap_mode ?? "merge");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  return (
    <Modal open dismissable={!saving} onClose={() => { if (!saving) onClose(); }} labelledBy="m4a-emp-account-title">
      <form className="m4a-modal-form" onSubmit={async (event) => {
        event.preventDefault();
        if (saving || !accountRef) return;
        setSaving(true);
        setError("");
        const res = await setMuse4aiEmployeeAccount(employee.id, { account: accountRef, mode });
        setSaving(false);
        if (!res.employee || res.error) {
          setError(res.error || t("api.failed"));
          return;
        }
        toast(vi ? "Đã gắn/chuyển tài khoản cho nhân viên." : "Employee account updated.");
        onUpdated(res.employee);
        onClose();
      }}>
        <h2 id="m4a-emp-account-title">
          {employee.has_account
            ? (vi ? `Đổi tài khoản cho @${employee.handle}` : `Swap account for @${employee.handle}`)
            : (vi ? `Gắn tài khoản cho @${employee.handle}` : `Attach account to @${employee.handle}`)}
        </h2>
        {employee.account && (
          <p className="m4a-inline-hint">
            {vi ? `Đang dùng tài khoản: ${employee.account}` : `Current account: ${employee.account}`}
          </p>
        )}

        <div className="m4a-field">
          <label htmlFor="m4a-swap-target">{vi ? "Tài khoản trống sẵn sàng" : "Loose ready account"}</label>
          {availableAccounts.length === 0 ? (
            <p className="m4a-empty">{vi ? "Không có tài khoản trống sẵn sàng (available)." : "No loose ready accounts available."}</p>
          ) : (
            <select id="m4a-swap-target" value={accountRef} disabled={saving}
              onChange={(event) => setAccountRef(event.target.value)}>
              {availableAccounts.map((acc) => (
                <option key={acc.id} value={acc.id}>
                  {museDisplayName(acc.alias)}{employee.suggested_account?.alias === acc.alias ? (vi ? " (Gợi ý)" : " (Suggested)") : ""}
                </option>
              ))}
            </select>
          )}
        </div>

        <div className="m4a-field">
          <label htmlFor="m4a-swap-mode">{vi ? "Chế độ nạp hồ sơ" : "Profile transfer mode"}</label>
          <select id="m4a-swap-mode" value={mode} disabled={saving}
            onChange={(event) => setMode(event.target.value as "merge" | "clean")}>
            <option value="merge">{vi ? "Nạp thêm (merge — giữ dữ liệu sẵn có trên tài khoản mới)" : "Merge (keep existing files on new account)"}</option>
            <option value="clean">{vi ? "Làm sạch rồi nạp (clean — xóa hồ sơ cũ trên tài khoản mới)" : "Clean (empty new account profile first)"}</option>
          </select>
        </div>

        <ErrorMsg text={error} />
        <div className="m4a-modal-footer">
          {employee.has_account ? (
            <button type="button" className="btn-ghost btn-sm m4a-danger-btn" disabled={saving} onClick={async () => {
              if (saving) return;
              setSaving(true);
              setError("");
              const res = await detachMuse4aiEmployeeAccount(employee.id);
              setSaving(false);
              if (!res.employee || res.error) {
                setError(res.error || t("api.failed"));
                return;
              }
              toast(vi ? "Đã gỡ tài khoản khỏi nhân viên." : "Detached account from employee.");
              onUpdated(res.employee);
              onClose();
            }}>
              {vi ? "Gỡ tài khoản" : "Detach account"}
            </button>
          ) : <span />}
          <div className="actions">
            <button type="button" className="btn-ghost" disabled={saving} onClick={onClose}>{t("common.cancel")}</button>
            <button type="submit" className="btn" disabled={saving || availableAccounts.length === 0}>
              {saving ? t("common.saving") : (vi ? "Áp dụng" : "Apply")}
            </button>
          </div>
        </div>
      </form>
    </Modal>
  );
}

export function Muse4aiAccountsView({ accounts, error, loading, onOpen, onRefresh, onAccountSaved, onAccountCreated, onAccountDeleted, createOpen = false, onCloseCreate, viewMode, query = "" }: {
  accounts: Muse4aiAccount[];
  error: string;
  loading: boolean;
  onOpen: (id: string) => void;
  onRefresh?: () => void;
  onAccountSaved?: (account: Muse4aiAccount) => void;
  onAccountCreated?: (account: Muse4aiAccount) => void;
  onAccountDeleted?: (id: string) => void;
  createOpen?: boolean;
  onCloseCreate?: () => void;
  viewMode?: "cards" | "table";
  query?: string;
}) {
  const { lang, t } = useLang();
  const vi = lang === "vi";
  const [localView, setView] = useState<"cards" | "table">("cards");
  const [accountToEdit, setAccountToEdit] = useState<Muse4aiAccount | null>(null);
  const [accountForRouting, setAccountForRouting] = useState<Muse4aiAccount | null>(null);
  const [proxies, setProxies] = useState<Muse4aiProxy[]>([]);
  const [employees, setEmployees] = useState<Muse4aiEmployee[]>([]);
  const [employeesLoading, setEmployeesLoading] = useState(false);
  const [employeesError, setEmployeesError] = useState("");
  const [employeeModalOpen, setEmployeeModalOpen] = useState(false);
  const [employeeToEdit, setEmployeeToEdit] = useState<Muse4aiEmployee | null>(null);
  const [employeeForAccount, setEmployeeForAccount] = useState<Muse4aiEmployee | null>(null);
  const [syncingEmployeeId, setSyncingEmployeeId] = useState<string | null>(null);
  const [quotaFeedback, setQuotaFeedback] = useState<Record<string, { phase: "loading" | "success" | "error"; text: string }>>({});
  const [batchQuota, setBatchQuota] = useState<{ done: number; total: number } | null>(null);
  const [batchMessage, setBatchMessage] = useState("");
  const [now, setNow] = useState(Date.now);
  const canManage = Boolean(onAccountSaved);
  const hasActivityTimes = accounts.some((account) => Boolean(account.last_active_at));

  useEffect(() => {
    if (!hasActivityTimes) return;
    const clock = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(clock);
  }, [hasActivityTimes]);

  async function refreshQuota(account: Muse4aiAccount) {
    const setFeedback = (phase: "loading" | "success" | "error", text: string) => {
      setQuotaFeedback((current) => ({ ...current, [account.id]: { phase, text } }));
    };
    setFeedback("loading", vi ? "Đang đọc hạn mức…" : "Reading quota…");
    const result = await refreshMuse4aiAccountQuota(account.id);
    if (result.account && !result.error) {
      onAccountSaved?.(result.account);
      setFeedback("success", vi ? "Đã cập nhật hạn mức" : "Quota updated");
      return "updated";
    } else if (result.error === "muse4ai_quota_desktop_unconfigured") {
      setFeedback("error", vi ? "Relay chưa cấu hình đồng bộ Desktop." : "Desktop sync is not configured in Relay.");
      return "unconfigured";
    } else if (result.error === "muse4ai_quota_desktop_invalid_url") {
      setFeedback("error", vi ? "URL đồng bộ Desktop không hợp lệ." : "Desktop sync URL is invalid.");
    } else if (result.error === "muse4ai_quota_desktop_unavailable") {
      setFeedback("error", vi ? "Không kết nối được Muse4AI Desktop." : "Could not reach Muse4AI Desktop.");
    } else if (result.error === "muse4ai_quota_account_busy") {
      setFeedback("error", vi ? "Tài khoản đang bận." : "Account is busy.");
    } else {
      setFeedback("error", vi ? "Không đọc được hạn mức." : "Could not read quota.");
    }
  }

  async function refreshAllQuota() {
    const total = accounts.length;
    let updated = 0;
    setBatchMessage("");
    setBatchQuota({ done: 0, total });
    try {
      for (const [index, account] of accounts.entries()) {
        const result = await refreshQuota(account);
        if (result === "unconfigured") {
          setBatchMessage(vi ? "Relay chưa cấu hình đồng bộ Desktop." : "Desktop sync is not configured in Relay.");
          return;
        }
        if (result === "updated") updated += 1;
        setBatchQuota({ done: index + 1, total });
      }
      setBatchMessage(vi ? `Đã cập nhật ${updated}/${total} tài khoản` : `Updated ${updated}/${total} accounts`);
    } finally {
      setBatchQuota(null);
    }
  }

  const loadProxies = useCallback(async () => {
    if (!canManage) return;
    const res = await listMuse4aiProxies();
    if (!res.error) setProxies(res.proxies);
  }, [canManage]);

  const loadEmployees = useCallback(async () => {
    setEmployeesLoading(true);
    const res = await listMuse4aiEmployees();
    setEmployeesLoading(false);
    if (res.error) {
      setEmployeesError(res.error);
      return;
    }
    setEmployeesError("");
    setEmployees(res.employees);
  }, []);

  useEffect(() => {
    void loadEmployees();
  }, [loadEmployees]);

  useEffect(() => {
    if (canManage && (createOpen || accountToEdit)) {
      void loadProxies();
    }
  }, [canManage, createOpen, accountToEdit, loadProxies]);

  const view = viewMode ?? localView;
  const search = query.trim().toLowerCase();
  const employeeAvatarById = new Map(employees.map((emp) => [emp.id, emp.avatar]));
  const accountAvatarOf = (account: Muse4aiAccount) =>
    account.avatar ?? (account.employee ? employeeAvatarById.get(account.employee.id) : undefined);
  const visibleAccounts = accounts.filter((account) =>
    [account.alias, account.id, account.employee?.name].some((value) => value?.toLowerCase().includes(search)));
  const labels = {
    name: vi ? "Tài khoản" : "Account",
    status: vi ? "Trạng thái" : "Status",
    quota: vi ? "Quota tuần còn lại" : "Weekly quota remaining",
    jobs: vi ? "Tác vụ" : "Jobs",
    chat: t("agents.openDirectRoom"),
  };

  function agentDetails(account: Muse4aiAccount) {
    return [account.employee?.name, account.quota?.plan].filter(Boolean).join(" · ");
  }

  function quota(account: Muse4aiAccount) {
    const used = account.quota?.weekly_used_percent;
    const percent = typeof used === "number" && Number.isFinite(used)
      ? Math.min(100, Math.max(0, 100 - used))
      : null;
    const extraUsed = account.quota?.additional_used_percent;
    const extraLeft = typeof extraUsed === "number" && Number.isFinite(extraUsed)
      ? Math.min(100, Math.max(0, 100 - extraUsed))
      : null;
    const extraLabel = vi ? "Token bổ sung" : "Additional tokens";
    const feedback = quotaFeedback[account.id];
    const busy = feedback?.phase === "loading";
    const refreshLabel = vi ? "Đọc lại hạn mức" : "Refresh quota";
    const resetAt = account.quota?.weekly_resets_at ? new Date(account.quota.weekly_resets_at) : null;
    const resetDate = resetAt && Number.isFinite(resetAt.getTime())
      ? resetAt.toLocaleDateString(lang, { day: "numeric", month: "short", year: "numeric" })
      : null;
    return (
      <div className="m4a-agent-quota">
        <div className="m4a-quota-label">
          <span>{labels.quota}</span>
          <div className="m4a-quota-actions">
            <strong>{percent === null ? "—" : `${percent}%`}</strong>
            {canManage && (
              <button
                className="m4a-quota-refresh"
                type="button"
                title={refreshLabel}
                aria-label={`${refreshLabel} · ${museDisplayName(account.alias)}`}
                aria-busy={busy}
                disabled={busy || Boolean(batchQuota)}
                onClick={() => void refreshQuota(account)}
              >
                <RefreshIcon size={14} />
              </button>
            )}
          </div>
        </div>
        {percent !== null && <progress aria-label={labels.quota} value={percent} max={100} />}
        {(resetDate || account.quota?.stale) && (
          <div className="m4a-quota-meta">
            {resetDate && <span>{vi ? "Đặt lại" : "Resets"} <time dateTime={account.quota?.weekly_resets_at ?? undefined}>{resetDate}</time></span>}
            {account.quota?.stale && <span className="m4a-quota-stale">{vi ? "Số liệu cũ" : "Stale data"}</span>}
          </div>
        )}
        {(extraLeft !== null || account.quota?.additional_remaining_label) && (
          <div className="m4a-extra-quota">
            <div className="m4a-quota-label">
              <span>{extraLabel}</span>
              <strong>{account.quota?.additional_remaining_label ?? `${extraLeft}%`}</strong>
            </div>
            {extraLeft !== null && <progress aria-label={extraLabel} value={extraLeft} max={100} />}
          </div>
        )}
        <small className="m4a-quota-feedback" data-phase={feedback?.phase} role="status">{feedback?.text}</small>
      </div>
    );
  }

  function jobs(account: Muse4aiAccount) {
    const execution = account.execution;
    const httpWarning = execution && (execution.http_state === "degraded" || execution.http_state === "down");
    const running = execution ? execution.running_http + execution.running_ui : 0;
    const slots = execution ? Math.min(50, Math.max(0, execution.max_concurrent, running)) : 0;
    return (
      <div className="m4a-agent-execution">
        {execution && (
          <div className="m4a-job-meter">
            <div className="m4a-job-label">
              <span>{running}/{execution.max_concurrent} {vi ? "đang chạy" : "running"}</span>
              <span>{execution.active_path && execution.active_path !== "none" ? execution.active_path.toUpperCase() : execution.mode}</span>
            </div>
            <div className="m4a-job-slots" aria-hidden="true">
              {Array.from({ length: slots }, (_, index) => (
                <span key={index} data-load={index < execution.running_http ? "http" : index < running ? "ui" : "idle"} />
              ))}
            </div>
          </div>
        )}
        {httpWarning && (
          <small className="m4a-exec-warn">
            {`HTTP ${execution.http_state}`}{execution.reason ? ` · ${execution.reason}` : ""}
          </small>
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
        aria-label={`${vi ? "Mở kênh trực tiếp" : "Open direct chat"} · ${museDisplayName(account.alias)}`}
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
          <>
            <button type="button" className="btn-ghost btn-sm m4a-with-icon"
              aria-label={vi ? `Định tuyến · ${museDisplayName(account.alias)}` : `Routing · ${museDisplayName(account.alias)}`}
              onClick={() => setAccountForRouting(account)}>
              <SlidersIcon size={13} />{vi ? "Định tuyến" : "Routing"}
            </button>
            <button type="button" className="btn-ghost btn-sm m4a-with-icon"
              aria-label={t("m4a.editAccount", { name: museDisplayName(account.alias) })}
              onClick={() => setAccountToEdit(account)}>
              <EditIcon size={13} />{t("common.edit")}
            </button>
          </>
        )}
      </>
    );
  }

  const visibleEmployees = employees.filter((emp) =>
    [emp.name, emp.handle, emp.id, emp.account].some((value) => value?.toLowerCase().includes(search)));

  if (search && !visibleAccounts.length && !visibleEmployees.length && !error && !loading) {
    return <p className="m4a-empty">{t("agents.emptyFiltered")}</p>;
  }

  return (
    <div className="m4a-agents-stack">
      <section className="ov-section m4a-agent-section" aria-labelledby="m4a-accounts-heading">
        <header className="ov-section-head">
          <div className="m4a-accounts-title">
            <h3 id="m4a-accounts-heading">{vi ? "Tài khoản Muse4AI" : "Muse4AI accounts"} ({accounts.length})</h3>
            {canManage && accounts.length > 0 && (
              <button type="button" className="btn-ghost btn-sm m4a-with-icon m4a-quota-all"
                aria-busy={Boolean(batchQuota)}
                disabled={Boolean(batchQuota) || Object.values(quotaFeedback).some(({ phase }) => phase === "loading")}
                onClick={() => void refreshAllQuota()}>
                <RefreshIcon size={14} />
                {batchQuota
                  ? (vi ? `Đang đọc quota ${batchQuota.done}/${batchQuota.total}` : `Reading quota ${batchQuota.done}/${batchQuota.total}`)
                  : (vi ? "Làm mới quota tất cả" : "Refresh all quotas")}
              </button>
            )}
            <span className="m4a-batch-feedback" role="status">{batchMessage}</span>
          </div>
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
              <button type="button" className="btn-ghost btn-sm m4a-with-icon" onClick={() => {
                onRefresh();
                void loadEmployees();
              }} disabled={loading}>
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
                    <AccountAvatar alias={museDisplayName(account.alias)} avatar={accountAvatarOf(account)} />
                    <div className="fleet-name-wrap">
                      <h4 className="fleet-name">{museDisplayName(account.alias)}</h4>
                      {agentDetails(account) && <span className="agent-table-secondary">{agentDetails(account)}</span>}
                    </div>
                  </div>
                  <AccountStatus account={account} vi={vi} />
                </div>
                <div className="agent-meta-block">
                  <AccountRoute account={account} now={now} vi={vi} />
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
                  <th scope="row">
                    <div className="fleet-identity">
                      <AccountAvatar alias={museDisplayName(account.alias)} avatar={accountAvatarOf(account)} />
                      <div className="fleet-name-wrap">
                        <strong>{museDisplayName(account.alias)}</strong>
                        {agentDetails(account) && <span className="agent-table-secondary">{agentDetails(account)}</span>}
                        <AccountRoute account={account} now={now} vi={vi} />
                      </div>
                    </div>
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
      </section>

      <section className="ov-section m4a-agent-section m4a-employee-section" aria-labelledby="m4a-employees-heading">
        <header className="ov-section-head">
          <h3 id="m4a-employees-heading">{vi ? "Nhân viên Muse4AI" : "Muse4AI employees"} ({employees.length})</h3>
          <div className="m4a-agent-actions">
            {canManage && (
              <button type="button" className="btn-ghost btn-sm m4a-with-icon"
                onClick={() => { setEmployeeToEdit(null); setEmployeeModalOpen(true); }}>
                <PlusIcon size={14} />{vi ? "Thêm nhân viên" : "Add employee"}
              </button>
            )}
            <button type="button" className="btn-ghost btn-sm m4a-with-icon"
              onClick={() => void loadEmployees()} disabled={employeesLoading}>
              <RefreshIcon size={14} />{t("common.refresh")}
            </button>
          </div>
        </header>
        <ErrorMsg text={employeesError} />
        {employees.length === 0 && !employeesError && (
          <p className="m4a-empty" role="status">
            {employeesLoading
              ? (vi ? "Đang tải danh sách nhân viên…" : "Loading employees…")
              : (vi ? "Chưa có nhân viên Muse4AI." : "No Muse4AI employees yet.")}
          </p>
        )}
        {visibleEmployees.length > 0 && (
          <div className="agent-admin-grid" aria-busy={employeesLoading}>
            {visibleEmployees.map((emp) => (
              <article key={emp.id} className={`agent-card m4a-agent-card edge-${
                emp.status === "ready" ? "ok" : emp.status === "working" ? "busy"
                  : emp.status === "swapping" ? "wait" : emp.has_account ? "idle" : "bad"
              }`}>
                <div className="agent-card-head">
                  <div className="fleet-identity">
                    <AccountAvatar alias={emp.name} avatar={emp.avatar} />
                    <div className="fleet-name-wrap">
                      <h4 className="fleet-name">{emp.name}</h4>
                      <span className="agent-table-secondary">
                        @{emp.handle}
                        {emp.account ? ` · ${emp.account}` : (vi ? " · Chưa gắn tài khoản" : " · No account")}
                      </span>
                    </div>
                  </div>
                  <span className="m4a-status" data-state={emp.status}>{emp.label || emp.status}</span>
                </div>
                <div className="agent-meta-block">
                  {emp.description && <p className="m4a-emp-desc">{emp.description}</p>}
                  <div className="agent-meta-pair">
                    <span className="agent-meta-k">{vi ? "Tác vụ" : "Tasks"}</span>
                    <span>{emp.running_tasks} {vi ? "đang chạy" : "running"} · {emp.open_tasks} {vi ? "đang mở" : "open"}</span>
                  </div>
                  <div className="agent-meta-pair">
                    <span className="agent-meta-k">{vi ? "Hồ sơ" : "Profile"}</span>
                    <span>
                      {typeof emp.files === "number" ? `${emp.files} ${vi ? "tệp" : "files"}` : "—"}
                      {emp.last_backup_at ? ` · ${fmtTime(emp.last_backup_at)}` : ""}
                    </span>
                  </div>
                  {emp.account_trouble && <small className="m4a-exec-warn">{emp.account_trouble}</small>}
                </div>
                {canManage && (
                  <div className="agent-card-actions">
                    <div className="agent-card-actions-row">
                      <button type="button" className="btn-ghost btn-sm m4a-with-icon"
                        onClick={() => setEmployeeForAccount(emp)}>
                        <UsersIcon size={13} />{emp.has_account ? (vi ? "Đổi tài khoản" : "Swap account") : (vi ? "Gắn tài khoản" : "Attach account")}
                      </button>
                      {emp.has_account && (
                        <button type="button" className="btn-ghost btn-sm m4a-with-icon"
                          disabled={syncingEmployeeId === emp.id}
                          onClick={async () => {
                            setSyncingEmployeeId(emp.id);
                            const res = await syncMuse4aiEmployee(emp.id);
                            setSyncingEmployeeId(null);
                            if (res.error || !res.employee) {
                              setEmployeesError(res.error || t("api.failed"));
                              toast(res.error || t("api.failed"));
                              return;
                            }
                            setEmployees((list) => list.map((item) => item.id === res.employee!.id ? res.employee! : item));
                            toast(res.changed
                              ? (vi ? `Đã sao lưu ${res.changed_files} tệp thay đổi.` : `Backed up ${res.changed_files} changed files.`)
                              : (vi ? "Hồ sơ đã đồng bộ (không có thay đổi)." : "Profile already up to date."));
                          }}>
                          <RefreshIcon size={13} />{syncingEmployeeId === emp.id ? (vi ? "Đang lưu…" : "Syncing…") : (vi ? "Sao lưu" : "Sync")}
                        </button>
                      )}
                      <button type="button" className="btn-ghost btn-sm m4a-with-icon"
                        onClick={() => { setEmployeeToEdit(emp); setEmployeeModalOpen(true); }}>
                        <EditIcon size={13} />{t("common.edit")}
                      </button>
                    </div>
                  </div>
                )}
              </article>
            ))}
          </div>
        )}
      </section>

      {accountToEdit && onAccountSaved && (
        <Muse4aiAccountEditModal
          account={accountToEdit}
          proxies={proxies}
          onClose={() => setAccountToEdit(null)}
          onSaved={onAccountSaved}
          onDeleted={onAccountDeleted}
        />
      )}
      {accountForRouting && onAccountSaved && (
        <Muse4aiAccountRoutingModal
          account={accountForRouting}
          onClose={() => setAccountForRouting(null)}
          onSaved={onAccountSaved}
        />
      )}
      {createOpen && (
        <Muse4aiCreateAccountModal
          proxies={proxies}
          onClose={() => onCloseCreate?.()}
          onCreated={(created) => {
            onAccountCreated?.(created);
            void loadProxies();
          }}
        />
      )}
      {employeeModalOpen && canManage && (
        <Muse4aiEmployeeModal
          employeeToEdit={employeeToEdit}
          accounts={accounts}
          onClose={() => { setEmployeeModalOpen(false); setEmployeeToEdit(null); }}
          onSaved={(saved, isNew) => {
            setEmployees((list) => isNew ? [saved, ...list.filter((e) => e.id !== saved.id)] : list.map((e) => e.id === saved.id ? saved : e));
            onRefresh?.();
          }}
          onDeleted={(deletedId) => {
            setEmployees((list) => list.filter((e) => e.id !== deletedId));
            onRefresh?.();
          }}
        />
      )}
      {employeeForAccount && canManage && (
        <Muse4aiEmployeeAccountModal
          employee={employeeForAccount}
          accounts={accounts}
          onClose={() => setEmployeeForAccount(null)}
          onUpdated={(updated) => {
            setEmployees((list) => list.map((e) => e.id === updated.id ? updated : e));
            onRefresh?.();
          }}
        />
      )}
    </div>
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

  const disabled = loading || Boolean(loadError) || sending || allowedModes.length === 0;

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
      aria-label={t("museRoom.aria", { name: museDisplayName(account.alias) })}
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
            <Muse4aiAvatar alias={museDisplayName(account.alias)} avatar={account.avatar} size={32} />
            <h2 title={museDisplayName(account.alias)}><MarqueeText text={museDisplayName(account.alias)} /></h2>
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
              <div className="thread-empty">{t("museRoom.empty", { name: museDisplayName(account.alias) })}</div>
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
                    <MessageBubble side="muse" who={museDisplayName(account.alias)}
                      avatar={account.avatar}
                      state={failed ? "failed" : processing ? "processing" : "done"}
                      failed={failed} copyValue={turn.text || undefined}>
                      {turn.text && <><MarkdownBody text={turn.text} /><UrlPreviews text={turn.text} /></>}
                      <ResourceCards paths={files.map(file => directResourcePath(account.id, file.id, file.name))} />
                      {turn.error === "m4a_needs_review" ? (
                        <div className="statusline" role="status">
                          {vi ? "Cần kiểm tra trong Muse4AI." : "Review in Muse4AI."}
                        </div>
                      ) : (
                        <>
                          {turn.error && <div className="statusline err">{turn.error}</div>}
                          {processing && (
                            <div className="body typing-dots" role="status"
                              aria-label={t("museRoom.typingAria", { name: museDisplayName(account.alias) })}>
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
        placeholder={t("museRoom.composerPlaceholder", { name: museDisplayName(account.alias) })}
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
