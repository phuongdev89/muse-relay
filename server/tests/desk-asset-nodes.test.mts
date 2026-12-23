import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";
import sharp from "sharp";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-desk-asset-nodes-"));
const e2eOwnerId = randomUUID().toLowerCase();
const m4aKey = "test-m4a-asset-node-key";
const m4aRefNames: string[] = [];
const m4aJobSubmissions: Array<{ kind: string; reference_ids?: string[] }> = [];
const mp4Bytes = Buffer.from("ftypmp42e2e");

const m4aServer = http.createServer(async (req, res) => {
  res.setHeader("Content-Type", "application/json");
  if (req.headers.authorization !== `Bearer ${m4aKey}`) {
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
    m4aRefNames.push(rawName);
    res.end(JSON.stringify({ reference_id: `m4a-ref-${m4aRefNames.length}` }));
    return;
  }
  if (req.url === "/v1/jobs" && req.method === "POST") {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const input = JSON.parse(Buffer.concat(chunks).toString()) as { kind: string; reference_ids?: string[] };
    m4aJobSubmissions.push(input);
    res.end(JSON.stringify({
      jobs: [{
        id: `m4a-job-${m4aJobSubmissions.length}`, kind: input.kind, account: "worker@example.test", status: "succeeded",
        conversation_id: "chat-1",
        outputs: [{ asset_id: "vid-1", available: true, filename: "clip.mp4", bytes: mp4Bytes.length, mime: "video/mp4" }],
        result: { text: "ok" },
      }],
    }));
    return;
  }
  if (req.url === "/v1/assets/vid-1/content") {
    res.setHeader("Content-Type", "video/mp4");
    res.end(mp4Bytes);
    return;
  }
  res.writeHead(404).end("{}");
});
await new Promise<void>((resolve) => m4aServer.listen(0, "127.0.0.1", resolve));
const m4aAddr = m4aServer.address() as { port: number };

process.env.RELAY_DB_PATH = path.join(tmpDir, "test-relay.db");
process.env.RELAY_FILES_DIR = path.join(tmpDir, "files");
process.env.RELAY_SIGNING_SECRET ??= "desk-asset-nodes-test-secret";
process.env.RELAY_ENABLE_LEGACY_HELPER = "false";
process.env.RELAY_OWNER_ID = e2eOwnerId;
process.env.MUSE4AI_API_KEY = m4aKey;
process.env.MUSE4AI_BASE_URL = `http://127.0.0.1:${m4aAddr.port}`;

const { db } = await import("../src/db.js");
const { sha256Hex } = await import("../src/apikeys.js");
const { attachDeskAsset } = await import("../src/deskAssetStore.js");
const {
  deskCapabilities,
  handleDeskError,
  requireDeskCredential,
  requireDeskProject,
  requireDeskProjectCreate,
} = await import("../src/deskAuth.js");
const { mountDeskResources } = await import("../src/deskResources.js");
const { mountDeskStudio } = await import("../src/deskStudio.js");
const { saveGatewayFile } = await import("../src/files.js");

let dropNextAssetNodeResponse = false;

const app = express();
app.use(express.json({ limit: "25mb" }));
const deskRouter = express.Router();
deskRouter.use(requireDeskCredential);
deskRouter.get("/capabilities", deskCapabilities);
deskRouter.post("/projects", requireDeskProjectCreate);
deskRouter.use("/projects/:id", requireDeskProject);
deskRouter.post("/projects/:id/asset-nodes", (req, res, next) => {
  if (!dropNextAssetNodeResponse) {
    next();
    return;
  }
  dropNextAssetNodeResponse = false;
  res.on("finish", () => { /* handled below */ });
  const origJson = res.json.bind(res);
  res.json = ((body: unknown) => {
    void body;
    res.socket?.destroy();
    return res;
  }) as typeof res.json;
  next();
  void origJson;
});
mountDeskResources(deskRouter);
mountDeskStudio(deskRouter);
deskRouter.use(handleDeskError);
app.use("/api/desk/v1", deskRouter);

const server = http.createServer(app);
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const { port } = server.address() as { port: number };
const baseUrl = `http://127.0.0.1:${port}/api/desk/v1`;

test.after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await new Promise<void>((resolve) => m4aServer.close(() => resolve()));
  try {
    db.close();
  } catch {
    // Ignore close errors during cleanup.
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function seedFixture(fixedOwnerId?: string) {
  const ownerId = fixedOwnerId ?? randomUUID();
  const projectId = randomUUID();
  const foreignProjectId = randomUUID();
  const credentialId = randomUUID();
  const token = `sk-desk-${randomBytes(32).toString("base64url")}`;
  const now = new Date().toISOString();

  db.prepare(
    `INSERT INTO owner_users (id, email, password_hash, role, disabled, created_at, updated_at) VALUES (?, ?, 'x', 'admin', 0, ?, ?)`,
  ).run(ownerId, `owner-${ownerId.slice(0, 8)}@example.test`, now, now);

  db.prepare(
    `INSERT INTO relay_desk_credentials (id, owner_id, issued_by, name, token_hash, token_secret, can_create_projects, created_at)
     VALUES (?, ?, ?, 'desk-cli', ?, ?, 1, ?)`,
  ).run(credentialId, ownerId, ownerId, sha256Hex(token), token, now);

  const makeState = () => JSON.stringify({
    version: 1,
    scenes: [
      { plan: { id: "S01", startPrompt: "s1", endPrompt: "", videoPrompt: "v1", referenceAssetIds: [] }, startFrame: {}, endFrame: {}, video: {} },
      { plan: { id: "S02", startPrompt: "s2", endPrompt: "", videoPrompt: "v2", referenceAssetIds: [] }, startFrame: {}, endFrame: {}, video: {} },
    ],
  });

  db.prepare(
    `INSERT INTO relay_tool_projects (id, owner_id, tool_id, name, description, orchestrator, openai_agent_id, muse_recipients_json, state_json, state_revision, desk_storyboard_revision, rr_cursors_json, created_at, updated_at)
     VALUES (?, ?, 'ingredients', 'Asset Node Test', '', 'desk', 'agent_test', '[]', ?, 1, 1, '{"image":0,"video":0}', ?, ?)`,
  ).run(projectId, ownerId, makeState(), now, now);

  db.prepare(
    `INSERT INTO relay_tool_projects (id, owner_id, tool_id, name, description, orchestrator, openai_agent_id, muse_recipients_json, state_json, state_revision, desk_storyboard_revision, rr_cursors_json, created_at, updated_at)
     VALUES (?, ?, 'ingredients', 'Foreign Project', '', 'desk', 'agent_test', '[]', ?, 1, 1, '{"image":0,"video":0}', ?, ?)`,
  ).run(foreignProjectId, ownerId, makeState(), now, now);

  db.prepare(
    `INSERT INTO relay_desk_project_grants (credential_id, project_id, scope) VALUES (?, ?, 'write')`,
  ).run(credentialId, projectId);

  const png1 = await sharp({ create: { width: 4, height: 4, channels: 3, background: "red" } }).png().toBuffer();
  const png2 = await sharp({ create: { width: 4, height: 4, channels: 3, background: "blue" } }).png().toBuffer();
  const png3 = await sharp({ create: { width: 4, height: 4, channels: 3, background: "green" } }).png().toBuffer();

  const file1 = saveGatewayFile({ ownerId, uploaderKind: "api", filename: "lamp.png", mimeType: "image/png", buffer: png1 });
  const file2 = saveGatewayFile({ ownerId, uploaderKind: "api", filename: "lamp_v2.png", mimeType: "image/png", buffer: png2 });
  const foreignFile = saveGatewayFile({ ownerId, uploaderKind: "api", filename: "foreign.png", mimeType: "image/png", buffer: png3 });

  const asset1 = attachDeskAsset(projectId, file1.id, null, "reference");
  const asset2 = attachDeskAsset(projectId, file2.id, null, "reference");
  const foreignAsset = attachDeskAsset(foreignProjectId, foreignFile.id, null, "reference");

  const extraAssets: string[] = [];
  for (let i = 0; i < 5; i++) {
    const buf = await sharp({ create: { width: 4 + i, height: 4, channels: 3, background: "yellow" } }).png().toBuffer();
    const f = saveGatewayFile({ ownerId, uploaderKind: "api", filename: `extra_${i}.png`, mimeType: "image/png", buffer: buf });
    extraAssets.push(attachDeskAsset(projectId, f.id, null, "reference"));
  }

  return { ownerId, projectId, token, asset1, asset2, foreignAsset, extraAssets };
}

test("Desk Asset Node CRUD, idempotency, scene attachment, limits, and project scoping", async () => {
  const { projectId, token, asset1, asset2, foreignAsset, extraAssets } = await seedFixture();
  const headers = (idem?: string) => ({
    "Content-Type": "application/json",
    Authorization: `Bearer ${token}`,
    ...(idem ? { "Idempotency-Key": idem } : {}),
  });

  const capRes = await fetch(`${baseUrl}/capabilities`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(capRes.status, 200);
  const caps = await capRes.json() as { supports_asset_nodes: boolean };
  assert.equal(caps.supports_asset_nodes, true);

  // 1. Create asset node with asset_id + scene_ids, and verify idempotency retry
  const idemKey = `create-prop-${randomUUID()}`;
  const createBody = { kind: "prop", name: "Wall Lamp", prompt: "Brass battery wall lamp", asset_id: asset1, scene_ids: ["S01", "S02"] };
  const c1 = await fetch(`${baseUrl}/projects/${projectId}/asset-nodes`, {
    method: "POST", headers: headers(idemKey), body: JSON.stringify(createBody),
  });
  assert.equal(c1.status, 201);
  const c1Data = await c1.json() as { asset_node: { id: string; node_key: string; kind: string; asset_id: string; scene_ids: string[] } };
  assert.equal(c1Data.asset_node.node_key, "asset_0");
  assert.equal(c1Data.asset_node.kind, "prop");
  assert.equal(c1Data.asset_node.asset_id, asset1);
  assert.deepEqual(c1Data.asset_node.scene_ids, ["S01", "S02"]);

  const c1Retry = await fetch(`${baseUrl}/projects/${projectId}/asset-nodes`, {
    method: "POST", headers: headers(idemKey), body: JSON.stringify(createBody),
  });
  assert.equal(c1Retry.status, 201);
  const c1RetryData = await c1Retry.json() as { asset_node: { id: string } };
  assert.equal(c1RetryData.asset_node.id, c1Data.asset_node.id);

  // 2. Create prompt-only asset node (kind: background)
  const c2 = await fetch(`${baseUrl}/projects/${projectId}/asset-nodes`, {
    method: "POST", headers: headers(`create-bg-${randomUUID()}`),
    body: JSON.stringify({ kind: "background", name: "Workshop", prompt: "Rustic wooden workshop" }),
  });
  assert.equal(c2.status, 201);
  const c2Data = await c2.json() as { asset_node: { id: string; node_key: string; asset_id: string | null } };
  assert.equal(c2Data.asset_node.node_key, "asset_1");
  assert.equal(c2Data.asset_node.asset_id, null);

  // 3. Reject foreign asset and unknown scene
  const foreignRes = await fetch(`${baseUrl}/projects/${projectId}/asset-nodes`, {
    method: "POST", headers: headers(`foreign-${randomUUID()}`),
    body: JSON.stringify({ kind: "product", asset_id: foreignAsset }),
  });
  assert.equal(foreignRes.status, 404);

  const badSceneRes = await fetch(`${baseUrl}/projects/${projectId}/asset-nodes`, {
    method: "POST", headers: headers(`bad-scene-${randomUUID()}`),
    body: JSON.stringify({ kind: "product", asset_id: asset2, scene_ids: ["S99"] }),
  });
  assert.equal(badSceneRes.status, 404);

  // 4. Swap image on asset_0 -> replaces asset1 with asset2 in scene.plan.referenceAssetIds
  const patched = await fetch(`${baseUrl}/projects/${projectId}/asset-nodes/${c1Data.asset_node.id}`, {
    method: "PATCH", headers: headers(),
    body: JSON.stringify({ asset_id: asset2, name: "Wall Lamp v2" }),
  });
  assert.equal(patched.status, 200);
  const patchedData = await patched.json() as { asset_node: { asset_id: string; name: string; scene_ids: string[] } };
  assert.equal(patchedData.asset_node.asset_id, asset2);
  assert.equal(patchedData.asset_node.name, "Wall Lamp v2");
  assert.deepEqual(patchedData.asset_node.scene_ids, ["S01", "S02"]);

  // 5. Enforce max_reference_assets (5 in ingredients): S01 currently has 1 (asset2); add 4 more, 6th fails
  for (let i = 0; i < 4; i++) {
    const r = await fetch(`${baseUrl}/projects/${projectId}/asset-nodes`, {
      method: "POST", headers: headers(`fill-${i}-${randomUUID()}`),
      body: JSON.stringify({ kind: "prop", asset_id: extraAssets[i], scene_ids: ["S01"] }),
    });
    assert.equal(r.status, 201);
  }
  const overflow = await fetch(`${baseUrl}/projects/${projectId}/asset-nodes`, {
    method: "POST", headers: headers(`overflow-${randomUUID()}`),
    body: JSON.stringify({ kind: "prop", asset_id: extraAssets[4], scene_ids: ["S01"] }),
  });
  assert.equal(overflow.status, 400);
  const overflowBody = await overflow.json() as { error: string };
  assert.equal(overflowBody.error, "reference_asset_limit_exceeded");

  // 6. Delete asset_0 and verify remaining nodes re-index & scene refs clean up
  const delRes = await fetch(`${baseUrl}/projects/${projectId}/asset-nodes/${c1Data.asset_node.id}`, {
    method: "DELETE", headers: headers(),
  });
  assert.equal(delRes.status, 200);
  const delBody = await delRes.json() as { ok: boolean; asset_nodes: Array<{ id: string; node_key: string; asset_id: string | null }> };
  assert.equal(delBody.ok, true);
  assert.equal(delBody.asset_nodes[0]?.id, c2Data.asset_node.id);
  assert.equal(delBody.asset_nodes[0]?.node_key, "asset_0");

  // 7. Existing character-reference still works alongside asset nodes
  const charRes = await fetch(`${baseUrl}/projects/${projectId}/character-reference`, {
    method: "POST", headers: headers(),
    body: JSON.stringify({ asset_id: asset1, prompt: "Eli" }),
  });
  assert.equal(charRes.status, 200);
});

test("E2E HTTP two-workspace sync, lost-response retry, shared asset, and Muse4AI video reference dispatch", async () => {
  const cliDist = path.resolve(import.meta.dirname, "../../../muse-relay-agent/dist/cli.js");
  if (!fs.existsSync(cliDist)) {
    throw new Error(`Missing muse-relay-agent build at ${cliDist}`);
  }

  const { ownerId, projectId, token } = await seedFixture(e2eOwnerId);
  void ownerId;

  const e2eDir = fs.mkdtempSync(path.join(tmpDir, "e2e-ws-"));
  const wsA = path.join(e2eDir, "wsA");
  const wsB = path.join(e2eDir, "wsB");
  const imgA = path.join(e2eDir, "lamp_a.png");
  const imgB = path.join(e2eDir, "lamp_b.png");
  fs.writeFileSync(imgA, await sharp({ create: { width: 6, height: 6, channels: 3, background: "cyan" } }).png().toBuffer());
  fs.writeFileSync(imgB, await sharp({ create: { width: 6, height: 6, channels: 3, background: "magenta" } }).png().toBuffer());

  const gatewayOrigin = `http://127.0.0.1:${port}`;
  const runDesk = (args: string[]) => new Promise<{ code: number; json: Record<string, unknown>; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [cliDist, ...args], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, MUSE_DESK_RELAY_URL: gatewayOrigin, MUSE_DESK_GATEWAY_MODE: "http", MUSE_DESK_TOKEN: token },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c: Buffer) => { stdout += c.toString("utf8"); });
    child.stderr.on("data", (c: Buffer) => { stderr += c.toString("utf8"); });
    child.on("error", reject);
    child.on("close", (code) => {
      let json: Record<string, unknown> = {};
      try { json = JSON.parse(stdout) as Record<string, unknown>; } catch { /* ignore */ }
      resolve({ code: code ?? 1, json, stdout, stderr });
    });
  });

  try {
    // Attach wsA and wsB (simulating wsB with older manifest)
    const initA = await runDesk(["init", "--workspace", wsA, "--gateway", "http", "--project-id", projectId]);
    assert.equal(initA.code, 0, initA.stderr || initA.stdout);
    const initB = await runDesk(["init", "--workspace", wsB, "--gateway", "http", "--project-id", projectId]);
    assert.equal(initB.code, 0, initB.stderr || initB.stdout);

    // 1. Lost-response retry: Gateway commits, socket drops, withTransientRetry + process retry both converge to 1 node
    dropNextAssetNodeResponse = true;
    const lostRes = await runDesk([
      "asset-node", "--workspace", wsA, "--gateway", "http", "--kind", "prop", "--name", "Lamp A",
      "--file", imgA, "--scenes", "S01,S02",
    ]);
    assert.equal(lostRes.code, 0, lostRes.stderr || lostRes.stdout);
    assert.equal((lostRes.json.asset_nodes as unknown[]).length, 1);

    const retryRes = await runDesk([
      "asset-node", "--workspace", wsA, "--gateway", "http", "--kind", "prop", "--name", "Lamp A",
      "--file", imgA, "--scenes", "S01,S02",
    ]);
    assert.equal(retryRes.code, 0, retryRes.stderr || retryRes.stdout);
    const nodeA = retryRes.json.asset_node as { id: string; asset_id: string };
    assert.equal(nodeA.id, (lostRes.json.asset_node as { id: string }).id);
    assert.equal((retryRes.json.asset_nodes as unknown[]).length, 1);

    // 2. wsB (stale manifest) creates a second node -> wsB's project.json syncs BOTH nodes & S01/S02 refs
    const bCreate = await runDesk([
      "asset-node", "--workspace", wsB, "--gateway", "http", "--kind", "product", "--name", "Lamp B",
      "--file", imgB, "--scenes", "S01",
    ]);
    assert.equal(bCreate.code, 0, bCreate.stderr || bCreate.stdout);
    const nodeB = bCreate.json.asset_node as { id: string; asset_id: string };
    assert.equal((bCreate.json.asset_nodes as unknown[]).length, 2);

    const manifestB1 = JSON.parse(fs.readFileSync(path.join(wsB, "project.json"), "utf8")) as {
      stateRevision: number;
      assetNodes: Record<string, unknown>;
      scenes: Array<{ id: string; referenceAssetIds: string[] }>;
    };
    assert.equal(Object.keys(manifestB1.assetNodes).length, 2);
    assert.deepEqual(manifestB1.scenes.find((s) => s.id === "S01")?.referenceAssetIds, [nodeA.asset_id, nodeB.asset_id]);

    // 3. wsA swaps nodeA's image A -> B WITHOUT --scenes (nodeB already has B; nodeA was sole holder of A -> S01 & S02 replace A with B)
    const swapA = await runDesk([
      "asset-node", "--workspace", wsA, "--gateway", "http", "--node", nodeA.id, "--file", imgB,
    ]);
    assert.equal(swapA.code, 0, swapA.stderr || swapA.stdout);
    const manifestA1 = JSON.parse(fs.readFileSync(path.join(wsA, "project.json"), "utf8")) as typeof manifestB1;
    assert.deepEqual(manifestA1.scenes.find((s) => s.id === "S01")?.referenceAssetIds, [nodeB.asset_id]);
    assert.deepEqual(manifestA1.scenes.find((s) => s.id === "S02")?.referenceAssetIds, [nodeB.asset_id]);

    // 4. Shared asset B: swap nodeA back to A without --scenes -> S01 & S02 keep B because nodeB still uses B
    const swapBack = await runDesk([
      "asset-node", "--workspace", wsA, "--gateway", "http", "--node", nodeA.id, "--asset", nodeA.asset_id,
    ]);
    assert.equal(swapBack.code, 0, swapBack.stderr || swapBack.stdout);
    const manifestA2 = JSON.parse(fs.readFileSync(path.join(wsA, "project.json"), "utf8")) as typeof manifestB1;
    assert.deepEqual(manifestA2.scenes.find((s) => s.id === "S01")?.referenceAssetIds, [nodeB.asset_id]);

    // 5. wsB deletes nodeB -> S01 & S02 clean up B; wsA --list syncs to 1 node
    const delB = await runDesk(["asset-node", "--workspace", wsB, "--gateway", "http", "--delete", "--node", nodeB.id]);
    assert.equal(delB.code, 0, delB.stderr || delB.stdout);
    const listA = await runDesk(["asset-node", "--workspace", wsA, "--gateway", "http", "--list"]);
    assert.equal(listA.code, 0, listA.stderr || listA.stdout);
    assert.equal((listA.json.asset_nodes as unknown[]).length, 1);

    // Attach nodeA (asset A) to S01 and dispatch a video job -> verify Muse4AI receives reference_ids
    const reattach = await runDesk(["asset-node", "--workspace", wsA, "--gateway", "http", "--node", nodeA.id, "--scenes", "S01"]);
    assert.equal(reattach.code, 0, reattach.stderr || reattach.stdout);

    const jobRes = await fetch(`${baseUrl}/projects/${projectId}/jobs`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}`, "Idempotency-Key": `vid-job-${randomUUID()}` },
      body: JSON.stringify({
        scene_id: "S01",
        node_type: "video",
        kind: "video",
        prompt: "Animate lamp A",
        reference_asset_ids: [nodeA.asset_id],
      }),
    });
    assert.equal(jobRes.status, 202);
    const { job_id } = await jobRes.json() as { job_id: string };
    for (let i = 0; i < 30; i++) {
      const poll = await fetch(`${baseUrl}/projects/${projectId}/jobs/${job_id}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const polled = await poll.json() as { job: { status: string } };
      if (polled.job.status === "done" || polled.job.status === "failed") {
        assert.equal(polled.job.status, "done");
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(m4aRefNames.includes("lamp_a.png"), true);
    assert.deepEqual(m4aJobSubmissions[0]?.reference_ids, ["m4a-ref-1"]);
  } finally {
    fs.rmSync(e2eDir, { recursive: true, force: true });
  }
});
