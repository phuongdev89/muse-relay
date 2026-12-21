import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-project-dispatch-group-"));
process.env.RELAY_ENABLE_LEGACY_HELPER = "true";
process.env.RELAY_DB_PATH = path.join(tmpDir, "test-relay.db");
process.env.RELAY_FILES_DIR = path.join(tmpDir, "files");
process.env.RELAY_SIGNING_SECRET ??= "project-dispatch-group-test-secret";
process.env.FREEZE_SUBMIT = "false";
process.env.RELAY_OWNER_ID = "";

const { db } = await import("../src/db.js");
const { sha256Hex } = await import("../src/relay/crypto.js");
const { attachDeskAsset } = await import("../src/deskAssetStore.js");
const { saveGatewayFile, unlinkGatewayDiskFiles } = await import("../src/files.js");
const {
  buildProjectDispatchKey,
  cancelProjectWaiters,
  cinemaManagerInfo,
  configureCinemaManager,
  ensureCinemaManagerConversation,
  logGroupedProjectDispatch,
  runCinemaManager,
  stopCinemaManagers,
  waitForIdleCinemaManagersForTest,
} = await import("../src/cinemaManager.js");
const { clearWorkerCooldownsForTest } = await import("../src/productionQuota.js");
const { claimMessage, resolveMuse, submitResult } = await import("../src/relay/queue.js");
const { buildGroupContext } = await import("../src/relay/groups.js");
const { mountProductionVerbose } = await import("../src/productionVerbose.js");
const { enqueueDeskStudioJob, mountTools } = await import("../src/tools.js");
const { relayEvents } = await import("../src/events.js");

const app = express();
app.use(express.json({ limit: "2mb" }));
mountTools(app);
mountProductionVerbose(app);

const server = http.createServer(app);
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const apiPort = (server.address() as { port: number }).port;
const baseUrl = `http://127.0.0.1:${apiPort}`;

const createdFiles: string[] = [];

test.after(async () => {
  relayEvents.emitRelayShutdown();
  stopCinemaManagers();
  await waitForIdleCinemaManagersForTest();
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  unlinkGatewayDiskFiles(createdFiles);
  await new Promise((r) => setTimeout(r, 100));
  try {
    db.close();
  } catch {
    // Ignore close errors during teardown.
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function createOwner() {
  const ownerId = randomUUID();
  const now = new Date().toISOString();
  const sessionToken = randomBytes(24).toString("base64url");
  db.prepare(
    "INSERT INTO owner_users (id, email, password_hash, role, created_at, updated_at) VALUES (?, ?, 'unused', 'admin', ?, ?)",
  ).run(ownerId, `${ownerId}@test.invalid`, now, now);
  db.prepare(
    "INSERT INTO owner_sessions (id, user_id, token_hash, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(
    randomUUID(),
    ownerId,
    sha256Hex(sessionToken),
    now,
    new Date(Date.now() + 3600_000).toISOString(),
    now,
  );
  return { ownerId, sessionToken };
}

function seedUsageReport(ownerId: string, recipient: string, freePercent = 90) {
  const usageId = randomUUID();
  const now = new Date().toISOString();
  const expIso = new Date(Date.now() + 3600_000).toISOString();
  db.prepare(
    `INSERT INTO relay_messages (id, owner_id, recipient, action, params, status, nonce, expires_at, expires_at_unix, signature, created_at)
     VALUES (?, ?, ?, 'command', ?, 'done', ?, ?, ?, 'sig', ?)`,
  ).run(
    usageId,
    ownerId,
    recipient,
    JSON.stringify({ command: "usage" }),
    randomUUID(),
    expIso,
    Math.floor(Date.now() / 1000) + 3600,
    now,
  );
  db.prepare(
    `INSERT INTO relay_results (id, message_id, owner_id, status, output, created_at)
     VALUES (?, ?, ?, 'done', ?, ?)`,
  ).run(
    randomUUID(),
    usageId,
    ownerId,
    JSON.stringify({
      notes: {
        weekly_remaining_percent: freePercent,
        additional_tokens_remaining: 1000,
      },
    }),
    now,
  );
}

function seedMuse(opts: {
  ownerId: string;
  name: string;
  emailOwner?: string;
  freePercent?: number;
  capImage?: boolean;
  capVideo?: boolean;
}) {
  const id = randomUUID();
  const recipient = randomUUID();
  const token = `tok-${randomBytes(16).toString("hex")}`;
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO relay_muses (
       id, owner_id, recipient, name, token_hash, cap_chat, cap_image, cap_video,
       setup_done, last_claim_at, email_owner, created_at
     ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, 1, ?, ?, ?)`,
  ).run(
    id,
    opts.ownerId,
    recipient,
    opts.name,
    createHash("sha256").update(token).digest("hex"),
    opts.capImage === false ? 0 : 1,
    opts.capVideo === false ? 0 : 1,
    now,
    opts.emailOwner ?? `${opts.name.toLowerCase().replace(/\s+/g, "")}@company.invalid`,
    now,
  );

  // Pre-seed completed usage report so quota ranking & gating are deterministic without waiting for /usage probes.
  seedUsageReport(opts.ownerId, recipient, opts.freePercent ?? 90);

  return { id, recipient, token, name: opts.name };
}

function createProject(opts: {
  ownerId: string;
  orchestrator?: "desk" | "cinema_manager";
  recipients: string[];
  genCountPerNode?: number;
  prompt?: string;
  openaiAgentId?: string | null;
}) {
  const projectId = randomUUID();
  const sceneId = "scene-1";
  const now = new Date().toISOString();
  const sceneState = {
    id: sceneId,
    plan: {
      id: sceneId,
      nameVi: "Cảnh 1",
      role: "hook",
      durationSeconds: 8,
      startPrompt: opts.prompt ?? "Sunrise over misty mountains",
      endPrompt: "Golden sunset ridge",
      videoPrompt: "Slow drone glide through morning mist",
    },
    startFrame: { prompt: opts.prompt ?? "Sunrise over misty mountains" },
    endFrame: { prompt: "Golden sunset ridge" },
    video: { customVideoPrompt: "Slow drone glide through morning mist" },
  };
  db.prepare(
    `INSERT INTO relay_tool_projects (
       id, owner_id, tool_id, name, orchestrator, openai_agent_id, muse_recipients_json,
       state_json, state_revision, rr_cursors_json, created_at, updated_at
     ) VALUES (?, ?, 'cinemaflow', 'Group Dispatch Test', ?, ?, ?, ?, 0, '{"image":0,"video":0}', ?, ?)`,
  ).run(
    projectId,
    opts.ownerId,
    opts.orchestrator ?? "desk",
    opts.openaiAgentId ?? "agent_test",
    JSON.stringify(opts.recipients),
    JSON.stringify({
      aspectRatio: "16:9",
      genCountPerNode: opts.genCountPerNode ?? 1,
      videoGenCountPerNode: 1,
      scenes: [sceneState],
      storyboard: { scenes: [sceneState.plan] },
    }),
    now,
    now,
  );
  return { projectId, sceneId };
}

function saveDummyFile(
  ownerId: string,
  name: string,
  museRecipient?: string,
  messageId?: string,
  claimId?: string,
) {
  const saved = saveGatewayFile(
    museRecipient
      ? {
          ownerId,
          uploaderKind: "muse",
          recipient: museRecipient,
          messageId: messageId ?? null,
          claimId: claimId ?? null,
          filename: name,
          mimeType: "image/png",
          buffer: Buffer.from(`dummy-${name}`),
        }
      : {
          ownerId,
          uploaderKind: "owner",
          filename: name,
          mimeType: "image/png",
          buffer: Buffer.from(`dummy-${name}`),
        },
  );
  createdFiles.push(saved.gwPath);
  return saved;
}

async function waitFor<T>(fn: () => T | null | undefined | false, label: string, timeoutMs = 5000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function waitForDeskJobDone(jobId: string, timeoutMs = 5000) {
  return waitFor(() => {
    const row = db
      .prepare("SELECT status, results_json FROM relay_tool_generation_jobs WHERE id = ?")
      .get(jobId) as { status: string; results_json: string } | undefined;
    return row && (row.status === "done" || row.status === "failed") ? row : null;
  }, `desk job ${jobId} completion`, timeoutMs);
}

function countGiaoViecRows(conversationId: string) {
  return db
    .prepare(
      `SELECT id, role, agent_ref, agent_name, content
       FROM relay_openai_messages
       WHERE conversation_id = ? AND content LIKE 'Giao việc %'
       ORDER BY created_at ASC, rowid ASC`,
    )
    .all(conversationId) as Array<{
    id: string;
    role: string;
    agent_ref: string | null;
    agent_name: string;
    content: string;
  }>;
}

test("1. Desk Studio x15 same prompt/context produces 1 grouped message tagging all 15 agents, keeps 15 separate jobs/results & verbose links", async () => {
  clearWorkerCooldownsForTest();
  const { ownerId, sessionToken } = createOwner();
  const muses = Array.from({ length: 15 }, (_, idx) =>
    seedMuse({
      ownerId,
      name: `Worker ${String(idx + 1).padStart(2, "0")}`,
      emailOwner: idx === 0 ? "top-nongmail@company.invalid" : `w${idx + 1}@gmail.com`,
      freePercent: 100 - idx,
    }),
  );
  const { projectId, sceneId } = createProject({
    ownerId,
    orchestrator: "desk",
    recipients: muses.map((m) => m.recipient),
  });
  const refFile = saveDummyFile(ownerId, "seed-ref.png");
  const refAssetId = attachDeskAsset(projectId, refFile.id, sceneId, "reference");
  const companion = ensureCinemaManagerConversation(projectId, ownerId, false);

  const enq = enqueueDeskStudioJob(projectId, ownerId, {
    scene_id: sceneId,
    kind: "image",
    node_type: "start",
    count: 15,
    reference_asset_ids: [refAssetId],
    review_candidates: false,
  });
  enq.launch();

  const msgs = await waitFor(() => {
    const rows = db
      .prepare(
        `SELECT id, recipient, action, params
         FROM relay_messages
         WHERE owner_id = ? AND action = 'image' AND json_extract(params, '$.thread_id') = ?`,
      )
      .all(ownerId, companion.conversation_id) as Array<{
      id: string;
      recipient: string;
      action: string;
      params: string;
    }>;
    return rows.length === 15 ? rows : null;
  }, "15 dispatched image relay_messages");

  // 1) All 15 relay_messages stay individual, count: 1 each, clean of sibling topology.
  const dispatchedRecipients = new Set(msgs.map((m) => m.recipient.toLowerCase()));
  assert.equal(dispatchedRecipients.size, 15, "all 15 distinct workers must receive one candidate");
  const initialJobRow = db
    .prepare("SELECT jobs_meta_json FROM relay_tool_generation_jobs WHERE id = ?")
    .get(enq.jobId) as { jobs_meta_json: string };
  const initialSlots = JSON.parse(initialJobRow.jobs_meta_json) as Array<{ index: number; recipient: string }>;
  assert.equal(
    initialSlots[0]!.recipient.toLowerCase(),
    muses[0]!.recipient.toLowerCase(),
    "dispatch policy priority 1 (highest quota + non-gmail) preserved",
  );
  for (const row of msgs) {
    const p = JSON.parse(row.params) as Record<string, unknown>;
    assert.equal(p.count, 1);
    assert.equal(typeof p.prompt, "string");
    assert.ok(!(p.prompt as string).includes("@Worker"), "agent payload never exposes sibling @tags");
  }

  // 2) Only ONE grouped "Giao việc" message in project chat tagging all 15 unique agents.
  const giaoViecRows = countGiaoViecRows(companion.conversation_id);
  assert.equal(giaoViecRows.length, 1, "x15 batch must create exactly 1 Giao việc chat row");
  const singleMsg = giaoViecRows[0]!;
  assert.equal(singleMsg.role, "owner");
  assert.ok(singleMsg.content.startsWith("Giao việc S01/startFrame → "));
  for (const m of muses) {
    assert.ok(
      singleMsg.content.includes(`@${m.name}`),
      `grouped message must tag @${m.name}`,
    );
  }

  // 3) Each of the 15 candidates completes independently and produces 15 candidate outputs.
  for (let i = 0; i < muses.length; i++) {
    const muse = muses[i]!;
    const resolved = resolveMuse(muse.token)!;
    const claimed = claimMessage(resolved, {});
    assert.ok(claimed.message, `muse ${muse.name} claims its job`);
    const outFile = saveDummyFile(
      ownerId,
      `out-${i}.png`,
      muse.recipient,
      claimed.message!.id,
      claimed.message!.claim_id,
    );
    const sub = await submitResult(resolved, {
      message_id: claimed.message!.id,
      claim_id: claimed.message!.claim_id,
      status: "done",
      output: { text: `Candidate ${i + 1}`, file_paths: [outFile.gwPath] },
    });
    assert.equal(sub.status, 200);
  }

  const jobRow = await waitForDeskJobDone(enq.jobId);
  assert.equal(jobRow.status, "done");
  assert.equal((JSON.parse(jobRow.results_json) as unknown[]).length, 15, "all 15 results persisted");
  assert.equal(countGiaoViecRows(companion.conversation_id).length, 1, "still 1 Giao việc row after completion");

  // 4) Verbose endpoint for the single grouped message exposes all 15 requests, responses, and exchanges.
  const vRes = await fetch(
    `${baseUrl}/api/conversations/${companion.conversation_id}/messages/${singleMsg.id}/verbose`,
    { headers: { Authorization: `Bearer ${sessionToken}` } },
  );
  assert.equal(vRes.status, 200);
  const vBody = (await vRes.json()) as { content: string };
  const vParsed = JSON.parse(vBody.content) as {
    request: Array<{ id: string }>;
    response: Array<{ message_id: string }>;
    exchanges: Array<{ related_message_id?: string }>;
  };
  assert.equal(vParsed.request.length, 15, "verbose exposes all 15 relay_messages");
  assert.equal(vParsed.response.length, 15, "verbose exposes all 15 relay_results");
  assert.equal(
    vParsed.exchanges.filter((e: { type?: string }) => e.type === "job_message").length,
    15,
    "verbose exposes all 15 job_message exchanges",
  );
});

test("2. Desk Studio x10 with 5 repeated agents deduplicates @tags and preserves separate counters & candidate slots", async () => {
  clearWorkerCooldownsForTest();
  const { ownerId } = createOwner();
  const muses = Array.from({ length: 5 }, (_, idx) =>
    seedMuse({
      ownerId,
      name: `Repeater ${idx + 1}`,
      freePercent: 95 - idx,
    }),
  );
  const { projectId, sceneId } = createProject({
    ownerId,
    orchestrator: "desk",
    recipients: muses.map((m) => m.recipient),
  });
  const companion = ensureCinemaManagerConversation(projectId, ownerId, false);

  const enq = enqueueDeskStudioJob(projectId, ownerId, {
    scene_id: sceneId,
    kind: "image",
    node_type: "start",
    count: 10,
    review_candidates: false,
  });
  enq.launch();

  const msgs = await waitFor(() => {
    const rows = db
      .prepare(
        `SELECT id, recipient FROM relay_messages
         WHERE owner_id = ? AND action = 'image' AND json_extract(params, '$.thread_id') = ?`,
      )
      .all(ownerId, companion.conversation_id) as Array<{ id: string; recipient: string }>;
    return rows.length === 10 ? rows : null;
  }, "10 repeated-agent desk messages");

  const giaoViecRows = countGiaoViecRows(companion.conversation_id);
  assert.equal(giaoViecRows.length, 1, "only 1 Giao việc message for 10 repeated-agent candidates");
  const headerLine = giaoViecRows[0]!.content.split("\n")[0] ?? "";
  const tags = headerLine
    .replace("Giao việc S01/startFrame → ", "")
    .split(", ")
    .map((s) => s.trim());
  assert.ok(giaoViecRows[0]!.content.includes("Prompt:"), "grouped Giao việc message must include actual prompt");
  assert.equal(tags.length, 5, "duplicate agents deduplicated to 5 unique tags");
  assert.equal(new Set(tags).size, 5);
  for (const m of muses) {
    assert.ok(tags.includes(`@${m.name}`));
  }

  // Complete all 10 claims across the 5 agents (2 claims per agent)
  for (let i = 0; i < msgs.length; i++) {
    const msg = msgs[i]!;
    const muse = muses.find((m) => m.recipient.toLowerCase() === msg.recipient.toLowerCase())!;
    const resolved = resolveMuse(muse.token)!;
    const claimed = claimMessage(resolved, {});
    assert.ok(claimed.message);
    const outFile = saveDummyFile(
      ownerId,
      `rep-${i}.png`,
      muse.recipient,
      claimed.message!.id,
      claimed.message!.claim_id,
    );
    const sub = await submitResult(resolved, {
      message_id: claimed.message!.id,
      claim_id: claimed.message!.claim_id,
      status: "done",
      output: { text: `Done ${i}`, file_paths: [outFile.gwPath] },
    });
    assert.equal(sub.status, 200);
  }

  const jobRow = await waitForDeskJobDone(enq.jobId);
  assert.equal(jobRow.status, "done");
  assert.equal((JSON.parse(jobRow.results_json) as unknown[]).length, 10);

  const totalImageCount = (
    db
      .prepare("SELECT SUM(gen_image_count) AS total FROM relay_muses WHERE owner_id = ?")
      .get(ownerId) as { total: number }
  ).total;
  assert.equal(totalImageCount, 10, "generation counters track all 10 individual runs");
});

test("3. Separate rounds/requests, prompts, references, params, kinds, targets, and threads never merge", async () => {
  clearWorkerCooldownsForTest();
  const { ownerId, sessionToken } = createOwner();
  const museA = seedMuse({ ownerId, name: "Alpha Muse", freePercent: 100 });
  const museB = seedMuse({ ownerId, name: "Beta Muse", freePercent: 90 });
  const p1 = createProject({ ownerId, orchestrator: "cinema_manager", recipients: [museA.recipient, museB.recipient] });
  const p2 = createProject({ ownerId, orchestrator: "cinema_manager", recipients: [museA.recipient, museB.recipient] });
  const conv1 = ensureCinemaManagerConversation(p1.projectId, ownerId, false).conversation_id;
  const conv2 = ensureCinemaManagerConversation(p2.projectId, ownerId, false).conversation_id;

  // Trigger two independent manual HTTP generate batches with IDENTICAL prompt/params/target -> must NOT merge!
  for (let round = 1; round <= 2; round++) {
    seedUsageReport(ownerId, museA.recipient, 100);
    seedUsageReport(ownerId, museB.recipient, 90);
    let earlyHttpErr: Error | null = null;
    const reqP = fetch(`${baseUrl}/api/tools/projects/${p1.projectId}/generate`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${sessionToken}`,
      },
      body: JSON.stringify({
        kind: "image",
        prompt: "Same prompt across two batches",
        aspect_ratio: "16:9",
        count: 1,
      }),
    }).then(async (r) => {
      if (!r.ok) {
        earlyHttpErr = new Error(`generate round ${round} HTTP ${r.status}: ${await r.text()}`);
      }
      return r;
    });
    const pendingMsg = await waitFor(() => {
      if (earlyHttpErr) throw earlyHttpErr;
      return db
        .prepare(
          `SELECT id, recipient FROM relay_messages
           WHERE owner_id = ? AND status = 'pending' AND action = 'image' AND json_extract(params, '$.thread_id') = ?`,
        )
        .get(ownerId, conv1) as { id: string; recipient: string } | undefined;
    }, `round ${round} pending msg`);
    const targetMuse = pendingMsg.recipient.toLowerCase() === museA.recipient.toLowerCase() ? museA : museB;
    const resolvedTarget = resolveMuse(targetMuse.token)!;
    let claimed = claimMessage(resolvedTarget, {});
    while (claimed.message && (claimed.message as { action: string }).action === "command") {
      await submitResult(resolvedTarget, {
        message_id: (claimed.message as { id: string }).id,
        claim_id: (claimed.message as { claim_id: string }).claim_id,
        status: "done",
        output: {
          text: JSON.stringify({
            command: "usage",
            plan: "Pro",
            weekly_used_percent: 0,
            weekly_remaining_percent: 100,
            weekly_reset_at: new Date().toISOString(),
            additional_tokens_used_percent: 0,
            additional_tokens_remaining: "0",
            checked_at: new Date().toISOString(),
          }),
        },
      });
      claimed = claimMessage(resolvedTarget, {});
    }
    assert.ok(claimed.message);
    assert.equal((claimed.message as { action: string }).action, "image");
    const outFile = saveDummyFile(
      ownerId,
      `round-${round}.png`,
      targetMuse.recipient,
      claimed.message!.id,
      claimed.message!.claim_id,
    );
    await submitResult(resolvedTarget, {
      message_id: claimed.message!.id,
      claim_id: claimed.message!.claim_id,
      status: "done",
      output: { text: `ok ${round}`, file_paths: [outFile.gwPath] },
    });
    const roundRes = await reqP;
    assert.equal(roundRes.status, 200);
    const roundJson = (await roundRes.json()) as { results: Array<{ file_paths: string[] }> };
    assert.equal(roundJson.results[0]?.file_paths.length, 1);
  }
  assert.equal(countGiaoViecRows(conv1).length, 2, "two independent batches keep 2 separate Giao việc rows");

  // Also test buildProjectDispatchKey + logGroupedProjectDispatch isolation across all dimensions even with shared batchToken.
  const baseCtx = {
    scope: "studio_dispatch" as const,
    batchToken: "shared-batch-probe",
    kind: "image" as const,
    imageModel: false,
    targetLabel: "S01/startFrame",
    prompt: "Prompt A",
    aspectRatio: "16:9",
    durationSeconds: null,
    videoMode: null,
    refs: ["gw://f1/a.png"],
  };
  const keys = [
    buildProjectDispatchKey({ ...baseCtx, projectId: p1.projectId, conversationId: conv1, role: "owner", actorRef: null }),
    buildProjectDispatchKey({ ...baseCtx, prompt: "Prompt B", projectId: p1.projectId, conversationId: conv1, role: "owner", actorRef: null }),
    buildProjectDispatchKey({ ...baseCtx, refs: ["gw://f2/b.png"], projectId: p1.projectId, conversationId: conv1, role: "owner", actorRef: null }),
    buildProjectDispatchKey({ ...baseCtx, aspectRatio: "9:16", projectId: p1.projectId, conversationId: conv1, role: "owner", actorRef: null }),
    buildProjectDispatchKey({ ...baseCtx, kind: "video", durationSeconds: 5, videoMode: "frames", projectId: p1.projectId, conversationId: conv1, role: "owner", actorRef: null }),
    buildProjectDispatchKey({ ...baseCtx, kind: "video", durationSeconds: 10, videoMode: "frames", projectId: p1.projectId, conversationId: conv1, role: "owner", actorRef: null }),
    buildProjectDispatchKey({ ...baseCtx, kind: "video", durationSeconds: 5, videoMode: "ingredients", projectId: p1.projectId, conversationId: conv1, role: "owner", actorRef: null }),
    buildProjectDispatchKey({ ...baseCtx, targetLabel: "S01/endFrame", projectId: p1.projectId, conversationId: conv1, role: "owner", actorRef: null }),
    buildProjectDispatchKey({ ...baseCtx, projectId: p2.projectId, conversationId: conv2, role: "owner", actorRef: null }),
    buildProjectDispatchKey({ ...baseCtx, role: "agent", actorRef: "openai-1", projectId: p1.projectId, conversationId: conv1 }),
  ];
  assert.equal(new Set(keys).size, keys.length, "every differing dimension must generate a distinct dispatch key");

  logGroupedProjectDispatch({
    projectId: p1.projectId, ownerId, role: "owner", name: "Owner", agentRef: null,
    recipient: museA.recipient, assigneeName: museA.name, jobId: randomUUID(), context: baseCtx,
  });
  logGroupedProjectDispatch({
    projectId: p1.projectId, ownerId, role: "owner", name: "Owner", agentRef: null,
    recipient: museB.recipient, assigneeName: museB.name, jobId: randomUUID(),
    context: { ...baseCtx, prompt: "Prompt B" },
  });
  assert.equal(countGiaoViecRows(conv1).length, 4, "different prompts create separate rows");
});

test("4. Desk failover updates existing grouped Giao việc tags instead of duplicating message", async () => {
  clearWorkerCooldownsForTest();
  const { ownerId } = createOwner();
  const primary = seedMuse({ ownerId, name: "Primary Muse", freePercent: 100 });
  const backup = seedMuse({ ownerId, name: "Backup Muse", freePercent: 80 });
  const { projectId, sceneId } = createProject({
    ownerId,
    orchestrator: "desk",
    recipients: [primary.recipient, backup.recipient],
  });
  const companion = ensureCinemaManagerConversation(projectId, ownerId, false);

  const enq = enqueueDeskStudioJob(projectId, ownerId, {
    scene_id: sceneId,
    kind: "image",
    node_type: "start",
    count: 1,
    preferred_agent: primary.recipient,
    review_candidates: false,
  });
  enq.launch();

  const firstMsg = await waitFor(() => {
    return db
      .prepare(
        `SELECT id, recipient FROM relay_messages
         WHERE owner_id = ? AND action = 'image' AND LOWER(recipient) = ? AND status = 'pending'`,
      )
      .get(ownerId, primary.recipient.toLowerCase()) as { id: string; recipient: string } | undefined;
  }, "primary slot dispatch");

  // Primary fails with retryable error -> triggers failover to Backup Muse on the same detachedJobId.
  const c1 = claimMessage(resolveMuse(primary.token)!, {});
  assert.ok(c1.message);
  await submitResult(resolveMuse(primary.token)!, {
    message_id: c1.message!.id,
    claim_id: c1.message!.claim_id,
    status: "failed",
    error: "worker_timeout",
  });

  const retryMsg = await waitFor(() => {
    return db
      .prepare(
        `SELECT id, recipient FROM relay_messages
         WHERE owner_id = ? AND action = 'image' AND LOWER(recipient) = ? AND status = 'pending'`,
      )
      .get(ownerId, backup.recipient.toLowerCase()) as { id: string; recipient: string } | undefined;
  }, "failover dispatch to backup");
  assert.notEqual(retryMsg.id, firstMsg.id);

  const c2 = claimMessage(resolveMuse(backup.token)!, {});
  assert.ok(c2.message);
  const outFile = saveDummyFile(
    ownerId,
    "failover-ok.png",
    backup.recipient,
    c2.message!.id,
    c2.message!.claim_id,
  );
  await submitResult(resolveMuse(backup.token)!, {
    message_id: c2.message!.id,
    claim_id: c2.message!.claim_id,
    status: "done",
    output: { text: "Recovered", file_paths: [outFile.gwPath] },
  });

  await waitForDeskJobDone(enq.jobId);
  const rows = countGiaoViecRows(companion.conversation_id);
  assert.equal(rows.length, 1, "failover keeps single grouped Giao việc row");
  assert.ok(rows[0]!.content.includes("@Primary Muse") && rows[0]!.content.includes("@Backup Muse"));

  const logMeta = db
    .prepare("SELECT job_ids_json FROM relay_project_dispatch_logs WHERE openai_message_id = ?")
    .get(rows[0]!.id) as { job_ids_json: string };
  const trackedIds = JSON.parse(logMeta.job_ids_json) as string[];
  assert.ok(trackedIds.includes(firstMsg.id) && trackedIds.includes(retryMsg.id), "both initial and failover job IDs tracked");
});

test("5. Cinema Manager x15 round groups into 1 Director message, preserves Muse group.history isolation, and splits QA retry rounds", async () => {
  clearWorkerCooldownsForTest();
  const { ownerId } = createOwner();
  const oaId = randomUUID();
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO relay_agents_openai (id, owner_id, name, base_url, model, api_key, wire_api, system_prompt, modality, created_at)
     VALUES (?, ?, 'Director', 'http://127.0.0.1:1/v1', 'mock', 'sk-test', 'chat_completions', '', 'chat', ?)`,
  ).run(oaId, ownerId, now);

  const muses = Array.from({ length: 15 }, (_, idx) =>
    seedMuse({
      ownerId,
      name: `CinemaAgent ${String(idx + 1).padStart(2, "0")}`,
      freePercent: 100 - idx,
    }),
  );
  const { projectId } = createProject({
    ownerId,
    orchestrator: "cinema_manager",
    recipients: muses.map((m) => m.recipient),
    genCountPerNode: 15,
    prompt: "Cinematic aerial shot over pine valley",
    openaiAgentId: oaId,
  });

  configureCinemaManager(projectId, ownerId, true);
  db.prepare("UPDATE relay_cinema_managers SET status = 'running' WHERE project_id = ?").run(projectId);
  const mgr = cinemaManagerInfo(projectId)!;
  await runCinemaManager(mgr);

  const progress = JSON.parse(cinemaManagerInfo(projectId)!.progress_json) as {
    jobs: Record<string, { id: string; recipient: string; node: string }>;
    nodes: Record<string, { attempts: number; roundStartedAt: number }>;
  };
  const s01Jobs = Object.values(progress.jobs).filter((j) => j.node === "startFrame");
  assert.equal(s01Jobs.length, 15, "Cinema Manager dispatches 15 separate candidate jobs");

  const rows = countGiaoViecRows(mgr.conversation_id);
  assert.equal(rows.length, 1, "Cinema Manager x15 round emits exactly 1 Giao việc message");
  assert.equal(rows[0]!.role, "agent");
  assert.equal(rows[0]!.agent_name, "Director");
  assert.equal(rows[0]!.agent_ref, oaId);
  assert.ok(/^Giao việc S01\/startFrame → /.test(rows[0]!.content));
  for (const m of muses) {
    assert.ok(rows[0]!.content.includes(`@${m.name}`));
  }

  // Muse group.history must NOT expose internal grouped dispatch logs to any Muse.
  const testGroupPostId = randomUUID();
  const fakePostTime = new Date(Date.now() + 5000).toISOString();
  db.prepare(
    `INSERT INTO relay_messages (id, owner_id, recipient, action, params, status, nonce, expires_at, expires_at_unix, signature, created_at)
     VALUES (?, ?, ?, 'chat', ?, 'processing', ?, ?, ?, 'sig', ?)`,
  ).run(
    testGroupPostId,
    ownerId,
    muses[0]!.recipient,
    JSON.stringify({ prompt: "[Owner]: Check status", thread_id: mgr.group_id }),
    randomUUID(),
    new Date(Date.now() + 3600_000).toISOString(),
    Math.floor(Date.now() / 1000) + 3600,
    fakePostTime,
  );
  db.prepare(
    `INSERT INTO relay_group_posts (message_id, group_id, owner_id, from_kind, from_name, turn, batch_id, created_at)
     VALUES (?, ?, ?, 'owner', 'Owner', 1, ?, ?)`,
  ).run(testGroupPostId, mgr.group_id, ownerId, randomUUID(), fakePostTime);

  const ctx = buildGroupContext({
    groupId: mgr.group_id,
    museRecipient: muses[0]!.recipient,
    messageId: testGroupPostId,
  });
  assert.ok(
    ctx.history.every((item) => !item.text.includes("Giao việc S01/startFrame")),
    "group.history must exclude grouped production dispatch logs so sibling names never leak to a Muse",
  );

  // Starting a fresh retry round (attempts incremented & new roundStartedAt) must emit a SEPARATE Giao việc message.
  cancelProjectWaiters(projectId);
  db.prepare("UPDATE relay_cinema_managers SET status = 'paused' WHERE project_id = ?").run(projectId);
  db.prepare("UPDATE relay_messages SET status = 'failed', completed_at = ? WHERE owner_id = ? AND status IN ('pending', 'processing')").run(new Date().toISOString(), ownerId);
  for (let idx = 0; idx < muses.length; idx++) {
    seedUsageReport(ownerId, muses[idx]!.recipient, 100 - idx);
  }
  const nextProgress = {
    ...progress,
    jobs: {},
    nodes: {
      "0:startFrame": {
        attempts: 1,
        dispatchedInRound: 0,
        roundRecipients: [],
      },
    },
  };
  db.prepare("UPDATE relay_cinema_managers SET progress_json = ?, status = 'running' WHERE project_id = ?").run(
    JSON.stringify(nextProgress),
    projectId,
  );
  await runCinemaManager(cinemaManagerInfo(projectId)!);
  assert.equal(countGiaoViecRows(mgr.conversation_id).length, 2, "new retry round emits a separate Giao việc message");

  db.prepare("UPDATE relay_cinema_managers SET status = 'paused' WHERE project_id = ?").run(projectId);
  stopCinemaManagers();
  await waitForIdleCinemaManagersForTest(projectId);
});
