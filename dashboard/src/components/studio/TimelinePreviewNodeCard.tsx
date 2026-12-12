import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { getResourceTempLink } from "../../lib/api";
import {
  buildTimelineSegments,
  computeTimelineGlobalTime,
  formatTimelineTimecode,
  getConnectedTimelineVideos,
  resolveTimelinePosition,
  TIMELINE_NODE_KEY,
} from "../../lib/timelinePreview";
import type { CinemaFlowEdge, CinemaFlowNodePosition, CinemaFlowSceneState } from "../../types";
import { LinkIcon, PauseIcon, PlayIcon, TrashIcon, VideoIcon } from "../common/Icons";

export function TimelinePreviewNodeCard(props: {
  position: CinemaFlowNodePosition;
  width: number;
  portInYOffset: number;
  scenes: Pick<CinemaFlowSceneState, "plan" | "video">[];
  videoEdges: CinemaFlowEdge[];
  isPortCompatible: boolean;
  isPortHovered: boolean;
  onInputPortClick: (e: ReactMouseEvent<HTMLButtonElement>) => void;
  onConnectAllVideos: () => void;
  onDelete: () => void;
}) {
  const {
    position,
    width,
    portInYOffset,
    scenes,
    videoEdges,
    isPortCompatible,
    isPortHovered,
    onInputPortClick,
    onConnectAllVideos,
    onDelete,
  } = props;

  const connectedVideos = useMemo(
    () => getConnectedTimelineVideos(scenes, videoEdges),
    [scenes, videoEdges],
  );
  const readyVideos = useMemo(
    () => connectedVideos.filter((item) => item.isReady),
    [connectedVideos],
  );
  const pendingVideos = useMemo(
    () => connectedVideos.filter((item) => !item.isReady),
    [connectedVideos],
  );
  const unconnectedCount = Math.max(0, scenes.length - connectedVideos.length);

  const [urlByPath, setUrlByPath] = useState<Record<string, string>>({});
  const [errByPath, setErrByPath] = useState<Record<string, string>>({});
  const [actualDurations, setActualDurations] = useState<Record<string, number>>({});
  const inFlightPathsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    let cancelled = false;
    const missingPaths = readyVideos
      .map((v) => v.filePath)
      .filter((p) => !urlByPath[p] && !inFlightPathsRef.current.has(p));

    if (missingPaths.length === 0) return;

    for (const path of missingPaths) {
      inFlightPathsRef.current.add(path);
      void getResourceTempLink(path)
        .then((res) => {
          if (cancelled) return;
          if (res.link) {
            setUrlByPath((prev) => (prev[path] === res.link ? prev : { ...prev, [path]: res.link! }));
            setErrByPath((prev) => {
              if (!(path in prev)) return prev;
              const next = { ...prev };
              delete next[path];
              return next;
            });
          } else {
            setErrByPath((prev) => ({
              ...prev,
              [path]: res.error || "Không lấy được link video",
            }));
          }
        })
        .catch(() => {
          if (cancelled) return;
          setErrByPath((prev) => ({
            ...prev,
            [path]: "Lỗi tải link video",
          }));
        })
        .finally(() => {
          inFlightPathsRef.current.delete(path);
        });
    }

    return () => {
      cancelled = true;
    };
  }, [readyVideos, urlByPath]);

  const { segments, totalDurationSec } = useMemo(
    () => buildTimelineSegments(connectedVideos, actualDurations),
    [connectedVideos, actualDurations],
  );

  const [globalTimeSec, setGlobalTimeSec] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const [isScrubbing, setIsScrubbing] = useState(false);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const trackRef = useRef<HTMLDivElement | null>(null);
  const pendingSeekRef = useRef<{
    filePath: string;
    localTimeSec: number;
    shouldPlay: boolean;
  } | null>(null);
  const wasPlayingBeforeScrubRef = useRef(false);

  useEffect(() => {
    if (segments.length === 0) {
      setGlobalTimeSec(0);
      setIsPlaying(false);
      pendingSeekRef.current = null;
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
  const activeUrl = activeSegment ? (urlByPath[activeSegment.filePath] ?? null) : null;
  const activeErr = activeSegment ? (errByPath[activeSegment.filePath] ?? null) : null;

  const seekToGlobalTime = useCallback(
    (targetGlobalSec: number, shouldPlayOverride?: boolean) => {
      const nextResolved = resolveTimelinePosition(segments, targetGlobalSec);
      if (!nextResolved) return;

      setGlobalTimeSec(nextResolved.clampedGlobalTimeSec);
      const nextShouldPlay = shouldPlayOverride ?? isPlaying;
      const video = videoRef.current;

      if (
        video &&
        activeSegment?.filePath === nextResolved.segment.filePath &&
        video.readyState >= 1
      ) {
        pendingSeekRef.current = null;
        if (Math.abs(video.currentTime - nextResolved.localTimeSec) > 0.02) {
          video.currentTime = nextResolved.localTimeSec;
        }
        if (nextShouldPlay) {
          void video.play().catch(() => setIsPlaying(false));
        } else {
          video.pause();
        }
      } else {
        pendingSeekRef.current = {
          filePath: nextResolved.segment.filePath,
          localTimeSec: nextResolved.localTimeSec,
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
    if (video && activeSegment && activeUrl && video.readyState >= 1) {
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

    const pending = pendingSeekRef.current;
    if (pending && pending.filePath === activeSegment.filePath) {
      const clampedLocal = Math.min(
        Math.max(0, pending.localTimeSec),
        Number.isFinite(video.duration) && video.duration > 0 ? video.duration : pending.localTimeSec,
      );
      video.currentTime = clampedLocal;
      pendingSeekRef.current = null;
      if (pending.shouldPlay) {
        void video.play().catch(() => setIsPlaying(false));
      }
    } else if (isPlaying) {
      void video.play().catch(() => setIsPlaying(false));
    }
  }, [activeSegment, applyMeasuredDuration, isPlaying]);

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
      }
    },
    [computeTimeFromPointer, isScrubbing, seekToGlobalTime, totalDurationSec],
  );

  const handleTrackKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLDivElement>) => {
      if (segments.length === 0 || totalDurationSec <= 0) return;
      if (e.key === " " || e.key === "Enter") {
        e.preventDefault();
        handleTogglePlay();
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
    [globalTimeSec, handleTogglePlay, seekToGlobalTime, segments.length, totalDurationSec],
  );

  const progressPct =
    totalDurationSec > 0 ? Math.min(100, Math.max(0, (globalTimeSec / totalDurationSec) * 100)) : 0;

  return (
    <div
      className={`cf-node cf-node-timeline${segments.length > 0 ? " ready" : ""}`}
      style={{
        left: position.x,
        top: position.y,
        width,
      }}
    >
      <button
        type="button"
        className={`cf-port cf-port-in cf-port-video${isPortCompatible ? " compatible" : ""}${isPortHovered ? " hovered" : ""}`}
        style={{ top: portInYOffset }}
        data-port-in={TIMELINE_NODE_KEY}
        onMouseDown={(e) => e.stopPropagation()}
        onClick={(e) => {
          e.stopPropagation();
          onInputPortClick(e);
        }}
        title="Nhận kết nối từ các node Video"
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
        </div>
      </div>

      <div className="cf-node-body nodrag" onMouseDown={(e) => e.stopPropagation()}>
        {connectedVideos.length === 0 ? (
          <div className="cf-release-empty">
            Nối các node video vào cổng bên trái để ghép timeline preview theo thứ tự từ 1 đến hết.
          </div>
        ) : segments.length === 0 ? (
          <div className="cf-timeline-waiting">
            <div className="cf-timeline-waiting-title">
              Chưa có clip nào render xong ({pendingVideos.length} đang chờ)
            </div>
            <div className="cf-timeline-pending-list nowheel">
              {pendingVideos.map((item) => (
                <span key={item.sceneIndex} className="cf-timeline-pending-pill">
                  #{item.orderNumber} {item.shortLabel}
                  {item.isRendering ? " · Đang render" : item.error ? " · Lỗi" : " · Chưa render"}
                </span>
              ))}
            </div>
          </div>
        ) : (
          <>
            <div className="cf-timeline-stage">
              {activeErr ? (
                <div className="cf-timeline-stage-msg">{activeErr}</div>
              ) : activeUrl ? (
                <video
                  ref={videoRef}
                  src={activeUrl}
                  playsInline
                  preload="auto"
                  className="cf-timeline-video"
                  onLoadedMetadata={handleActiveVideoLoadedMetadata}
                  onTimeUpdate={handleActiveVideoTimeUpdate}
                  onEnded={handleActiveVideoEnded}
                />
              ) : (
                <div className="cf-timeline-stage-msg">Đang tải clip...</div>
              )}

              {activeSegment && (
                <div className="cf-timeline-stage-overlay">
                  <span className="cf-timeline-clip-tag">
                    #{activeSegment.orderNumber} {activeSegment.nodeName}
                  </span>
                </div>
              )}
            </div>

            <div className="cf-timeline-controls">
              <button
                type="button"
                className="btn btn-xs cf-timeline-play-btn"
                onClick={handleTogglePlay}
                title={isPlaying ? "Tạm dừng" : "Phát timeline"}
                aria-label={isPlaying ? "Tạm dừng" : "Phát timeline"}
              >
                {isPlaying ? <PauseIcon size={13} /> : <PlayIcon size={13} />}
              </button>

              <span className="cf-timeline-timecode">
                {formatTimelineTimecode(globalTimeSec)} / {formatTimelineTimecode(totalDurationSec)}
              </span>

              <span className="cf-timeline-clip-count">
                {activeSegmentIndex + 1}/{segments.length} clip
              </span>
            </div>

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
              <div className="cf-timeline-segments">
                {segments.map((seg, idx) => {
                  const widthPct = totalDurationSec > 0 ? (seg.durationSec / totalDurationSec) * 100 : 0;
                  const isActive = idx === activeSegmentIndex;
                  return (
                    <div
                      key={seg.sceneIndex}
                      className={`cf-timeline-seg${isActive ? " active" : ""}${idx % 2 === 1 ? " alt" : ""}`}
                      style={{ width: `${widthPct}%` }}
                      title={`#${seg.orderNumber} ${seg.nodeName} (${seg.durationSec.toFixed(1)}s)`}
                    >
                      <span className="cf-timeline-seg-label">
                        {seg.orderNumber}.{seg.shortLabel}
                      </span>
                    </div>
                  );
                })}
              </div>

              <div className="cf-timeline-progress" style={{ width: `${progressPct}%` }} />
              <div className="cf-timeline-playhead" style={{ left: `${progressPct}%` }}>
                <div className="cf-timeline-playhead-knob" />
              </div>
            </div>

            {pendingVideos.length > 0 && (
              <div className="cf-timeline-pending-note">
                Chưa sẵn sàng (tự chèn đúng thứ tự khi xong):{" "}
                {pendingVideos.map((v) => `#${v.orderNumber} ${v.shortLabel}`).join(", ")}
              </div>
            )}

            {/* Preload metadata of non-active ready clips for accurate segment boundaries */}
            <div style={{ display: "none" }} aria-hidden="true">
              {readyVideos.map((item) => {
                const url = urlByPath[item.filePath];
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

        {unconnectedCount > 0 && (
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
    </div>
  );
}
