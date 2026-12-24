import { fmtChatTime } from "../../lib/format";
import { useDashboardClock } from "../../lib/useDashboardClock";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type SyntheticEvent,
} from "react";
import {
  getResourceTempLink,
  getResourceThumbUrl,
  type ResourceTempLinkResult,
} from "../../lib/api";
import {
  extractUrls,
  fileName,
  isImageUrl,
  resourceKind,
  resourceLabel,
} from "../../lib/resources";
import { fmtFileSize } from "../../lib/format";
import { useLang } from "../../lib/i18n";
import type { ReplyToMeta } from "../../types";
import {
  CheckIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CopyIcon,
  DownloadIcon,
  EyeIcon,
  FileTextIcon,
  LinkIcon,
  PlayIcon,
  PrinterIcon,
  ReplyIcon,
  RefreshIcon,
  ResourceKindIcon,
  XIcon,
} from "../common/Icons";
import { copyText, toast } from "../common/ui";
import { Muse4aiAvatar, resolveM4aAvatarUrl } from "../common/Muse4aiAvatar";
import { previewKindOf, type PdfActions } from "./previewKind";

// video.js + react-markdown are heavy: load the preview renderers only when a
// gallery modal actually opens (keeps the initial chat bundle lean).
const ResourcePreviewBody = lazy(() =>
  import("./ResourcePreview").then((m) => ({ default: m.ResourcePreviewBody })),
);

function PreviewSuspenseFallback() {
  const { t } = useLang();
  return (
    <div className="res-state">
      <span className="res-spinner" aria-hidden="true" />
      <span className="res-state-text">{t("res.loadingPreview")}</span>
    </div>
  );
}

// ---- status ticks (message states) ----------------------------------------

export function Ticks({ state }: { state: string }) {
  const { t } = useLang();
  const stroke = "currentColor";
  if (state === "done") {
    const label = t("ticks.done");
    return (
      <span className="ticks ticks-done" role="img" aria-label={label} title={label}>
        <svg width="17" height="12" viewBox="0 0 20 12" fill="none" aria-hidden="true">
          <path d="M1 6.5l3.5 3.5L11 2.5" stroke={stroke} strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" />
          <path d="M8.5 6.5L12 10l6.5-7.5" stroke={stroke} strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" opacity="0.55" />
        </svg>
      </span>
    );
  }
  if (state === "failed") {
    const label = t("ticks.failed");
    return (
      <span className="ticks ticks-failed" role="img" aria-label={label} title={label}>
        <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
          <path d="M2 2l8 8M10 2l-8 8" stroke={stroke} strokeWidth="1.75" strokeLinecap="round" />
        </svg>
      </span>
    );
  }
  if (state === "pending" || state === "sending") {
    const label = t("ticks.pending");
    return <span className="ticks tick-spin" role="status" aria-label={label} title={label} />;
  }
  if (state === "expired") {
    const label = t("ticks.expired");
    return (
      <span className="ticks ticks-expired" role="img" aria-label={label} title={label}>
        <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
          <circle cx="6" cy="6" r="4.6" stroke={stroke} strokeWidth="1.5" />
          <path d="M6 3.6V6l1.8 1.2" stroke={stroke} strokeWidth="1.5" strokeLinecap="round" />
        </svg>
      </span>
    );
  }
  const label = t("ticks.pending");
  return (
    <span className="ticks ticks-pending" role="img" aria-label={label} title={label}>
      <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
        <circle cx="6" cy="6" r="4.6" stroke={stroke} strokeWidth="1.5" strokeDasharray="2.2 1.8" />
      </svg>
    </span>
  );
}

// ---- bubble ----------------------------------------------------------------

export interface BubbleProps {
  side: "owner" | "muse";
  /** sender dot color (group rooms); muse 1:1 rooms omit it */
  dotColor?: string;
  /** optional Muse4AI avatar index (0-7) shown instead of dotColor */
  avatar?: number | null;
  who?: string;
  /** optional badge rendered inline in the bubble header (e.g. notify kind) */
  headerBadge?: ReactNode;
  timeLabel?: string;
  /** full date + seconds + timezone shown on `.when` hover */
  timeTitle?: string;
  timeIso?: string;
  /** owner 1:1 → OwnerState · group → BatchState; renders ticks */
  state?: string;
  /** extra status sentence under the footer */
  statusText?: string | null;
  failed?: boolean;
  /** text copied when user clicks the hover/focus-within copy action */
  copyValue?: string;
  /** verbose notes hidden behind a toggle button in the footer */
  notes?: string | null;
  loadVerbose?: () => Promise<string>;
  /** quoted parent message rendered above the bubble body */
  replyTo?: ReplyToMeta | null;
  /** click handler for the Reply button in the footer */
  onReply?: () => void;
  /** click handler for the Owner approve ("Chủ duyệt") button in production group chats */
  onOwnerApprove?: () => void;
  onRetry?: () => void;
  children?: ReactNode;
  /** muted params line under owner bubbles */
  footer?: ReactNode;
  /** optional action row (e.g. Retry button) rendered below the bubble */
  after?: ReactNode;
}

function BubbleTime({ title, iso }: { title?: string; iso: string }) {
  const { lang } = useLang();
  const now = useDashboardClock();
  return <time className="when" title={title} dateTime={iso}>{fmtChatTime(iso, lang, now)}</time>;
}

export function MessageBubble(p: BubbleProps) {
  const [copied, setCopied] = useState(false);
  const [verboseOpen, setVerboseOpen] = useState(false);
  const [remoteVerbose, setRemoteVerbose] = useState<string | null>(null);
  const [verboseLoading, setVerboseLoading] = useState(false);
  const [verboseError, setVerboseError] = useState<string | null>(null);
  const { t } = useLang();

  async function handleCopy() {
    if (!p.copyValue) return;
    const ok = await copyText(p.copyValue, t("msg.copiedContent"));
    if (ok) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    }
  }

  const hasNotes = Boolean(p.loadVerbose || (p.notes && p.notes.trim().length > 0));
  async function toggleVerbose() {
    const next = !verboseOpen;
    setVerboseOpen(next);
    if (!next || !p.loadVerbose || remoteVerbose !== null || verboseLoading) return;
    setVerboseLoading(true);
    setVerboseError(null);
    try { setRemoteVerbose(await p.loadVerbose()); }
    catch (error) { setVerboseError(String(error)); }
    finally { setVerboseLoading(false); }
  }

  const copyBtn = p.copyValue ? (
    <button
      type="button"
      className={`bubble-foot-btn bubble-copy${copied ? " copied" : ""}`}
      onClick={handleCopy}
      title={t("msg.copyAria")}
      aria-label={t("msg.copyAria")}
    >
      {copied ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
      <span>{copied ? t("common.copied") : t("common.copy")}</span>
    </button>
  ) : null;

  const replyBtn = p.onReply ? (
    <button
      type="button"
      className="bubble-foot-btn bubble-reply-btn"
      onClick={p.onReply}
      title={t("msg.replyAria")}
      aria-label={t("msg.replyAria")}
    >
      <ReplyIcon size={12} />
      <span>{t("msg.reply")}</span>
    </button>
  ) : null;

  const ownerApproveBtn = p.onOwnerApprove ? (
    <button
      type="button"
      className="bubble-foot-btn bubble-owner-approve-btn"
      onClick={p.onOwnerApprove}
      title={t("msg.ownerApproveAria")}
      aria-label={t("msg.ownerApproveAria")}
    >
      <CheckIcon size={12} />
      <span>{t("msg.ownerApprove")}</span>
    </button>
  ) : null;

  const retryBtn = p.onRetry ? (
    <button
      type="button"
      className="bubble-foot-btn bubble-retry-inline-btn"
      onClick={p.onRetry}
      title={t("common.retry")}
      aria-label={t("common.retry")}
    >
      <RefreshIcon size={12} />
      <span>{t("common.retry")}</span>
    </button>
  ) : null;

  const verboseBtn = hasNotes ? (
    <button
      type="button"
      className={`bubble-foot-btn bubble-verbose-btn${verboseOpen ? " active" : ""}`}
      onClick={() => void toggleVerbose()}
      aria-expanded={verboseOpen}
      title={t("msg.verboseAria")}
      aria-label={t("msg.verboseAria")}
    >
      <FileTextIcon size={12} />
      <span>{t("msg.verbose")}</span>
    </button>
  ) : null;

  const tickState = p.state === "processing" || (p.side === "muse" && (p.state === "pending" || p.state === "sending"))
    ? undefined
    : p.state;
  const hasFoot = Boolean(tickState || p.timeLabel || copyBtn || replyBtn || ownerApproveBtn || retryBtn || verboseBtn);

  return (
    <div className={`bubble ${p.side}${p.failed ? " failed" : ""}`}>
      {(p.who !== undefined || p.headerBadge) && (
        <div className="meta">
          {p.who !== undefined && (
            <>
              {resolveM4aAvatarUrl(p.avatar) ? (
                <Muse4aiAvatar alias={p.who} avatar={p.avatar} size={20} className="m4a-bubble-avatar" />
              ) : (
                <i
                  className="who-dot"
                  style={{ background: p.dotColor ?? "var(--color-accent)" }}
                />
              )}
              <span className="who">{p.who}</span>
            </>
          )}
          {p.headerBadge}
        </div>
      )}

      <div className="bubble-body-row">
        <div className="bubble-content">
          {p.replyTo && (
            <div className="bubble-reply-quote">
              <span className="bubble-reply-sender">{p.replyTo.sender}</span>
              {p.replyTo.excerpt && (
                <span className="bubble-reply-excerpt">{p.replyTo.excerpt}</span>
              )}
            </div>
          )}
          {p.children}
        </div>
      </div>

      {hasFoot && (
        <div className={`bubble-foot${p.side === "muse" ? " muse-flow" : ""}`}>
          {/* Owner bubbles (right side): actions (copy · reply · verbose)
           * cluster on the LEFT, timestamp + ticks pushed to the RIGHT.
           * Muse bubbles (left side): single flow — status ticks → timestamp
           * → actions, per owner layout rule. Clusters wrap internally when
           * the bubble gets too narrow. */}
          {p.side === "muse" ? (
            <>
              <div className="bubble-foot-status">
                {tickState ? <Ticks state={tickState} /> : null}
                {p.timeLabel && (p.timeIso ? (
                  <BubbleTime title={p.timeTitle} iso={p.timeIso} />
                ) : (
                  <span className="when" title={p.timeTitle || undefined}>
                    {p.timeLabel}
                  </span>
                ))}
              </div>
              <div className="bubble-foot-actions">
                {verboseBtn}
                {copyBtn}
                {retryBtn ?? replyBtn}
                {ownerApproveBtn}
              </div>
            </>
          ) : (
            <>
              <div className="bubble-foot-actions">
                {copyBtn}
                {retryBtn ?? replyBtn}
                {ownerApproveBtn}
                {verboseBtn}
              </div>
              <div className="bubble-foot-status">
                {p.timeLabel && (p.timeIso ? (
                  <BubbleTime title={p.timeTitle} iso={p.timeIso} />
                ) : (
                  <span className="when" title={p.timeTitle || undefined}>
                    {p.timeLabel}
                  </span>
                ))}
                {tickState ? <Ticks state={tickState} /> : null}
              </div>
            </>
          )}
        </div>
      )}

      {verboseOpen && hasNotes && (
        <div className="bubble-verbose-notes" aria-busy={verboseLoading}>
          {p.notes}
          {verboseLoading && <span role="status">{t("ov.loading")}</span>}
          {verboseError && <span role="alert">{verboseError}</span>}
          {remoteVerbose && <pre>{remoteVerbose}</pre>}
        </div>
      )}

      {p.footer && <div className="paramsline">{p.footer}</div>}
      {p.statusText && <div className="statusline">{p.statusText}</div>}
      {p.after}
    </div>
  );
}

// ---- gateway / resource cards + gallery -------------------------------------

async function triggerFileDownload(url: string, name: string) {
  try {
    const res = await fetch(url);
    if (res.ok) {
      const blob = await res.blob();
      const objUrl = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = objUrl;
      a.download = name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(objUrl), 5000);
      return;
    }
  } catch {
    // CORS or network fetch blocked: fall back to direct browser download/tab
  }
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.target = "_blank";
  a.rel = "noreferrer noopener";
  document.body.appendChild(a);
  a.click();
  a.remove();
}

/** Download flow shared by the card button row and the gallery action row. */
function useResourceDownload(path: string, name: string) {
  const { t } = useLang();
  const [downloading, setDownloading] = useState(false);

  const download = useCallback(async () => {
    if (downloading) return;
    setDownloading(true);
    try {
      const res = await getResourceTempLink(path);
      if (res?.link) {
        await triggerFileDownload(res.link, name);
      } else if (res?.notConfigured) {
        toast(t("res.notConfiguredErr"));
      } else {
        toast(t("res.downloadErr", { err: res?.error ?? t("api.failed") }));
      }
    } finally {
      setDownloading(false);
    }
  }, [path, name, downloading, t]);

  return { downloading, download };
}

// ---- media frame dimensions (kills the 16:9→real-ratio jump) ---------------
// Once an image has loaded once, its natural size is remembered (memory +
// localStorage) so the reserved frame can use the exact aspect ratio on every
// later render instead of the 16:9 default.

const DIMS_STORAGE_KEY = "muse_res_dims_v1";
const DIMS_STORAGE_MAX = 400;
const dimsByPath = new Map<string, { w: number; h: number }>();

// Compact media frames (Telegram-style): the reserved frame never gets taller
// than FRAME_MAX_HEIGHT — portrait media shrinks the frame's width instead of
// growing its height. Values mirror .res-card max-width in app.css.
const CARD_MAX_WIDTH = 384; // 24rem
const FRAME_MAX_HEIGHT = 240;

try {
  const raw = localStorage.getItem(DIMS_STORAGE_KEY);
  if (raw) {
    const parsed = JSON.parse(raw) as Record<string, { w: number; h: number }>;
    for (const [k, v] of Object.entries(parsed)) {
      if (v && typeof v.w === "number" && typeof v.h === "number") dimsByPath.set(k, v);
    }
  }
} catch {
  // corrupt storage — start fresh, writes below recreate it
}

function rememberDims(path: string, d: { w: number; h: number }): void {
  try {
    const raw = localStorage.getItem(DIMS_STORAGE_KEY);
    const obj = raw ? (JSON.parse(raw) as Record<string, { w: number; h: number }>) : {};
    obj[path] = d;
    const keys = Object.keys(obj);
    if (keys.length > DIMS_STORAGE_MAX) {
      for (const k of keys.slice(0, keys.length - DIMS_STORAGE_MAX + 50)) delete obj[k];
    }
    localStorage.setItem(DIMS_STORAGE_KEY, JSON.stringify(obj));
  } catch {
    // quota or privacy mode — in-memory cache still works
  }
}

function ResourceCard({ path, onOpen }: { path: string; onOpen: () => void }) {
  const { lang, t } = useLang();
  const [temp, setTemp] = useState<ResourceTempLinkResult | null>(null);
  const [thumbUrl, setThumbUrl] = useState<string | null | undefined>(undefined);
  const [fullReady, setFullReady] = useState(false);
  const [dims, setDims] = useState<{ w: number; h: number } | null>(
    () => dimsByPath.get(path) ?? null,
  );
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const { downloading, download } = useResourceDownload(path, fileName(path));
  const extKind = resourceKind(path);
  const kind = resourceKind(path, temp?.mime_type);
  const previewKind = previewKindOf(path, temp?.mime_type);
  const isDocPreviewable =
    previewKind === "md" ||
    previewKind === "text" ||
    previewKind === "json" ||
    previewKind === "pdf" ||
    previewKind === "binary";

  useEffect(() => {
    let cancelled = false;
    setTemp(null);
    setThumbUrl(undefined);
    setFullReady(false);
    setDims(dimsByPath.get(path) ?? null);
    if (extKind !== "image") {
      void getResourceTempLink(path).then((res) => {
        if (!cancelled) setTemp(res);
      });
    }
    return () => {
      cancelled = true;
    };
  }, [path, extKind]);

  useEffect(() => {
    if (kind !== "image" && kind !== "video") return;
    let cancelled = false;
    void getResourceThumbUrl(path, "card").then((url) => {
      if (!cancelled) setThumbUrl(url);
    });
    return () => {
      cancelled = true;
    };
  }, [path, kind]);

  const onFullImageLoad = (e: SyntheticEvent<HTMLImageElement>) => {
    const img = e.currentTarget;
    if (img.naturalWidth && img.naturalHeight) {
      const d = { w: img.naturalWidth, h: img.naturalHeight };
      dimsByPath.set(path, d);
      rememberDims(path, d);
      setDims(d);
    }
    setFullReady(true);
  };

  const name = fileName(path);
  const link = temp?.link ?? null;

  const frameStyle = useMemo(() => {
    if (!dims) return undefined;
    const ratio = dims.w / dims.h;
    const width = Math.min(CARD_MAX_WIDTH, Math.round(FRAME_MAX_HEIGHT * ratio));
    return {
      aspectRatio: `${dims.w} / ${dims.h}`,
      width: `${width}px`,
      maxWidth: "100%",
      marginInline: "auto",
    };
  }, [dims]);

  const hoverPlay = () => {
    const v = videoRef.current;
    if (v) void v.play().catch(() => undefined);
  };
  const hoverReset = () => {
    const v = videoRef.current;
    if (v) {
      v.pause();
      try {
        v.currentTime = 0;
      } catch {
        // metadata not seekable yet — harmless
      }
    }
  };

  return (
    <div className="res-card">
      {(kind === "image" || kind === "video") && (
        <button
          type="button"
          className="res-media-thumb"
          style={frameStyle}
          onClick={onOpen}
          title={name}
          aria-label={t("res.previewModalTitle", { name })}
        >
          {/* Frame always mounts so the card keeps its height while the
           * thumb / video temp link is still loading. */}
          <span className="res-media-frame" style={frameStyle}>
            {kind === "video" && thumbUrl && (
              <img
                className="res-media-lqip"
                src={thumbUrl}
                alt=""
                aria-hidden="true"
                draggable={false}
              />
            )}
            {kind === "image" && thumbUrl && (
              <img
                src={thumbUrl}
                alt={name}
                loading="lazy"
                draggable={false}
                className={fullReady ? "res-media-full" : "res-media-full is-loading"}
                onLoad={onFullImageLoad}
              />
            )}
            {kind === "video" && link && (
              <>
                <video
                  ref={videoRef}
                  src={link}
                  preload="metadata"
                  muted
                  playsInline
                  tabIndex={-1}
                  onMouseEnter={hoverPlay}
                  onMouseLeave={hoverReset}
                />
                <span className="res-play-overlay" aria-hidden="true">
                  <PlayIcon size={20} />
                </span>
              </>
            )}
            {kind === "image" && thumbUrl === null && (
              <span className="res-media-fallback" aria-label={name}>
                <ResourceKindIcon path={path} mimeType={temp?.mime_type} size={24} />
                <span>{name}</span>
              </span>
            )}
            {((kind === "image" && thumbUrl === undefined) || (kind === "video" && !link)) && (
              <span className="res-media-skeleton" aria-hidden="true" />
            )}
          </span>
        </button>
      )}

      {link && kind === "audio" && (
        <audio className="res-media-audio" controls preload="metadata" src={link} />
      )}

      {isDocPreviewable ? (
        <button
          type="button"
          className="res-card-info res-card-preview-trigger"
          onClick={onOpen}
          title={t("res.previewModalTitle", { name })}
          aria-label={t("res.previewModalTitle", { name })}
        >
          <span className="res-doc-badge" aria-hidden="true">
            <ResourceKindIcon path={path} mimeType={temp?.mime_type} size={16} />
          </span>
          <span className="res-card-info-meta">
            <span className="res-name" title={name}>{name}</span>
            <span className="res-kind">
              {resourceLabel(path, lang, temp?.mime_type)}
              {temp?.size != null ? ` · ${fmtFileSize(temp.size, lang)}` : ""}
            </span>
          </span>
        </button>
      ) : (
        <div className="res-card-info">
          <span className="res-name" title={name}>{name}</span>
          <span className="res-kind">
            {resourceLabel(path, lang, temp?.mime_type)}
            {temp?.size != null ? ` · ${fmtFileSize(temp.size, lang)}` : ""}
          </span>
        </div>
      )}

      <div className="res-actions">
        {isDocPreviewable && (
          <button
            type="button"
            className="btn-quiet res-action-pill res-preview-btn"
            title={t("res.previewModalTitle", { name })}
            aria-label={`${t("res.openPreview")} ${name}`}
            onClick={onOpen}
          >
            <EyeIcon size={13} />
            <span>{t("res.openPreview")}</span>
          </button>
        )}
        <button
          type="button"
          className="btn-quiet res-action-pill"
          title={t("res.copyPathTitle")}
          aria-label={t("res.copyPathAria", { name })}
          onClick={() => copyText(path, t("res.copyPathToast"))}
        >
          <CopyIcon size={13} />
          <span className="hide-xs">{t("res.copy")}</span>
        </button>
        <button
          type="button"
          className="btn-quiet res-action-pill"
          disabled={downloading}
          title={t("res.download")}
          aria-label={`${t("res.download")} ${name}`}
          onClick={() => void download()}
        >
          <DownloadIcon size={13} />
          <span className="hide-xs">{downloading ? t("res.downloading") : t("res.download")}</span>
        </button>
      </div>

      {temp?.notConfigured && (
        <div className="res-config-hint">{t("res.notConfiguredHint")}</div>
      )}
    </div>
  );
}

// ---- gallery / lightbox (full-bleed, floating glass chrome) --------------------

const CHROME_HIDE_MS = 2500;
const HINT_HIDE_MS = 4500;

function linkPhaseOf(
  temp: ResourceTempLinkResult | null,
): "loading" | "ready" | "error" | "not-configured" {
  if (!temp) return "loading";
  if (temp.notConfigured) return "not-configured";
  return temp.link ? "ready" : "error";
}

export function ResourceGallery({
  paths,
  index,
  onNavigate,
  onClose,
}: {
  paths: string[];
  index: number;
  onNavigate: (idx: number) => void;
  onClose: () => void;
}) {
  const { lang, t } = useLang();
  const [thumbs, setThumbs] = useState<Map<string, ResourceTempLinkResult>>(new Map());
  const [imagePreviewUrls, setImagePreviewUrls] = useState<Map<string, string | null>>(new Map());
  const [imageCardUrls, setImageCardUrls] = useState<Map<string, string | null>>(new Map());
  const [attempt, setAttempt] = useState(0);
  const [chromeVisible, setChromeVisible] = useState(true);
  const [hintVisible, setHintVisible] = useState(true);
  const [ready, setReady] = useState(false);
  const [stalePath, setStalePath] = useState<string | null>(null);
  const printRef = useRef<PdfActions | null>(null);
  const staleActionsRef = useRef<PdfActions | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const stripRef = useRef<HTMLDivElement | null>(null);
  const chromeTimer = useRef<number | null>(null);

  const total = paths.length;
  const clamped = Math.min(Math.max(index, 0), total - 1);
  const path = paths[clamped];
  const name = fileName(path);
  const extPreviewKind = previewKindOf(path);
  const temp = extPreviewKind === "image" ? null : (thumbs.get(path) ?? null);
  const previewKind = previewKindOf(path, temp?.mime_type);
  const { downloading, download } = useResourceDownload(path, name);

  // Prefetch cached preview/card thumbs for images, and temp links ONLY for
  // non-image resources (video/audio/pdf/text). Nav is instant.
  const pathsKey = paths.join("\n");
  useEffect(() => {
    let cancelled = false;
    const force = attempt > 0;
    const prefetchImageThumbs = (p: string) => {
      void getResourceThumbUrl(p, "preview", { force }).then((url) => {
        if (!cancelled) setImagePreviewUrls((prev) => new Map(prev).set(p, url));
      });
      void getResourceThumbUrl(p, "card", { force }).then((url) => {
        if (!cancelled) setImageCardUrls((prev) => new Map(prev).set(p, url));
      });
    };
    for (const p of pathsKey.split("\n")) {
      if (previewKindOf(p) === "image") {
        prefetchImageThumbs(p);
      } else {
        void getResourceTempLink(p).then((res) => {
          if (cancelled) return;
          setThumbs((prev) => new Map(prev).set(p, res));
          if (res.mime_type && previewKindOf(p, res.mime_type) === "image") {
            prefetchImageThumbs(p);
          }
        });
      }
    }
    return () => {
      cancelled = true;
    };
  }, [pathsKey, attempt]);

  // Keep the previous media mounted (dimmed) until the new one is displayed —
  // no blank flash while the next thumb / temp link / content is fetching.
  const prevPathRef = useRef(path);
  useEffect(() => {
    if (prevPathRef.current !== path) {
      setStalePath(prevPathRef.current);
      setReady(false);
      prevPathRef.current = path;
    }
  }, [path]);
  useEffect(() => {
    if (ready) setStalePath(null);
  }, [ready]);
  const markReady = useCallback(() => setReady(true), []);

  // Escape closes; ←/→ navigate siblings when the message has >1 attachments.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        onClose();
      } else if (e.key === "ArrowLeft" && total > 1) {
        onNavigate((clamped - 1 + total) % total);
      } else if (e.key === "ArrowRight" && total > 1) {
        onNavigate((clamped + 1) % total);
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [clamped, total, onClose, onNavigate]);

  // Focus the lightbox on open; restore focus to the trigger on close.
  useEffect(() => {
    const prevFocus = document.activeElement as HTMLElement | null;
    rootRef.current?.focus();
    return () => {
      prevFocus?.focus?.();
    };
  }, []);

  // Floating chrome auto-hides after ~2.5s without pointer activity.
  useEffect(() => {
    const wake = () => {
      setChromeVisible(true);
      if (chromeTimer.current != null) window.clearTimeout(chromeTimer.current);
      chromeTimer.current = window.setTimeout(() => setChromeVisible(false), CHROME_HIDE_MS);
    };
    wake();
    const el = rootRef.current;
    el?.addEventListener("mousemove", wake);
    el?.addEventListener("touchstart", wake, { passive: true });
    const hintTimer = window.setTimeout(() => setHintVisible(false), HINT_HIDE_MS);
    return () => {
      el?.removeEventListener("mousemove", wake);
      el?.removeEventListener("touchstart", wake);
      if (chromeTimer.current != null) window.clearTimeout(chromeTimer.current);
      window.clearTimeout(hintTimer);
    };
  }, []);

  // Keep the active filmstrip thumb in view while navigating.
  useEffect(() => {
    const active = stripRef.current?.querySelector<HTMLElement>(".res-thumb.active");
    active?.scrollIntoView({ block: "nearest", inline: "center", behavior: "smooth" });
  }, [clamped, thumbs, imageCardUrls]);

  const downloadSlot = (
    <button
      type="button"
      className="btn"
      aria-label={downloading ? t("res.downloading") : t("res.download")}
      disabled={downloading}
      onClick={() => void download()}
    >
      <DownloadIcon size={14} />
      <span>{downloading ? t("res.downloading") : t("res.download")}</span>
    </button>
  );

  const renderBody = (bodyPath: string, stale: boolean) => {
    const tt = thumbs.get(bodyPath) ?? null;
    if (previewKindOf(bodyPath, tt?.mime_type) === "image") {
      const previewUrl = imagePreviewUrls.get(bodyPath);
      const imgPhase = previewUrl === undefined ? "loading" : previewUrl ? "ready" : "error";
      return (
        <ResourcePreviewBody
          key={bodyPath}
          path={bodyPath}
          link={previewUrl ?? null}
          linkPhase={imgPhase}
          onRetryTempLink={() => setAttempt((a) => a + 1)}
          downloadSlot={downloadSlot}
          pdfActionsRef={stale ? staleActionsRef : printRef}
          sizeHint={null}
          mimeType={tt?.mime_type ?? null}
          onReady={stale ? undefined : markReady}
        />
      );
    }
    return (
      <ResourcePreviewBody
        key={bodyPath}
        path={bodyPath}
        link={tt?.link ?? null}
        linkPhase={linkPhaseOf(tt)}
        linkError={tt?.error}
        onRetryTempLink={() => setAttempt((a) => a + 1)}
        downloadSlot={downloadSlot}
        pdfActionsRef={stale ? staleActionsRef : printRef}
        sizeHint={tt?.size ?? null}
        mimeType={tt?.mime_type ?? null}
        onReady={stale ? undefined : markReady}
      />
    );
  };

  const chromeClass = (base: string) => `${base}${chromeVisible ? "" : " is-off"}`;

  return (
    <div
      ref={rootRef}
      tabIndex={-1}
      className={`res-lightbox${chromeVisible ? "" : " chrome-hidden"}`}
      role="dialog"
      aria-modal="true"
      aria-labelledby="res-lightbox-title"
      onClick={(e) => {
        // Backdrop click closes: the lightbox root itself, the decorative
        // vignette, and the stage wrappers (letterbox area around the media).
        // Clicks on the media or any control bubble from deeper children and
        // never match these, so they keep the lightbox open.
        const el = e.target as HTMLElement;
        if (
          e.target === e.currentTarget ||
          el === stageRef.current ||
          el.classList.contains("res-vignette") ||
          el.classList.contains("res-stage-body") ||
          el.classList.contains("res-stage-under") ||
          el.classList.contains("res-stage-over")
        ) {
          onClose();
        }
      }}
    >
      <div className="res-vignette" aria-hidden="true" />

      <header className={chromeClass("res-chrome-top")}>
        <span id="res-lightbox-title" className="res-lightbox-title" title={name}>
          {name}
        </span>
        <span className="res-chrome-sep" aria-hidden="true">·</span>
        <span className="res-lightbox-sub">
          {resourceLabel(path, lang, temp?.mime_type)}
          {temp?.size != null ? ` · ${fmtFileSize(temp.size, lang)}` : ""}
        </span>
        {total > 1 && (
          <span className="res-lightbox-count">
            {clamped + 1} / {total}
          </span>
        )}
        <span className="grow" />
        <button
          type="button"
          className="btn-quiet"
          onClick={onClose}
          aria-label={t("res.closePreview")}
        >
          <XIcon size={16} />
        </button>
      </header>

      <div className="res-stage" ref={stageRef}>
        {total > 1 && (
          <button
            type="button"
            className="res-lightbox-nav res-lightbox-nav-prev"
            onClick={() => onNavigate((clamped - 1 + total) % total)}
            aria-label={t("res.prev")}
            title={t("res.prev")}
          >
            <ChevronLeftIcon size={20} />
          </button>
        )}
        <Suspense fallback={<PreviewSuspenseFallback />}>
          <div className="res-stage-body">
            {stalePath && stalePath !== path && (
              <div className="res-stage-under" aria-hidden="true">
                {renderBody(stalePath, true)}
              </div>
            )}
            <div className="res-stage-over">{renderBody(path, false)}</div>
          </div>
        </Suspense>
        {total > 1 && (
          <button
            type="button"
            className="res-lightbox-nav res-lightbox-nav-next"
            onClick={() => onNavigate((clamped + 1) % total)}
            aria-label={t("res.next")}
            title={t("res.next")}
          >
            <ChevronRightIcon size={20} />
          </button>
        )}
      </div>

      <aside className={chromeClass("res-chrome-actions")}>
        {downloadSlot}
        {previewKind === "pdf" && (
          <>
            <button
              type="button"
              className="btn-ghost"
              onClick={() => printRef.current?.print()}
              disabled={downloading}
            >
              <PrinterIcon size={14} />
              <span>{t("res.print")}</span>
            </button>
            <button
              type="button"
              className="btn-ghost"
              onClick={() => printRef.current?.openInNewTab()}
              title={t("res.openPreview")}
            >
              {t("res.openPreview")}
            </button>
          </>
        )}
      </aside>

      {total > 1 && (
        <div className={chromeClass("res-filmstrip")} ref={stripRef}>
          {paths.map((p, i) => {
            const tt = thumbs.get(p) ?? null;
            const k = previewKindOf(p, tt?.mime_type);
            const thumbLink = tt?.link ?? null;
            const imgThumb = k === "image" ? (imageCardUrls.get(p) ?? imagePreviewUrls.get(p) ?? null) : null;
            return (
              <button
                key={p}
                type="button"
                className={`res-thumb${i === clamped ? " active" : ""}`}
                onClick={() => onNavigate(i)}
                aria-label={fileName(p)}
                aria-current={i === clamped ? "true" : undefined}
                title={fileName(p)}
              >
                {k === "image" && imgThumb ? (
                  <img src={imgThumb} alt="" loading="lazy" draggable={false} />
                ) : thumbLink && k === "video" ? (
                  <video src={thumbLink} preload="metadata" muted playsInline tabIndex={-1} />
                ) : (
                  <span className="res-thumb-chip" aria-hidden="true">
                    <ResourceKindIcon path={p} mimeType={tt?.mime_type} size={22} />
                  </span>
                )}
              </button>
            );
          })}
        </div>
      )}

      <div
        className={`res-hint${hintVisible && chromeVisible ? "" : " is-off"}${total > 1 ? " has-strip" : ""}`}
        aria-hidden="true"
      >
        {t("res.hint")}
      </div>
    </div>
  );
}

const GW_PATH_RE = /gw:\/\/[^\s<>"')\]}`/]+\/[^\s<>"')\]}`]+/gi;

/** Extracts deduplicated `gw://<id>/<filename>` paths embedded directly in message text. */
export function extractGatewayPathsFromText(text: string): string[] {
  if (!text || !text.includes("gw://")) return [];
  const matches = text.match(GW_PATH_RE) ?? [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of matches) {
    const cleaned = raw.replace(/[.,;:!?]+$/, "");
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
  }
  return out;
}

export function ResourceCards({ paths }: { paths: string[] }) {
  const [openIdx, setOpenIdx] = useState<number | null>(null);
  if (paths.length === 0) return null;
  const uniquePaths = [...new Set(paths.filter(Boolean))];
  if (uniquePaths.length === 0) return null;
  const activeIdx = openIdx != null && openIdx < uniquePaths.length ? openIdx : null;
  return (
    <>
      <div className="res-list">
        {uniquePaths.map((path, idx) => (
          <ResourceCard key={path} path={path} onOpen={() => setOpenIdx(idx)} />
        ))}
      </div>
      {activeIdx != null && (
        <ResourceGallery
          paths={uniquePaths}
          index={activeIdx}
          onNavigate={setOpenIdx}
          onClose={() => setOpenIdx(null)}
        />
      )}
    </>
  );
}

/** Inline previews for any http(s) links carried in text/notes. */
export function UrlPreviews({ text }: { text: string }) {
  const { t } = useLang();
  const urls = [...new Set(extractUrls(text))];
  if (urls.length === 0) return null;
  return (
    <div className="url-previews">
      {urls.map((u) =>
        isImageUrl(u) ? (
          <a key={u} href={u} target="_blank" rel="noreferrer noopener" className="url-img">
            <img src={u} alt={t("msg.imgPreviewAlt")} loading="lazy" />
          </a>
        ) : (
          <a key={u} href={u} target="_blank" rel="noreferrer noopener" className="url-link">
            <LinkIcon size={12} />
            <span>{u.length > 64 ? u.slice(0, 64) + "…" : u}</span>
          </a>
        ),
      )}
    </div>
  );
}
