import assert from "node:assert/strict";
import {
  buildAutoVideoTargetEdges,
  computeAutoArrangeLayout,
  computeFitViewTransform,
  mergeRefreshedProjectMedia,
  type NodeRectSize,
} from "../dashboard/src/lib/canvasArrange.js";
import { RELEASE_NODE_KEY } from "../dashboard/src/lib/releaseZip.js";
import { TIMELINE_NODE_KEY } from "../dashboard/src/lib/timelinePreview.js";
import type { CinemaFlowEdge, CinemaFlowProjectState, CinemaFlowSceneState } from "../dashboard/src/types.js";

function assertNoNodeOverlap(
  positions: Record<string, { x: number; y: number }>,
  sizes: Record<string, NodeRectSize>,
  label: string,
) {
  const entries = Object.entries(positions);
  for (let i = 0; i < entries.length; i++) {
    for (let j = i + 1; j < entries.length; j++) {
      const [keyA, posA] = entries[i]!;
      const [keyB, posB] = entries[j]!;
      const fallbackSize = (key: string): NodeRectSize => {
        if (key === "root") return { width: 420, height: 360 };
        if (key === TIMELINE_NODE_KEY) return { width: 420, height: 440 };
        if (key === RELEASE_NODE_KEY) return { width: 320, height: 260 };
        if (key === "character") return { width: 320, height: 360 };
        if (key === "config" || key === "config_video") return { width: 320, height: 280 };
        if (key.startsWith("asset_")) return { width: 320, height: 276 };
        if (key.startsWith("branch_")) return { width: 320, height: 156 };
        if (key.startsWith("start_") || key.startsWith("end_")) return { width: 320, height: 400 };
        if (key.startsWith("video_")) return { width: 320, height: 480 };
        return { width: 320, height: 280 };
      };
      const sizeA = sizes[keyA] ?? fallbackSize(keyA);
      const sizeB = sizes[keyB] ?? fallbackSize(keyB);
      const overlapX = posA.x < posB.x + sizeB.width && posA.x + sizeA.width > posB.x;
      const overlapY = posA.y < posB.y + sizeB.height && posA.y + sizeA.height > posB.y;
      assert.equal(
        overlapX && overlapY,
        false,
        `${label}: nodes ${keyA} and ${keyB} overlap (${JSON.stringify({ posA, sizeA, posB, sizeB })})`,
      );
    }
  }
}

// 1. Empty graph (0 scenes, 0 assets), with and without Timeline/Release
const emptyPos = computeAutoArrangeLayout({ sceneCount: 0, assetCount: 0 });
assert.ok(emptyPos.character && emptyPos.config && emptyPos.root && emptyPos.config_video);
assert.ok(emptyPos.character.y < emptyPos.root.y, "character tier sits above root tier");
assert.ok(emptyPos.config.x < emptyPos.root.x && emptyPos.root.x < emptyPos.config_video.x);
assertNoNodeOverlap(emptyPos, {}, "empty graph");

const emptyWithOutputs = computeAutoArrangeLayout({
  sceneCount: 0,
  assetCount: 0,
  hasTimelinePreview: true,
  hasRelease: true,
});
assert.ok(emptyWithOutputs[TIMELINE_NODE_KEY]);
assert.ok(emptyWithOutputs[RELEASE_NODE_KEY]);
assert.ok(emptyWithOutputs[TIMELINE_NODE_KEY]!.y > emptyWithOutputs.root!.y);
assertNoNodeOverlap(emptyWithOutputs, {}, "empty graph with timeline + release");

// 2. Multi-scene graph with assets, Timeline, Release, and varying card dimensions
const customSizes: Record<string, NodeRectSize> = {
  character: { width: 320, height: 410 },
  config: { width: 320, height: 340 },
  root: { width: 460, height: 520 },
  config_video: { width: 320, height: 310 },
  asset_0: { width: 320, height: 330 },
  asset_1: { width: 380, height: 390 },
  branch_0: { width: 320, height: 180 },
  start_1: { width: 350, height: 610 },
  end_2: { width: 320, height: 540 },
  video_3: { width: 440, height: 620 },
  [TIMELINE_NODE_KEY]: { width: 420, height: 510 },
  [RELEASE_NODE_KEY]: { width: 340, height: 300 },
};

const arrangedA = computeAutoArrangeLayout({
  sceneCount: 6,
  assetCount: 2,
  isIngredients: false,
  hasTimelinePreview: true,
  hasRelease: true,
  nodeSizes: customSizes,
});
const arrangedB = computeAutoArrangeLayout({
  sceneCount: 6,
  assetCount: 2,
  isIngredients: false,
  hasTimelinePreview: true,
  hasRelease: true,
  nodeSizes: customSizes,
});

assert.deepEqual(arrangedA, arrangedB, "auto arrange must be deterministic for identical graph");
assertNoNodeOverlap(arrangedA, customSizes, "6-scene custom-sized graph");

for (let i = 1; i < 6; i++) {
  assert.ok(
    arrangedA[`video_${i - 1}`]!.x < arrangedA[`video_${i}`]!.x,
    `scene order preserved left-to-right (${i - 1} -> ${i})`,
  );
}
assert.ok(arrangedA.character!.y < arrangedA.root!.y);
assert.ok(arrangedA.root!.y + customSizes.root!.height < arrangedA.asset_0!.y);
assert.ok(arrangedA.asset_1!.y + customSizes.asset_1!.height < arrangedA.branch_0!.y);
assert.ok(arrangedA.branch_0!.y < arrangedA.start_1!.y);
assert.ok(arrangedA.start_1!.y + customSizes.start_1!.height < arrangedA.end_2!.y);
assert.ok(arrangedA.end_2!.y + customSizes.end_2!.height < arrangedA.video_3!.y);
assert.ok(arrangedA.video_3!.y + customSizes.video_3!.height < arrangedA[TIMELINE_NODE_KEY]!.y);
assert.equal(arrangedA[TIMELINE_NODE_KEY]!.y, arrangedA[RELEASE_NODE_KEY]!.y);
assert.ok(
  arrangedA[TIMELINE_NODE_KEY]!.x + customSizes[TIMELINE_NODE_KEY]!.width <=
    arrangedA[RELEASE_NODE_KEY]!.x,
);

// Ingredients mode omits end_* nodes without leaving a blank tier gap
const ingredientsPos = computeAutoArrangeLayout({
  sceneCount: 4,
  assetCount: 1,
  isIngredients: true,
  hasTimelinePreview: true,
  hasRelease: false,
});
assert.equal("end_0" in ingredientsPos, false);
assert.ok(ingredientsPos.video_0!.y - ingredientsPos.start_0!.y < 600, "no large blank gap in ingredients mode");
assertNoNodeOverlap(ingredientsPos, {}, "ingredients graph");

// 3. Fit View transform stays bounded and frames arranged graph
const fit = computeFitViewTransform({
  containerWidth: 1280,
  containerHeight: 720,
  nodePositions: arrangedA,
  nodeSizes: customSizes,
  fallbackWidth: 2800,
  fallbackHeight: 2860,
});
assert.ok(fit.zoom >= 0.2 && fit.zoom <= 1.0, `fit zoom bounded (${fit.zoom})`);

// 4. Auto-connect valid video nodes on Timeline/Release creation
let seq = 0;
const nextId = () => `edge-${++seq}`;
const baseEdges: CinemaFlowEdge[] = [
  { id: "keep-v2v", from: "video_0", to: "video_1" },
  { id: "keep-tl-0", from: "video_0", to: TIMELINE_NODE_KEY },
];
const timelineEdges = buildAutoVideoTargetEdges({
  sceneCount: 3,
  targetKey: TIMELINE_NODE_KEY,
  existingEdges: baseEdges,
  createId: nextId,
});
assert.deepEqual(
  timelineEdges.map((e) => `${e.from}->${e.to}`),
  [
    "video_0->video_1",
    `video_0->${TIMELINE_NODE_KEY}`,
    `video_1->${TIMELINE_NODE_KEY}`,
    `video_2->${TIMELINE_NODE_KEY}`,
  ],
  "adds missing scene video edges in order while keeping existing edges without duplicates",
);
// Re-running must not duplicate
const timelineEdgesAgain = buildAutoVideoTargetEdges({
  sceneCount: 3,
  targetKey: TIMELINE_NODE_KEY,
  existingEdges: timelineEdges,
  createId: nextId,
});
assert.equal(timelineEdgesAgain.length, timelineEdges.length);

// Empty scene graph adds 0 edges cleanly
const noSceneEdges = buildAutoVideoTargetEdges({
  sceneCount: 0,
  targetKey: RELEASE_NODE_KEY,
  existingEdges: [{ id: "keep", from: "video_0", to: TIMELINE_NODE_KEY }],
  createId: nextId,
});
assert.equal(noSceneEdges.length, 1);

// 5. Refresh merge updates server videos/assets while preserving local order, edges, selections, and edits
function makeScene(id: string, prompt: string, videoPath: string | null, cands: string[] = []): CinemaFlowSceneState {
  return {
    plan: {
      id,
      nameVi: id,
      role: "body",
      durationSeconds: 5,
      editorialTrimNotes: "",
      startPrompt: prompt,
      endPrompt: prompt,
      videoPrompt: prompt,
      scaleAnchorDesc: "",
      stateChange: "",
    },
    startFrame: { prompt, selected: null, candidates: [], isGenerating: false, error: null },
    endFrame: { prompt, selected: null, candidates: [], isGenerating: false, error: null },
    video: {
      file_path: videoPath,
      candidates: cands.map((p, idx) => ({ id: `c-${idx}`, file_path: p })),
      isRendering: false,
      error: null,
    },
  };
}

const savedSnapshot: CinemaFlowProjectState = {
  topicInput: "Test",
  sceneCount: 2,
  aspectRatio: "9:16",
  genCountPerNode: 1,
  defaultVideoDuration: 5,
  autoSequential: true,
  autoReuseImages: false,
  characterPrompt: "",
  characterImages: [],
  storyboard: null,
  scenes: [makeScene("S01", "Original 1", null), makeScene("S02", "Original 2", "/v/s2-old.mp4")],
  nodePositions: { root: { x: 100, y: 100 } },
  imageEdges: [],
  videoEdges: [],
};

// Local user edited S01 prompt AND locally selected a custom video on S02 (unsaved!)
const localScenes: CinemaFlowSceneState[] = [
  makeScene("S01", "Edited local prompt", null),
  makeScene("S02", "Original 2", "/v/s2-local-pick.mp4"),
];
// Server completed S01 video and updated S02 on server
const serverScenes: CinemaFlowSceneState[] = [
  makeScene("S01", "Server prompt", "/v/s1-new.mp4", ["/v/s1-new.mp4"]),
  makeScene("S02", "Server prompt 2", "/v/s2-server.mp4", ["/v/s2-server.mp4"]),
];

const refreshed = mergeRefreshedProjectMedia({
  prevScenes: localScenes,
  prevAssets: [],
  serverScenes,
  serverAssets: [],
  lastSavedSnapshotObj: savedSnapshot,
  deletedPaths: new Set(),
});

assert.equal(refreshed.scenesChanged, true);
assert.equal(refreshed.scenes[0]!.video.file_path, "/v/s1-new.mp4", "picks up new server video for S01");
assert.equal(refreshed.scenes[0]!.plan.startPrompt, "Edited local prompt", "preserves unsaved prompt edit");
assert.equal(
  refreshed.scenes[1]!.video.file_path,
  "/v/s2-local-pick.mp4",
  "preserves unsaved local video selection on S02 while still adding server candidates",
);
assert.ok(
  refreshed.scenes[1]!.video.candidates?.some((c) => c.file_path === "/v/s2-server.mp4"),
);
assert.deepEqual(
  refreshed.nextSavedSnapshotObj.nodePositions,
  { root: { x: 100, y: 100 } },
  "does not wipe saved nodePositions baseline",
);

console.log("canvas-auto-arrange-tests: PASS (all assertions passed)");
