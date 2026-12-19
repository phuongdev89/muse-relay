import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const tempDir = mkdtempSync(path.join(tmpdir(), "muse-relay-studio-canvas-"));
process.env.RELAY_DB_PATH = path.join(tempDir, "test.db");

const { db } = await import("../src/db.js");
const { formatGroupedDispatchContent, logGroupedProjectDispatch } = await import("../src/cinemaManager.js");
const { resolveAssetRefsForTarget } = await import("../src/characterScope.js");
const {
  isRenderableImageEdge,
  resolveAssetRefPathsForTarget,
} = await import("../../dashboard/src/components/studio/canvasAssets.ts");
const { computeAutoArrangeLayout } = await import("../../dashboard/src/lib/canvasArrange.ts");
const {
  computeDirectionalBezier,
  getBottomPortWorldPos,
  getTopPortWorldPos,
} = await import("../../dashboard/src/components/studio/canvasEdgeGeom.ts");

test.after(async () => {
  await new Promise((r) => setTimeout(r, 120));
  try {
    db.close();
  } catch {
    // ignore
  }
  rmSync(tempDir, { recursive: true, force: true });
});

test("chat dispatch groups identical (prompt, refs) into @a @b @c @d @e <prompt> with ref badges and no thumbnails", () => {
  const ownerId = randomUUID();
  const projectId = randomUUID();
  const now = new Date().toISOString();
  const ref1 = `gw://${randomUUID()}/lantern.png`;
  const ref2 = `gw://${randomUUID()}/fox.png`;

  const state = {
    assets: [
      { id: "a0", nameVi: "Đèn lồng", kind: "prop", prompt: "", candidates: [], selected: { id: "s0", file_path: ref1 } },
      { id: "a1", nameVi: "Cáo đỏ", kind: "prop", prompt: "", candidates: [], selected: { id: "s1", file_path: ref2 } },
    ],
    scenes: [],
  };

  db.prepare(
    `INSERT INTO relay_tool_projects (id, owner_id, tool_id, name, description, openai_agent_id, muse_recipients_json, state_json, orchestrator, created_at, updated_at)
     VALUES (?, ?, 'ingredients', 'Dispatch Test', '', '', '[]', ?, 'cinema_manager', ?, ?)`,
  ).run(projectId, ownerId, JSON.stringify(state), now, now);

  const names = ["a", "b", "c", "d", "e"];
  const msgIds = new Set<string>();
  for (let i = 0; i < names.length; i++) {
    const id = logGroupedProjectDispatch({
      projectId,
      ownerId,
      recipient: `rec-${names[i]}`,
      assigneeName: names[i]!,
      jobId: `job-${i}`,
      context: {
        scope: "studio_dispatch",
        batchToken: "batch-x5",
        kind: "image",
        imageModel: false,
        targetLabel: "S01_IMAGES",
        prompt: "Warm amber lantern",
        aspectRatio: "9:16",
        durationSeconds: null,
        videoMode: null,
        refs: [ref1],
      },
    });
    assert.ok(id);
    msgIds.add(id!);
  }
  assert.equal(msgIds.size, 1, "x5 identical dispatches share one chat message");

  // Different ref set creates a second grouped message
  const diffRefId = logGroupedProjectDispatch({
    projectId,
    ownerId,
    recipient: "rec-a",
    assigneeName: "a",
    jobId: "job-diff-ref",
    context: {
      scope: "studio_dispatch",
      batchToken: "batch-x5",
      kind: "image",
      imageModel: false,
      targetLabel: "S01_IMAGES",
      prompt: "Warm amber lantern",
      aspectRatio: "9:16",
      durationSeconds: null,
      videoMode: null,
      refs: [ref2],
    },
  });
  assert.ok(diffRefId && !msgIds.has(diffRefId), "different refs create a separate message");

  const row = db
    .prepare("SELECT content, file_paths FROM relay_openai_messages WHERE id = ?")
    .get([...msgIds][0]) as { content: string; file_paths: string };
  assert.equal(row.file_paths, "[]", "no image thumbnails in grouped chat message");
  assert.ok(row.content.includes("@a @b @c @d @e"), "groups all 5 tags together");
  assert.ok(row.content.includes("Prompt: Warm amber lantern"));
  assert.ok(row.content.includes("[[ref:Đèn lồng]]"), "renders reference resource name as badge token");

  // Different per-assignee prompts group by identical prompt
  const split = formatGroupedDispatchContent(
    "S01_IMAGES",
    [
      { recipient: "1", name: "a", prompt: "Prompt A" },
      { recipient: "2", name: "b", prompt: "Prompt A" },
      { recipient: "3", name: "c", prompt: "Prompt B" },
    ],
    "Prompt A",
    ["Đèn lồng"],
  );
  assert.ok(split.includes("@a @b\nPrompt: Prompt A"));
  assert.ok(split.includes("@c\nPrompt: Prompt B"));
});

test("asset scoping supports branch (scene image+video) and root (project-wide) across server and dashboard", () => {
  const state = {
    assets: [
      { id: "a0", nameVi: "Đèn", kind: "prop", prompt: "", candidates: [], selected: { id: "s0", file_path: "gw://1/a0.png" } },
      { id: "a1", nameVi: "Rừng", kind: "setting", prompt: "", candidates: [], selected: { id: "s1", file_path: "gw://1/a1.png" } },
    ],
    imageEdges: [
      { id: "e1", from: "asset_0", to: "branch_0" },
      { id: "e2", from: "asset_1", to: "root" },
    ],
    videoEdges: [],
  };

  // Server resolution
  assert.deepEqual(resolveAssetRefsForTarget(state, "start_0"), ["gw://1/a1.png", "gw://1/a0.png"]);
  assert.deepEqual(resolveAssetRefsForTarget(state, "video_0"), ["gw://1/a1.png", "gw://1/a0.png"]);
  assert.deepEqual(resolveAssetRefsForTarget(state, "start_1"), ["gw://1/a1.png"]);

  // Dashboard resolution & renderability
  assert.equal(isRenderableImageEdge({ from: "asset_0", to: "branch_0" }, { assetCount: 2, sceneCount: 2, isIngredients: true }), true);
  assert.equal(isRenderableImageEdge({ from: "asset_1", to: "root" }, { assetCount: 2, sceneCount: 2, isIngredients: false }), true);
  assert.deepEqual(
    resolveAssetRefPathsForTarget(state.assets as any, state.imageEdges, state.videoEdges, "video_0"),
    ["gw://1/a1.png", "gw://1/a0.png"],
  );
  // Disconnecting branch_0 edge updates scope immediately
  assert.deepEqual(
    resolveAssetRefPathsForTarget(state.assets as any, [state.imageEdges[1]!], state.videoEdges, "video_0"),
    ["gw://1/a1.png"],
  );
});

test("auto arrange places assets above character and character above root in both Ingredients and Start-End Frames", () => {
  for (const isIngredients of [true, false]) {
    const pos = computeAutoArrangeLayout({
      sceneCount: 2,
      assetCount: 2,
      isIngredients,
    });
    assert.ok(pos.asset_0 && pos.character && pos.root);
    assert.ok(pos.asset_0.y < pos.character.y, `asset_0 above character (isIngredients=${isIngredients})`);
    assert.ok(pos.character.y < pos.root.y, `character above root (isIngredients=${isIngredients})`);
  }
});

test("computeDirectionalBezier aligns with port directions and avoids exaggerated reverse loops", () => {
  const down = computeDirectionalBezier(200, 100, 300, 350, "bottom", "top");
  assert.ok(down.d.startsWith("M 200 100 C 200 "), "bottom port exits vertically downward");
  assert.ok(down.midY > 100 && down.midY < 350);

  const reverse = computeDirectionalBezier(600, 300, 100, 300, "right", "left");
  assert.ok(Math.abs(reverse.midY - 300) <= 100, "reverse horizontal drag does not loop wildly");
});

test("root bottom output port centers edges to scene script nodes even when root grows or branch is dragged above", () => {
  const rootPos = { x: 100, y: 80 };
  const rootW = 660;
  const rootMeasuredH = 520;
  const branchPos = { x: 240, y: 740 };
  const branchW = 300;

  const pOut = getBottomPortWorldPos(rootPos, rootW, rootMeasuredH);
  const pIn = getTopPortWorldPos(branchPos, branchW);
  assert.deepEqual(pOut, { x: 430, y: 600 });
  assert.deepEqual(pIn, { x: 390, y: 740 });

  const geom = computeDirectionalBezier(pOut.x, pOut.y, pIn.x, pIn.y, "bottom", "top");
  assert.ok(geom.d.startsWith("M 430 600 C 430 "), "root -> branch starts at exact bottom port center");
  assert.ok(geom.d.endsWith(" 390 740"), "root -> branch ends at exact branch top port center");

  const draggedAbove = computeDirectionalBezier(pOut.x, pOut.y, 120, 40, "bottom", "top");
  assert.ok(draggedAbove.d.startsWith("M 430 600 C 430 "), "dragged above still exits downward from root bottom port");
});

test("isValidCharacterTargetKey accepts branch_0 alongside assets in both Ingredients and Start-End Frames", async () => {
  const { isValidCharacterTargetKey } = await import("../../dashboard/src/components/studio/canvasCharacters.ts");
  for (const isIngredients of [true, false]) {
    assert.equal(isValidCharacterTargetKey("branch_0", { sceneCount: 2, assetCount: 1, isIngredients }), true);
    assert.equal(isValidCharacterTargetKey("root", { sceneCount: 2, assetCount: 1, isIngredients }), true);
    assert.equal(isValidCharacterTargetKey("asset_0", { sceneCount: 2, assetCount: 1, isIngredients }), true);
    assert.equal(isValidCharacterTargetKey("branch_5", { sceneCount: 2, assetCount: 1, isIngredients }), false);
    assert.equal(isValidCharacterTargetKey("unknown_0", { sceneCount: 2, assetCount: 1, isIngredients }), false);
  }
});
