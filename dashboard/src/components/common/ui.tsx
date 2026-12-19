import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { tNow, useLang, type I18nKey } from "../../lib/i18n";

// ---- toast -----------------------------------------------------------------

let pushToast: ((text: string) => void) | null = null;

/** Fire-and-forget notification; rendered by <ToastHost/> at the app root. */
export function toast(text: string): void {
  pushToast?.(text);
}

export function ToastHost() {
  const [items, setItems] = useState<{ id: number; text: string }[]>([]);
  useEffect(() => {
    let next = 0;
    pushToast = (text) => {
      const id = next++;
      setItems((cur) => [...cur, { id, text }]);
      setTimeout(() => setItems((cur) => cur.filter((t) => t.id !== id)), 2200);
    };
    return () => {
      pushToast = null;
    };
  }, []);
  return (
    <div id="toast" aria-live="polite">
      {items.map((t) => (
        <div key={t.id} className="toast-item">{t.text}</div>
      ))}
    </div>
  );
}

// ---- language toggle -------------------------------------------------------

export function LangToggle({ compact = false }: { compact?: boolean }) {
  const { lang, setLang, t } = useLang();
  return (
    <div
      className={`lang-toggle${compact ? " compact" : ""}`}
      role="radiogroup"
      aria-label={t("lang.groupAria")}
    >
      <button
        type="button"
        role="radio"
        aria-checked={lang === "vi"}
        className={`lang-opt${lang === "vi" ? " on" : ""}`}
        onClick={() => setLang("vi")}
      >
        VI
      </button>
      <button
        type="button"
        role="radio"
        aria-checked={lang === "en"}
        className={`lang-opt${lang === "en" ? " on" : ""}`}
        onClick={() => setLang("en")}
      >
        EN
      </button>
    </div>
  );
}

// ---- chips -----------------------------------------------------------------

const CHIP_KEY: Record<string, I18nKey> = {
  pending: "chip.pending",
  processing: "chip.processing",
  done: "chip.done",
  failed: "chip.failed",
  expired: "chip.expired",
  idle: "chip.idle",
};

export function Chip({ state, label }: { state: string; label?: string }) {
  const { t } = useLang();
  const key = CHIP_KEY[state];
  return <span className={`chip ${state}`}>{label ?? (key ? t(key) : state)}</span>;
}

// ---- modal -----------------------------------------------------------------

export function Modal(props: {
  open: boolean;
  /** Escape / backdrop-click-to-close is disabled while false (one-time token screens). */
  dismissable?: boolean;
  onClose: () => void;
  labelledBy: string;
  children: ReactNode;
  wide?: boolean;
  overlayClassName?: string;
  dialogClassName?: string;
  dialogStyle?: CSSProperties;
  dialogEdge?: ReactNode;
  belowDialog?: ReactNode;
}) {
  const {
    open,
    dismissable = true,
    onClose,
    labelledBy,
    children,
    wide,
    overlayClassName,
    dialogClassName,
    dialogStyle,
    dialogEdge,
    belowDialog,
  } = props;
  const dialogRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const prevFocus = document.activeElement as HTMLElement | null;
    dialogRef.current?.focus();
    return () => {
      prevFocus?.focus?.();
    };
  }, [open]);

  useEffect(() => {
    if (!open || !dismissable) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, dismissable, onClose]);
  if (!open) return null;
  const overlayCls = ["overlay", overlayClassName ?? ""].filter(Boolean).join(" ");
  const cls = ["dialog", "fade", wide ? "dialog-wide" : "", dialogClassName ?? ""]
    .filter(Boolean)
    .join(" ");
  const content = (
    <div
      className={overlayCls}
      role="dialog"
      aria-modal="true"
      aria-labelledby={labelledBy}
      // mousedown (not click): a text-selection drag starting inside the
      // dialog must not close it when released on the backdrop.
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        className={cls}
        style={dialogStyle}
      >
        {dialogEdge}
        {children}
      </div>
      {belowDialog}
    </div>
  );
  return typeof document !== "undefined" ? createPortal(content, document.body) : content;
}

// ---- form bits -------------------------------------------------------------

export function ErrorMsg({ text }: { text: string }) {
  if (!text) return null;
  return (
    <div className="msg err" role="status">{text}</div>
  );
}

/** Temporarily flips a button into its busy state during async work. */
export function setButtonBusy(
  btn: HTMLButtonElement | null,
  busyText: string,
): () => void {
  if (!btn) return () => undefined;
  const original = btn.textContent;
  btn.dataset.label = original ?? "";
  btn.textContent = busyText;
  btn.classList.add("is-loading");
  btn.disabled = true;
  return () => {
    btn.classList.remove("is-loading");
    btn.disabled = false;
    if (btn.dataset.label) btn.textContent = btn.dataset.label;
    void original;
  };
}

/** Clipboard fallback for non-secure contexts (LAN http://, e.g. the owner
 * testing http://192.168.x.x:45180) where `navigator.clipboard` is undefined,
 * and for transient write failures (permission denial, focus loss). Copies via
 * a hidden offscreen textarea + document.execCommand("copy") — still allowed
 * on non-secure origins inside a user gesture. Returns a REAL boolean: callers
 * must never toast success unless this is true. */
function legacyCopyText(text: string): boolean {
  let ta: HTMLTextAreaElement | null = null;
  try {
    ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.setAttribute("aria-hidden", "true");
    // Offscreen but rendered & focusable — display:none breaks selection.
    ta.style.position = "fixed";
    ta.style.top = "-1000px";
    ta.style.left = "-1000px";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    // Preserve the user's current selection (e.g. text they were highlighting).
    const sel = document.getSelection();
    const savedRange = sel && sel.rangeCount > 0 ? sel.getRangeAt(0) : null;
    ta.focus();
    ta.select();
    ta.setSelectionRange(0, text.length);
    const ok = document.execCommand("copy");
    if (savedRange && sel) {
      sel.removeAllRanges();
      sel.addRange(savedRange);
    }
    return ok;
  } catch {
    return false;
  } finally {
    if (ta) ta.remove();
  }
}

export async function copyText(text: string, note?: string): Promise<boolean> {
  // 1) Async Clipboard API — secure contexts only.
  let apiOk = false;
  try {
    if (typeof navigator.clipboard?.writeText === "function") {
      await navigator.clipboard.writeText(text);
      apiOk = true;
    }
  } catch {
    apiOk = false;
  }
  // 2) execCommand fallback — non-secure contexts (LAN http), denied
  //    permissions, or any transient failure of (1).
  const ok = apiOk || legacyCopyText(text);
  if (ok) {
    toast(note ?? tNow("common.copied"));
  } else {
    toast(tNow("common.copyFailed"));
  }
  return ok;
}
