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

test("x8 dispatch groups 8 assignees with 1 prompt and preserves all 8 job ids; contact sheets pack 5 and 10 refs above threshold 4", async () => {
  const { MUSE_DIRECT_IMAGE_REF_LIMIT, prepareMuseImageReferences } = await import("../src/referenceContactSheet.js");
  const { saveGatewayFile } = await import("../src/files.js");
  const { default: sharp } = await import("sharp");
  assert.equal(MUSE_DIRECT_IMAGE_REF_LIMIT, 4);

  const ownerId = randomUUID();
  const projectId = randomUUID();
  const now = new Date().toISOString();

  // Create 10 real 64x64 JPEG files via sharp & saveGatewayFile
  const refPaths: string[] = [];
  for (let i = 0; i < 10; i++) {
    const buf = await sharp({
      create: { width: 64, height: 64, channels: 3, background: { r: 20 + i * 20, g: 80, b: 140 } },
    })
      .jpeg({ quality: 80 })
      .toBuffer();
    const saved = saveGatewayFile({
      ownerId,
      uploaderKind: "owner",
      filename: `ref_${i + 1}.jpg`,
      mimeType: "image/jpeg",
      buffer: buf,
    });
    refPaths.push(saved.gwPath);
  }

  db.prepare(
    `INSERT INTO relay_tool_projects (id, owner_id, tool_id, name, description, openai_agent_id, muse_recipients_json, state_json, orchestrator, created_at, updated_at)
     VALUES (?, ?, 'ingredients', 'X8 Ref Test', '', '', '[]', ?, 'cinema_manager', ?, ?)`,
  ).run(
    projectId,
    ownerId,
    JSON.stringify({
      characters: [{ id: "c1", nameVi: "Nhân vật A", images: [{ id: "i1", file_path: refPaths[0] }] }],
      assets: [{ id: "a1", nameVi: "Đạo cụ B", selected: { id: "s1", file_path: refPaths[1] } }],
      scenes: [],
    }),
    now,
    now,
  );

  // 4 refs: pass through unchanged
  const res4 = await prepareMuseImageReferences({ ownerId, refs: refPaths.slice(0, 4), prompt: "Test prompt" });
  assert.equal(res4.contactSheetsCreated, 0);
  assert.equal(res4.refs.length, 4);
  assert.equal(res4.prompt, "Test prompt");

  // 5 refs: packed into 1 contact sheet (<= 4 files) with all 5 sources mapped
  const res5 = await prepareMuseImageReferences({ ownerId, refs: refPaths.slice(0, 5), prompt: "Test prompt" });
  assert.equal(res5.contactSheetsCreated, 1);
  assert.equal(res5.refs.length, 1);
  for (let i = 1; i <= 5; i++) {
    assert.ok(res5.prompt.includes(`#${i}=ref_${i}.jpg`), `5-ref sheet mapping includes #${i}`);
  }

  // 10 refs: packed into 2 contact sheets (<= 4 files) with all 10 sources mapped
  const res10 = await prepareMuseImageReferences({ ownerId, refs: refPaths, prompt: "Test prompt" });
  assert.equal(res10.contactSheetsCreated, 2);
  assert.equal(res10.refs.length, 2);
  for (let i = 1; i <= 10; i++) {
    assert.ok(res10.prompt.includes(`#${i}=ref_${i}.jpg`), `10-ref sheet mapping includes #${i}`);
  }

  // Missing source fails closed
  await assert.rejects(
    () => prepareMuseImageReferences({ ownerId, refs: [...refPaths.slice(0, 4), "gw://missing/nope.png"], prompt: "Test" }),
    /contact_sheet_source_missing/,
  );

  // x8 dispatch grouping keeps 8 tags, 1 prompt, original ref badges, and 8 job_ids
  const x8MsgIds = new Set<string>();
  for (let i = 0; i < 8; i++) {
    const id = logGroupedProjectDispatch({
      projectId,
      ownerId,
      recipient: `muse-${i + 1}`,
      assigneeName: `m${i + 1}`,
      jobId: `x8-job-${i + 1}`,
      context: {
        scope: "studio_dispatch",
        batchToken: "batch-x8",
        kind: "image",
        imageModel: false,
        targetLabel: "S01_START",
        prompt: "A lantern at dusk",
        aspectRatio: "9:16",
        durationSeconds: null,
        videoMode: null,
        refs: refPaths.slice(0, 5),
      },
    });
    assert.ok(id);
    x8MsgIds.add(id!);
  }
  assert.equal(x8MsgIds.size, 1, "x8 dispatches share 1 chat message");
  const x8MsgId = [...x8MsgIds][0]!;
  const msgRow = db.prepare("SELECT content FROM relay_openai_messages WHERE id = ?").get(x8MsgId) as { content: string };
  assert.ok(msgRow.content.includes("@m1 @m2 @m3 @m4 @m5 @m6 @m7 @m8"));
  assert.equal(msgRow.content.match(/Prompt: A lantern at dusk/g)?.length, 1);
  assert.ok(msgRow.content.includes("[[ref:Nhân vật A]]"));
  assert.ok(msgRow.content.includes("[[ref:Đạo cụ B]]"));
  const logRow = db.prepare("SELECT job_ids_json FROM relay_project_dispatch_logs WHERE openai_message_id = ?").get(x8MsgId) as { job_ids_json: string };
  assert.equal(JSON.parse(logRow.job_ids_json).length, 8);
});
