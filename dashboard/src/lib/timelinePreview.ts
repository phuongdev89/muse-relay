import type {
  CinemaFlowEdge,
  CinemaFlowNodePosition,
  CinemaFlowSceneState,
  CinemaFlowTimelinePreviewState,
} from "../types";
import { RELEASE_NODE_KEY } from "./releaseZip";

export const TIMELINE_NODE_KEY = "timeline_preview";
export const TIMELINE_MIN_WIDTH = 300;
export const TIMELINE_MAX_WIDTH = 960;
const DEFAULT_CLIP_DURATION_SEC = 5;
const MIN_CLIP_DURATION_SEC = 0.1;

/** Clamps a user-resized timeline node width into `[TIMELINE_MIN_WIDTH, TIMELINE_MAX_WIDTH]`. */
export function clampTimelineWidth(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return Math.round(Math.min(TIMELINE_MAX_WIDTH, Math.max(TIMELINE_MIN_WIDTH, value)));
}

export function isTimelineNodeKey(key: string | null | undefined): boolean {
  return key === TIMELINE_NODE_KEY;
}

/**
 * Compute a clean default position for the `timeline_preview` node to the right
 * of all video nodes, offsetting vertically if a `release` node already sits there.
 */
export function computeTimelineNodePosition(
  nodePositions: Record<string, CinemaFlowNodePosition>,
  sceneCount: number,
  cardWidth = 300,
  rootWidth = 360,
): CinemaFlowNodePosition {
  let maxX = 40;
  let targetY = 240;
  if (sceneCount > 0) {
    let sumY = 0;
    let count = 0;
    for (let i = 0; i < sceneCount; i++) {
      const vp = nodePositions[`video_${i}`];
      if (vp) {
        if (vp.x > maxX) maxX = vp.x;
        sumY += vp.y;
        count += 1;
      }
    }
    if (count > 0) targetY = Math.round(sumY / count);
  } else {
    const rootPos = nodePositions.root ?? { x: 40, y: 240 };
    maxX = rootPos.x + rootWidth;
    targetY = rootPos.y;
  }

  const x = maxX + cardWidth + 90;
  const releasePos = nodePositions[RELEASE_NODE_KEY];
  if (
    releasePos &&
    Math.abs(releasePos.x - x) < 180 &&
    Math.abs(releasePos.y - targetY) < 220
  ) {
    targetY = releasePos.y + 260;
  }

  return { x, y: targetY };
}

/**
 * Reconcile Timeline Preview node position when a storyboard replaces all scenes.
 */
export function reconcileTimelineAfterStoryboardChange(params: {
  timelinePreview: CinemaFlowTimelinePreviewState | null;
  nextPositions: Record<string, CinemaFlowNodePosition>;
  nextSceneCount: number;
  cardWidth?: number;
  rootWidth?: number;
}): {
  timelinePreview: CinemaFlowTimelinePreviewState | null;
  nodePositions: Record<string, CinemaFlowNodePosition>;
} {
  const nodePositions = { ...params.nextPositions };
  if (params.timelinePreview) {
    nodePositions[TIMELINE_NODE_KEY] = computeTimelineNodePosition(
      nodePositions,
      params.nextSceneCount,
      params.cardWidth,
      params.rootWidth,
    );
  } else {
    delete nodePositions[TIMELINE_NODE_KEY];
  }
  return {
    timelinePreview: params.timelinePreview,
    nodePositions,
  };
}

export interface TimelineConnectedVideo {
  sceneIndex: number;
  orderNumber: number;
  shortLabel: string;
  nodeName: string;
  filePath: string;
  fallbackDurationSec: number;
  isReady: boolean;
  isRendering: boolean;
  error: string | null;
}

export interface TimelineSegment {
  sceneIndex: number;
  orderNumber: number;
  shortLabel: string;
  nodeName: string;
  filePath: string;
  isGap: boolean;
  durationSec: number;
  startSec: number;
  endSec: number;
}

export interface ResolvedTimelinePosition {
  segmentIndex: number;
  segment: TimelineSegment;
  localTimeSec: number;
  clampedGlobalTimeSec: number;
  isAtEnd: boolean;
}

function normalizeDurationSec(value: number | undefined | null): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return DEFAULT_CLIP_DURATION_SEC;
  }
  return Math.max(MIN_CLIP_DURATION_SEC, value);
}

/**
 * Collect video nodes connected into `timeline_preview`, always ordered by
 * `sceneIndex` ascending (1..N) even if edges or renders complete out of order.
 */
export function getConnectedTimelineVideos(
  scenes: Pick<CinemaFlowSceneState, "plan" | "video">[],
  videoEdges: CinemaFlowEdge[],
): TimelineConnectedVideo[] {
  const connectedIndices = new Set<number>();
  for (const edge of videoEdges) {
    if (edge.to !== TIMELINE_NODE_KEY) continue;
    const match = /^video_(\d+)$/.exec(edge.from);
    if (!match) continue;
    const idx = Number(match[1]);
    if (Number.isInteger(idx) && idx >= 0 && idx < scenes.length) {
      connectedIndices.add(idx);
    }
  }

  return Array.from(connectedIndices)
    .sort((a, b) => a - b)
    .map((sceneIndex) => {
      const scene = scenes[sceneIndex]!;
      const rawId = scene.plan?.id?.trim();
      const shortLabel = rawId || `S${sceneIndex + 1}`;
      const nodeName = `${shortLabel}_VIDEO`;
      const filePath = typeof scene.video?.file_path === "string" ? scene.video.file_path.trim() : "";
      return {
        sceneIndex,
        orderNumber: sceneIndex + 1,
        shortLabel,
        nodeName,
        filePath,
        fallbackDurationSec: normalizeDurationSec(scene.plan?.durationSeconds),
        isReady: filePath.length > 0,
        isRendering: Boolean(scene.video?.isRendering),
        error: scene.video?.error ?? null,
      };
    });
}

/**
 * Build contiguous timeline segments for every connected scene in order,
 * preserving gap slots (using storyboard/default duration) for scenes without ready video.
 */
export function buildTimelineSegments(
  items: TimelineConnectedVideo[],
  actualDurationsByPath: Record<string, number> = {},
): { segments: TimelineSegment[]; totalDurationSec: number } {
  const segments: TimelineSegment[] = [];
  let cursor = 0;

  for (const item of items) {
    const isGap = !item.isReady;
    const measured = !isGap ? actualDurationsByPath[item.filePath] : undefined;
    const durationSec =
      typeof measured === "number" && Number.isFinite(measured) && measured > 0
        ? Math.max(MIN_CLIP_DURATION_SEC, measured)
        : item.fallbackDurationSec;
    const startSec = cursor;
    const endSec = startSec + durationSec;
    segments.push({
      sceneIndex: item.sceneIndex,
      orderNumber: item.orderNumber,
      shortLabel: item.shortLabel,
      nodeName: item.nodeName,
      filePath: isGap ? "" : item.filePath,
      isGap,
      durationSec,
      startSec,
      endSec,
    });
    cursor = endSec;
  }

  return {
    segments,
    totalDurationSec: cursor,
  };
}

/**
 * Map a global timeline timestamp (seconds) to the exact segment and local offset.
 * At internal boundaries (`globalTimeSec === seg[i].endSec`), resolves to `seg[i+1]` at `0`.
 * At `globalTimeSec >= totalDurationSec`, resolves to the last segment at its end.
 */
export function resolveTimelinePosition(
  segments: TimelineSegment[],
  globalTimeSec: number,
): ResolvedTimelinePosition | null {
  if (segments.length === 0) return null;
  const totalDurationSec = segments[segments.length - 1]!.endSec;
  const safeInput = Number.isFinite(globalTimeSec) ? globalTimeSec : 0;
  const clampedGlobalTimeSec = Math.min(Math.max(0, safeInput), totalDurationSec);

  if (clampedGlobalTimeSec >= totalDurationSec) {
    const lastIndex = segments.length - 1;
    const lastSegment = segments[lastIndex]!;
    return {
      segmentIndex: lastIndex,
      segment: lastSegment,
      localTimeSec: lastSegment.durationSec,
      clampedGlobalTimeSec: totalDurationSec,
      isAtEnd: true,
    };
  }

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    if (clampedGlobalTimeSec < seg.endSec) {
      return {
        segmentIndex: i,
        segment: seg,
        localTimeSec: Math.max(0, clampedGlobalTimeSec - seg.startSec),
        clampedGlobalTimeSec,
        isAtEnd: false,
      };
    }
  }

  const lastIndex = segments.length - 1;
  const lastSegment = segments[lastIndex]!;
  return {
    segmentIndex: lastIndex,
    segment: lastSegment,
    localTimeSec: lastSegment.durationSec,
    clampedGlobalTimeSec: totalDurationSec,
    isAtEnd: true,
  };
}

/**
 * Convert an active segment index + local video time back to global timeline seconds.
 * When `clampBeforeNextBoundary` is true and the segment is not the last one,
 * caps the result just below `seg.endSec` so `onTimeUpdate` never prematurely
 * switches the active segment before `onEnded` fires.
 */
export function computeTimelineGlobalTime(
  segments: TimelineSegment[],
  segmentIndex: number,
  localTimeSec: number,
  clampBeforeNextBoundary = false,
): number {
  const seg = segments[segmentIndex];
  if (!seg) return 0;
  const safeLocal = Number.isFinite(localTimeSec) ? localTimeSec : 0;
  const clampedLocal = Math.min(Math.max(0, safeLocal), seg.durationSec);
  const rawGlobal = seg.startSec + clampedLocal;
  if (clampBeforeNextBoundary && segmentIndex < segments.length - 1) {
    return Math.min(rawGlobal, Math.max(seg.startSec, seg.endSec - 0.001));
  }
  return rawGlobal;
}

/**
 * Format seconds into `MM:SS.d` for the timeline editor timecode display.
 */
export function formatTimelineTimecode(seconds: number): string {
  const safe = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  const mins = Math.floor(safe / 60);
  const secs = safe - mins * 60;
  const wholeSecs = Math.floor(secs);
  const tenths = Math.min(9, Math.floor((secs - wholeSecs) * 10 + 1e-6));
  const mm = String(mins).padStart(2, "0");
  const ss = String(wholeSecs).padStart(2, "0");
  return `${mm}:${ss}.${tenths}`;
}
