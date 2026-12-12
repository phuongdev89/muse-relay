import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { db } from "../src/db.js";
import { attachDeskAsset } from "../src/deskAssetStore.js";
import { selectDeskStudioFrame, StudioError } from "../src/tools.js";

function seedProjectWithCandidates(opts: {
  nodeType: "start" | "video";
  jobs: Array<{ id: string; status: "running" | "done"; expectedCount: number; assetIds: string[] }>;
}) {
  const ownerId = `owner_${randomUUID()}`;
  const projectId = `proj_${randomUUID()}`;
  const sceneId = "scene-1";
  const now = new Date().toISOString();

  const allAssetIds = opts.jobs.flatMap((j) => j.assetIds);

  const sceneState =
    opts.nodeType === "video"
      ? { id: sceneId, plan: { id: sceneId, durationSeconds: 8, videoPrompt: "v" }, video: { candidates: [] as Array<{ id: string; file_path: string }> } }
      : { id: sceneId, plan: { id: sceneId, durationSeconds: 8, startPrompt: "s" }, startFrame: { candidates: [] as Array<{ id: string; file_path: string }> } };

  db.prepare(
    `INSERT INTO relay_tool_projects (id, owner_id, tool_id, name, orchestrator, openai_agent_id, muse_recipients_json, state_json, rr_cursors_json, created_at, updated_at)
     VALUES (?, ?, 'cinemaflow', 'Early Select Test', 'desk', 'agent_test', '[]', ?, '{"image":0,"video":0}', ?, ?)`,
  ).run(projectId, ownerId, JSON.stringify({ scenes: [sceneState] }), now, now);

  const registeredIds = new Map<string, string>();
  const candidates: Array<{ id: string; file_path: string }> = [];
  for (const assetId of allAssetIds) {
    const filePath = `gw://${assetId}/${assetId}.bin`;
    db.prepare(
      `INSERT INTO relay_files (id, owner_id, uploader_kind, filename, mime_type, size_bytes, sha256, disk_path, created_at)
       VALUES (?, ?, 'owner', ?, ?, 100, ?, ?, ?)`,
    ).run(assetId, ownerId, `${assetId}.bin`, opts.nodeType === "video" ? "video/mp4" : "image/png", randomUUID(), `/tmp/${assetId}`, now);
    const deskAssetId = attachDeskAsset(projectId, assetId, sceneId, "output");
    registeredIds.set(assetId, deskAssetId);
    candidates.push({ id: randomUUID(), file_path: filePath });
  }
  if (opts.nodeType === "video") {
    sceneState.video!.candidates = candidates;
  } else {
    sceneState.startFrame!.candidates = candidates;
  }
  db.prepare("UPDATE relay_tool_projects SET state_json = ? WHERE id = ?")
    .run(JSON.stringify({ scenes: [sceneState] }), projectId);

  for (let i = 0; i < opts.jobs.length; i++) {
    const j = opts.jobs[i]!;
    const created = new Date(Date.now() + i * 1000).toISOString();
    const mappedAssetIds = j.assetIds.map((id) => registeredIds.get(id) ?? id);
    db.prepare(
      `INSERT INTO relay_tool_generation_jobs (
         id, project_id, owner_id, scene_id, scene_index, node_type, kind, status,
         expected_count, jobs_meta_json, results_json, result_asset_ids_json, desk_launch_json, last_state_revision, created_at, updated_at
       ) VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, '[]', '[]', ?, ?, 0, ?, ?)`,
    ).run(
      j.id,
      projectId,
      ownerId,
      sceneId,
      opts.nodeType,
      opts.nodeType === "video" ? "video" : "image",
      j.status,
      j.expectedCount,
      JSON.stringify(mappedAssetIds),
      JSON.stringify({ reviewCandidates: true }),
      created,
      created,
    );
  }

  return {
    ownerId,
    projectId,
    assetIdFor: (rawId: string) => registeredIds.get(rawId) ?? rawId,
    cleanup: () => {
      db.prepare("DELETE FROM relay_tool_generation_jobs WHERE owner_id = ?").run(ownerId);
      db.prepare("DELETE FROM relay_desk_assets WHERE project_id = ?").run(projectId);
      db.prepare("DELETE FROM relay_tool_projects WHERE id = ?").run(projectId);
      db.prepare("DELETE FROM relay_files WHERE owner_id = ?").run(ownerId);
    },
  };
}

test("selectDeskStudioFrame rejects running selection <= 2/3, counts top-up jobs, allows > 2/3, and allows below-threshold when done", () => {
  // 1. Running start job with 2/4 assets -> 409 early_selection_threshold_not_met
  const a1 = randomUUID();
  const a2 = randomUUID();
  const job1 = randomUUID();
  const s1 = seedProjectWithCandidates({
    nodeType: "start",
    jobs: [{ id: job1, status: "running", expectedCount: 4, assetIds: [a1, a2] }],
  });
  try {
    assert.throws(
      () => selectDeskStudioFrame(s1.projectId, s1.ownerId, job1, { asset_id: s1.assetIdFor(a1) }),
      (err: unknown) => err instanceof StudioError && err.status === 409 && err.code === "early_selection_threshold_not_met",
    );
  } finally {
    s1.cleanup();
  }

  // 2. Top-up job active: jobA done (2/2) + jobB running (0/2) => 2/4 <= 2/3 -> 409
  const b1 = randomUUID();
  const b2 = randomUUID();
  const jobA = randomUUID();
  const jobB = randomUUID();
  const s2 = seedProjectWithCandidates({
    nodeType: "start",
    jobs: [
      { id: jobA, status: "done", expectedCount: 2, assetIds: [b1, b2] },
      { id: jobB, status: "running", expectedCount: 2, assetIds: [] },
    ],
  });
  try {
    assert.throws(
      () => selectDeskStudioFrame(s2.projectId, s2.ownerId, jobA, { asset_id: s2.assetIdFor(b1) }),
      (err: unknown) => err instanceof StudioError && err.status === 409 && err.code === "early_selection_threshold_not_met",
    );
  } finally {
    s2.cleanup();
  }

  // 3. Running video job with 3/4 assets (> 2/3) -> succeeds
  const v1 = randomUUID();
  const v2 = randomUUID();
  const v3 = randomUUID();
  const jobV = randomUUID();
  const s3 = seedProjectWithCandidates({
    nodeType: "video",
    jobs: [{ id: jobV, status: "running", expectedCount: 4, assetIds: [v1, v2, v3] }],
  });
  try {
    const updated = selectDeskStudioFrame(s3.projectId, s3.ownerId, jobV, { asset_id: s3.assetIdFor(v2) });
    const scenes = (updated.state as { scenes: Array<{ video?: { file_path?: string } }> }).scenes;
    assert.equal(scenes[0]?.video?.file_path, `gw://${v2}/${v2}.bin`);
  } finally {
    s3.cleanup();
  }

  // 4. Finished video job with 2/4 assets (below threshold, status done) -> succeeds
  const d1 = randomUUID();
  const d2 = randomUUID();
  const jobDone = randomUUID();
  const s4 = seedProjectWithCandidates({
    nodeType: "video",
    jobs: [{ id: jobDone, status: "done", expectedCount: 4, assetIds: [d1, d2] }],
  });
  try {
    const updated = selectDeskStudioFrame(s4.projectId, s4.ownerId, jobDone, { asset_id: s4.assetIdFor(d1) });
    const scenes = (updated.state as { scenes: Array<{ video?: { file_path?: string } }> }).scenes;
    assert.equal(scenes[0]?.video?.file_path, `gw://${d1}/${d1}.bin`);
  } finally {
    s4.cleanup();
  }
});
