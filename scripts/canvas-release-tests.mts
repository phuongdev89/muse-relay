import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  buildStoreZip,
  computeReleaseNodePosition,
  getConnectedReleaseVideos,
  reconcileReleaseAfterStoryboardChange,
  RELEASE_NODE_KEY,
  resolveReleaseZipEntries,
} from "../dashboard/src/lib/releaseZip.js";

const scenes = [
  {
    plan: { id: "S01" },
    video: { file_path: "/outputs/shot1.mp4", candidates: [] },
  },
  {
    plan: { id: "S02" },
    video: { file_path: null, candidates: [{ id: "c1", file_path: "/outputs/unapproved.mp4" }] },
  },
  {
    plan: { id: "S01" }, // intentional duplicate node name to test deduplication
    video: { file_path: "/outputs/shot3.mp4", candidates: [] },
  },
  {
    plan: { id: "S04:Final/Cut" },
    video: { file_path: "/outputs/shot4.webm?token=abc", candidates: [] },
  },
  {
    plan: { id: "S05" },
    video: { file_path: "/outputs/not_connected.mp4", candidates: [] },
  },
] as any[];

const videoEdges = [
  { id: "e-3", from: "video_3", to: RELEASE_NODE_KEY },
  { id: "e-0", from: "video_0", to: RELEASE_NODE_KEY },
  { id: "e-1", from: "video_1", to: RELEASE_NODE_KEY },
  { id: "e-2", from: "video_2", to: RELEASE_NODE_KEY },
  { id: "e-other", from: "video_0", to: "video_4" }, // not connected to release
];

const connected = getConnectedReleaseVideos(scenes, videoEdges);
assert.deepEqual(
  connected.map((x) => ({ idx: x.sceneIndex, name: x.nodeName, fin: x.isFinalized })),
  [
    { idx: 0, name: "S01_VIDEO", fin: true },
    { idx: 1, name: "S02_VIDEO", fin: false },
    { idx: 2, name: "S01_VIDEO", fin: true },
    { idx: 3, name: "S04:Final/Cut_VIDEO", fin: true },
  ],
  "should collect only nodes connected to release, sorted by scene index",
);

const entries = resolveReleaseZipEntries(scenes, videoEdges);
assert.deepEqual(
  entries.map((e) => ({ idx: e.sceneIndex, zipFilename: e.zipFilename })),
  [
    { idx: 0, zipFilename: "S01_VIDEO.mp4" },
    { idx: 2, zipFilename: "S01_VIDEO_2.mp4" },
    { idx: 3, zipFilename: "S04_Final_Cut_VIDEO.webm" },
  ],
  "should include only finalized videos, sanitize names, and deduplicate collisions",
);

// Verify buildStoreZip produces a valid ZIP archive readable by Python zipfile
const payloadA = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7]);
const payloadB = new TextEncoder().encode("hello release zip");
const zipBytes = buildStoreZip([
  { filename: "S01_VIDEO.mp4", data: payloadA },
  { filename: "S01_VIDEO_2.mp4", data: payloadB },
]);

const dir = await mkdtemp(path.join(tmpdir(), "muse-release-zip-"));
try {
  const zipPath = path.join(dir, "test_release.zip");
  await writeFile(zipPath, zipBytes);
  const pyOut = execFileSync(
    "python3",
    [
      "-c",
      `import zipfile, sys; z = zipfile.ZipFile(sys.argv[1]); assert z.testzip() is None; print([(i.filename, z.read(i.filename)) for i in z.infolist()])`,
      zipPath,
    ],
    { encoding: "utf8" },
  );
  assert.ok(pyOut.includes("S01_VIDEO.mp4"));
  assert.ok(pyOut.includes("S01_VIDEO_2.mp4"));
  assert.ok(pyOut.includes("hello release zip"));
} finally {
  await rm(dir, { recursive: true, force: true });
}

// Regression tests: storyboard regeneration / scene replacement with Release node
const layoutWithScenes = {
  root: { x: 40, y: 240 },
  video_0: { x: 400, y: 600 },
  video_1: { x: 760, y: 700 },
};
const computedPos = computeReleaseNodePosition(layoutWithScenes, 2, 300, 360);
assert.deepEqual(computedPos, { x: 1150, y: 650 }, "places release to the right of video nodes");

const keptRelease = reconcileReleaseAfterStoryboardChange({
  release: { createdAt: 12345 },
  nextPositions: layoutWithScenes,
  nextSceneCount: 2,
  cardWidth: 300,
  rootWidth: 360,
});
assert.deepEqual(keptRelease.release, { createdAt: 12345 }, "preserves active release node");
assert.deepEqual(keptRelease.videoEdges, [], "clears old video edges when storyboard replaces scenes");
assert.deepEqual(
  keptRelease.nodePositions[RELEASE_NODE_KEY],
  { x: 1150, y: 650 },
  "recomputes release position for new storyboard layout",
);

const absentRelease = reconcileReleaseAfterStoryboardChange({
  release: null,
  nextPositions: { ...layoutWithScenes, [RELEASE_NODE_KEY]: { x: 999, y: 999 } },
  nextSceneCount: 2,
});
assert.equal(absentRelease.release, null);
assert.equal(RELEASE_NODE_KEY in absentRelease.nodePositions, false, "removes stale release position when release is null");
assert.deepEqual(absentRelease.videoEdges, []);

console.log("canvas-release-tests: PASS");
