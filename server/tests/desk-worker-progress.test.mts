import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import express from "express";
import type { ToolGenerationJobDbRow } from "../src/tools.js";

// Isolate SQLite DB and uploaded files in temp directory before importing db.js.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-desk-worker-progress-"));
process.env.RELAY_DB_PATH = path.join(tmpDir, "test-relay.db");
process.env.RELAY_FILES_DIR = path.join(tmpDir, "files");
process.env.RELAY_SIGNING_SECRET ??= "desk-worker-progress-test-secret";

const { db } = await import("../src/db.js");
const { handleDeskError, requireDeskCredential, requireDeskProject } = await import("../src/deskAuth.js");
const { mountDeskStudio } = await import("../src/deskStudio.js");
const { attachDeskAsset } = await import("../src/deskAssetStore.js");
const { saveGatewayFile, unlinkGatewayDiskFiles } = await import("../src/files.js");
const { sha256Hex } = await import("../src/relay/crypto.js");
const { clearWorkerCooldownsForTest } = await import("../src/productionQuota.js");
const { relayEvents } = await import("../src/events.js");
const { configureCinemaManager } = await import("../src/cinemaManager.js");
const {
  buildAgentDistribution,
  buildDeskSubTasks,
  enqueueDeskStudioJob,
  getDeskStudioJob,
} = await import("../src/tools.js");

test.after(() => {
  try {
    db.close();
  } catch {
    // Ignore close errors during test teardown.
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function createDeskApp() {
  const app = express();
  const deskRouter = express.Router();
  deskRouter.use(requireDeskCredential);
  deskRouter.use("/projects/:id", requireDeskProject);
  deskRouter.use(express.json());
  mountDeskStudio(deskRouter);
  deskRouter.use(handleDeskError);
  app.use("/api/desk/v1", deskRouter);
  return app;
}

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

function seedProjectWithWorkers(opts: {
  orchestrator?: "desk" | "cinema_manager";
  grantScope?: "read" | "write";
  workers: Array<{
    recipient: string;
    name: string;
    emailOwner: string;
    freePercent: number;
    live?: boolean;
  }>;
}) {
  const ownerId = randomUUID();
  const projectId = `proj_${randomUUID()}`;
  const sceneId = "scene-1";
  const now = new Date().toISOString();
  const deskToken = `sk-desk-${randomBytes(32).toString("base64url")}`;
  const credId = randomUUID();

  db.prepare(
    "INSERT OR IGNORE INTO owner_users (id, email, password_hash, role) VALUES (?, ?, 'unused', 'admin')",
  ).run(ownerId, `${ownerId}@test.invalid`);
  db.prepare(
    "INSERT INTO relay_desk_credentials (id, owner_id, issued_by, name, token_hash, can_create_projects, created_at) VALUES (?, ?, ?, 'test-cred', ?, 1, ?)",
  ).run(credId, ownerId, ownerId, sha256Hex(deskToken), now);

  const savedFile = saveGatewayFile({
    ownerId,
    uploaderKind: "owner",
    filename: "ref.png",
    mimeType: "image/png",
    buffer: Buffer.from("png-ref"),
  });

  for (const w of opts.workers) {
    db.prepare(
      `INSERT INTO relay_muses (
         id, owner_id, recipient, name, token_hash, cap_chat, cap_image, cap_video,
         setup_done, last_claim_at, email_owner, created_at
       ) VALUES (?, ?, ?, ?, ?, 1, 1, 1, 1, ?, ?, ?)`,
    ).run(
      randomUUID(),
      ownerId,
      w.recipient,
      w.name,
      createHash("sha256").update(randomUUID()).digest("hex"),
      w.live === false ? null : now,
      w.emailOwner,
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
      w.recipient,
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
          weekly_remaining_percent: w.freePercent,
          additional_tokens_remaining: 0,
        },
      }),
      now,
    );
  }

  const sceneState = {
    id: sceneId,
    plan: {
      id: sceneId,
      nameVi: "Scene 1",
      role: "hook",
      durationSeconds: 8,
      startPrompt: "A wide establishing shot",
      endPrompt: "A close-up reaction shot",
      videoPrompt: "Smooth dolly in",
    },
    startFrame: { prompt: "A wide establishing shot" },
    endFrame: { prompt: "A close-up reaction shot" },
    video: { customVideoPrompt: "Smooth dolly in" },
  };

  db.prepare(
    `INSERT INTO relay_tool_projects (
       id, owner_id, tool_id, name, orchestrator, openai_agent_id, muse_recipients_json,
       state_json, state_revision, rr_cursors_json, created_at, updated_at
     ) VALUES (?, ?, 'cinemaflow', 'Worker Progress Test', ?, 'agent_test', ?, ?, 0, '{"image":0,"video":0}', ?, ?)`,
  ).run(
    projectId,
    ownerId,
    opts.orchestrator ?? "desk",
    JSON.stringify(opts.workers.map((w) => w.recipient)),
    JSON.stringify({ scenes: [sceneState], storyboard: { scenes: [sceneState.plan] } }),
    now,
    now,
  );

  db.prepare(
    "INSERT INTO relay_desk_project_grants (credential_id, project_id, scope) VALUES (?, ?, ?)",
  ).run(credId, projectId, opts.grantScope ?? "write");

  const refAssetId = attachDeskAsset(projectId, savedFile.id, sceneId, "reference");

  return {
    ownerId,
    projectId,
    sceneId,
    credId,
    deskToken,
    refAssetId,
    cleanup: () => {
      clearWorkerCooldownsForTest();
      unlinkGatewayDiskFiles([savedFile.gwPath]);
      db.prepare("DELETE FROM relay_cinema_jobs WHERE owner_id = ?").run(ownerId);
      db.prepare("DELETE FROM relay_cinema_managers WHERE project_id = ?").run(projectId);
      db.prepare("DELETE FROM relay_results WHERE owner_id = ?").run(ownerId);
      db.prepare("DELETE FROM relay_messages WHERE owner_id = ?").run(ownerId);
      db.prepare("DELETE FROM relay_image_jobs WHERE owner_id = ?").run(ownerId);
      db.prepare("DELETE FROM relay_tool_generation_jobs WHERE owner_id = ?").run(ownerId);
      db.prepare("DELETE FROM relay_desk_project_grants WHERE project_id = ?").run(projectId);
      db.prepare("DELETE FROM relay_desk_credentials WHERE id = ?").run(credId);
      db.prepare("DELETE FROM relay_desk_assets WHERE project_id = ?").run(projectId);
      db.prepare("DELETE FROM relay_tool_projects WHERE id = ?").run(projectId);
      db.prepare("DELETE FROM relay_muses WHERE owner_id = ?").run(ownerId);
      db.prepare("DELETE FROM relay_files WHERE owner_id = ?").run(ownerId);
    },
  };
}

async function waitForPendingSlotMessages(
  ownerId: string,
  jobId: string,
  expectedCount: number,
  timeoutMs = 3000,
): Promise<Array<{ index: number; recipient: string; muse_name: string; message_id: string }>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const row = db
      .prepare("SELECT jobs_meta_json FROM relay_tool_generation_jobs WHERE id = ?")
      .get(jobId) as { jobs_meta_json: string } | undefined;
    if (row) {
      const metas = JSON.parse(row.jobs_meta_json) as Array<{
        index: number;
        recipient: string;
        muse_name: string;
        message_id?: string;
      }>;
      const linked = metas.filter((m) => typeof m.message_id === "string" && m.message_id.length > 0);
      if (linked.length >= expectedCount) {
        return linked.map((m) => ({
          index: m.index,
          recipient: m.recipient,
          muse_name: m.muse_name,
          message_id: m.message_id!,
        }));
      }
    }
    await delay(20);
  }
  throw new Error(`Timed out waiting for ${expectedCount} slot messages on job ${jobId}`);
}

async function waitForSlotReassignedMessage(
  jobId: string,
  slotIndex: number,
  previousRecipient: string,
  timeoutMs = 3000,
): Promise<{ recipient: string; muse_name: string; message_id: string }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const row = db
      .prepare("SELECT jobs_meta_json FROM relay_tool_generation_jobs WHERE id = ?")
      .get(jobId) as { jobs_meta_json: string } | undefined;
    if (row) {
      const metas = JSON.parse(row.jobs_meta_json) as Array<{
        index: number;
        recipient: string;
        muse_name: string;
        message_id?: string;
        reassigned?: boolean;
      }>;
      const slot = metas.find((m) => m.index === slotIndex);
      if (
        slot &&
        slot.reassigned === true &&
        slot.recipient &&
        slot.recipient !== previousRecipient &&
        slot.message_id
      ) {
        return {
          recipient: slot.recipient,
          muse_name: slot.muse_name,
          message_id: slot.message_id,
        };
      }
    }
    await delay(20);
  }
  throw new Error(`Timed out waiting for slot ${slotIndex} reassignment on job ${jobId}`);
}

function submitMessageResultById(
  ownerId: string,
  messageId: string,
  result: { status: "done" | "failed"; filePaths?: string[]; error?: string },
) {
  const now = new Date().toISOString();
  db.prepare("UPDATE relay_messages SET status = ?, completed_at = ? WHERE id = ? AND owner_id = ?").run(
    result.status,
    now,
    messageId,
    ownerId,
  );
  db.prepare(
    `INSERT INTO relay_results (id, message_id, owner_id, status, output, error, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    randomUUID(),
    messageId,
    ownerId,
    result.status,
    JSON.stringify({ file_paths: result.filePaths ?? [] }),
    result.error ?? null,
    now,
  );
  relayEvents.emitMessageResult(messageId);
}

test("6-task Desk job exposes queued (null agents), running, agentDistribution, reassigned failover, succeeded, failed, timeout, and stable taskId/index across polls", async () => {
  const workers = Array.from({ length: 6 }, (_, i) => ({
    recipient: randomUUID(),
    name: `Worker-${i + 1}`,
    emailOwner: `w${i + 1}@company.com`,
    freePercent: 90 - i * 5,
    live: i === 0, // 1 live worker (max 3 active tasks) -> 3 running + 3 queued
  }));
  const seeded = seedProjectWithWorkers({ workers });
  const app = createDeskApp();

  try {
    // Part A: enqueue 6-slot job with 1 live worker -> 3 running on Worker-1 + 3 queued (agentId/agentName null)
    const queuedJob = enqueueDeskStudioJob(seeded.projectId, seeded.ownerId, {
      kind: "image",
      node_type: "start",
      scene_id: seeded.sceneId,
      count: 6,
      review_candidates: true,
    });

    const queuedFetch = await invokeExpressJson(
      app,
      "GET",
      `/api/desk/v1/projects/${seeded.projectId}/jobs/${queuedJob.jobId}`,
      seeded.deskToken,
    );
    assert.equal(queuedFetch.status, 200);
    const qDto = queuedFetch.body.job;
    assert.equal(qDto.worker_count, 6);
    assert.equal(qDto.subTasks.length, 6);
    assert.deepEqual(
      qDto.subTasks.map((t: any) => t.index),
      [0, 1, 2, 3, 4, 5],
    );
    assert.deepEqual(
      qDto.subTasks.map((t: any) => t.taskId),
      [0, 1, 2, 3, 4, 5].map((i) => `${queuedJob.jobId}:${i}`),
    );
    for (let i = 0; i < 3; i++) {
      assert.equal(qDto.subTasks[i].status, "running");
      assert.equal(qDto.subTasks[i].agentId, workers[0]!.recipient);
      assert.equal(qDto.subTasks[i].agentName, "Worker-1");
      assert.equal(qDto.subTasks[i].errorCode, null);
      assert.equal(qDto.subTasks[i].errorMessage, null);
    }
    for (let i = 3; i < 6; i++) {
      assert.equal(qDto.subTasks[i].status, "queued");
      assert.equal(qDto.subTasks[i].agentId, null);
      assert.equal(qDto.subTasks[i].agentName, null);
      assert.equal(qDto.subTasks[i].errorCode, null);
      assert.equal(qDto.subTasks[i].errorMessage, null);
    }
    assert.deepEqual(qDto.agentDistribution, {
      "Worker-1": 3,
    });

    // Cancel queued job so we can start a fresh 6-slot running job with 7 live workers
    const cancelRes = await invokeExpressJson(
      app,
      "POST",
      `/api/desk/v1/projects/${seeded.projectId}/jobs/${queuedJob.jobId}/cancel`,
      seeded.deskToken,
    );
    assert.equal(cancelRes.status, 200);
    assert.equal(cancelRes.body.job.status, "cancelled");
    assert.deepEqual(cancelRes.body.job.agentDistribution, {});
    for (const t of cancelRes.body.job.subTasks) {
      assert.equal(t.status, "failed");
      assert.equal(t.errorCode, "job_cancelled");
      assert.equal(t.errorMessage, "Job was cancelled.");
    }
  } finally {
    seeded.cleanup();
  }

  // Part B: 7 equal-tier live workers, 6-slot job -> running, failover reassignment to W-7, succeeded, failed, timeout
  const workers7 = Array.from({ length: 7 }, (_, i) => ({
    recipient: randomUUID(),
    name: `W-${i + 1}`,
    emailOwner: `w${i + 1}@company.com`,
    freePercent: 90,
    live: true,
  }));
  const seeded7 = seedProjectWithWorkers({ workers: workers7 });
  let job7Id: string | null = null;

  try {
    const job = enqueueDeskStudioJob(seeded7.projectId, seeded7.ownerId, {
      kind: "image",
      node_type: "start",
      scene_id: seeded7.sceneId,
      count: 6,
      review_candidates: true,
    });
    job7Id = job.jobId;
    job.launch();

    const initialSlots = await waitForPendingSlotMessages(seeded7.ownerId, job.jobId, 6);
    const slotByIndex = new Map(initialSlots.map((s) => [s.index, s]));
    const assignedRecipients = new Set(initialSlots.map((s) => s.recipient));
    const spareWorker = workers7.find((w) => !assignedRecipients.has(w.recipient))!;
    assert.ok(spareWorker, "Expected 1 spare worker not used in initial 6 slots");

    // Poll list & detail while all 6 are running
    const listDuringRun = await invokeExpressJson(
      app,
      "GET",
      `/api/desk/v1/projects/${seeded7.projectId}/jobs`,
      seeded7.deskToken,
    );
    assert.equal(listDuringRun.status, 200);
    const listedRunning = listDuringRun.body.jobs.find((j: any) => j.id === job.jobId);
    assert.ok(listedRunning);
    assert.equal(listedRunning.subTasks.length, 6);
    assert.equal(
      Object.values(listedRunning.agentDistribution as Record<string, number>).reduce((a, b) => a + b, 0),
      6,
    );

    const outFiles = [0, 2, 4, 5].map((i) =>
      saveGatewayFile({
        ownerId: seeded7.ownerId,
        uploaderKind: "muse",
        filename: `out-${i}.png`,
        mimeType: "image/png",
        buffer: Buffer.from(`out-${i}`),
      }),
    );

    try {
      // Slot 0: claim -> processing -> succeeded
      const slot0 = slotByIndex.get(0)!;
      db.prepare("UPDATE relay_messages SET status = 'processing', claimed_at = ? WHERE id = ?").run(
        new Date().toISOString(),
        slot0.message_id,
      );
      submitMessageResultById(seeded7.ownerId, slot0.message_id, {
        status: "done",
        filePaths: [outFiles[0]!.gwPath],
      });

      // Slot 1: non-retryable content policy failure -> failed
      const slot1 = slotByIndex.get(1)!;
      submitMessageResultById(seeded7.ownerId, slot1.message_id, {
        status: "failed",
        error: "safety_check_failed: blocked",
      });

      // Slot 2: retryable timeout -> triggers failover to unused spareWorker!
      const slot2 = slotByIndex.get(2)!;
      submitMessageResultById(seeded7.ownerId, slot2.message_id, {
        status: "failed",
        error: "job_timeout_300s",
      });

      const reassignedSlot2 = await waitForSlotReassignedMessage(job.jobId, 2, slot2.recipient);
      assert.equal(reassignedSlot2.recipient, spareWorker.recipient);
      assert.equal(reassignedSlot2.muse_name, spareWorker.name);

      // Before spareWorker claims (message is still 'pending'), subTasks[2] must be 'reassigned' with spareWorker and stable taskId/index
      const midPoll = await invokeExpressJson(
        app,
        "GET",
        `/api/desk/v1/projects/${seeded7.projectId}/jobs/${job.jobId}`,
        seeded7.deskToken,
      );
      assert.equal(midPoll.status, 200);
      const midJob = midPoll.body.job;
      assert.equal(midJob.subTasks[0].status, "succeeded");
      assert.equal(midJob.subTasks[1].status, "failed");
      assert.equal(midJob.subTasks[1].errorCode, "content_policy_rejected");
      assert.equal(midJob.subTasks[2].index, 2);
      assert.equal(midJob.subTasks[2].taskId, `${job.jobId}:2`);
      assert.equal(midJob.subTasks[2].status, "reassigned");
      assert.equal(midJob.subTasks[2].agentId, reassignedSlot2.recipient);
      assert.equal(midJob.subTasks[2].agentName, spareWorker.name);
      assert.equal(midJob.agentDistribution[spareWorker.name], 1);
      assert.equal(midJob.agentDistribution[slot2.muse_name], undefined);
      assert.equal(midJob.agentDistribution[slot0.muse_name], undefined);
      assert.equal(midJob.agentDistribution[slot1.muse_name], undefined);

      // Once spareWorker claims (processing), subTasks[2] transitions from reassigned -> running
      db.prepare("UPDATE relay_messages SET status = 'processing', claimed_at = ? WHERE id = ?").run(
        new Date().toISOString(),
        reassignedSlot2.message_id,
      );
      const claimedPoll = await invokeExpressJson(
        app,
        "GET",
        `/api/desk/v1/projects/${seeded7.projectId}/jobs/${job.jobId}`,
        seeded7.deskToken,
      );
      assert.equal(claimedPoll.body.job.subTasks[2].status, "running");
      assert.equal(claimedPoll.body.job.subTasks[2].agentId, reassignedSlot2.recipient);
      assert.equal(claimedPoll.body.job.subTasks[2].agentName, spareWorker.name);

      // Complete slots 4, 5, and reassigned slot 2
      submitMessageResultById(seeded7.ownerId, slotByIndex.get(4)!.message_id, {
        status: "done",
        filePaths: [outFiles[2]!.gwPath],
      });
      submitMessageResultById(seeded7.ownerId, slotByIndex.get(5)!.message_id, {
        status: "done",
        filePaths: [outFiles[3]!.gwPath],
      });
      submitMessageResultById(seeded7.ownerId, reassignedSlot2.message_id, {
        status: "done",
        filePaths: [outFiles[1]!.gwPath],
      });

      // Slot 3: fail with timeout across failover hops until exhausted -> final subTasks[3].status === "timeout"
      const slot3 = slotByIndex.get(3)!;
      submitMessageResultById(seeded7.ownerId, slot3.message_id, {
        status: "failed",
        error: "job_timeout_300s",
      });

      const deadline = Date.now() + 5000;
      let finalJob: any;
      while (Date.now() < deadline) {
        const dto = getDeskStudioJob(seeded7.projectId, seeded7.ownerId, job.jobId);
        if (dto.status === "succeeded" || dto.status === "failed" || dto.status === "cancelled") {
          finalJob = dto;
          break;
        }
        const pendingMsgs = db
          .prepare(
            "SELECT id FROM relay_messages WHERE owner_id = ? AND status = 'pending' AND action = 'image'",
          )
          .all(seeded7.ownerId) as Array<{ id: string }>;
        for (const pm of pendingMsgs) {
          submitMessageResultById(seeded7.ownerId, pm.id, {
            status: "failed",
            error: "job_timeout_300s",
          });
        }
        await delay(20);
      }

      assert.ok(finalJob, "6-slot job must reach terminal state");
      const finalGet = await invokeExpressJson(
        app,
        "GET",
        `/api/desk/v1/projects/${seeded7.projectId}/jobs/${job.jobId}`,
        seeded7.deskToken,
      );
      assert.equal(finalGet.status, 200);
      const terminal = finalGet.body.job;
      assert.equal(terminal.subTasks.length, 6);
      assert.deepEqual(
        terminal.subTasks.map((t: any) => t.index),
        [0, 1, 2, 3, 4, 5],
      );
      assert.deepEqual(
        terminal.subTasks.map((t: any) => t.taskId),
        [0, 1, 2, 3, 4, 5].map((i) => `${job.jobId}:${i}`),
      );
      assert.equal(terminal.subTasks[0].status, "succeeded");
      assert.equal(terminal.subTasks[1].status, "failed");
      assert.equal(terminal.subTasks[1].errorCode, "content_policy_rejected");
      assert.equal(terminal.subTasks[2].status, "succeeded");
      assert.equal(terminal.subTasks[2].agentId, reassignedSlot2.recipient);
      assert.equal(terminal.subTasks[2].agentName, spareWorker.name);
      assert.equal(terminal.subTasks[3].status, "timeout");
      assert.equal(terminal.subTasks[3].errorCode, "worker_timeout");
      assert.ok(terminal.subTasks[3].errorMessage);
      assert.equal(terminal.subTasks[4].status, "succeeded");
      assert.equal(terminal.subTasks[5].status, "succeeded");
      assert.deepEqual(terminal.agentDistribution, {});
      for (const task of terminal.subTasks) {
        assert.ok(!Number.isNaN(Date.parse(task.updatedAt)), `invalid updatedAt: ${task.updatedAt}`);
      }
    } finally {
      unlinkGatewayDiskFiles(outFiles.map((f) => f.gwPath));
    }
  } finally {
    if (job7Id) {
      try {
        getDeskStudioJob(seeded7.projectId, seeded7.ownerId, job7Id, true);
      } catch {
        // Ignore if already terminal or cleaned up.
      }
    }
    await delay(30);
    seeded7.cleanup();
  }
});

test("buildDeskSubTasks enforces owner_id scoping on relay_messages / relay_image_jobs and handles unassigned reassigned + image job stages", () => {
  const ownerA = randomUUID();
  const ownerB = randomUUID();
  const foreignMsgId = randomUUID();
  const ownedImgJobId = randomUUID();
  const foreignImgJobId = randomUUID();
  const now = new Date().toISOString();
  const newerIso = new Date(Date.now() + 5000).toISOString();
  const jobId = randomUUID();

  try {
    db.prepare(
      `INSERT INTO relay_messages (id, owner_id, recipient, action, params, status, nonce, expires_at, expires_at_unix, signature, claimed_at, created_at)
       VALUES (?, ?, 'nyx', 'image', '{}', 'processing', ?, ?, ?, 'sig', ?, ?)`,
    ).run(foreignMsgId, ownerB, randomUUID(), newerIso, Math.floor(Date.now() / 1000) + 3600, newerIso, now);

    db.prepare(
      `INSERT INTO relay_image_jobs (
         id, owner_id, actor_id, conversation_id, agent_id, client_request_id, request_hash,
         operation, prompt, status, stage, created_at, updated_at
       ) VALUES (?, ?, ?, NULL, 'img-agent', ?, 'hash1', 'generate', 'prompt', 'running', 'generating', ?, ?)`,
    ).run(ownedImgJobId, ownerA, ownerA, randomUUID(), now, newerIso);

    db.prepare(
      `INSERT INTO relay_image_jobs (
         id, owner_id, actor_id, conversation_id, agent_id, client_request_id, request_hash,
         operation, prompt, status, stage, created_at, updated_at
       ) VALUES (?, ?, ?, NULL, 'img-agent', ?, 'hash2', 'generate', 'prompt', 'running', 'generating', ?, ?)`,
    ).run(foreignImgJobId, ownerB, ownerB, randomUUID(), now, newerIso);

    const row: ToolGenerationJobDbRow = {
      id: jobId,
      project_id: "proj-test",
      owner_id: ownerA,
      scene_index: 0,
      scene_id: "scene-1",
      result_asset_ids_json: "[]",
      cancel_requested_at: null,
      node_type: "start",
      kind: "image",
      status: "running",
      expected_count: 4,
      results_json: "[]",
      jobs_meta_json: JSON.stringify([
        // Slot 0: reassigned, no replacement yet -> agentId/agentName null, status reassigned
        { index: 0, recipient: "", muse_name: "", reassigned: true, updated_at: now },
        // Slot 1: reassigned with replacement, pointing at a FOREIGN owner's message -> must NOT see foreign 'processing' status!
        { index: 1, recipient: "worker-1", muse_name: "Worker One", message_id: foreignMsgId, reassigned: true, updated_at: now },
        // Slot 2: reassigned with replacement, pointing at an OWNED running relay_image_jobs -> transitions to 'running'
        { index: 2, recipient: "worker-2", muse_name: "Worker Two", image_job_id: ownedImgJobId, reassigned: true, updated_at: now },
        // Slot 3: reassigned with replacement, pointing at a FOREIGN owner's image job -> stays 'reassigned'
        { index: 3, recipient: "worker-3", muse_name: "Worker Three", image_job_id: foreignImgJobId, reassigned: true, updated_at: now },
      ]),
      last_state_revision: 0,
      error: null,
      created_at: now,
      updated_at: now,
    };

    const subTasks = buildDeskSubTasks(row);
    assert.equal(subTasks.length, 4);
    assert.deepEqual(subTasks[0], {
      index: 0,
      taskId: `${jobId}:0`,
      agentId: null,
      agentName: null,
      status: "reassigned",
      updatedAt: now,
      errorCode: null,
      errorMessage: null,
    });
    assert.equal(subTasks[1]!.status, "reassigned");
    assert.equal(subTasks[1]!.updatedAt, now);
    assert.equal(subTasks[2]!.status, "running");
    assert.equal(subTasks[2]!.updatedAt, newerIso);
    assert.equal(subTasks[3]!.status, "reassigned");
    assert.equal(subTasks[3]!.updatedAt, now);

    assert.deepEqual(buildAgentDistribution(subTasks), {
      "Worker One": 1,
      "Worker Two": 1,
      "Worker Three": 1,
    });
  } finally {
    db.prepare("DELETE FROM relay_image_jobs WHERE id IN (?, ?)").run(ownedImgJobId, foreignImgJobId);
    db.prepare("DELETE FROM relay_messages WHERE id = ?").run(foreignMsgId);
  }
});

test("Cross-project and cross-owner access boundaries enforce 404/403 on job status and cancel routes", async () => {
  const seededA = seedProjectWithWorkers({
    workers: [{ recipient: randomUUID(), name: "A-Worker", emailOwner: "a@company.com", freePercent: 90 }],
  });
  const seededB = seedProjectWithWorkers({
    workers: [{ recipient: randomUUID(), name: "B-Worker", emailOwner: "b@company.com", freePercent: 90 }],
  });
  const seededReadOnly = seedProjectWithWorkers({
    grantScope: "read",
    workers: [{ recipient: randomUUID(), name: "R-Worker", emailOwner: "r@company.com", freePercent: 90 }],
  });
  const app = createDeskApp();

  try {
    const jobA = enqueueDeskStudioJob(seededA.projectId, seededA.ownerId, {
      kind: "image",
      node_type: "start",
      scene_id: seededA.sceneId,
      count: 1,
    });
    const jobB = enqueueDeskStudioJob(seededB.projectId, seededB.ownerId, {
      kind: "image",
      node_type: "start",
      scene_id: seededB.sceneId,
      count: 1,
    });
    const jobReadOnly = enqueueDeskStudioJob(seededReadOnly.projectId, seededReadOnly.ownerId, {
      kind: "image",
      node_type: "start",
      scene_id: seededReadOnly.sceneId,
      count: 1,
    });

    // Cross-owner project list/read -> 404
    const crossList = await invokeExpressJson(
      app,
      "GET",
      `/api/desk/v1/projects/${seededB.projectId}/jobs`,
      seededA.deskToken,
    );
    assert.equal(crossList.status, 404);

    const crossDetail = await invokeExpressJson(
      app,
      "GET",
      `/api/desk/v1/projects/${seededB.projectId}/jobs/${jobB.jobId}`,
      seededA.deskToken,
    );
    assert.equal(crossDetail.status, 404);

    // Same-token authorized project A requesting Project B's jobId -> 404 job_not_found
    const crossJobOnOwnProject = await invokeExpressJson(
      app,
      "GET",
      `/api/desk/v1/projects/${seededA.projectId}/jobs/${jobB.jobId}`,
      seededA.deskToken,
    );
    assert.equal(crossJobOnOwnProject.status, 404);
    assert.equal(crossJobOnOwnProject.body.error, "job_not_found");

    // Read-only grant can GET job status, but POST cancel returns 403 project_write_required
    const readOk = await invokeExpressJson(
      app,
      "GET",
      `/api/desk/v1/projects/${seededReadOnly.projectId}/jobs/${jobReadOnly.jobId}`,
      seededReadOnly.deskToken,
    );
    assert.equal(readOk.status, 200);
    assert.equal(readOk.body.job.subTasks.length, 1);

    const cancelForbidden = await invokeExpressJson(
      app,
      "POST",
      `/api/desk/v1/projects/${seededReadOnly.projectId}/jobs/${jobReadOnly.jobId}/cancel`,
      seededReadOnly.deskToken,
    );
    assert.equal(cancelForbidden.status, 403);
    assert.equal(cancelForbidden.body.error, "project_write_required");

    // Cleanly cancel jobs before cleanup
    await invokeExpressJson(
      app,
      "POST",
      `/api/desk/v1/projects/${seededA.projectId}/jobs/${jobA.jobId}/cancel`,
      seededA.deskToken,
    );
    await invokeExpressJson(
      app,
      "POST",
      `/api/desk/v1/projects/${seededB.projectId}/jobs/${jobB.jobId}/cancel`,
      seededB.deskToken,
    );
  } finally {
    seededA.cleanup();
    seededB.cleanup();
    seededReadOnly.cleanup();
  }
});

test("Cinema Manager job DTOs include uniform subTasks and agentDistribution", async () => {
  const w1 = { recipient: randomUUID(), name: "CM-Worker-1", emailOwner: "cm1@company.com", freePercent: 90 };
  const seeded = seedProjectWithWorkers({ orchestrator: "cinema_manager", workers: [w1] });
  const app = createDeskApp();
  const now = new Date().toISOString();

  const runningJobId = randomUUID();
  const unassignedQueuedJobId = randomUUID();
  const timeoutJobId = randomUUID();
  const approvedJobId = randomUUID();
  const outFile = saveGatewayFile({
    ownerId: seeded.ownerId,
    uploaderKind: "muse",
    filename: "cm-approved.png",
    mimeType: "image/png",
    buffer: Buffer.from("cm-approved"),
  });

  try {
    configureCinemaManager(seeded.projectId, seeded.ownerId, true);
    db.prepare(
      "UPDATE relay_cinema_managers SET status = 'running', progress_json = ? WHERE project_id = ?",
    ).run(JSON.stringify({ epoch: 1, jobs: {}, nodes: {}, pendingQa: {} }), seeded.projectId);

    const expiresIso = new Date(Date.now() + 3600_000).toISOString();
    const expiresUnix = Math.floor(Date.now() / 1000) + 3600;

    // 1. Assigned message still 'pending' -> subTasks[0] must be 'running' (queued never has non-null agents)
    db.prepare(
      `INSERT INTO relay_messages (id, owner_id, recipient, action, params, status, nonce, expires_at, expires_at_unix, signature, created_at)
       VALUES (?, ?, ?, 'image', '{}', 'pending', ?, ?, ?, 'sig', ?)`,
    ).run(runningJobId, seeded.ownerId, w1.recipient, randomUUID(), expiresIso, expiresUnix, now);
    db.prepare(
      `INSERT INTO relay_cinema_jobs (id, project_id, owner_id, scene_id, target_key, metadata_json, created_at)
       VALUES (?, ?, ?, ?, '0:startFrame', ?, ?)`,
    ).run(
      runningJobId,
      seeded.projectId,
      seeded.ownerId,
      seeded.sceneId,
      JSON.stringify({
        id: runningJobId,
        scene: 0,
        node: "startFrame",
        kind: "image",
        recipient: w1.recipient,
        museName: w1.name,
        prompt: "p",
        refs: [],
        startedAt: Date.now(),
      }),
      now,
    );

    // 2. Unassigned job -> subTasks[0] is 'queued' with null agentId/agentName
    db.prepare(
      `INSERT INTO relay_cinema_jobs (id, project_id, owner_id, scene_id, target_key, metadata_json, created_at)
       VALUES (?, ?, ?, ?, '0:endFrame', ?, ?)`,
    ).run(
      unassignedQueuedJobId,
      seeded.projectId,
      seeded.ownerId,
      seeded.sceneId,
      JSON.stringify({
        id: unassignedQueuedJobId,
        scene: 0,
        node: "endFrame",
        kind: "image",
        recipient: "",
        museName: "",
        prompt: "p",
        refs: [],
        startedAt: Date.now(),
      }),
      now,
    );

    // 3. Timed out job -> subTasks[0] is 'timeout' with worker_timeout
    db.prepare(
      `INSERT INTO relay_messages (id, owner_id, recipient, action, params, status, nonce, expires_at, expires_at_unix, signature, completed_at, created_at)
       VALUES (?, ?, ?, 'video', '{}', 'failed', ?, ?, ?, 'sig', ?, ?)`,
    ).run(timeoutJobId, seeded.ownerId, w1.recipient, randomUUID(), expiresIso, expiresUnix, now, now);
    db.prepare(
      `INSERT INTO relay_results (id, message_id, owner_id, status, output, error, created_at)
       VALUES (?, ?, ?, 'failed', '{}', 'job_timeout_300s', ?)`,
    ).run(randomUUID(), timeoutJobId, seeded.ownerId, now);
    db.prepare(
      `INSERT INTO relay_cinema_jobs (id, project_id, owner_id, scene_id, target_key, metadata_json, created_at)
       VALUES (?, ?, ?, ?, '0:video', ?, ?)`,
    ).run(
      timeoutJobId,
      seeded.projectId,
      seeded.ownerId,
      seeded.sceneId,
      JSON.stringify({
        id: timeoutJobId,
        scene: 0,
        node: "video",
        kind: "video",
        recipient: w1.recipient,
        museName: w1.name,
        prompt: "p",
        refs: [],
        startedAt: Date.now(),
      }),
      now,
    );

    // 4. Approved/selected job -> subTasks[0] is 'succeeded', agentDistribution is {}
    const stateRow = db
      .prepare("SELECT state_json FROM relay_tool_projects WHERE id = ?")
      .get(seeded.projectId) as { state_json: string };
    const state = JSON.parse(stateRow.state_json);
    state.scenes[0].startFrame.selected = { id: approvedJobId, file_path: outFile.gwPath };
    db.prepare("UPDATE relay_tool_projects SET state_json = ? WHERE id = ?").run(
      JSON.stringify(state),
      seeded.projectId,
    );
    db.prepare(
      `INSERT INTO relay_messages (id, owner_id, recipient, action, params, status, nonce, expires_at, expires_at_unix, signature, completed_at, created_at)
       VALUES (?, ?, ?, 'image', '{}', 'done', ?, ?, ?, 'sig', ?, ?)`,
    ).run(approvedJobId, seeded.ownerId, w1.recipient, randomUUID(), expiresIso, expiresUnix, now, now);
    db.prepare(
      `INSERT INTO relay_cinema_jobs (id, project_id, owner_id, scene_id, target_key, metadata_json, qa_status, created_at)
       VALUES (?, ?, ?, ?, '0:startFrame', ?, 'approved', ?)`,
    ).run(
      approvedJobId,
      seeded.projectId,
      seeded.ownerId,
      seeded.sceneId,
      JSON.stringify({
        id: approvedJobId,
        scene: 0,
        node: "startFrame",
        kind: "image",
        recipient: w1.recipient,
        museName: w1.name,
        prompt: "p",
        refs: [],
        startedAt: Date.now(),
      }),
      now,
    );

    const listRes = await invokeExpressJson(
      app,
      "GET",
      `/api/desk/v1/projects/${seeded.projectId}/jobs`,
      seeded.deskToken,
    );
    assert.equal(listRes.status, 200);
    const byId = new Map<string, any>((listRes.body.jobs as any[]).map((j) => [j.id, j]));

    const runningDto = byId.get(runningJobId);
    assert.ok(runningDto);
    assert.equal(runningDto.subTasks.length, 1);
    assert.deepEqual(runningDto.subTasks[0], {
      index: 0,
      taskId: `${runningJobId}:0`,
      agentId: w1.recipient,
      agentName: w1.name,
      status: "running",
      updatedAt: runningDto.subTasks[0].updatedAt,
      errorCode: null,
      errorMessage: null,
    });
    assert.deepEqual(runningDto.agentDistribution, { [w1.name]: 1 });

    const queuedDto = byId.get(unassignedQueuedJobId);
    assert.ok(queuedDto);
    assert.equal(queuedDto.subTasks[0].status, "queued");
    assert.equal(queuedDto.subTasks[0].agentId, null);
    assert.equal(queuedDto.subTasks[0].agentName, null);
    assert.deepEqual(queuedDto.agentDistribution, {});

    const timeoutDto = byId.get(timeoutJobId);
    assert.ok(timeoutDto);
    assert.equal(timeoutDto.subTasks[0].status, "timeout");
    assert.equal(timeoutDto.subTasks[0].errorCode, "worker_timeout");
    assert.ok(timeoutDto.subTasks[0].errorMessage);
    assert.deepEqual(timeoutDto.agentDistribution, {});

    const approvedDto = byId.get(approvedJobId);
    assert.ok(approvedDto);
    assert.equal(approvedDto.subTasks[0].status, "succeeded");
    assert.equal(approvedDto.subTasks[0].agentId, w1.recipient);
    assert.equal(approvedDto.subTasks[0].agentName, w1.name);
    assert.deepEqual(approvedDto.agentDistribution, {});

    const detailRes = await invokeExpressJson(
      app,
      "GET",
      `/api/desk/v1/projects/${seeded.projectId}/jobs/${runningJobId}`,
      seeded.deskToken,
    );
    assert.equal(detailRes.status, 200);
    assert.deepEqual(detailRes.body.job.subTasks, runningDto.subTasks);
    assert.deepEqual(detailRes.body.job.agentDistribution, { [w1.name]: 1 });
  } finally {
    unlinkGatewayDiskFiles([outFile.gwPath]);
    seeded.cleanup();
  }
});
