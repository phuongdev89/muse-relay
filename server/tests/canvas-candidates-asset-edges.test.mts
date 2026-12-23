import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import express from "express";
import sharp from "sharp";
import {
  resolveAssetRefPathsForTarget,
  sanitizeAssetList,
} from "../../dashboard/src/components/studio/canvasAssets.ts";
import {
  computeNodeCandidateProgress,
  filterDeletedMediaRefs,
} from "../../dashboard/src/components/studio/canvasPreview.ts";

test("candidate progress & deletion helpers: empty idle node has 0 pending and deleted paths stay filtered", () => {
  const running = computeNodeCandidateProgress({
    readyCount: 0,
    expectedTotal: 4,
    completedCount: 1,
  });
  assert.deepEqual(running, { ready: 0, total: 3, pending: 3 });

  const filtered = filterDeletedMediaRefs(
    [
      { id: "c1", file_path: "gw://id1/a.png" },
      { id: "c2", file_path: "gw://id2/b.png" },
    ],
    new Set(["c1"]),
    new Set(["gw://id1/a.png"]),
  );
  assert.deepEqual(filtered, [{ id: "c2", file_path: "gw://id2/b.png" }]);
});

test("Canvas deleted candidates stay pruned across reload/jobs, and asset_k -> branch_i edges persist & scope to all scene nodes", async () => {
  const temp = mkdtempSync(join(tmpdir(), "canvas-asset-edges-"));
  const ownerId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const upstreamKey = "test-canvas-edges-key";
  const uploadedRefs: string[] = [];
  const jobSubmissions: Array<{ kind: string; reference_ids?: string[] }> = [];
  const pngA = await sharp({ create: { width: 4, height: 4, channels: 3, background: "red" } }).png().toBuffer();
  const pngB = await sharp({ create: { width: 5, height: 4, channels: 3, background: "blue" } }).png().toBuffer();
  const pngC = await sharp({ create: { width: 6, height: 4, channels: 3, background: "green" } }).png().toBuffer();
  const mp4Bytes = Buffer.from("ftypmp42canvas");

  const upstream = createServer(async (req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.headers.authorization !== `Bearer ${upstreamKey}`) {
      res.writeHead(401).end("{}");
      return;
    }
    if (req.url === "/v1/status") {
      res.end(JSON.stringify({
        service: "muse4ai", version: "4.0.0", key: { scope: "staff" },
        capabilities: { image_from_text: true, image_edit: true, video_from_text: true, video_from_image: true, chat: true },
        accounts: { items: [{ alias: "worker@example.test", group: "ready", quota: { weekly_used_percent: 10, stale: false, tier: "ok" } }] },
      }));
      return;
    }
    if (req.url === "/v1/accounts") {
      res.end(JSON.stringify({
        accounts: [{ id: "m4a-worker", alias: "worker@example.test", group: "ready", media_rotation: true, max_concurrent: 3 }],
      }));
      return;
    }
    if (req.url === "/v1/references" && req.method === "POST") {
      for await (const _chunk of req) { /* drain */ }
      const rawName = typeof req.headers["x-file-name"] === "string" ? decodeURIComponent(req.headers["x-file-name"]) : "";
      uploadedRefs.push(rawName);
      res.end(JSON.stringify({ reference_id: `ref-${uploadedRefs.length}:${rawName}` }));
      return;
    }
    if (req.url === "/v1/jobs" && req.method === "POST") {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const input = JSON.parse(Buffer.concat(chunks).toString()) as { kind: string; reference_ids?: string[] };
      jobSubmissions.push(input);
      res.end(JSON.stringify({
        jobs: [{
          id: `job-${jobSubmissions.length}`, kind: input.kind, account: "worker@example.test", status: "succeeded",
          conversation_id: "chat-1",
          outputs: [{
            asset_id: input.kind === "video" ? "out-vid" : "out-img",
            available: true,
            filename: input.kind === "video" ? "out.mp4" : "out.png",
            bytes: input.kind === "video" ? mp4Bytes.length : pngA.length,
            mime: input.kind === "video" ? "video/mp4" : "image/png",
          }],
          result: { text: "ok" },
        }],
      }));
      return;
    }
    if (req.url === "/v1/assets/out-img/content") {
      res.setHeader("Content-Type", "image/png");
      res.end(pngA);
      return;
    }
    if (req.url === "/v1/assets/out-vid/content") {
      res.setHeader("Content-Type", "video/mp4");
      res.end(mp4Bytes);
      return;
    }
    res.writeHead(404).end("{}");
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const upstreamAddr = upstream.address();
  assert.ok(upstreamAddr && typeof upstreamAddr !== "string");

  Object.assign(process.env, {
    RELAY_DB_PATH: join(temp, "relay.db"),
    RELAY_FILES_DIR: join(temp, "files"),
    RELAY_SIGNING_SECRET: "isolated-canvas-edges-secret",
    RELAY_OWNER_ID: ownerId,
    RELAY_ENABLE_LEGACY_HELPER: "false",
    OWNER_EMAIL: "canvas@example.test",
    OWNER_PASSWORD: "test-password",
    OWNER_PASSWORD_HASH: "",
    MUSE4AI_API_KEY: upstreamKey,
    MUSE4AI_BASE_URL: `http://127.0.0.1:${upstreamAddr.port}`,
  });

  const { db, closeDb } = await import("../src/db.js");
  const { bootstrapOwnerUser, mountAuth } = await import("../src/auth.js");
  const { saveGatewayFile } = await import("../src/files.js");
  const { mountMuse4aiSettings } = await import("../src/muse4ai/settings.js");
  const { mountOwnerApi } = await import("../src/ownerApi.js");
  const { mountTools } = await import("../src/tools.js");

  await bootstrapOwnerUser();

  const cand1File = saveGatewayFile({ ownerId, uploaderKind: "api", filename: "cand1.png", mimeType: "image/png", buffer: pngA });
  const cand2File = saveGatewayFile({ ownerId, uploaderKind: "api", filename: "cand2.png", mimeType: "image/png", buffer: pngB });
  const asset0File = saveGatewayFile({ ownerId, uploaderKind: "owner", filename: "prop_lamp.png", mimeType: "image/png", buffer: pngC });

  const app = express();
  app.use(express.json());
  mountAuth(app);
  mountMuse4aiSettings(app);
  mountOwnerApi(app);
  mountTools(app);

  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const login = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "canvas@example.test", password: "test-password" }),
    });
    assert.equal(login.status, 200);
    const { token } = await login.json() as { token: string };
    const headers = { "Content-Type": "application/json", Authorization: `Bearer ${token}` };

    const created = await fetch(`${baseUrl}/api/tools/projects`, {
      method: "POST",
      headers,
      body: JSON.stringify({ tool_id: "cinemaflow", name: "Canvas Edges & Candidates" }),
    });
    assert.equal(created.status, 201);
    const { project } = await created.json() as { project: { id: string } };

    // Seed a completed job whose results_json has cand1 and cand2
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO relay_tool_generation_jobs (
        id, project_id, owner_id, scene_index, scene_id, node_type, kind, status, expected_count,
        results_json, jobs_meta_json, created_at, updated_at
      ) VALUES ('job-old-cands', ?, ?, 0, 'S01', 'start', 'image', 'done', 2, ?, '[]', ?, ?)
    `).run(
      project.id,
      ownerId,
      JSON.stringify([
        { index: 0, recipient: "m4a-worker", muse_name: "w", file_paths: [cand1File.gwPath], error: null },
        { index: 1, recipient: "m4a-worker", muse_name: "w", file_paths: [cand2File.gwPath], error: null },
      ]),
      now,
      now,
    );

    // Save initial state with cand1/cand2 + asset_0 -> branch_0 + empty asset_1 -> branch_0
    const initialState = {
      version: 1,
      assets: [
        { uid: "u0", id: "asset_0", nameVi: "Lamp", kind: "prop", prompt: "Brass lamp", candidates: [], selected: { id: "a0", file_path: asset0File.gwPath } },
        { uid: "u1", id: "asset_1", nameVi: "Empty Asset", kind: "background", prompt: "Shop", candidates: [], selected: null },
      ],
      imageEdges: [
        { id: "e-asset0-branch0", from: "asset_0", to: "branch_0" },
        { id: "e-asset1-branch0", from: "asset_1", to: "branch_0" },
      ],
      scenes: [
        {
          plan: { id: "S01" },
          startFrame: {
            prompt: "S01 start",
            selected: null,
            candidates: [
              { id: "c1", file_path: cand1File.gwPath },
              { id: "c2", file_path: cand2File.gwPath },
            ],
          },
          endFrame: { prompt: "S01 end", selected: null, candidates: [] },
          video: { customVideoPrompt: "S01 video" },
        },
        {
          plan: { id: "S02" },
          startFrame: { prompt: "S02 start", selected: null, candidates: [] },
          endFrame: { prompt: "S02 end", selected: null, candidates: [] },
          video: { customVideoPrompt: "S02 video" },
        },
      ],
    };

    const p1 = await fetch(`${baseUrl}/api/tools/projects/${project.id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ state: initialState }),
    });
    assert.equal(p1.status, 200);

    // 1. Delete cand1 then cand2 (leaving empty candidates) and verify jobs.results_json is pruned
    const stateAfterDelete = structuredClone(initialState);
    stateAfterDelete.scenes[0]!.startFrame.candidates = [];
    const pDel = await fetch(`${baseUrl}/api/tools/projects/${project.id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({
        state: stateAfterDelete,
        deleted_candidate_paths: [cand1File.gwPath, cand2File.gwPath],
      }),
    });
    assert.equal(pDel.status, 200);

    const reloaded = await fetch(`${baseUrl}/api/tools/projects/${project.id}`, { headers });
    const reloadedBody = await reloaded.json() as {
      project: { state: { scenes: Array<{ startFrame: { candidates: unknown[] } }>; imageEdges: Array<{ from: string; to: string }> } };
    };
    assert.equal(reloadedBody.project.state.scenes[0]?.startFrame.candidates.length, 0);
    assert.deepEqual(
      reloadedBody.project.state.imageEdges.map((e) => `${e.from}->${e.to}`),
      ["asset_0->branch_0", "asset_1->branch_0"],
    );

    const jobsRes = await fetch(`${baseUrl}/api/tools/projects/${project.id}/jobs`, { headers });
    const jobsBody = await jobsRes.json() as { jobs: Array<{ results: Array<{ file_paths: string[] }> }> };
    const allJobPaths = jobsBody.jobs.flatMap((j) => j.results.flatMap((r) => r.file_paths));
    assert.equal(allJobPaths.includes(cand1File.gwPath), false);
    assert.equal(allJobPaths.includes(cand2File.gwPath), false);

    // 2. Frontend asset ref resolution for scene 0 vs scene 1
    const hydratedAssets = sanitizeAssetList(initialState.assets, (x) => (x && typeof x === "object" ? x as never : null));
    assert.deepEqual(resolveAssetRefPathsForTarget(hydratedAssets, initialState.imageEdges, [], "start_0"), [asset0File.gwPath]);
    assert.deepEqual(resolveAssetRefPathsForTarget(hydratedAssets, initialState.imageEdges, [], "end_0"), [asset0File.gwPath]);
    assert.deepEqual(resolveAssetRefPathsForTarget(hydratedAssets, initialState.imageEdges, [], "video_0"), [asset0File.gwPath]);
    assert.deepEqual(resolveAssetRefPathsForTarget(hydratedAssets, initialState.imageEdges, [], "start_1"), []);

    // 3. Dispatch start_0, end_0, and start_1 -> start_0 & end_0 include prop_lamp.png, start_1 does not
    for (const [sceneIdx, nodeType] of [[0, "start"], [0, "end"], [1, "start"]] as const) {
      const gen = await fetch(`${baseUrl}/api/tools/projects/${project.id}/generate`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          kind: "image",
          prompt: `Prompt ${sceneIdx} ${nodeType}`,
          count: 1,
          aspect_ratio: "9:16",
          target: { scene_index: sceneIdx, node_type: nodeType },
        }),
      });
      assert.equal(gen.status, 200);
    }
    assert.equal(jobSubmissions[0]?.reference_ids?.some((id) => id.endsWith(":prop_lamp.png")), true);
    assert.equal(jobSubmissions[1]?.reference_ids?.some((id) => id.endsWith(":prop_lamp.png")), true);
    assert.equal(jobSubmissions[2]?.reference_ids?.some((id) => id.endsWith(":prop_lamp.png")) ?? false, false);

    // Video on scene 0 (ingredients / direct video with asset_0 -> branch_0) includes prop_lamp.png
    const vidGen = await fetch(`${baseUrl}/api/tools/projects/${project.id}/generate`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        kind: "video",
        prompt: "Video S01",
        count: 1,
        aspect_ratio: "9:16",
        duration_seconds: 4,
        reference_file_paths: [cand1File.gwPath],
        target: { scene_index: 0, node_type: "video" },
      }),
    });
    assert.equal(vidGen.status, 200);
    assert.equal(jobSubmissions[3]?.reference_ids?.some((id) => id.endsWith(":prop_lamp.png")), true);

    // 4. Remove asset_0 -> branch_0 edge and verify next start_0 dispatch omits prop_lamp.png
    const stateNoEdge = structuredClone(stateAfterDelete);
    stateNoEdge.imageEdges = [];
    const pUnlink = await fetch(`${baseUrl}/api/tools/projects/${project.id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ state: stateNoEdge }),
    });
    assert.equal(pUnlink.status, 200);

    const genAfterUnlink = await fetch(`${baseUrl}/api/tools/projects/${project.id}/generate`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        kind: "image",
        prompt: "Prompt 0 start after unlink",
        count: 1,
        aspect_ratio: "9:16",
        target: { scene_index: 0, node_type: "start" },
      }),
    });
    assert.equal(genAfterUnlink.status, 200);
    assert.equal(jobSubmissions[4]?.reference_ids?.some((id) => id.endsWith(":prop_lamp.png")) ?? false, false);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    closeDb();
    rmSync(temp, { recursive: true, force: true });
  }
});
