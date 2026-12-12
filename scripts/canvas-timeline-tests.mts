import assert from "node:assert/strict";
import {
  computeBufferPriorityOrder,
  TimelineBlobCache,
} from "../dashboard/src/lib/timelineBuffer.js";
import {
  buildTimelineSegments,
  computeTimelineGlobalTime,
  computeTimelineNodePosition,
  formatTimelineTimecode,
  getConnectedTimelineVideos,
  reconcileTimelineAfterStoryboardChange,
  resolveTimelinePosition,
  TIMELINE_NODE_KEY,
} from "../dashboard/src/lib/timelinePreview.js";
import { RELEASE_NODE_KEY } from "../dashboard/src/lib/releaseZip.js";
import type { CinemaFlowEdge, CinemaFlowSceneState } from "../dashboard/src/types.js";

function makeScene(
  id: string,
  durationSeconds: number,
  filePath: string | null,
  opts?: { isRendering?: boolean; error?: string | null },
): Pick<CinemaFlowSceneState, "plan" | "video"> {
  return {
    plan: {
      id,
      nameVi: `Cảnh ${id}`,
      role: "body",
      durationSeconds,
      editorialTrimNotes: "",
      startPrompt: "",
      endPrompt: "",
      videoPrompt: "",
      scaleAnchorDesc: "",
      stateChange: "",
    },
    startFrame: undefined as never,
    endFrame: undefined as never,
    video: {
      file_path: filePath,
      isRendering: opts?.isRendering,
      error: opts?.error ?? null,
    },
  } as unknown as Pick<CinemaFlowSceneState, "plan" | "video">;
}

// 1. Preserves sceneIndex order even when edges arrive out of order and clips render out of order
const scenesOutOfOrder = [
  makeScene("S1", 4, "/videos/s1.mp4"),
  makeScene("S2", 5, null, { isRendering: true }), // still rendering
  makeScene("S3", 6, "/videos/s3.mp4"), // finished before S2
  makeScene("S4", 3, null, { error: "Timeout" }),
];

const edgesOutOfOrder: CinemaFlowEdge[] = [
  { id: "e-3", from: "video_3", to: TIMELINE_NODE_KEY },
  { id: "e-1", from: "video_1", to: TIMELINE_NODE_KEY },
  { id: "e-2", from: "video_2", to: TIMELINE_NODE_KEY },
  { id: "e-0", from: "video_0", to: TIMELINE_NODE_KEY },
  { id: "e-dup", from: "video_2", to: TIMELINE_NODE_KEY }, // duplicate edge ignored
  { id: "e-other", from: "video_0", to: RELEASE_NODE_KEY }, // other target ignored
];

const connected = getConnectedTimelineVideos(scenesOutOfOrder, edgesOutOfOrder);
assert.deepEqual(
  connected.map((c) => c.sceneIndex),
  [0, 1, 2, 3],
  "connected clips must be sorted by sceneIndex ascending",
);
assert.equal(connected[1]!.isReady, false);
assert.equal(connected[1]!.isRendering, true);
assert.equal(connected[3]!.isReady, false);
assert.equal(connected[3]!.error, "Timeout");

const partialBuilt = buildTimelineSegments(connected);
assert.deepEqual(
  partialBuilt.segments.map((s) => s.nodeName),
  ["S1_VIDEO", "S3_VIDEO"],
  "unready clips are skipped from playable segments while preserving order",
);
assert.equal(partialBuilt.totalDurationSec, 10);

// When S2 finishes rendering later, it slots into #2 between S1 and S3
const scenesAfterS2Ready = [
  makeScene("S1", 4, "/videos/s1.mp4"),
  makeScene("S2", 5, "/videos/s2.mp4"),
  makeScene("S3", 6, "/videos/s3.mp4"),
];
const connectedAllReady = getConnectedTimelineVideos(scenesAfterS2Ready, edgesOutOfOrder);
const builtWithActual = buildTimelineSegments(connectedAllReady, {
  "/videos/s1.mp4": 4.2,
  "/videos/s2.mp4": 5.0,
  "/videos/s3.mp4": 5.8,
});
assert.deepEqual(
  builtWithActual.segments.map((s) => s.nodeName),
  ["S1_VIDEO", "S2_VIDEO", "S3_VIDEO"],
);
assert.equal(Math.round(builtWithActual.totalDurationSec * 10) / 10, 15.0);

// 2. Seeking across clip boundaries and timeline end
const posStart = resolveTimelinePosition(builtWithActual.segments, 0);
assert.ok(posStart);
assert.equal(posStart.segmentIndex, 0);
assert.equal(posStart.localTimeSec, 0);
assert.equal(posStart.isAtEnd, false);

// Exact boundary between S1 (0..4.2) and S2 (4.2..9.2)
const posBoundary1 = resolveTimelinePosition(builtWithActual.segments, 4.2);
assert.ok(posBoundary1);
assert.equal(posBoundary1.segmentIndex, 1, "exact boundary advances to next clip");
assert.ok(Math.abs(posBoundary1.localTimeSec) < 1e-9);

// Scrubbing into S3 (9.2..15.0)
const posInS3 = resolveTimelinePosition(builtWithActual.segments, 11.7);
assert.ok(posInS3);
assert.equal(posInS3.segmentIndex, 2);
assert.ok(Math.abs(posInS3.localTimeSec - 2.5) < 1e-6);

// End of timeline and clamping beyond bounds
const posEnd = resolveTimelinePosition(builtWithActual.segments, 999);
assert.ok(posEnd);
assert.equal(posEnd.segmentIndex, 2);
assert.equal(posEnd.isAtEnd, true);
assert.ok(Math.abs(posEnd.localTimeSec - 5.8) < 1e-6);
assert.ok(Math.abs(posEnd.clampedGlobalTimeSec - 15.0) < 1e-6);

const posNegative = resolveTimelinePosition(builtWithActual.segments, -5);
assert.ok(posNegative);
assert.equal(posNegative.segmentIndex, 0);
assert.equal(posNegative.localTimeSec, 0);

// 3. Empty / all-unready timeline state
const allUnready = getConnectedTimelineVideos(
  [makeScene("S1", 5, null, { isRendering: true }), makeScene("S2", 5, null)],
  edgesOutOfOrder,
);
const emptyBuilt = buildTimelineSegments(allUnready);
assert.equal(emptyBuilt.segments.length, 0);
assert.equal(emptyBuilt.totalDurationSec, 0);
assert.equal(resolveTimelinePosition(emptyBuilt.segments, 2), null);

// 4. Global time calculation & formatting
const gTime = computeTimelineGlobalTime(builtWithActual.segments, 1, 2.3);
assert.ok(Math.abs(gTime - 6.5) < 1e-6);
// Clamping onTimeUpdate at end of non-final clip must keep active segment on clip 0
const clampedAtEndOfClip0 = computeTimelineGlobalTime(builtWithActual.segments, 0, 4.2, true);
assert.ok(clampedAtEndOfClip0 < builtWithActual.segments[0]!.endSec);
const resolvedAfterClampedUpdate = resolveTimelinePosition(
  builtWithActual.segments,
  clampedAtEndOfClip0,
);
assert.ok(resolvedAfterClampedUpdate);
assert.equal(
  resolvedAfterClampedUpdate.segmentIndex,
  0,
  "onTimeUpdate at end of non-final clip must not advance segment before onEnded",
);
// Final clip is allowed to reach exact totalDurationSec
const atEndOfFinalClip = computeTimelineGlobalTime(builtWithActual.segments, 2, 5.8, true);
assert.ok(Math.abs(atEndOfFinalClip - 15.0) < 1e-6);
assert.equal(formatTimelineTimecode(0), "00:00.0");
assert.equal(formatTimelineTimecode(65.4), "01:05.4");

// 5. Positioning avoids overlapping Release node & reconciles on storyboard change
const layoutWithRelease = {
  video_0: { x: 100, y: 200 },
  [RELEASE_NODE_KEY]: { x: 510, y: 200 },
};
const timelinePos = computeTimelineNodePosition(layoutWithRelease, 1, 320, 420);
assert.equal(timelinePos.x, 510);
assert.equal(timelinePos.y, 460, "offsets below Release node when both exist");

const reconciled = reconcileTimelineAfterStoryboardChange({
  timelinePreview: { createdAt: 1 },
  nextPositions: { video_0: { x: 100, y: 200 } },
  nextSceneCount: 1,
  cardWidth: 320,
  rootWidth: 420,
});
assert.ok(reconciled.nodePositions[TIMELINE_NODE_KEY]);

const reconciledNull = reconcileTimelineAfterStoryboardChange({
  timelinePreview: null,
  nextPositions: { [TIMELINE_NODE_KEY]: { x: 999, y: 999 } },
  nextSceneCount: 1,
});
assert.equal(TIMELINE_NODE_KEY in reconciledNull.nodePositions, false);

// 6. Buffer priority order: current clip (0) -> 2 neighbors (1) -> remaining by distance (2)
const paths = ["/v/0.mp4", "/v/1.mp4", "/v/2.mp4", "/v/3.mp4", "/v/4.mp4"];
const orderFrom2 = computeBufferPriorityOrder(paths, 2);
assert.deepEqual(
  orderFrom2.map((x) => [x.index, x.priority]),
  [
    [2, 0],
    [3, 1],
    [1, 1],
    [4, 2],
    [0, 2],
  ],
  "prioritizes active clip, then immediate neighbors, then remaining by distance",
);

const orderFrom0 = computeBufferPriorityOrder(paths, 0);
assert.deepEqual(
  orderFrom0.map((x) => x.index),
  [0, 1, 2, 3, 4],
);

// 7. Memory-bounded LRU blob cache protects active & neighbor clips on eviction
const revokedUrls: string[] = [];
let seq = 0;
const cache = new TimelineBlobCache({
  maxBytes: 250,
  createUrl: () => `blob:mock-${++seq}`,
  revokeUrl: (u) => revokedUrls.push(u),
});

const protectedSet = new Set(["/v/1.mp4", "/v/2.mp4", "/v/3.mp4"]);
cache.set("/v/0.mp4", new Blob([new Uint8Array(80)]), protectedSet);
cache.set("/v/1.mp4", new Blob([new Uint8Array(80)]), protectedSet);
cache.set("/v/2.mp4", new Blob([new Uint8Array(80)]), protectedSet);
// Adding /v/3.mp4 (80B) exceeds 250B -> must evict unprotected /v/0.mp4, NOT protected /v/1 or /v/2
const setRes = cache.set("/v/3.mp4", new Blob([new Uint8Array(80)]), protectedSet);
assert.equal(setRes.stored, true);
assert.deepEqual(setRes.evictedPaths, ["/v/0.mp4"]);
assert.equal(cache.has("/v/0.mp4"), false);
assert.equal(cache.has("/v/1.mp4"), true);
assert.equal(cache.has("/v/2.mp4"), true);
assert.equal(cache.has("/v/3.mp4"), true);
assert.equal(revokedUrls.length, 1);
assert.equal(cache.stats().totalBytes, 240);

// 8. Rejects clip larger than maxBytes without evicting existing entries
const oversizedRes = cache.set("/v/huge.mp4", new Blob([new Uint8Array(300)]), protectedSet);
assert.equal(oversizedRes.stored, false);
assert.equal(oversizedRes.blobUrl, null);
assert.deepEqual(oversizedRes.evictedPaths, []);
assert.equal(cache.stats().totalBytes, 240);

// 9. Rejects clip when protected entries leave no evictable room within maxBytes
const fullProtectedRes = cache.set("/v/4.mp4", new Blob([new Uint8Array(80)]), protectedSet);
assert.equal(fullProtectedRes.stored, false);
assert.equal(fullProtectedRes.blobUrl, null);
assert.deepEqual(fullProtectedRes.evictedPaths, []);
assert.equal(cache.has("/v/4.mp4"), false);
assert.ok(cache.stats().totalBytes <= 250);

cache.clear();
assert.equal(cache.stats().count, 0);
assert.equal(revokedUrls.length, 4);

console.log("canvas-timeline-tests: PASS");
