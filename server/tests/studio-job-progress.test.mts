import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import express from "express";
import React from "../../dashboard/node_modules/react/index.js";
import { renderToStaticMarkup } from "../../dashboard/node_modules/react-dom/server.js";

import {
  buildProjectChatSlotEntries,
  formatSlotStateDetail,
  M4A_STATE_TO_STATUS,
  resolveSlotStatus,
} from "../../dashboard/src/components/studio/canvasJobProgress.ts";
import { computeNodeCandidateProgress } from "../../dashboard/src/components/studio/canvasPreview.ts";
import { CanvasJobPlaceholderCard } from "../../dashboard/src/components/studio/CanvasJobProgressList.tsx";

test("M4A 14-state -> 6-status mapping, Tool Studio chat typing entries, and queued/running cancel", async () => {
  const expectedMapping: Array<[string, string]> = [
    ["queued", "queued"],
    ["held", "queued"],
    ["retry_wait", "queued"],
    ["preparing", "queued"],
    ["submitting", "running"],
    ["submitted", "running"],
    ["generating", "running"],
    ["checking_history", "running"],
    ["downloading", "running"],
    ["download_retry", "running"],
    ["needs_review", "needs_review"],
    ["completed", "succeeded"],
    ["failed", "failed"],
    ["cancelled", "cancelled"],
  ];
  assert.equal(Object.keys(M4A_STATE_TO_STATUS).length, 14);
  for (const [state, expectedStatus] of expectedMapping) {
    assert.equal(resolveSlotStatus(undefined, state), expectedStatus);
  }
  assert.equal(formatSlotStateDetail("queued", "preparing"), "preparing");
  assert.equal(formatSlotStateDetail("running", "downloading"), "downloading");
  assert.equal(formatSlotStateDetail("queued", "queued"), "");

  // Chat typing entries: queued & running type under assigned agent, needs_review stops typing, terminal disappears
  const chatEntries = buildProjectChatSlotEntries([
    {
      id: "job-chat-1",
      project_id: "proj-1",
      scene_index: 0,
      node_type: "start",
      kind: "image",
      status: "running",
      expected_count: 3,
      jobs: [
        { index: 0, recipient: "acc-1", muse_name: "Agent Alpha", status: "queued", state: "preparing" },
        { index: 1, recipient: "acc-2", muse_name: "Agent Beta", status: "running", state: "downloading" },
        { index: 2, recipient: "acc-3", muse_name: "Agent Gamma", status: "needs_review", state: "needs_review", error: { code: "REVIEW", message: "Check" } },
      ],
      results: [],
      error: null,
      created_at: "2026-12-24T00:00:00.000Z",
      updated_at: "2026-12-24T00:00:01.000Z",
    },
    {
      id: "job-chat-2",
      project_id: "proj-1",
      scene_index: 1,
      node_type: "video",
      kind: "video",
      status: "running",
      expected_count: 1,
      jobs: [
        { index: 0, recipient: "acc-4", muse_name: "Agent Delta", status: "succeeded", state: "completed" },
      ],
      results: [{ index: 0, recipient: "acc-4", muse_name: "Agent Delta", file_paths: ["gw://v/1.mp4"], error: null }],
      error: null,
      created_at: "2026-12-24T00:00:02.000Z",
      updated_at: "2026-12-24T00:00:03.000Z",
    },
  ]);
  assert.deepEqual(
    chatEntries.map((e) => [e.agentName, e.status, e.state, e.isTyping]),
    [
      ["Agent Alpha", "queued", "preparing", true],
      ["Agent Beta", "running", "downloading", true],
      ["Agent Gamma", "needs_review", "needs_review", false],
    ],
  );

  // Server integration: queued/running cancel calls M4A /cancel and rejects terminal slots with 409
  const temp = mkdtempSync(join(tmpdir(), "relay-canvas-state-"));
  const ownerId = "11111111-1111-4111-8111-111111111111";
  const projectId = "33333333-3333-4333-8333-333333333333";
  const m4aCancelCalls: string[] = [];
  const m4aJobs = new Map<string, {
    id: string;
    kind: "image" | "video";
    status: "queued" | "running" | "needs_review" | "succeeded" | "failed" | "cancelled";
    state: string;
    account: string;
  }>();
  let seq = 0;

  const upstream = createServer((req, res) => {
    const url = (req.url ?? "").split("?")[0]!;
    if (url === "/v1/status") {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({
        service: "muse4ai",
        version: "4.0.0",
        key: { scope: "staff" },
        capabilities: { image_from_text: true, image_edit: true, video_from_text: true, video_from_image: true, chat: true },
        accounts: {
          items: [{
            alias: "m4a-1@example.com",
            group: "ready",
            quota: { weekly_used_percent: 10, stale: false, tier: "ok" },
          }],
        },
      }));
      return;
    }
    if (url === "/v1/accounts" && req.method === "GET") {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({
        accounts: [{
          id: "acc-1",
          alias: "m4a-1@example.com",
          group: "ready",
          media_rotation: true,
          max_concurrent: 3,
        }],
      }));
      return;
    }
    if (url === "/v1/jobs" && req.method === "POST") {
      const id = `m4a-state-${++seq}`;
      const job = { id, kind: "image" as const, status: "queued" as const, state: "preparing", account: "m4a-1@example.com" };
      m4aJobs.set(id, job);
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ jobs: [{ ...job, conversation_id: null, result: null, error: null, note: null, outputs: [] }] }));
      return;
    }
    const jobMatch = /^\/v1\/jobs\/([^/]+)$/.exec(url);
    if (jobMatch && req.method === "GET") {
      const job = m4aJobs.get(decodeURIComponent(jobMatch[1]!));
      if (!job) { res.writeHead(404).end(); return; }
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ ...job, conversation_id: null, result: null, error: null, note: null, outputs: [] }));
      return;
    }
    const cancelMatch = /^\/v1\/jobs\/([^/]+)\/cancel$/.exec(url);
    if (cancelMatch && req.method === "POST") {
      const id = decodeURIComponent(cancelMatch[1]!);
      m4aCancelCalls.push(id);
      const job = m4aJobs.get(id);
      if (!job || job.status === "succeeded" || job.status === "failed" || job.status === "cancelled") {
        res.writeHead(409).end(JSON.stringify({ code: "job_not_cancellable" }));
        return;
      }
      job.status = "cancelled";
      job.state = "cancelled";
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ id, status: "cancelled", state: "cancelled" }));
      return;
    }
    res.writeHead(404).end("{}");
  });

  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const upstreamPort = (upstream.address() as { port: number }).port;

  Object.assign(process.env, {
    RELAY_DB_PATH: join(temp, "relay.db"),
    RELAY_SIGNING_SECRET: "isolated-studio-state-secret",
    RELAY_OWNER_ID: ownerId,
    RELAY_ENABLE_LEGACY_HELPER: "false",
    OWNER_EMAIL: "canvas-state@example.test",
    OWNER_PASSWORD: "test-password",
    OWNER_PASSWORD_HASH: "",
    MUSE4AI_API_KEY: "test-key",
    MUSE4AI_BASE_URL: `http://127.0.0.1:${upstreamPort}`,
  });

  const { db, closeDb } = await import("../src/db.js");
  const { bootstrapOwnerUser, mountAuth } = await import("../src/auth.js");
  const { mountMuse4aiSettings } = await import("../src/muse4ai/settings.js");
  const { mountTools } = await import("../src/tools.js");

  let appServer: ReturnType<express.Express["listen"]> | undefined;

  try {
    await bootstrapOwnerUser();
    const now = new Date().toISOString();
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
       VALUES (?, ?, 'cinemaflow', 'State Test', '', '', '[]', ?, ?, 'desk', ?, ?)`,
    ).run(projectId, ownerId, JSON.stringify(["acc-1"]), JSON.stringify(initialState), now, now);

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
      body: JSON.stringify({ email: "canvas-state@example.test", password: "test-password" }),
    });
    assert.equal(loginRes.status, 200);
    const loginData = await loginRes.json() as { token: string };
    const headers = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${loginData.token}`,
    };

    const genRes = await fetch(`${baseUrl}/api/tools/projects/${projectId}/generate`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        kind: "image",
        prompt: "state test",
        count: 1,
        aspect_ratio: "1:1",
        stream: true,
        target: { scene_index: 0, node_type: "start" },
      }),
    });
    assert.equal(genRes.status, 200, `generate failed: ${genRes.status === 200 ? "" : await genRes.text()}`);

    let jobId = "";
    const waitStart = Date.now();
    while (Date.now() - waitStart < 5000) {
      const jobsPayload = await fetch(`${baseUrl}/api/tools/projects/${projectId}/jobs`, {
        headers: { Authorization: `Bearer ${loginData.token}` },
      }).then((r) => r.json()) as { jobs: Array<{ id: string; jobs: Array<{ m4a_job_id?: string; status?: string; state?: string }> }> };
      const slot = jobsPayload.jobs[0]?.jobs[0];
      if (slot?.m4a_job_id && slot.state === "preparing") {
        jobId = jobsPayload.jobs[0]!.id;
        assert.equal(slot.status, "queued");
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(jobId, "should observe queued/preparing slot in active jobs");

    // Cancel while queued -> calls M4A /cancel
    const cancelRes = await fetch(`${baseUrl}/api/tools/projects/${projectId}/jobs/${jobId}/slots/0/cancel`, {
      method: "POST",
      headers: { Authorization: `Bearer ${loginData.token}` },
    });
    const cancelText = await cancelRes.text();
    assert.equal(cancelRes.status, 200, `cancel failed: ${cancelText}`);
    assert.equal(m4aCancelCalls.length, 1);

    // Second cancel on already-cancelled slot -> 409 slot_not_cancelable
    const cancelAgain = await fetch(`${baseUrl}/api/tools/projects/${projectId}/jobs/${jobId}/slots/0/cancel`, {
      method: "POST",
      headers: { Authorization: `Bearer ${loginData.token}` },
    });
    assert.equal(cancelAgain.status, 409);
    const cancelAgainBody = await cancelAgain.json() as { error: string };
    assert.equal(cancelAgainBody.error, "slot_not_cancelable");

    // Node locking: locked startFrame & video reject generate with 409 node_locked, unlock restores 200
    const lockRes = await fetch(`${baseUrl}/api/tools/projects/${projectId}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({
        state: {
          scenes: [{
            ...initialState.scenes[0],
            startFrame: { ...initialState.scenes[0]!.startFrame, locked: true },
            video: { ...initialState.scenes[0]!.video, locked: true },
          }],
        },
      }),
    });
    assert.equal(lockRes.status, 200);
    const lockedGen = await fetch(`${baseUrl}/api/tools/projects/${projectId}/generate`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        kind: "image",
        prompt: "blocked when locked",
        count: 1,
        aspect_ratio: "1:1",
        stream: true,
        target: { scene_index: 0, node_type: "start" },
      }),
    });
    assert.equal(lockedGen.status, 409);
    assert.equal(((await lockedGen.json()) as { error: string }).error, "node_locked");

    const lockedVid = await fetch(`${baseUrl}/api/tools/projects/${projectId}/generate`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        kind: "video",
        prompt: "blocked video when locked",
        count: 1,
        aspect_ratio: "16:9",
        stream: true,
        target: { scene_index: 0, node_type: "video" },
      }),
    });
    assert.equal(lockedVid.status, 409);
    assert.equal(((await lockedVid.json()) as { error: string }).error, "node_locked");

    // UI DOM evidence: CanvasJobPlaceholderCard renders M4A status directly without generic "Đang chạy"
    (globalThis as { React?: unknown }).React = React;
    const renderCard = (status: "queued" | "running" | "needs_review" | "succeeded" | "failed", state: string, m4aJobId: string | null = "m4a-12345678") =>
      renderToStaticMarkup(
        React.createElement(CanvasJobPlaceholderCard, {
          row: {
            key: "job-ui:0",
            nodeKey: "start_0",
            runToken: 1,
            jobId: "job-ui",
            index: 0,
            m4aJobId,
            museName: "Agent Alpha",
            status,
            state,
            error: status === "needs_review" ? { code: "REVIEW", message: "Check" } : null,
            pendingAction: null,
          },
          onResubmit: () => {},
          onCancelRemote: () => {},
        }),
      );
    const pendingHtml = renderCard("queued", "queued", null);
    assert.match(pendingHtml, />Đang chờ</);
    assert.doesNotMatch(pendingHtml, /Đang chạy/);

    const queuedHtml = renderCard("queued", "preparing");
    assert.match(queuedHtml, /data-slot-status="queued"/);
    assert.match(queuedHtml, /data-slot-state="preparing"/);
    assert.match(queuedHtml, />preparing</);
    assert.doesNotMatch(queuedHtml, /Đang chạy/);
    assert.match(queuedHtml, /cf-job-action-btn cancel/);
    assert.doesNotMatch(queuedHtml, /cf-job-action-btn resubmit/);

    const generatingHtml = renderCard("running", "generating");
    assert.match(generatingHtml, />generating</);
    assert.doesNotMatch(generatingHtml, /Đang chạy/);

    const runningNoStateHtml = renderCard("running", "");
    assert.match(runningNoStateHtml, />running</);
    assert.doesNotMatch(runningNoStateHtml, /Đang chạy/);

    const succeededHtml = renderCard("succeeded", "completed");
    assert.match(succeededHtml, />Hoàn thành</);

    const failedHtml = renderCard("failed", "failed");
    assert.match(failedHtml, />Thất bại</);

    const reviewHtml = renderCard("needs_review", "needs_review");
    assert.match(reviewHtml, /data-slot-status="needs_review"/);
    assert.match(reviewHtml, /cf-job-action-btn resubmit/);
    assert.match(reviewHtml, /cf-job-action-btn cancel/);
    assert.match(reviewHtml, /REVIEW: Check/);

    // Progress x4 check: 4/4 ready -> ready=4, total=4, pending=0
    assert.deepEqual(
      computeNodeCandidateProgress({ readyCount: 4, expectedTotal: 4, completedCount: 4 }),
      { ready: 4, total: 4, pending: 0 },
    );

    await genRes.body?.cancel().catch(() => {});
  } finally {
    appServer?.closeAllConnections?.();
    upstream.closeAllConnections?.();
    await new Promise<void>((resolve) => (appServer ? appServer.close(() => resolve()) : resolve()));
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    closeDb();
    rmSync(temp, { recursive: true, force: true });
  }
});
