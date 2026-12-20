import { fmtRelativeAge } from "../../lib/format";
import { useDashboardClock } from "../../lib/useDashboardClock";
import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from "react";
import {
  askMessageProgress,
  fetchMuseThread,
  sendMessage,
  sendUsageRequest,
  sendVersionRequest,
  sendWatcherRequest,
  uploadGatewayFile,
  type ThreadPageCursor,
  type UsageReport,
} from "../../lib/api";
import {
  mergeMuseThreadItems,
  mergeOrderedByKey,
  useChatThreadPolling,
  useReverseScrollRestore,
  useReplyScroll,
} from "../../lib/threadPaging";
import { getConfig } from "../../lib/config";
import {
  buildReplyToMeta,
  MAX_ATTACH_FILES,
  mergeAttachmentFiles,
  stripResourceInputNote,
  stripReplyPrefix,
} from "../../lib/resources";
import {
  fmtClock,
  fmtFullTime,
  fmtTime,
  formatMuseVerboseNotes,
  museConnectionInfo,
  ownerState,
  paramsSummary,
} from "../../lib/format";
import { newUuid } from "../../lib/uuid";
import { useLang } from "../../lib/i18n";
import type {
  MessageParams,
  Muse,
  MuseNotification,
  RelayMessageAction,
  ReplyToMeta,
  ThreadItem,
} from "../../types";
import { Composer } from "../chat/Composer";
import { ThreadHistoryBanner } from "../chat/ThreadHistoryBanner";
import {
  AskProgressControl,
  NotifyKindBadge,
  ProgressTimeline,
  type ProgressProbeUiState,
} from "../chat/ProgressBlock";
import {
  ArrowDownIcon,
  KeyIcon,
  LockIcon,
  PanelRightIcon,
  PaperclipIcon,
  RefreshIcon,
  EraserIcon,
} from "../common/Icons";
import { MarqueeText } from "../common/MarqueeText";
import { MarkdownBody } from "../chat/MarkdownBody";
import { extractGatewayPathsFromText, MessageBubble, ResourceCards, UrlPreviews } from "../chat/MessageBubble";
import { UsageBar } from "../chat/UsageBar";
import { capsToAllowedModes } from "../common/CapsPicker";
import { MuseManageMenu } from "../modals/MuseManage";
import { Chip, toast } from "../common/ui";

interface OptimisticSend {
  tempId: string;
  action: RelayMessageAction;
  params: MessageParams;
  prompt: string;
  finalPrompt?: string;
  replyTo?: ReplyToMeta | null;
  files: File[];
  sentAt: number;
  status: "sending" | "pending" | "failed";
  uploadingCount?: number;
  error?: string;
  messageId?: string;
}

export function MuseRoom(props: {
  muse: Muse;
  usageReports?: Map<string, UsageReport>;
  onRefreshUsage?: () => void;
  inspectorOpen: boolean;
  onToggleInspector: () => void;
  canManage?: boolean;
  onOpenAction: (action: "edit" | "rotate" | "delete" | "clear") => void;
  onPathsChange: (paths: string[]) => void;
  onMessageSent?: () => void;
  refreshTrigger?: number;
}) {
  const { muse, onPathsChange } = props;
  const { lang, t } = useLang();
  const now = useDashboardClock();
  const ownerDisplayName = getConfig().ownerDisplayName;

  // Direct-channel routing gates: only the action tabs the muse's caps allow.
  const museAllowedModes = useMemo(
    () => capsToAllowedModes(muse),
    [muse.cap_chat, muse.cap_image, muse.cap_video],
  );

  const [items, setItems] = useState<ThreadItem[]>([]);
  const [notifications, setNotifications] = useState<MuseNotification[]>([]);
  const [progressProbes, setProgressProbes] = useState<Record<string, ProgressProbeUiState>>({});
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [hasMore, setHasMore] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [olderError, setOlderError] = useState("");
  const [updatedAt, setUpdatedAt] = useState<Date | null>(null);
  const [pending, setPending] = useState<OptimisticSend[]>([]);
  const [attachedFiles, setAttachedFiles] = useState<File[]>([]);
  const [replyTo, setReplyTo] = useState<ReplyToMeta | null>(null);
  const [replyFocusTick, setReplyFocusTick] = useState(0);
  const [isDragging, setIsDragging] = useState(false);
  const [isNearBottom, setIsNearBottom] = useState(true);

  const threadRef = useRef<HTMLDivElement>(null);
  const isNearBottomRef = useRef(true);
  const forceScrollRef = useRef(true);
  const initialScrolledRef = useRef(false);
  const cursorRef = useRef<ThreadPageCursor | null>(null);
  const cursorInitializedRef = useRef(false);
  const loadingOlderRef = useRef(false);
  const roomEpochRef = useRef(0);
  const lastPathsKeyRef = useRef("");
  const dragDepthRef = useRef(0);
  const recipientRef = useRef(muse.recipient);
  recipientRef.current = muse.recipient;

  const { captureBeforePrepend, hasPendingRestore } = useReverseScrollRestore(
    threadRef,
    items.length + notifications.length,
  );

  const scrollToBottom = useCallback((smooth = false) => {
    const el = threadRef.current;
    if (!el) return;
    requestAnimationFrame(() => {
      el.scrollTo({
        top: el.scrollHeight,
        behavior: smooth ? "smooth" : "auto",
      });
      isNearBottomRef.current = true;
      setIsNearBottom(true);
      initialScrolledRef.current = true;
    });
  }, []);

  const load = useCallback(async () => {
    const targetRecipient = muse.recipient;
    const targetEpoch = roomEpochRef.current;
    const {
      items: fresh,
      notifications: freshNotifs,
      hasMore: freshHasMore,
      nextCursor,
      error,
    } = await fetchMuseThread(targetRecipient);
    if (recipientRef.current !== targetRecipient || roomEpochRef.current !== targetEpoch) {
      return;
    }
    setLoading(false);
    if (error) {
      setLoadError(error);
      return;
    }
    setLoadError("");
    if (!cursorInitializedRef.current) {
      cursorInitializedRef.current = true;
      cursorRef.current = nextCursor;
      setHasMore(freshHasMore && Boolean(nextCursor));
    }
    setItems((prev) => mergeMuseThreadItems(prev, fresh));
    setNotifications((prev) =>
      mergeOrderedByKey(prev, freshNotifs, (n) => n.id, (n) => n.created_at),
    );
    setUpdatedAt(new Date());
    setPending((cur) =>
      cur.filter((o) => {
        if (o.status === "failed" || o.status === "sending") return true;
        const targetPrompt = o.finalPrompt ?? o.prompt;
        const landed = fresh.some(
          (it) =>
            (o.messageId && it.message.id === o.messageId) ||
            (it.message.params.prompt === targetPrompt &&
              new Date(it.message.created_at).getTime() >= o.sentAt - 2000),
        );
        const stale = Date.now() - o.sentAt > 30000;
        return !landed && !stale;
      }),
    );
  }, [muse.recipient]);

  const loadOlder = useCallback(async () => {
    const targetRecipient = muse.recipient;
    const targetEpoch = roomEpochRef.current;
    if (loading || loadingOlderRef.current || !cursorRef.current) return;
    loadingOlderRef.current = true;
    setLoadingOlder(true);
    setOlderError("");
    const {
      items: older,
      notifications: olderNotifs,
      hasMore: olderHasMore,
      nextCursor,
      error,
    } = await fetchMuseThread(targetRecipient, undefined, { cursor: cursorRef.current });
    if (recipientRef.current !== targetRecipient || roomEpochRef.current !== targetEpoch) {
      loadingOlderRef.current = false;
      return;
    }
    loadingOlderRef.current = false;
    setLoadingOlder(false);
    if (error) {
      setOlderError(error);
      return;
    }
    cursorRef.current = nextCursor;
    setHasMore(olderHasMore && Boolean(nextCursor));
    if (older.length > 0 || olderNotifs.length > 0) {
      captureBeforePrepend();
      if (older.length > 0) setItems((prev) => mergeMuseThreadItems(prev, older));
      if (olderNotifs.length > 0) {
        setNotifications((prev) =>
          mergeOrderedByKey(prev, olderNotifs, (n) => n.id, (n) => n.created_at),
        );
      }
    }
  }, [captureBeforePrepend, loading, muse.recipient]);

  // Poll + reload on room switch or explicit clear (paused when tab is hidden)
  useEffect(() => {
    roomEpochRef.current += 1;
    cursorRef.current = null;
    cursorInitializedRef.current = false;
    loadingOlderRef.current = false;
    initialScrolledRef.current = false;
    setItems([]);
    setNotifications([]);
    setProgressProbes({});
    setPending([]);
    setAttachedFiles([]);
    setReplyTo(null);
    setIsDragging(false);
    dragDepthRef.current = 0;
    setUpdatedAt(null);
    setLoadError("");
    setHasMore(false);
    setLoadingOlder(false);
    setOlderError("");
    setLoading(true);
    forceScrollRef.current = true;
    isNearBottomRef.current = true;
    setIsNearBottom(true);
    void load();
  }, [load, props.refreshTrigger]);

  const waitingForAgent = pending.some((send) => send.status === "pending") ||
    items.some(({ message, result }) => {
      const state = ownerState(message.status, message.expires_at, message.claim_expires_at);
      return !result && (state === "pending" || state === "processing");
    });
  useChatThreadPolling(load, true, waitingForAgent);

  const latestReplyAt = items.reduce((latest, item) => (
    item.result ? Math.max(latest, Date.parse(item.result.created_at) || 0) : latest
  ), 0);
  const threadContentRef = useReplyScroll(
    muse.recipient, latestReplyAt, loading, isNearBottomRef, hasPendingRestore, scrollToBottom,
  );

  // Smart auto-scroll
  useEffect(() => {
    if (loading) return;
    if (hasPendingRestore()) return;
    if (forceScrollRef.current || isNearBottomRef.current) {
      forceScrollRef.current = false;
      scrollToBottom(false);
    } else {
      initialScrolledRef.current = true;
    }
  }, [items.length, notifications.length, pending.length, loading, muse.recipient, scrollToBottom, hasPendingRestore]);

  // Typing indicator tracking: the processing flip doesn't change items.length,
  // so the effect above never fires on it. Force-scroll when the muse starts
  // typing; when the reply lands (typing ends) keep following while pinned.
  const typingCount = useMemo(
    () =>
      items.filter(
        (it) =>
          !it.result &&
          ownerState(it.message.status, it.message.expires_at, it.message.claim_expires_at) ===
            "processing",
      ).length,
    [items],
  );
  const prevTypingRef = useRef(0);
  useEffect(() => {
    const prev = prevTypingRef.current;
    prevTypingRef.current = typingCount;
    if (typingCount > prev) {
      scrollToBottom(false);
    } else if (typingCount < prev && isNearBottomRef.current) {
      scrollToBottom(false);
    }
  }, [typingCount, scrollToBottom]);

  // Aggregate deduplicated Gateway file paths for InspectorPanel
  const aggregatedPaths = useMemo(() => {
    const seen = new Set<string>();
    for (const it of items) {
      for (const p of it.message.params.reference_file_paths ?? []) {
        if (p) seen.add(p);
      }
      for (const p of it.result?.output?.file_paths ?? []) {
        if (p) seen.add(p);
      }
    }
    return [...seen];
  }, [items]);

  useEffect(() => {
    const key = aggregatedPaths.join("\n");
    if (key !== lastPathsKeyRef.current) {
      lastPathsKeyRef.current = key;
      onPathsChange(aggregatedPaths);
    }
  }, [aggregatedPaths, onPathsChange]);

  function handleScroll() {
    const el = threadRef.current;
    if (!el) return;
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
    isNearBottomRef.current = near;
    setIsNearBottom(near);
    if (
      initialScrolledRef.current &&
      !loading &&
      !loadingOlderRef.current &&
      !olderError &&
      hasMore &&
      el.scrollTop <= 140
    ) {
      void loadOlder();
    }
  }

  async function dispatchOptimisticSend(
    tempId: string,
    targetRecipient: string,
    action: RelayMessageAction,
    params: MessageParams,
    files: File[],
  ) {
    let finalParams: MessageParams = { ...params };
    if (files.length > 0) {
      const uploadedPaths: string[] = [];
      for (const file of files) {
        const res = await uploadGatewayFile({
          recipient: targetRecipient,
          threadId: params.thread_id,
          file,
        });
        if (res.error || !res.file_path) {
          if (recipientRef.current !== targetRecipient) return;
          setPending((cur) =>
            cur.map((item) =>
              item.tempId === tempId
                ? {
                    ...item,
                    status: "failed",
                    uploadingCount: undefined,
                    error: t("res.uploadErr", {
                      name: file.name,
                      err: res.error ?? t("api.failed"),
                    }),
                  }
                : item,
            ),
          );
          return;
        }
        uploadedPaths.push(res.file_path);
      }

      const existingRefs = finalParams.reference_file_paths ?? [];
      finalParams = {
        ...finalParams,
        reference_file_paths: [...existingRefs, ...uploadedPaths],
      };
    }

    const { data, error } = await sendMessage({
      recipient: targetRecipient,
      action,
      params: finalParams,
      clientRequestId: tempId,
    });

    if (recipientRef.current !== targetRecipient) return;

    if (error) {
      setPending((cur) =>
        cur.map((item) =>
          item.tempId === tempId
            ? {
                ...item,
                status: "failed",
                uploadingCount: undefined,
                error,
              }
            : item,
        ),
      );
      return;
    }

    setPending((cur) =>
      cur.map((item) =>
        item.tempId === tempId
          ? {
              ...item,
              status: "pending",
              uploadingCount: undefined,
              error: undefined,
              finalPrompt: finalParams.prompt,
              messageId: data?.message_id,
            }
          : item,
      ),
    );
    await load();
    props.onMessageSent?.();
  }

  function startReply(sender: string, rawText: string, messageId?: string, fileCount = 0) {
    const fallbackText =
      fileCount > 0 ? t("res.attachedFiles", { count: fileCount }) : undefined;
    setReplyTo(buildReplyToMeta(sender, rawText, { messageId, fallbackText }));
    setReplyFocusTick((n) => n + 1);
  }

  const handleAskProgress = useCallback(
    async (messageId: string) => {
      if (progressProbes[messageId]?.loading) return;
      const targetRecipient = muse.recipient;
      const targetEpoch = roomEpochRef.current;
      setProgressProbes((cur) => ({ ...cur, [messageId]: { loading: true } }));
      const result = await askMessageProgress(messageId);
      if (recipientRef.current !== targetRecipient || roomEpochRef.current !== targetEpoch) {
        return;
      }
      setProgressProbes((cur) => ({
        ...cur,
        [messageId]: { loading: false, result },
      }));
    },
    [muse.recipient, progressProbes],
  );

  function handleSend(action: RelayMessageAction, params: MessageParams, files: File[]) {
    const trimmedPrompt = (params.prompt ?? "").trim();
    if (
      (action === "chat" || action === "command") &&
      files.length === 0 &&
      (trimmedPrompt === "/usage" || trimmedPrompt === "/version" || trimmedPrompt === "/watcher")
    ) {
      const cmd = trimmedPrompt.slice(1) as "usage" | "version" | "watcher";
      const targetRecipient = muse.recipient;
      void (async () => {
        const { error } =
          cmd === "version"
            ? await sendVersionRequest(targetRecipient)
            : cmd === "watcher"
              ? await sendWatcherRequest(targetRecipient)
              : await sendUsageRequest(targetRecipient);
        if (recipientRef.current !== targetRecipient) return;
        if (error) {
          toast(t("common.errorPrefix", { err: error }));
          return;
        }
        toast(
          t(
            cmd === "version"
              ? "version.sent"
              : cmd === "watcher"
                ? "watcher.sent"
                : "usage.sent",
          ),
        );
        if (cmd === "usage") {
          window.setTimeout(() => {
            if (recipientRef.current === targetRecipient) props.onRefreshUsage?.();
          }, 12_000);
        }
      })();
      return;
    }

    const tempId = newUuid();
    const sentAt = Date.now();
    const promptText = params.prompt ?? "";
    forceScrollRef.current = true;
    setPending((cur) => [
      ...cur,
      {
        tempId,
        action,
        params,
        prompt: promptText,
        replyTo: params.reply_to ?? null,
        files,
        sentAt,
        status: "sending",
        uploadingCount: files.length > 0 ? files.length : undefined,
      },
    ]);
    void dispatchOptimisticSend(tempId, muse.recipient, action, params, files);
  }

  function retrySend(tempId: string) {
    const target = pending.find((o) => o.tempId === tempId);
    if (!target || target.status !== "failed") return;
    const retriedAt = Date.now();
    setPending((cur) =>
      cur.map((item) =>
        item.tempId === tempId
          ? {
              ...item,
              sentAt: retriedAt,
              status: "sending",
              error: undefined,
              uploadingCount: item.files.length > 0 ? item.files.length : undefined,
            }
          : item,
      ),
    );
    void dispatchOptimisticSend(
      tempId,
      muse.recipient,
      target.action,
      target.params,
      target.files,
    );
  }

  const ownerStatusText = (it: ThreadItem): string | null => {
    const st = ownerState(
      it.message.status,
      it.message.expires_at,
      it.message.claim_expires_at,
    );
    if (st === "pending") return t("museRoom.statusPending");
    if (st === "expired") return t("museRoom.statusExpired");
    return null;
  };

  const timelineEntries = useMemo(() => {
    const rows: Array<
      | { kind: "exchange"; sortMs: number; key: string; item: ThreadItem }
      | { kind: "notify"; sortMs: number; key: string; notif: MuseNotification }
    > = [];
    for (const it of items) {
      rows.push({
        kind: "exchange",
        sortMs: new Date(it.message.created_at).getTime(),
        key: it.message.id,
        item: it,
      });
    }
    for (const n of notifications) {
      rows.push({
        kind: "notify",
        sortMs: new Date(n.created_at).getTime(),
        key: `notify-${n.id}`,
        notif: n,
      });
    }
    rows.sort((a, b) => a.sortMs - b.sortMs || a.key.localeCompare(b.key));
    return rows;
  }, [items, notifications]);

  const showSkeleton =
    loading && items.length === 0 && notifications.length === 0 && pending.length === 0 && !loadError;
  const hasContent = items.length > 0 || notifications.length > 0 || pending.length > 0;
  const conn = museConnectionInfo(muse, lang, now);
  const isLocked = !conn.setupDone;

  function hasFilePayload(e: DragEvent<HTMLElement>): boolean {
    return Array.from(e.dataTransfer?.types ?? []).includes("Files");
  }

  function handleDragEnter(e: DragEvent<HTMLElement>) {
    if (isLocked || !hasFilePayload(e)) return;
    e.preventDefault();
    dragDepthRef.current++;
    setIsDragging(true);
  }

  function handleDragOver(e: DragEvent<HTMLElement>) {
    if (isLocked || !hasFilePayload(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
  }

  function handleDragLeave(e: DragEvent<HTMLElement>) {
    if (isLocked) return;
    if (dragDepthRef.current > 0) dragDepthRef.current--;
    if (dragDepthRef.current === 0 || !e.currentTarget.contains(e.relatedTarget as Node | null)) {
      dragDepthRef.current = 0;
      setIsDragging(false);
    }
  }

  function handleDrop(e: DragEvent<HTMLElement>) {
    if (isLocked || !hasFilePayload(e)) return;
    e.preventDefault();
    dragDepthRef.current = 0;
    setIsDragging(false);
    const dropped = Array.from(e.dataTransfer.files ?? []);
    if (dropped.length === 0) return;
    const { files, rejectedLarge, overflowCount } = mergeAttachmentFiles(
      attachedFiles,
      dropped,
      MAX_ATTACH_FILES,
    );
    setAttachedFiles(files);
    if (rejectedLarge.length > 0) {
      toast(t("composer.fileSizeErr", { name: rejectedLarge[0].name }));
    } else if (overflowCount > 0) {
      toast(t("composer.maxFilesErr", { max: MAX_ATTACH_FILES }));
    }
  }

  return (
    <section
      className="room-pane fade"
      aria-label={t("museRoom.aria", { name: muse.name })}
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {isDragging && !isLocked && (
        <div className="drop-overlay" aria-hidden="true">
          <div className="drop-overlay-card">
            <PaperclipIcon size={24} />
            <strong>{t("res.dropTitle")}</strong>
            <span>{t("res.dropSub")}</span>
          </div>
        </div>
      )}

      <div className="pane-head">
        <div className="pane-title-group">
          <div className="pane-title-row">
            <h2 title={muse.name}>
              <MarqueeText text={muse.name} />
            </h2>
            <Chip state={conn.chipClass} label={conn.label} />
            <UsageBar
              compact
              report={props.usageReports?.get(muse.recipient.toLowerCase()) ?? null}
            />
          </div>
          <span className="sub">
            {loadError
              ? t("museRoom.loadErr", { err: loadError })
              : updatedAt
                ? `${conn.detail} · ${t("ov.updated", { time: `${fmtClock(updatedAt, lang)} · ${fmtRelativeAge(updatedAt.toISOString(), lang, now)}` })}`
                : `${conn.detail} · ${t("ov.loading")}`}
          </span>
        </div>
        <span className="grow" />
        <div className="pane-actions">
          {props.canManage && <><button
            type="button"
            className="btn-ghost btn-icon-only"
            onClick={() => props.onOpenAction("clear")}
            title={t("museRoom.clearHistoryTitle")}
            aria-label={t("museRoom.clearHistoryAria")}
          >
            <EraserIcon size={14} />
          </button>
          <MuseManageMenu
            onEdit={() => props.onOpenAction("edit")}
            onRotate={() => props.onOpenAction("rotate")}
            onDelete={() => props.onOpenAction("delete")}
          /></>}
          <button
            type="button"
            className="btn-ghost btn-icon-only"
            onClick={load}
            title={t("common.refresh")}
            aria-label={t("common.refresh")}
          >
            <RefreshIcon size={14} />
          </button>
          <button
            type="button"
            className={`btn-ghost btn-icon-only btn-inspector-toggle${props.inspectorOpen ? " active" : ""}`}
            onClick={props.onToggleInspector}
            aria-pressed={props.inspectorOpen}
            title={t("museRoom.toggleProfileTitle")}
            aria-label={t("museRoom.toggleProfileTitle")}
          >
            <PanelRightIcon size={15} />
          </button>
        </div>
      </div>

      <div className="thread-wrap">
        <div
          className="thread"
          ref={threadRef}
          onScroll={handleScroll}
          aria-live="polite"
        >
          <div className="thread-content" ref={threadContentRef}>
          {showSkeleton && (
            <div className="thread-skeleton" aria-label={t("museRoom.loadingAria")}>
              <div className="skel-bubble owner" />
              <div className="skel-bubble muse" />
              <div className="skel-bubble owner short" />
              <div className="skel-bubble muse wide" />
            </div>
          )}

          {!loading && items.length === 0 && notifications.length === 0 && pending.length === 0 && !loadError && (
            <div className="thread-empty">
              {t("museRoom.empty", { name: muse.name })}
            </div>
          )}

          <ThreadHistoryBanner
            visible={items.length > 0 || notifications.length > 0}
            loadingOlder={loadingOlder}
            olderError={olderError}
            hasMore={hasMore}
            onLoadOlder={() => void loadOlder()}
          />

          {timelineEntries.map((entry) => {
            if (entry.kind === "notify") {
              const n = entry.notif;
              const notifPaths = extractGatewayPathsFromText(n.text);
              const verboseNotes = formatMuseVerboseNotes(
                null,
                n.worker_chat_id,
                n.runner_id,
                n.muse_id,
              );
              return (
                <div key={entry.key} className="exchange">
                  <MessageBubble
                    side="muse"
                    who={muse.name}
                    headerBadge={<NotifyKindBadge kind={n.kind} />}
                    state="done"
                    timeLabel={fmtTime(n.created_at, lang)}
                    timeTitle={fmtFullTime(n.created_at, lang)}
                    timeIso={n.created_at}
                    copyValue={n.text || undefined}
                    notes={verboseNotes}
                    onReply={() => startReply(muse.name, n.text, n.id, notifPaths.length)}
                  >
                    {notifPaths.length > 0 && <ResourceCards paths={notifPaths} />}
                    {n.text && (
                      <>
                        <MarkdownBody text={n.text} />
                        <UrlPreviews text={n.text} />
                      </>
                    )}
                  </MessageBubble>
                </div>
              );
            }

            const it = entry.item;
            const st = ownerState(it.message.status, it.message.expires_at, it.message.claim_expires_at);
            const summary = paramsSummary(it.message.action, it.message.params, lang);
            const promptText = stripReplyPrefix(stripResourceInputNote(it.message.params.prompt ?? ""));
            const refPaths = it.message.params.reference_file_paths ?? [];
            const ownerReplyTo = it.message.params.reply_to ?? null;
            const latestProg =
              it.progress && it.progress.length > 0
                ? it.progress[it.progress.length - 1]
                : undefined;
            const procNotes = latestProg
              ? formatMuseVerboseNotes(
                  latestProg.output?.notes,
                  latestProg.worker_chat_id,
                  latestProg.runner_id,
                  latestProg.muse_id,
                )
              : null;
            return (
              <div key={it.message.id} className="exchange">
                <MessageBubble
                  side="owner"
                  state={st}
                  failed={st === "failed"}
                  timeLabel={fmtTime(it.message.created_at, lang)}
                  timeTitle={fmtFullTime(it.message.created_at, lang)}
                  timeIso={it.message.created_at}
                  copyValue={promptText}
                  replyTo={ownerReplyTo}
                  onReply={() => startReply(ownerDisplayName, promptText, it.message.id, refPaths.length)}
                  footer={summary || null}
                  statusText={st === "failed" ? null : it.message.transport_note ?? ownerStatusText(it)}
                >
                  {refPaths.length > 0 && <ResourceCards paths={refPaths} />}
                  <div className="body">{promptText}</div>
                  {st === "failed" && it.result?.error && (
                    <div className="statusline err">{it.result.error}</div>
                  )}
                </MessageBubble>
                {!it.result && st === "processing" && (
                  <MessageBubble
                    side="muse"
                    who={muse.name}
                    dotColor="var(--color-busy)"
                    state="processing"
                    notes={procNotes}
                  >
                    <ProgressTimeline progress={it.progress} />
                    <div
                      className="body typing-dots"
                      role="status"
                      aria-label={t("museRoom.typingAria", { name: muse.name })}
                    >
                      <span />
                      <span />
                      <span />
                    </div>
                    {it.message.transport !== "muse4ai" && (
                      <AskProgressControl
                        messageId={it.message.id}
                        probeState={progressProbes[it.message.id]}
                        onAsk={(id) => void handleAskProgress(id)}
                      />
                    )}
                  </MessageBubble>
                )}
                {it.result && (
                  <MuseReply
                    item={it}
                    museName={muse.name}
                    onReply={(rawText, fileCount) =>
                      startReply(muse.name, rawText, it.message.id, fileCount)
                    }
                  />
                )}
              </div>
            );
          })}

          {pending.map((o) => {
            const summary = paramsSummary(o.action, o.params, lang);
            const optStatusText =
              o.status === "sending"
                ? o.uploadingCount
                  ? t("museRoom.uploadingFiles", { count: o.uploadingCount })
                  : t("museRoom.sendingStatus")
                : o.status === "pending"
                  ? t("museRoom.statusPending")
                  : null;
            return (
              <div key={o.tempId} className="exchange">
                <MessageBubble
                  side="owner"
                  state={o.status === "failed" ? "failed" : "pending"}
                  failed={o.status === "failed"}
                  timeLabel={fmtTime(new Date(o.sentAt).toISOString(), lang)}
                  timeTitle={fmtFullTime(new Date(o.sentAt).toISOString(), lang)}
                  timeIso={new Date(o.sentAt).toISOString()}
                  copyValue={o.prompt}
                  replyTo={o.replyTo}
                  footer={summary || null}
                  statusText={optStatusText}
                  after={
                    o.status === "failed" ? (
                      <div className="bubble-retry-row">
                        <button
                          type="button"
                          className="btn-ghost btn-sm bubble-retry-btn"
                          onClick={() => retrySend(o.tempId)}
                        >
                          <RefreshIcon size={12} />
                          <span>{t("common.retry")}</span>
                        </button>
                      </div>
                    ) : undefined
                  }
                >
                  <div className="body">{o.prompt}</div>
                  {o.files.length > 0 && (
                    <div className="statusline">
                      {t("res.attachedFiles", { count: o.files.length })}:{" "}
                      {o.files.map((f) => f.name).join(", ")}
                    </div>
                  )}
                  {o.status === "failed" && o.error && (
                    <div className="statusline err">{o.error}</div>
                  )}
                </MessageBubble>
              </div>
            );
          })}
          </div>
        </div>

        {!isNearBottom && hasContent && (
          <button
            type="button"
            className="scroll-bottom-btn"
            onClick={() => scrollToBottom(true)}
            aria-label={t("museRoom.scrollBottomAria")}
          >
            <ArrowDownIcon size={14} />
            <span>{t("museRoom.scrollBottom")}</span>
          </button>
        )}
      </div>

      <Composer
        slashCommands
        placeholder={
          isLocked
            ? t("museRoom.composerLockedPlaceholder", { name: muse.name })
            : t("museRoom.composerPlaceholder", { name: muse.name })
        }
        onSend={handleSend}
        allowedModes={museAllowedModes}
        allowAttachments={!isLocked}
        files={attachedFiles}
        onFilesChange={setAttachedFiles}
        replyTo={replyTo}
        onCancelReply={() => setReplyTo(null)}
        focusSignal={replyFocusTick}
        disabled={isLocked}
        disabledBanner={
          isLocked ? (
            <div className="composer-lock-banner" role="status">
              <LockIcon size={15} className="composer-lock-icon" />
              <span className="composer-lock-text">
                {t("composer.lockText", { name: muse.name })}
              </span>
              {props.canManage && <button
                type="button"
                className="btn-ghost btn-sm composer-lock-btn"
                onClick={() => props.onOpenAction("rotate")}
              >
                <KeyIcon size={13} />
                <span>{t("composer.getTokenRotate")}</span>
              </button>}
            </div>
          ) : undefined
        }
      />
    </section>
  );
}

function MuseReply(props: {
  item: ThreadItem;
  museName: string;
  onReply: (rawText: string, fileCount: number) => void;
}) {
  const { lang, t } = useLang();
  const { result, message } = props.item;
  const r = result;
  if (!r) return null;
  const verboseNotes = formatMuseVerboseNotes(
    r.output?.notes,
    r.worker_chat_id,
    r.runner_id,
    r.muse_id,
  );
  if (r.status === "failed") {
    const errText = r.error || t("api.failed");
    return (
      <MessageBubble
        side="muse"
        state="failed"
        failed
        timeLabel={fmtTime(r.created_at, lang)}
        timeTitle={fmtFullTime(r.created_at, lang)}
        timeIso={r.created_at}
        copyValue={errText}
        notes={verboseNotes}
        onReply={() => props.onReply(errText, 0)}
      >
        <ProgressTimeline progress={props.item.progress} />
        <div className="body err">{errText}</div>
      </MessageBubble>
    );
  }
  const text = r.output?.text ?? "";
  const paths = r.output?.file_paths ?? [];
  return (
    <MessageBubble
      side="muse"
      state="done"
      timeLabel={t("museRoom.replyAt", { time: fmtTime(r.created_at, lang) })}
      timeTitle={fmtFullTime(r.created_at, lang)}
      timeIso={r.created_at}
      copyValue={text || undefined}
      notes={verboseNotes}
      onReply={() => props.onReply(text, paths.length)}
      footer={paths.length > 0 ? t("museRoom.attachedFiles", { count: paths.length }) : null}
    >
      <ProgressTimeline progress={props.item.progress} />
      <ResourceCards paths={paths} />
      {text && (
        <>
          <MarkdownBody text={text} />
          <UrlPreviews text={text} />
        </>
      )}
      {message.attempts > 1 && (
        <div className="statusline">{t("museRoom.attemptNum", { n: message.attempts })}</div>
      )}
    </MessageBubble>
  );
}
