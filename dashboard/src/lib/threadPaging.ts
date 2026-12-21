import { useCallback, useEffect, useLayoutEffect, useRef, type MutableRefObject, type RefObject } from "react";
import type { GroupBubble, OpenAIMessage, ThreadItem } from "../types";

export function useChatThreadPolling(
  load: () => Promise<void>,
  enabled: boolean,
  waitingForAgent: boolean,
  idleIntervalMs = 10_000,
) {
  useEffect(() => {
    if (!enabled) return;
    const intervalMs = waitingForAgent ? 1_500 : idleIntervalMs;
    let inFlight = false;
    const refresh = async () => {
      if (document.hidden || inFlight) return;
      inFlight = true;
      try {
        await load();
      } finally {
        inFlight = false;
      }
    };
    const timer = setInterval(() => void refresh(), intervalMs);
    const onVisible = () => void refresh();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [load, enabled, waitingForAgent, idleIntervalMs]);
}

/**
 * Merges a page of records into an existing chronologically ordered list by
 * unique key, updating existing entries in place while preserving older loaded
 * pages and sorting ascending by timestamp + key.
 */
export function mergeOrderedByKey<T>(
  prev: T[],
  incoming: T[],
  getKey: (item: T) => string,
  getSortTime: (item: T) => string,
): T[] {
  if (incoming.length === 0) return prev;
  const map = new Map<string, T>();
  for (const item of prev) {
    map.set(getKey(item), item);
  }
  for (const item of incoming) {
    map.set(getKey(item), item);
  }
  return Array.from(map.values()).sort((a, b) => {
    const tCmp = getSortTime(a).localeCompare(getSortTime(b));
    if (tCmp !== 0) return tCmp;
    return getKey(a).localeCompare(getKey(b));
  });
}

export function mergeMuseThreadItems(prev: ThreadItem[], incoming: ThreadItem[]): ThreadItem[] {
  return mergeOrderedByKey(
    prev,
    incoming,
    (it) => it.message.id,
    (it) => it.message.created_at,
  );
}

type TimelineEntry = { id: string; sortMs: number; isTyping?: boolean };

export function compareConversationTimeline(a: TimelineEntry, b: TimelineEntry): number {
  // A group dispatch and its typing bubbles can share a timestamp.
  return a.sortMs - b.sortMs ||
    Number(Boolean(a.isTyping)) - Number(Boolean(b.isTyping)) ||
    a.id.localeCompare(b.id);
}

export function mergeGroupBubbles(prev: GroupBubble[], incoming: GroupBubble[]): GroupBubble[] {
  return mergeOrderedByKey(
    prev,
    incoming,
    // Typing shares the triggering post's timestamp. Keep the owner first.
    (b) => `${b.kind === "owner" ? "0" : "1"}:${b.batchId}`,
    (b) => b.time,
  );
}

export function mergeOpenAIMessages(prev: OpenAIMessage[], incoming: OpenAIMessage[]): OpenAIMessage[] {
  return mergeOrderedByKey(
    prev,
    incoming,
    (m) => m.id,
    (m) => m.created_at,
  );
}

/**
 * Preserves the user's visual scroll offset when prepending older messages at
 * the top of a reverse-infinite-scroll `.thread` container.
 */
export function useReverseScrollRestore(
  containerRef: RefObject<HTMLDivElement | null>,
  itemCount: number,
): {
  captureBeforePrepend: () => void;
  hasPendingRestore: () => boolean;
} {
  const pendingRestoreRef = useRef<{ scrollHeight: number; scrollTop: number } | null>(null);
  const cleanupRafRef = useRef<number | null>(null);

  const captureBeforePrepend = useCallback(() => {
    const el = containerRef.current;
    if (!el) return;
    if (cleanupRafRef.current !== null) {
      cancelAnimationFrame(cleanupRafRef.current);
    }
    pendingRestoreRef.current = {
      scrollHeight: el.scrollHeight,
      scrollTop: el.scrollTop,
    };
    cleanupRafRef.current = requestAnimationFrame(() => {
      cleanupRafRef.current = null;
      pendingRestoreRef.current = null;
    });
  }, [containerRef]);

  const hasPendingRestore = useCallback(() => pendingRestoreRef.current !== null, []);

  useLayoutEffect(() => {
    const snap = pendingRestoreRef.current;
    if (!snap) return;
    if (cleanupRafRef.current !== null) {
      cancelAnimationFrame(cleanupRafRef.current);
      cleanupRafRef.current = null;
    }
    const el = containerRef.current;
    pendingRestoreRef.current = null;
    if (!el) return;
    const delta = el.scrollHeight - snap.scrollHeight;
    el.scrollTop = snap.scrollTop + delta;
  }, [containerRef, itemCount]);

  return { captureBeforePrepend, hasPendingRestore };
}

/** Keep the thread at the end as previews resolve and change its height. */
export function useReplyScroll(
  roomId: string,
  latestReplyAt: number,
  loading: boolean,
  followBottom: MutableRefObject<boolean>,
  hasPendingRestore: () => boolean,
  scrollToBottom: () => void,
) {
  const contentRef = useRef<HTMLDivElement>(null);
  const previous = useRef({ roomId, latestReplyAt });

  useLayoutEffect(() => {
    if (loading) return;
    const last = previous.current;
    previous.current = { roomId, latestReplyAt };
    if (last.roomId === roomId && latestReplyAt > last.latestReplyAt) {
      followBottom.current = true;
      scrollToBottom();
    }
  }, [roomId, latestReplyAt, loading, followBottom, scrollToBottom]);

  useLayoutEffect(() => {
    const content = contentRef.current;
    if (!content || loading) return;
    const observer = new ResizeObserver(() => {
      if (followBottom.current && !hasPendingRestore()) scrollToBottom();
    });
    observer.observe(content);
    return () => observer.disconnect();
  }, [roomId, loading, followBottom, hasPendingRestore, scrollToBottom]);

  return contentRef;
}
