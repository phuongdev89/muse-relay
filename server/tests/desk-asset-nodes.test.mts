import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";
import sharp from "sharp";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-desk-asset-nodes-"));
process.env.RELAY_DB_PATH = path.join(tmpDir, "test-relay.db");
process.env.RELAY_FILES_DIR = path.join(tmpDir, "files");
process.env.RELAY_SIGNING_SECRET ??= "desk-asset-nodes-test-secret";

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
const { mountDeskStudio } = await import("../src/deskStudio.js");
const { saveGatewayFile } = await import("../src/files.js");

const app = express();
app.use(express.json({ limit: "2mb" }));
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
const { port } = server.address() as { port: number };
const baseUrl = `http://127.0.0.1:${port}/api/desk/v1`;

test.after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  try {
    db.close();
  } catch {
    // Ignore close errors during cleanup.
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function seedFixture() {
  const ownerId = randomUUID();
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
