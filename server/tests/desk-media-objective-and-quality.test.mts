import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";
import sharp from "sharp";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-desk-qual-obj-"));
process.env.RELAY_ENABLE_LEGACY_HELPER = "true";
process.env.RELAY_DB_PATH = path.join(tmpDir, "test-relay.db");
process.env.RELAY_SIGNING_SECRET = "desk-qual-obj-test-secret";
process.env.FREEZE_SUBMIT = "false";

const { db } = await import("../src/db.js");
const { sha256Hex } = await import("../src/relay/crypto.js");
const { saveGatewayFile } = await import("../src/files.js");
const { clearInFlightDispatchReservationsForTest, clearWorkerCooldownsForTest } = await import(
  "../src/productionQuota.js"
);
const { claimMessage, resolveMuse, submitResult } = await import("../src/relay/queue.js");
const {
  deskCapabilities,
  handleDeskError,
  requireDeskCredential,
  requireDeskProject,
  requireDeskProjectCreate,
} = await import("../src/deskAuth.js");
const { mountDeskStudio } = await import("../src/deskStudio.js");
const { mountTools } = await import("../src/tools.js");
const { ensureStudioWorkspace } = await import("../src/studioWorkspace.js");
const { stopCinemaManagers, waitForIdleCinemaManagersForTest } = await import(
  "../src/cinemaManager.js"
);

const app = express();
app.use(express.json({ limit: "2mb" }));
mountTools(app);

const deskRouter = express.Router();
deskRouter.use(requireDeskCredential);
deskRouter.get("/capabilities", deskCapabilities);
deskRouter.post("/projects", requireDeskProjectCreate);
deskRouter.use("/projects/:id", requireDeskProject);
mountDeskStudio(deskRouter);
deskRouter.use(handleDeskError);
app.use("/api/desk/v1", deskRouter);

const server = http.createServer(app);
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = (server.address() as { port: number }).port;
const baseUrl = `http://127.0.0.1:${port}`;

test.after(async () => {
  stopCinemaManagers();
  await waitForIdleCinemaManagersForTest();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  try {
    db.close();
  } catch {
    // Ignore close errors.
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function createOwnerAndDesk() {
  const ownerId = randomUUID();
  const now = new Date().toISOString();
  const sessionToken = randomBytes(24).toString("base64url");
  const deskToken = `sk-desk-${randomBytes(32).toString("base64url")}`;
  const credId = randomUUID();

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
  db.prepare(
    "INSERT INTO relay_desk_credentials (id, owner_id, issued_by, name, token_hash, can_create_projects, created_at) VALUES (?, ?, ?, 'test-desk', ?, 1, ?)",
  ).run(credId, ownerId, ownerId, sha256Hex(deskToken), now);

  return { ownerId, sessionToken, deskToken, credId };
}

function seedMuse(
  ownerId: string,
  opts: {
    name: string;
    email?: string;
    capChat?: boolean;
    capImage?: boolean;
    capVideo?: boolean;
    online?: boolean;
    freePercent?: number;
    additionalTokens?: number;
  },
) {
  const recipient = randomUUID();
  const token = randomUUID();
  const now = new Date().toISOString();
  const lastClaimAt = opts.online === false ? null : now;
  db.prepare(
    `INSERT INTO relay_muses (
       id, owner_id, recipient, name, email_owner, token_hash, setup_done,
       cap_chat, cap_image, cap_video, last_claim_at, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`,
  ).run(
    randomUUID(),
    ownerId,
    recipient,
    opts.name,
    opts.email ?? `${opts.name.toLowerCase()}@corp.invalid`,
    createHash("sha256").update(token).digest("hex"),
    opts.capChat ? 1 : 0,
    opts.capImage ? 1 : 0,
    opts.capVideo ? 1 : 0,
    lastClaimAt,
    now,
  );

  if (opts.freePercent !== undefined || opts.additionalTokens !== undefined) {
    const msgId = randomUUID();
    db.prepare(
      `INSERT INTO relay_messages (id, owner_id, recipient, action, params, status, nonce, expires_at, expires_at_unix, signature, created_at)
       VALUES (?, ?, ?, 'command', '{"command":"usage"}', 'done', ?, ?, ?, '', ?)`,
    ).run(msgId, ownerId, recipient, randomUUID(), now, Math.floor(Date.now() / 1000) + 300, now);
    db.prepare(
      `INSERT INTO relay_results (id, message_id, owner_id, status, output, created_at)
       VALUES (?, ?, ?, 'done', ?, ?)`,
    ).run(
      randomUUID(),
      msgId,
      ownerId,
      JSON.stringify({
        notes: {
          weekly_remaining_percent: opts.freePercent ?? 100,
          additional_tokens_remaining: opts.additionalTokens ?? 0,
        },
      }),
      now,
    );
  }

  return { recipient, token };
}

let colorCounter = 1;
async function saveWorkerOutputPng(
  ownerId: string,
  recipient: string,
  messageId: string,
  claimId: string,
  label: string,
) {
  const n = colorCounter++;
  const pngBuffer = await sharp({
    create: {
      width: 2,
      height: 2,
      channels: 3,
      background: { r: (n * 19) % 256, g: (n * 53) % 256, b: (n * 97) % 256 },
    },
  })
    .png()
    .toBuffer();
  const saved = saveGatewayFile({
    ownerId,
    uploaderKind: "muse",
    recipient,
    messageId,
    claimId,
    threadId: null,
    filename: `${label}.png`,
    mimeType: "image/png",
    buffer: pngBuffer,
  });
  return saved.gwPath;
}

async function apiJson(
  route: string,
  method: string,
  token: string,
  body?: unknown,
  extraHeaders?: Record<string, string>,
) {
  const res = await fetch(`${baseUrl}${route}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      ...extraHeaders,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return {
    status: res.status,
    body: (await res.json()) as Record<string, any>,
  };
}

async function claimNextMessage(workerToken: string) {
  const muse = resolveMuse(workerToken);
  assert.ok(muse, "Worker token must resolve");
  for (let i = 0; i < 60; i++) {
    const res = claimMessage(muse, { relayVersion: null, patchSeq: null }, baseUrl) as {
      message: {
        id: string;
        claim_id: string;
        recipient: string;
        action: string;
        params: Record<string, unknown>;
      } | null;
    };
    if (res.message) return { muse, message: res.message };
    await new Promise((r) => setTimeout(r, 25));
  }
  return null;
}

async function claimAndReplyChat(
  workerToken: string,
  responseText: string,
  opts?: { verifyMuseHandbook?: boolean },
) {
  const claimed = await claimNextMessage(workerToken);
  assert.ok(claimed, "Expected chat message to be queued for worker");
  const { muse, message } = claimed;
  assert.equal(message.action, "chat");

  if (opts?.verifyMuseHandbook) {
    const promptStr = String(message.params.prompt ?? "");
    assert.ok(promptStr.includes("Agent"), "Muse-facing prompt must address worker as Agent");
    assert.ok(!/@all\b/i.test(promptStr), "Muse-facing prompt must not include @all");
    assert.ok(!/\b(muse|muses|bot|siblings?|fleet)\b/i.test(promptStr), "Muse-facing prompt must not leak Muse/fleet");
  }

  const submitted = await submitResult(muse, {
    message_id: message.id,
    claim_id: message.claim_id,
    status: "done",
    output: { text: responseText, file_paths: [], notes: null },
    error: null,
  });
  assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
  return message;
}

test("1. media-objective on Desk without openai_agent_id: validation, no-worker errors, Dispatch Policy priority, and cache", async () => {
  clearWorkerCooldownsForTest();
  clearInFlightDispatchReservationsForTest();
  const { ownerId, sessionToken, deskToken } = createOwnerAndDesk();

  // Case A: no cap_chat worker -> 400 no_capable_muse
  const imgOnly = seedMuse(ownerId, { name: "ImgOnly", capChat: false, capImage: true, online: true });
  const deskNoChat = await apiJson(
    "/api/desk/v1/projects",
    "POST",
    deskToken,
    { name: `Obj NoChat ${randomUUID()}`, muse_recipients: [imgOnly.recipient] },
    { "idempotency-key": randomUUID() },
  );
  assert.equal(deskNoChat.status, 201);
  assert.equal(deskNoChat.body.project.openai_agent_id, "");

  // Missing / invalid media_key or prompt -> 400
  const badKey = await apiJson(
    `/api/tools/projects/${deskNoChat.body.project.id}/media-objective`,
    "POST",
    sessionToken,
    { media_key: "", prompt: "Hello", kind: "image", language: "vi" },
  );
  assert.equal(badKey.status, 400);
  assert.equal(badKey.body.error, "invalid_media_key");

  const badPrompt = await apiJson(
    `/api/tools/projects/${deskNoChat.body.project.id}/media-objective`,
    "POST",
    sessionToken,
    { media_key: '["image","start",0]', prompt: "   ", kind: "image", language: "vi" },
  );
  assert.equal(badPrompt.status, 400);
  assert.equal(badPrompt.body.error, "invalid_media_objective_input");

  const errNoCapable = await apiJson(
    `/api/tools/projects/${deskNoChat.body.project.id}/media-objective`,
    "POST",
    sessionToken,
    { media_key: '["image","start",0]', prompt: "Hero stands on rooftop", kind: "image", language: "vi" },
  );
  assert.equal(errNoCapable.status, 400, JSON.stringify(errNoCapable.body));
  assert.equal(errNoCapable.body.error, "no_capable_muse");

  // Case B: capable cap_chat exists, offline -> 503 no_live_muse
  const offlineChat = seedMuse(ownerId, { name: "OfflineChat", capChat: true, online: false });
  const deskOffline = await apiJson(
    "/api/desk/v1/projects",
    "POST",
    deskToken,
    { name: `Obj Offline ${randomUUID()}`, muse_recipients: [offlineChat.recipient] },
    { "idempotency-key": randomUUID() },
  );
  assert.equal(deskOffline.status, 201);
  const errNoLive = await apiJson(
    `/api/tools/projects/${deskOffline.body.project.id}/media-objective`,
    "POST",
    sessionToken,
    { media_key: '["image","start",0]', prompt: "Hero stands on rooftop", kind: "image", language: "vi" },
  );
  assert.equal(errNoLive.status, 503, JSON.stringify(errNoLive.body));
  assert.equal(errNoLive.body.error, "no_live_muse");

  // Case C: live capable cap_chat exists, quota exhausted -> 409 agent_quota_exhausted
  const exhaustedChat = seedMuse(ownerId, {
    name: "ExhaustedChat",
    capChat: true,
    online: true,
    freePercent: 0,
    additionalTokens: 0,
  });
  const deskExhausted = await apiJson(
    "/api/desk/v1/projects",
    "POST",
    deskToken,
    { name: `Obj Exhausted ${randomUUID()}`, muse_recipients: [exhaustedChat.recipient] },
    { "idempotency-key": randomUUID() },
  );
  assert.equal(deskExhausted.status, 201);
  const errExhausted = await apiJson(
    `/api/tools/projects/${deskExhausted.body.project.id}/media-objective`,
    "POST",
    sessionToken,
    { media_key: '["image","start",0]', prompt: "Hero stands on rooftop", kind: "image", language: "vi" },
  );
  assert.equal(errExhausted.status, 409, JSON.stringify(errExhausted.body));
  assert.equal(errExhausted.body.error, "agent_quota_exhausted");

  // Case D: Dispatch Policy priority (Priority 1 quota > Priority 2 non-Gmail) + cache in relay_tool_media_objectives
  // Worker A: gmail.com, freePercent=90
  // Worker B: corp.invalid (non-Gmail), freePercent=40 -> loses to A on Priority 1
  const workerA = seedMuse(ownerId, {
    name: "HighQuotaGmail",
    email: "high@gmail.com",
    capChat: true,
    online: true,
    freePercent: 90,
  });
  const workerB = seedMuse(ownerId, {
    name: "LowQuotaCorp",
    email: "low@corp.invalid",
    capChat: true,
    online: true,
    freePercent: 40,
  });
  const deskP1 = await apiJson(
    "/api/desk/v1/projects",
    "POST",
    deskToken,
    { name: `Obj P1 ${randomUUID()}`, muse_recipients: [workerB.recipient, workerA.recipient] },
    { "idempotency-key": randomUUID() },
  );
  assert.equal(deskP1.status, 201);
  const p1ProjectId = deskP1.body.project.id as string;

  const mediaKey = '["image","start",0]';
  const objReq1 = apiJson(
    `/api/tools/projects/${p1ProjectId}/media-objective`,
    "POST",
    sessionToken,
    { media_key: mediaKey, prompt: "A hero enters a glowing cafe", kind: "image", language: "en" },
  );
  const claimedA = await claimAndReplyChat(
    workerA.token,
    JSON.stringify({ description: "<p>A <mark>hero</mark> enters a glowing cafe.</p>" }),
    { verifyMuseHandbook: true },
  );
  assert.equal(claimedA.recipient, workerA.recipient);

  const objRes1 = await objReq1;
  assert.equal(objRes1.status, 200, JSON.stringify(objRes1.body));
  assert.equal(objRes1.body.description, "<p>A <mark>hero</mark> enters a glowing cafe.</p>");

  const cachedRow = db
    .prepare("SELECT description FROM relay_tool_media_objectives WHERE project_id = ? AND media_key = ?")
    .get(p1ProjectId, mediaKey) as { description: string } | undefined;
  assert.equal(cachedRow?.description, "<p>A <mark>hero</mark> enters a glowing cafe.</p>");

  // Subsequent request without force returns cache without dispatching a chat message
  const chatCountBefore = (
    db.prepare("SELECT COUNT(*) AS n FROM relay_messages WHERE owner_id = ? AND action = 'chat'").get(ownerId) as { n: number }
  ).n;
  const objCached = await apiJson(
    `/api/tools/projects/${p1ProjectId}/media-objective`,
    "POST",
    sessionToken,
    { media_key: mediaKey, prompt: "A hero enters a glowing cafe", kind: "image", language: "en" },
  );
  assert.equal(objCached.status, 200);
  assert.equal(objCached.body.description, "<p>A <mark>hero</mark> enters a glowing cafe.</p>");
  const chatCountAfter = (
    db.prepare("SELECT COUNT(*) AS n FROM relay_messages WHERE owner_id = ? AND action = 'chat'").get(ownerId) as { n: number }
  ).n;
  assert.equal(chatCountAfter, chatCountBefore);

  // Case E: Equal Priority 1 (both 90%) -> Priority 2 non-Gmail wins!
  const workerC = seedMuse(ownerId, {
    name: "HighQuotaCorp",
    email: "high@corp.invalid",
    capChat: true,
    online: true,
    freePercent: 90,
  });
  const deskP2 = await apiJson(
    "/api/desk/v1/projects",
    "POST",
    deskToken,
    { name: `Obj P2 ${randomUUID()}`, muse_recipients: [workerA.recipient, workerC.recipient] },
    { "idempotency-key": randomUUID() },
  );
  assert.equal(deskP2.status, 201);
  const objReq2 = apiJson(
    `/api/tools/projects/${deskP2.body.project.id}/media-objective`,
    "POST",
    sessionToken,
    { media_key: '["video","video",0]', prompt: "Hero walks through rain", kind: "video", language: "vi" },
  );
  const claimedC = await claimAndReplyChat(
    workerC.token,
    JSON.stringify({ description: "<p>Nhân vật bước đi dưới <mark>mưa</mark>.</p>" }),
    { verifyMuseHandbook: true },
  );
  assert.equal(claimedC.recipient, workerC.recipient);
  const objRes2 = await objReq2;
  assert.equal(objRes2.status, 200);
  assert.equal(objRes2.body.description, "<p>Nhân vật bước đi dưới <mark>mưa</mark>.</p>");
});

test("2. Desk 3 quality tiers (fast, balanced, strict incl. odd/large pools), threshold_met, and persistence", async () => {
  clearWorkerCooldownsForTest();
  clearInFlightDispatchReservationsForTest();
  const { ownerId, sessionToken, deskToken } = createOwnerAndDesk();

  // Seed 3 capable image workers (only 1 live) + 5 capable video workers (3 live)
  // For strict: ceil(3/2)=2 image_min_workers (unreachable: 1 < 2), ceil(5/2)=3 video_min_workers (reachable: 3 >= 3)
  const img1 = seedMuse(ownerId, { name: "Img1", capImage: true, capVideo: false, online: true, freePercent: 100 });
  const img2 = seedMuse(ownerId, { name: "Img2", capImage: true, capVideo: false, online: false, freePercent: 100 });
  const img3 = seedMuse(ownerId, { name: "Img3", capImage: true, capVideo: false, online: false, freePercent: 100 });
  const vid1 = seedMuse(ownerId, { name: "Vid1", capImage: false, capVideo: true, online: true, freePercent: 100 });
  const vid2 = seedMuse(ownerId, { name: "Vid2", capImage: false, capVideo: true, online: true, freePercent: 100 });
  const vid3 = seedMuse(ownerId, { name: "Vid3", capImage: false, capVideo: true, online: true, freePercent: 100 });
  const vid4 = seedMuse(ownerId, { name: "Vid4", capImage: false, capVideo: true, online: false, freePercent: 100 });
  const vid5 = seedMuse(ownerId, { name: "Vid5", capImage: false, capVideo: true, online: false, freePercent: 100 });

  // 2a. GET /capabilities
  const caps = await apiJson("/api/desk/v1/capabilities", "GET", deskToken);
  assert.equal(caps.status, 200);
  const presets = caps.body.quality_presets;
  assert.equal(presets.worker_summary.capable_image_count, 3);
  assert.equal(presets.worker_summary.live_image_count, 1);
  assert.equal(presets.worker_summary.capable_video_count, 5);
  assert.equal(presets.worker_summary.live_video_count, 3);

  const fastTier = presets.tiers.find((t: any) => t.tier === "fast");
  const balancedTier = presets.tiers.find((t: any) => t.tier === "balanced");
  const strictTier = presets.tiers.find((t: any) => t.tier === "strict");

  assert.equal(fastTier.image_count, 4);
  assert.equal(fastTier.video_count, 1);
  assert.equal(fastTier.qa_mode, "none");
  assert.equal(fastTier.review_candidates, false);

  assert.equal(balancedTier.image_count, 8);
  assert.equal(balancedTier.video_count, 4);
  assert.equal(balancedTier.qa_mode, "careful");
  assert.equal(balancedTier.review_candidates, true);

  assert.equal(strictTier.image_count, 2); // ceil(3/2)=2
  assert.equal(strictTier.video_count, 3); // ceil(5/2)=3
  assert.equal(strictTier.qa_mode, "strict");
  assert.equal(strictTier.review_candidates, true);
  assert.equal(strictTier.min_qa_pass_score, 85);
  assert.equal(strictTier.image_min_workers, 2);
  assert.equal(strictTier.video_min_workers, 3);
  assert.equal(strictTier.image_threshold_reachable, false); // 1 live < 2 min
  assert.equal(strictTier.video_threshold_reachable, true);  // 3 live >= 3 min

  // 2b. POST /projects with quality_tier: "fast" -> check GET /projects/:id + POST /jobs
  const fastProj = await apiJson(
    "/api/desk/v1/projects",
    "POST",
    deskToken,
    {
      name: `Quality Tiers ${randomUUID()}`,
      quality_tier: "fast",
      muse_recipients: [
        img1.recipient,
        img2.recipient,
        img3.recipient,
        vid1.recipient,
        vid2.recipient,
        vid3.recipient,
        vid4.recipient,
        vid5.recipient,
      ],
    },
    { "idempotency-key": randomUUID() },
  );
  assert.equal(fastProj.status, 201, JSON.stringify(fastProj.body));
  const projectId = fastProj.body.project.id as string;

  const gotFast = await apiJson(`/api/desk/v1/projects/${projectId}`, "GET", deskToken);
  assert.equal(gotFast.status, 200);
  assert.equal(gotFast.body.project.config.quality_tier, "fast");
  assert.equal(gotFast.body.project.config.qa_mode, "none");
  assert.equal(gotFast.body.project.config.image_count, 4);
  assert.equal(gotFast.body.project.config.video_count, 1);

  const putBoard = await apiJson(`/api/desk/v1/projects/${projectId}/storyboard`, "PUT", deskToken, {
    expected_revision: gotFast.body.project.state_revision,
    scenes: [
      {
        id: "scene-1",
        nameVi: "Scene 1",
        role: "hook",
        durationSeconds: 5,
        startPrompt: "Hero enters room",
        endPrompt: "Hero turns around",
        videoPrompt: "Slow push in",
      },
    ],
  });
  assert.equal(putBoard.status, 200);

  // Fast job: image_count=4, review_candidates=false by default
  const fastJobCreate = await apiJson(
    `/api/desk/v1/projects/${projectId}/jobs`,
    "POST",
    deskToken,
    { scene_id: "scene-1", kind: "image", node_type: "start" },
    { "idempotency-key": randomUUID() },
  );
  assert.equal(fastJobCreate.status, 202);
  const fastJobRow = db
    .prepare("SELECT expected_count, desk_launch_json FROM relay_tool_generation_jobs WHERE id = ?")
    .get(fastJobCreate.body.job_id) as { expected_count: number; desk_launch_json: string };
  assert.equal(fastJobRow.expected_count, 4);
  assert.equal(JSON.parse(fastJobRow.desk_launch_json).reviewCandidates, false);
  const fastJobGet = await apiJson(
    `/api/desk/v1/projects/${projectId}/jobs/${fastJobCreate.body.job_id}`,
    "GET",
    deskToken,
  );
  assert.equal(fastJobGet.status, 200);
  assert.equal(fastJobGet.body.job.quality_tier, "fast");
  assert.equal(fastJobGet.body.job.qa_mode, "none");
  assert.equal(fastJobGet.body.job.required_min_workers, 1);

  await apiJson(
    `/api/desk/v1/projects/${projectId}/jobs/${fastJobCreate.body.job_id}/cancel`,
    "POST",
    deskToken,
    {},
    { "idempotency-key": randomUUID() },
  );

  // 2c. PATCH /config -> balanced (8 img / 4 vid / careful QA / review_candidates=true)
  const balPatch = await apiJson(`/api/desk/v1/projects/${projectId}/config`, "PATCH", deskToken, {
    quality_tier: "balanced",
  });
  assert.equal(balPatch.status, 200);
  assert.equal(balPatch.body.quality_tier, "balanced");
  assert.equal(balPatch.body.qa_mode, "careful");
  assert.equal(balPatch.body.image_count, 8);
  assert.equal(balPatch.body.video_count, 4);

  const balJobCreate = await apiJson(
    `/api/desk/v1/projects/${projectId}/jobs`,
    "POST",
    deskToken,
    { scene_id: "scene-1", kind: "image", node_type: "end" },
    { "idempotency-key": randomUUID() },
  );
  assert.equal(balJobCreate.status, 202);
  const balJobRow = db
    .prepare("SELECT expected_count, desk_launch_json FROM relay_tool_generation_jobs WHERE id = ?")
    .get(balJobCreate.body.job_id) as { expected_count: number; desk_launch_json: string };
  assert.equal(balJobRow.expected_count, 8);
  assert.equal(JSON.parse(balJobRow.desk_launch_json).reviewCandidates, true);
  await apiJson(
    `/api/desk/v1/projects/${projectId}/jobs/${balJobCreate.body.job_id}/cancel`,
    "POST",
    deskToken,
    {},
    { "idempotency-key": randomUUID() },
  );

  // 2d. PATCH /config -> strict -> qaPassScore >= 85, strict counts, survives reload & Canvas PATCH
  const strictPatch = await apiJson(`/api/desk/v1/projects/${projectId}/config`, "PATCH", deskToken, {
    quality_tier: "strict",
  });
  assert.equal(strictPatch.status, 200);
  assert.equal(strictPatch.body.quality_tier, "strict");
  assert.equal(strictPatch.body.qa_mode, "strict");
  assert.equal(strictPatch.body.image_count, 2); // ceil(3/2)=2
  assert.equal(strictPatch.body.video_count, 3); // ceil(5/2)=3
  assert.equal(strictPatch.body.quality_requirements.image_min_workers, 2);
  assert.equal(strictPatch.body.quality_requirements.video_min_workers, 3);
  assert.equal(strictPatch.body.quality_requirements.image_threshold_reachable, false);
  assert.equal(strictPatch.body.quality_requirements.video_threshold_reachable, true);

  // Check state persistence & Canvas PATCH preservation (even if Canvas omits deskQualityTier/deskQaMode)
  const webProj1 = await apiJson(`/api/tools/projects/${projectId}`, "GET", sessionToken);
  assert.equal(webProj1.status, 200);
  assert.equal(webProj1.body.project.state.deskQualityTier, "strict");
  assert.equal(webProj1.body.project.state.deskQaMode, "strict");
  assert.ok(webProj1.body.project.state.qaPassScore >= 85);
  assert.equal(webProj1.body.project.state.genCountPerNode, 2);
  assert.equal(webProj1.body.project.state.videoGenCountPerNode, 3);

  const canvasSaved = await apiJson(`/api/tools/projects/${projectId}`, "PATCH", sessionToken, {
    state: {
      ...webProj1.body.project.state,
      deskQualityTier: undefined,
      deskQaMode: undefined,
      topicInput: "Updated on canvas",
    },
    base_state_revision: webProj1.body.project.state_revision,
  });
  assert.equal(canvasSaved.status, 200);

  const deskReloaded = await apiJson(`/api/desk/v1/projects/${projectId}`, "GET", deskToken);
  assert.equal(deskReloaded.status, 200);
  assert.equal(deskReloaded.body.project.config.quality_tier, "strict");
  assert.equal(deskReloaded.body.project.config.qa_mode, "strict");
  assert.equal(deskReloaded.body.project.config.image_count, 2);
  assert.equal(deskReloaded.body.project.config.video_count, 3);
  assert.equal(deskReloaded.body.project.state.deskQualityTier, "strict");
  assert.equal(deskReloaded.body.project.state.deskQaMode, "strict");
  assert.ok(deskReloaded.body.project.state.qaPassScore >= 85);

  // 2e. Insufficient distinct workers on strict job:
  // Only 1 of 3 image workers (img1) is live; both slots end up on img1 (or 1 succeeds while 2nd has no second worker)
  const strictInsufficient = await apiJson(
    `/api/desk/v1/projects/${projectId}/jobs`,
    "POST",
    deskToken,
    { scene_id: "scene-1", kind: "image", node_type: "start" },
    { "idempotency-key": randomUUID() },
  );
  assert.equal(strictInsufficient.status, 202);
  const insufficientJobId = strictInsufficient.body.job_id as string;

  // Have img1 claim and finish both slots -> distinct_worker_count === 1 < required_min_workers === 2!
  for (let slot = 0; slot < 2; slot++) {
    const claimed = await claimNextMessage(img1.token);
    assert.ok(claimed, `Expected img1 to claim slot ${slot}`);
    const outPath = await saveWorkerOutputPng(
      ownerId,
      img1.recipient,
      claimed.message.id,
      claimed.message.claim_id,
      `insuff-${slot}`,
    );
    const submitted = await submitResult(claimed.muse, {
      message_id: claimed.message.id,
      claim_id: claimed.message.claim_id,
      status: "done",
      output: { file_paths: [outPath], text: "done", notes: null },
      error: null,
    });
    assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
  }

  let doneInsufficient: Record<string, any> | null = null;
  let lastInsufficient: Record<string, any> | null = null;
  for (let i = 0; i < 60; i++) {
    const res = await apiJson(
      `/api/desk/v1/projects/${projectId}/jobs/${insufficientJobId}`,
      "GET",
      deskToken,
    );
    lastInsufficient = res.body.job;
    if (res.body.job.status === "succeeded") {
      doneInsufficient = res.body.job;
      break;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.ok(doneInsufficient, `Expected insufficient-worker strict job to complete, got: ${JSON.stringify(lastInsufficient)}`);
  assert.equal(doneInsufficient.quality_tier, "strict");
  assert.equal(doneInsufficient.required_min_workers, 2);
  assert.equal(doneInsufficient.distinct_worker_count, 1);
  assert.equal(doneInsufficient.quality_threshold_met, false);
  assert.ok(typeof doneInsufficient.quality_warning === "string" && doneInsufficient.quality_warning.length > 0);

  // 2f. Now bring img2 online -> 2 distinct workers complete strict job -> quality_threshold_met === true!
  db.prepare("UPDATE relay_muses SET last_claim_at = ? WHERE recipient = ?").run(
    new Date().toISOString(),
    img2.recipient,
  );
  const strictMet = await apiJson(
    `/api/desk/v1/projects/${projectId}/jobs`,
    "POST",
    deskToken,
    { scene_id: "scene-1", kind: "image", node_type: "end" },
    { "idempotency-key": randomUUID() },
  );
  assert.equal(strictMet.status, 202);
  const metJobId = strictMet.body.job_id as string;

  for (const [label, tok, rec] of [
    ["met-1", img1.token, img1.recipient],
    ["met-2", img2.token, img2.recipient],
  ] as const) {
    const claimed = await claimNextMessage(tok);
    assert.ok(claimed, `Expected ${label} to claim slot`);
    const outPath = await saveWorkerOutputPng(
      ownerId,
      rec,
      claimed.message.id,
      claimed.message.claim_id,
      label,
    );
    const submitted = await submitResult(claimed.muse, {
      message_id: claimed.message.id,
      claim_id: claimed.message.claim_id,
      status: "done",
      output: { file_paths: [outPath], text: "done", notes: null },
      error: null,
    });
    assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
  }

  let doneMet: Record<string, any> | null = null;
  for (let i = 0; i < 60; i++) {
    const res = await apiJson(
      `/api/desk/v1/projects/${projectId}/jobs/${metJobId}`,
      "GET",
      deskToken,
    );
    if (res.body.job.status === "succeeded") {
      doneMet = res.body.job;
      break;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.ok(doneMet, "Expected 2-distinct-worker strict job to complete");
  assert.equal(doneMet.quality_tier, "strict");
  assert.equal(doneMet.required_min_workers, 2);
  assert.equal(doneMet.distinct_worker_count, 2);
  assert.equal(doneMet.quality_threshold_met, true);
  assert.equal(doneMet.quality_warning, undefined);

  // 2g. >20 worker pool (21 image workers -> ceil(21/2) = 11 allowed by PATCH /config)
  const pool21 = Array.from({ length: 21 }, (_, idx) =>
    seedMuse(ownerId, { name: `Pool21-${idx}`, capImage: true, online: true, freePercent: 100 }),
  );
  const largeProj = await apiJson(
    "/api/desk/v1/projects",
    "POST",
    deskToken,
    {
      name: `Pool 21 ${randomUUID()}`,
      quality_tier: "strict",
      muse_recipients: pool21.map((w) => w.recipient),
    },
    { "idempotency-key": randomUUID() },
  );
  assert.equal(largeProj.status, 201, JSON.stringify(largeProj.body));
  const largeId = largeProj.body.project.id as string;
  assert.equal(largeProj.body.project.state.genCountPerNode, 11);

  const largeGet = await apiJson(`/api/desk/v1/projects/${largeId}`, "GET", deskToken);
  assert.equal(largeGet.status, 200);
  assert.equal(largeGet.body.project.config.image_count, 11);
  assert.equal(largeGet.body.project.config.quality_requirements.image_min_workers, 11);
  assert.equal(largeGet.body.project.config.quality_requirements.image_threshold_reachable, true);

  // Explicitly PATCH /config with image_count: 11 (> 10 legacy cap) -> 200 OK
  const largeConfigPatch = await apiJson(
    `/api/desk/v1/projects/${largeId}/config`,
    "PATCH",
    deskToken,
    { quality_tier: "strict", image_count: 11 },
  );
  assert.equal(largeConfigPatch.status, 200, JSON.stringify(largeConfigPatch.body));
  assert.equal(largeConfigPatch.body.image_count, 11);

  // Wait for any fire-and-forget ensureStudioWorkspace calls to finish before tmpDir cleanup
  await Promise.all([
    ensureStudioWorkspace(projectId, ownerId),
    ensureStudioWorkspace(largeId, ownerId),
  ]);
});
