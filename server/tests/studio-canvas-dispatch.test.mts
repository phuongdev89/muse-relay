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

test("x8 dispatch groups 8 assignees with 1 prompt and preserves all 8 job ids; Muse image refs send 1-8 direct and >=9 grouped sheets", async () => {
  const { MUSE_DIRECT_IMAGE_REF_LIMIT, prepareMuseImageReferences } = await import("../src/referenceContactSheet.js");
  const { validateParams } = await import("../src/relay/validation.js");
  const { saveGatewayFile } = await import("../src/files.js");
  const { default: sharp } = await import("sharp");
  assert.equal(MUSE_DIRECT_IMAGE_REF_LIMIT, 8);

  const ownerId = randomUUID();
  const projectId = randomUUID();
  const now = new Date().toISOString();

  // Create 12 real 64x64 JPEG files via sharp & saveGatewayFile
  const refPaths: string[] = [];
  for (let i = 0; i < 12; i++) {
    const buf = await sharp({
      create: { width: 64, height: 64, channels: 3, background: { r: 20 + i * 18, g: 80, b: 140 } },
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
      assets: [{ id: "a1", nameVi: "Đạo cụ B", selected: { id: "s1", file_path: refPaths[5] } }],
      scenes: [],
    }),
    now,
    now,
  );

  // 1, 5, and 8 refs: pass through directly and pass validateParams("image", ...)
  for (const count of [1, 5, 8]) {
    const resDirect = await prepareMuseImageReferences({
      ownerId,
      refs: refPaths.slice(0, count),
      prompt: "Test prompt",
    });
    assert.equal(resDirect.contactSheetsCreated, 0, `${count} refs sends directly`);
    assert.equal(resDirect.refs.length, count);
    assert.equal(resDirect.prompt, "Test prompt");
    const validated = validateParams("image", {
      prompt: resDirect.prompt,
      reference_file_paths: resDirect.refs,
    });
    assert.equal((validated.params.reference_file_paths as string[]).length, count);
  }

  // 5 characters + 2 assets + 3 single-image nodes (= 10 > 8) -> 2 sheets + 3 loose images = 5 files
  const resGrouped = await prepareMuseImageReferences({
    ownerId,
    refs: refPaths.slice(0, 10),
    prompt: "Test prompt",
    groups: [
      { groupId: "characters", kind: "character", label: "Characters", refs: refPaths.slice(0, 5) },
      { groupId: "assets", kind: "asset", label: "Assets", refs: refPaths.slice(5, 7) },
      { groupId: "node_0", kind: "node", label: "S01 Start", refs: [refPaths[7]!] },
      { groupId: "node_1", kind: "node", label: "S02 Start", refs: [refPaths[8]!] },
      { groupId: "node_2", kind: "node", label: "S03 Start", refs: [refPaths[9]!] },
    ],
  });
  assert.equal(resGrouped.contactSheetsCreated, 2);
  assert.equal(resGrouped.refs.length, 5, "2 sheets + 3 loose images = 5 files");
  assert.equal(resGrouped.refs[2], refPaths[7]);
  assert.equal(resGrouped.refs[3], refPaths[8]);
  assert.equal(resGrouped.refs[4], refPaths[9]);
  for (let i = 1; i <= 10; i++) {
    assert.ok(resGrouped.prompt.includes(`#${i}=ref_${i}.jpg`), `grouped mapping includes #${i}`);
  }
  const validatedGrouped = validateParams("image", {
    prompt: resGrouped.prompt,
    reference_file_paths: resGrouped.refs,
  });
  assert.equal((validatedGrouped.params.reference_file_paths as string[]).length, 5);

  // Multiple multi-image nodes (2 chars + Node A 4 imgs + Node B 4 imgs = 10 > 8) -> 3 separate sheets
  const resMultiNodes = await prepareMuseImageReferences({
    ownerId,
    refs: refPaths.slice(0, 10),
    prompt: "Multi node prompt",
    groups: [
      { groupId: "characters", kind: "character", label: "Characters", refs: refPaths.slice(0, 2) },
      { groupId: "node_a", kind: "node", label: "Node A", refs: refPaths.slice(2, 6) },
      { groupId: "node_b", kind: "node", label: "Node B", refs: refPaths.slice(6, 10) },
    ],
  });
  assert.equal(resMultiNodes.contactSheetsCreated, 3);
  assert.equal(resMultiNodes.refs.length, 3);

  // Overflow after grouping (1 char + 1 asset + 8 single-image nodes = 10 files > 8) -> packs loose nodes, keeps <= 8
  const resOverflow = await prepareMuseImageReferences({
    ownerId,
    refs: refPaths.slice(0, 10),
    prompt: "Overflow prompt",
    groups: [
      { groupId: "characters", kind: "character", label: "Characters", refs: [refPaths[0]!] },
      { groupId: "assets", kind: "asset", label: "Assets", refs: [refPaths[1]!] },
      ...refPaths.slice(2, 10).map((p, idx) => ({
        groupId: `n_${idx}`,
        kind: "node" as const,
        label: `Node ${idx + 1}`,
        refs: [p],
      })),
    ],
  });
  assert.ok(resOverflow.refs.length <= 8, "overflow packs loose nodes to stay within 8-file transport limit");
  assert.equal(resOverflow.contactSheetsCreated, 3, "characters sheet + assets sheet + packed loose nodes sheet");

  // Missing source fails closed
  await assert.rejects(
    () => prepareMuseImageReferences({ ownerId, refs: [...refPaths.slice(0, 8), "gw://missing/nope.png"], prompt: "Test" }),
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
        refs: refPaths.slice(0, 10),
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
