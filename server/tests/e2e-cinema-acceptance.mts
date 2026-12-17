import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import express from "express";
import { db, initSchema } from "../src/db.js";
import { env } from "../src/env.js";
import { mountDeskStudio } from "../src/deskStudio.js";
import { mountDeskResources } from "../src/deskResources.js";
import { mountCinemaManagers, startCinemaManager, waitForIdleCinemaManagersForTest } from "../src/cinemaManager.js";
import { mountRelayRoutes } from "../src/relay/routes.js";
import { deskCapabilities, handleDeskError, requireDeskCredential, requireDeskProject, requireDeskProjectCreate } from "../src/deskAuth.js";
import { sha256Hex } from "../src/relay/crypto.js";
import { saveGatewayFile } from "../src/files.js";

initSchema(db);

const CLI_PATH = "/mnt/d/AI/muse-relay-agent/dist/cli.js";

function createTestApp() {
  const app = express();
  const deskRouter = express.Router();
  deskRouter.use(requireDeskCredential);
  deskRouter.get("/capabilities", deskCapabilities);
  deskRouter.post("/projects", requireDeskProjectCreate);
  deskRouter.use("/projects/:id", requireDeskProject);
  deskRouter.use(express.json({ limit: "2mb" }));
  mountDeskStudio(deskRouter);
  mountDeskResources(deskRouter);
  deskRouter.use(handleDeskError);
  app.use("/api/desk/v1", deskRouter);
  mountRelayRoutes(app);
  mountCinemaManagers(app);
  return app;
}

function seedOwnerSession(ownerId: string) {
  const sessionToken = `sk-desk-${randomBytes(32).toString("base64url")}`;
  const ownerToken = `own-${randomBytes(32).toString("base64url")}`;
  const nowIso = new Date().toISOString();
  const expIso = new Date(Date.now() + 3600_000).toISOString();
  db.prepare(
    `INSERT OR IGNORE INTO owner_users (id, email, password_hash, role, created_at)
     VALUES (?, ?, 'x', 'admin', ?)`,
  ).run(ownerId, `${ownerId}@test.local`, nowIso);
  db.prepare(
    `INSERT INTO owner_sessions (id, user_id, token_hash, created_at, expires_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(randomUUID(), ownerId, sha256Hex(ownerToken), nowIso, expIso, nowIso);
  const credId = `cred-${ownerId}-${randomUUID()}`;
  db.prepare(
    `INSERT OR IGNORE INTO relay_desk_credentials (id, owner_id, issued_by, name, token_hash, can_create_projects, created_at)
     VALUES (?, ?, ?, 'test-cred', ?, 1, ?)`,
  ).run(credId, ownerId, ownerId, sha256Hex(sessionToken), nowIso);
  const agentId = randomUUID();
  db.prepare(
    `INSERT OR IGNORE INTO relay_agents_openai (id, owner_id, name, base_url, model, api_key, wire_api, modality, created_at)
     VALUES (?, ?, 'test-agent', 'https://api.openai.com/v1', 'gpt-4o', 'test-key', 'chat_completions', 'chat', ?)`,
  ).run(agentId, ownerId, nowIso);
  db.prepare(`DELETE FROM relay_muses WHERE owner_id = ? AND name LIKE 'test-muse-%'`).run(ownerId);
  const controllerMuseId = randomUUID();
  db.prepare(
    `INSERT OR IGNORE INTO relay_muses (id, owner_id, recipient, name, setup_done, cap_chat, token_hash, created_at)
     VALUES (?, ?, ?, ?, 1, 1, ?, ?)`,
  ).run(randomUUID(), ownerId, controllerMuseId, `test-muse-ctrl-${controllerMuseId.slice(0, 8)}`, sha256Hex(`tok-${controllerMuseId}`), nowIso);
  const workerMuseId = randomUUID();
  db.prepare(
    `INSERT OR IGNORE INTO relay_muses (id, owner_id, recipient, name, setup_done, cap_image, cap_video, token_hash, created_at)
     VALUES (?, ?, ?, ?, 1, 1, 1, ?, ?)`,
  ).run(randomUUID(), ownerId, workerMuseId, `test-muse-worker-${workerMuseId.slice(0, 8)}`, sha256Hex(`tok-${workerMuseId}`), nowIso);
  const usageMsgId = randomUUID();
  db.prepare(
    `INSERT INTO relay_messages (id, owner_id, recipient, action, params, nonce, signature, status, created_at, expires_at, expires_at_unix, completed_at)
     VALUES (?, ?, ?, 'command', '{"command":"usage"}', ?, '', 'done', ?, ?, ?, ?)`,
  ).run(usageMsgId, ownerId, workerMuseId, randomUUID(), nowIso, new Date(Date.now() + 3600_000).toISOString(), Math.floor(Date.now() / 1000) + 3600, nowIso);
  db.prepare(
    `INSERT INTO relay_results (id, message_id, owner_id, status, output, created_at)
     VALUES (?, ?, ?, 'done', '{"weekly_remaining_percent":100}', ?)`,
  ).run(randomUUID(), usageMsgId, ownerId, nowIso);
  return { sessionToken, ownerToken, credId, agentId, controllerMuseId, workerMuseId };
}

async function httpJson(
  baseUrl: string,
  method: string,
  reqPath: string,
  token: string,
  body?: unknown,
): Promise<{ status: number; data: Record<string, unknown> }> {
  const res = await fetch(`${baseUrl}${reqPath}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      "idempotency-key": randomUUID(),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let data: Record<string, unknown> = {};
  try {
    data = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    data = { raw: text };
  }
  return { status: res.status, data };
}

async function runCli(args: string[], envVars: Record<string, string>) {
  const { stdout } = await execFileAsync("node", [CLI_PATH, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...envVars },
  });
  return JSON.parse(stdout) as Record<string, unknown>;
}

function logPauseReasonIfAny(projectId: string) {
  const row = db
    .prepare("SELECT * FROM relay_cinema_managers WHERE project_id = ?")
    .get(projectId) as Record<string, unknown> | undefined;
  if (row && row.status !== "running") {
    const reasons: string[] = [];
    if (typeof row.last_error === "string" && row.last_error) reasons.push(row.last_error);
    if (typeof row.progress_json === "string" && row.progress_json.includes("Tạm dừng sản xuất:")) {
      reasons.push(row.progress_json);
    }
    console.error(`[manager status=${String(row.status)}] project=${projectId} reasons=${JSON.stringify(reasons)}`);
  }
}

async function runMode(mode: "start_end" | "ingredients", baseUrl: string) {
  const ownerId = env.relayOwnerId || `e2e-${mode}-${randomUUID().slice(0, 8)}`;
  const { sessionToken, ownerToken, agentId, controllerMuseId, workerMuseId } = seedOwnerSession(ownerId);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `muse-e2e-${mode}-`));
  const cliEnv = {
    MUSE_RELAY_URL: baseUrl,
    MUSE_DESK_TOKEN: sessionToken,
  };

  try {
    // 1. Real CLI: init --orchestrator cinema_manager
    const initArgs = [
      "init",
      "--workspace",
      tmpDir,
      "--relay-url",
      baseUrl,
      "--title",
      `E2E ${mode}`,
      "--orchestrator",
      "cinema_manager",
      "--openai-agent-id",
      agentId,
      "--duration",
      "5",
      ...(mode === "start_end" ? ["--studio-type", "start_end_frames"] : []),
    ];
    const initRes = await runCli(initArgs, cliEnv);
    assert.equal(initRes.ok, true, `init failed: ${JSON.stringify(initRes)}`);
    const initProject = initRes.project as Record<string, unknown> | undefined;
    const projectId = String(initProject?.id ?? initRes.projectId ?? "");
    assert.ok(projectId, "projectId must be returned by init");
    if (mode === "ingredients") {
      const getInit = await httpJson(baseUrl, "GET", `/api/desk/v1/projects/${projectId}`, sessionToken);
      assert.equal(getInit.status, 200, `GET project after init failed: ${getInit.status}`);
      const initFetchedProject = getInit.data.project as Record<string, unknown> | undefined;
      assert.equal(
        initFetchedProject?.tool_id,
        "ingredients",
        `expected project.tool_id === "ingredients" by default after init, got ${String(initFetchedProject?.tool_id)}`,
      );
    }
    if (mode === "start_end") {
      const getInit = await httpJson(baseUrl, "GET", `/api/desk/v1/projects/${projectId}`, sessionToken);
      assert.equal(getInit.status, 200);
      const initFetchedProject = getInit.data.project as Record<string, unknown> | undefined;
      assert.equal(
        initFetchedProject?.tool_id,
        "cinemaflow",
        `expected explicit --studio-type start_end_frames -> tool_id === "cinemaflow", got ${String(initFetchedProject?.tool_id)}`,
      );
    }

    // 2. Real CLI: plan
    const scenesFile = path.join(tmpDir, "scenes.json");
    const scenesPayload =
      mode === "start_end"
        ? {
            mode: "start_end",
            referenceOrder: ["hero", "prop"],
            scenes: [
              {
                title: "Scene 1",
                startPrompt: "A hero standing at dawn",
                endPrompt: "A hero walking into the light",
                videoPrompt: "Slow dolly forward",
                duration: 5,
                duration_seconds: 5,
              },
            ],
          }
        : {
            mode: "ingredients",
            referenceOrder: ["hero", "prop", "env"],
            scenes: [
              {
                title: "Scene 1",
                videoPrompt: "Hero holds prop in env",
                ingredients: ["hero", "prop", "env"],
                duration: 5,
                duration_seconds: 5,
              },
            ],
          };
    fs.writeFileSync(scenesFile, JSON.stringify(scenesPayload, null, 2));

    const planRes = await runCli(
      ["plan", "--workspace", tmpDir, "--relay-url", baseUrl, "--scenes-file", scenesFile, "--force"],
      cliEnv,
    );
    assert.equal(planRes.ok, true, `plan failed: ${JSON.stringify(planRes)}`);

    // 3. Real CLI: resume --sync-only
    const resumeRes = await runCli(
      ["resume", "--workspace", tmpDir, "--relay-url", baseUrl, "--sync-only"],
      cliEnv,
    );
    assert.equal(resumeRes.ok, true, `resume failed: ${JSON.stringify(resumeRes)}`);

    // Verify referenceOrder in project state
    const getBefore = await httpJson(baseUrl, "GET", `/api/desk/v1/projects/${projectId}`, sessionToken);
    assert.equal(getBefore.status, 200);
    const stateBefore = (getBefore.data.project as Record<string, unknown>).state as Record<string, unknown>;

    // Seed an active running cinema manager + initial job for 0:video
    const targetKey = "0:video";
    const jobBeforeId = `job-before-${randomUUID().slice(0, 8)}`;
    const nowIso = new Date().toISOString();
    let expectedRefFilePaths: string[] = [];
    if (Array.isArray(stateBefore.scenes) && stateBefore.scenes[0] && typeof stateBefore.scenes[0] === "object") {
      const s0 = stateBefore.scenes[0] as Record<string, unknown>;
      if (mode === "start_end") {
        const tinyPng = Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
          "base64",
        );
        const startGw = saveGatewayFile({ ownerId, uploaderKind: "owner", buffer: tinyPng, mimeType: "image/png", filename: "start-0.png" });
        const endGw = saveGatewayFile({ ownerId, uploaderKind: "owner", buffer: Buffer.concat([tinyPng, Buffer.from("\n")]), mimeType: "image/png", filename: "end-0.png" });
        s0.startFrame = { ...((s0.startFrame as Record<string, unknown>) ?? {}), selected: { file_path: startGw.gwPath }, candidates: [{ file_path: startGw.gwPath, approved: true }] };
        s0.endFrame = { ...((s0.endFrame as Record<string, unknown>) ?? {}), selected: { file_path: endGw.gwPath }, candidates: [{ file_path: endGw.gwPath, approved: true }] };
        expectedRefFilePaths = [startGw.gwPath, endGw.gwPath];
      }
      if (mode === "ingredients") {
        const tinyPng = Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
          "base64",
        );
        const ingredientAssets = ["hero", "prop", "env"].map((name) => {
          const gw = saveGatewayFile({ ownerId, uploaderKind: "owner", buffer: Buffer.concat([tinyPng, Buffer.from(name)]), mimeType: "image/png", filename: `${name}.png` });
          return {
            id: name,
            name,
            type: "character",
            prompt: `${name} reference`,
            selected: { file_path: gw.gwPath },
            candidates: [{ file_path: gw.gwPath, approved: true }],
          };
        });
        stateBefore.assets = ingredientAssets;
        s0.startFrame = {
          ...((s0.startFrame as Record<string, unknown>) ?? {}),
          selectedImages: ingredientAssets.map((a) => a.selected.file_path),
        };
        expectedRefFilePaths = ingredientAssets.map((a) => a.selected.file_path);
      }
      s0.video = {
        ...((s0.video as Record<string, unknown>) ?? {}),
        customVideoPrompt: "Hero walks into frame",
        file_path: "gw://clip-before.mp4",
        candidates: [{ file_path: "gw://clip-before.mp4", approved: true }],
      };
      db.prepare("UPDATE relay_tool_projects SET state_json = ?, updated_at = ? WHERE id = ?").run(
        JSON.stringify(stateBefore),
        nowIso,
        projectId,
      );
    }
    db.prepare(
      `INSERT OR IGNORE INTO relay_cinema_managers (project_id, owner_id, enabled, status, controller_recipient, progress_json, updated_at)
       VALUES (?, ?, 1, 'idle', ?, '{}', ?)`,
    ).run(projectId, ownerId, controllerMuseId, nowIso);
    db.prepare(
      `UPDATE relay_cinema_managers SET enabled = 1, status = 'idle', controller_recipient = ?, progress_json = ?, updated_at = ? WHERE project_id = ?`,
    ).run(
      controllerMuseId,
      JSON.stringify({
        epoch: 1,
        nodes: {
          ...(mode === "start_end"
            ? { "0:startFrame": { attempts: 1, status: "done" }, "0:endFrame": { attempts: 1, status: "done" } }
            : {}),
          [targetKey]: { attempts: 1 },
        },
        jobs: { [jobBeforeId]: { id: jobBeforeId, targetType: "scene_video", scene: 0, node: "video", recipient: workerMuseId, museName: "test-muse-worker", status: "completed", filePath: "gw://clip-before.mp4" } },
        pendingQa: {},
      }),
      nowIso,
      projectId,
    );

    // 4. Reject on Canvas (valid owner session, no 403)
    const rejectRes = await httpJson(
      baseUrl,
      "POST",
      `/api/tools/projects/${projectId}/manager/reject`,
      ownerToken,
      { target_key: targetKey, file_path: "gw://clip-before.mp4" },
    );
    assert.equal(rejectRes.status, 200, `reject failed: ${JSON.stringify(rejectRes.data)}`);

    // Bring isolated test worker & controller online before retry so cinemaManager can dispatch
    await fetch(`${baseUrl}/functions/v1/claim_message`, {
      method: "POST",
      headers: { "x-relay-token": `tok-${controllerMuseId}`, "content-type": "application/json" },
      body: JSON.stringify({ wait_seconds: 0 }),
    });
    const museToken = `tok-${workerMuseId}`;
    await fetch(`${baseUrl}/functions/v1/claim_message`, {
      method: "POST",
      headers: { "x-relay-token": museToken, "content-type": "application/json" },
      body: JSON.stringify({ wait_seconds: 0 }),
    });

    // 5. Real CLI: desk retry -> verify exactly 1 new job is created
    const preRetryMgr = db.prepare("SELECT enabled, status FROM relay_cinema_managers WHERE project_id = ?").get(projectId) as Record<string, unknown> | undefined;
    if (!preRetryMgr || !preRetryMgr.enabled || (preRetryMgr.status !== "running" && preRetryMgr.status !== "idle")) {
      console.error("[pre-retry mgr state]", JSON.stringify(preRetryMgr));
    }
    const sceneId = String((stateBefore.scenes as Array<{ id?: string }>)?.[0]?.id ?? "scene-1");
    let retryRes: Record<string, unknown>;
    try {
      retryRes = await runCli(
        ["retry", "--workspace", tmpDir, "--relay-url", baseUrl, "--scene", sceneId, "--node", "video", "--no-wait"],
        cliEnv,
      );
    } catch (err) {
      const row = db.prepare("SELECT status, last_error, progress_json FROM relay_cinema_managers WHERE project_id = ?").get(projectId) as Record<string, unknown> | undefined;
      console.error("[retry failed debug]", JSON.stringify(row));
      throw err;
    } finally {
      logPauseReasonIfAny(projectId);
    }
    assert.equal(retryRes.ok, true, `desk retry failed: ${JSON.stringify(retryRes)}`);

    const mgrAfterRow = db
      .prepare("SELECT progress_json FROM relay_cinema_managers WHERE project_id = ?")
      .get(projectId) as { progress_json?: string } | undefined;
    const progressAfter = mgrAfterRow?.progress_json ? JSON.parse(mgrAfterRow.progress_json) : {};
    const newJobIds = Object.keys(progressAfter.jobs ?? {}).filter((id) => id !== jobBeforeId);
    assert.equal(newJobIds.length, 1, `expected exactly 1 new job, got ${JSON.stringify(newJobIds)}`);
    const jobAfterId = newJobIds[0];

    // 6. Isolated test worker: claim job via Relay, upload real MP4, submit_result
    let claimData: {
      message?: { id: string; claim_id: string; action?: string; payload?: Record<string, unknown>; content?: string; reference_file_paths?: string[] };
    } = {};
    for (let attempt = 0; attempt < 5; attempt++) {
      const claimRes = await fetch(`${baseUrl}/functions/v1/claim_message`, {
        method: "POST",
        headers: { "x-relay-token": museToken, "content-type": "application/json" },
        body: JSON.stringify({ wait_seconds: 1 }),
      });
      assert.equal(claimRes.status, 200, `claim_message failed: ${claimRes.status}`);
      claimData = (await claimRes.json()) as typeof claimData;
      if (claimData.message?.action === "command") {
        await fetch(`${baseUrl}/functions/v1/submit_result`, {
          method: "POST",
          headers: { "x-relay-token": museToken, "content-type": "application/json" },
          body: JSON.stringify({
            message_id: claimData.message.id,
            claim_id: claimData.message.claim_id,
            status: "done",
            output: { text: JSON.stringify({ weekly_remaining_percent: 100 }) },
          }),
        });
        claimData = {};
        continue;
      }
      if (claimData.message?.id) break;
    }
    assert.ok(claimData.message?.id && claimData.message?.claim_id, `no message claimed: ${JSON.stringify(claimData)}, jobAfter=${JSON.stringify(progressAfter.jobs?.[jobAfterId])}, msgs=${JSON.stringify(db.prepare("SELECT * FROM relay_messages WHERE recipient = ?").all(workerMuseId))}`);
    assert.equal(claimData.message.id, jobAfterId, `worker claimed job ID mismatch: got ${claimData.message.id}, expected ${jobAfterId}`);

    // Assert reference order from reference_file_paths in the payload the worker received
    const claimedPayload = claimData.message.payload ?? (typeof claimData.message.content === "string" ? (() => { try { return JSON.parse(claimData.message.content); } catch { return {}; } })() : {});
    const workerRefFilePaths =
      (claimData.message as Record<string, unknown>).reference_file_paths ??
      ((claimData.message as Record<string, unknown>).params as Record<string, unknown> | undefined)?.reference_file_paths ??
      (claimedPayload as Record<string, unknown>)?.reference_file_paths;
    assert.deepEqual(
      workerRefFilePaths,
      expectedRefFilePaths,
      `worker payload reference_file_paths mismatch: got ${JSON.stringify(workerRefFilePaths)}, expected ${JSON.stringify(expectedRefFilePaths)}, message=${JSON.stringify(claimData.message)}`,
    );

    const workerClipPath = path.join(tmpDir, "worker-clip.mp4");
    execFileSync("ffmpeg", [
      "-y",
      "-f", "lavfi", "-i", "color=c=blue:s=320x240:r=24:d=5",
      "-f", "lavfi", "-i", "anullsrc=r=44100:cl=stereo",
      "-t", "5", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac",
      workerClipPath,
    ], { stdio: "ignore" });

    const uploadRes = await fetch(`${baseUrl}/functions/v1/upload`, {
      method: "POST",
      headers: {
        "x-relay-token": museToken,
        "x-message-id": claimData.message.id,
        "x-claim-id": claimData.message.claim_id,
        "x-file-name": "scene-01.mp4",
        "content-type": "video/mp4",
      },
      body: fs.readFileSync(workerClipPath),
    });
    assert.ok(uploadRes.ok, `upload failed: ${uploadRes.status}`);
    const uploadData = (await uploadRes.json()) as { file_path?: string; gw_path?: string };
    const gwPath = uploadData.gw_path ?? uploadData.file_path;
    assert.ok(gwPath, `upload did not return gw_path: ${JSON.stringify(uploadData)}`);

    const submitRes = await fetch(`${baseUrl}/functions/v1/submit_result`, {
      method: "POST",
      headers: { "x-relay-token": museToken, "content-type": "application/json" },
      body: JSON.stringify({
        message_id: claimData.message.id,
        claim_id: claimData.message.claim_id,
        status: "done",
        output: { file_paths: [gwPath], notes: "isolated test worker clip" },
      }),
    });
    assert.equal(submitRes.status, 200, `submit_result failed: ${submitRes.status}`);

    const relayResultImmediate = db
      .prepare("SELECT * FROM relay_results WHERE message_id = ?")
      .get(jobAfterId);
    const mgrImmediate = db
      .prepare("SELECT status, progress_json FROM relay_cinema_managers WHERE project_id = ?")
      .get(projectId) as { status?: string; progress_json?: string } | undefined;
    console.log(`[${mode}] immediately after submit_result:`, {
      jobAfterId,
      relayResult: relayResultImmediate,
      managerStatus: mgrImmediate?.status,
      managerProgress: mgrImmediate?.progress_json ? JSON.parse(mgrImmediate.progress_json) : null,
    });
    let idleDone = false;
    const qaVerdict = { approved: true, score: 90, reason: "approved by e2e QA" };
    let qaHandled = false;
    const ctrlToken = `tok-${controllerMuseId}`;
    const qaLoop = async () => {
      for (let i = 0; i < 30; i++) {
        const ctrlClaim = await fetch(`${baseUrl}/functions/v1/claim_message`, {
          method: "POST",
          headers: { "x-relay-token": ctrlToken, "content-type": "application/json" },
          body: JSON.stringify({ wait_seconds: 1 }),
        });
        if (ctrlClaim.status !== 200) break;
        const ctrlData = (await ctrlClaim.json()) as { message?: Record<string, unknown> & { id: string; claim_id: string } };
        if (!ctrlData.message?.id) {
          if (qaHandled || idleDone) break;
          continue;
        }
        const msgStr = JSON.stringify(ctrlData.message);
        const msgParams = (ctrlData.message.params as Record<string, unknown> | undefined) ?? {};
        const refPaths = (
          (ctrlData.message.reference_file_paths as string[] | undefined) ??
          (msgParams.reference_file_paths as string[] | undefined) ??
          []
        );
        const rawSignedUrls = ctrlData.message.reference_signed_urls;
        const signedUrlList: string[] = Array.isArray(rawSignedUrls)
          ? rawSignedUrls.map((u) => (typeof u === "string" ? u : String((u as Record<string, unknown>)?.url ?? (u as Record<string, unknown>)?.signed_url ?? ""))).filter(Boolean)
          : rawSignedUrls && typeof rawSignedUrls === "object"
            ? Object.values(rawSignedUrls as Record<string, string>)
            : [];
        let reviewStr = "";
        const reviewPath = refPaths.find((p) => p.includes("production-review.json"));
        const signedReviewUrl = signedUrlList.find((u) => u.includes("production-review.json"));
        const reviewUrl = signedReviewUrl
          ? signedReviewUrl.startsWith("http")
            ? signedReviewUrl
            : `${baseUrl}${signedReviewUrl}`
          : reviewPath
            ? `${baseUrl}/functions/v1/download?gw_path=${encodeURIComponent(reviewPath)}`
            : "";
        if (reviewUrl) {
          const dlRes = await fetch(reviewUrl, { headers: { "x-relay-token": ctrlToken } });
          if (dlRes.ok) {
            reviewStr = await dlRes.text();
          }
        }
        const combinedStr = `${msgStr}\n${reviewStr}`;
        const isQaMsg =
          Boolean(reviewPath) ||
          combinedStr.includes(jobAfterId) ||
          combinedStr.includes(gwPath) ||
          combinedStr.includes(targetKey) ||
          msgStr.includes("Review the supplied production");
        if (!isQaMsg) {
          if (ctrlData.message.action === "command") {
            console.log(`[${mode}] controller command msg ${ctrlData.message.id} params:`, JSON.stringify(ctrlData.message.params).slice(0, 300));
            await fetch(`${baseUrl}/functions/v1/submit_result`, {
              method: "POST",
              headers: { "x-relay-token": ctrlToken, "content-type": "application/json" },
              body: JSON.stringify({
                message_id: ctrlData.message.id,
                claim_id: ctrlData.message.claim_id,
                status: "done",
                output: { text: JSON.stringify({ weekly_remaining_percent: 100 }) },
              }),
            });
            continue;
          }
          console.warn(`[${mode}] skipping non-matching controller message ${ctrlData.message.id} (expected jobId=${jobAfterId}, gwPath=${gwPath}, targetKey=${targetKey})`, {
            action: ctrlData.message.action,
            refPaths,
            signedUrlList,
            reviewUrl,
            reviewStrLen: reviewStr.length,
            msgKeys: Object.keys(ctrlData.message),
          });
          continue;
        }
        console.log(`[${mode}] qaLoop received QA msg ${ctrlData.message.id}`);
        const qaSubmitRes = await fetch(`${baseUrl}/functions/v1/submit_result`, {
          method: "POST",
          headers: { "x-relay-token": ctrlToken, "content-type": "application/json" },
          body: JSON.stringify({
            message_id: ctrlData.message.id,
            claim_id: ctrlData.message.claim_id,
            status: "done",
            output: { text: JSON.stringify(qaVerdict), notes: "approved" },
          }),
        });
        assert.equal(qaSubmitRes.status, 200, `QA submit_result failed: ${qaSubmitRes.status}`);
        console.log(`[${mode}] qaLoop submitted verdict, exiting`);
        qaHandled = true;
        break;
      }
    };
    await Promise.all([
      waitForIdleCinemaManagersForTest(projectId).finally(() => {
        idleDone = true;
      }),
      qaLoop(),
    ]);
    await waitForIdleCinemaManagersForTest(projectId);

    const relayResultAfterIdle = db
      .prepare("SELECT * FROM relay_results WHERE message_id = ?")
      .get(jobAfterId);
    const mgrAfterIdle = db
      .prepare("SELECT status, progress_json FROM relay_cinema_managers WHERE project_id = ?")
      .get(projectId) as { status?: string; progress_json?: string } | undefined;
    console.log(`[${mode}] after waitForIdleCinemaManagersForTest:`, {
      jobAfterId,
      relayResult: relayResultAfterIdle,
      managerStatus: mgrAfterIdle?.status,
      managerProgress: mgrAfterIdle?.progress_json ? JSON.parse(mgrAfterIdle.progress_json) : null,
      ctrlMsgs: db.prepare("SELECT id, action, status, recipient FROM relay_messages WHERE recipient = ?").all(controllerMuseId),
    });

    const mgrAfterQaRow = db
      .prepare("SELECT conversation_id, status, progress_json FROM relay_cinema_managers WHERE project_id = ?")
      .get(projectId) as { conversation_id?: string; status?: string; progress_json?: string } | undefined;
    const qaVerdictMsg = mgrAfterQaRow?.conversation_id
      ? (db
          .prepare("SELECT content FROM relay_openai_messages WHERE conversation_id = ? AND content LIKE 'QA %ĐẠT%' ORDER BY created_at DESC LIMIT 1")
          .get(mgrAfterQaRow.conversation_id) as { content?: string } | undefined)?.content ?? null
      : null;
    assert.ok(
      qaVerdictMsg && mgrAfterQaRow?.status === "done",
      `No QA verdict recorded by manager for ${targetKey}. qaHandled=${qaHandled}, status=${mgrAfterQaRow?.status}, qaVerdictMsg=${String(qaVerdictMsg)}`,
    );
    console.log(`[${mode}] QA verdict recorded by manager:`, qaVerdictMsg);

    // Assert Canvas/project state has selected the video.file_path of the newly submitted clip
    const getAfterQa = await httpJson(baseUrl, "GET", `/api/desk/v1/projects/${projectId}`, sessionToken);
    assert.equal(getAfterQa.status, 200);
    const stateAfterQa = (getAfterQa.data.project as Record<string, unknown>).state as Record<string, unknown>;
    const scene0After = (stateAfterQa.scenes as Array<Record<string, unknown>>)?.[0];
    const selectedVideoPath = (scene0After?.video as Record<string, unknown> | undefined)?.file_path;
    assert.equal(
      selectedVideoPath,
      gwPath,
      `expected Canvas/project state scene[0].video.file_path to be ${gwPath}, got ${String(selectedVideoPath)}`,
    );

    // 7. Sync workspace & run desk export + ffprobe
    const syncAfterRes = await runCli(
      ["resume", "--workspace", tmpDir, "--relay-url", baseUrl, "--sync-only"],
      cliEnv,
    );
    assert.equal(syncAfterRes.ok, true, `resume after submit failed: ${JSON.stringify(syncAfterRes)}`);

    let exportRes: Record<string, unknown>;
    try {
      exportRes = await runCli(
        ["export", "--workspace", tmpDir, "--relay-url", baseUrl, "--skip-upload"],
        cliEnv,
      );
    } catch (err) {
      const stRow = db.prepare("SELECT state_json FROM relay_tool_projects WHERE id = ?").get(projectId) as { state_json?: string } | undefined;
      console.error("[export failed state_json]", stRow?.state_json);
      throw err;
    }
    assert.equal(exportRes.ok, true, `export failed: ${JSON.stringify(exportRes)}`);
    const exportedPath = String(exportRes.absolutePath ?? "");
    assert.ok(exportedPath, `export did not return absolutePath: ${JSON.stringify(exportRes)}`);
    assert.ok(fs.existsSync(exportedPath), `exported MP4 must exist at ${exportedPath}`);

    const ffprobeOut = execFileSync(
      "ffprobe",
      ["-v", "error", "-show_entries", "format=duration,size:stream=codec_type,codec_name,width,height,duration", "-of", "json", exportedPath],
      { encoding: "utf8" },
    );
    const ffprobeJson = JSON.parse(ffprobeOut) as {
      format?: { duration?: string };
      streams?: Array<{ codec_type?: string; duration?: string }>;
    };
    const containerDuration = Number(ffprobeJson.format?.duration ?? NaN);
    const videoStream = ffprobeJson.streams?.find((s) => s.codec_type === "video");
    const videoDuration = Number(videoStream?.duration ?? NaN);
    assert.ok(
      Math.abs(containerDuration - 5) <= 1 / 24,
      `expected container duration ~5s (within 1 frame), got ${containerDuration}`,
    );
    assert.ok(
      Math.abs(videoDuration - 5) <= 1 / 24,
      `expected video stream duration ~5s (within 1 frame), got ${videoDuration}`,
    );

    console.log(JSON.stringify({
      mode,
      projectId,
      jobBeforeId,
      retryData: retryRes,
      jobAfterId,
      assetId: exportRes.assetId,
      videoPath: exportRes.videoPath,
      reference_file_paths: workerRefFilePaths,
      qaVerdict,
      absolutePath: exportedPath,
      ffprobe: ffprobeJson,
    }, null, 2));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function main() {
  const app = createTestApp();
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const modes: Array<"start_end" | "ingredients"> = ["start_end", "ingredients"];
    const failures: Array<{ mode: string; error: unknown }> = [];
    for (const mode of modes) {
      try {
        await runMode(mode, baseUrl);
      } catch (err) {
        failures.push({ mode, error: err });
        console.error(`[${mode} FAILED]`, err);
      }
    }
    if (failures.length > 0) {
      throw new Error(`E2E failed for mode(s): ${failures.map((f) => f.mode).join(", ")}`);
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
