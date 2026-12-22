import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";

// Isolate SQLite DB and Gateway files in os.tmpdir() before importing server modules.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-desk-revise-scene-"));
process.env.RELAY_DB_PATH = path.join(tmpDir, "test-relay.db");
process.env.RELAY_FILES_DIR = path.join(tmpDir, "files");
process.env.RELAY_SIGNING_SECRET ??= "desk-revise-scene-test-secret";

const { db } = await import("../src/db.js");
const { sha256Hex } = await import("../src/apikeys.js");
const { attachDeskAsset } = await import("../src/deskAssetStore.js");
const {
  handleDeskError,
  requireDeskCredential,
  requireDeskProject,
  requireDeskProjectCreate,
} = await import("../src/deskAuth.js");
const { mountDeskStudio } = await import("../src/deskStudio.js");
const { relayEvents } = await import("../src/events.js");
const { saveGatewayFile } = await import("../src/files.js");
const { configureCinemaManager } = await import("../src/cinemaManager.js");

const app = express();
app.use(express.json({ limit: "2mb" }));
const deskRouter = express.Router();
deskRouter.use(requireDeskCredential);
deskRouter.post("/projects", requireDeskProjectCreate);
deskRouter.use("/projects/:id", requireDeskProject);
mountDeskStudio(deskRouter);
deskRouter.use(handleDeskError);
app.use("/api/desk/v1", deskRouter);

const server = http.createServer(app);
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const { port } = server.address() as { port: number };
const baseUrl = `http://127.0.0.1:${port}/api/desk/v1`;

test.after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  try {
    db.close();
  } catch {
    // Ignore close errors during cleanup.
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

interface SeededFixture {
  ownerId: string;
  projectId: string;
  token: string;
  credentialId: string;
  refAssets: string[];
  foreignProjectId: string;
  foreignAssetId: string;
  scene1UnregisteredFileId: string;
  scene1UnregisteredFilePath: string;
}

function seedFixture(opts?: { toolId?: "cinemaflow" | "ingredients"; refCount?: number }): SeededFixture {
  const toolId = opts?.toolId ?? "cinemaflow";
  const refCount = opts?.refCount ?? 3;
  const now = new Date().toISOString();
  const ownerId = randomUUID().toLowerCase();
  const credentialId = randomUUID().toLowerCase();
  const token = `sk-desk-${randomBytes(32).toString("base64url")}`;
  const projectId = `proj_${randomUUID()}`;
  const foreignProjectId = `proj_${randomUUID()}`;

  db.prepare(
    `INSERT INTO owner_users (id, email, password_hash, role, disabled, created_at, updated_at)
     VALUES (?, ?, 'hash', 'admin', 0, ?, ?)`,
  ).run(ownerId, `owner-${ownerId.slice(0, 8)}@example.org`, now, now);

  db.prepare(
    `INSERT INTO relay_desk_credentials (id, owner_id, issued_by, name, token_hash, token_secret, can_create_projects, created_at)
     VALUES (?, ?, ?, 'Desk QA', ?, ?, 1, ?)`,
  ).run(credentialId, ownerId, ownerId, sha256Hex(token), token, now);

  const scene1OutputFile = saveGatewayFile({
    ownerId,
    uploaderKind: "muse",
    filename: "scene-1-start.png",
    mimeType: "image/png",
    buffer: Buffer.from("scene-1-start-bytes"),
  });
  const scene1OutputPath = `gw://${scene1OutputFile.id}/${scene1OutputFile.filename}`;

  const scene2StartFile = saveGatewayFile({
    ownerId,
    uploaderKind: "muse",
    filename: "scene-2-start.png",
    mimeType: "image/png",
    buffer: Buffer.from("scene-2-start-bytes"),
  });
  const scene2VideoFile = saveGatewayFile({
    ownerId,
    uploaderKind: "muse",
    filename: "scene-2-video.mp4",
    mimeType: "video/mp4",
    buffer: Buffer.from("scene-2-video-bytes"),
  });

  const plans = [
    {
      id: "scene-1",
      nameVi: "Cảnh 1",
      role: "hook",
      durationSeconds: 5,
      editorialTrimNotes: "Keep crisp opening",
      startPrompt: "Start 1",
      endPrompt: "End 1",
      videoPrompt: "Video 1",
      scaleAnchorDesc: "Desk anchor",
      stateChange: "Reveal",
    },
    {
      id: "scene-2",
      nameVi: "Cảnh 2",
      role: "body",
      durationSeconds: 6,
      editorialTrimNotes: "Initial continuity note",
      startPrompt: "Start 2",
      endPrompt: "End 2",
      videoPrompt: "Video 2",
      scaleAnchorDesc: "Hand anchor",
      stateChange: "Pour",
    },
    {
      id: "scene-3",
      nameVi: "Cảnh 3",
      role: "reward",
      durationSeconds: 7,
      editorialTrimNotes: "Warm outro",
      startPrompt: "Start 3",
      endPrompt: "End 3",
      videoPrompt: "Video 3",
      scaleAnchorDesc: "Logo anchor",
      stateChange: "Finish",
    },
  ];

  const scenes = [
    {
      id: "scene-1",
      plan: plans[0],
      startFrame: {
        prompt: "Start 1",
        selected: { file_path: scene1OutputPath, mime_type: "image/png" },
        candidates: [{ file_path: scene1OutputPath }],
      },
      endFrame: { prompt: "End 1", candidates: [] },
      video: { customVideoPrompt: "Video 1", candidates: [] },
    },
    {
      id: "scene-2",
      plan: plans[1],
      startFrame: {
        prompt: "Start 2",
        selected: {
          file_path: `gw://${scene2StartFile.id}/${scene2StartFile.filename}`,
          mime_type: "image/png",
        },
        candidates: [{ file_path: `gw://${scene2StartFile.id}/${scene2StartFile.filename}` }],
      },
      endFrame: {
        prompt: "End 2",
        selected: { file_path: scene1OutputPath, mime_type: "image/png" },
        candidates: [],
      },
      video: {
        customVideoPrompt: "Video 2",
        file_path: `gw://${scene2VideoFile.id}/${scene2VideoFile.filename}`,
        candidates: [{ file_path: `gw://${scene2VideoFile.id}/${scene2VideoFile.filename}` }],
      },
    },
    {
      id: "scene-3",
      plan: plans[2],
      startFrame: { prompt: "Start 3", candidates: [] },
      endFrame: { prompt: "End 3", candidates: [] },
      video: { customVideoPrompt: "Video 3", candidates: [] },
    },
  ];

  const state = {
    topic: "Original Studio Topic",
    topicInput: "Original Studio Topic",
    sceneCount: 3,
    assets: [{ id: "asset-prop-1", name: "Ceramic Cup", kind: "prop" }],
    imageEdges: [{ from: "start_0", to: "end_0" }, { from: "start_1", to: "end_1" }],
    videoEdges: [{ from: "video_0", to: "video_1" }],
    nodePositions: { start_0: { x: 10, y: 20 }, video_1: { x: 200, y: 300 } },
    deskReferenceEdges: [] as Array<Record<string, unknown>>,
    scenes,
    storyboard: {
      topic: "Original Studio Topic",
      category: "creative",
      totalDurationSeconds: 18,
      scenes: plans,
      imageEdges: [{ from: "start_0", to: "end_0" }, { from: "start_1", to: "end_1" }],
    },
  };

  db.prepare(
    `INSERT INTO relay_tool_projects (
       id, owner_id, tool_id, name, description, orchestrator, openai_agent_id, muse_recipients_json,
       state_json, state_revision, desk_storyboard_revision, rr_cursors_json, created_at, updated_at
     ) VALUES (?, ?, ?, 'Revise Scene Test', 'desc', 'desk', 'agent_test', '[]', ?, 0, 0, '{"image":0,"video":0}', ?, ?)`,
  ).run(projectId, ownerId, toolId, JSON.stringify(state), now, now);

  db.prepare(
    `INSERT INTO relay_tool_projects (
       id, owner_id, tool_id, name, description, orchestrator, openai_agent_id, muse_recipients_json,
       state_json, state_revision, desk_storyboard_revision, rr_cursors_json, created_at, updated_at
     ) VALUES (?, ?, 'cinemaflow', 'Foreign Project', 'desc', 'desk', 'agent_test', '[]', ?, 0, 0, '{"image":0,"video":0}', ?, ?)`,
  ).run(foreignProjectId, ownerId, JSON.stringify({ scenes: [] }), now, now);

  db.prepare(
    "INSERT INTO relay_desk_project_grants (credential_id, project_id, scope) VALUES (?, ?, 'write')",
  ).run(credentialId, projectId);
  db.prepare(
    "INSERT INTO relay_desk_project_grants (credential_id, project_id, scope) VALUES (?, ?, 'write')",
  ).run(credentialId, foreignProjectId);

  const refAssets: string[] = [];
  for (let i = 0; i < refCount; i += 1) {
    const file = saveGatewayFile({
      ownerId,
      uploaderKind: "owner",
      filename: `ref-${i + 1}.png`,
      mimeType: "image/png",
      buffer: Buffer.from(`ref-bytes-${i + 1}`),
    });
    refAssets.push(attachDeskAsset(projectId, file.id, null, "reference"));
  }

  const foreignFile = saveGatewayFile({
    ownerId,
    uploaderKind: "owner",
    filename: "foreign-ref.png",
    mimeType: "image/png",
    buffer: Buffer.from("foreign-ref-bytes"),
  });
  const foreignAssetId = attachDeskAsset(foreignProjectId, foreignFile.id, null, "reference");

  // Seed existing deskReferenceEdges on scene-1 and scene-3 so we can verify scene-2 revisions preserve them.
  state.deskReferenceEdges = [
    { assetId: refAssets[0], from: "root", to: "video_0", position: 1 },
    { assetId: refAssets[0], from: "root", to: "video_2", position: 1 },
  ];
  db.prepare("UPDATE relay_tool_projects SET state_json = ? WHERE id = ?").run(JSON.stringify(state), projectId);

  return {
    ownerId,
    projectId,
    token,
    credentialId,
    refAssets,
    foreignProjectId,
    foreignAssetId,
    scene1UnregisteredFileId: scene1OutputFile.id,
    scene1UnregisteredFilePath: scene1OutputPath,
  };
}

async function patchScene(
  fixture: SeededFixture,
  sceneId: string,
  body: unknown,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`${baseUrl}/projects/${fixture.projectId}/scenes/${sceneId}`, {
    method: "PATCH",
    headers: {
      Authorization: `Bearer ${fixture.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  const json = (await res.json()) as Record<string, unknown>;
  return { status: res.status, json };
}

test("revise single/multiple prompts, continuity_notes, duration_seconds, and strict scene isolation", async () => {
  const f = seedFixture();
  const sseEvents: Array<{ project_id: string; state_revision: number | undefined }> = [];
  const off = relayEvents.onToolProjectUpdated(f.projectId, (payload) => {
    sseEvents.push({ project_id: payload.project_id, state_revision: payload.state_revision });
  });

  try {
    // 1. Single prompt: start_prompt -> start, end, video
    const r1 = await patchScene(f, "scene-2", {
      expected_revision: 0,
      start_prompt: "  Revised start prompt 2  ",
    });
    assert.equal(r1.status, 200);
    assert.equal(r1.json.project_id, f.projectId);
    assert.equal(r1.json.scene_id, "scene-2");
    assert.equal(r1.json.state_revision, 1);
    assert.equal(r1.json.storyboard_revision, 1);
    assert.equal(r1.json.total_duration_seconds, 18);
    assert.deepEqual(r1.json.changed_fields, ["start_prompt"]);
    assert.deepEqual(r1.json.nodes_to_retry, ["start", "end", "video"]);
    assert.equal(typeof r1.json.updated_at, "string");

    const project1 = r1.json.project as Record<string, unknown>;
    const state1 = project1.state as Record<string, unknown>;
    const scenes1 = state1.scenes as Array<Record<string, unknown>>;
    assert.equal(scenes1.length, 3);
    assert.deepEqual(
      scenes1.map((s) => (s.plan as Record<string, unknown>).id),
      ["scene-1", "scene-2", "scene-3"],
    );
    const s2 = scenes1[1]!;
    assert.equal((s2.plan as Record<string, unknown>).startPrompt, "Revised start prompt 2");
    assert.equal((s2.startFrame as Record<string, unknown>).prompt, "Revised start prompt 2");
    // Preserve existing selected / video output on target scene and untouched scenes.
    assert.ok((s2.startFrame as Record<string, unknown>).selected);
    assert.ok((s2.endFrame as Record<string, unknown>).selected);
    assert.equal(typeof (s2.video as Record<string, unknown>).file_path, "string");
    assert.equal((scenes1[0]!.plan as Record<string, unknown>).startPrompt, "Start 1");
    assert.equal((scenes1[2]!.plan as Record<string, unknown>).startPrompt, "Start 3");
    assert.equal(state1.topic, "Original Studio Topic");
    assert.deepEqual(state1.assets, [{ id: "asset-prop-1", name: "Ceramic Cup", kind: "prop" }]);
    assert.deepEqual(state1.imageEdges, [{ from: "start_0", to: "end_0" }, { from: "start_1", to: "end_1" }]);
    assert.deepEqual(state1.videoEdges, [{ from: "video_0", to: "video_1" }]);
    assert.deepEqual(state1.nodePositions, { start_0: { x: 10, y: 20 }, video_1: { x: 200, y: 300 } });
    assert.equal((state1.deskReferenceEdges as unknown[]).length, 2);

    // 2. Single prompt: end_prompt -> end, video
    const r2 = await patchScene(f, "scene-2", {
      expected_revision: 1,
      end_prompt: "Revised end prompt 2",
    });
    assert.equal(r2.status, 200);
    assert.deepEqual(r2.json.changed_fields, ["end_prompt"]);
    assert.deepEqual(r2.json.nodes_to_retry, ["end", "video"]);
    assert.equal(r2.json.state_revision, 2);

    // 3. Multiple prompt fields: video_prompt + duration_seconds -> video
    const r3 = await patchScene(f, "scene-2", {
      expected_revision: 2,
      video_prompt: "Revised video prompt 2",
      duration_seconds: 9,
    });
    assert.equal(r3.status, 200);
    assert.deepEqual(r3.json.changed_fields, ["video_prompt", "duration_seconds"]);
    assert.deepEqual(r3.json.nodes_to_retry, ["video"]);
    assert.equal(r3.json.total_duration_seconds, 21);
    assert.equal(r3.json.state_revision, 3);

    // 4. continuity_notes set -> metadata only, nodes_to_retry = []
    const r4 = await patchScene(f, "scene-2", {
      expected_revision: 3,
      continuity_notes: "  Match lighting from scene 1  ",
    });
    assert.equal(r4.status, 200);
    assert.deepEqual(r4.json.changed_fields, ["continuity_notes"]);
    assert.deepEqual(r4.json.nodes_to_retry, []);
    assert.equal(r4.json.state_revision, 4);
    const s2AfterNote = ((r4.json.project as Record<string, unknown>).state as Record<string, unknown>)
      .scenes as Array<Record<string, unknown>>;
    assert.equal((s2AfterNote[1]!.plan as Record<string, unknown>).editorialTrimNotes, "Match lighting from scene 1");

    // 5. continuity_notes clear ("")
    const r5 = await patchScene(f, "scene-2", {
      expected_revision: 4,
      continuity_notes: "",
    });
    assert.equal(r5.status, 200);
    assert.deepEqual(r5.json.changed_fields, ["continuity_notes"]);
    assert.deepEqual(r5.json.nodes_to_retry, []);
    assert.equal(r5.json.state_revision, 5);
    const s2Cleared = ((r5.json.project as Record<string, unknown>).state as Record<string, unknown>)
      .scenes as Array<Record<string, unknown>>;
    assert.equal((s2Cleared[1]!.plan as Record<string, unknown>).editorialTrimNotes, "");

    // Verify desk_storyboard_revision synced and audit row recorded
    const dbRow = db.prepare(
      "SELECT state_revision, desk_storyboard_revision FROM relay_tool_projects WHERE id = ?",
    ).get(f.projectId) as { state_revision: number; desk_storyboard_revision: number };
    assert.equal(dbRow.state_revision, 5);
    assert.equal(dbRow.desk_storyboard_revision, 5);
    const auditCount = db.prepare(
      "SELECT COUNT(*) AS cnt FROM relay_desk_audit WHERE project_id = ? AND operation = 'scene.revise'",
    ).get(f.projectId) as { cnt: number };
    assert.equal(auditCount.cnt, 5);
    assert.equal(sseEvents.length, 5);
  } finally {
    off();
  }
});

test("reference_asset_ids replace, clear, add/remove, deduplication, no-op, and conflicting flags", async () => {
  const f = seedFixture({ toolId: "cinemaflow", refCount: 3 });
  const [a1, a2, a3] = f.refAssets as [string, string, string];
  const sseEvents: Array<number | undefined> = [];
  const off = relayEvents.onToolProjectUpdated(f.projectId, (payload) => {
    sseEvents.push(payload.state_revision);
  });

  try {
    // Replace with duplicates -> deduplicated preserving first-seen order
    const r1 = await patchScene(f, "scene-2", {
      expected_revision: 0,
      reference_asset_ids: [a2, a1, a2],
    });
    assert.equal(r1.status, 200);
    assert.deepEqual(r1.json.changed_fields, ["reference_asset_ids"]);
    assert.deepEqual(r1.json.nodes_to_retry, ["start", "end", "video"]);
    const state1 = (r1.json.project as Record<string, unknown>).state as Record<string, unknown>;
    const plan1 = ((state1.scenes as Array<Record<string, unknown>>)[1]!.plan as Record<string, unknown>);
    assert.deepEqual(plan1.referenceAssetIds, [a2, a1]);
    const edges1 = state1.deskReferenceEdges as Array<Record<string, unknown>>;
    assert.deepEqual(
      edges1.filter((e) => e.to === "video_1").map((e) => ({ assetId: e.assetId, position: e.position })),
      [
        { assetId: a2, position: 1 },
        { assetId: a1, position: 2 },
      ],
    );
    // Scene 1 and Scene 3 deskReferenceEdges preserved
    assert.equal(edges1.filter((e) => e.to === "video_0").length, 1);
    assert.equal(edges1.filter((e) => e.to === "video_2").length, 1);

    // No-op add (adding already-present ref) & no-op remove (absent UUID) -> no revision bump, no SSE
    const rNoop = await patchScene(f, "scene-2", {
      expected_revision: 1,
      add_reference_asset_ids: [a1],
      remove_reference_asset_ids: [randomUUID()],
    });
    assert.equal(rNoop.status, 200);
    assert.deepEqual(rNoop.json.changed_fields, []);
    assert.deepEqual(rNoop.json.nodes_to_retry, []);
    assert.equal(rNoop.json.state_revision, 1);
    assert.equal(sseEvents.length, 1);

    // Exceeding maxRefs (2 for cinemaflow) -> 400 reference_asset_limit_exceeded
    const rLimit = await patchScene(f, "scene-2", {
      expected_revision: 1,
      add_reference_asset_ids: [a3],
    });
    assert.equal(rLimit.status, 400);
    assert.equal(rLimit.json.error, "reference_asset_limit_exceeded");

    // Remove a2 and add a3 in one request -> [a1, a3]
    const rSwap = await patchScene(f, "scene-2", {
      expected_revision: 1,
      remove_reference_asset_ids: [a2],
      add_reference_asset_ids: [a3, a3],
    });
    assert.equal(rSwap.status, 200);
    assert.equal(rSwap.json.state_revision, 2);
    const plan2 = (((rSwap.json.project as Record<string, unknown>).state as Record<string, unknown>)
      .scenes as Array<Record<string, unknown>>)[1]!.plan as Record<string, unknown>;
    assert.deepEqual(plan2.referenceAssetIds, [a1, a3]);

    // Clear via clear_references: true
    const rClear = await patchScene(f, "scene-2", {
      expected_revision: 2,
      clear_references: true,
    });
    assert.equal(rClear.status, 200);
    assert.equal(rClear.json.state_revision, 3);
    const state3 = (rClear.json.project as Record<string, unknown>).state as Record<string, unknown>;
    assert.deepEqual(
      ((state3.scenes as Array<Record<string, unknown>>)[1]!.plan as Record<string, unknown>).referenceAssetIds,
      [],
    );
    assert.equal((state3.deskReferenceEdges as Array<Record<string, unknown>>).filter((e) => e.to === "video_1").length, 0);

    // Clear via reference_asset_ids: [] when already empty -> no-op
    const rClearNoop = await patchScene(f, "scene-2", {
      expected_revision: 3,
      reference_asset_ids: [],
    });
    assert.equal(rClearNoop.status, 200);
    assert.deepEqual(rClearNoop.json.changed_fields, []);
    assert.equal(rClearNoop.json.state_revision, 3);

    // clear_references: false alone -> 400 empty_scene_revision
    const rFalseAlone = await patchScene(f, "scene-2", {
      expected_revision: 3,
      clear_references: false,
    });
    assert.equal(rFalseAlone.status, 400);
    assert.equal(rFalseAlone.json.error, "empty_scene_revision");

    // Conflicting reference combinations -> 400 conflicting_reference_operations
    for (const badBody of [
      { expected_revision: 3, reference_asset_ids: [a1], clear_references: true },
      { expected_revision: 3, reference_asset_ids: [a1], add_reference_asset_ids: [a2] },
      { expected_revision: 3, reference_asset_ids: [a1], remove_reference_asset_ids: [a2] },
      { expected_revision: 3, clear_references: true, add_reference_asset_ids: [a1] },
      { expected_revision: 3, clear_references: true, remove_reference_asset_ids: [a1] },
      { expected_revision: 3, add_reference_asset_ids: [a1], remove_reference_asset_ids: [a1] },
    ]) {
      const rConflict = await patchScene(f, "scene-2", badBody);
      assert.equal(rConflict.status, 400);
      assert.equal(rConflict.json.error, "conflicting_reference_operations");
    }
  } finally {
    off();
  }
});

test("ingredients tool accepts up to 5 refs and sets nodes_to_retry to ['video']", async () => {
  const f = seedFixture({ toolId: "ingredients", refCount: 5 });
  const r = await patchScene(f, "scene-2", {
    expected_revision: 0,
    reference_asset_ids: f.refAssets,
  });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.changed_fields, ["reference_asset_ids"]);
  assert.deepEqual(r.json.nodes_to_retry, ["video"]);
});

test("cross-scene output asset in same project accepted; foreign-project asset rejected", async () => {
  const f = seedFixture();

  // Confirm scene-1's output asset is not yet in relay_desk_assets before revise
  const beforeRow = db.prepare(
    "SELECT id FROM relay_desk_assets WHERE project_id = ? AND file_id = ?",
  ).get(f.projectId, f.scene1UnregisteredFileId) as { id: string } | undefined;
  assert.equal(beforeRow, undefined);

  // Trigger enrich via GET or directly by pre-computing?Wait: read project once or let's attach/discover:
  // Wait: in real usage a caller reads GET /projects/:id or knows the asset_id after scene-1 output.
  // Verify that even if state_json has unregistered output and we look up its deterministic/registered ID
  // after enrichStateNodeAssetIds (or via GET /projects/:id), revise accepts it AND even without a prior GET,
  // if we know the registered asset_id (let's verify by running GET first OR pre-registering).
  // Actually let's test BOTH: first register scene-1 output via attachDeskAsset? No, test enrichStateNodeAssetIds
  // inside reviseDeskStudioScene directly! To know the asset_id without calling GET first, we check after revise
  // or attach? Wait: attachDeskAsset generates a random UUID, so let's call GET /projects/:id once? No — GET calls
  // rowToProjectRecord which calls enrichStateNodeAssetIds and registers it! To prove reviseDeskStudioScene ITSELF
  // registers unregistered output assets, let's check: if we haven't called GET yet, what UUID would the caller pass?
  // A caller only learns asset_id from GET /projects/:id or job results! What if another job already set result_asset_ids_json
  // OR GET returned it, OR state_json was written by Cinema Manager and the caller passed the asset_id from relay_desk_assets?
  // Wait: if state.scenes[0].startFrame.selected had file_path without relay_desk_assets row, revise calling enrichStateNodeAssetIds
  // creates the row inside revise; if GET was called earlier, the row already exists. Let's test via GET -> get asset_id -> delete row from relay_desk_assets? No, if deleted, a new UUID is generated on re-insert!
  // So let's call GET /projects/:id to obtain scene-1's startFrame.selected.asset_id, and also verify foreign asset rejection!
  const getRes = await fetch(`${baseUrl}/projects/${f.projectId}`, {
    headers: { Authorization: `Bearer ${f.token}` },
  });
  assert.equal(getRes.status, 200);
  const getJson = (await getRes.json()) as {
    project: { state: { scenes: Array<{ startFrame: { selected: { asset_id: string } } }> } };
  };
  const scene1OutputAssetId = getJson.project.state.scenes[0]!.startFrame.selected.asset_id;
  assert.ok(scene1OutputAssetId);

  const okRes = await patchScene(f, "scene-2", {
    expected_revision: 0,
    reference_asset_ids: [scene1OutputAssetId],
  });
  assert.equal(okRes.status, 200);
  const state = (okRes.json.project as Record<string, unknown>).state as Record<string, unknown>;
  const edge = (state.deskReferenceEdges as Array<Record<string, unknown>>).find((e) => e.to === "video_1");
  assert.deepEqual(edge, {
    assetId: scene1OutputAssetId,
    from: "start_0",
    to: "video_1",
    position: 1,
  });

  // Foreign-project asset must be rejected with 404 asset_not_found
  const foreignRes = await patchScene(f, "scene-2", {
    expected_revision: 1,
    reference_asset_ids: [f.foreignAssetId],
  });
  assert.equal(foreignRes.status, 404);
  assert.equal(foreignRes.json.error, "asset_not_found");
});

test("validation errors: duration_seconds, prompts, unknown scene, stale revision, invalid asset id", async () => {
  const f = seedFixture();

  for (const badDur of [3, 11, 5.5, "6", null]) {
    const res = await patchScene(f, "scene-2", { expected_revision: 0, duration_seconds: badDur });
    assert.equal(res.status, 400);
    assert.equal(res.json.error, "invalid_duration_seconds");
  }

  for (const badPrompt of ["", "   ", 123, "x".repeat(6001)]) {
    const res = await patchScene(f, "scene-2", { expected_revision: 0, start_prompt: badPrompt });
    assert.equal(res.status, 400);
    assert.equal(res.json.error, "invalid_scene_text");
  }

  const badSceneId = await patchScene(f, "bad$scene", { expected_revision: 0, start_prompt: "ok" });
  assert.equal(badSceneId.status, 400);
  assert.equal(badSceneId.json.error, "invalid_scene_id");

  const missingScene = await patchScene(f, "scene-99", { expected_revision: 0, start_prompt: "ok" });
  assert.equal(missingScene.status, 404);
  assert.equal(missingScene.json.error, "scene_not_found");

  const staleRev = await patchScene(f, "scene-2", { expected_revision: 42, start_prompt: "ok" });
  assert.equal(staleRev.status, 409);
  assert.equal(staleRev.json.error, "revision_conflict");
  assert.deepEqual(staleRev.json.details, { expected_revision: 42, current_revision: 0 });

  const badAsset = await patchScene(f, "scene-2", {
    expected_revision: 0,
    reference_asset_ids: ["not-a-uuid"],
  });
  assert.equal(badAsset.status, 400);
  assert.equal(badAsset.json.error, "invalid_asset_id");
});

test("concurrent revise requests: exactly 1 succeeds and loser gets 409 revision_conflict", async () => {
  const f = seedFixture();
  const [resA, resB] = await Promise.all([
    patchScene(f, "scene-2", { expected_revision: 0, start_prompt: "Winner A" }),
    patchScene(f, "scene-2", { expected_revision: 0, start_prompt: "Winner B" }),
  ]);

  const statuses = [resA.status, resB.status].sort((a, b) => a - b);
  assert.deepEqual(statuses, [200, 409]);
  const loser = resA.status === 409 ? resA : resB;
  assert.equal(loser.json.error, "revision_conflict");
  assert.deepEqual(loser.json.details, { expected_revision: 0, current_revision: 1 });
});

test("scene_busy blocks only target scene active job, not unrelated scene jobs; production_busy blocks when manager active", async () => {
  const f = seedFixture();
  const now = new Date().toISOString();

  // Active job on scene-1 (index 0) must NOT block revising scene-2 (index 1)
  const scene1JobId = randomUUID();
  db.prepare(
    `INSERT INTO relay_tool_generation_jobs (
       id, project_id, owner_id, scene_index, scene_id, node_type, kind,
       expected_count, status, results_json, jobs_meta_json, result_asset_ids_json,
       created_at, updated_at
     ) VALUES (?, ?, ?, 0, 'scene-1', 'start', 'image', 1, 'running', '[]', '[]', '[]', ?, ?)`,
  ).run(scene1JobId, f.projectId, f.ownerId, now, now);

  const allowOtherScene = await patchScene(f, "scene-2", {
    expected_revision: 0,
    video_prompt: "Allowed while scene-1 busy",
  });
  assert.equal(allowOtherScene.status, 200);
  assert.equal(allowOtherScene.json.state_revision, 1);

  // Active job on scene-2 (index 1) MUST block revising scene-2 with 409 scene_busy
  const scene2JobId = randomUUID();
  db.prepare(
    `INSERT INTO relay_tool_generation_jobs (
       id, project_id, owner_id, scene_index, scene_id, node_type, kind,
       expected_count, status, results_json, jobs_meta_json, result_asset_ids_json,
       created_at, updated_at
     ) VALUES (?, ?, ?, 1, 'scene-2', 'video', 'video', 1, 'queued', '[]', '[]', '[]', ?, ?)`,
  ).run(scene2JobId, f.projectId, f.ownerId, now, now);

  const blockedTarget = await patchScene(f, "scene-2", {
    expected_revision: 1,
    video_prompt: "Blocked by target job",
  });
  assert.equal(blockedTarget.status, 409);
  assert.equal(blockedTarget.json.error, "scene_busy");

  // Clean up scene-2 job, then verify cinemaManagerHoldsProduction -> 409 production_busy
  db.prepare("UPDATE relay_tool_generation_jobs SET status = 'done' WHERE id = ?").run(scene2JobId);
  configureCinemaManager(f.projectId, f.ownerId, true);
  db.prepare(
    "UPDATE relay_cinema_managers SET status = 'running' WHERE project_id = ?",
  ).run(f.projectId);

  const blockedManager = await patchScene(f, "scene-2", {
    expected_revision: 1,
    video_prompt: "Blocked by manager",
  });
  assert.equal(blockedManager.status, 409);
  assert.equal(blockedManager.json.error, "production_busy");
});
