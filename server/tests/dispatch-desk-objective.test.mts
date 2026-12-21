import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";
import sharp from "sharp";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-dispatch-desk-obj-"));
process.env.RELAY_ENABLE_LEGACY_HELPER = "true";
process.env.RELAY_DB_PATH = path.join(tmpDir, "test-relay.db");
process.env.RELAY_SIGNING_SECRET = "dispatch-desk-objective-test-secret";
process.env.FREEZE_SUBMIT = "false";
process.env.RELAY_OWNER_ID = "";

const { db } = await import("../src/db.js");
const { sha256Hex } = await import("../src/relay/crypto.js");
const { saveGatewayFile } = await import("../src/files.js");
const {
  clearInFlightDispatchReservationsForTest,
  clearWorkerCooldownsForTest,
} = await import("../src/productionQuota.js");
const { claimMessage, resolveMuse, submitResult } = await import("../src/relay/queue.js");
const {
  deskCapabilities,
  handleDeskError,
  requireDeskCredential,
  requireDeskProject,
  requireDeskProjectCreate,
} = await import("../src/deskAuth.js");
const { mountDeskStudio } = await import("../src/deskStudio.js");
const { mountTools, reserveMuseRoundRobinTx } = await import("../src/tools.js");
const { stopCinemaManagers, waitForIdleCinemaManagersForTest } = await import(
  "../src/cinemaManager.js"
);
const { sanitizeAssetList } = await import("../../dashboard/src/components/studio/canvasAssets.ts");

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
  await new Promise((r) => setTimeout(r, 80));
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
    freePercent?: number;
    additionalTokens?: number;
  },
) {
  const recipient = randomUUID();
  const token = randomUUID();
  const now = new Date().toISOString();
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
    opts.email ?? `${opts.name.toLowerCase()}@gmail.com`,
    sha256Hex(token),
    opts.capChat === false ? 0 : 1,
    opts.capImage === false ? 0 : 1,
    opts.capVideo === false ? 0 : 1,
    now,
    now,
  );
  if (opts.freePercent !== undefined || opts.additionalTokens !== undefined) {
    const msgId = `usage_${randomUUID()}`;
    const futureUnix = Math.floor(Date.now() / 1000) + 3600;
    db.prepare(
      `INSERT INTO relay_messages (id, owner_id, recipient, action, params, nonce, signature, expires_at, expires_at_unix, status, claimed_at, created_at, completed_at)
       VALUES (?, ?, ?, 'command', '{"command":"usage"}', ?, 'sig', '2099-01-01T00:00:00.000Z', ?, 'done', ?, ?, ?)`,
    ).run(msgId, ownerId, recipient, randomUUID(), futureUnix, now, now, now);
    db.prepare(
      "INSERT INTO relay_results (id, message_id, owner_id, status, output, created_at) VALUES (?, ?, ?, 'done', ?, ?)",
    ).run(
      randomUUID(),
      msgId,
      ownerId,
      JSON.stringify({
        text: `<<<STATUS>>>${JSON.stringify({
          weekly_remaining_percent: opts.freePercent ?? 100,
          additional_tokens_remaining: String(opts.additionalTokens ?? 0),
        })}<<<END_STATUS>>>`,
      }),
      now,
    );
  }
  return { recipient, token, name: opts.name };
}

async function seedTestImage(ownerId: string, recipient: string, label: string, messageId?: string, claimId?: string) {
  const pngBuffer = await sharp({
    create: {
      width: 64,
      height: 64,
      channels: 4,
      background: { r: 24, g: 120, b: 210, alpha: 1 },
    },
  })
    .png()
    .toBuffer();
  const saved = saveGatewayFile({
    ownerId,
    uploaderKind: "muse",
    recipient,
    messageId: messageId ?? `msg_${randomUUID()}`,
    claimId: claimId ?? `claim_${randomUUID()}`,
    threadId: null,
    filename: `${label}.png`,
    mimeType: "image/png",
    buffer: pngBuffer,
  });
  return saved.gwPath;
}

function seedTestVideo(ownerId: string, recipient: string, label: string, messageId?: string, claimId?: string) {
  const mp4Bytes = Buffer.from("00000018667479706d703432000000006d70343269736f6d", "hex");
  const saved = saveGatewayFile({
    ownerId,
    uploaderKind: "muse",
    recipient,
    messageId: messageId ?? `msg_${randomUUID()}`,
    claimId: claimId ?? `claim_${randomUUID()}`,
    threadId: null,
    filename: `${label}.mp4`,
    mimeType: "video/mp4",
    buffer: mp4Bytes,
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

test("1. No-LLM project does not pin controller_recipient on media-objective and breaks ties randomly with controlled RNG", async () => {
  clearWorkerCooldownsForTest();
  clearInFlightDispatchReservationsForTest();
  const { ownerId, sessionToken } = createOwnerAndDesk();

  const agentA = seedMuse(ownerId, { name: "AgentA", email: "a@corp.invalid", freePercent: 80, additionalTokens: 100 });
  const agentB = seedMuse(ownerId, { name: "AgentB", email: "b@corp.invalid", freePercent: 80, additionalTokens: 100 });
  const agentC = seedMuse(ownerId, { name: "AgentC", email: "c@corp.invalid", freePercent: 80, additionalTokens: 100 });

  // Create a cinema_manager project with a Muse controller, then switch to llm_managed: false (no LLM)
  // without clearing controller_recipient explicitly — simulating the pinned-agent condition.
  const created = await apiJson(
    "/api/tools/projects",
    "POST",
    sessionToken,
    {
      tool_id: "cinemaflow",
      name: `NoLLM Pin Repro ${randomUUID()}`,
      muse_recipients: [agentA.recipient, agentB.recipient, agentC.recipient],
      controller_recipient: agentA.recipient,
      llm_managed: true,
    },
  );
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const projectId = created.body.project.id as string;

  const patched = await apiJson(
    `/api/tools/projects/${projectId}`,
    "PATCH",
    sessionToken,
    { llm_managed: false },
  );
  assert.equal(patched.status, 200, JSON.stringify(patched.body));

  // Verify controlled RNG tie-breaking in reserveMuseRoundRobinTx directly when P1-P5 tie
  const capable = [agentB, agentC].map((a) => ({
    recipient: a.recipient,
    name: a.name,
    email_owner: `${a.name.toLowerCase()}@corp.invalid`,
    last_qa_score: null,
  })) as Parameters<typeof reserveMuseRoundRobinTx>[3];

  const origRandom = Math.random;
  try {
    const seq1 = [0.9, 0.1]; // agentC gets 0.1 -> wins
    let idx = 0;
    Math.random = () => seq1[idx++ % seq1.length]!;
    const pick1 = reserveMuseRoundRobinTx(projectId, ownerId, "image", capable, 1);
    assert.equal(pick1?.[0]?.recipient, agentC.recipient);

    const seq2 = [0.1, 0.9]; // agentB gets 0.1 -> wins
    idx = 0;
    Math.random = () => seq2[idx++ % seq2.length]!;
    const pick2 = reserveMuseRoundRobinTx(projectId, ownerId, "image", capable, 1);
    assert.equal(pick2?.[0]?.recipient, agentB.recipient);
  } finally {
    Math.random = origRandom;
  }

  // Verify media-objective in no-LLM mode dispatches via scheduler (not pinned to agentA!)
  try {
    // Give agentC lowest random key so scheduler picks agentC instead of pinned controller agentA
    const seq = [0.5, 0.1];
    let idx = 0;
    Math.random = () => seq[idx++ % seq.length]!;

    const objReq = apiJson(
      `/api/tools/projects/${projectId}/media-objective`,
      "POST",
      sessionToken,
      { media_key: '["image","start",0]', prompt: "Sunlit rooftop", kind: "image", language: "en" },
    );

    const claimed = await claimNextMessage(agentC.token);
    assert.ok(claimed, "Expected scheduler to dispatch to agentC instead of pinned agentA");
    assert.equal(claimed.message.action, "chat");
    await submitResult(claimed.muse, {
      message_id: claimed.message.id,
      claim_id: claimed.message.claim_id,
      status: "done",
      output: {
        text: JSON.stringify({ description: "<p>A <mark>sunlit</mark> rooftop.</p>" }),
        file_paths: [],
      },
    });
    const objRes = await objReq;
    assert.equal(objRes.status, 200);
    assert.equal(objRes.body.description, "<p>A <mark>sunlit</mark> rooftop.</p>");
  } finally {
    Math.random = origRandom;
  }

  // Verify LLM-managed project (llm_managed: true) still routes media-objective to controller_recipient (agentA)
  const reEnabled = await apiJson(
    `/api/tools/projects/${projectId}`,
    "PATCH",
    sessionToken,
    { llm_managed: true, controller_recipient: agentA.recipient },
  );
  assert.equal(reEnabled.status, 200);

  const llmObjReq = apiJson(
    `/api/tools/projects/${projectId}/media-objective`,
    "POST",
    sessionToken,
    { media_key: '["video","video",0]', prompt: "Camera pans over city", kind: "video", language: "en" },
  );
  const claimedCtrl = await claimNextMessage(agentA.token);
  assert.ok(claimedCtrl, "Expected LLM-managed project to route media-objective to controller agentA");
  await submitResult(claimedCtrl.muse, {
    message_id: claimedCtrl.message.id,
    claim_id: claimedCtrl.message.claim_id,
    status: "done",
    output: {
      text: JSON.stringify({ description: "<p>Camera <mark>pans</mark> over city.</p>" }),
      file_paths: [],
    },
  });
  const llmObjRes = await llmObjReq;
  assert.equal(llmObjRes.status, 200);
});

test("2. Desk jobs support existing asset & scene target_key for image/video, validation, idempotency, failover, and selection", async () => {
  clearWorkerCooldownsForTest();
  clearInFlightDispatchReservationsForTest();
  const { ownerId, sessionToken, deskToken } = createOwnerAndDesk();
  const otherDesk = createOwnerAndDesk();

  const w1 = seedMuse(ownerId, { name: "DeskW1", email: "w1@corp.invalid", freePercent: 90 });
  const w2 = seedMuse(ownerId, { name: "DeskW2", email: "w2@corp.invalid", freePercent: 50 });

  const created = await apiJson(
    "/api/desk/v1/projects",
    "POST",
    deskToken,
    {
      name: `Desk Target Gen ${randomUUID()}`,
      tool_id: "ingredients",
      muse_recipients: [w1.recipient, w2.recipient],
    },
    { "idempotency-key": randomUUID() },
  );
  assert.equal(created.status, 201);
  const projectId = created.body.project.id as string;

  // Save storyboard with scene s1 + seed an existing asset_0 in state
  const sb = await apiJson(
    `/api/desk/v1/projects/${projectId}/storyboard`,
    "PUT",
    deskToken,
    {
      expected_revision: 0,
      topic: "Lantern shop",
      aspect_ratio: "9:16",
      scenes: [
        {
          id: "s1",
          nameVi: "Cảnh 1",
          role: "hook",
          durationSeconds: 6,
          startPrompt: "Glowing lantern on wooden counter",
          endPrompt: "",
          videoPrompt: "Slow push-in toward glowing lantern",
        },
      ],
    },
  );
  assert.equal(sb.status, 200, JSON.stringify(sb.body));

  // Inject existing assets into state_json (asset_0 with prompt, asset_1 without prompt)
  const projRow = db.prepare("SELECT state_json FROM relay_tool_projects WHERE id = ?").get(projectId) as { state_json: string };
  const stateObj = JSON.parse(projRow.state_json) as Record<string, unknown>;
  stateObj.assets = [
    { id: "asset_0", nameVi: "Đèn lồng", kind: "prop", prompt: "Amber brass lantern", candidates: [] },
    { id: "asset_1", nameVi: "Trống", kind: "prop", prompt: "", candidates: [] },
  ];
  db.prepare("UPDATE relay_tool_projects SET state_json = ? WHERE id = ?").run(JSON.stringify(stateObj), projectId);

  // Access control: another owner's desk credential is rejected
  const unauthJob = await apiJson(
    `/api/desk/v1/projects/${projectId}/jobs`,
    "POST",
    otherDesk.deskToken,
    { target_key: "asset_0", kind: "image" },
    { "idempotency-key": randomUUID() },
  );
  assert.ok(unauthJob.status === 403 || unauthJob.status === 404);

  // Validation: invalid target_key, missing target, incompatible kind, missing prompt
  const badKey = await apiJson(
    `/api/desk/v1/projects/${projectId}/jobs`,
    "POST",
    deskToken,
    { target_key: "bad_key", kind: "image" },
    { "idempotency-key": randomUUID() },
  );
  assert.equal(badKey.status, 400);
  assert.equal(badKey.body.error, "invalid_target_key");

  const missingAsset = await apiJson(
    `/api/desk/v1/projects/${projectId}/jobs`,
    "POST",
    deskToken,
    { target_key: "asset_99", kind: "image" },
    { "idempotency-key": randomUUID() },
  );
  assert.equal(missingAsset.status, 404);
  assert.equal(missingAsset.body.error, "asset_not_found");

  const assetAsVideo = await apiJson(
    `/api/desk/v1/projects/${projectId}/jobs`,
    "POST",
    deskToken,
    { target_key: "asset_0", kind: "video" },
    { "idempotency-key": randomUUID() },
  );
  assert.equal(assetAsVideo.status, 400);
  assert.equal(assetAsVideo.body.error, "invalid_node_type");

  const startAsVideo = await apiJson(
    `/api/desk/v1/projects/${projectId}/jobs`,
    "POST",
    deskToken,
    { target_key: "0:startFrame", kind: "video" },
    { "idempotency-key": randomUUID() },
  );
  assert.equal(startAsVideo.status, 400);
  assert.equal(startAsVideo.body.error, "invalid_node_type");

  const emptyPromptAsset = await apiJson(
    `/api/desk/v1/projects/${projectId}/jobs`,
    "POST",
    deskToken,
    { target_key: "asset_1", kind: "image" },
    { "idempotency-key": randomUUID() },
  );
  assert.equal(emptyPromptAsset.status, 400);
  assert.equal(emptyPromptAsset.body.error, "invalid_prompt");

  // Enqueue image for existing asset_0 with idempotency + failover from w1 -> w2
  const idemKey = randomUUID();
  const assetJobRes = await apiJson(
    `/api/desk/v1/projects/${projectId}/jobs`,
    "POST",
    deskToken,
    { target_key: "asset_0", kind: "image", count: 1 },
    { "idempotency-key": idemKey },
  );
  assert.equal(assetJobRes.status, 202, JSON.stringify(assetJobRes.body));
  const assetJobId = assetJobRes.body.job_id as string;

  // Idempotent replay returns same job_id
  const replayRes = await apiJson(
    `/api/desk/v1/projects/${projectId}/jobs`,
    "POST",
    deskToken,
    { target_key: "asset_0", kind: "image", count: 1 },
    { "idempotency-key": idemKey },
  );
  assert.equal(replayRes.status, 202);
  assert.equal(replayRes.body.job_id, assetJobId);

  // Active job conflict on same target_key
  const conflictRes = await apiJson(
    `/api/desk/v1/projects/${projectId}/jobs`,
    "POST",
    deskToken,
    { target_key: "asset_0", kind: "image", count: 1 },
    { "idempotency-key": randomUUID() },
  );
  assert.equal(conflictRes.status, 409);
  assert.equal(conflictRes.body.error, "scene_job_active");

  // w1 claims and fails with retryable error -> failover to w2 -> w2 succeeds
  const claimW1 = await claimNextMessage(w1.token);
  assert.ok(claimW1);
  assert.equal(claimW1.message.action, "image");
  await submitResult(claimW1.muse, {
    message_id: claimW1.message.id,
    claim_id: claimW1.message.claim_id,
    status: "failed",
    error: "worker_timeout",
  });

  const claimW2 = await claimNextMessage(w2.token);
  assert.ok(claimW2, "Expected asset_0 job to fail over to w2");
  const assetImgPath = await seedTestImage(ownerId, w2.recipient, "lantern-asset", claimW2.message.id, claimW2.message.claim_id);
  const subW2 = await submitResult(claimW2.muse, {
    message_id: claimW2.message.id,
    claim_id: claimW2.message.claim_id,
    status: "done",
    output: { file_paths: [assetImgPath] },
  });
  assert.equal(subW2.status, 200, JSON.stringify(subW2));

  // Poll job until succeeded and check project state linked asset_0.selected
  let finalAssetJob: Record<string, any> | null = null;
  let lastPolledAsset: Record<string, any> | null = null;
  for (let i = 0; i < 80; i++) {
    const polled = await apiJson(`/api/desk/v1/projects/${projectId}/jobs/${assetJobId}`, "GET", deskToken);
    lastPolledAsset = polled.body.job ?? null;
    if (lastPolledAsset?.status === "succeeded" || lastPolledAsset?.status === "failed") {
      finalAssetJob = lastPolledAsset;
      break;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(finalAssetJob?.status, "succeeded", `Expected asset_0 job to succeed, got: ${JSON.stringify(lastPolledAsset)}`);
  assert.equal(finalAssetJob.target_key, "asset_0");
  assert.equal(finalAssetJob.scene_id, null);
  assert.equal(finalAssetJob.result_asset_ids.length, 1);

  const projAfterAsset = await apiJson(`/api/tools/projects/${projectId}`, "GET", sessionToken);
  assert.equal(projAfterAsset.body.project.state.assets[0].selected.file_path, assetImgPath);

  // Enqueue video for existing scene target_key: "0:video"
  const vidJobRes = await apiJson(
    `/api/desk/v1/projects/${projectId}/jobs`,
    "POST",
    deskToken,
    { target_key: "0:video", kind: "video", count: 1 },
    { "idempotency-key": randomUUID() },
  );
  assert.equal(vidJobRes.status, 202, JSON.stringify(vidJobRes.body));
  const vidJobId = vidJobRes.body.job_id as string;

  // w1 is in cooldown after worker_timeout above, so scheduler dispatches 0:video to w2
  const claimVid = await claimNextMessage(w2.token);
  assert.ok(claimVid);
  assert.equal(claimVid.message.action, "video");
  const vidPath = seedTestVideo(ownerId, w2.recipient, "lantern-video", claimVid.message.id, claimVid.message.claim_id);
  const subVid = await submitResult(claimVid.muse, {
    message_id: claimVid.message.id,
    claim_id: claimVid.message.claim_id,
    status: "done",
    output: { file_paths: [vidPath] },
  });
  assert.equal(subVid.status, 200, JSON.stringify(subVid));

  let finalVidJob: Record<string, any> | null = null;
  for (let i = 0; i < 40; i++) {
    const polled = await apiJson(`/api/desk/v1/projects/${projectId}/jobs/${vidJobId}`, "GET", deskToken);
    if (polled.body.job?.status === "succeeded") {
      finalVidJob = polled.body.job;
      break;
    }
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.ok(finalVidJob, "Expected 0:video job to succeed");
  assert.equal(finalVidJob.target_key, "0:video");
  assert.equal(finalVidJob.scene_id, "s1");

  const projAfterVid = await apiJson(`/api/tools/projects/${projectId}`, "GET", sessionToken);
  assert.equal(projAfterVid.body.project.state.scenes[0].video.file_path, vidPath);
});

test("3. Desk asset jobs handle preceding deletion (shift), target deletion, and same-index replacement safely", async () => {
  clearWorkerCooldownsForTest();
  clearInFlightDispatchReservationsForTest();
  const { ownerId, sessionToken, deskToken } = createOwnerAndDesk();
  const worker = seedMuse(ownerId, { name: "ShiftWorker", email: "sw@corp.invalid", freePercent: 100 });

  const createProjectWithAssets = async (assets: Array<Record<string, unknown>>) => {
    const created = await apiJson(
      "/api/desk/v1/projects",
      "POST",
      deskToken,
      { name: `Asset Shift ${randomUUID()}`, tool_id: "ingredients", muse_recipients: [worker.recipient] },
      { "idempotency-key": randomUUID() },
    );
    assert.equal(created.status, 201);
    const projectId = created.body.project.id as string;
    const row = db.prepare("SELECT state_json FROM relay_tool_projects WHERE id = ?").get(projectId) as { state_json: string };
    const state = JSON.parse(row.state_json) as Record<string, unknown>;
    state.assets = assets;
    db.prepare("UPDATE relay_tool_projects SET state_json = ? WHERE id = ?").run(JSON.stringify(state), projectId);
    return projectId;
  };

  const waitJobDone = async (projectId: string, jobId: string) => {
    for (let i = 0; i < 60; i++) {
      const polled = await apiJson(`/api/desk/v1/projects/${projectId}/jobs/${jobId}`, "GET", deskToken);
      if (polled.body.job?.status === "succeeded" || polled.body.job?.status === "failed") {
        return polled.body.job as Record<string, any>;
      }
      await new Promise((r) => setTimeout(r, 30));
    }
    throw new Error("Timed out waiting for job");
  };

  // Case A: Preceding asset deleted while job for asset_1 is running -> shifts to index 0 and still links to A1
  const projShift = await createProjectWithAssets([
    { id: "asset_0", nameVi: "Đèn cũ", kind: "prop", prompt: "Old lantern", candidates: [] },
    { id: "asset_1", nameVi: "Kiếm bạc", kind: "prop", prompt: "Silver sword", candidates: [] },
  ]);
  const jobShiftRes = await apiJson(
    `/api/desk/v1/projects/${projShift}/jobs`,
    "POST",
    deskToken,
    { target_key: "asset_1", kind: "image", count: 1 },
    { "idempotency-key": randomUUID() },
  );
  assert.equal(jobShiftRes.status, 202);
  const claimShift = await claimNextMessage(worker.token);
  assert.ok(claimShift);

  // Delete asset_0 so Silver sword shifts to index 0 (preserving its stable uid assigned at enqueue)
  const rowShift = db.prepare("SELECT state_json FROM relay_tool_projects WHERE id = ?").get(projShift) as { state_json: string };
  const stateShift = JSON.parse(rowShift.state_json) as { assets: Array<Record<string, unknown>> };
  const shiftedSword = stateShift.assets[1]!;
  stateShift.assets = [{ ...shiftedSword, id: "asset_0" }];
  db.prepare("UPDATE relay_tool_projects SET state_json = ? WHERE id = ?").run(JSON.stringify(stateShift), projShift);

  const imgShift = await seedTestImage(ownerId, worker.recipient, "sword-shift", claimShift.message.id, claimShift.message.claim_id);
  await submitResult(claimShift.muse, {
    message_id: claimShift.message.id,
    claim_id: claimShift.message.claim_id,
    status: "done",
    output: { file_paths: [imgShift] },
  });
  const doneShift = await waitJobDone(projShift, jobShiftRes.body.job_id);
  assert.equal(doneShift.status, "succeeded");
  assert.equal(doneShift.target_key, "asset_0", "GET job target_key must reflect shifted index 0");
  assert.equal(doneShift.target_missing, undefined);
  const projAfterShift = await apiJson(`/api/tools/projects/${projShift}`, "GET", sessionToken);
  assert.equal(projAfterShift.body.project.state.assets.length, 1);
  assert.equal(projAfterShift.body.project.state.assets[0].nameVi, "Kiếm bạc");
  assert.equal(projAfterShift.body.project.state.assets[0].selected.file_path, imgShift);

  // Case B: Target asset_0 deleted while job is running -> asset_1 shifting into index 0 must NOT be overwritten
  const projDel = await createProjectWithAssets([
    { id: "asset_0", nameVi: "Mũ rơm", kind: "prop", prompt: "Straw hat", candidates: [] },
    { id: "asset_1", nameVi: "Áo choàng", kind: "prop", prompt: "Red cloak", candidates: [] },
  ]);
  const jobDelRes = await apiJson(
    `/api/desk/v1/projects/${projDel}/jobs`,
    "POST",
    deskToken,
    { target_key: "asset_0", kind: "image", count: 1 },
    { "idempotency-key": randomUUID() },
  );
  assert.equal(jobDelRes.status, 202);
  const claimDel = await claimNextMessage(worker.token);
  assert.ok(claimDel);

  const rowDel = db.prepare("SELECT state_json FROM relay_tool_projects WHERE id = ?").get(projDel) as { state_json: string };
  const stateDel = JSON.parse(rowDel.state_json) as Record<string, unknown>;
  stateDel.assets = [{ id: "asset_0", nameVi: "Áo choàng", kind: "prop", prompt: "Red cloak", candidates: [] }];
  db.prepare("UPDATE relay_tool_projects SET state_json = ? WHERE id = ?").run(JSON.stringify(stateDel), projDel);

  const imgDel = await seedTestImage(ownerId, worker.recipient, "hat-deleted", claimDel.message.id, claimDel.message.claim_id);
  await submitResult(claimDel.muse, {
    message_id: claimDel.message.id,
    claim_id: claimDel.message.claim_id,
    status: "done",
    output: { file_paths: [imgDel] },
  });
  const doneDel = await waitJobDone(projDel, jobDelRes.body.job_id);
  assert.equal(doneDel.target_key, null, "GET job target_key must be null when target asset is deleted");
  assert.equal(doneDel.target_missing, true);
  const projAfterDel = await apiJson(`/api/tools/projects/${projDel}`, "GET", sessionToken);
  assert.equal(projAfterDel.body.project.state.assets[0].nameVi, "Áo choàng");
  assert.equal(projAfterDel.body.project.state.assets[0].selected ?? null, null);
  assert.deepEqual(projAfterDel.body.project.state.assets[0].candidates, []);

  // Case C: Asset at index 0 replaced with a different asset (same positional id) -> replacement must NOT be overwritten
  const projRep = await createProjectWithAssets([
    { id: "asset_0", nameVi: "Cốc trà", kind: "prop", prompt: "Ceramic teacup", candidates: [] },
  ]);
  const jobRepRes = await apiJson(
    `/api/desk/v1/projects/${projRep}/jobs`,
    "POST",
    deskToken,
    { target_key: "asset_0", kind: "image", count: 1 },
    { "idempotency-key": randomUUID() },
  );
  assert.equal(jobRepRes.status, 202);
  const claimRep = await claimNextMessage(worker.token);
  assert.ok(claimRep);

  const rowRep = db.prepare("SELECT state_json FROM relay_tool_projects WHERE id = ?").get(projRep) as { state_json: string };
  const stateRep = JSON.parse(rowRep.state_json) as Record<string, unknown>;
  stateRep.assets = [{ id: "asset_0", nameVi: "Bình hoa", kind: "prop", prompt: "Blue porcelain vase", candidates: [] }];
  db.prepare("UPDATE relay_tool_projects SET state_json = ? WHERE id = ?").run(JSON.stringify(stateRep), projRep);

  const imgRep = await seedTestImage(ownerId, worker.recipient, "teacup-replaced", claimRep.message.id, claimRep.message.claim_id);
  await submitResult(claimRep.muse, {
    message_id: claimRep.message.id,
    claim_id: claimRep.message.claim_id,
    status: "done",
    output: { file_paths: [imgRep] },
  });
  await waitJobDone(projRep, jobRepRes.body.job_id);
  const projAfterRep = await apiJson(`/api/tools/projects/${projRep}`, "GET", sessionToken);
  assert.equal(projAfterRep.body.project.state.assets[0].nameVi, "Bình hoa");
  assert.equal(projAfterRep.body.project.state.assets[0].selected ?? null, null);
  assert.deepEqual(projAfterRep.body.project.state.assets[0].candidates, []);

  // Case D: Two assets with identical metadata (prompt/nameVi/kind) -> deleting target must NOT misattribute to duplicate
  const projDup = await createProjectWithAssets([
    { id: "asset_0", nameVi: "Ngọc bích", kind: "prop", prompt: "Green jade pendant", candidates: [] },
    { id: "asset_1", nameVi: "Ngọc bích", kind: "prop", prompt: "Green jade pendant", candidates: [] },
  ]);
  const jobDupRes = await apiJson(
    `/api/desk/v1/projects/${projDup}/jobs`,
    "POST",
    deskToken,
    { target_key: "asset_0", kind: "image", count: 1 },
    { "idempotency-key": randomUUID() },
  );
  assert.equal(jobDupRes.status, 202);
  const claimDup = await claimNextMessage(worker.token);
  assert.ok(claimDup);

  // Delete asset_0 (A0) so duplicate A1 shifts to index 0 with its own uid
  const rowDup = db.prepare("SELECT state_json FROM relay_tool_projects WHERE id = ?").get(projDup) as { state_json: string };
  const stateDup = JSON.parse(rowDup.state_json) as { assets: Array<Record<string, unknown>> };
  const remainingDup = { ...stateDup.assets[1]!, id: "asset_0" };
  stateDup.assets = [remainingDup];
  db.prepare("UPDATE relay_tool_projects SET state_json = ? WHERE id = ?").run(JSON.stringify(stateDup), projDup);

  const imgDup = await seedTestImage(ownerId, worker.recipient, "jade-deleted", claimDup.message.id, claimDup.message.claim_id);
  await submitResult(claimDup.muse, {
    message_id: claimDup.message.id,
    claim_id: claimDup.message.claim_id,
    status: "done",
    output: { file_paths: [imgDup] },
  });
  await waitJobDone(projDup, jobDupRes.body.job_id);
  const projAfterDup = await apiJson(`/api/tools/projects/${projDup}`, "GET", sessionToken);
  assert.equal(projAfterDup.body.project.state.assets[0].selected ?? null, null);
  assert.deepEqual(projAfterDup.body.project.state.assets[0].candidates, []);

  // Case E: Asset shifts from index 1 -> 0, then a new asset occupies index 1 and gets a new job;
  // both finalize + selectDeskStudioFrame keep rounds isolated by stable uid
  const projRound = await createProjectWithAssets([
    { id: "asset_0", nameVi: "Bỏ đi", kind: "prop", prompt: "Temporary item", candidates: [] },
    { id: "asset_1", nameVi: "Kiếm lửa", kind: "prop", prompt: "Flaming sword", candidates: [] },
  ]);
  const jobSwordRes = await apiJson(
    `/api/desk/v1/projects/${projRound}/jobs`,
    "POST",
    deskToken,
    { target_key: "asset_1", kind: "image", count: 1, review_candidates: true },
    { "idempotency-key": randomUUID() },
  );
  assert.equal(jobSwordRes.status, 202);
  const claimSword = await claimNextMessage(worker.token);
  assert.ok(claimSword);

  // Delete index 0 -> Flaming sword shifts to index 0; add Shield at index 1
  const rowRound = db.prepare("SELECT state_json FROM relay_tool_projects WHERE id = ?").get(projRound) as { state_json: string };
  const stateRound = JSON.parse(rowRound.state_json) as { assets: Array<Record<string, unknown>> };
  stateRound.assets = [
    { ...stateRound.assets[1]!, id: "asset_0" },
    { id: "asset_1", nameVi: "Khiên đồng", kind: "prop", prompt: "Bronze shield", candidates: [] },
  ];
  db.prepare("UPDATE relay_tool_projects SET state_json = ? WHERE id = ?").run(JSON.stringify(stateRound), projRound);

  // Enqueue new job at index 1 (asset_1 = Bronze shield) while Flaming sword job (enqueued at index 1) is still running
  const jobShieldRes = await apiJson(
    `/api/desk/v1/projects/${projRound}/jobs`,
    "POST",
    deskToken,
    { target_key: "asset_1", kind: "image", count: 1, review_candidates: true },
    { "idempotency-key": randomUUID() },
  );
  assert.equal(jobShieldRes.status, 202, JSON.stringify(jobShieldRes.body));
  const claimShield = await claimNextMessage(worker.token);
  assert.ok(claimShield);

  const imgSword = await seedTestImage(ownerId, worker.recipient, "sword-round", claimSword.message.id, claimSword.message.claim_id);
  await submitResult(claimSword.muse, {
    message_id: claimSword.message.id,
    claim_id: claimSword.message.claim_id,
    status: "done",
    output: { file_paths: [imgSword] },
  });
  const doneSword = await waitJobDone(projRound, jobSwordRes.body.job_id);
  assert.equal(doneSword.status, "succeeded");

  const imgShield = await seedTestImage(ownerId, worker.recipient, "shield-round", claimShield.message.id, claimShield.message.claim_id);
  await submitResult(claimShield.muse, {
    message_id: claimShield.message.id,
    claim_id: claimShield.message.claim_id,
    status: "done",
    output: { file_paths: [imgShield] },
  });
  const doneShield = await waitJobDone(projRound, jobShieldRes.body.job_id);
  assert.equal(doneShield.status, "succeeded");

  // Both selectDeskStudioFrame calls succeed independently without round collision
  const selSword = await apiJson(
    `/api/desk/v1/projects/${projRound}/jobs/${jobSwordRes.body.job_id}/selection`,
    "PUT",
    deskToken,
    { asset_id: doneSword.result_asset_ids[0] },
  );
  assert.equal(selSword.status, 200, JSON.stringify(selSword.body));

  const selShield = await apiJson(
    `/api/desk/v1/projects/${projRound}/jobs/${jobShieldRes.body.job_id}/selection`,
    "PUT",
    deskToken,
    { asset_id: doneShield.result_asset_ids[0] },
  );
  assert.equal(selShield.status, 200, JSON.stringify(selShield.body));

  const projAfterRound = await apiJson(`/api/tools/projects/${projRound}`, "GET", sessionToken);
  assert.equal(projAfterRound.body.project.state.assets[0].nameVi, "Kiếm lửa");
  assert.equal(projAfterRound.body.project.state.assets[0].selected.file_path, imgSword);
  assert.equal(projAfterRound.body.project.state.assets[1].nameVi, "Khiên đồng");
  assert.equal(projAfterRound.body.project.state.assets[1].selected.file_path, imgShield);
});

test("4. Real Canvas sanitize/PATCH and Desk PUT /storyboard preserve uid across shift, block index inheritance, and deduplicate uids", async () => {
  clearWorkerCooldownsForTest();
  clearInFlightDispatchReservationsForTest();
  const { ownerId, sessionToken, deskToken } = createOwnerAndDesk();
  const worker = seedMuse(ownerId, { name: "SavePathWorker", email: "spw@corp.invalid", freePercent: 100 });

  // 4A. Create Desk project with 2 assets via PUT /storyboard
  const created = await apiJson(
    "/api/desk/v1/projects",
    "POST",
    deskToken,
    { name: `Canvas Save Roundtrip ${randomUUID()}`, tool_id: "ingredients", muse_recipients: [worker.recipient] },
    { "idempotency-key": randomUUID() },
  );
  assert.equal(created.status, 201);
  const projectId = created.body.project.id as string;

  const sb1 = await apiJson(
    `/api/desk/v1/projects/${projectId}/storyboard`,
    "PUT",
    deskToken,
    {
      expected_revision: 0,
      topic: "Canvas save test",
      scenes: [
        { id: "s1", nameVi: "Cảnh 1", role: "hook", durationSeconds: 5, startPrompt: "Start", videoPrompt: "Video" },
      ],
      assets: [
        { id: "asset_0", nameVi: "Đèn cũ", kind: "prop", prompt: "Old lantern" },
        { id: "asset_1", nameVi: "Kiếm sáng", kind: "prop", prompt: "Glowing sword" },
      ],
    },
  );
  assert.equal(sb1.status, 200, JSON.stringify(sb1.body));
  const uid0 = sb1.body.project.state.assets[0].uid as string;
  const uid1 = sb1.body.project.state.assets[1].uid as string;
  assert.ok(uid0 && uid1 && uid0 !== uid1, "Each asset gets a unique stable uid");

  // Enqueue job for asset_1 (Glowing sword)
  const jobRes = await apiJson(
    `/api/desk/v1/projects/${projectId}/jobs`,
    "POST",
    deskToken,
    { target_key: "asset_1", kind: "image", count: 1, review_candidates: true },
    { "idempotency-key": randomUUID() },
  );
  assert.equal(jobRes.status, 202);
  const claim = await claimNextMessage(worker.token);
  assert.ok(claim);

  // Simulate real Canvas load -> sanitizeAssets -> delete asset_0 -> PATCH /api/tools/projects/:id
  const loaded = await apiJson(`/api/tools/projects/${projectId}`, "GET", sessionToken);
  const hydratedAssets = sanitizeAssetList(
    loaded.body.project.state.assets,
    (m) => (m && typeof m === "object" && "file_path" in m ? (m as any) : null),
  );
  assert.equal(hydratedAssets[1]?.uid, uid1, "Canvas sanitizeAssetList must preserve uid");
  const shiftedCanvasAssets = hydratedAssets.slice(1).map((a, idx) => ({ ...a, id: `asset_${idx}` }));
  const patchRes = await apiJson(
    `/api/tools/projects/${projectId}`,
    "PATCH",
    sessionToken,
    {
      state: {
        ...loaded.body.project.state,
        assets: shiftedCanvasAssets,
      },
    },
  );
  assert.equal(patchRes.status, 200, JSON.stringify(patchRes.body));
  assert.equal(patchRes.body.project.state.assets[0].uid, uid1, "PATCH preserves shifted asset uid");

  // Complete job -> finalize attaches candidate to shifted index 0 -> selectDeskStudioFrame succeeds
  const imgPath = await seedTestImage(ownerId, worker.recipient, "canvas-shifted-sword", claim.message.id, claim.message.claim_id);
  await submitResult(claim.muse, {
    message_id: claim.message.id,
    claim_id: claim.message.claim_id,
    status: "done",
    output: { file_paths: [imgPath] },
  });
  let doneJob: Record<string, any> | null = null;
  for (let i = 0; i < 60; i++) {
    const polled = await apiJson(`/api/desk/v1/projects/${projectId}/jobs/${jobRes.body.job_id}`, "GET", deskToken);
    if (polled.body.job?.status === "succeeded") {
      doneJob = polled.body.job;
      break;
    }
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.ok(doneJob);

  const selRes = await apiJson(
    `/api/desk/v1/projects/${projectId}/jobs/${jobRes.body.job_id}/selection`,
    "PUT",
    deskToken,
    { asset_id: doneJob.result_asset_ids[0] },
  );
  assert.equal(selRes.status, 200, JSON.stringify(selRes.body));
  const afterSel = await apiJson(`/api/tools/projects/${projectId}`, "GET", sessionToken);
  assert.equal(afterSel.body.project.state.assets[0].nameVi, "Kiếm sáng");
  assert.equal(afterSel.body.project.state.assets[0].selected.file_path, imgPath);

  // 4B. Test PUT /storyboard index-inheritance block & uid deduplication (when idle)
  const currentRev = afterSel.body.project.state_revision as number;
  const dupUid = randomUUID();
  const sbReplace = await apiJson(
    `/api/desk/v1/projects/${projectId}/storyboard`,
    "PUT",
    deskToken,
    {
      expected_revision: currentRev,
      topic: "Canvas save test",
      scenes: [
        { id: "s1", nameVi: "Cảnh 1", role: "hook", durationSeconds: 5, startPrompt: "Start", videoPrompt: "Video" },
      ],
      assets: [
        { id: "brand_new_asset", uid: dupUid, nameVi: "Khiên mới", kind: "prop", prompt: "New iron shield" },
        { id: "second_asset", uid: dupUid, nameVi: "Mũ sắt", kind: "prop", prompt: "Iron helm" },
      ],
    },
  );
  assert.equal(sbReplace.status, 200, JSON.stringify(sbReplace.body));
  const repAssets = sbReplace.body.project.state.assets as Array<Record<string, any>>;
  assert.notEqual(repAssets[0]!.uid, uid1, "Replacement asset must not inherit old asset uid by index");
  assert.notEqual(repAssets[0]!.uid, repAssets[1]!.uid, "Duplicate uids in payload must be deduplicated");
  assert.equal(repAssets[0]!.selected ?? null, null, "Replacement asset must not inherit old selection");
  assert.deepEqual(repAssets[0]!.candidates, [], "Replacement asset must not inherit old candidates");

  // 4C. Enqueue job on asset_0, then replace asset_0 via Canvas PATCH while job is running -> finalize & select must reject stale target
  const jobRepRes = await apiJson(
    `/api/desk/v1/projects/${projectId}/jobs`,
    "POST",
    deskToken,
    { target_key: "asset_0", kind: "image", count: 1, review_candidates: true },
    { "idempotency-key": randomUUID() },
  );
  assert.equal(jobRepRes.status, 202);
  const claimRep = await claimNextMessage(worker.token);
  assert.ok(claimRep);

  const loadedBeforeRep = await apiJson(`/api/tools/projects/${projectId}`, "GET", sessionToken);
  const patchRepRes = await apiJson(
    `/api/tools/projects/${projectId}`,
    "PATCH",
    sessionToken,
    {
      state: {
        ...loadedBeforeRep.body.project.state,
        assets: [
          { id: "asset_0", uid: randomUUID(), nameVi: "Ngọn đuốc", kind: "prop", prompt: "Burning torch", candidates: [], selected: null },
        ],
      },
    },
  );
  assert.equal(patchRepRes.status, 200, JSON.stringify(patchRepRes.body));

  // Complete old job -> must NOT overwrite replacement asset, and selection must return 409 frame_candidate_stale
  const imgOld = await seedTestImage(ownerId, worker.recipient, "stale-old-shield", claimRep.message.id, claimRep.message.claim_id);
  await submitResult(claimRep.muse, {
    message_id: claimRep.message.id,
    claim_id: claimRep.message.claim_id,
    status: "done",
    output: { file_paths: [imgOld] },
  });
  let doneRepJob: Record<string, any> | null = null;
  for (let i = 0; i < 60; i++) {
    const polled = await apiJson(`/api/desk/v1/projects/${projectId}/jobs/${jobRepRes.body.job_id}`, "GET", deskToken);
    if (polled.body.job?.status === "succeeded") {
      doneRepJob = polled.body.job;
      break;
    }
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.ok(doneRepJob);

  const afterStale = await apiJson(`/api/tools/projects/${projectId}`, "GET", sessionToken);
  assert.equal(afterStale.body.project.state.assets[0].nameVi, "Ngọn đuốc");
  assert.equal(afterStale.body.project.state.assets[0].selected ?? null, null);
  assert.deepEqual(afterStale.body.project.state.assets[0].candidates, []);

  const staleSel = await apiJson(
    `/api/desk/v1/projects/${projectId}/jobs/${jobRepRes.body.job_id}/selection`,
    "PUT",
    deskToken,
    { asset_id: doneRepJob.result_asset_ids[0] },
  );
  assert.equal(staleSel.status, 409);
  assert.equal(staleSel.body.error, "frame_candidate_stale");

  // 4D. Job completes with candidate (unselected), then asset is replaced via PUT /storyboard with identical metadata but NO uid -> old candidate must be rejected
  const jobMetaRes = await apiJson(
    `/api/desk/v1/projects/${projectId}/jobs`,
    "POST",
    deskToken,
    { target_key: "asset_0", kind: "image", count: 1, review_candidates: true },
    { "idempotency-key": randomUUID() },
  );
  assert.equal(jobMetaRes.status, 202);
  const claimMeta = await claimNextMessage(worker.token);
  assert.ok(claimMeta);
  const imgMeta = await seedTestImage(ownerId, worker.recipient, "torch-cand", claimMeta.message.id, claimMeta.message.claim_id);
  await submitResult(claimMeta.muse, {
    message_id: claimMeta.message.id,
    claim_id: claimMeta.message.claim_id,
    status: "done",
    output: { file_paths: [imgMeta] },
  });
  let doneMetaJob: Record<string, any> | null = null;
  for (let i = 0; i < 60; i++) {
    const polled = await apiJson(`/api/desk/v1/projects/${projectId}/jobs/${jobMetaRes.body.job_id}`, "GET", deskToken);
    if (polled.body.job?.status === "succeeded") {
      doneMetaJob = polled.body.job;
      break;
    }
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.ok(doneMetaJob);
  assert.equal(doneMetaJob.target_key, "asset_0");

  const beforeMetaReplace = await apiJson(`/api/tools/projects/${projectId}`, "GET", sessionToken);
  const torchUid = beforeMetaReplace.body.project.state.assets[0].uid as string;
  const metaReplace = await apiJson(
    `/api/desk/v1/projects/${projectId}/storyboard`,
    "PUT",
    deskToken,
    {
      expected_revision: beforeMetaReplace.body.project.state_revision,
      topic: "Canvas save test",
      scenes: [
        { id: "s1", nameVi: "Cảnh 1", role: "hook", durationSeconds: 5, startPrompt: "Start", videoPrompt: "Video" },
      ],
      assets: [
        { id: "asset_0", nameVi: "Ngọn đuốc", kind: "prop", prompt: "Burning torch" },
      ],
    },
  );
  assert.equal(metaReplace.status, 200, JSON.stringify(metaReplace.body));
  assert.notEqual(metaReplace.body.project.state.assets[0].uid, torchUid, "PUT without uid must not inherit old uid by metadata");
  assert.deepEqual(metaReplace.body.project.state.assets[0].candidates, [], "PUT without uid must not inherit old candidates by metadata");
  assert.equal(metaReplace.body.project.state.assets[0].selected ?? null, null);

  const jobAfterMetaReplace = await apiJson(`/api/desk/v1/projects/${projectId}/jobs/${jobMetaRes.body.job_id}`, "GET", deskToken);
  assert.equal(jobAfterMetaReplace.body.job.target_key, null);
  assert.equal(jobAfterMetaReplace.body.job.target_missing, true);

  const rejectOldCand = await apiJson(
    `/api/desk/v1/projects/${projectId}/jobs/${jobMetaRes.body.job_id}/selection`,
    "PUT",
    deskToken,
    { asset_id: doneMetaJob.result_asset_ids[0] },
  );
  assert.equal(rejectOldCand.status, 409);
  assert.equal(rejectOldCand.body.error, "frame_candidate_stale");
});
