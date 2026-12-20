import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ChangeEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { MAX_ATTACH_FILES, mergeAttachmentFiles } from "../../lib/resources";
import { fmtFileSize } from "../../lib/format";
import { useLang } from "../../lib/i18n";
import { parseMentionSpans, splitMentionSegments } from "../../lib/mentions";
import type { ActionMode, MessageParams, RelayMessageAction, ReplyToMeta } from "../../types";
import {
  ChevronDownIcon,
  ImageIcon,
  MessageIcon,
  PaperclipIcon,
  ReplyIcon,
  SendIcon,
  SlidersIcon,
  VideoIcon,
  XIcon,
} from "../common/Icons";
import { ErrorMsg } from "../common/ui";

const MAX_PROMPT_LEN = 6000;
const THREAD_RE = /^[A-Za-z0-9_-]{1,64}$/;
const SLASH_COMMANDS = ["usage", "version", "watcher", "new", "stop"] as const;
type SlashCommand = (typeof SLASH_COMMANDS)[number];

// One composer, three modes (default chat). Builds the exact params payload
// the submit_message contract validates server-side.
export function Composer(props: {
  placeholder: string;
  compact?: boolean;
  hidden?: boolean;
  onSend: (action: RelayMessageAction, params: MessageParams, files: File[]) => void | Promise<unknown>;
  /** enables /usage, /version, /watcher, /new, /stop slash-command autocomplete + action=command */
  slashCommands?: boolean;
  /** image/video modes are disabled in group / openai / mixed rooms */
  mediaModes?: boolean;
  showChatMode?: boolean;
  maxPromptLength?: number;
  mediaMaxPromptLength?: number;
  /** Hides Legacy Relay's per-message settings when the provider owns those options. */
  hideOptions?: boolean;
  attachmentLimits?: { count: number; megabytes: number; accept: string };
  waitForSend?: boolean;
  /** which action tabs to show (muse caps gate this in the direct channel) */
  allowedModes?: ActionMode[];
  /** hides the manual thread_id field when a conversation locks thread_id */
  hideThreadInput?: boolean;
  /** allows attaching up to 4 files (<= 50 MB) to upload to Gateway */
  allowAttachments?: boolean;
  /** optional controlled attachment list (used for room-wide drag & drop) */
  files?: File[];
  onFilesChange?: (files: File[]) => void;
  /** disables composing & sending (e.g. direct Muse channel not yet set up) */
  disabled?: boolean;
  /** banner rendered right above the composer shell while disabled */
  disabledBanner?: ReactNode;
  /** relay-group member names offered as @mention chips (@all always included) */
  mentionNames?: string[];
  /** muse_group rooms: a send without any @mention fans out to ZERO members
   * server-side (v8 group rules) — a silent no-op. When set, submit() blocks
   * with an inline i18n error and keeps the text for editing. */
  requireMention?: boolean;
  /** active parent message being replied to */
  replyTo?: ReplyToMeta | null;
  onCancelReply?: () => void;
  /** incrementing signal to focus the textarea (e.g. when Reply is clicked) */
  focusSignal?: number;
}) {
  const {
    mediaModes = true,
    hideThreadInput = false,
    allowAttachments = false,
    disabled = false,
    disabledBanner,
  } = props;
  const { lang, t } = useLang();
  const maxAttachments = props.attachmentLimits?.count ?? MAX_ATTACH_FILES;
  const sendInFlight = useRef(false);
  const [sending, setSending] = useState(false);

  const [mode, setMode] = useState<ActionMode>("chat");
  const maxPromptLength = (mode === "chat" ? undefined : props.mediaMaxPromptLength)
    ?? props.maxPromptLength ?? MAX_PROMPT_LEN;
  const showOptions = mediaModes && !props.hideOptions;
  const [prompt, setPrompt] = useState("");
  const [internalFiles, setInternalFiles] = useState<File[]>([]);
  const [ar, setAr] = useState("9:16");
  const [count, setCount] = useState(1);
  const [dur, setDur] = useState(8);
  const [thread, setThread] = useState("");
  const [resType, setResType] = useState("auto");
  const [outFmt, setOutFmt] = useState("auto");
  const [optsOpen, setOptsOpen] = useState(false);
  const [error, setError] = useState("");

  // v9 mention autocomplete: `mention` derives purely from the prompt + caret
  // (last unclosed `@token` before the caret); the popup lists @all + roster
  // names filtered by prefix. caret = -1 means "no detection" (right after a
  // programmatic insert) until the next real user interaction moves it.
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const mirrorRef = useRef<HTMLDivElement>(null);
  const [caret, setCaret] = useState(-1);
  const [mentionFocus, setMentionFocus] = useState(false);
  const [mentionIdx, setMentionIdx] = useState(0);
  const [mentionDismissed, setMentionDismissed] = useState(false);
  const mentionNames = props.mentionNames;
  const mention = useMemo(() => {
    if (!mentionNames || mentionNames.length === 0 || disabled || caret < 0) return null;
    const upTo = prompt.slice(0, caret);
    const at = upTo.lastIndexOf("@");
    if (at === -1) return null;
    const query = upTo.slice(at + 1);
    if (query.includes("@") || query.includes("\n")) return null;
    const ql = query.toLowerCase();
    const matches: string[] = [];
    if ("all".startsWith(ql)) matches.push("all");
    for (const name of mentionNames) {
      if (name.toLowerCase().startsWith(ql) && name.toLowerCase() !== "all") matches.push(name);
    }
    return { start: at, matches };
  }, [prompt, caret, mentionNames, disabled]);
  const mentionOpen =
    mention !== null && mention.matches.length > 0 && mentionFocus && !mentionDismissed;
  useEffect(() => {
    setMentionDismissed(false);
  }, [mention?.start]);
  useEffect(() => {
    if (mentionOpen) {
      setMentionIdx((i) => Math.min(i, Math.max(mention.matches.length - 1, 0)));
    }
  }, [mentionOpen, mention?.matches.length]);
  const [slashIdx, setSlashIdx] = useState(0);
  const [slashDismissed, setSlashDismissed] = useState(false);
  const slashMatches = useMemo(() => {
    if (!props.slashCommands || mode !== "chat" || disabled || caret < 0) return null;
    const upTo = prompt.slice(0, caret);
    if (!upTo.startsWith("/") || upTo.includes(" ") || upTo.includes("\n")) return null;
    const q = upTo.slice(1).toLowerCase();
    return SLASH_COMMANDS.filter((c) => c.startsWith(q));
  }, [props.slashCommands, mode, disabled, caret, prompt]);
  const slashOpen =
    slashMatches !== null && slashMatches.length > 0 && mentionFocus && !slashDismissed;
  useEffect(() => {
    setSlashDismissed(false);
  }, [prompt]);
  useEffect(() => {
    if (slashOpen && slashMatches) {
      setSlashIdx((i) => Math.min(i, Math.max(slashMatches.length - 1, 0)));
    }
  }, [slashOpen, slashMatches]);

  function applySlashCommand(cmd: SlashCommand) {
    const next = `/${cmd}`;
    setPrompt(next);
    setCaret(-1);
    setSlashIdx(0);
    setSlashDismissed(true);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(next.length, next.length);
    });
  }

  // The popup is portaled to document.body (fixed, above the textarea's top
  // edge): .composer-shell clips absolutely-positioned children with its
  // overflow:hidden, so anchoring inside the shell renders an invisible list.
  const [popupPos, setPopupPos] = useState<{ left: number; top: number } | null>(null);
  const updatePopupPos = useMemo(() => () => {
    const el = textareaRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    setPopupPos({
      left: Math.min(Math.max(r.left + 8, 8), Math.max(window.innerWidth - 190, 8)),
      top: r.top - 8,
    });
  }, []);
  useLayoutEffect(() => {
    if (!mentionOpen && !slashOpen) {
      setPopupPos(null);
      return;
    }
    updatePopupPos();
    window.addEventListener("resize", updatePopupPos);
    window.addEventListener("scroll", updatePopupPos, true);
    return () => {
      window.removeEventListener("resize", updatePopupPos);
      window.removeEventListener("scroll", updatePopupPos, true);
    };
  }, [mentionOpen, slashOpen, updatePopupPos]);

  // If the allowed set changes under an open composer (caps edited elsewhere),
  // fall back to the first allowed tab instead of sending a gated action.
  const allowedModes = props.allowedModes;
  useEffect(() => {
    if (!allowedModes || allowedModes.length === 0) return;
    if (!allowedModes.includes(mode)) {
      setMode(allowedModes[0]);
      setError("");
    }
  }, [allowedModes, mode]);

  const fileInputRef = useRef<HTMLInputElement>(null);

  const attachedFiles = props.files ?? internalFiles;
  const setAttachedFiles = (next: File[]) => {
    if (props.onFilesChange) props.onFilesChange(next);
    else setInternalFiles(next);
  };

  // Create & revoke thumbnail object URLs cleanly inside useEffect (StrictMode-safe)
  const [thumbUrls, setThumbUrls] = useState<Map<File, string>>(() => new Map());

  useEffect(() => {
    const next = new Map<File, string>();
    for (const file of attachedFiles) {
      if (file.type.startsWith("image/")) {
        next.set(file, URL.createObjectURL(file));
      }
    }
    setThumbUrls(next);
    return () => {
      for (const url of next.values()) {
        URL.revokeObjectURL(url);
      }
    };
  }, [attachedFiles]);

  function switchMode(next: ActionMode) {
    if (disabled) return;
    setMode(next);
    setError("");
    if (showOptions && (next === "image" || next === "video")) {
      setOptsOpen(true);
    }
  }

  // Group mention chips append `@Name`/`@all` to the prompt — the server fans
  // the utterance out to exactly the mentioned members (no mention = nobody).
  function insertMention(token: string) {
    if (disabled) return;
    setPrompt((cur) => {
      const needsSpace = cur.length > 0 && !/\s$/.test(cur);
      return `${cur}${needsSpace ? " " : ""}${token}`;
    });
    // Programmatic insert: suppress token detection until the user interacts.
    setCaret(-1);
    setMentionIdx(0);
    setError("");
  }

  // Autocomplete pick: replace the whole `@partial` token (from the `@` up to
  // the caret) with the canonical `@Name ` and put the caret after it.
  function applyMention(name: string) {
    if (!mention || disabled) return;
    const insert = `@${name} `;
    const next = prompt.slice(0, mention.start) + insert + prompt.slice(caret);
    const nextCaret = mention.start + insert.length;
    setPrompt(next);
    setCaret(nextCaret);
    setMentionIdx(0);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(nextCaret, nextCaret);
      }
    });
  }

  // Mirror/highlight helpers: the mirror div must scroll in lockstep with the
  // textarea so the badge overlay stays aligned.
  function syncMirror() {
    const ta = textareaRef.current;
    const mir = mirrorRef.current;
    if (ta && mir) {
      mir.scrollTop = ta.scrollTop;
      mir.scrollLeft = ta.scrollLeft;
    }
  }

  // Auto-grow: height follows the content (standard scrollHeight pattern), so
  // it re-runs on every prompt change — typing, paste AND delete all resize
  // correctly. Growth stops at 5 computed lines (overflow-y switches on past
  // that); the floor is 1 line so the field can never collapse. Uses computed
  // line-height + vertical padding (no hardcoded CSS values) and re-syncs the
  // mention badge mirror afterwards so the overlay tracks the new height.
  const COMPOSER_MAX_ROWS = 5;
  function resizeTextarea() {
    const ta = textareaRef.current;
    if (!ta) return;
    ta.style.height = "auto";
    const cs = window.getComputedStyle(ta);
    const lh = parseFloat(cs.lineHeight);
    const fs = parseFloat(cs.fontSize);
    const lineHeight =
      Number.isFinite(lh) && lh > 0 ? lh : Number.isFinite(fs) ? fs * 1.45 : 20;
    const padY = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
    const maxH = lineHeight * COMPOSER_MAX_ROWS + padY;
    const minH = lineHeight + padY;
    const contentH = ta.scrollHeight;
    ta.style.height = `${Math.min(Math.max(contentH, minH), maxH)}px`;
    ta.style.overflowY = contentH > maxH + 1 ? "auto" : "hidden";
    syncMirror();
  }
  useLayoutEffect(() => {
    resizeTextarea();
  }, [prompt]);
  // Re-measure when the viewport changes (rotate, on-screen keyboard) — the
  // computed font-size / line-height may differ per breakpoint.
  useEffect(() => {
    window.addEventListener("resize", resizeTextarea);
    return () => window.removeEventListener("resize", resizeTextarea);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if ((props.replyTo || props.focusSignal) && !disabled) {
      requestAnimationFrame(() => {
        textareaRef.current?.focus();
      });
    }
  }, [props.replyTo, props.focusSignal, disabled]);

  function handlePickFiles(e: ChangeEvent<HTMLInputElement>) {
    const picked = Array.from(e.target.files ?? []);
    e.target.value = "";
    if (picked.length === 0) return;
    setError("");
    const maxForMode = mode === "video" ? 2 : maxAttachments;
    const { files, rejectedLarge, overflowCount } = mergeAttachmentFiles(
      attachedFiles,
      picked,
      maxForMode,
      props.attachmentLimits ? props.attachmentLimits.megabytes * 1024 * 1024 : undefined,
    );
    setAttachedFiles(files);
    if (rejectedLarge.length > 0) {
      const name = rejectedLarge[0].name;
      const megabytes = props.attachmentLimits?.megabytes;
      setError(megabytes
        ? (lang === "vi" ? `Tệp "${name}" phải có dung lượng từ 1 byte đến ${megabytes} MB.`
          : `"${name}" must be between 1 byte and ${megabytes} MB.`)
        : t("composer.fileSizeErr", { name }));
    } else if (overflowCount > 0) {
      setError(
        mode === "video"
          ? t("composer.videoMaxFilesErr")
          : t("composer.maxFilesErr", { max: maxAttachments }),
      );
    }
  }

  function removeFile(idx: number) {
    if (sendInFlight.current) return;
    setAttachedFiles(attachedFiles.filter((_, i) => i !== idx));
    setError("");
  }

  function buildParams(): MessageParams | string {
    const rawTrimmed = prompt.trim();
    if (rawTrimmed.length === 0 && attachedFiles.length === 0) {
      return t("composer.lenErr", { max: maxPromptLength });
    }
    if (rawTrimmed.length > maxPromptLength) {
      return t("composer.lenErr", { max: maxPromptLength });
    }
    if (mode === "video" && attachedFiles.length > 2) {
      return t("composer.videoMaxFilesErr");
    }

    const effectivePrompt =
      rawTrimmed.length > 0
        ? rawTrimmed
        : t("composer.attachedFallback", {
            names: attachedFiles.map((f) => f.name).join(", "),
          })
            .slice(0, maxPromptLength)
            .trim();

    const th = hideThreadInput ? "" : thread.trim();
    if (th && !THREAD_RE.test(th)) {
      return t("composer.threadErr");
    }
    const params: MessageParams = { prompt: effectivePrompt };
    if (th) params.thread_id = th;
    if (props.replyTo) params.reply_to = props.replyTo;
    if (props.hideOptions) return params;
    if (mode === "chat") {
      params.resource_type = resType;
      params.output_format = outFmt;
      return params;
    }
    params.aspect_ratio = ar;
    if (mode === "image") {
      if (!(count >= 1 && count <= 4)) return t("composer.countErr");
      params.count = count;
    } else {
      if (!(dur >= 5 && dur <= 10)) return t("composer.durErr");
      params.duration_seconds = dur;
    }
    return params;
  }

  async function submit() {
    if (disabled || sendInFlight.current) return;
    setError("");
    const built = buildParams();
    if (typeof built === "string") {
      setError(built);
      return;
    }
    // Group rule enforcement: zero @mention in a muse_group room would fan out
    // to nobody — nothing appears in the thread and nothing errors (the exact
    // "nhấn enter không thấy gì xảy ra" group complaint). Keep the text so the
    // owner can tag and resend.
    if (props.requireMention && parseMentionSpans(prompt, props.mentionNames ?? []).length === 0) {
      setError(t("composer.noMentionErr"));
      return;
    }
    const filesSnapshot = [...attachedFiles];
    const trimmed = prompt.trim();
    const matchedCmd =
      props.slashCommands && mode === "chat" && filesSnapshot.length === 0
        ? SLASH_COMMANDS.find((c) => trimmed === `/${c}`)
        : undefined;
    const actionToSend: RelayMessageAction = matchedCmd ? "command" : mediaModes ? mode : "chat";
    const paramsToSend: MessageParams = matchedCmd
      ? { command: matchedCmd, prompt: `/${matchedCmd}` }
      : built;

    if (props.waitForSend) {
      sendInFlight.current = true;
      setSending(true);
      try {
        await props.onSend(actionToSend, paramsToSend, filesSnapshot);
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
        return;
      } finally {
        sendInFlight.current = false;
        setSending(false);
      }
    }

    // Legacy callers manage queued sends themselves.
    setPrompt("");
    setAttachedFiles([]);
    setCaret(-1);
    setMentionIdx(0);
    setSlashIdx(0);
    setError("");
    props.onCancelReply?.();

    if (!props.waitForSend) void props.onSend(actionToSend, paramsToSend, filesSnapshot);
  }

  const charCount = prompt.length;
  const charState =
    charCount > maxPromptLength ? "over" : charCount > maxPromptLength * 0.9 ? "warn" : "";

  const allModeTabs: { value: ActionMode; label: string; icon: JSX.Element }[] = [
    { value: "chat", label: t("composer.tabChat"), icon: <MessageIcon size={13} /> },
    { value: "image", label: t("composer.tabImage"), icon: <ImageIcon size={13} /> },
    { value: "video", label: t("composer.tabVideo"), icon: <VideoIcon size={13} /> },
  ];
  const modeTabs = allModeTabs.filter(
    (tab) => !allowedModes || allowedModes.includes(tab.value),
  );

  const activeThread = !hideThreadInput ? thread.trim() : "";

  const mirrorSegments =
    mentionNames && mentionNames.length > 0
      ? splitMentionSegments(prompt, mentionNames)
      : null;
  const hasMentionText =
    mirrorSegments !== null && mirrorSegments.some((s) => s.type === "mention");

  return (
    <div
      className={`composer-block${props.compact ? " is-compact" : ""}`}
      hidden={props.hidden}
    >
      {disabled && disabledBanner}

      <div className={`composer-shell${disabled ? " is-disabled" : ""}`}>
        {props.replyTo && !disabled && (
          <div className="composer-reply-bar" role="status">
            <ReplyIcon size={13} className="composer-reply-icon" />
            <div className="composer-reply-meta">
              <span className="composer-reply-who">
                {t("msg.replyingTo", { name: props.replyTo.sender })}
              </span>
              {props.replyTo.excerpt && (
                <span className="composer-reply-excerpt">{props.replyTo.excerpt}</span>
              )}
            </div>
            <button
              type="button"
              className="composer-reply-cancel"
              onClick={() => props.onCancelReply?.()}
              aria-label={t("msg.cancelReply")}
              title={t("msg.cancelReply")}
            >
              <XIcon size={12} />
            </button>
          </div>
        )}
        {/* Static mention roster chips — moved to the bottom control bar
         * (immediately right of the Attach button), tag-input style
         * (autocomplete popup stays portaled to document.body). */}
        <div className="composer-textarea-wrap">
          <textarea
            ref={textareaRef}
            rows={props.compact ? 1 : 2}
            value={prompt}
            disabled={disabled || sending}
            placeholder={props.placeholder}
            aria-label={props.placeholder}
            className={hasMentionText ? "mention-aware" : undefined}
            onChange={(e) => {
              setPrompt(e.target.value);
              setCaret(e.target.selectionEnd);
            }}
            onSelect={(e) => setCaret(e.currentTarget.selectionEnd)}
            onFocus={() => setMentionFocus(true)}
            onBlur={() => setMentionFocus(false)}
            onScroll={syncMirror}
            onKeyDown={(e) => {
              if (disabled) return;
              // DEV-only diagnostic (owner QA on Windows): one line per keydown
              // exposing exactly what the OS reports (key/code/keyCode/
              // isComposing) so a remaining Enter mismatch can be compared
              // against the log. Tree-shaken out of production builds.
              if (import.meta.env.DEV) {
                console.info(
                  "[composer-keydown]",
                  JSON.stringify({
                    key: e.key,
                    code: e.code,
                    keyCode: e.keyCode,
                    isComposing: e.nativeEvent.isComposing,
                  }),
                );
              }
              // Battle-tested IME guard (owner Enter-bug fix): a REAL IME
              // composition-confirm Enter is always reported with keyCode 229
              // ("processed by the IME"), while several Windows input paths
              // (dictation Win+H, touch-keyboard word-flow, quirky drivers)
              // misreport isComposing=true on plain typing Enters whose
              // keyCode is a genuine 13. So the swallow signal is the keycode,
              // never isComposing alone: block 229 unconditionally, keep
              // composing-claimed keydowns that carry no real Enter keycode
              // blocked too, but NEVER swallow a genuine Enter-13 (or any
              // unset-keycode synthetic event) just because isComposing says
              // so — that swallowed every Enter on the owner's machine while
              // the Send button (click path) kept working.
              //
              // Known platform boundaries (accepted tradeoff): Safari fires
              // compositionend BEFORE the commit-Enter keydown, so a Safari
              // IME commit can send alongside the commit (pre-existing
              // behaviour, not a regression); Firefox < 65 and some Android
              // IMEs report isComposing=true WITH keyCode 13 on the commit,
              // which this rule sends — the rare double-send is cheaper than
              // the owner's bug (Enter never sending at all).
              const keyCode = typeof e.keyCode === "number" ? e.keyCode : 0;
              const isImeProcess =
                keyCode === 229 ||
                (e.nativeEvent.isComposing && keyCode !== 13 && keyCode !== 0);
              if (mentionOpen && !isImeProcess) {
                const n = mention.matches.length;
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  setMentionIdx((i) => (i + 1) % n);
                  return;
                }
                if (e.key === "ArrowUp") {
                  e.preventDefault();
                  setMentionIdx((i) => (i - 1 + n) % n);
                  return;
                }
                if (e.key === "Enter" || e.key === "Tab") {
                  e.preventDefault();
                  applyMention(mention.matches[mentionIdx % n] ?? mention.matches[0]);
                  return;
                }
                if (e.key === "Escape") {
                  e.preventDefault();
                  setMentionDismissed(true);
                  return;
                }
              }
              if (slashOpen && slashMatches && !isImeProcess) {
                const n = slashMatches.length;
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  setSlashIdx((i) => (i + 1) % n);
                  return;
                }
                if (e.key === "ArrowUp") {
                  e.preventDefault();
                  setSlashIdx((i) => (i - 1 + n) % n);
                  return;
                }
                if (e.key === "Enter" || e.key === "Tab") {
                  e.preventDefault();
                  applySlashCommand(slashMatches[slashIdx % n] ?? slashMatches[0]);
                  return;
                }
                if (e.key === "Escape") {
                  e.preventDefault();
                  setSlashDismissed(true);
                  return;
                }
              }
              if (e.key === "Escape" && props.replyTo && !mentionOpen && !e.nativeEvent.isComposing) {
                e.preventDefault();
                props.onCancelReply?.();
                return;
              }
              // Enter matches every key-value variant (standard "Enter",
              // "NumpadEnter", exotic layouts/drivers that misreport e.key —
              // caught by keyCode 13) instead of trusting e.key alone.
              const isEnterKey =
                e.key === "Enter" ||
                e.code === "Enter" ||
                e.code === "NumpadEnter" ||
                keyCode === 13;
              if (isEnterKey && !e.shiftKey && !isImeProcess) {
                e.preventDefault();
                submit();
              }
            }}
          />
          {hasMentionText && (
            <div className="composer-mirror" aria-hidden="true" ref={mirrorRef}>
              {mirrorSegments.map((seg, i) =>
                seg.type === "mention" ? (
                  <span key={i} className={`mention-badge${seg.all ? " is-all" : ""}`}>
                    {seg.text}
                  </span>
                ) : (
                  <span key={i}>{seg.text}</span>
                ),
              )}
              {"\n"}
            </div>
          )}
        </div>

        {mentionOpen && popupPos && createPortal(
          <div
            className="mention-popup"
            role="listbox"
            aria-label={t("composer.mentionPopupAria")}
            style={{ left: popupPos.left, top: popupPos.top }}
          >
            {mention.matches.map((name, i) => (
              <button
                key={`mention-${name}`}
                type="button"
                role="option"
                aria-selected={i === mentionIdx % mention.matches.length}
                className={`mention-item${i === mentionIdx % mention.matches.length ? " is-active" : ""}${name === "all" ? " is-all" : ""}`}
                onMouseDown={(e) => {
                  e.preventDefault();
                  applyMention(name);
                }}
                onMouseEnter={() => setMentionIdx(i)}
              >
                @{name}
              </button>
            ))}
          </div>,
          document.body,
        )}

        {slashOpen && slashMatches && popupPos && createPortal(
          <div
            className="mention-popup"
            role="listbox"
            aria-label="Slash commands"
            style={{ left: popupPos.left, top: popupPos.top }}
          >
            {slashMatches.map((cmd, i) => (
              <button
                key={`slash-${cmd}`}
                type="button"
                role="option"
                aria-selected={i === slashIdx % slashMatches.length}
                className={`mention-item${i === slashIdx % slashMatches.length ? " is-active" : ""}`}
                onMouseDown={(e) => {
                  e.preventDefault();
                  applySlashCommand(cmd);
                }}
                onMouseEnter={() => setSlashIdx(i)}
              >
                /{cmd}
              </button>
            ))}
          </div>,
          document.body,
        )}

        {allowAttachments && !disabled && attachedFiles.length > 0 && (
          <div className="composer-attachments">
            {attachedFiles.map((file, idx) => {
              const url = thumbUrls.get(file) ?? null;
              return (
              <div
                key={`${file.name}-${file.size}-${file.lastModified}-${idx}`}
                className="attach-chip"
              >
                {url ? (
                  <img src={url} alt={file.name} className="attach-thumb" />
                ) : (
                  <span className="attach-icon" aria-hidden="true">
                    <PaperclipIcon size={13} />
                  </span>
                )}
                <span className="attach-meta">
                  <span className="attach-name" title={file.name}>{file.name}</span>
                  <span className="attach-size">{fmtFileSize(file.size, lang)}</span>
                </span>
                <button
                  type="button"
                  className="attach-remove"
                  onClick={() => removeFile(idx)}
                  aria-label={t("composer.removeFileAria", { name: file.name })}
                  title={t("composer.removeFileAria", { name: file.name })}
                >
                  <XIcon size={12} />
                </button>
              </div>
              );
            })}
          </div>
        )}

        {showOptions && optsOpen && !disabled && (
          <div className="composer-drawer">
            <div className="composer-opts">
              {mode === "chat" ? (
                <>
                  <label>
                    {t("composer.resourceType")}
                    <select value={resType} onChange={(e) => setResType(e.target.value)}>
                      {["auto", "none", "image", "video", "document", "archive"].map((v) => (
                        <option key={v} value={v}>{v}</option>
                      ))}
                    </select>
                  </label>
                  <label>
                    {t("composer.outputFormat")}
                    <select value={outFmt} onChange={(e) => setOutFmt(e.target.value)}>
                      {["auto", "md", "txt", "csv", "docx", "xlsx", "zip"].map((v) => (
                        <option key={v} value={v}>{v}</option>
                      ))}
                    </select>
                  </label>
                  {!hideThreadInput && (
                    <label>
                      {t("composer.threadOpt")}
                      <input
                        value={thread}
                        placeholder={t("composer.threadPlaceholder")}
                        onChange={(e) => setThread(e.target.value)}
                      />
                    </label>
                  )}
                </>
              ) : (
                <>
                  <label>
                    {t("composer.aspectRatio")}
                    <select value={ar} onChange={(e) => setAr(e.target.value)}>
                      {(mode === "video"
                        ? ["9:16", "16:9"]
                        : ["9:16", "16:9", "1:1", "4:5", "3:4"]
                      ).map((v) => (
                        <option key={v} value={v}>{v}</option>
                      ))}
                    </select>
                  </label>
                  {mode === "image" ? (
                    <label>
                      {t("composer.imageCount")}
                      <input
                        type="number"
                        min={1}
                        max={4}
                        value={count}
                        onChange={(e) => setCount(parseInt(e.target.value || "1", 10))}
                      />
                    </label>
                  ) : (
                    <label>
                      {t("composer.duration")}
                      <input
                        type="number"
                        min={5}
                        max={10}
                        value={dur}
                        onChange={(e) => setDur(parseInt(e.target.value || "8", 10))}
                      />
                    </label>
                  )}
                  {!hideThreadInput && (
                    <label>
                      {t("composer.threadOpt")}
                      <input
                        value={thread}
                        placeholder={t("composer.threadMediaPlaceholder")}
                        onChange={(e) => setThread(e.target.value)}
                      />
                    </label>
                  )}
                </>
              )}
            </div>
          </div>
        )}

        <div className="composer-bar">
          {allowAttachments && !disabled && (
            <>
              <input
                ref={fileInputRef}
                type="file"
                multiple
                accept={props.attachmentLimits?.accept}
                hidden
                onChange={handlePickFiles}
              />
              <button
                type="button"
                className="composer-attach-btn"
                onClick={() => fileInputRef.current?.click()}
                disabled={sending}
                title={props.attachmentLimits ? t("composer.attach") : t("composer.attachTitle")}
                aria-label={t("composer.attachAria")}
              >
                <PaperclipIcon size={14} />
                <span className="hide-xs">{t("composer.attach")}</span>
              </button>
            </>
          )}

          {/* Static mention roster chips — inline in the bottom control bar,
           * immediately right of the Attach button; the row shrinks/wraps
           * when the bar is tight so counter + Send keep their places. */}
          {props.mentionNames && props.mentionNames.length > 0 && !disabled && (
            <div
              className="mention-chips composer-mention-inline"
              aria-label={t("composer.mentionAria")}
            >
              <button
                type="button"
                className="mention-chip is-all"
                onClick={() => insertMention("@all ")}
                title={t("composer.mentionAllTitle")}
              >
                @all
              </button>
              {props.mentionNames.map((name) => (
                <button
                  key={name}
                  type="button"
                  className="mention-chip"
                  onClick={() => insertMention(`@${name} `)}
                  title={t("composer.mentionTitle", { name })}
                >
                  @{name}
                </button>
              ))}
            </div>
          )}

          {mediaModes && activeThread && (
            <span className="composer-thread-pill" title={t("composer.threadAttachedTitle")}>
              #{activeThread}
            </span>
          )}

          <span className="grow" />

          <span className={`char-counter${charState ? ` ${charState}` : ""}`}>
            {charCount} / {maxPromptLength}
          </span>

          {(mediaModes || props.showChatMode) && modeTabs.length > 0 && (
            <div className="mode-tabs" role="tablist" aria-label={t("composer.modeAria")}>
              {modeTabs.map((tab) => (
                <button
                  key={tab.value}
                  type="button"
                  role="tab"
                  disabled={disabled}
                  aria-selected={mode === tab.value}
                  aria-label={tab.label}
                  className={`mode-tab${mode === tab.value ? " on" : ""}`}
                  onClick={() => switchMode(tab.value)}
                >
                  {tab.icon}
                  <span>{tab.label}</span>
                </button>
              ))}
            </div>
          )}

          {showOptions && (
            <button
              type="button"
              disabled={disabled}
              className={`composer-opt-btn${optsOpen && !disabled ? " on" : ""}`}
              aria-expanded={optsOpen && !disabled}
              aria-label={t("composer.options")}
              onClick={() => {
                if (!disabled) setOptsOpen((v) => !v);
              }}
            >
              <SlidersIcon size={14} />
              <span>{t("composer.options")}</span>
              <ChevronDownIcon
                size={13}
                className={`opt-chevron${optsOpen && !disabled ? " open" : ""}`}
              />
            </button>
          )}

          <button
            id="composer-send"
            type="button"
            className="btn btn-send"
            aria-label={t("composer.send")}
            disabled={disabled || sending}
            onClick={() => void submit()}
          >
            <SendIcon size={14} />
            <span>{t("composer.send")}</span>
          </button>
        </div>
      </div>

      <ErrorMsg text={error} />
    </div>
  );
}
