import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import express from "express";

const sessionRoot = path.resolve(import.meta.dirname, "../../.scratch/mode-handoff-test");
await fs.mkdir(sessionRoot, { recursive: true });
const testRoot = await fs.mkdtemp(path.join(sessionRoot, "run-"));
process.env.RELAY_ENABLE_LEGACY_HELPER = "true";
process.env.RELAY_DB_PATH = path.join(testRoot, "relay.db");
process.env.RELAY_OWNER_ID = randomUUID();
process.env.FREEZE_SUBMIT = "false";
process.env.RELAY_SIGNING_SECRET = "isolated-mode-handoff-fixture";

const { db, dbPath, initSchema } = await import("../src/db.js");
const { mountDeskStudio } = await import("../src/deskStudio.js");
const {
  handleDeskError,
  requireDeskCredential,
  requireDeskProject,
  requireDeskProjectCreate,
} = await import("../src/deskAuth.js");
const { mountTools } = await import("../src/tools.js");
const { mountCinemaManagers, cinemaManagerInfo, stopCinemaManagers, waitForIdleCinemaManagersForTest } =
  await import("../src/cinemaManager.js");
const { sha256Hex } = await import("../src/relay/crypto.js");
const { saveGatewayFile } = await import("../src/files.js");
const { relayEvents } = await import("../src/events.js");
const { ensureStudioWorkspace } = await import("../src/studioWorkspace.js");

assert.equal(dbPath, process.env.RELAY_DB_PATH);

test("Manual <-> Desk <-> OpenAI mode handoff preserves state/jobs, blocks stale mode, and prevents duplicate jobs", async () => {
  const ownerId = process.env.RELAY_OWNER_ID!;
  const ownerEmail = `${ownerId}@test.invalid`;
  const now = new Date().toISOString();

  db.prepare("INSERT INTO owner_users (id, email, password_hash, role) VALUES (?, ?, 'unused', 'admin')")
    .run(ownerId, ownerEmail);
  const ownerToken = `owner-${randomBytes(24).toString("hex")}`;
  db.prepare(
    "INSERT INTO owner_sessions (id, user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?)",
  ).run(randomUUID(), ownerId, sha256Hex(ownerToken), new Date(Date.now() + 3600_000).toISOString(), now);

  const deskCredId = randomUUID();
  const deskToken = `sk-desk-${randomBytes(32).toString("base64url")}`;
  db.prepare(
    "INSERT INTO relay_desk_credentials (id, owner_id, issued_by, name, token_hash, can_create_projects, created_at) VALUES (?, ?, ?, 'desk-op', ?, 1, ?)",
  ).run(deskCredId, ownerId, ownerId, sha256Hex(deskToken), now);

  const agentId = randomUUID();
  const upstream = http.createServer(async (req, res) => {
    for await (const chunk of req) void chunk;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        choices: [
          {
            message: {
              content: JSON.stringify({
                approved: true,
                score: 92,
                reason: "ok",
              }),
            },
          },
        ],
      }),
    );
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const upstreamPort = (upstream.address() as { port: number }).port;

  db.prepare(
    "INSERT INTO relay_agents_openai (id, owner_id, name, base_url, model, api_key) VALUES (?, ?, 'gpt-director', ?, 'gpt-4o', 'unused')",
  ).run(agentId, ownerId, `http://127.0.0.1:${upstreamPort}/v1`);

  const muse1 = randomUUID();
  const muse2 = randomUUID();
  for (const [idx, recipient] of [muse1, muse2].entries()) {
    db.prepare(
      "INSERT INTO relay_muses (id, owner_id, recipient, name, token_hash, setup_done, cap_image, cap_video, last_claim_at) VALUES (?, ?, ?, ?, ?, 1, 1, 1, ?)",
    ).run(randomUUID(), ownerId, recipient, `muse-${idx + 1}`, sha256Hex(`secret-${idx}`), now);
    const usageId = randomUUID();
    db.prepare(
      "INSERT INTO relay_messages (id, owner_id, recipient, action, params, status, nonce, expires_at, expires_at_unix, signature, created_at) VALUES (?, ?, ?, 'command', '{\"command\":\"usage\"}', 'done', ?, ?, ?, '', ?)",
    ).run(usageId, ownerId, recipient, randomUUID(), now, Math.floor(Date.now() / 1000), now);
    db.prepare(
      "INSERT INTO relay_results (id, message_id, owner_id, status, output, created_at) VALUES (?, ?, ?, 'done', '{\"weekly_remaining_percent\":100}', ?)",
    ).run(randomUUID(), usageId, ownerId, now);
  }

  const app = express();
  const deskRouter = express.Router();
  deskRouter.use(requireDeskCredential);
  deskRouter.post("/projects", requireDeskProjectCreate);
  deskRouter.use("/projects/:id", requireDeskProject);
  deskRouter.use(express.json());
  mountDeskStudio(deskRouter);
  deskRouter.use(handleDeskError);
  app.use("/api/desk/v1", deskRouter);
  mountTools(app);
  mountCinemaManagers(app);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  const deskReq = async (route: string, method: string, body?: unknown) => {
    const res = await fetch(`${baseUrl}/api/desk/v1${route}`, {
      method,
      headers: {
        authorization: `Bearer ${deskToken}`,
        "content-type": "application/json",
        "idempotency-key": randomUUID(),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };

  const ownerReq = async (route: string, method: string, body?: unknown) => {
    const res = await fetch(`${baseUrl}${route}`, {
      method,
      headers: {
        authorization: `Bearer ${ownerToken}`,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };

  let projectId = "";
  try {
    // 1. Create project in Desk mode with storyboard + approved asset
    const created = await deskReq("/projects", "POST", {
      name: "Handoff Project",
      orchestrator: "desk",
      openai_agent_id: agentId,
      muse_recipients: [muse1, muse2],
    });
    assert.equal(created.status, 201);
    projectId = created.body.project.id as string;
    await ensureStudioWorkspace(projectId, ownerId);

    const saved = await deskReq(`/projects/${projectId}/storyboard`, "PUT", {
      expected_revision: created.body.project.state_revision,
      topic: "Handoff Story",
      scenes: [
        {
          id: "scene_1",
          title: "Scene 1",
          startPrompt: "A glowing workshop",
          endPrompt: "A finished lantern",
          videoPrompt: "Slow pan across the lantern",
        },
      ],
    });
    assert.equal(saved.status, 200);

    // Approve a start frame on scene_1 in state_json (simulating an already-approved resource)
    const refFile = saveGatewayFile({
      ownerId,
      uploaderKind: "owner",
      buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"),
      filename: "approved-start.png",
      mimeType: "image/png",
    });
    const curProjRow = db
      .prepare("SELECT state_json FROM relay_tool_projects WHERE id = ?")
      .get(projectId) as { state_json: string };
    const curState = JSON.parse(curProjRow.state_json);
    curState.scenes[0].startFrame = {
      ...(curState.scenes[0].startFrame ?? {}),
      selected: { id: randomUUID(), file_path: refFile.gwPath, muse_name: "Upload" },
      candidates: [{ id: randomUUID(), file_path: refFile.gwPath, muse_name: "Upload" }],
    };
    db.prepare("UPDATE relay_tool_projects SET state_json = ?, state_revision = state_revision + 1 WHERE id = ?")
      .run(JSON.stringify(curState), projectId);

    // Desk enqueues a job on scene_1 endFrame (leaves it running)
    const deskJobRes = await deskReq(`/projects/${projectId}/jobs`, "POST", {
      scene_id: "scene_1",
      kind: "image",
      node_type: "end",
      count: 1,
    });
    assert.equal(deskJobRes.status, 202);
    const deskJobId = deskJobRes.body.job_id as string;
    await new Promise((r) => setTimeout(r, 30));

    // In Desk mode, Manual generation is blocked
    const blockedManualInDesk = await ownerReq(`/api/tools/projects/${projectId}/generate`, "POST", {
      kind: "image",
      target: { scene_index: 0, node_type: "end" },
      prompt: "dup",
      aspect_ratio: "9:16",
    });
    assert.equal(blockedManualInDesk.status, 409);
    assert.equal(blockedManualInDesk.body.error, "desk_controls_production");

    // 2. Switch Desk -> Manual while Desk job is still running
    const toManual = await ownerReq(`/api/tools/projects/${projectId}`, "PATCH", {
      orchestrator: "cinema_manager",
      llm_managed: false,
    });
    assert.equal(toManual.status, 200);
    assert.equal(toManual.body.project.orchestrator, "cinema_manager");
    assert.equal(toManual.body.project.manager.enabled, 0);

    // Verify storyboard, approved startFrame, and running Desk job are preserved
    const afterManual = await ownerReq(`/api/tools/projects/${projectId}`, "GET");
    assert.equal(afterManual.body.project.state.scenes.length, 1);
    assert.equal(afterManual.body.project.state.scenes[0].startFrame.selected.file_path, refFile.gwPath);
    assert.equal(afterManual.body.active_jobs.length, 1);
    assert.equal(afterManual.body.active_jobs[0].id, deskJobId);

    // Old Desk commands are blocked in Manual mode
    const blockedDeskJob = await deskReq(`/projects/${projectId}/jobs`, "POST", {
      scene_id: "scene_1",
      kind: "image",
      node_type: "end",
      count: 1,
    });
    assert.equal(blockedDeskJob.status, 409);
    assert.equal(blockedDeskJob.body.error, "cinema_manager_controls_production");

    const blockedDeskApprove = await deskReq(`/projects/${projectId}/approve`, "POST", {
      target_key: "0:startFrame",
      file_path: refFile.gwPath,
    });
    assert.equal(blockedDeskApprove.status, 409);
    assert.equal(blockedDeskApprove.body.error, "cinema_manager_controls_production");

    // Manual cannot create a duplicate job on endFrame while Desk job is running
    const blockedManualDup = await ownerReq(`/api/tools/projects/${projectId}/generate`, "POST", {
      kind: "image",
      target: { scene_index: 0, node_type: "end" },
      prompt: "dup",
      aspect_ratio: "9:16",
    });
    assert.equal(blockedManualDup.status, 409);
    assert.equal(blockedManualDup.body.error, "scene_job_active");

    // 3. Switch Manual -> OpenAI while the Desk job is STILL running
    const toOpenAi = await ownerReq(`/api/tools/projects/${projectId}`, "PATCH", {
      orchestrator: "cinema_manager",
      llm_managed: true,
    });
    assert.equal(toOpenAi.status, 200);
    assert.equal(toOpenAi.body.project.manager.enabled, 1);

    const startedMgr = await ownerReq(`/api/tools/projects/${projectId}/manager`, "POST", {
      action: "start",
    });
    assert.equal(startedMgr.status, 200);
    assert.equal(startedMgr.body.manager.status, "running");

    await new Promise((r) => setTimeout(r, 50));

    // Verify Cinema Manager did NOT dispatch a duplicate job for 0:endFrame
    const mgrState = cinemaManagerInfo(projectId)!;
    const mgrProgress = JSON.parse(mgrState.progress_json) as { jobs: Record<string, { scene: number; node: string }> };
    const endFrameJobs = Object.values(mgrProgress.jobs).filter((j) => j.scene === 0 && j.node === "endFrame");
    assert.equal(endFrameJobs.length, 0);

    // 4. Switch OpenAI -> Desk while OpenAI is running (simulate an active OpenAI job in progress.jobs)
    const openaiJobId = randomUUID();
    const msgNow = new Date().toISOString();
    db.prepare(
      "INSERT INTO relay_messages (id, owner_id, recipient, action, params, status, nonce, expires_at, expires_at_unix, signature, created_at) VALUES (?, ?, ?, 'image', '{}', 'processing', ?, ?, ?, '', ?)",
    ).run(openaiJobId, ownerId, muse2, randomUUID(), msgNow, Math.floor(Date.now() / 1000) + 600, msgNow);
    const curProgress = JSON.parse(cinemaManagerInfo(projectId)!.progress_json);
    curProgress.jobs[openaiJobId] = {
      id: openaiJobId,
      scene: 0,
      node: "startFrame",
      kind: "image",
      recipient: muse2,
      museName: "muse-2",
      prompt: "test",
      refs: [],
      startedAt: Date.now(),
    };
    db.prepare("UPDATE relay_cinema_managers SET progress_json = ? WHERE project_id = ?")
      .run(JSON.stringify(curProgress), projectId);

    const toDesk = await ownerReq(`/api/tools/projects/${projectId}`, "PATCH", {
      orchestrator: "desk",
    });
    assert.equal(toDesk.status, 200);
    assert.equal(toDesk.body.project.orchestrator, "desk");
    assert.equal(cinemaManagerInfo(projectId)?.enabled, 0);
    assert.notEqual(cinemaManagerInfo(projectId)?.status, "running");

    // Desk cannot create duplicate job on 0:startFrame while OpenAI job is still processing
    const blockedDeskDupOnOpenAi = await deskReq(`/projects/${projectId}/jobs`, "POST", {
      scene_id: "scene_1",
      kind: "image",
      node_type: "start",
      count: 1,
    });
    assert.equal(blockedDeskDupOnOpenAi.status, 409);
    assert.equal(blockedDeskDupOnOpenAi.body.error, "scene_job_active");

    // When the in-flight OpenAI job completes in Desk/Manual mode, it harvests into state_json!
    const harvestedFile = saveGatewayFile({
      ownerId,
      uploaderKind: "owner",
      buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"),
      filename: "openai-harvested.png",
      mimeType: "image/png",
    });
    db.prepare("UPDATE relay_messages SET status = 'done' WHERE id = ?").run(openaiJobId);
    db.prepare(
      "INSERT INTO relay_results (id, message_id, owner_id, status, output, created_at) VALUES (?, ?, ?, 'done', ?, ?)",
    ).run(randomUUID(), openaiJobId, ownerId, JSON.stringify({ file_paths: [harvestedFile.gwPath] }), new Date().toISOString());

    const afterHarvest = await ownerReq(`/api/tools/projects/${projectId}`, "GET");
    const candidates = afterHarvest.body.project.state.scenes[0].startFrame.candidates as Array<{ file_path: string }>;
    assert.ok(candidates.some((c) => c.file_path === harvestedFile.gwPath));

    // 4b. Desk -> OpenAI direct switch via PATCH (orchestrator: cinema_manager, llm_managed: true)
    const deskToOpenAi = await ownerReq(`/api/tools/projects/${projectId}`, "PATCH", {
      orchestrator: "cinema_manager",
      llm_managed: true,
    });
    assert.equal(deskToOpenAi.status, 200);
    assert.equal(deskToOpenAi.body.project.orchestrator, "cinema_manager");
    assert.equal(cinemaManagerInfo(projectId)?.enabled, 1);

    // Desk /jobs is blocked in OpenAI mode; storyboard/assets remain intact
    const blockedDeskInOpenAi = await deskReq(`/projects/${projectId}/jobs`, "POST", {
      scene_id: "scene_1",
      kind: "image",
      node_type: "start",
      count: 1,
    });
    assert.equal(blockedDeskInOpenAi.status, 409);
    assert.equal(blockedDeskInOpenAi.body.error, "cinema_manager_controls_production");

    // 4c. OpenAI -> Manual direct switch via PATCH (orchestrator: cinema_manager, llm_managed: false)
    const openAiToManual = await ownerReq(`/api/tools/projects/${projectId}`, "PATCH", {
      orchestrator: "cinema_manager",
      llm_managed: false,
    });
    assert.equal(openAiToManual.status, 200);
    assert.equal(openAiToManual.body.project.orchestrator, "cinema_manager");
    assert.equal(cinemaManagerInfo(projectId)?.enabled, 0);

    // 4d. Manual -> Desk direct switch via PATCH (orchestrator: desk, llm_managed: false)
    const manualToDesk = await ownerReq(`/api/tools/projects/${projectId}`, "PATCH", {
      orchestrator: "desk",
      llm_managed: false,
    });
    assert.equal(manualToDesk.status, 200);
    assert.equal(manualToDesk.body.project.orchestrator, "desk");
    assert.equal(cinemaManagerInfo(projectId)?.enabled, 0);

    // Manual /generate is blocked again in Desk mode, and harvested + approved assets are preserved
    const blockedManualAgain = await ownerReq(`/api/tools/projects/${projectId}/generate`, "POST", {
      target: { scene_index: 0, node_type: "start" },
      count: 1,
    });
    assert.equal(blockedManualAgain.status, 409);
    assert.equal(blockedManualAgain.body.error, "desk_controls_production");
    const finalSnap = await ownerReq(`/api/tools/projects/${projectId}`, "GET");
    assert.equal(finalSnap.body.project.state.scenes[0].plan.startPrompt, "A glowing workshop");
    assert.ok(
      (finalSnap.body.project.state.scenes[0].startFrame.candidates as Array<{ file_path: string }>).some(
        (c) => c.file_path === harvestedFile.gwPath,
      ),
    );

    // 5. Verify idempotent migration invariant
    db.prepare("UPDATE relay_cinema_managers SET enabled = 1, status = 'running' WHERE project_id = ?").run(projectId);
    initSchema(db);
    assert.equal(cinemaManagerInfo(projectId)?.enabled, 0);
    assert.equal(cinemaManagerInfo(projectId)?.status, "paused");
  } finally {
    if (projectId) {
      await ownerReq(`/api/tools/projects/${projectId}/jobs/cancel-all`, "POST", {}).catch(() => {});
    }
    relayEvents.emitRelayShutdown();
    stopCinemaManagers();
    await waitForIdleCinemaManagersForTest(undefined);
    server.closeAllConnections?.();
    upstream.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    db.close();
  }
});
