import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";

// Isolate SQLite DB and Gateway files in os.tmpdir() before importing server modules.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-select-frame-round-"));
process.env.RELAY_DB_PATH = path.join(tmpDir, "test-relay.db");
process.env.RELAY_FILES_DIR = path.join(tmpDir, "files");
process.env.RELAY_SIGNING_SECRET ??= "desk-select-frame-round-test-secret";

const { db } = await import("../src/db.js");
const { attachDeskAsset } = await import("../src/deskAssetStore.js");
const { saveGatewayFile, unlinkGatewayDiskFiles } = await import("../src/files.js");
const { relayEvents } = await import("../src/events.js");
const {
  enqueueDeskStudioJob,
  getDeskStudioJob,
  getStudioProject,
  saveDeskStudioStoryboard,
  selectDeskStudioFrame,
  StudioError,
} = await import("../src/tools.js");

test.after(() => {
  try {
    db.close();
  } catch {
    // Ignore close errors during test cleanup.
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

interface TestSeed {
  ownerId: string;
  projectId: string;
  muses: Array<{ recipient: string; name: string }>;
  cleanup: () => void;
}

function seedDeskProjectTwoScenes(opts?: { legacySelectedWithoutJobId?: boolean }): TestSeed {
  const ownerId = randomUUID().toLowerCase();
  const projectId = `proj_${randomUUID()}`;
  const now = new Date().toISOString();
  const muses = [1, 2, 3].map((i) => ({
    recipient: randomUUID().toLowerCase(),
    name: `Worker-${i}`,
  }));

  for (const m of muses) {
    db.prepare(
      `INSERT INTO relay_muses (
         id, owner_id, recipient, name, token_hash,
         cap_chat, cap_image, cap_video, setup_done,
         last_claim_at, email_owner, created_at
       ) VALUES (?, ?, ?, ?, ?, 1, 1, 1, 1, ?, 'worker@company.org', ?)`,
    ).run(
      randomUUID(),
      ownerId,
      m.recipient,
      m.name,
      createHash("sha256").update(randomUUID()).digest("hex"),
      now,
      now,
    );
  }

  const plans = [1, 2].map((n) => ({
    id: `scene-${n}`,
    nameVi: `Cảnh ${n}`,
    role: n === 1 ? "hook" : "body",
    durationSeconds: 5,
    startPrompt: `Start ${n}`,
    endPrompt: `End ${n}`,
    videoPrompt: `Video ${n}`,
  }));

  const scenes: Array<Record<string, unknown>> = plans.map((plan) => ({
    id: plan.id,
    plan,
    startFrame: { prompt: plan.startPrompt, candidates: [] },
    endFrame: { prompt: plan.endPrompt, candidates: [] },
    video: { customVideoPrompt: plan.videoPrompt, candidates: [] },
  }));

  db.prepare(
    `INSERT INTO relay_tool_projects (
       id, owner_id, tool_id, name, orchestrator, openai_agent_id, muse_recipients_json,
       state_json, state_revision, rr_cursors_json, created_at, updated_at
     ) VALUES (?, ?, 'cinemaflow', 'Round Replace Test', 'desk', 'agent_test', ?, ?, 0, '{"image":0,"video":0}', ?, ?)`,
  ).run(
    projectId,
    ownerId,
    JSON.stringify(muses.map((m) => m.recipient)),
    JSON.stringify({ scenes, storyboard: { topic: "Round test", totalDurationSeconds: 10, scenes: plans } }),
    now,
    now,
  );

  if (opts?.legacySelectedWithoutJobId) {
    const legStartFile = saveGatewayFile({
      ownerId,
      uploaderKind: "muse",
      filename: "legacy-start.png",
      mimeType: "image/png",
      buffer: Buffer.from("leg-start"),
    });
    const legEndFile = saveGatewayFile({
      ownerId,
      uploaderKind: "muse",
      filename: "legacy-end.png",
      mimeType: "image/png",
      buffer: Buffer.from("leg-end"),
    });
    const legVidFile = saveGatewayFile({
      ownerId,
      uploaderKind: "muse",
      filename: "legacy-video.mp4",
      mimeType: "video/mp4",
      buffer: Buffer.from("leg-video"),
    });
    const legStartAsset = attachDeskAsset(projectId, legStartFile.id, "scene-1", "output");
    const legEndAsset = attachDeskAsset(projectId, legEndFile.id, "scene-1", "output");
    const legVidAsset = attachDeskAsset(projectId, legVidFile.id, "scene-1", "output");
    scenes[0] = {
      ...scenes[0],
      startFrame: {
        prompt: "Start 1",
        selectedAssetId: legStartAsset,
        selected: { id: randomUUID(), file_path: legStartFile.gwPath },
        candidates: [],
      },
      endFrame: {
        prompt: "End 1",
        selectedAssetId: legEndAsset,
        selected: { id: randomUUID(), file_path: legEndFile.gwPath },
        candidates: [],
      },
      video: {
        customVideoPrompt: "Video 1",
        file_path: legVidFile.gwPath,
        asset_id: legVidAsset,
        candidates: [],
      },
    };
    db.prepare("UPDATE relay_tool_projects SET state_json = ? WHERE id = ?").run(
      JSON.stringify({
        scenes,
        imageEdges: [
          { from: "start_0", to: "end_0" },
          { from: "end_0", to: "start_1" },
        ],
        storyboard: { topic: "Round test", totalDurationSeconds: 10, scenes: plans },
      }),
      projectId,
    );
  }

  return {
    ownerId,
    projectId,
    muses,
    cleanup: () => {
      db.prepare("DELETE FROM relay_results WHERE owner_id = ?").run(ownerId);
      db.prepare("DELETE FROM relay_messages WHERE owner_id = ?").run(ownerId);
      db.prepare("DELETE FROM relay_tool_generation_jobs WHERE owner_id = ?").run(ownerId);
      db.prepare("DELETE FROM relay_desk_assets WHERE project_id = ?").run(projectId);
      db.prepare("DELETE FROM relay_tool_projects WHERE id = ?").run(projectId);
      db.prepare("DELETE FROM relay_muses WHERE owner_id = ?").run(ownerId);
      db.prepare("DELETE FROM relay_files WHERE owner_id = ?").run(ownerId);
    },
  };
}

async function waitForPendingMessages(ownerId: string, count: number, timeoutMs = 4000): Promise<Array<{ id: string; recipient: string; action: string }>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const rows = db.prepare(
      `SELECT id, recipient, action FROM relay_messages
       WHERE owner_id = ? AND action IN ('image', 'video') AND status = 'pending'
       ORDER BY rowid ASC`,
    ).all(ownerId) as Array<{ id: string; recipient: string; action: string }>;
    if (rows.length >= count) return rows;
    await delay(20);
  }
  throw new Error(`Timed out waiting for ${count} pending messages`);
}

function respondToPendingMessages(
  ownerId: string,
  msgs: Array<{ id: string; action: string }>,
  outputsToClean: string[],
  tag: string,
): void {
  const now = new Date().toISOString();
  for (let i = 0; i < msgs.length; i++) {
    const msg = msgs[i]!;
    const isVideo = msg.action === "video";
    const file = saveGatewayFile({
      ownerId,
      uploaderKind: "muse",
      filename: `${tag}-${i}.${isVideo ? "mp4" : "png"}`,
      mimeType: isVideo ? "video/mp4" : "image/png",
      buffer: Buffer.from(`${tag}-${i}`),
    });
    const gwPath = file.gwPath;
    outputsToClean.push(gwPath);
    db.prepare("UPDATE relay_messages SET status = 'done', completed_at = ? WHERE id = ?").run(now, msg.id);
    db.prepare(
      `INSERT INTO relay_results (id, message_id, owner_id, status, output, created_at)
       VALUES (?, ?, ?, 'done', ?, ?)`,
    ).run(randomUUID(), msg.id, ownerId, JSON.stringify({ file_paths: [gwPath] }), now);
    relayEvents.emitMessageResult(msg.id);
  }
}

async function waitForJobStatus(projectId: string, ownerId: string, jobId: string, expected: "succeeded" | "running", minAssets = 0, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const job = getDeskStudioJob(projectId, ownerId, jobId);
    if (job.status === expected && job.asset_ids.length >= minAssets) return job;
    await delay(20);
  }
  throw new Error(`Timed out waiting for job ${jobId} -> ${expected} (${minAssets} assets)`);
}

function getSceneState(projectId: string, ownerId: string, idx = 0) {
  const proj = getStudioProject(projectId, ownerId);
  return ((proj.state as { scenes: Array<Record<string, unknown>> }).scenes[idx] ?? {}) as {
    startFrame?: { selected?: { file_path?: string; asset_id?: string }; selectedJobId?: string; candidates?: unknown[] };
    endFrame?: { selected?: { file_path?: string; asset_id?: string }; selectedJobId?: string; candidates?: unknown[] };
    video?: { file_path?: string; asset_id?: string; selectedJobId?: string; candidates?: unknown[] };
  };
}

test("Desk Gateway selectDeskStudioFrame allows replacing start/end/video from new review round, enforces guards & cascades downstream", async () => {
  const seed = seedDeskProjectTwoScenes();
  const outputs: string[] = [];

  try {
    const { ownerId, projectId } = seed;

    // 1. Round 1 (unapproved): start -> select -> end -> select -> video -> select (all 3 approved)
    const startR1 = enqueueDeskStudioJob(projectId, ownerId, {
      kind: "image", node_type: "start", scene_id: "scene-1", count: 3, review_candidates: true,
    });
    startR1.launch();
    const s1Msgs = await waitForPendingMessages(ownerId, 3);
    respondToPendingMessages(ownerId, s1Msgs, outputs, "s1-r1");
    const s1JobR1 = await waitForJobStatus(projectId, ownerId, startR1.jobId, "succeeded", 3);

    const s1WinAsset = s1JobR1.asset_ids[0]!;
    const s1AltAsset = s1JobR1.asset_ids[1]!;
    selectDeskStudioFrame(projectId, ownerId, s1JobR1.id, { asset_id: s1WinAsset });

    // Idempotent re-select same asset succeeds; switching within same approved round fails with frame_already_selected
    selectDeskStudioFrame(projectId, ownerId, s1JobR1.id, { asset_id: s1WinAsset });
    assert.throws(
      () => selectDeskStudioFrame(projectId, ownerId, s1JobR1.id, { asset_id: s1AltAsset }),
      (err: unknown) => err instanceof StudioError && err.status === 409 && err.code === "frame_already_selected",
    );

    const s1StateAfter = getSceneState(projectId, ownerId, 0);
    const s1AssetId = s1StateAfter.startFrame?.selected?.asset_id;
    assert.equal(s1AssetId, s1WinAsset);

    const endR1 = enqueueDeskStudioJob(projectId, ownerId, {
      kind: "image", node_type: "end", scene_id: "scene-1", count: 3, review_candidates: true,
      reference_asset_ids: [s1WinAsset],
    });
    endR1.launch();
    const e1Msgs = await waitForPendingMessages(ownerId, 3);
    respondToPendingMessages(ownerId, e1Msgs, outputs, "e1-r1");
    const e1JobR1 = await waitForJobStatus(projectId, ownerId, endR1.jobId, "succeeded", 3);
    const e1WinAsset = e1JobR1.asset_ids[0]!;
    selectDeskStudioFrame(projectId, ownerId, e1JobR1.id, { asset_id: e1WinAsset });

    const vidR1 = enqueueDeskStudioJob(projectId, ownerId, {
      kind: "video", node_type: "video", scene_id: "scene-1", count: 3, review_candidates: true,
      video_mode: "frames", reference_asset_ids: [s1WinAsset, e1WinAsset],
    });
    vidR1.launch();
    const v1Msgs = await waitForPendingMessages(ownerId, 3);
    respondToPendingMessages(ownerId, v1Msgs, outputs, "v1-r1");
    const v1JobR1 = await waitForJobStatus(projectId, ownerId, vidR1.jobId, "succeeded", 3);
    const v1WinAsset = v1JobR1.asset_ids[0]!;
    const v1AltAsset = v1JobR1.asset_ids[1]!;
    selectDeskStudioFrame(projectId, ownerId, v1JobR1.id, { asset_id: v1WinAsset });
    assert.throws(
      () => selectDeskStudioFrame(projectId, ownerId, v1JobR1.id, { asset_id: v1AltAsset }),
      (err: unknown) => err instanceof StudioError && err.status === 409 && err.code === "frame_already_selected",
    );

    const readyScene = getSceneState(projectId, ownerId, 0);
    const origStartPath = readyScene.startFrame?.selected?.file_path;
    const origEndPath = readyScene.endFrame?.selected?.file_path;
    const origVideoPath = readyScene.video?.file_path;
    assert.ok(origStartPath && origEndPath && origVideoPath);

    // 2. Revise storyboard -> retry video with review_candidates (+ keep_existing) & early-review check
    const curProj = getStudioProject(projectId, ownerId);
    saveDeskStudioStoryboard(projectId, ownerId, {
      expected_revision: curProj.state_revision,
      topic: "Revised video prompt",
      scenes: [
        { id: "scene-1", nameVi: "Cảnh 1", role: "hook", durationSeconds: 5, startPrompt: "Start 1", endPrompt: "End 1", videoPrompt: "Video 1 v2" },
        { id: "scene-2", nameVi: "Cảnh 2", role: "body", durationSeconds: 5, startPrompt: "Start 2", endPrompt: "End 2", videoPrompt: "Video 2" },
      ],
    });

    const vidR2 = enqueueDeskStudioJob(projectId, ownerId, {
      kind: "video", node_type: "video", scene_id: "scene-1", count: 3, review_candidates: true,
      keep_existing: true, video_mode: "frames", reference_asset_ids: [s1WinAsset, e1WinAsset],
    });
    vidR2.launch();
    const v2Msgs = await waitForPendingMessages(ownerId, 3);
    // Partial candidates <= 2/3 (2/3 not strictly greater): must keep old video and reject early selection!
    respondToPendingMessages(ownerId, v2Msgs.slice(0, 2), outputs, "v1-r2");
    const v2Running = await waitForJobStatus(projectId, ownerId, vidR2.jobId, "running", 2);
    assert.equal(getSceneState(projectId, ownerId, 0).video?.file_path, origVideoPath, "Old video preserved while round 2 is under review");
    assert.throws(
      () => selectDeskStudioFrame(projectId, ownerId, vidR2.jobId, { asset_id: v2Running.asset_ids[0]! }),
      (err: unknown) => err instanceof StudioError && err.status === 409 && err.code === "early_selection_threshold_not_met",
    );
    assert.equal(getSceneState(projectId, ownerId, 0).video?.file_path, origVideoPath);

    // Stale Round 1 candidate must be rejected once Round 2 exists
    assert.throws(
      () => selectDeskStudioFrame(projectId, ownerId, v1JobR1.id, { asset_id: v1AltAsset }),
      (err: unknown) => err instanceof StudioError && err.status === 409 && err.code === "frame_candidate_stale",
    );

    // Finish 3rd candidate -> replace video succeeds!
    respondToPendingMessages(ownerId, v2Msgs.slice(2), outputs, "v1-r2-last");
    const v2Done = await waitForJobStatus(projectId, ownerId, vidR2.jobId, "succeeded", 3);
    const v2WinAsset = v2Done.asset_ids[2]!;
    selectDeskStudioFrame(projectId, ownerId, v2Done.id, { asset_id: v2WinAsset });
    const afterVidReplace = getSceneState(projectId, ownerId, 0);
    assert.notEqual(afterVidReplace.video?.file_path, origVideoPath);
    assert.equal(afterVidReplace.video?.asset_id, v2WinAsset);
    // Same-round switch in newly approved Round 2 is blocked
    assert.throws(
      () => selectDeskStudioFrame(projectId, ownerId, v2Done.id, { asset_id: v2Done.asset_ids[0]! }),
      (err: unknown) => err instanceof StudioError && err.status === 409 && err.code === "frame_already_selected",
    );
    // Wrong project/scope/asset rejected
    assert.throws(
      () => selectDeskStudioFrame("wrong-proj", ownerId, v2Done.id, { asset_id: v2WinAsset }),
      (err: unknown) => err instanceof StudioError && err.status === 404,
    );
    assert.throws(
      () => selectDeskStudioFrame(projectId, ownerId, v2Done.id, { asset_id: s1WinAsset }),
      (err: unknown) => err instanceof StudioError && err.status === 404 && err.code === "frame_candidate_not_found",
    );

    // 3. Replace END -> old end & video preserved until select -> select new end resets video!
    const endR2 = enqueueDeskStudioJob(projectId, ownerId, {
      kind: "image", node_type: "end", scene_id: "scene-1", count: 3, review_candidates: true,
      reference_asset_ids: [s1WinAsset],
    });
    endR2.launch();
    const e2Msgs = await waitForPendingMessages(ownerId, 3);
    respondToPendingMessages(ownerId, e2Msgs, outputs, "e1-r2");
    const e2Done = await waitForJobStatus(projectId, ownerId, endR2.jobId, "succeeded", 3);
    assert.equal(getSceneState(projectId, ownerId, 0).endFrame?.selected?.file_path, origEndPath, "Old end preserved before selection");
    assert.ok(getSceneState(projectId, ownerId, 0).video?.file_path, "Old video preserved before end selection");

    const e2WinAsset = e2Done.asset_ids[1]!;
    selectDeskStudioFrame(projectId, ownerId, e2Done.id, { asset_id: e2WinAsset });
    const afterEndReplace = getSceneState(projectId, ownerId, 0);
    assert.notEqual(afterEndReplace.endFrame?.selected?.file_path, origEndPath);
    assert.equal(afterEndReplace.endFrame?.selected?.asset_id, e2WinAsset);
    assert.equal(afterEndReplace.video?.file_path, undefined, "Replacing end must reset dependent video");
    assert.equal(afterEndReplace.video?.asset_id, undefined);
    // Start stays intact when only End changed
    assert.equal(afterEndReplace.startFrame?.selected?.file_path, origStartPath);

    // 4. Re-approve End + Video, then test START replacement -> must reset End AND Video (+ graph edge end_0 -> start_1)
    selectDeskStudioFrame(projectId, ownerId, e2Done.id, { asset_id: e2WinAsset });
    const endAgain = enqueueDeskStudioJob(projectId, ownerId, {
      kind: "image", node_type: "end", scene_id: "scene-1", count: 1, review_candidates: true,
      reference_asset_ids: [s1WinAsset],
    });
    endAgain.launch();
    respondToPendingMessages(ownerId, await waitForPendingMessages(ownerId, 1), outputs, "e1-re");
    const endAgainDone = await waitForJobStatus(projectId, ownerId, endAgain.jobId, "succeeded", 1);
    selectDeskStudioFrame(projectId, ownerId, endAgainDone.id, { asset_id: endAgainDone.asset_ids[0]! });

    // Seed an active video job and scene-2 linked startFrame via imageEdges to verify graph + active job cleanup
    const s2Proj = getStudioProject(projectId, ownerId);
    const s2State = structuredClone(s2Proj.state) as { scenes: Array<Record<string, unknown>>; imageEdges?: unknown[] };
    s2State.imageEdges = [{ from: "start_0", to: "end_0" }, { from: "end_0", to: "start_1" }];
    s2State.scenes[1] = {
      ...s2State.scenes[1]!,
      startFrame: { prompt: "Start 2", selected: { id: randomUUID(), file_path: outputs[0]! }, isExactVisualReuse: true, candidates: [] },
    };
    db.prepare("UPDATE relay_tool_projects SET state_json = ? WHERE id = ?").run(JSON.stringify(s2State), projectId);

    const startR2 = enqueueDeskStudioJob(projectId, ownerId, {
      kind: "image", node_type: "start", scene_id: "scene-1", count: 3, review_candidates: true,
    });
    startR2.launch();
    const s2Msgs = await waitForPendingMessages(ownerId, 3);
    respondToPendingMessages(ownerId, s2Msgs, outputs, "s1-r2");
    const s2Done = await waitForJobStatus(projectId, ownerId, startR2.jobId, "succeeded", 3);
    const s2WinAsset = s2Done.asset_ids[2]!;

    selectDeskStudioFrame(projectId, ownerId, s2Done.id, { asset_id: s2WinAsset });
    const afterStartReplace = getSceneState(projectId, ownerId, 0);
    assert.notEqual(afterStartReplace.startFrame?.selected?.file_path, origStartPath);
    assert.equal(afterStartReplace.startFrame?.selected?.asset_id, s2WinAsset);
    assert.equal(afterStartReplace.endFrame?.selected, undefined, "Replacing start resets dependent endFrame");
    assert.equal(afterStartReplace.video?.file_path, undefined, "Replacing start resets dependent video");
    const downstreamScene2 = getSceneState(projectId, ownerId, 1);
    assert.equal(downstreamScene2.startFrame?.selected, undefined, "Graph edge start_0 -> end_0 -> start_1 resets linked scene-2 startFrame");
  } finally {
    unlinkGatewayDiskFiles(outputs);
    seed.cleanup();
  }
});

test("Legacy selected node without selectedJobId can be replaced by a new review round", async () => {
  const seed = seedDeskProjectTwoScenes({ legacySelectedWithoutJobId: true });
  const outputs: string[] = [];

  try {
    const { ownerId, projectId } = seed;
    const before = getSceneState(projectId, ownerId, 0);
    const origLegacyStart = before.startFrame?.selected?.file_path;
    assert.ok(origLegacyStart);

    const startNew = enqueueDeskStudioJob(projectId, ownerId, {
      kind: "image", node_type: "start", scene_id: "scene-1", count: 2, review_candidates: true,
    });
    startNew.launch();
    const msgs = await waitForPendingMessages(ownerId, 2);
    respondToPendingMessages(ownerId, msgs, outputs, "legacy-new-start");
    const done = await waitForJobStatus(projectId, ownerId, startNew.jobId, "succeeded", 2);

    // Legacy approved asset stays intact until selection
    assert.equal(getSceneState(projectId, ownerId, 0).startFrame?.selected?.file_path, origLegacyStart);

    selectDeskStudioFrame(projectId, ownerId, done.id, { asset_id: done.asset_ids[0]! });
    const after = getSceneState(projectId, ownerId, 0);
    assert.notEqual(after.startFrame?.selected?.file_path, origLegacyStart);
    assert.equal(after.endFrame?.selected, undefined);
    assert.equal(after.video?.file_path, undefined);
  } finally {
    unlinkGatewayDiskFiles(outputs);
    seed.cleanup();
  }
});

test("Fast Desk run selects keyframes from four results and auto-selects its video", async () => {
  const { ownerId, projectId, cleanup } = seedDeskProjectTwoScenes();
  const outputs: string[] = [];
  try {
    const keyframes: string[] = [];
    for (const nodeType of ["start", "end"] as const) {
      const batch = enqueueDeskStudioJob(projectId, ownerId, {
        kind: "image", node_type: nodeType, scene_id: "scene-1", count: 4,
        review_candidates: false, reference_asset_ids: keyframes,
      });
      batch.launch();
      respondToPendingMessages(ownerId, await waitForPendingMessages(ownerId, 4), outputs, nodeType);
      const job = await waitForJobStatus(projectId, ownerId, batch.jobId, "succeeded", 4);
      const assetId = job.asset_ids[1]!;
      selectDeskStudioFrame(projectId, ownerId, job.id, { asset_id: assetId });
      const scene = getSceneState(projectId, ownerId);
      assert.equal((nodeType === "start" ? scene.startFrame : scene.endFrame)?.selected?.asset_id, assetId);
      keyframes.push(assetId);
    }

    const state = getStudioProject(projectId, ownerId).state as Record<string, unknown>;
    const characterEdges = [{ id: "root-link", from: "character_0", to: "root" }];
    db.prepare("UPDATE relay_tool_projects SET state_json = ? WHERE id = ?").run(
      JSON.stringify({
        ...state,
        characters: [{ id: "character_0", images: [{ file_path: outputs[0] }] }],
        characterEdges,
      }),
      projectId,
    );
    const video = {
      kind: "video", node_type: "video", scene_id: "scene-1", count: 1,
      review_candidates: false, video_mode: "frames", reference_asset_ids: keyframes,
    };
    assert.throws(
      () => enqueueDeskStudioJob(projectId, ownerId, video),
      (err: unknown) => err instanceof StudioError && err.code === "reference_asset_limit_exceeded",
    );
    assert.throws(
      () => enqueueDeskStudioJob(projectId, ownerId, {
        ...video, skip_character_references: "true",
      }),
      (err: unknown) => err instanceof StudioError && err.code === "invalid_skip_character_references",
    );
    const batch = enqueueDeskStudioJob(projectId, ownerId, { ...video, skip_character_references: true });
    assert.deepEqual(
      (getStudioProject(projectId, ownerId).state as Record<string, unknown>).characterEdges,
      characterEdges,
    );
    batch.launch();
    respondToPendingMessages(ownerId, await waitForPendingMessages(ownerId, 1), outputs, "fast-video");
    const job = await waitForJobStatus(projectId, ownerId, batch.jobId, "succeeded", 1);
    assert.equal(getSceneState(projectId, ownerId).video?.asset_id, job.asset_ids[0]);
  } finally {
    unlinkGatewayDiskFiles(outputs);
    cleanup();
  }
});
