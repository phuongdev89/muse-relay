import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import express from "express";

// Isolate test SQLite DB and uploaded files in temp directory to avoid mutating server/data and WSL2 9P fsync stalls.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-desk-failover-"));
process.env.RELAY_DB_PATH = path.join(tmpDir, "test-relay.db");
process.env.RELAY_FILES_DIR = path.join(tmpDir, "files");
process.env.RELAY_SIGNING_SECRET ??= "desk-video-failover-test-secret";

const { db } = await import("../src/db.js");
const { handleDeskError, requireDeskCredential, requireDeskProject } = await import("../src/deskAuth.js");
const { mountDeskStudio } = await import("../src/deskStudio.js");
const { attachDeskAsset } = await import("../src/deskAssetStore.js");
const { saveGatewayFile, unlinkGatewayDiskFiles } = await import("../src/files.js");
const { sha256Hex } = await import("../src/relay/crypto.js");
const {
  selectNextFreeAgent,
  stopCinemaManagers,
  waitForIdleCinemaManagersForTest,
} = await import("../src/cinemaManager.js");
const {
  clearWorkerCooldownsForTest,
  getActiveProductionLoadMap,
  getWorkerCooldownState,
  isWorkerInCooldown,
  recordWorkerInfraFailure,
  recordWorkerSuccess,
  setWorkerCooldownTtlForTest,
} = await import("../src/productionQuota.js");
const { claimMessage, resolveMuse, submitResult, sweepExpiredLeases } = await import("../src/relay/queue.js");
const {
  classifyDeskJobError,
  enqueueDeskStudioJob,
  getDeskStudioJob,
  getStudioProject,
  sanitizeDiagnosticMessage,
  saveDeskStudioStoryboard,
  StudioError,
} = await import("../src/tools.js");
const { relayEvents } = await import("../src/events.js");

test.after(() => {
  try {
    db.close();
  } catch {
    // Ignore close errors during test teardown.
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function seedDeskProject(opts: {
  toolId?: "cinemaflow" | "ingredients";
  muses: Array<{
    id?: string;
    recipient: string;
    name: string;
    emailOwner: string;
    capImage?: boolean;
    capVideo?: boolean;
    freePercent: number;
    additionalTokens?: number;
  }>;
  withFramesSelected?: boolean;
}) {
  const ownerId = randomUUID();
  const projectId = `proj_${randomUUID()}`;
  const sceneId = "scene-1";
  const now = new Date().toISOString();
  const toolId = opts.toolId ?? "cinemaflow";

  const savedFiles = [0, 1, 2, 3, 4].map((i) =>
    saveGatewayFile({
      ownerId,
      uploaderKind: "owner",
      filename: `ref-${i}.png`,
      mimeType: "image/png",
      buffer: Buffer.from(`png-${i}`),
    }),
  );
  const startFile = savedFiles[0]!;
  const endFile = savedFiles[1]!;
  const extraFiles = savedFiles.slice(2);
  const startFileId = startFile.id;
  const endFileId = endFile.id;
  const extraFileIds = extraFiles.map((f) => f.id);

  for (const muse of opts.muses) {
    const museId = muse.id ?? randomUUID();
    db.prepare(
      `INSERT INTO relay_muses (
         id, owner_id, recipient, name, token_hash, cap_chat, cap_image, cap_video,
         setup_done, last_claim_at, email_owner, created_at
       ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, 1, ?, ?, ?)`,
    ).run(
      museId,
      ownerId,
      muse.recipient,
      muse.name,
      createHash("sha256").update(randomUUID()).digest("hex"),
      muse.capImage === false ? 0 : 1,
      muse.capVideo === false ? 0 : 1,
      now,
      muse.emailOwner,
      now,
    );

    const usageMsgId = randomUUID();
    const expiresIso = new Date(Date.now() + 3600_000).toISOString();
    db.prepare(
      `INSERT INTO relay_messages (id, owner_id, recipient, action, params, status, nonce, expires_at, expires_at_unix, signature, created_at)
       VALUES (?, ?, ?, 'command', ?, 'done', ?, ?, ?, 'sig', ?)`,
    ).run(
      usageMsgId,
      ownerId,
      muse.recipient,
      JSON.stringify({ command: "usage" }),
      randomUUID(),
      expiresIso,
      Math.floor(Date.now() / 1000) + 3600,
      now,
    );
    db.prepare(
      `INSERT INTO relay_results (id, message_id, owner_id, status, output, created_at)
       VALUES (?, ?, ?, 'done', ?, ?)`,
    ).run(
      randomUUID(),
      usageMsgId,
      ownerId,
      JSON.stringify({
        notes: {
          weekly_remaining_percent: muse.freePercent,
          additional_tokens_remaining: muse.additionalTokens ?? 0,
        },
      }),
      now,
    );
  }

  const sceneState: Record<string, unknown> = {
    id: sceneId,
    plan: {
      id: sceneId,
      nameVi: "Cảnh 1",
      role: "hook",
      durationSeconds: 8,
      startPrompt: "Initial start prompt",
      endPrompt: "Initial end prompt",
      videoPrompt: "Initial video prompt",
    },
    startFrame: opts.withFramesSelected
      ? { prompt: "Initial start prompt", selected: { id: randomUUID(), file_path: `gw://${startFileId}/${startFileId}.png` } }
      : { prompt: "Initial start prompt" },
    endFrame: opts.withFramesSelected
      ? { prompt: "Initial end prompt", selected: { id: randomUUID(), file_path: `gw://${endFileId}/${endFileId}.png` } }
      : { prompt: "Initial end prompt" },
    video: { customVideoPrompt: "Initial video prompt" },
  };

  db.prepare(
    `INSERT INTO relay_tool_projects (
       id, owner_id, tool_id, name, orchestrator, openai_agent_id, muse_recipients_json,
       state_json, state_revision, rr_cursors_json, created_at, updated_at
     ) VALUES (?, ?, ?, 'Failover Test', 'desk', 'agent_test', ?, ?, 0, '{"image":0,"video":0}', ?, ?)`,
  ).run(
    projectId,
    ownerId,
    toolId,
    JSON.stringify(opts.muses.map((m) => m.recipient)),
    JSON.stringify({ scenes: [sceneState], storyboard: { scenes: [sceneState.plan] } }),
    now,
    now,
  );

  const startAssetId = attachDeskAsset(projectId, startFileId, sceneId, "output");
  const endAssetId = attachDeskAsset(projectId, endFileId, sceneId, "output");
  const extraAssetIds = extraFileIds.map((fid) => attachDeskAsset(projectId, fid, sceneId, "reference"));

  if (opts.withFramesSelected) {
    sceneState.startFrame = {
      prompt: "Initial start prompt",
      selectedAssetId: startAssetId,
      selected: { id: randomUUID(), file_path: `gw://${startFileId}/${startFileId}.png` },
    };
    sceneState.endFrame = {
      prompt: "Initial end prompt",
      selectedAssetId: endAssetId,
      selected: { id: randomUUID(), file_path: `gw://${endFileId}/${endFileId}.png` },
    };
    db.prepare("UPDATE relay_tool_projects SET state_json = ? WHERE id = ?")
      .run(JSON.stringify({ scenes: [sceneState], storyboard: { scenes: [sceneState.plan] } }), projectId);
  }

  return {
    ownerId,
    projectId,
    sceneId,
    startAssetId,
    endAssetId,
    extraAssetIds,
    cleanup: () => {
      clearWorkerCooldownsForTest();
      unlinkGatewayDiskFiles(savedFiles.map((f) => f.gwPath));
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

function submitMockResultForLatestMessage(
  ownerId: string,
  recipient: string,
  result: { status: "done" | "failed"; output?: Record<string, unknown>; error?: string },
): string | null {
  const msg = db
    .prepare(
      `SELECT id FROM relay_messages
       WHERE owner_id = ? AND LOWER(recipient) = LOWER(?) AND action IN ('image', 'video') AND status = 'pending'
       ORDER BY rowid DESC LIMIT 1`,
    )
    .get(ownerId, recipient) as { id: string } | undefined;
  if (!msg) return null;
  const now = new Date().toISOString();
  db.prepare("UPDATE relay_messages SET status = ?, completed_at = ? WHERE id = ?")
    .run(result.status, now, msg.id);
  db.prepare(
    `INSERT INTO relay_results (id, message_id, owner_id, status, output, error, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    randomUUID(),
    msg.id,
    ownerId,
    result.status,
    JSON.stringify(result.output ?? {}),
    result.error ?? null,
    now,
  );
  relayEvents.emitMessageResult(msg.id);
  return msg.id;
}

async function waitForJobMessage(ownerId: string, recipient: string, timeoutMs = 3000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const msg = db
      .prepare(
        `SELECT id FROM relay_messages
         WHERE owner_id = ? AND LOWER(recipient) = LOWER(?) AND action IN ('image', 'video') AND status = 'pending'
         ORDER BY rowid DESC LIMIT 1`,
      )
      .get(ownerId, recipient) as { id: string } | undefined;
    if (msg) return msg.id;
    await delay(20);
  }
  throw new Error(`Timed out waiting for message for ${recipient}`);
}

async function waitForJobTerminal(projectId: string, ownerId: string, jobId: string, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const dto = getDeskStudioJob(projectId, ownerId, jobId);
    if (dto.status === "succeeded" || dto.status === "failed" || dto.status === "cancelled") {
      return dto;
    }
    await delay(20);
  }
  throw new Error(`Timed out waiting for job ${jobId} to finish`);
}

test("diagnostics classify error codes, sanitize sensitive data, and avoid inferring from elapsed time", () => {
  const policy = classifyDeskJobError("safety_check_failed: prompt blocked");
  assert.equal(policy.code, "content_policy_rejected");
  assert.equal(policy.retryable, false);

  const invalid = classifyDeskJobError("invalid_params: bad aspect ratio");
  assert.equal(invalid.code, "invalid_input");
  assert.equal(invalid.retryable, false);

  const quota = classifyDeskJobError("429 Too Many Requests: quota exhausted");
  assert.equal(quota.code, "worker_quota_exceeded");
  assert.equal(quota.retryable, true);

  const timeout = classifyDeskJobError("job_timeout_300s");
  assert.equal(timeout.code, "worker_timeout");
  assert.equal(timeout.retryable, true);

  const upstream = classifyDeskJobError(
    "upstream 503 for user@example.com at https://api.host.test/v1/gen?token=secret123 Bearer abcdefghijk /mnt/d/AI/secret.txt\n    at runJob (/app/server.ts:42:1)",
  );
  assert.equal(upstream.code, "upstream_error");
  assert.equal(upstream.retryable, true);
  assert.ok(!upstream.message.includes("user@example.com"));
  assert.ok(!upstream.message.includes("token=secret123"));
  assert.ok(!upstream.message.includes("abcdefghijk"));
  assert.ok(!upstream.message.includes("/mnt/d/AI/secret.txt"));
  assert.ok(!upstream.message.includes("at runJob"));

  const unknown = classifyDeskJobError("muse_job_failed");
  assert.equal(unknown.code, "generation_failed");
  assert.equal(unknown.retryable, false);
  assert.match(unknown.message, /without providing a diagnostic detail/i);

  const sanitized = sanitizeDiagnosticMessage("sk-1234567890abcdef C:\\Users\\bob\\key.pem");
  assert.ok(!sanitized.includes("sk-1234567890abcdef"));
  assert.ok(!sanitized.includes("C:\\Users\\bob\\key.pem"));
});

test("POST /projects/{id}/jobs validates preferred_agent, exclude_agent_ids, overlap, capability, and enforces quota/non-Gmail priority", () => {
  clearWorkerCooldownsForTest();
  const recA = randomUUID();
  const idA = randomUUID();
  const recB = randomUUID();
  const idB = randomUUID();
  const recImgOnly = randomUUID();
  const seeded = seedDeskProject({
    muses: [
      { id: idA, recipient: recA, name: "Worker-A", emailOwner: "a@gmail.com", freePercent: 40 },
      { id: idB, recipient: recB, name: "Worker-B", emailOwner: "b@company.org", freePercent: 80 },
      { recipient: recImgOnly, name: "Worker-Img", emailOwner: "img@company.org", capVideo: false, freePercent: 100 },
    ],
    withFramesSelected: true,
  });

  try {
    // Unknown preferred_agent -> 400
    assert.throws(
      () =>
        enqueueDeskStudioJob(seeded.projectId, seeded.ownerId, {
          kind: "video",
          scene_id: seeded.sceneId,
          reference_asset_ids: [seeded.startAssetId, seeded.endAssetId],
          preferred_agent: randomUUID(),
        }),
      (err: unknown) => err instanceof StudioError && err.status === 400 && err.code === "invalid_preferred_agent",
    );

    // Capability mismatch -> 400
    assert.throws(
      () =>
        enqueueDeskStudioJob(seeded.projectId, seeded.ownerId, {
          kind: "video",
          scene_id: seeded.sceneId,
          reference_asset_ids: [seeded.startAssetId, seeded.endAssetId],
          preferred_agent: recImgOnly,
        }),
      (err: unknown) => err instanceof StudioError && err.status === 400 && err.code === "agent_capability_mismatch",
    );

    // Overlap between preferred_agent (by muse.id) and exclude_agent_ids (by recipient) -> 400
    assert.throws(
      () =>
        enqueueDeskStudioJob(seeded.projectId, seeded.ownerId, {
          kind: "video",
          scene_id: seeded.sceneId,
          reference_asset_ids: [seeded.startAssetId, seeded.endAssetId],
          preferred_agent: idA,
          exclude_agent_ids: [recA],
        }),
      (err: unknown) => err instanceof StudioError && err.status === 400 && err.code === "preferred_agent_excluded",
    );

    // Priority 1 (freePercent 80 > 40) beats preferred_agent (idA)
    const { jobId } = enqueueDeskStudioJob(seeded.projectId, seeded.ownerId, {
      kind: "video",
      scene_id: seeded.sceneId,
      reference_asset_ids: [seeded.startAssetId, seeded.endAssetId],
      preferred_agent: idA,
    });
    const dto = getDeskStudioJob(seeded.projectId, seeded.ownerId, jobId);
    assert.deepEqual(dto.assigned_agent, { id: recB, name: "Worker-B" });
  } finally {
    seeded.cleanup();
  }
});

test("Gateway fails over from Worker A to Worker B on infra error, applies cooldown, and respects exclude_agent_ids", async () => {
  clearWorkerCooldownsForTest();
  const recA = randomUUID();
  const recB = randomUUID();
  const seeded = seedDeskProject({
    muses: [
      { recipient: recA, name: "Worker-A", emailOwner: "a@company.org", freePercent: 90 },
      { recipient: recB, name: "Worker-B", emailOwner: "b@company.org", freePercent: 70 },
    ],
    withFramesSelected: true,
  });

  try {
    const { jobId, launch } = enqueueDeskStudioJob(seeded.projectId, seeded.ownerId, {
      kind: "video",
      scene_id: seeded.sceneId,
      reference_asset_ids: [seeded.startAssetId, seeded.endAssetId],
    });
    assert.deepEqual(getDeskStudioJob(seeded.projectId, seeded.ownerId, jobId).assigned_agent, {
      id: recA,
      name: "Worker-A",
    });

    launch();
    await waitForJobMessage(seeded.ownerId, recA);
    submitMockResultForLatestMessage(seeded.ownerId, recA, {
      status: "failed",
      error: "upstream_error: 503 Service Unavailable",
    });

    // Gateway should fail over to Worker B automatically
    await waitForJobMessage(seeded.ownerId, recB);
    const midDto = getDeskStudioJob(seeded.projectId, seeded.ownerId, jobId);
    assert.deepEqual(midDto.assigned_agent, { id: recB, name: "Worker-B" });

    const outFile = saveGatewayFile({
      ownerId: seeded.ownerId,
      uploaderKind: "muse",
      recipient: recB,
      filename: "out.mp4",
      mimeType: "video/mp4",
      buffer: Buffer.from("mp4-output"),
    });

    submitMockResultForLatestMessage(seeded.ownerId, recB, {
      status: "done",
      output: { file_paths: [outFile.gwPath] },
    });

    const finalDto = await waitForJobTerminal(seeded.projectId, seeded.ownerId, jobId);
    unlinkGatewayDiskFiles([outFile.gwPath]);
    assert.equal(finalDto.status, "succeeded");
    assert.deepEqual(finalDto.assigned_agent, { id: recB, name: "Worker-B" });
    assert.equal(isWorkerInCooldown(seeded.ownerId, recA), true);
    assert.equal(getWorkerCooldownState(seeded.ownerId, recA).consecutiveFailures, 1);
    assert.equal(isWorkerInCooldown(seeded.ownerId, recB), false);

    // Next job on video should skip Worker A (in cooldown) and pick Worker B
    const nextJob = enqueueDeskStudioJob(seeded.projectId, seeded.ownerId, {
      kind: "video",
      scene_id: seeded.sceneId,
      reference_asset_ids: [seeded.startAssetId, seeded.endAssetId],
    });
    assert.deepEqual(getDeskStudioJob(seeded.projectId, seeded.ownerId, nextJob.jobId).assigned_agent, {
      id: recB,
      name: "Worker-B",
    });

    // Cooldown resets on success
    recordWorkerInfraFailure(seeded.ownerId, recB);
    assert.equal(isWorkerInCooldown(seeded.ownerId, recB), true);
    recordWorkerSuccess(seeded.ownerId, recB);
    assert.equal(isWorkerInCooldown(seeded.ownerId, recB), false);
  } finally {
    seeded.cleanup();
  }
});

test("content_policy_rejected and invalid_input terminate immediately with retryable: false and no failover", async () => {
  clearWorkerCooldownsForTest();
  const recA = randomUUID();
  const recB = randomUUID();
  const seeded = seedDeskProject({
    muses: [
      { recipient: recA, name: "Worker-A", emailOwner: "a@company.org", freePercent: 90 },
      { recipient: recB, name: "Worker-B", emailOwner: "b@company.org", freePercent: 70 },
    ],
    withFramesSelected: true,
  });

  try {
    const job1 = enqueueDeskStudioJob(seeded.projectId, seeded.ownerId, {
      kind: "video",
      scene_id: seeded.sceneId,
      reference_asset_ids: [seeded.startAssetId, seeded.endAssetId],
    });
    job1.launch();
    await waitForJobMessage(seeded.ownerId, recA);
    submitMockResultForLatestMessage(seeded.ownerId, recA, {
      status: "failed",
      error: "safety_check_failed",
    });
    const res1 = await waitForJobTerminal(seeded.projectId, seeded.ownerId, job1.jobId);
    assert.equal(res1.status, "failed");
    assert.equal(res1.error?.code, "content_policy_rejected");
    assert.equal(res1.error?.retryable, false);
    assert.equal(res1.error_code, "content_policy_rejected");
    assert.equal(res1.error_message, res1.error?.message);
    assert.equal(res1.retryable, false);
    assert.deepEqual(res1.assigned_agent, { id: recA, name: "Worker-A" });
    assert.equal(isWorkerInCooldown(seeded.ownerId, recA), false);

    // Verify Worker B was never contacted
    const bMsgs = db
      .prepare("SELECT COUNT(*) AS c FROM relay_messages WHERE owner_id = ? AND recipient = ? AND action = 'video'")
      .get(seeded.ownerId, recB) as { c: number };
    assert.equal(bMsgs.c, 0);

    const job2 = enqueueDeskStudioJob(seeded.projectId, seeded.ownerId, {
      kind: "video",
      scene_id: seeded.sceneId,
      reference_asset_ids: [seeded.startAssetId, seeded.endAssetId],
    });
    job2.launch();
    await waitForJobMessage(seeded.ownerId, recA);
    submitMockResultForLatestMessage(seeded.ownerId, recA, {
      status: "failed",
      error: "invalid_input: unsupported aspect",
    });
    const res2 = await waitForJobTerminal(seeded.projectId, seeded.ownerId, job2.jobId);
    assert.equal(res2.status, "failed");
    assert.equal(res2.error?.code, "invalid_input");
    assert.equal(res2.error?.retryable, false);
  } finally {
    seeded.cleanup();
  }
});

test("PUT /storyboard distinguishes reference_asset_limit_exceeded vs invalid IDs and syncs all prompts", () => {
  const seeded = seedDeskProject({
    muses: [{ recipient: randomUUID(), name: "Worker-A", emailOwner: "a@company.org", freePercent: 100 }],
    withFramesSelected: true,
  });

  try {
    // 1. Exceeding max_reference_assets (2 for cinemaflow) -> reference_asset_limit_exceeded with details
    assert.throws(
      () =>
        saveDeskStudioStoryboard(seeded.projectId, seeded.ownerId, {
          expected_revision: 0,
          scenes: [
            {
              id: seeded.sceneId,
              startPrompt: "S1",
              endPrompt: "E1",
              videoPrompt: "V1",
              reference_asset_ids: seeded.extraAssetIds,
            },
          ],
        }),
      (err: unknown) =>
        err instanceof StudioError &&
        err.status === 400 &&
        err.code === "reference_asset_limit_exceeded" &&
        err.details?.max_reference_assets === 2 &&
        err.details?.received_count === 3 &&
        err.details?.scene_id === seeded.sceneId,
    );

    // 2. Invalid UUID -> invalid_asset_id
    assert.throws(
      () =>
        saveDeskStudioStoryboard(seeded.projectId, seeded.ownerId, {
          expected_revision: 0,
          scenes: [
            {
              id: seeded.sceneId,
              startPrompt: "S1",
              endPrompt: "E1",
              videoPrompt: "V1",
              reference_asset_ids: ["not-a-uuid"],
            },
          ],
        }),
      (err: unknown) => err instanceof StudioError && err.status === 400 && err.code === "invalid_asset_id",
    );

    // 3. enqueueDeskStudioJob also rejects > max_reference_assets with reference_asset_limit_exceeded
    assert.throws(
      () =>
        enqueueDeskStudioJob(seeded.projectId, seeded.ownerId, {
          kind: "video",
          scene_id: seeded.sceneId,
          reference_asset_ids: [seeded.startAssetId, seeded.endAssetId, seeded.extraAssetIds[0]!],
        }),
      (err: unknown) =>
        err instanceof StudioError &&
        err.status === 400 &&
        err.code === "reference_asset_limit_exceeded" &&
        err.details?.max_reference_assets === 2 &&
        err.details?.received_count === 3,
    );

    // 4. Prompt sync between storyboard.scenes and scenes[i] nodes
    const updated = saveDeskStudioStoryboard(seeded.projectId, seeded.ownerId, {
      expected_revision: 0,
      scenes: [
        {
          id: seeded.sceneId,
          startPrompt: "Revised start prompt",
          endPrompt: "Revised end prompt",
          videoPrompt: "Revised video prompt",
        },
      ],
    });
    const fetched = getStudioProject(seeded.projectId, seeded.ownerId);
    const scene = (fetched.state.scenes as Array<Record<string, any>>)[0]!;
    const sbScene = ((fetched.state.storyboard as Record<string, any>).scenes as Array<Record<string, any>>)[0]!;
    assert.equal(updated.state_revision, 1);
    assert.equal(scene.plan.startPrompt, "Revised start prompt");
    assert.equal(scene.plan.endPrompt, "Revised end prompt");
    assert.equal(scene.plan.videoPrompt, "Revised video prompt");
    assert.equal(scene.startFrame.prompt, "Revised start prompt");
    assert.equal(scene.endFrame.prompt, "Revised end prompt");
    assert.equal(scene.video.customVideoPrompt, "Revised video prompt");
    assert.equal(sbScene.startPrompt, "Revised start prompt");
    assert.equal(sbScene.endPrompt, "Revised end prompt");
    assert.equal(sbScene.videoPrompt, "Revised video prompt");
  } finally {
    seeded.cleanup();
  }
});

async function invokeExpressJson(
  app: express.Express,
  method: string,
  url: string,
  token: string,
  body?: unknown,
): Promise<{ status: number; body: Record<string, any> }> {
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  try {
    const addr = server.address() as { port: number };
    const response = await fetch(`http://127.0.0.1:${addr.port}${url}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    return {
      status: response.status,
      body: text ? (JSON.parse(text) as Record<string, any>) : {},
    };
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test("POST /projects/:id/retry routes cinema_manager retry through worker selection, enforces exclude_agent_ids and quota/non-Gmail priority, and returns assigned_agent", async () => {
  const highCorp = {
    recipient: randomUUID(),
    name: "High Corp",
    emailOwner: "high@company.com",
    freePercent: 95,
  };
  const lowGmail = {
    recipient: randomUUID(),
    name: "Low Gmail",
    emailOwner: "low@gmail.com",
    freePercent: 50,
  };
  const lowCorp = {
    recipient: randomUUID(),
    name: "Low Corp",
    emailOwner: "low@company.com",
    freePercent: 50,
  };
  const seeded = seedDeskProject({
    muses: [highCorp, lowGmail, lowCorp],
    withFramesSelected: true,
  });

  const deskToken = `sk-desk-${randomBytes(32).toString("base64url")}`;
  const credId = randomUUID();
  const now = new Date().toISOString();
  const managerConvId = `conv-cm-${randomUUID()}`;

  try {
    db.prepare(
      "INSERT OR IGNORE INTO owner_users (id, email, password_hash, role) VALUES (?, ?, 'unused', 'admin')",
    ).run(seeded.ownerId, `${seeded.ownerId}@test.invalid`);
    db.prepare(
      "INSERT INTO relay_desk_credentials (id, owner_id, issued_by, name, token_hash, can_create_projects, created_at) VALUES (?, ?, ?, 'test-cred', ?, 1, ?)",
    ).run(credId, seeded.ownerId, seeded.ownerId, sha256Hex(deskToken), now);
    db.prepare(
      "INSERT INTO relay_desk_project_grants (credential_id, project_id, scope) VALUES (?, ?, 'write')",
    ).run(credId, seeded.projectId);

    const app = express();
    const deskRouter = express.Router();
    deskRouter.use(requireDeskCredential);
    deskRouter.use("/projects/:id", requireDeskProject);
    deskRouter.use(express.json());
    mountDeskStudio(deskRouter);
    deskRouter.use(handleDeskError);
    app.use("/api/desk/v1", deskRouter);

    // 1. Desk-orchestrated project returns 409 cinema_manager_not_active on /retry
    const deskBlocked = await invokeExpressJson(
      app,
      "POST",
      `/api/desk/v1/projects/${seeded.projectId}/retry`,
      deskToken,
      { target_key: "0:video" },
    );
    assert.equal(deskBlocked.status, 409);
    assert.equal(deskBlocked.body.error, "cinema_manager_not_active");

    // 2. Switch project to cinema_manager and seed active manager row
    db.prepare("UPDATE relay_tool_projects SET orchestrator = 'cinema_manager' WHERE id = ? AND owner_id = ?")
      .run(seeded.projectId, seeded.ownerId);
    const cmRelayProjectId = `rproj-${randomUUID()}`;
    db.prepare(
      "INSERT INTO relay_projects (id, owner_id, name, created_at) VALUES (?, ?, 'CM Relay Proj', ?)",
    ).run(cmRelayProjectId, seeded.ownerId, now);
    db.prepare(
      `INSERT INTO relay_conversations (id, project_id, owner_id, title, mode, created_at)
       VALUES (?, ?, ?, 'CM Conv', 'mixed', ?)`,
    ).run(managerConvId, cmRelayProjectId, seeded.ownerId, now);
    db.prepare(
      `INSERT INTO relay_cinema_managers
       (project_id, owner_id, conversation_id, group_id, enabled, status, progress_json, updated_at)
       VALUES (?, ?, ?, ?, 1, 'running', ?, ?)`,
    ).run(
      seeded.projectId,
      seeded.ownerId,
      managerConvId,
      `grp-${randomUUID()}`,
      JSON.stringify({ epoch: 1, jobs: {}, nodes: { "0:video": { attempts: 1, failed: true, error: "upstream_error" } }, pendingQa: {} }),
      now,
    );

    // 3. Overlap between preferred_agent and exclude_agent_ids returns 400 preferred_agent_excluded
    const overlapRes = await invokeExpressJson(
      app,
      "POST",
      `/api/desk/v1/projects/${seeded.projectId}/retry`,
      deskToken,
      {
        target_key: "0:video",
        preferred_agent: lowGmail.recipient,
        exclude_agent_ids: [lowGmail.recipient],
      },
    );
    assert.equal(overlapRes.status, 400);
    assert.equal(overlapRes.body.error, "preferred_agent_excluded");

    // 4. Valid cinema_manager retry: exclude highCorp, prefer lowGmail -> lowCorp MUST win via Priority 2 (non-Gmail)
    const retryRes = await invokeExpressJson(
      app,
      "POST",
      `/api/desk/v1/projects/${seeded.projectId}/retry`,
      deskToken,
      {
        target_key: "0:video",
        preferred_agent: lowGmail.recipient,
        exclude_agent_ids: [highCorp.recipient],
      },
    );
    assert.equal(retryRes.status, 200, JSON.stringify(retryRes.body));
    assert.equal(retryRes.body.ok, true);
    assert.equal(retryRes.body.target_key, "0:video");

    await waitForIdleCinemaManagersForTest(seeded.projectId);

    // Verify persisted progress_json holds preferredRecipient & excludedRecipients and selectNextFreeAgent honors them + Priority 1-2
    const mgrRow = db
      .prepare("SELECT progress_json FROM relay_cinema_managers WHERE project_id = ? AND owner_id = ?")
      .get(seeded.projectId, seeded.ownerId) as { progress_json: string };
    const progress = JSON.parse(mgrRow.progress_json) as {
      nodes: Record<string, { preferredRecipient?: string; excludedRecipients?: string[] }>;
    };
    const nodeState = progress.nodes["0:video"];
    assert.ok(nodeState);
    assert.equal(nodeState.preferredRecipient, lowGmail.recipient);
    assert.deepEqual(nodeState.excludedRecipients, [highCorp.recipient.toLowerCase()]);

    const museRows = db
      .prepare("SELECT * FROM relay_muses WHERE owner_id = ? AND recipient IN (?, ?, ?)")
      .all(seeded.ownerId, highCorp.recipient, lowGmail.recipient, lowCorp.recipient) as any[];
    const usageMap = new Map<string, any>([
      [highCorp.recipient.toLowerCase(), { freePercent: 95, additionalTokens: 0 }],
      [lowGmail.recipient.toLowerCase(), { freePercent: 50, additionalTokens: 0 }],
      [lowCorp.recipient.toLowerCase(), { freePercent: 50, additionalTokens: 0 }],
    ]);
    const selected = selectNextFreeAgent({
      capable: museRows,
      kind: "video",
      cursors: { image: 0, video: 0 },
      busyRecipients: new Set(),
      usageMetricsMap: usageMap,
      preferredRecipient: nodeState.preferredRecipient,
      excludedRecipients: new Set(nodeState.excludedRecipients),
    });
    assert.equal(selected?.recipient, lowCorp.recipient);

    // 5. Verify GET /projects/:id/jobs returns assigned_agent: { id, name } for the real dispatched cinema_manager job
    const jobsRes = await invokeExpressJson(
      app,
      "GET",
      `/api/desk/v1/projects/${seeded.projectId}/jobs`,
      deskToken,
    );
    assert.equal(jobsRes.status, 200);
    const listedJob = (jobsRes.body.jobs as Array<Record<string, any>>).find(
      (j) => j.scene_id === seeded.sceneId && j.node_type === "video",
    );
    assert.ok(listedJob, JSON.stringify(jobsRes.body));
    assert.deepEqual(listedJob.assigned_agent, {
      id: lowCorp.recipient,
      name: lowCorp.name,
    });
  } finally {
    stopCinemaManagers();
    db.prepare("DELETE FROM relay_cinema_jobs WHERE project_id = ?").run(seeded.projectId);
    db.prepare("DELETE FROM relay_cinema_managers WHERE project_id = ?").run(seeded.projectId);
    db.prepare("DELETE FROM relay_conversations WHERE id = ?").run(managerConvId);
    db.prepare("DELETE FROM relay_projects WHERE owner_id = ?").run(seeded.ownerId);
    db.prepare("DELETE FROM relay_messages WHERE owner_id = ?").run(seeded.ownerId);
    db.prepare("DELETE FROM relay_desk_project_grants WHERE project_id = ?").run(seeded.projectId);
    db.prepare("DELETE FROM relay_desk_credentials WHERE id = ?").run(credId);
    db.prepare("DELETE FROM owner_users WHERE id = ?").run(seeded.ownerId);
    seeded.cleanup();
  }
});

test("Desk dispatches independent scenes concurrently and returns every configured video candidate", async () => {
  const muses = Array.from({ length: 4 }, (_, index) => ({
    recipient: randomUUID(), name: `Worker ${index}`, emailOwner: `worker${index}@company.org`, freePercent: 80,
  }));
  const seeded = seedDeskProject({ toolId: "ingredients", muses });
  const { projectId, ownerId } = seeded;
  const outputs: string[] = [];
  const jobs: Array<ReturnType<typeof enqueueDeskStudioJob>> = [];
  const reply = (recipient: string, count: number) => {
    for (let index = 0; index < count; index++) {
      const output = saveGatewayFile({
        ownerId, uploaderKind: "muse", recipient, filename: `${randomUUID()}.mp4`,
        mimeType: "video/mp4", buffer: Buffer.from(randomUUID()),
      });
      outputs.push(output.gwPath);
      assert.ok(submitMockResultForLatestMessage(ownerId, recipient, {
        status: "done", output: { file_paths: [output.gwPath] },
      }));
    }
  };
  try {
    const project = getStudioProject(projectId, ownerId);
    const [scene] = project.state.scenes as Array<{ plan: { id: string } }>;
    const scenes = muses.map((_, index) => ({ ...scene, plan: { ...scene!.plan, id: `scene-${index + 1}` } }));
    db.prepare("UPDATE relay_tool_projects SET state_json = ? WHERE id = ?")
      .run(JSON.stringify({ ...project.state, videoGenCountPerNode: 6, scenes }), projectId);
    const jobs = scenes.map(({ plan }) => enqueueDeskStudioJob(projectId, ownerId, {
      kind: "video", scene_id: plan.id, count: 1,
    }));
    assert.throws(() => enqueueDeskStudioJob(projectId, ownerId, {
      kind: "video", scene_id: "scene-1", count: 1,
    }), (error: unknown) => error instanceof StudioError && error.code === "scene_job_active");
    jobs.forEach((job) => job.launch());
    await Promise.all(muses.map((worker) => waitForJobMessage(ownerId, worker.recipient)));
    muses.forEach((worker) => reply(worker.recipient, 1));
    await Promise.all(jobs.map((job) => waitForJobTerminal(projectId, ownerId, job.jobId)));

    const priorAgent = getDeskStudioJob(projectId, ownerId, jobs[0]!.jobId).assigned_agent;
    const retryAgent = muses.find((worker) => worker.recipient !== priorAgent?.id)!;
    const { recipient } = retryAgent;
    const otherAgents = muses.filter((worker) => worker.recipient !== recipient).map((worker) => worker.recipient);
    const job = enqueueDeskStudioJob(projectId, ownerId, {
      kind: "video", scene_id: "scene-1", count: null, review_candidates: true,
      exclude_agent_ids: otherAgents,
    });
    job.launch();
    for (let index = 0; index < 6; index++) {
      await waitForJobMessage(ownerId, recipient);
      reply(recipient, 1);
    }
    const result = await waitForJobTerminal(projectId, ownerId, job.jobId, 10_000);
    assert.equal(result.status, "succeeded");
    assert.equal(result.result_asset_ids.length, 6);
    assert.equal(result.candidates.length, 6);

    const before = getStudioProject(projectId, ownerId).state.scenes as Array<{ video: { file_path: string } }>;
    const retry = enqueueDeskStudioJob(projectId, ownerId, {
      kind: "video", scene_id: "scene-1", count: 1,
      exclude_agent_ids: otherAgents,
    });
    retry.launch();
    await waitForJobMessage(ownerId, recipient);
    reply(recipient, 1);
    await waitForJobTerminal(projectId, ownerId, retry.jobId);
    const after = getStudioProject(projectId, ownerId).state.scenes as Array<{
      video: { file_path: string; muse_name: string };
    }>;
    assert.notEqual(after[0]!.video.file_path, before[0]!.video.file_path);
    assert.equal(after[0]!.video.file_path, outputs.at(-1));
    assert.equal(after[0]!.video.muse_name, retryAgent.name);

    const keep = enqueueDeskStudioJob(projectId, ownerId, {
      kind: "video", scene_id: "scene-1", count: 1, keep_existing: true, exclude_agent_ids: otherAgents,
    });
    keep.launch();
    await waitForJobMessage(ownerId, recipient);
    reply(recipient, 1);
    await waitForJobTerminal(projectId, ownerId, keep.jobId);
    const retained = getStudioProject(projectId, ownerId).state.scenes as typeof after;
    assert.equal(retained[0]!.video.file_path, after[0]!.video.file_path);
  } finally {
    unlinkGatewayDiskFiles(outputs);
    seeded.cleanup();
  }
});

test("Desk retry 6x6 concurrent requests with 10 live equal-tier agents spread candidates and cap each agent at <= 4 tasks", async () => {
  clearWorkerCooldownsForTest();
  // 10 live equal-tier agents (equal freePercent=80 and non-Gmail email), intentionally varying additionalTokens
  // to prove load spreading + soft cap (4) apply before Priority 3 within the same P1+P2 tier.
  const muses = Array.from({ length: 10 }, (_, idx) => ({
    recipient: randomUUID().toLowerCase(),
    name: `EqualAgent-${idx + 1}`,
    emailOwner: `agent${idx + 1}@company.org`,
    freePercent: 80,
    additionalTokens: (10 - idx) * 1_000_000_000,
  }));
  const seeded = seedDeskProject({
    toolId: "ingredients",
    muses,
    withFramesSelected: true,
  });
  const { projectId, ownerId } = seeded;
  const deskToken = `sk-desk-${randomBytes(32).toString("base64url")}`;
  const credId = randomUUID();
  const now = new Date().toISOString();
  const outputs: string[] = [];
  const jobs: Array<ReturnType<typeof enqueueDeskStudioJob>> = [];

  try {
    db.prepare(
      "INSERT OR IGNORE INTO owner_users (id, email, password_hash, role) VALUES (?, ?, 'unused', 'admin')",
    ).run(ownerId, `${ownerId}@test.invalid`);
    db.prepare(
      "INSERT INTO relay_desk_credentials (id, owner_id, issued_by, name, token_hash, can_create_projects, created_at) VALUES (?, ?, ?, 'spread-cred', ?, 1, ?)",
    ).run(credId, ownerId, ownerId, sha256Hex(deskToken), now);
    db.prepare(
      "INSERT INTO relay_desk_project_grants (credential_id, project_id, scope) VALUES (?, ?, 'write')",
    ).run(credId, projectId);

    const project = getStudioProject(projectId, ownerId);
    const [baseScene] = project.state.scenes as Array<Record<string, any>>;
    const scenes = Array.from({ length: 6 }, (_, idx) => ({
      ...baseScene,
      id: `scene-${idx + 1}`,
      plan: { ...baseScene!.plan, id: `scene-${idx + 1}`, nameVi: `Cảnh ${idx + 1}` },
    }));
    db.prepare("UPDATE relay_tool_projects SET state_json = ? WHERE id = ? AND owner_id = ?").run(
      JSON.stringify({ ...project.state, videoGenCountPerNode: 6, scenes, storyboard: { scenes: scenes.map((s) => s.plan) } }),
      projectId,
      ownerId,
    );

    const app = express();
    const deskRouter = express.Router();
    deskRouter.use(requireDeskCredential);
    deskRouter.use("/projects/:id", requireDeskProject);
    deskRouter.use(express.json());
    mountDeskStudio(deskRouter);
    deskRouter.use(handleDeskError);
    app.use("/api/desk/v1", deskRouter);

    const server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}/api/desk/v1`;

    try {
      // Fire 6 concurrent retry jobs x 6 candidates each = 36 total tasks
      const responses = await Promise.all(
        scenes.map((scene, idx) =>
          fetch(`${baseUrl}/projects/${projectId}/jobs`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${deskToken}`,
              "content-type": "application/json",
              "idempotency-key": `desk-retry-6x6-${idx + 1}`,
            },
            body: JSON.stringify({
              kind: "video",
              scene_id: scene.id,
              count: 6,
              review_candidates: true,
            }),
          }).then(async (r) => ({ status: r.status, body: (await r.json()) as { job_id: string } })),
        ),
      );

      for (const res of responses) {
        assert.equal(res.status, 202);
        assert.ok(res.body.job_id);
      }

      // Inspect initial persisted jobs_meta_json across all 6 jobs:
      // 10 agents x 3 tasks/agent = 30 tasks immediately reserved (max 3/agent), 6 tasks held waiting!
      const jobRows = db
        .prepare("SELECT id, scene_id, jobs_meta_json FROM relay_tool_generation_jobs WHERE project_id = ? AND owner_id = ?")
        .all(projectId, ownerId) as Array<{ id: string; scene_id: string; jobs_meta_json: string }>;
      assert.equal(jobRows.length, 6);

      const perAgentCounts = new Map<string, number>(muses.map((m) => [m.recipient, 0]));
      let waitingSlots = 0;
      for (const row of jobRows) {
        const metas = JSON.parse(row.jobs_meta_json) as Array<{ index: number; recipient: string }>;
        assert.equal(metas.length, 6, `Scene ${row.scene_id} should have 6 slots`);
        const assignedInScene = metas.filter((m) => m.recipient.trim().length > 0);
        waitingSlots += metas.length - assignedInScene.length;
        const distinctInScene = new Set(assignedInScene.map((m) => m.recipient.toLowerCase()));
        assert.equal(
          distinctInScene.size,
          assignedInScene.length,
          `Scene ${row.scene_id} assigned slots must spread across distinct agents`,
        );
        for (const m of assignedInScene) {
          const rec = m.recipient.toLowerCase();
          perAgentCounts.set(rec, (perAgentCounts.get(rec) ?? 0) + 1);
        }
      }

      const counts = Array.from(perAgentCounts.values());
      const totalAssigned = counts.reduce((sum, n) => sum + n, 0);
      assert.equal(totalAssigned, 30);
      assert.equal(waitingSlots, 6);
      assert.ok(
        counts.every((c) => c <= 3),
        `Expected every equal-tier agent to receive <= 3 tasks initially, got [${counts.join(", ")}]`,
      );

      // Drive all 36 tasks to completion while asserting active per-agent load NEVER exceeds 3
      let completedCount = 0;
      const loopDeadline = Date.now() + 12_000;
      while (completedCount < 36 && Date.now() < loopDeadline) {
        const pendingMsgs = db
          .prepare("SELECT id, LOWER(recipient) AS recipient FROM relay_messages WHERE owner_id = ? AND action = 'video' AND status = 'pending'")
          .all(ownerId) as Array<{ id: string; recipient: string }>;
        if (pendingMsgs.length === 0) {
          await delay(20);
          continue;
        }
        const liveLoad = getActiveProductionLoadMap(ownerId);
        for (const m of muses) {
          assert.ok((liveLoad.get(m.recipient) ?? 0) <= 3, `Active load exceeded 3 for ${m.name}`);
        }
        for (const msg of pendingMsgs) {
          const out = saveGatewayFile({
            ownerId,
            uploaderKind: "muse",
            recipient: msg.recipient,
            filename: `${randomUUID()}.mp4`,
            mimeType: "video/mp4",
            buffer: Buffer.from(msg.id),
          });
          outputs.push(out.gwPath);
          const ts = new Date().toISOString();
          db.prepare("UPDATE relay_messages SET status = 'done', completed_at = ? WHERE id = ?").run(ts, msg.id);
          db.prepare(
            "INSERT INTO relay_results (id, message_id, owner_id, status, output, created_at) VALUES (?, ?, ?, 'done', ?, ?)",
          ).run(randomUUID(), msg.id, ownerId, JSON.stringify({ file_paths: [out.gwPath] }), ts);
          relayEvents.emitMessageResult(msg.id);
          completedCount++;
        }
        await delay(20);
      }
      assert.equal(completedCount, 36);

      const finalDtos = await Promise.all(responses.map((r) => waitForJobTerminal(projectId, ownerId, r.body.job_id, 15_000)));
      for (const dto of finalDtos) {
        assert.equal(dto.status, "succeeded");
        assert.equal(dto.candidates.length, 6);
      }
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  } finally {
    unlinkGatewayDiskFiles(outputs);
    db.prepare("DELETE FROM relay_desk_project_grants WHERE project_id = ?").run(projectId);
    db.prepare("DELETE FROM relay_desk_credentials WHERE id = ?").run(credId);
    db.prepare("DELETE FROM owner_users WHERE id = ?").run(ownerId);
    seeded.cleanup();
  }
});

test("Desk 6x6 and failover preserve Priority 1 (freeQuotaPercent) and Priority 2 (nonGmailEmail) even when they prevent spreading", async () => {
  clearWorkerCooldownsForTest();

  // Part A: 10 agents where 1 agent has 95% free quota (gmail) and 9 agents have 80% free quota (company.org)
  // Among agents with slots (< 3), P1 gives first 3 slots to the 95% agent, then 27 slots (3 each) to the 80% agents, holding 6 waiting.
  {
    const topAgent = { recipient: randomUUID().toLowerCase(), name: "TopQuota", emailOwner: "top@gmail.com", freePercent: 95 };
    const others = Array.from({ length: 9 }, (_, i) => ({
      recipient: randomUUID().toLowerCase(),
      name: `Corp-${i + 1}`,
      emailOwner: `corp${i + 1}@company.org`,
      freePercent: 80,
    }));
    const seeded = seedDeskProject({ toolId: "ingredients", muses: [topAgent, ...others], withFramesSelected: true });
    try {
      const proj = getStudioProject(seeded.projectId, seeded.ownerId);
      const [baseScene] = proj.state.scenes as Array<Record<string, any>>;
      const scenes = Array.from({ length: 6 }, (_, i) => ({
        ...baseScene,
        id: `p1-scene-${i + 1}`,
        plan: { ...baseScene!.plan, id: `p1-scene-${i + 1}` },
      }));
      db.prepare("UPDATE relay_tool_projects SET state_json = ? WHERE id = ?").run(
        JSON.stringify({ ...proj.state, videoGenCountPerNode: 6, scenes }),
        seeded.projectId,
      );
      const assignedAll: string[] = [];
      for (const scene of scenes) {
        const job = enqueueDeskStudioJob(seeded.projectId, seeded.ownerId, {
          kind: "video",
          scene_id: scene.id,
          count: 6,
          review_candidates: true,
        });
        const row = db
          .prepare("SELECT jobs_meta_json FROM relay_tool_generation_jobs WHERE id = ?")
          .get(job.jobId) as { jobs_meta_json: string };
        const metas = JSON.parse(row.jobs_meta_json) as Array<{ recipient: string }>;
        assignedAll.push(...metas.map((m) => m.recipient.toLowerCase()));
      }
      assert.equal(assignedAll.length, 36);
      assert.deepEqual(assignedAll.slice(0, 3), [topAgent.recipient, topAgent.recipient, topAgent.recipient]);
      assert.equal(assignedAll.filter((r) => r === topAgent.recipient).length, 3);
      assert.equal(assignedAll.filter((r) => r !== "").length, 30);
      assert.equal(assignedAll.filter((r) => r === "").length, 6);
    } finally {
      seeded.cleanup();
    }
  }

  // Part B: 10 agents at equal 80% quota where 2 are non-Gmail and 8 are Gmail
  // Among agents with slots (< 3), P2 gives first 6 slots to the 2 non-Gmail agents (3 each), then 24 slots (3 each) to the 8 Gmail agents, holding 6 waiting.
  {
    const corpA = { recipient: randomUUID().toLowerCase(), name: "CorpA", emailOwner: "a@company.org", freePercent: 80 };
    const corpB = { recipient: randomUUID().toLowerCase(), name: "CorpB", emailOwner: "b@company.org", freePercent: 80 };
    const gmails = Array.from({ length: 8 }, (_, i) => ({
      recipient: randomUUID().toLowerCase(),
      name: `Gmail-${i + 1}`,
      emailOwner: `g${i + 1}@gmail.com`,
      freePercent: 80,
    }));
    const seeded = seedDeskProject({ toolId: "ingredients", muses: [corpA, corpB, ...gmails], withFramesSelected: true });
    try {
      const proj = getStudioProject(seeded.projectId, seeded.ownerId);
      const [baseScene] = proj.state.scenes as Array<Record<string, any>>;
      const scenes = Array.from({ length: 6 }, (_, i) => ({
        ...baseScene,
        id: `p2-scene-${i + 1}`,
        plan: { ...baseScene!.plan, id: `p2-scene-${i + 1}` },
      }));
      db.prepare("UPDATE relay_tool_projects SET state_json = ? WHERE id = ?").run(
        JSON.stringify({ ...proj.state, videoGenCountPerNode: 6, scenes }),
        seeded.projectId,
      );
      const assignedAll: string[] = [];
      for (const scene of scenes) {
        const job = enqueueDeskStudioJob(seeded.projectId, seeded.ownerId, {
          kind: "video",
          scene_id: scene.id,
          count: 6,
          review_candidates: true,
        });
        const row = db
          .prepare("SELECT jobs_meta_json FROM relay_tool_generation_jobs WHERE id = ?")
          .get(job.jobId) as { jobs_meta_json: string };
        const metas = JSON.parse(row.jobs_meta_json) as Array<{ recipient: string }>;
        assignedAll.push(...metas.map((m) => m.recipient.toLowerCase()));
      }
      assert.equal(assignedAll.length, 36);
      assert.equal(assignedAll.slice(0, 6).filter((r) => r === corpA.recipient || r === corpB.recipient).length, 6);
      assert.equal(assignedAll.filter((r) => r === corpA.recipient).length, 3);
      assert.equal(assignedAll.filter((r) => r === corpB.recipient).length, 3);
      assert.equal(assignedAll.filter((r) => r !== "").length, 30);
      assert.equal(assignedAll.filter((r) => r === "").length, 6);
    } finally {
      seeded.cleanup();
    }
  }

  // Part C: Desk failover (selectFailoverDeskMuse) honors Priority 1 and Priority 2 over load
  {
    const workerA = { recipient: randomUUID().toLowerCase(), name: "FailA", emailOwner: "a@company.org", freePercent: 95 };
    const workerBGmail = { recipient: randomUUID().toLowerCase(), name: "FailB", emailOwner: "b@gmail.com", freePercent: 80 };
    const workerCCorp = { recipient: randomUUID().toLowerCase(), name: "FailC", emailOwner: "c@company.org", freePercent: 60 };
    const seeded = seedDeskProject({ muses: [workerA, workerBGmail, workerCCorp], withFramesSelected: true });
    const outPaths: string[] = [];
    try {
      const job = enqueueDeskStudioJob(seeded.projectId, seeded.ownerId, {
        kind: "video",
        scene_id: seeded.sceneId,
        reference_asset_ids: [seeded.startAssetId, seeded.endAssetId],
      });
      job.launch();
      await waitForJobMessage(seeded.ownerId, workerA.recipient);
      submitMockResultForLatestMessage(seeded.ownerId, workerA.recipient, {
        status: "failed",
        error: "upstream_error: 503",
      });
      // P1: workerBGmail (80%) must beat workerCCorp (60% non-gmail)
      await waitForJobMessage(seeded.ownerId, workerBGmail.recipient);
      assert.equal(getDeskStudioJob(seeded.projectId, seeded.ownerId, job.jobId).assigned_agent?.id, workerBGmail.recipient);
      const out = saveGatewayFile({
        ownerId: seeded.ownerId,
        uploaderKind: "muse",
        recipient: workerBGmail.recipient,
        filename: "failover-p1.mp4",
        mimeType: "video/mp4",
        buffer: Buffer.from("failover-p1"),
      });
      outPaths.push(out.gwPath);
      submitMockResultForLatestMessage(seeded.ownerId, workerBGmail.recipient, {
        status: "done",
        output: { file_paths: [out.gwPath] },
      });
      const done = await waitForJobTerminal(seeded.projectId, seeded.ownerId, job.jobId);
      assert.equal(done.status, "succeeded");
    } finally {
      unlinkGatewayDiskFiles(outPaths);
      seeded.cleanup();
    }
  }

  // Part D: Desk failover honors Priority 2 (nonGmailEmail) while non-Gmail has a slot (< 3), then falls back to Gmail once non-Gmail hits cap 3
  {
    const workerA = { recipient: randomUUID().toLowerCase(), name: "Fail2A", emailOwner: "a@company.org", freePercent: 95 };
    const workerBGmail = { recipient: randomUUID().toLowerCase(), name: "Fail2B", emailOwner: "b@gmail.com", freePercent: 80 };
    const workerCCorp = { recipient: randomUUID().toLowerCase(), name: "Fail2C", emailOwner: "c@company.org", freePercent: 80 };
    const seeded = seedDeskProject({ muses: [workerA, workerBGmail, workerCCorp], withFramesSelected: true });
    const outPaths: string[] = [];
    try {
      const now = new Date().toISOString();
      const futureUnix = Math.floor(Date.now() / 1000) + 3600;
      for (let i = 0; i < 2; i++) {
        db.prepare(
          `INSERT INTO relay_messages (id, owner_id, recipient, action, params, nonce, signature, expires_at, expires_at_unix, status, created_at)
           VALUES (?, ?, ?, 'video', '{}', ?, 'sig', '2099-01-01T00:00:00.000Z', ?, 'processing', ?)`,
        ).run(randomUUID(), seeded.ownerId, workerCCorp.recipient, randomUUID(), futureUnix, now);
      }
      const job = enqueueDeskStudioJob(seeded.projectId, seeded.ownerId, {
        kind: "video",
        scene_id: seeded.sceneId,
        reference_asset_ids: [seeded.startAssetId, seeded.endAssetId],
      });
      job.launch();
      await waitForJobMessage(seeded.ownerId, workerA.recipient);
      submitMockResultForLatestMessage(seeded.ownerId, workerA.recipient, {
        status: "failed",
        error: "upstream_error: 503",
      });
      await waitForJobMessage(seeded.ownerId, workerCCorp.recipient);
      assert.equal(getDeskStudioJob(seeded.projectId, seeded.ownerId, job.jobId).assigned_agent?.id, workerCCorp.recipient);
      const out = saveGatewayFile({
        ownerId: seeded.ownerId,
        uploaderKind: "muse",
        recipient: workerCCorp.recipient,
        filename: "failover-p2.mp4",
        mimeType: "video/mp4",
        buffer: Buffer.from("failover-p2"),
      });
      outPaths.push(out.gwPath);
      submitMockResultForLatestMessage(seeded.ownerId, workerCCorp.recipient, {
        status: "done",
        output: { file_paths: [out.gwPath] },
      });
      const done = await waitForJobTerminal(seeded.projectId, seeded.ownerId, job.jobId);
      assert.equal(done.status, "succeeded");
    } finally {
      unlinkGatewayDiskFiles(outPaths);
      seeded.cleanup();
    }
  }
});

test("Desk 6x6 survives two consecutive timeout waves with 3-task cap, cooldown wait, slot release, and no duplicate leases", async () => {
  clearWorkerCooldownsForTest();
  setWorkerCooldownTtlForTest(1200);
  const prevOwnerEnv = process.env.RELAY_OWNER_ID;
  const muses = Array.from({ length: 10 }, (_, idx) => ({
    recipient: randomUUID().toLowerCase(),
    name: `WaveAgent-${idx + 1}`,
    emailOwner: `wave${idx + 1}@company.org`,
    freePercent: 80,
    token: `tok-wave-${idx}-${randomUUID()}`,
  }));
  const seeded = seedDeskProject({ toolId: "ingredients", muses, withFramesSelected: true });
  const { projectId, ownerId } = seeded;
  process.env.RELAY_OWNER_ID = ownerId;
  const outputs: string[] = [];
  const jobs: Array<ReturnType<typeof enqueueDeskStudioJob>> = [];

  try {
    for (const m of muses) {
      db.prepare("UPDATE relay_muses SET token_hash = ? WHERE recipient = ? AND owner_id = ?")
        .run(sha256Hex(m.token), m.recipient, ownerId);
    }

    const project = getStudioProject(projectId, ownerId);
    const [baseScene] = project.state.scenes as Array<Record<string, any>>;
    const scenes = Array.from({ length: 6 }, (_, idx) => ({
      ...baseScene,
      id: `wave-scene-${idx + 1}`,
      plan: { ...baseScene!.plan, id: `wave-scene-${idx + 1}`, nameVi: `Wave ${idx + 1}` },
    }));
    db.prepare("UPDATE relay_tool_projects SET state_json = ? WHERE id = ? AND owner_id = ?").run(
      JSON.stringify({ ...project.state, videoGenCountPerNode: 6, scenes, storyboard: { scenes: scenes.map((s) => s.plan) } }),
      projectId,
      ownerId,
    );

    jobs.push(
      ...scenes.map((scene) =>
        enqueueDeskStudioJob(projectId, ownerId, {
          kind: "video",
          scene_id: scene.id,
          count: 6,
          review_candidates: true,
        }),
      ),
    );

    const initialLoad = getActiveProductionLoadMap(ownerId);
    assert.ok(muses.every((m) => (initialLoad.get(m.recipient) ?? 0) === 3));
    jobs.forEach((j) => j.launch());

    const waitForPendingCount = async (target: number) => {
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        const c = (
          db
            .prepare("SELECT COUNT(*) AS c FROM relay_messages WHERE owner_id = ? AND action = 'video' AND status = 'pending'")
            .get(ownerId) as { c: number }
        ).c;
        if (c >= target) return c;
        await delay(15);
      }
      return (
        db
          .prepare("SELECT COUNT(*) AS c FROM relay_messages WHERE owner_id = ? AND action = 'video' AND status = 'pending'")
          .get(ownerId) as { c: number }
      ).c;
    };

    assert.equal(await waitForPendingCount(30), 30);

    const claimAndExpireWave = async () => {
      const claimedLeases: Array<{ muse: ReturnType<typeof resolveMuse>; id: string; claim_id: string }> = [];
      for (const m of muses) {
        const resolved = resolveMuse(m.token)!;
        while (true) {
          const claimed = claimMessage(resolved, { relayVersion: "2.0.3", patchSeq: 7 });
          if (!claimed.message) break;
          const msg = claimed.message as { id: string; claim_id: string };
          claimedLeases.push({ muse: resolved, id: msg.id, claim_id: msg.claim_id });
          // Attempting a second immediate claim must never re-issue the same lease
          const dup = claimMessage(resolved, { relayVersion: "2.0.3", patchSeq: 7 });
          if (dup.message) {
            assert.notEqual((dup.message as { id: string }).id, msg.id);
            const msg2 = dup.message as { id: string; claim_id: string };
            claimedLeases.push({ muse: resolved, id: msg2.id, claim_id: msg2.claim_id });
          }
        }
      }
      assert.equal(claimedLeases.length, 30);
      db.prepare("UPDATE relay_messages SET claim_expires_at = ? WHERE owner_id = ? AND status = 'processing'")
        .run(new Date(Date.now() - 60_000).toISOString(), ownerId);
      const swept = sweepExpiredLeases();
      assert.equal(swept.expiredMessages, 30);
      await delay(30);

      // All 10 agents must be in cooldown and 0 new messages dispatched while waiting
      assert.ok(muses.every((m) => isWorkerInCooldown(ownerId, m.recipient)));
      const midPendingRows = db
        .prepare("SELECT id, recipient, created_at FROM relay_messages WHERE owner_id = ? AND action = 'video' AND status = 'pending'")
        .all(ownerId) as Array<{ id: string; recipient: string; created_at: string }>;
      assert.equal(midPendingRows.length, 0);

      // Old leases from the expired wave must reject late submitResult with 409
      const staleRes = await submitResult(claimedLeases[0]!.muse!, {
        message_id: claimedLeases[0]!.id,
        claim_id: claimedLeases[0]!.claim_id,
        status: "done",
        output: { text: "stale", file_paths: [], notes: null },
        error: null,
      });
      assert.equal(staleRes.status, 409);
    };

    // Wave 1 timeout -> wait through cooldown -> Wave 2 dispatches 30
    await claimAndExpireWave();
    await delay(1300);
    assert.equal(await waitForPendingCount(30), 30);

    // Wave 2 timeout -> wait through cooldown -> Wave 3 dispatches 30 + remaining 6 waiting tasks
    await claimAndExpireWave();
    await delay(1300);
    assert.equal(await waitForPendingCount(30), 30);

    let completedTotal = 0;
    const finishDeadline = Date.now() + 8000;
    while (completedTotal < 36 && Date.now() < finishDeadline) {
      let progressed = false;
      for (const m of muses) {
        const resolved = resolveMuse(m.token)!;
        const c = claimMessage(resolved, { relayVersion: "2.0.3", patchSeq: 7 });
        if (!c.message) continue;
        progressed = true;
        const msg = c.message as { id: string; claim_id: string };
        const out = saveGatewayFile({
          ownerId,
          uploaderKind: "muse",
          recipient: m.recipient,
          messageId: msg.id,
          claimId: msg.claim_id,
          filename: `${randomUUID()}.mp4`,
          mimeType: "video/mp4",
          buffer: Buffer.from(msg.id),
        });
        outputs.push(out.gwPath);
        const sub = await submitResult(resolved, {
          message_id: msg.id,
          claim_id: msg.claim_id,
          status: "done",
          output: { text: "ok", file_paths: [out.gwPath] },
          error: null,
        });
        assert.equal(sub.status, 200);
        completedTotal++;
        const curLoad = getActiveProductionLoadMap(ownerId);
        for (const agent of muses) {
          assert.ok((curLoad.get(agent.recipient) ?? 0) <= 3);
        }
      }
      if (!progressed) await delay(20);
    }
    assert.equal(completedTotal, 36);

    const finalDtos = await Promise.all(jobs.map((j) => waitForJobTerminal(projectId, ownerId, j.jobId, 10_000)));
    for (const dto of finalDtos) {
      assert.equal(dto.status, "succeeded");
      assert.equal(dto.candidates.length, 6);
    }
  } finally {
    for (const j of jobs) {
      try {
        getDeskStudioJob(projectId, ownerId, j.jobId, true);
      } catch {
        // Ignore already-finished/deleted job cancellation errors.
      }
    }
    await delay(50);
    if (prevOwnerEnv === undefined) delete process.env.RELAY_OWNER_ID;
    else process.env.RELAY_OWNER_ID = prevOwnerEnv;
    setWorkerCooldownTtlForTest(null);
    clearWorkerCooldownsForTest();
    unlinkGatewayDiskFiles(outputs);
    seeded.cleanup();
  }
});
