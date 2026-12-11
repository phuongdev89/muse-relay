import assert from "node:assert/strict";
import test from "node:test";
import {
  MAX_IMAGE_REF_PATHS,
  MAX_VIDEO_REF_PATHS,
  remapAssetKeysAfterDelete,
  resolveAssetImagePath,
  sanitizeAssetList,
  validateReferenceLimit,
} from "../../dashboard/src/components/studio/canvasAssets.ts";

test("remapAssetKeysAfterDelete preserves other node positions and shifts remaining assets", () => {
  const edges = [
    { id: "e1", from: "asset_0", to: "start_0" },
    { id: "e2", from: "asset_1", to: "end_0" },
    { id: "e3", from: "asset_2", to: "video_0" },
    { id: "e4", from: "start_0", to: "end_0" },
  ];
  const nodePositions = {
    root: { x: 40, y: 40 },
    character: { x: 40, y: 240 },
    asset_0: { x: 380, y: 240 },
    asset_1: { x: 720, y: 240 },
    asset_2: { x: 1060, y: 240 },
    start_0: { x: 40, y: 520 },
  };

  const remappedImg = remapAssetKeysAfterDelete(1, edges, nodePositions);
  const remappedVid = remapAssetKeysAfterDelete(1, edges, {});

  assert.deepEqual(remappedImg.nodePositions, {
    root: { x: 40, y: 40 },
    character: { x: 40, y: 240 },
    asset_0: { x: 380, y: 240 },
    asset_1: { x: 1060, y: 240 },
    start_0: { x: 40, y: 520 },
  });
  assert.deepEqual(remappedVid.edges, [
    { id: "e1", from: "asset_0", to: "start_0" },
    { id: "e3", from: "asset_1", to: "video_0" },
    { id: "e4", from: "start_0", to: "end_0" },
  ]);
});

test("validateReferenceLimit rejects exceeding refs without silent drop", () => {
  const okImg = validateReferenceLimit(["a", "b", "c", "d"], MAX_IMAGE_REF_PATHS);
  assert.equal(okImg.ok, true);

  const overImg = validateReferenceLimit(["a", "b", "c", "d", "e"], MAX_IMAGE_REF_PATHS);
  assert.equal(overImg.ok, false);
  if (!overImg.ok) {
    assert.match(overImg.message, /5\/4/);
  }

  const overVid = validateReferenceLimit(["1", "2", "3", "4", "5", "6", "7"], MAX_VIDEO_REF_PATHS);
  assert.equal(overVid.ok, false);
  if (!overVid.ok) {
    assert.match(overVid.message, /7\/6/);
  }
});

test("sanitizeAssetList and resolveAssetImagePath restore saved assets", () => {
  const assets = sanitizeAssetList(
    [
      {
        id: "asset_x",
        nameVi: "Kiếm ánh sáng",
        kind: "prop",
        prompt: "glowing sword",
        candidates: [{ id: "c1", file_path: "/tmp/sword.png" }],
        selected: { id: "c1", file_path: "/tmp/sword.png" },
      },
    ],
    (item) => {
      if (!item || typeof item !== "object") return null;
      const o = item as Record<string, unknown>;
      if (typeof o.file_path !== "string") return null;
      return { id: String(o.id ?? "id"), file_path: o.file_path };
    },
  );
  assert.equal(assets.length, 1);
  assert.equal(resolveAssetImagePath(assets[0]), "/tmp/sword.png");
});
