import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import express from "express";

import {
  buildNodeDependencyBadges,
  remapDeletedNodePathsAfterAssetDelete,
  removeImageFromAsset,
  removeImageFromFrame,
  resolveScopedAssetsForTarget,
} from "../../dashboard/src/components/studio/canvasAssets.ts";
import {
  MAX_INGREDIENTS_IMAGES,
  resolveIngredientImages,
} from "../../dashboard/src/lib/studioTools.ts";
import {
  applySlotResultToRows,
  applySlotStatusToRows,
  bindStartedJobToRows,
  buildNodeGridItems,
  buildProjectChatSlotEntries,
  createPendingSlotRows,
  formatSlotErrorReason,
  formatSlotStateDetail,
  M4A_STATE_TO_STATUS,
  pendingSlotIdentityKey,
  reconcileToolJobsIntoSlotRows,
  resolveSlotStatus,
  slotIdentityKey,
} from "../../dashboard/src/components/studio/canvasJobProgress.ts";

test("canvasJobProgress pure helpers: gen x3 immediate rows, pre-ID cancel, needs_review, and reconciliation", () => {
  const pending = createPendingSlotRows("start_0", 7, 3);
  assert.equal(pending.length, 3);
  assert.deepEqual(pending.map((r) => [r.index, r.status, r.jobId]), [
    [0, "queued", null],
    [1, "queued", null],
    [2, "queued", null],
  ]);

  const preCancelled = new Set<string>([pendingSlotIdentityKey("start_0", 7, 1)]);
  const bound = bindStartedJobToRows(
    pending,
    "start_0",
    7,
    "job-1",
    [
      { index: 0, recipient: "a", muse_name: "Muse A" },
      { index: 1, recipient: "b", muse_name: "Muse B" },
      { index: 2, recipient: "c", muse_name: "Muse C" },
    ],
    preCancelled,
  );
  assert.deepEqual(bound.cancelledIndicesToNotify, [1]);
  assert.deepEqual(bound.rows.map((r) => [r.index, r.jobId]), [
    [0, "job-1"],
    [2, "job-1"],
  ]);

  const withReview = applySlotStatusToRows(
    bound.rows,
    "job-1",
    2,
    {
      m4aJobId: "m4a-2",
      status: "needs_review",
      error: { code: "REVIEW_GATE", message: "Check prompt" },
    },
    new Set(),
  );
  const reviewRow = withReview.find((r) => r.index === 2);
  assert.ok(reviewRow);
  assert.equal(reviewRow.status, "needs_review");
  assert.equal(reviewRow.m4aJobId, "m4a-2");
  assert.equal(formatSlotErrorReason(reviewRow.error), "REVIEW_GATE: Check prompt");

  const afterSuccess = applySlotStatusToRows(
    withReview,
    "job-1",
    0,
    { m4aJobId: "m4a-0", status: "succeeded", error: null },
    new Set(),
  );
  assert.deepEqual(afterSuccess.map((r) => r.index), [0, 2]);

  // Out-of-order result replacement (3 -> 1 -> 2): slot 2 replaced in-place, new batch sits above old candidates
  const batch3 = createPendingSlotRows("start_0", 9, 3);
  const bound3 = bindStartedJobToRows(
    batch3,
    "start_0",
    9,
    "job-3",
    [
      { index: 0, recipient: "a", muse_name: "A" },
      { index: 1, recipient: "b", muse_name: "B" },
      { index: 2, recipient: "c", muse_name: "C" },
    ],
    new Set(),
  ).rows;
  const after3 = applySlotResultToRows(
    bound3,
    "job-3",
    2,
    { id: "r2", file_path: "gw://x/2.png", created_at: "" },
    new Set(),
  );
  const oldCand = { id: "old-0", file_path: "gw://x/old.png", created_at: "" };
  const gridAfter3 = buildNodeGridItems(after3, [oldCand]);
  assert.deepEqual(
    gridAfter3.map((g) => (g.kind === "placeholder" ? `ph:${g.slotRow.index}` : `cand:${g.candidate.file_path}`)),
    ["ph:0", "ph:1", "cand:gw://x/2.png", "cand:gw://x/old.png"],
  );
  const after1 = applySlotResultToRows(
    after3,
    "job-3",
    0,
    { id: "r0", file_path: "gw://x/0.png", created_at: "" },
    new Set(),
  );
  const gridAfter1 = buildNodeGridItems(after1, [oldCand]);
  assert.deepEqual(
    gridAfter1.map((g) => (g.kind === "placeholder" ? `ph:${g.slotRow.index}` : `cand:${g.candidate.file_path}`)),
    ["cand:gw://x/0.png", "ph:1", "cand:gw://x/2.png", "cand:gw://x/old.png"],
  );

  const reconciled = reconcileToolJobsIntoSlotRows(
    [],
    [
      {
        id: "job-1",
        project_id: "p1",
        scene_index: 0,
        node_type: "video",
        kind: "video",
        status: "running",
        expected_count: 3,
        jobs: [
          { index: 0, recipient: "a", muse_name: "Muse A", m4a_job_id: "m4a-0", status: "succeeded" },
          { index: 1, recipient: "b", muse_name: "Muse B", m4a_job_id: "m4a-1", local_cancelled: true, status: "cancelled" },
          { index: 2, recipient: "c", muse_name: "Muse C", m4a_job_id: "m4a-2", status: "needs_review", error: { code: "E1", message: "Verify" } },
        ],
        results: [{ index: 0, recipient: "a", muse_name: "Muse A", file_paths: ["gw://1/v.mp4"], error: null }],
        error: null,
        created_at: "",
        updated_at: "",
      },
    ],
    new Set([slotIdentityKey("job-1", 1)]),
  );
  assert.equal(reconciled.length, 2);
  assert.equal(reconciled[0]?.index, 0);
  assert.equal(reconciled[0]?.resultRef?.file_path, "gw://1/v.mp4");
  assert.equal(reconciled[1]?.index, 2);
  assert.equal(reconciled[1]?.status, "needs_review");

  // Unified Ingredients gallery: merges old candidates + selectedImages + selected, dedupes, and keeps 10 images
  const tenImages = Array.from({ length: 10 }, (_, i) => ({
    id: `img-${i}`,
    file_path: `gw://ing/${i}.png`,
    created_at: "",
  }));
  const mergedGallery = resolveIngredientImages({
    candidates: [tenImages[0]!, tenImages[1]!, tenImages[2]!],
    selectedImages: [tenImages[1]!, ...tenImages.slice(3)],
    selected: tenImages[0]!,
  });
  assert.equal(MAX_INGREDIENTS_IMAGES, 5);
  assert.equal(mergedGallery.length, 10);
  assert.deepEqual(
    mergedGallery.map((m) => m.file_path),
    tenImages.map((m) => m.file_path),
  );

  // Mid-batch deletion: deleted image disappears from slotRows/grid immediately and stays excluded on sync
  const deletedSet = new Set(["gw://x/2.png"]);
  const gridAfterDelete = buildNodeGridItems(after1, [oldCand], deletedSet);
  assert.deepEqual(
    gridAfterDelete.map((g) => (g.kind === "placeholder" ? `ph:${g.slotRow.index}` : `cand:${g.candidate.file_path}`)),
    ["cand:gw://x/0.png", "ph:1", "cand:gw://x/old.png"],
  );
  const reconciledWithDeleted = reconcileToolJobsIntoSlotRows(
    [],
    [
      {
        id: "job-del",
        project_id: "p1",
        scene_index: 0,
        node_type: "start",
        kind: "image",
        status: "running",
        expected_count: 2,
        jobs: [
          { index: 0, recipient: "a", muse_name: "A", status: "succeeded" },
          { index: 1, recipient: "b", muse_name: "B", status: "running" },
        ],
        results: [{ index: 0, recipient: "a", muse_name: "A", file_paths: ["gw://x/2.png"], error: null }],
        error: null,
        created_at: "",
        updated_at: "",
      },
    ],
    new Set(),
    deletedSet,
  );
  assert.deepEqual(reconciledWithDeleted.map((r) => [r.index, r.status]), [[1, "running"]]);

  // Dependency badges: branch asset inheritance to start/end/video, source node colors, and dedupe
  const assets = [{ id: "a0", nameVi: "Đèn lồng", kind: "prop" as const, prompt: "", candidates: [], selected: null }];
  const edges = [{ id: "e1", from: "asset_0", to: "branch_0" }];
  const inheritedStart = resolveScopedAssetsForTarget(assets, edges, [], "start_0");
  const inheritedVideo = resolveScopedAssetsForTarget(assets, edges, [], "video_0");
  assert.equal(inheritedStart.length, 1);
  assert.equal(inheritedVideo.length, 1);
  const badges = buildNodeDependencyBadges({
    predecessorLabels: ["S9_IMAGES", "S01_END", "S01_VIDEO"],
    scopedCharacters: [{ id: "c1", nameVi: "Tiểu Hồ" }],
    scopedAssets: [...inheritedStart, ...inheritedVideo],
  });
  assert.deepEqual(
    badges.map((b) => [b.kind, b.label]),
    [
      ["start", "S9_IMAGES"],
      ["end", "S01_END"],
      ["video", "S01_VIDEO"],
      ["char", "Tiểu Hồ"],
      ["asset", "Đèn lồng"],
    ],
  );

  // Regression: asset delete from modal removes from both selected and candidates while keeping others
  const assetWithDup = {
    id: "a1",
    nameVi: "Đèn",
    kind: "prop" as const,
    prompt: "",
    selected: { id: "sel-1", file_path: "gw://a/1.png", created_at: "" },
    candidates: [
      { id: "cand-1", file_path: "gw://a/1.png", created_at: "" },
      { id: "cand-2", file_path: "gw://a/2.png", created_at: "" },
    ],
  };
  const assetRes = removeImageFromAsset(assetWithDup, "gw://a/1.png");
  assert.equal(assetRes.nextAsset.selected, null);
  assert.deepEqual(assetRes.nextAsset.candidates.map((c) => c.file_path), ["gw://a/2.png"]);
  assert.deepEqual(assetRes.removedIds, ["sel-1", "cand-1"]);

  // Regression: Start/End delete from modal only removes viewed image, preserves other candidates & isGenerating
  const frameRunning = {
    prompt: "p",
    selected: { id: "f-sel", file_path: "gw://f/1.png", created_at: "" },
    candidates: [
      { id: "f-c1", file_path: "gw://f/1.png", created_at: "" },
      { id: "f-c2", file_path: "gw://f/2.png", created_at: "" },
    ],
    isGenerating: true,
    error: null,
  };
  const frameRes = removeImageFromFrame(frameRunning, "gw://f/1.png");
  assert.equal(frameRes.nextFrame.selected, null);
  assert.equal(frameRes.nextFrame.isGenerating, true);
  assert.deepEqual(frameRes.nextFrame.candidates.map((c) => c.file_path), ["gw://f/2.png"]);
  assert.deepEqual(frameRes.removedIds, ["f-sel", "f-c1"]);

  // Deleted frame image does not reappear when job batch finishes
  const doneReconciled = reconcileToolJobsIntoSlotRows(
    [],
    [
      {
        id: "job-done-sync",
        project_id: "p1",
        scene_index: 0,
        node_type: "start",
        kind: "image",
        status: "running",
        expected_count: 2,
        jobs: [
          { index: 0, recipient: "a", muse_name: "A", status: "succeeded" },
          { index: 1, recipient: "b", muse_name: "B", status: "running" },
        ],
        results: [{ index: 0, recipient: "a", muse_name: "A", file_paths: ["gw://f/1.png"], error: null }],
        error: null,
        created_at: "",
        updated_at: "",
      },
    ],
    new Set(),
    new Set(["gw://f/1.png"]),
  );
  assert.deepEqual(doneReconciled.map((r) => r.index), [1]);

  // Node-scoped delete: two nodes sharing the same file_path, deleting on start_0 preserves start_1
  const sharedPath = "gw://shared/reused.png";
  const nodeDeleted = new Map<string, Set<string>>([["start_0", new Set([sharedPath])]]);
  const sharedCand0 = { id: "s0", file_path: sharedPath, created_at: "" };
  const sharedCand1 = { id: "s1", file_path: sharedPath, created_at: "" };
  assert.deepEqual(
    buildNodeGridItems([], [sharedCand0], nodeDeleted.get("start_0")),
    [],
  );
  assert.deepEqual(
    buildNodeGridItems([], [sharedCand1], nodeDeleted.get("start_1")).map((g) => g.kind === "candidate" ? g.candidate.file_path : ""),
    [sharedPath],
  );
  const scopedReconciled = reconcileToolJobsIntoSlotRows(
    [],
    [
      {
        id: "job-s0",
        project_id: "p1",
        scene_index: 0,
        node_type: "start",
        kind: "image",
        status: "running",
        expected_count: 2,
        jobs: [
          { index: 0, recipient: "a", muse_name: "A", status: "succeeded" },
          { index: 1, recipient: "b", muse_name: "B", status: "running" },
        ],
        results: [{ index: 0, recipient: "a", muse_name: "A", file_paths: [sharedPath], error: null }],
        error: null,
        created_at: "",
        updated_at: "",
      },
      {
        id: "job-s1",
        project_id: "p1",
        scene_index: 1,
        node_type: "start",
        kind: "image",
        status: "running",
        expected_count: 2,
        jobs: [
          { index: 0, recipient: "a", muse_name: "A", status: "succeeded" },
          { index: 1, recipient: "b", muse_name: "B", status: "running" },
        ],
        results: [{ index: 0, recipient: "a", muse_name: "A", file_paths: [sharedPath], error: null }],
        error: null,
        created_at: "",
        updated_at: "",
      },
    ],
    new Set(),
    undefined,
    nodeDeleted,
  );
  assert.deepEqual(scopedReconciled.map((r) => [r.nodeKey, r.index, r.resultRef?.file_path ?? null]), [
    ["start_0", 1, null],
    ["start_1", 0, sharedPath],
    ["start_1", 1, null],
  ]);

  // Remap deletedNodePaths when asset_0 is deleted: asset_0 mark dropped, asset_2 -> asset_1, start_0 kept
  const beforeRemap = new Map<string, Set<string>>([
    ["asset_0", new Set([sharedPath])],
    ["asset_2", new Set(["gw://other/keep-mark.png"])],
    ["start_0", new Set(["gw://s/0.png"])],
  ]);
  const afterRemap = remapDeletedNodePathsAfterAssetDelete(0, beforeRemap);
  assert.equal(afterRemap.has("asset_0"), false);
  assert.deepEqual(Array.from(afterRemap.get("asset_1") ?? []), ["gw://other/keep-mark.png"]);
  assert.deepEqual(Array.from(afterRemap.get("start_0") ?? []), ["gw://s/0.png"]);
});

test("Canvas job progress: gen x3, local stop-tracking without M4A cancel, needs_review resubmit/cancel, 409 error, and isolation", async () => {
  const temp = mkdtempSync(join(tmpdir(), "canvas-job-progress-"));
  const ownerId = "11111111-1111-4111-8111-111111111111";
  const otherOwnerId = "22222222-2222-4222-8222-222222222222";
  const upstreamKey = "test-canvas-progress-key";
  const accountIds = ["m4a-1", "m4a-2", "m4a-3"];
  const aliasFor = (id: string) => `${id}@example.test`;

  interface MockJob {
    id: string;
    kind: "image" | "video";
    account: string;
    status: "queued" | "running" | "needs_review" | "succeeded" | "failed" | "cancelled";
    error: { code: string; message: string } | null;
    outputs: Array<{ asset_id: string; available: boolean; filename: string; bytes: number; mime: string }>;
  }

  const m4aJobs = new Map<string, MockJob>();
  const m4aCancelCalls: string[] = [];
  const m4aResubmitCalls: string[] = [];
  let nextJobSeq = 0;
  let forceResubmitStatus: number | null = null;
  let forceCancelStatus: number | null = null;

  const upstream = createServer(async (req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.headers.authorization !== `Bearer ${upstreamKey}`) {
      res.writeHead(401).end("{}");
      return;
    }
    const url = req.url ?? "";
    if (url === "/v1/status") {
      res.end(JSON.stringify({
        service: "muse4ai",
        version: "4.0.0",
        key: { scope: "staff" },
        capabilities: { image_from_text: true, image_edit: true, video_from_text: true, video_from_image: true, chat: true },
        accounts: {
          items: accountIds.map((id) => ({
            alias: aliasFor(id),
            group: "ready",
            quota: { weekly_used_percent: 10, stale: false, tier: "ok" },
          })),
        },
      }));
      return;
    }
    if (url === "/v1/accounts") {
      res.end(JSON.stringify({
        accounts: accountIds.map((id) => ({
          id,
          alias: aliasFor(id),
          group: "ready",
          media_rotation: true,
          max_concurrent: 3,
        })),
      }));
      return;
    }
    if (url === "/v1/jobs" && req.method === "POST") {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const input = JSON.parse(Buffer.concat(chunks).toString()) as { kind: "image" | "video"; account: string };
      nextJobSeq += 1;
      const id = `m4a-job-${nextJobSeq}`;
      const job: MockJob = {
        id,
        kind: input.kind,
        account: input.account,
        status: "running",
        error: null,
        outputs: [{
          asset_id: `asset-${id}`,
          available: true,
          filename: input.kind === "image" ? `${id}.png` : `${id}.mp4`,
          bytes: Buffer.byteLength(`content-${id}`),
          mime: input.kind === "image" ? "image/png" : "video/mp4",
        }],
      };
      m4aJobs.set(id, job);
      res.end(JSON.stringify({ jobs: [job] }));
      return;
    }
    const jobMatch = /^\/v1\/jobs\/([^/]+)$/.exec(url);
    if (jobMatch && req.method === "GET") {
      const job = m4aJobs.get(decodeURIComponent(jobMatch[1]!));
      if (!job) {
        res.writeHead(404).end(JSON.stringify({ code: "not_found" }));
        return;
      }
      res.end(JSON.stringify({ ...job, conversation_id: null, result: null, note: null }));
      return;
    }
    const resubmitMatch = /^\/v1\/jobs\/([^/]+)\/resubmit$/.exec(url);
    if (resubmitMatch && req.method === "POST") {
      const id = decodeURIComponent(resubmitMatch[1]!);
      m4aResubmitCalls.push(id);
      if (forceResubmitStatus) {
        res.writeHead(forceResubmitStatus).end(JSON.stringify({ code: "job_not_resubmittable" }));
        return;
      }
      const job = m4aJobs.get(id);
      if (!job || job.status !== "needs_review") {
        res.writeHead(409).end(JSON.stringify({ code: "job_not_resubmittable" }));
        return;
      }
      job.status = "queued";
      job.error = null;
      res.end(JSON.stringify({ ...job, conversation_id: null, result: null, note: null }));
      return;
    }
    const cancelMatch = /^\/v1\/jobs\/([^/]+)\/cancel$/.exec(url);
    if (cancelMatch && req.method === "POST") {
      const id = decodeURIComponent(cancelMatch[1]!);
      m4aCancelCalls.push(id);
      if (forceCancelStatus) {
        res.writeHead(forceCancelStatus).end(JSON.stringify({ code: "job_not_cancellable" }));
        return;
      }
      const job = m4aJobs.get(id);
      if (!job || job.status === "succeeded" || job.status === "failed" || job.status === "cancelled") {
        res.writeHead(409).end(JSON.stringify({ code: "job_not_cancellable" }));
        return;
      }
      job.status = "cancelled";
      job.error = null;
      res.end(JSON.stringify({ ...job, conversation_id: null, result: null, note: null }));
      return;
    }
    const assetMatch = /^\/v1\/assets\/([^/]+)\/content$/.exec(url);
    if (assetMatch) {
      const assetId = decodeURIComponent(assetMatch[1]!);
      const jobId = assetId.replace(/^asset-/, "");
      res.end(`content-${jobId}`);
      return;
    }
    res.writeHead(404).end("{}");
  });

  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const upstreamAddress = upstream.address();
  assert.ok(upstreamAddress && typeof upstreamAddress !== "string");

  Object.assign(process.env, {
    RELAY_DB_PATH: join(temp, "relay.db"),
    RELAY_SIGNING_SECRET: "isolated-canvas-progress-secret",
    RELAY_OWNER_ID: ownerId,
    RELAY_ENABLE_LEGACY_HELPER: "false",
    OWNER_EMAIL: "canvas-progress@example.test",
    OWNER_PASSWORD: "test-password",
    OWNER_PASSWORD_HASH: "",
    MUSE4AI_API_KEY: upstreamKey,
    MUSE4AI_BASE_URL: `http://127.0.0.1:${upstreamAddress.port}`,
  });

  const { db, closeDb } = await import("../src/db.js");
  const { bootstrapOwnerUser, mountAuth } = await import("../src/auth.js");
  const { mountMuse4aiSettings } = await import("../src/muse4ai/settings.js");
  const { mountTools } = await import("../src/tools.js");

  let appServer: ReturnType<express.Express["listen"]> | undefined;
  try {
    await bootstrapOwnerUser();
    const now = new Date().toISOString();
    const projectId = "33333333-3333-4333-8333-333333333333";
    const otherProjectId = "44444444-4444-4444-8444-444444444444";
    const initialState = {
      scenes: [{
        id: "scene-1",
        plan: { id: "S01", title: "Scene 1", startPrompt: "p1", endPrompt: "p2", videoPrompt: "vp1" },
        startFrame: { selected: null, candidates: [], isGenerating: false, error: null },
        endFrame: { selected: null, candidates: [], isGenerating: false, error: null },
        video: { file_path: null, candidates: [], isRendering: false, error: null },
      }],
    };
    db.prepare(
      `INSERT INTO relay_tool_projects (id, owner_id, tool_id, name, description, openai_agent_id, muse_recipients_json, m4a_account_ids_json, state_json, orchestrator, created_at, updated_at)
       VALUES (?, ?, 'cinemaflow', 'Canvas Progress', '', '', '[]', ?, ?, 'desk', ?, ?)`,
    ).run(projectId, ownerId, JSON.stringify(accountIds), JSON.stringify(initialState), now, now);
    db.prepare(
      `INSERT INTO relay_tool_projects (id, owner_id, tool_id, name, description, openai_agent_id, muse_recipients_json, m4a_account_ids_json, state_json, orchestrator, created_at, updated_at)
       VALUES (?, ?, 'cinemaflow', 'Other Project', '', '', '[]', ?, ?, 'desk', ?, ?)`,
    ).run(otherProjectId, otherOwnerId, JSON.stringify(accountIds), JSON.stringify(initialState), now, now);

    const app = express();
    app.use(express.json());
    mountAuth(app);
    mountMuse4aiSettings(app);
    mountTools(app);
    appServer = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => appServer!.once("listening", resolve));
    const appAddress = appServer.address();
    assert.ok(appAddress && typeof appAddress !== "string");
    const baseUrl = `http://127.0.0.1:${appAddress.port}`;
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "canvas-progress@example.test", password: "test-password" }),
    });
    assert.equal(loginRes.status, 200);
    const { token: ownerToken } = await loginRes.json() as { token: string };

    // 1) Start gen x3 image job (SSE stream)
    const sseController = new AbortController();
    const genRes = await fetch(`${baseUrl}/api/tools/projects/${projectId}/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({
        kind: "image",
        prompt: "A warm lantern",
        aspect_ratio: "9:16",
        count: 3,
        target: { scene_index: 0, node_type: "start" },
        stream: true,
      }),
      signal: sseController.signal,
    });
    assert.equal(genRes.status, 200);

    // Wait until all 3 M4A jobs are created
    const waitFor = async (fn: () => boolean, label = "waitFor", timeoutMs = 6_000) => {
      const deadline = Date.now() + timeoutMs;
      while (!fn()) {
        if (Date.now() > deadline) throw new Error(`${label} timeout`);
        await new Promise((r) => setTimeout(r, 50));
      }
    };

    await waitFor(() => m4aJobs.size === 3);
    await waitFor(() => {
      const row = db.prepare("SELECT jobs_meta_json FROM relay_tool_generation_jobs WHERE project_id = ?").get(projectId) as { jobs_meta_json: string } | undefined;
      if (!row) return false;
      const metas = JSON.parse(row.jobs_meta_json) as Array<{ m4a_job_id?: string }>;
      return metas.length === 3 && metas.every((m) => Boolean(m.m4a_job_id));
    });
    const jobsRes1 = await fetch(`${baseUrl}/api/tools/projects/${projectId}/jobs`, {
      headers: { Authorization: `Bearer ${ownerToken}` },
    }).then((r) => r.json()) as { jobs: Array<{ id: string; status: string; jobs: Array<{ index: number; m4a_job_id?: string; status?: string; error?: { code: string; message: string } | null }> }> };
    assert.equal(jobsRes1.jobs.length, 1);
    const relayJobId = jobsRes1.jobs[0]!.id;
    assert.equal(jobsRes1.jobs[0]!.jobs.length, 3);

    // 2) Isolation check: other owner's project cannot be accessed, and invalid/missing slot returns 404
    const crossProjRes = await fetch(`${baseUrl}/api/tools/projects/${otherProjectId}/jobs/${relayJobId}/slots/0/stop-tracking`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(crossProjRes.status, 404);
    const crossResubmitRes = await fetch(`${baseUrl}/api/tools/projects/${otherProjectId}/jobs/${relayJobId}/slots/0/resubmit`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(crossResubmitRes.status, 404);

    // 3) Local Cancel (stop-tracking) on slot 1 BEFORE needs_review -> must NOT cancel M4A!
    const stopRes = await fetch(`${baseUrl}/api/tools/projects/${projectId}/jobs/${relayJobId}/slots/1/stop-tracking`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(stopRes.status, 200);
    assert.equal(m4aCancelCalls.length, 0, "local stop-tracking must not call M4A cancel");

    // Simulate M4A returning a late result for slot 1 -> Relay must ignore it
    const slot1M4aId = jobsRes1.jobs[0]!.jobs.find((s) => s.index === 1)?.m4a_job_id!;
    const slot0M4aId = jobsRes1.jobs[0]!.jobs.find((s) => s.index === 0)?.m4a_job_id!;
    const slot2M4aId = jobsRes1.jobs[0]!.jobs.find((s) => s.index === 2)?.m4a_job_id!;
    m4aJobs.get(slot1M4aId)!.status = "succeeded";

    // 4) Put slot 0 into needs_review and complete slot 2
    m4aJobs.get(slot0M4aId)!.status = "needs_review";
    m4aJobs.get(slot0M4aId)!.error = { code: "HUMAN_REVIEW", message: "Verify lantern prompt" };
    m4aJobs.get(slot2M4aId)!.status = "succeeded";

    await waitFor(() => {
      const row = db.prepare("SELECT jobs_meta_json, results_json FROM relay_tool_generation_jobs WHERE id = ?").get(relayJobId) as { jobs_meta_json: string; results_json: string } | undefined;
      if (!row) return false;
      const metas = JSON.parse(row.jobs_meta_json) as Array<{ index: number; status?: string }>;
      const results = JSON.parse(row.results_json) as Array<{ index: number; file_paths: string[]; error?: string | null }>;
      return metas.find((m) => m.index === 0)?.status === "needs_review" &&
        results.some((r) => r.index === 2 && (r.file_paths.length > 0 || Boolean(r.error)));
    }, "slot0_needs_review_and_slot2_result").catch((err) => {
      const row = db.prepare("SELECT status, jobs_meta_json, results_json FROM relay_tool_generation_jobs WHERE id = ?").get(relayJobId);
      throw new Error(`${(err as Error).message} row=${JSON.stringify(row)}`);
    });

    // Verify slot 0 exposes error & slot 1 late result was ignored
    const jobsRes2 = await fetch(`${baseUrl}/api/tools/projects/${projectId}/jobs`, {
      headers: { Authorization: `Bearer ${ownerToken}` },
    }).then((r) => r.json()) as { jobs: Array<{ status: string; jobs: Array<{ index: number; status?: string; error?: { code: string; message: string } | null }>; results: Array<{ index: number }> }> };
    const slot0Meta = jobsRes2.jobs[0]!.jobs.find((s) => s.index === 0);
    assert.equal(slot0Meta?.status, "needs_review");
    assert.deepEqual(slot0Meta?.error, { code: "HUMAN_REVIEW", message: "Verify lantern prompt" });
    assert.equal(jobsRes2.jobs[0]!.results.some((r) => r.index === 1), false, "late result from locally cancelled slot 1 must be ignored");

    // 5) Race: stop-tracking on slot 0 while already in needs_review returns 409 + fresh job to restore UI card
    const raceStopRes = await fetch(`${baseUrl}/api/tools/projects/${projectId}/jobs/${relayJobId}/slots/0/stop-tracking`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(raceStopRes.status, 409);
    const raceStopBody = await raceStopRes.json() as { error: string; job?: { jobs: Array<{ index: number; status?: string }> } };
    assert.equal(raceStopBody.error, "slot_needs_review");
    assert.equal(raceStopBody.job?.jobs.find((s) => s.index === 0)?.status, "needs_review");

    // Resubmit failure (409) keeps needs_review so user can retry
    forceResubmitStatus = 409;
    const failedResubmit = await fetch(`${baseUrl}/api/tools/projects/${projectId}/jobs/${relayJobId}/slots/0/resubmit`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(failedResubmit.status, 409);
    forceResubmitStatus = null;

    // 6) Resubmit success on same M4A job ID -> transitions to queued and then succeeded
    const okResubmit = await fetch(`${baseUrl}/api/tools/projects/${projectId}/jobs/${relayJobId}/slots/0/resubmit`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(okResubmit.status, 200);
    assert.deepEqual(m4aResubmitCalls, [slot0M4aId, slot0M4aId]);

    // Complete slot 0 on M4A
    m4aJobs.get(slot0M4aId)!.status = "succeeded";

    await waitFor(() => {
      const row = db.prepare("SELECT status, results_json FROM relay_tool_generation_jobs WHERE id = ?").get(relayJobId) as { status: string; results_json: string } | undefined;
      return row?.status === "done";
    });

    const finalJob = db.prepare("SELECT status, results_json FROM relay_tool_generation_jobs WHERE id = ?").get(relayJobId) as { status: string; results_json: string };
    const finalResults = JSON.parse(finalJob.results_json) as Array<{ index: number; file_paths: string[] }>;
    assert.equal(finalResults.find((r) => r.index === 0)?.file_paths.length, 1);
    assert.equal(finalResults.find((r) => r.index === 1)?.file_paths.length ?? 0, 0);
    assert.equal(finalResults.find((r) => r.index === 2)?.file_paths.length, 1);
    assert.equal(m4aCancelCalls.length, 0);

    // Verify server state reordered out-of-order candidates (slot 2 arrived first, then slot 0) into slot order [0, 2]
    const finalProj = db.prepare("SELECT state_json FROM relay_tool_projects WHERE id = ?").get(projectId) as { state_json: string };
    const finalState = JSON.parse(finalProj.state_json) as { scenes: Array<{ startFrame: { candidates: Array<{ file_path: string }> } }> };
    const finalCandPaths = finalState.scenes[0]!.startFrame.candidates.map((c) => c.file_path);
    assert.equal(finalCandPaths.length, 2, `got candidates=${JSON.stringify(finalState.scenes[0]!.startFrame)} results=${finalJob.results_json}`);
    assert.ok(finalCandPaths[0]!.endsWith(`${slot0M4aId}.png`), `expected slot 0 first, got ${finalCandPaths[0]}`);
    assert.ok(finalCandPaths[1]!.endsWith(`${slot2M4aId}.png`), `expected slot 2 second, got ${finalCandPaths[1]}`);

    // 7) Video job: needs_review -> remote Cancel calls POST /v1/jobs/{id}/cancel
    const videoRes = await fetch(`${baseUrl}/api/tools/projects/${projectId}/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({
        kind: "video",
        prompt: "Lantern swaying",
        aspect_ratio: "9:16",
        count: 1,
        duration_seconds: 8,
        target: { scene_index: 0, node_type: "video" },
        stream: true,
      }),
    });
    assert.equal(videoRes.status, 200);
    await waitFor(() => m4aJobs.size === 4);
    const vidM4aId = `m4a-job-4`;
    m4aJobs.get(vidM4aId)!.status = "needs_review";
    m4aJobs.get(vidM4aId)!.error = { code: "VIDEO_CHECK", message: "Review video" };

    await waitFor(() => {
      const jobs = db.prepare("SELECT id, jobs_meta_json FROM relay_tool_generation_jobs WHERE kind = 'video' AND status = 'running'").all() as Array<{ id: string; jobs_meta_json: string }>;
      return jobs.some((j) => (JSON.parse(j.jobs_meta_json) as Array<{ status?: string }>)[0]?.status === "needs_review");
    });
    const vidJobRow = db.prepare("SELECT id FROM relay_tool_generation_jobs WHERE kind = 'video' AND status = 'running'").get() as { id: string };

    // Cancel failure (409) keeps needs_review
    forceCancelStatus = 409;
    const failedCancel = await fetch(`${baseUrl}/api/tools/projects/${projectId}/jobs/${vidJobRow.id}/slots/0/cancel`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(failedCancel.status, 409);
    forceCancelStatus = null;

    // Cancel success calls M4A /cancel
    const okCancel = await fetch(`${baseUrl}/api/tools/projects/${projectId}/jobs/${vidJobRow.id}/slots/0/cancel`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(okCancel.status, 200);
    assert.deepEqual(m4aCancelCalls, [vidM4aId, vidM4aId]);

    await waitFor(() => {
      const row = db.prepare("SELECT status FROM relay_tool_generation_jobs WHERE id = ?").get(vidJobRow.id) as { status: string } | undefined;
      return row?.status === "cancelled";
    });

    // 8) Node-scoped delete on PATCH /api/tools/projects/:id + reload preserves shared path on sibling node
    const sharedFile = "gw://shared/common.png";
    const projBefore = await fetch(`${baseUrl}/api/tools/projects/${projectId}`, {
      headers: { Authorization: `Bearer ${ownerToken}` },
    }).then((r) => r.json()) as { project: { state_revision: number; state: { scenes: Array<Record<string, unknown>> } } };
    const seededState = {
      scenes: [
        {
          ...projBefore.project.state.scenes[0],
          startFrame: { selected: { id: "sf-0", file_path: sharedFile }, candidates: [], isGenerating: false, error: null },
          endFrame: { selected: { id: "ef-0", file_path: sharedFile }, candidates: [], isGenerating: false, error: null },
        },
      ],
    };
    const seedRes = await fetch(`${baseUrl}/api/tools/projects/${projectId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({ state: seededState, base_state_revision: projBefore.project.state_revision }),
    }).then((r) => r.json()) as { project: { state_revision: number } };

    // Delete sharedFile ONLY from start_0 with stale base_state_revision (simulating concurrent sync)
    const deletedState = {
      scenes: [
        {
          ...seededState.scenes[0],
          startFrame: { selected: null, candidates: [], isGenerating: false, error: null },
        },
      ],
    };
    const patchDelRes = await fetch(`${baseUrl}/api/tools/projects/${projectId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({
        state: deletedState,
        deleted_node_paths: { start_0: [sharedFile] },
        base_state_revision: Math.max(0, seedRes.project.state_revision - 1),
      }),
    });
    assert.equal(patchDelRes.status, 200);

    // Reload project and verify start_0 is cleared while end_0 keeps sharedFile
    const reloaded = await fetch(`${baseUrl}/api/tools/projects/${projectId}`, {
      headers: { Authorization: `Bearer ${ownerToken}` },
    }).then((r) => r.json()) as { project: { state: { scenes: Array<{ startFrame: { selected: { file_path: string } | null }; endFrame: { selected: { file_path: string } | null } }> } } };
    assert.equal(reloaded.project.state.scenes[0]!.startFrame.selected, null);
    assert.equal(reloaded.project.state.scenes[0]!.endFrame.selected?.file_path, sharedFile);

    // 9) Asset delete + index shift (asset_1 -> asset_0) preserves sharedFile on surviving asset across stale autosave + reload
    const assetSeedState = {
      ...reloaded.project.state,
      assets: [
        { id: "asset-a0", uid: "uid-a0", nameVi: "Asset 0", kind: "prop", prompt: "", candidates: [], selected: { id: "as0", file_path: sharedFile } },
        { id: "asset-a1", uid: "uid-a1", nameVi: "Asset 1", kind: "prop", prompt: "", candidates: [], selected: { id: "as1", file_path: sharedFile } },
      ],
    };
    const assetSeedRes = await fetch(`${baseUrl}/api/tools/projects/${projectId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({ state: assetSeedState }),
    }).then((r) => r.json()) as { project: { state_revision: number } };

    // Delete sharedFile on asset_0, then delete asset_0 node -> asset_1 shifts to asset_0, remapped marks drop asset_0
    const remappedAfterAsset0Delete = remapDeletedNodePathsAfterAssetDelete(
      0,
      new Map([["asset_0", new Set([sharedFile])]]),
    );
    const serializedRemapped: Record<string, string[]> = {};
    for (const [k, s] of remappedAfterAsset0Delete.entries()) {
      if (s.size > 0) serializedRemapped[k] = Array.from(s);
    }
    const afterAsset0DeleteState = {
      ...assetSeedState,
      assets: [assetSeedState.assets[1]],
    };
    const patchAssetRes = await fetch(`${baseUrl}/api/tools/projects/${projectId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({
        state: afterAsset0DeleteState,
        deleted_node_paths: serializedRemapped,
        deleted_asset_ids: ["uid-a0", "asset-a0"],
        base_state_revision: Math.max(0, assetSeedRes.project.state_revision - 1),
      }),
    });
    assert.equal(patchAssetRes.status, 200);

    const reloadedAfterAssetDelete = await fetch(`${baseUrl}/api/tools/projects/${projectId}`, {
      headers: { Authorization: `Bearer ${ownerToken}` },
    }).then((r) => r.json()) as { project: { state: { assets: Array<{ id: string; selected: { file_path: string } | null }> } } };
    const survivingA1 = reloadedAfterAssetDelete.project.state.assets.find((a) => a.id === "asset-a1");
    assert.ok(survivingA1);
    assert.equal(survivingA1.selected?.file_path, sharedFile);
    assert.equal(reloadedAfterAssetDelete.project.state.assets.some((a) => a.id === "asset-a0"), false);

    // 10) Stale autosave + reload for deleting first, middle, last, sole asset, and preserving concurrent add
    const mkAsset = (id: string, fp = sharedFile) => ({
      id,
      uid: `uid-${id}`,
      nameVi: id,
      kind: "prop",
      prompt: "",
      candidates: [],
      selected: { id: `sel-${id}`, file_path: fp },
    });
    const seedThree = await fetch(`${baseUrl}/api/tools/projects/${projectId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({
        state: { ...reloaded.project.state, assets: [mkAsset("A"), mkAsset("B"), mkAsset("C")] },
      }),
    }).then((r) => r.json()) as { project: { state_revision: number } };
    const staleRev = Math.max(0, seedThree.project.state_revision - 1);

    // Delete middle (B) with stale rev
    const delMid = await fetch(`${baseUrl}/api/tools/projects/${projectId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({
        state: { ...reloaded.project.state, assets: [mkAsset("A"), mkAsset("C")] },
        deleted_asset_ids: ["uid-B", "B"],
        base_state_revision: staleRev,
      }),
    }).then((r) => r.json()) as { project: { state_revision: number; state: { assets: Array<{ id: string }> } } };
    assert.deepEqual(delMid.project.state.assets.map((a) => a.id), ["A", "C"]);

    // Concurrent add D on server while client deletes last (C) with stale rev -> [A, D]
    const withD = await fetch(`${baseUrl}/api/tools/projects/${projectId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({
        state: { ...reloaded.project.state, assets: [mkAsset("A"), mkAsset("C"), mkAsset("D")] },
      }),
    }).then((r) => r.json()) as { project: { state_revision: number } };
    const delLastWithConcurrentD = await fetch(`${baseUrl}/api/tools/projects/${projectId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({
        state: { ...reloaded.project.state, assets: [mkAsset("A")] },
        deleted_asset_ids: ["uid-C", "C"],
        base_state_revision: Math.max(0, withD.project.state_revision - 1),
      }),
    }).then((r) => r.json()) as { project: { state_revision: number; state: { assets: Array<{ id: string }> } } };
    assert.deepEqual(delLastWithConcurrentD.project.state.assets.map((a) => a.id), ["A", "D"]);

    // Delete first (A) -> [D], then delete sole (D) -> []
    const delFirst = await fetch(`${baseUrl}/api/tools/projects/${projectId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({
        state: { ...reloaded.project.state, assets: [mkAsset("D")] },
        deleted_asset_ids: ["uid-A", "A"],
        base_state_revision: Math.max(0, delLastWithConcurrentD.project.state_revision - 1),
      }),
    }).then((r) => r.json()) as { project: { state_revision: number; state: { assets: Array<{ id: string }> } } };
    assert.deepEqual(delFirst.project.state.assets.map((a) => a.id), ["D"]);

    const delSole = await fetch(`${baseUrl}/api/tools/projects/${projectId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({
        state: { ...reloaded.project.state, assets: [] },
        deleted_asset_ids: ["uid-D", "D"],
        base_state_revision: Math.max(0, delFirst.project.state_revision - 1),
      }),
    });
    assert.equal(delSole.status, 200);
    const reloadedFinalAssets = await fetch(`${baseUrl}/api/tools/projects/${projectId}`, {
      headers: { Authorization: `Bearer ${ownerToken}` },
    }).then((r) => r.json()) as { project: { state: { assets: Array<{ id: string }> } } };
    assert.deepEqual(reloadedFinalAssets.project.state.assets, []);

    // 11) Same-length & different-length stale merge: [A,B] -> server adds E ([A,B,E]), client deletes B & adds C,D ([A,C,D]) -> [A,C,D,E]
    const seedAB = await fetch(`${baseUrl}/api/tools/projects/${projectId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({
        state: { ...reloaded.project.state, assets: [mkAsset("A"), mkAsset("B"), mkAsset("E")] },
      }),
    }).then((r) => r.json()) as { project: { state_revision: number } };
    const patchSameLen = await fetch(`${baseUrl}/api/tools/projects/${projectId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({
        state: { ...reloaded.project.state, assets: [mkAsset("A"), mkAsset("C"), mkAsset("D")] },
        deleted_asset_ids: ["uid-B", "B"],
        base_state_revision: Math.max(0, seedAB.project.state_revision - 1),
      }),
    });
    assert.equal(patchSameLen.status, 200);
    const reloadedSameLen = await fetch(`${baseUrl}/api/tools/projects/${projectId}`, {
      headers: { Authorization: `Bearer ${ownerToken}` },
    }).then((r) => r.json()) as { project: { state: { assets: Array<{ id: string }> } } };
    assert.deepEqual(reloadedSameLen.project.state.assets.map((a) => a.id), ["A", "C", "D", "E"]);

    sseController.abort();
    await genRes.body?.cancel().catch(() => {});
    await videoRes.body?.cancel().catch(() => {});
  } finally {
    appServer?.closeAllConnections?.();
    upstream.closeAllConnections?.();
    await new Promise<void>((resolve) => (appServer ? appServer.close(() => resolve()) : resolve()));
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    closeDb();
    rmSync(temp, { recursive: true, force: true });
  }
});
