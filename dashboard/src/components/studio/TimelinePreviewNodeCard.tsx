import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { createTimelineEmbed, createTimelineShareFromClips } from "../../lib/timelineEmbed";
import { copyTextToClipboard } from "../../lib/clipboard";
import { getResourceTempLink, getResourceThumbUrl } from "../../lib/api";
import { computeBufferPriorityOrder, TimelineBlobCache } from "../../lib/timelineBuffer";
import {
  buildTimelineSegments,
  clampTimelineWidth,
  computeTimelineGlobalTime,
  formatTimelineTimecode,
  getConnectedTimelineVideos,
  resolveTimelinePosition,
  TIMELINE_MAX_WIDTH,
  TIMELINE_MIN_WIDTH,
  TIMELINE_NODE_KEY,
  type TimelineConnectedVideo,
  type TimelineSegment,
} from "../../lib/timelinePreview";
import type { CinemaFlowEdge, CinemaFlowNodePosition, CinemaFlowSceneState } from "../../types";
import { LinkIcon, PauseIcon, PlayIcon, RefreshIcon, TrashIcon, VideoIcon } from "../common/Icons";

type TimelineNodeProps = {
  projectId?: string;
  position: CinemaFlowNodePosition;
  width: number;
  zoom?: number;
  portInYOffset?: number;
  scenes: Pick<CinemaFlowSceneState, "plan" | "video" | "startFrame" | "endFrame">[];
  videoEdges: CinemaFlowEdge[];
  isPortCompatible: boolean;
  isPortHovered: boolean;
  isRefreshing?: boolean;
  refreshError?: string | null;
  refreshSignal?: number;
  onInputPortClick?: (e: ReactMouseEvent<HTMLButtonElement>) => void;
  onConnectAllVideos?: () => void;
  onRefresh?: () => void | Promise<void>;
  onDelete?: () => void;
  onResizeWidth?: (nextWidth: number) => void;
};

export function TimelinePreviewNodeCard(props: TimelineNodeProps) {
  const connectedVideos = useMemo(
    () => getConnectedTimelineVideos(props.scenes, props.videoEdges),
    [props.scenes, props.videoEdges],
  );
  return <TimelinePlayer connectedVideos={connectedVideos} node={props} />;
}

export type TimelineTrackDetails = {
  segments: TimelineSegment[];
  totalDurationSec: number;
  activeSegmentIndex: number;
  blobUrlByPath: Record<string, string>;
};

export function TimelinePlayer({ connectedVideos, node, renderTrackDetails, wrapTrack }: {
  connectedVideos: TimelineConnectedVideo[];
  node?: TimelineNodeProps;
  renderTrackDetails?: (track: TimelineTrackDetails) => ReactNode;
  wrapTrack?: (track: ReactNode, progressPercent: number) => ReactNode;
}) {
  const {
    position,
    width = TIMELINE_MIN_WIDTH,
    zoom = 1,
    isPortCompatible,
    isPortHovered,
    isRefreshing = false,
    refreshError = null,
    refreshSignal = 0,
    onInputPortClick,
    onConnectAllVideos,
    onRefresh,
    onDelete,
    onResizeWidth,
  } = node ?? {};
  const readyVideos = useMemo(
    () => connectedVideos.filter((item) => item.isReady),
    [connectedVideos],
  );
  const pendingVideos = useMemo(
    () => connectedVideos.filter((item) => !item.isReady),
    [connectedVideos],
  );
  const unconnectedCount = Math.max(0, (node?.scenes.length ?? 0) - connectedVideos.length);

  const [urlByPath, setUrlByPath] = useState<Record<string, string>>(() => node ? {} : Object.fromEntries(
    readyVideos.map(({ filePath }) => [filePath, filePath]),
  ));
  const [errByPath, setErrByPath] = useState<Record<string, string>>({});
  const [actualDurations, setActualDurations] = useState<Record<string, number>>({});
  const [share, setShare] = useState<ReturnType<typeof createTimelineEmbed> | null>(null);
  const [isCreatingShare, setIsCreatingShare] = useState(false);
  const [shareStatus, setShareStatus] = useState("");

  const blobCacheRef = useRef<TimelineBlobCache | null>(null);
  if (!blobCacheRef.current) {
    blobCacheRef.current = new TimelineBlobCache();
  }
  const [blobUrlByPath, setBlobUrlByPath] = useState<Record<string, string>>({});
  const activeBufferFetchRef = useRef<{
    filePath: string;
    priority: 0 | 1 | 2;
    controller: AbortController;
  } | null>(null);
  const failedBufferPathsRef = useRef<Set<string>>(new Set());
  const budgetSkippedPathsRef = useRef<Set<string>>(new Set());
  const prevBufferAnchorRef = useRef<number>(-1);
  const [bufferTick, setBufferTick] = useState(0);
  const prevRefreshSignalRef = useRef<number>(refreshSignal);

  useEffect(() => {
    if (refreshSignal === prevRefreshSignalRef.current) return;
    prevRefreshSignalRef.current = refreshSignal;
    failedBufferPathsRef.current.clear();
    budgetSkippedPathsRef.current.clear();
    setErrByPath({});
    setUrlByPath({});
    setBufferTick((t) => t + 1);
  }, [refreshSignal]);

  useEffect(() => {
    const cache = blobCacheRef.current;
    return () => {
      activeBufferFetchRef.current?.controller.abort();
      activeBufferFetchRef.current = null;
      failedBufferPathsRef.current.clear();
      budgetSkippedPathsRef.current.clear();
      cache?.clear();
    };
  }, []);

  const isEmbed = !node;
  useEffect(() => {
    if (isEmbed) return;
    let cancelled = false;
    const missingPaths = [...new Set(readyVideos.map((video) => video.filePath))]
      .filter((path) => !urlByPath[path] && !errByPath[path]);
    if (missingPaths.length === 0) return;

    void Promise.all(missingPaths.map(async (path) => [path, await getResourceTempLink(path)] as const))
      .then((results) => {
        if (cancelled) return;
        const links: Record<string, string> = {};
        const errors: Record<string, string> = {};
        for (const [path, result] of results) {
          if (result.link) {
            failedBufferPathsRef.current.delete(path);
            budgetSkippedPathsRef.current.delete(path);
            links[path] = result.link;
          } else {
            errors[path] = result.error || "Không lấy được link video";
          }
        }
        setUrlByPath((prev) => ({ ...prev, ...links }));
        setErrByPath((prev) => ({ ...prev, ...errors }));
      });
    return () => { cancelled = true; };
  }, [isEmbed, readyVideos, urlByPath, errByPath]);

  const { segments, totalDurationSec } = useMemo(
    () => buildTimelineSegments(connectedVideos, actualDurations),
    [connectedVideos, actualDurations],
  );

  const [globalTimeSec, setGlobalTimeSec] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const [isScrubbing, setIsScrubbing] = useState(false);
  const [isFrameLoading, setIsFrameLoading] = useState(false);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const trackRef = useRef<HTMLDivElement | null>(null);
  const pendingSeekRef = useRef<{
    filePath: string;
    localTimeSec: number;
    shouldPlay: boolean;
  } | null>(null);
  const latestScrubTargetRef = useRef<{
    filePath: string;
    localTimeSec: number;
    shouldPlay: boolean;
  } | null>(null);
  const wasPlayingBeforeScrubRef = useRef(false);
  const activeClipLockedSrcRef = useRef<{ filePath: string; src: string } | null>(null);

  useEffect(() => {
    if (segments.length === 0) {
      setGlobalTimeSec(0);
      setIsPlaying(false);
      setIsFrameLoading(false);
      pendingSeekRef.current = null;
      latestScrubTargetRef.current = null;
      return;
    }
    setGlobalTimeSec((prev) => Math.min(Math.max(0, prev), totalDurationSec));
  }, [segments.length, totalDurationSec]);

  const resolved = useMemo(
    () => resolveTimelinePosition(segments, globalTimeSec),
    [segments, globalTimeSec],
  );
  const activeSegment = resolved?.segment ?? null;
  const activeSegmentIndex = resolved?.segmentIndex ?? -1;

  const activeScene = activeSegment?.isGap ? node?.scenes[activeSegment.sceneIndex] : undefined;
  const activeImagePath =
    activeScene?.startFrame.selectedImages?.find((image) => image.file_path.trim())?.file_path.trim() ||
    activeScene?.startFrame.selected?.file_path.trim() ||
    activeScene?.endFrame.selected?.file_path.trim();
  const activeImageUrl = activeImagePath && !errByPath[activeImagePath] ? urlByPath[activeImagePath] : undefined;

  useEffect(() => {
    if (!activeImagePath || urlByPath[activeImagePath] || errByPath[activeImagePath]) return;
    let cancelled = false;
    void getResourceThumbUrl(activeImagePath, "card").then((thumbUrl) => {
      if (cancelled) return;
      if (thumbUrl) {
        setUrlByPath((prev) => ({ ...prev, [activeImagePath]: thumbUrl }));
      } else {
        setErrByPath((prev) => ({ ...prev, [activeImagePath]: "Không lấy được thumbnail ảnh" }));
      }
    });
    return () => { cancelled = true; };
  }, [activeImagePath, urlByPath, errByPath, refreshSignal]);

  // Priority-based pre-buffering: current clip (0) -> 2 neighbors (1) -> background clips (2)
  useEffect(() => {
    const cache = blobCacheRef.current;
    if (!cache) return;

    const segmentPaths = segments
      .filter((s) => !s.isGap && Boolean(s.filePath))
      .map((s) => s.filePath);
    const validSet = new Set(segmentPaths);
    const pruned = cache.prune(validSet);
    if (pruned.length > 0) {
      setBlobUrlByPath((prev) => {
        const next = { ...prev };
        for (const p of pruned) delete next[p];
        return next;
      });
    }

    if (segmentPaths.length === 0) return;

    const anchor = activeSegmentIndex >= 0 ? activeSegmentIndex : 0;
    if (prevBufferAnchorRef.current !== anchor) {
      prevBufferAnchorRef.current = anchor;
      budgetSkippedPathsRef.current.clear();
    }
    const priorityOrder = computeBufferPriorityOrder(segmentPaths, anchor);
    const protectedPaths = new Set(priorityOrder.slice(0, 3).map((item) => item.filePath));
    for (const p of protectedPaths) {
      cache.touch(p);
    }

    const nextCandidate = priorityOrder.find(
      (item) =>
        Boolean(urlByPath[item.filePath]) &&
        !cache.has(item.filePath) &&
        !failedBufferPathsRef.current.has(item.filePath) &&
        !budgetSkippedPathsRef.current.has(item.filePath),
    );
    if (!nextCandidate) return;

    const currentFetch = activeBufferFetchRef.current;
    if (currentFetch) {
      if (currentFetch.filePath === nextCandidate.filePath) return;
      if (nextCandidate.priority < currentFetch.priority) {
        currentFetch.controller.abort();
        activeBufferFetchRef.current = null;
      } else {
        return;
      }
    }

    const remoteUrl = urlByPath[nextCandidate.filePath];
    if (!remoteUrl) return;

    const controller = new AbortController();
    activeBufferFetchRef.current = {
      filePath: nextCandidate.filePath,
      priority: nextCandidate.priority,
      controller,
    };

    void fetch(remoteUrl, { signal: controller.signal })
      .then(async (resp) => {
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        return resp.blob();
      })
      .then((blob) => {
        if (controller.signal.aborted) return;
        const { blobUrl, stored, evictedPaths } = cache.set(
          nextCandidate.filePath,
          blob,
          protectedPaths,
        );
        if (!stored || !blobUrl) {
          budgetSkippedPathsRef.current.add(nextCandidate.filePath);
          return;
        }
        setBlobUrlByPath((prev) => {
          const next = { ...prev, [nextCandidate.filePath]: blobUrl };
          for (const ev of evictedPaths) delete next[ev];
          return next;
        });
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          failedBufferPathsRef.current.add(nextCandidate.filePath);
        }
      })
      .finally(() => {
        if (activeBufferFetchRef.current?.controller === controller) {
          activeBufferFetchRef.current = null;
          setBufferTick((t) => t + 1);
        }
      });
  }, [activeSegmentIndex, bufferTick, segments, urlByPath]);

  const activeBlobUrl =
    activeSegment && !activeSegment.isGap ? (blobUrlByPath[activeSegment.filePath] ?? null) : null;
  const activeRemoteUrl =
    activeSegment && !activeSegment.isGap ? (urlByPath[activeSegment.filePath] ?? null) : null;

  // Keep current active clip src stable during active playback to avoid mid-stream reload;
  // prefer buffered blob: URL whenever switching clips or when not yet playing.
  // Clear player source immediately when entering a gap segment.
  let activeUrl: string | null = null;
  if (activeSegment && !activeSegment.isGap) {
    const locked = activeClipLockedSrcRef.current;
    if (activeBlobUrl) {
      if (
        locked &&
        locked.filePath === activeSegment.filePath &&
        locked.src !== activeBlobUrl &&
        isPlaying &&
        !isScrubbing
      ) {
        activeUrl = locked.src;
      } else {
        activeUrl = activeBlobUrl;
        activeClipLockedSrcRef.current = { filePath: activeSegment.filePath, src: activeBlobUrl };
      }
    } else if (activeRemoteUrl) {
      activeUrl = activeRemoteUrl;
      activeClipLockedSrcRef.current = { filePath: activeSegment.filePath, src: activeRemoteUrl };
    }
  } else {
    activeClipLockedSrcRef.current = null;
  }

  const activeErr =
    activeSegment && !activeSegment.isGap ? (errByPath[activeSegment.filePath] ?? null) : null;
  const bufferedCount = useMemo(
    () => segments.filter((s) => !s.isGap && Boolean(blobUrlByPath[s.filePath])).length,
    [blobUrlByPath, segments],
  );

  // Advance playhead smoothly across gap segments when playing
  useEffect(() => {
    if (!isPlaying || isScrubbing || !activeSegment?.isGap) return;
    let lastTick = performance.now();
    const id = window.setInterval(() => {
      const now = performance.now();
      const dt = Math.max(0, (now - lastTick) / 1000);
      lastTick = now;
      setGlobalTimeSec((prev) => {
        const next = prev + dt;
        if (next >= totalDurationSec) {
          setIsPlaying(false);
          return totalDurationSec;
        }
        return next;
      });
    }, 50);
    return () => window.clearInterval(id);
  }, [activeSegment?.isGap, isPlaying, isScrubbing, totalDurationSec]);

  const seekToGlobalTime = useCallback(
    (targetGlobalSec: number, shouldPlayOverride?: boolean) => {
      const nextResolved = resolveTimelinePosition(segments, targetGlobalSec);
      if (!nextResolved) return;

      setGlobalTimeSec(nextResolved.clampedGlobalTimeSec);
      const nextShouldPlay = shouldPlayOverride ?? isPlaying;
      if (nextResolved.segment.isGap) {
        pendingSeekRef.current = null;
        latestScrubTargetRef.current = null;
        setIsFrameLoading(false);
        return;
      }
      const targetFilePath = nextResolved.segment.filePath;
      const targetLocalSec = nextResolved.localTimeSec;
      latestScrubTargetRef.current = {
        filePath: targetFilePath,
        localTimeSec: targetLocalSec,
        shouldPlay: nextShouldPlay,
      };

      const video = videoRef.current;
      if (video && !activeSegment?.isGap && activeSegment?.filePath === targetFilePath && video.readyState >= 1) {
        pendingSeekRef.current = null;
        if (Math.abs(video.currentTime - targetLocalSec) > 0.02) {
          if (!video.seeking) {
            setIsFrameLoading(true);
            video.currentTime = targetLocalSec;
          } else {
            setIsFrameLoading(true);
          }
        } else {
          setIsFrameLoading(false);
        }
        if (nextShouldPlay) {
          void video.play().catch(() => setIsPlaying(false));
        } else {
          video.pause();
        }
      } else {
        setIsFrameLoading(true);
        pendingSeekRef.current = {
          filePath: targetFilePath,
          localTimeSec: targetLocalSec,
          shouldPlay: nextShouldPlay,
        };
      }
    },
    [activeSegment?.filePath, isPlaying, segments],
  );

  const handleTogglePlay = useCallback(() => {
    if (segments.length === 0) return;
    if (isPlaying) {
      setIsPlaying(false);
      if (pendingSeekRef.current) {
        pendingSeekRef.current.shouldPlay = false;
      }
      if (latestScrubTargetRef.current) {
        latestScrubTargetRef.current.shouldPlay = false;
      }
      videoRef.current?.pause();
      return;
    }

    const atEnd = totalDurationSec > 0 && globalTimeSec >= totalDurationSec - 0.04;
    setIsPlaying(true);
    if (atEnd) {
      seekToGlobalTime(0, true);
      return;
    }

    const video = videoRef.current;
    if (resolved?.segment.isGap) {
      pendingSeekRef.current = null;
      setIsFrameLoading(false);
    } else if (video && activeSegment && activeUrl && video.readyState >= 1) {
      void video.play().catch(() => setIsPlaying(false));
    } else if (resolved) {
      pendingSeekRef.current = {
        filePath: resolved.segment.filePath,
        localTimeSec: resolved.localTimeSec,
        shouldPlay: true,
      };
    }
  }, [
    activeSegment,
    activeUrl,
    globalTimeSec,
    isPlaying,
    resolved,
    seekToGlobalTime,
    segments.length,
    totalDurationSec,
  ]);

  useEffect(() => {
    if (!isEmbed) return;
    const handleSpace = (event: KeyboardEvent) => {
      if (event.code !== "Space" || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
      if (event.target instanceof Element && event.target.closest(
        "button, a, input, textarea, select, summary, [contenteditable], [role=slider]",
      )) return;
      event.preventDefault();
      if (!event.repeat) handleTogglePlay();
    };
    window.addEventListener("keydown", handleSpace);
    return () => window.removeEventListener("keydown", handleSpace);
  }, [handleTogglePlay, isEmbed]);

  const applyMeasuredDuration = useCallback((filePath: string, duration: number) => {
    if (!Number.isFinite(duration) || duration <= 0) return;
    setActualDurations((prev) => {
      const existing = prev[filePath];
      if (existing !== undefined && Math.abs(existing - duration) < 0.02) return prev;
      return { ...prev, [filePath]: duration };
    });
  }, []);

  const handleActiveVideoLoadedMetadata = useCallback(() => {
    const video = videoRef.current;
    if (!video || !activeSegment) return;
    applyMeasuredDuration(activeSegment.filePath, video.duration);

    const latest = latestScrubTargetRef.current;
    const pending =
      latest && latest.filePath === activeSegment.filePath
        ? latest
        : pendingSeekRef.current?.filePath === activeSegment.filePath
          ? pendingSeekRef.current
          : null;

    if (pending) {
      const clampedLocal = Math.min(
        Math.max(0, pending.localTimeSec),
        Number.isFinite(video.duration) && video.duration > 0 ? video.duration : pending.localTimeSec,
      );
      if (Math.abs(video.currentTime - clampedLocal) > 0.02) {
        setIsFrameLoading(true);
        video.currentTime = clampedLocal;
      } else {
        setIsFrameLoading(false);
      }
      pendingSeekRef.current = null;
      if (pending.shouldPlay) {
        void video.play().catch(() => setIsPlaying(false));
      }
    } else {
      setIsFrameLoading(false);
      if (isPlaying) {
        void video.play().catch(() => setIsPlaying(false));
      }
    }
  }, [activeSegment, applyMeasuredDuration, isPlaying]);

  const handleActiveVideoSeeked = useCallback(() => {
    const video = videoRef.current;
    if (!video || !activeSegment) {
      setIsFrameLoading(false);
      return;
    }
    const latest = latestScrubTargetRef.current;
    if (
      latest &&
      latest.filePath === activeSegment.filePath &&
      Math.abs(video.currentTime - latest.localTimeSec) > 0.04 &&
      video.readyState >= 1
    ) {
      const clamped = Math.min(
        Math.max(0, latest.localTimeSec),
        Number.isFinite(video.duration) && video.duration > 0 ? video.duration : latest.localTimeSec,
      );
      if (Math.abs(video.currentTime - clamped) > 0.03) {
        video.currentTime = clamped;
        return;
      }
    }
    setIsFrameLoading(false);
  }, [activeSegment]);

  const handleActiveVideoCanPlay = useCallback(() => {
    const video = videoRef.current;
    if (video && !video.seeking) {
      setIsFrameLoading(false);
    }
  }, []);

  const handleActiveVideoTimeUpdate = useCallback(() => {
    const video = videoRef.current;
    if (!video || video.ended || isScrubbing || activeSegmentIndex < 0) return;
    const pending = pendingSeekRef.current;
    if (pending && activeSegment && pending.filePath === activeSegment.filePath) return;

    const nextGlobal = computeTimelineGlobalTime(
      segments,
      activeSegmentIndex,
      video.currentTime,
      true,
    );
    setGlobalTimeSec(nextGlobal);
  }, [activeSegment, activeSegmentIndex, isScrubbing, segments]);

  const handleActiveVideoEnded = useCallback(() => {
    if (activeSegmentIndex < 0) return;
    if (activeSegmentIndex < segments.length - 1) {
      const nextSeg = segments[activeSegmentIndex + 1]!;
      seekToGlobalTime(nextSeg.startSec, true);
    } else {
      setIsPlaying(false);
      setIsFrameLoading(false);
      latestScrubTargetRef.current = null;
      setGlobalTimeSec(totalDurationSec);
    }
  }, [activeSegmentIndex, seekToGlobalTime, segments, totalDurationSec]);

  const computeTimeFromPointer = useCallback(
    (clientX: number): number => {
      const el = trackRef.current;
      if (!el || totalDurationSec <= 0) return 0;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0) return 0;
      const ratio = Math.min(Math.max(0, (clientX - rect.left) / rect.width), 1);
      return ratio * totalDurationSec;
    },
    [totalDurationSec],
  );

  const handleTrackPointerDown = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      e.stopPropagation();
      if (segments.length === 0 || totalDurationSec <= 0) return;
      e.currentTarget.setPointerCapture(e.pointerId);
      wasPlayingBeforeScrubRef.current = isPlaying;
      if (isPlaying) {
        setIsPlaying(false);
        videoRef.current?.pause();
      }
      setIsScrubbing(true);
      seekToGlobalTime(computeTimeFromPointer(e.clientX), false);
    },
    [computeTimeFromPointer, isPlaying, seekToGlobalTime, segments.length, totalDurationSec],
  );

  const handleTrackPointerMove = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      if (!isScrubbing) return;
      e.stopPropagation();
      seekToGlobalTime(computeTimeFromPointer(e.clientX), false);
    },
    [computeTimeFromPointer, isScrubbing, seekToGlobalTime],
  );

  const handleTrackPointerUp = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      if (!isScrubbing) return;
      e.stopPropagation();
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
      setIsScrubbing(false);
      const finalTime = computeTimeFromPointer(e.clientX);
      const shouldResume =
        wasPlayingBeforeScrubRef.current && totalDurationSec > 0 && finalTime < totalDurationSec - 0.04;
      if (shouldResume) {
        setIsPlaying(true);
        seekToGlobalTime(finalTime, true);
      } else {
        seekToGlobalTime(finalTime, false);
      }
    },
    [computeTimeFromPointer, isScrubbing, seekToGlobalTime, totalDurationSec],
  );

  const handleTrackKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLDivElement>) => {
      if (segments.length === 0 || totalDurationSec <= 0) return;
      if (e.key === " " || e.key === "Enter") {
        e.preventDefault();
        if (!isEmbed || !e.repeat) handleTogglePlay();
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        seekToGlobalTime(globalTimeSec - 1);
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        seekToGlobalTime(globalTimeSec + 1);
      } else if (e.key === "Home") {
        e.preventDefault();
        seekToGlobalTime(0);
      } else if (e.key === "End") {
        e.preventDefault();
        seekToGlobalTime(totalDurationSec);
      }
    },
    [globalTimeSec, handleTogglePlay, isEmbed, seekToGlobalTime, segments.length, totalDurationSec],
  );

  const resizeStartRef = useRef<{ startX: number; startWidth: number } | null>(null);
  const handleResizePointerDown = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      if (!onResizeWidth) return;
      e.stopPropagation();
      e.preventDefault();
      e.currentTarget.setPointerCapture(e.pointerId);
      resizeStartRef.current = { startX: e.clientX, startWidth: width };
    },
    [onResizeWidth, width],
  );
  const handleResizePointerMove = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      if (!resizeStartRef.current || !onResizeWidth) return;
      e.stopPropagation();
      const deltaCanvas = (e.clientX - resizeStartRef.current.startX) / Math.max(0.1, zoom);
      const next = clampTimelineWidth(resizeStartRef.current.startWidth + deltaCanvas);
      if (next !== undefined) onResizeWidth(next);
    },
    [onResizeWidth, zoom],
  );
  const handleResizePointerUp = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    if (!resizeStartRef.current) return;
    e.stopPropagation();
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    resizeStartRef.current = null;
  }, []);

  const handleShare = async () => {
    setIsCreatingShare(true);
    setShareStatus("");
    try {
      if (node?.projectId) {
        const res = await createTimelineShareFromClips(node.projectId, connectedVideos);
        setShare({ url: res.url, expiresAt: res.expiresAt });
        return;
      }
      const [links, noteTokenRes] = await Promise.all([
        Promise.all(readyVideos.map(async ({ filePath }) => {
          const resource = await getResourceTempLink(filePath);
          return [filePath, resource.link ?? ""] as const;
        })),
        Promise.resolve({} as { token?: string }),
      ]);
      setShare(createTimelineEmbed(connectedVideos, Object.fromEntries(links), noteTokenRes.token ?? null));
    } catch {
      setShare(null);
      setShareStatus("Không tạo được link embed. Hãy làm mới Timeline rồi thử lại.");
    } finally {
      setIsCreatingShare(false);
    }
  };

  const progressPct =
    totalDurationSec > 0 ? Math.min(100, Math.max(0, (globalTimeSec / totalDurationSec) * 100)) : 0;

  const track = (
    <div
      ref={trackRef}
      className={`cf-timeline-track${isScrubbing ? " scrubbing" : ""}`}
      role="slider"
      tabIndex={0}
      aria-label="Thanh timeline video"
      aria-valuemin={0}
      aria-valuemax={Number(totalDurationSec.toFixed(2))}
      aria-valuenow={Number(globalTimeSec.toFixed(2))}
      onPointerDown={handleTrackPointerDown}
      onPointerMove={handleTrackPointerMove}
      onPointerUp={handleTrackPointerUp}
      onPointerCancel={handleTrackPointerUp}
      onKeyDown={handleTrackKeyDown}
    >
      {renderTrackDetails ? renderTrackDetails({
        segments, totalDurationSec, activeSegmentIndex, blobUrlByPath,
      }) : (
        <div className="cf-timeline-segments">
          {segments.map((seg, idx) => {
            const widthPct = totalDurationSec > 0 ? (seg.durationSec / totalDurationSec) * 100 : 0;
            const isActive = idx === activeSegmentIndex;
            const isBuffered = !seg.isGap && Boolean(blobUrlByPath[seg.filePath]);
            return (
              <div
                key={seg.sceneIndex}
                className={`cf-timeline-seg${seg.isGap ? " gap" : ""}${isActive ? " active" : ""}${idx % 2 === 1 ? " alt" : ""}${isBuffered ? " buffered" : ""}`}
                style={{ width: `${widthPct}%` }}
                title={`#${seg.orderNumber} ${seg.nodeName} (${seg.durationSec.toFixed(1)}s)${seg.isGap ? " · Chờ chốt video" : isBuffered ? " · Đã đệm" : ""}`}
              >
                <span className="cf-timeline-seg-label">
                  {seg.orderNumber}.{seg.shortLabel}
                </span>
              </div>
            );
          })}
        </div>
      )}

      <div className="cf-timeline-progress" style={{ width: `${progressPct}%` }} />
      <div className="cf-timeline-playhead" style={{ left: `${progressPct}%` }}>
        <div className="cf-timeline-playhead-knob" />
      </div>
    </div>
  );

  return (
    <div
      className={`cf-node cf-node-timeline${readyVideos.length > 0 ? " ready" : ""}`}
      style={{
        left: position?.x,
        top: position?.y,
        width: node ? clampTimelineWidth(width) ?? width : "100%",
      }}
    >
      {node && (
        <>
          <button
            type="button"
            className={`cf-port cf-port-in-top cf-port-timeline${isPortCompatible ? " compatible" : ""}${isPortHovered ? " hovered" : ""}`}
            data-port-in={TIMELINE_NODE_KEY}
            disabled={!onInputPortClick}
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              onInputPortClick?.(e);
            }}
            title="Nhận kết nối từ cổng dưới các node Video"
            aria-label="Cổng vào node Preview Timeline"
          />

          <div className="cf-node-head" data-drag-node={TIMELINE_NODE_KEY}>
            <span className="cf-node-title">
              <VideoIcon size={13} />
              <span>Preview Timeline</span>
            </span>
            <div className="cf-row-actions">
              <span className={`cf-node-badge ${segments.length > 0 ? "ok" : "purple"}`}>
                {readyVideos.length}/{connectedVideos.length} sẵn sàng
              </span>
              <button
                type="button"
                className="btn-ghost btn-xs nodrag"
                disabled={readyVideos.length === 0 || isCreatingShare}
                aria-expanded={Boolean(share)}
                onMouseDown={(e) => e.stopPropagation()}
                onClick={handleShare}
              >
                {isCreatingShare ? "Đang tạo link…" : "Share"}
              </button>
              {onRefresh && (
                <button
                  type="button"
                  className="btn-ghost btn-xs cf-node-refresh-btn nodrag"
                  disabled={isRefreshing}
                  onMouseDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation();
                    void onRefresh();
                  }}
                  title={isRefreshing ? "Đang tải lại..." : "Làm mới dữ liệu Preview Timeline"}
                  aria-label={isRefreshing ? "Đang tải lại..." : "Làm mới dữ liệu Preview Timeline"}
                >
                  <RefreshIcon size={12} className={isRefreshing ? "cf-spin" : undefined} />
                </button>
              )}
              {onDelete && (
                <button
                  type="button"
                  className="btn-ghost btn-xs cf-release-del-btn nodrag"
                  onMouseDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation();
                    onDelete();
                  }}
                  title="Xóa node Preview Timeline"
                  aria-label="Xóa node Preview Timeline"
                >
                  <TrashIcon size={12} />
                </button>
              )}
            </div>
          </div>
        </>
      )}

      <div className="cf-node-body nodrag" onMouseDown={(e) => e.stopPropagation()}>
        {share && (
          <div className="cf-timeline-share">
            <label>
              Link embed
              <input value={share.url} readOnly onFocus={(e) => e.currentTarget.select()} />
            </label>
            <div className="cf-row-actions">
              <button type="button" className="btn btn-xs" onClick={async () => {
                const ok = await copyTextToClipboard(share.url);
                setShareStatus(ok ? "Đã sao chép link embed." : "Chọn và sao chép link trong ô phía trên.");
              }}>Sao chép</button>
              <button type="button" className="btn-ghost btn-xs" onClick={() => {
                setShare(null);
                setShareStatus("");
              }}>Đóng</button>
            </div>
            <small>Ai có link đều xem được đến {new Date(share.expiresAt).toLocaleString("vi-VN")}.</small>
          </div>
        )}
        {shareStatus && <small role="status">{shareStatus}</small>}
        {isRefreshing && (
          <div className="cf-node-refresh-status" role="status">
            Đang tải lại dữ liệu...
          </div>
        )}
        {refreshError && (
          <div className="cf-error-banner" role="alert">
            {refreshError}
          </div>
        )}
        {connectedVideos.length === 0 ? (
          <div className="cf-release-empty">
            Nối các node video vào cổng bên trái để ghép timeline preview theo thứ tự từ 1 đến hết.
          </div>
        ) : (
          <>
            <div className="cf-timeline-stage">
              {activeImagePath && activeImageUrl ? (
                <img
                  key={activeImagePath}
                  src={activeImageUrl}
                  alt={`Ảnh đã chốt · Cảnh ${activeSegment?.orderNumber}`}
                  className="cf-timeline-still"
                  onError={() => setErrByPath((prev) => ({ ...prev, [activeImagePath]: "Không tải được ảnh." }))}
                />
              ) : activeSegment?.isGap ? (
                <div className="cf-timeline-stage-msg cf-timeline-stage-gap">
                  Chưa có video — đang chờ chốt phương án
                </div>
              ) : activeErr ? (
                <div className="cf-timeline-stage-msg">{activeErr}</div>
              ) : activeUrl ? (
                <video
                  key={activeSegment?.filePath}
                  ref={videoRef}
                  src={activeUrl}
                  playsInline
                  preload="auto"
                  className="cf-timeline-video"
                  onLoadedMetadata={handleActiveVideoLoadedMetadata}
                  onCanPlay={handleActiveVideoCanPlay}
                  onSeeked={handleActiveVideoSeeked}
                  onTimeUpdate={handleActiveVideoTimeUpdate}
                  onEnded={handleActiveVideoEnded}
                  onError={() => {
                    if (!activeSegment) return;
                    setIsPlaying(false);
                    setErrByPath((prev) => ({ ...prev, [activeSegment.filePath]: "Không phát được clip." }));
                  }}
                />
              ) : (
                <div className="cf-timeline-stage-msg">Đang tải clip...</div>
              )}

              {activeSegment && (
                <div className="cf-timeline-stage-overlay">
                  <span className="cf-timeline-clip-tag">
                    #{activeSegment.orderNumber} {activeSegment.nodeName}
                  </span>
                  {!activeSegment.isGap && (isFrameLoading || !activeUrl) && !activeErr && (
                    <span className="cf-timeline-loading-badge" role="status">
                      Đang tải khung hình...
                    </span>
                  )}
                </div>
              )}
            </div>

            <div className="cf-timeline-controls">
              <button
                type="button"
                className="btn btn-xs cf-timeline-play-btn"
                onClick={handleTogglePlay}
                title={`${isPlaying ? "Tạm dừng" : "Phát timeline"}${isEmbed ? " (Space)" : ""}`}
                aria-keyshortcuts={isEmbed ? "Space" : undefined}
                aria-label={isPlaying ? "Tạm dừng" : "Phát timeline"}
              >
                {isPlaying ? <PauseIcon size={13} /> : <PlayIcon size={13} />}
              </button>

              <span className="cf-timeline-timecode">
                {formatTimelineTimecode(globalTimeSec)} / {formatTimelineTimecode(totalDurationSec)}
              </span>

              <span
                className={`cf-timeline-buffer-pill${readyVideos.length > 0 && bufferedCount === readyVideos.length ? " ready" : ""}`}
                title="Số clip đã tải trước vào bộ nhớ để tua mượt"
              >
                Đệm {bufferedCount}/{readyVideos.length}
              </span>

              <span className="cf-timeline-clip-count">
                {activeSegmentIndex + 1}/{segments.length} clip
              </span>
            </div>

            {wrapTrack ? wrapTrack(track, progressPct) : track}

            {node && pendingVideos.length > 0 && (
              <div className="cf-timeline-pending-note">
                Chưa sẵn sàng (tự chèn đúng thứ tự khi xong):{" "}
                {pendingVideos.map((v) => `#${v.orderNumber} ${v.shortLabel}`).join(", ")}
              </div>
            )}

            {/* Preload metadata of non-active ready clips for accurate segment boundaries */}
            <div style={{ display: "none" }} aria-hidden="true">
              {readyVideos.map((item) => {
                const url = blobUrlByPath[item.filePath] ?? urlByPath[item.filePath];
                if (!url || item.filePath === activeSegment?.filePath) return null;
                if (actualDurations[item.filePath] !== undefined) return null;
                return (
                  <video
                    key={item.filePath}
                    src={url}
                    preload="metadata"
                    onLoadedMetadata={(e) =>
                      applyMeasuredDuration(item.filePath, e.currentTarget.duration)
                    }
                  />
                );
              })}
            </div>
          </>
        )}

        {onConnectAllVideos && unconnectedCount > 0 && (
          <button
            type="button"
            className="btn-ghost btn-xs cf-full-btn"
            onClick={onConnectAllVideos}
          >
            <LinkIcon size={12} />
            <span>Nối tất cả video ({unconnectedCount})</span>
          </button>
        )}
      </div>

      {onResizeWidth && (
        <div
          className="cf-timeline-resize-handle nodrag"
          role="separator"
          aria-orientation="vertical"
          aria-label="Kéo để thay đổi kích thước Preview Timeline"
          title={`Kéo để thay đổi kích thước (${TIMELINE_MIN_WIDTH}–${TIMELINE_MAX_WIDTH}px)`}
          onMouseDown={(e) => e.stopPropagation()}
          onPointerDown={handleResizePointerDown}
          onPointerMove={handleResizePointerMove}
          onPointerUp={handleResizePointerUp}
          onPointerCancel={handleResizePointerUp}
        />
      )}
    </div>
  );
}
