import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";
import sharp from "sharp";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-desk-canvas-sync-"));
process.env.RELAY_DB_PATH = path.join(tmpDir, "test-relay.db");
process.env.RELAY_SIGNING_SECRET = "desk-canvas-image-sync-test-secret";
process.env.FREEZE_SUBMIT = "false";
process.env.RELAY_OWNER_ID = "";

const { db, dbPath } = await import("../src/db.js");
const { sha256Hex } = await import("../src/relay/crypto.js");
const { getFilesRootDir, saveGatewayFile } = await import("../src/files.js");
const { attachDeskAsset } = await import("../src/deskAssetStore.js");
const { resolveCharacterGraph } = await import("../src/characterScope.js");
const { hydrateCharactersAndEdges } = await import("../../dashboard/src/components/studio/canvasCharacters.ts");
const {
  handleDeskError,
  requireDeskCredential,
  requireDeskProject,
  requireDeskProjectCreate,
} = await import("../src/deskAuth.js");
const { mountDeskStudio } = await import("../src/deskStudio.js");
const { mountDeskResources, mountStudioResources } = await import("../src/deskResources.js");
const { mountTools } = await import("../src/tools.js");
const {
  mountCinemaManagers,
  stopCinemaManagers,
  waitForIdleCinemaManagersForTest,
} = await import("../src/cinemaManager.js");

assert.equal(dbPath, process.env.RELAY_DB_PATH);

const app = express();
app.use(express.json({ limit: "2mb" }));
mountTools(app);
mountCinemaManagers(app);
mountStudioResources(app);

const deskRouter = express.Router();
deskRouter.use(requireDeskCredential);
deskRouter.post("/projects", requireDeskProjectCreate);
deskRouter.use("/projects/:id", requireDeskProject);
mountDeskStudio(deskRouter);
mountDeskResources(deskRouter);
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

async function makePng(r: number, g: number, b: number): Promise<Buffer> {
  return sharp({
    create: { width: 4, height: 4, channels: 3, background: { r, g, b } },
  })
    .png()
    .toBuffer();
}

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
    "INSERT INTO relay_desk_credentials (id, owner_id, issued_by, name, token_hash, can_create_projects, created_at) VALUES (?, ?, ?, 'desk-sync-test', ?, 1, ?)",
  ).run(credId, ownerId, ownerId, sha256Hex(deskToken), now);

  return { ownerId, sessionToken, deskToken };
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
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...extraHeaders,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  return {
    status: res.status,
    body: text ? (JSON.parse(text) as Record<string, any>) : {},
  };
}

async function uploadDeskBinary(
  projectId: string,
  deskToken: string,
  buffer: Buffer,
  opts: {
    filename: string;
    mime?: string;
    targetKey?: string;
    assetName?: string;
    assetNodeKind?: string;
    assetPrompt?: string;
    idempotencyKey?: string;
  },
) {
  const headers: Record<string, string> = {
    authorization: `Bearer ${deskToken}`,
    "content-type": "application/octet-stream",
    "idempotency-key": opts.idempotencyKey ?? randomUUID(),
    "x-file-name": encodeURIComponent(opts.filename),
    ...(opts.mime ? { "x-mime-type": opts.mime } : {}),
    ...(opts.targetKey ? { "x-target-key": opts.targetKey } : {}),
    ...(opts.assetName ? { "x-asset-name": encodeURIComponent(opts.assetName) } : {}),
    ...(opts.assetNodeKind ? { "x-asset-node-kind": opts.assetNodeKind } : {}),
    ...(opts.assetPrompt !== undefined ? { "x-asset-prompt": encodeURIComponent(opts.assetPrompt) } : {}),
  };
  const res = await fetch(`${baseUrl}/api/desk/v1/projects/${projectId}/assets`, {
    method: "POST",
    headers,
    body: new Uint8Array(buffer),
  });
  return {
    status: res.status,
    body: (await res.json()) as Record<string, any>,
  };
}

async function openProjectSse(projectId: string, sessionToken: string) {
  const ac = new AbortController();
  const res = await fetch(`${baseUrl}/api/tools/projects/${projectId}/events`, {
    headers: { authorization: `Bearer ${sessionToken}` },
    signal: ac.signal,
  });
  assert.equal(res.status, 200);
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  const events: Array<{ event: string; data: Record<string, any> }> = [];
  let buffer = "";

  const pump = (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx: number;
        while ((idx = buffer.indexOf("\n\n")) !== -1) {
          const block = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          let event = "message";
          let dataStr = "";
          for (const line of block.split("\n")) {
            if (line.startsWith("event:")) event = line.slice(6).trim();
            else if (line.startsWith("data:")) dataStr += line.slice(5).trim();
          }
          if (dataStr) {
            events.push({ event, data: JSON.parse(dataStr) as Record<string, any> });
          }
        }
      }
    } catch {
      // Expected on abort.
    }
  })();

  async function waitForCount(count: number, timeoutMs = 2000) {
    const start = Date.now();
    while (events.length < count) {
      if (Date.now() - start > timeoutMs) {
        throw new Error(`Timed out waiting for ${count} SSE events (got ${events.length})`);
      }
      await new Promise((r) => setTimeout(r, 15));
    }
  }

  return {
    events,
    waitForCount,
    close: async () => {
      ac.abort();
      await pump;
    },
  };
}

test("1. Owner manual upload (/manager/approve) on Desk project works for asset_0 and 0:startFrame, persists, and keeps disabled cinema_manager blocked", async () => {
  const { ownerId, sessionToken, deskToken } = createOwnerAndDesk();

  const created = await apiJson(
    "/api/desk/v1/projects",
    "POST",
    deskToken,
    { name: "Desk Manual Upload Sync", orchestrator: "desk" },
    { "idempotency-key": "create-manual-sync" },
  );
  assert.equal(created.status, 201);
  const projectId = created.body.project.id as string;

  const sb = await apiJson(`/api/desk/v1/projects/${projectId}/storyboard`, "PUT", deskToken, {
    expected_revision: created.body.project.state_revision,
    topic: "Test manual upload",
    scenes: [
      { id: "S01", startPrompt: "Start frame prompt", endPrompt: "End frame prompt", videoPrompt: "Video prompt", durationSeconds: 5 },
    ],
  });
  assert.equal(sb.status, 200);

  const pngAsset1 = await makePng(200, 10, 10);
  const pngAsset2 = await makePng(10, 200, 10);
  const pngStart = await makePng(10, 10, 200);
  const fileAsset1 = saveGatewayFile({ ownerId, uploaderKind: "owner", threadId: projectId, filename: "asset1.png", mimeType: "image/png", buffer: pngAsset1 });
  const fileAsset2 = saveGatewayFile({ ownerId, uploaderKind: "owner", threadId: projectId, filename: "asset2.png", mimeType: "image/png", buffer: pngAsset2 });
  const fileStart = saveGatewayFile({ ownerId, uploaderKind: "owner", threadId: projectId, filename: "start.png", mimeType: "image/png", buffer: pngStart });

  const sse = await openProjectSse(projectId, sessionToken);
  try {
    // Upload into asset_0 even when state.assets is absent
    const upAsset1 = await apiJson(`/api/tools/projects/${projectId}/manager/approve`, "POST", sessionToken, {
      target_key: "asset_0",
      file_path: fileAsset1.gwPath,
      manual_upload: true,
    });
    assert.equal(upAsset1.status, 200, JSON.stringify(upAsset1.body));

    // Replace existing selected image on asset_0
    const upAsset2 = await apiJson(`/api/tools/projects/${projectId}/manager/approve`, "POST", sessionToken, {
      target_key: "asset_0",
      file_path: fileAsset2.gwPath,
      manual_upload: true,
    });
    assert.equal(upAsset2.status, 200, JSON.stringify(upAsset2.body));

    // Upload into 0:startFrame
    const upStart = await apiJson(`/api/tools/projects/${projectId}/manager/approve`, "POST", sessionToken, {
      target_key: "0:startFrame",
      file_path: fileStart.gwPath,
      manual_upload: true,
    });
    assert.equal(upStart.status, 200, JSON.stringify(upStart.body));

    await sse.waitForCount(3);
    assert.equal(sse.events[2]!.event, "update");
    assert.ok(typeof sse.events[2]!.data.state_revision === "number");
  } finally {
    await sse.close();
  }

  const reloaded = await apiJson(`/api/tools/projects/${projectId}`, "GET", sessionToken);
  assert.equal(reloaded.status, 200);
  const state = reloaded.body.project.state;
  assert.equal(state.assets.length, 1);
  assert.equal(state.assets[0].id, "asset_0");
  assert.equal(state.assets[0].selected.file_path, fileAsset2.gwPath);
  assert.equal(state.scenes[0].startFrame.selected.file_path, fileStart.gwPath);

  // Disabled cinema_manager mode MUST still reject manual/manager approval with 409
  const switched = await apiJson(`/api/tools/projects/${projectId}`, "PATCH", sessionToken, {
    orchestrator: "cinema_manager",
    llm_managed: false,
  });
  assert.equal(switched.status, 200);
  const blockedManual = await apiJson(`/api/tools/projects/${projectId}/manager/approve`, "POST", sessionToken, {
    target_key: "0:endFrame",
    file_path: fileStart.gwPath,
    manual_upload: true,
  });
  assert.equal(blockedManual.status, 409);
  assert.equal(blockedManual.body.error, "resource_no_longer_approvable");
});

test("2. Desk /approve (asset_id, file_path, asset_new) and /assets with X-Target-Key sync state.assets, emit SSE, and persist across reload", async () => {
  const { ownerId, sessionToken, deskToken } = createOwnerAndDesk();

  const created = await apiJson(
    "/api/desk/v1/projects",
    "POST",
    deskToken,
    { name: "Desk Asset Sync", orchestrator: "desk" },
    { "idempotency-key": "create-desk-asset-sync" },
  );
  assert.equal(created.status, 201);
  const projectId = created.body.project.id as string;

  const sb = await apiJson(`/api/desk/v1/projects/${projectId}/storyboard`, "PUT", deskToken, {
    expected_revision: created.body.project.state_revision,
    topic: "Asset sync storyboard",
    assets: [
      { id: "asset_0", nameVi: "Chai nước hoa", kind: "product", prompt: "Glass perfume bottle", usesCharacterRef: true },
    ],
    scenes: [
      { id: "S01", startPrompt: "Perfume on marble", endPrompt: "Perfume close-up", videoPrompt: "Slow pan", durationSeconds: 5 },
    ],
    imageEdges: [
      { from: "asset_0", to: "start_0" },
      { from: "start_0", to: "end_0" },
    ],
  });
  assert.equal(sb.status, 200, JSON.stringify(sb.body));
  assert.equal(sb.body.project.state.assets.length, 1);
  assert.equal(sb.body.project.state.assets[0].nameVi, "Chai nước hoa");
  assert.equal(sb.body.project.state.assets[0].usesCharacterRef, true);
  assert.ok(sb.body.project.state.imageEdges.some((e: { from: string; to: string }) => e.from === "asset_0" && e.to === "start_0"));

  const sse = await openProjectSse(projectId, sessionToken);
  try {
    // 2a. Upload binary asset (no X-Target-Key) then Desk POST /approve with { target_key: "asset_0", asset_id }
    const up0 = await uploadDeskBinary(projectId, deskToken, await makePng(255, 100, 50), {
      filename: "perfume.png",
      mime: "image/png",
      idempotencyKey: "upload-perfume-0",
    });
    assert.equal(up0.status, 201);

    const app0 = await apiJson(`/api/desk/v1/projects/${projectId}/approve`, "POST", deskToken, {
      target_key: "asset_0",
      asset_id: up0.body.id,
      name: "Chai nước hoa pha lê",
    });
    assert.equal(app0.status, 200, JSON.stringify(app0.body));
    assert.equal(app0.body.ok, true);

    // 2b. Desk POST /approve with { target_key: "asset_new", asset_id } appends asset_1
    const up1 = await uploadDeskBinary(projectId, deskToken, await makePng(50, 255, 100), {
      filename: "box.png",
      mime: "image/png",
      idempotencyKey: "upload-box-1",
    });
    assert.equal(up1.status, 201);

    const appNew = await apiJson(`/api/desk/v1/projects/${projectId}/approve`, "POST", deskToken, {
      target_key: "asset_new",
      asset_id: up1.body.id,
      name: "Hộp quà",
      kind: "prop",
      prompt: "Luxury gift box",
    });
    assert.equal(appNew.status, 200, JSON.stringify(appNew.body));

    // 2c. Desk POST /approve with explicit file_path on 0:startFrame
    const startSaved = saveGatewayFile({
      ownerId,
      uploaderKind: "api",
      threadId: projectId,
      filename: "start-desk.png",
      mimeType: "image/png",
      buffer: await makePng(120, 120, 255),
    });
    const appStart = await apiJson(`/api/desk/v1/projects/${projectId}/approve`, "POST", deskToken, {
      target_key: "0:startFrame",
      file_path: startSaved.gwPath,
    });
    assert.equal(appStart.status, 200, JSON.stringify(appStart.body));

    // 2d. Direct upload + attach via POST /assets with X-Target-Key: asset_0 (replaces asset_0) and asset_new (appends asset_2)
    const directReplace = await uploadDeskBinary(projectId, deskToken, await makePng(220, 220, 10), {
      filename: "perfume-v2.png",
      mime: "image/png",
      targetKey: "asset_0",
      idempotencyKey: "direct-replace-asset-0",
    });
    assert.equal(directReplace.status, 201, JSON.stringify(directReplace.body));
    assert.equal(directReplace.body.target_key, "asset_0");
    assert.equal(typeof directReplace.body.state_revision, "number");

    const directNew = await uploadDeskBinary(projectId, deskToken, await makePng(10, 220, 220), {
      filename: "backdrop.png",
      mime: "image/png",
      targetKey: "asset_new",
      assetName: "Nền đá cẩm thạch",
      assetNodeKind: "setting",
      assetPrompt: "White marble surface",
      idempotencyKey: "direct-new-asset-2",
    });
    assert.equal(directNew.status, 201, JSON.stringify(directNew.body));

    // Wait for SSE events (up0, app0, up1, appNew, appStart, directReplace, directNew -> at least 6 updates)
    await sse.waitForCount(6);
    const revs = sse.events.map((e) => e.data.state_revision).filter((v): v is number => typeof v === "number");
    assert.ok(revs.length >= 4);
    assert.ok(revs[revs.length - 1]! > sb.body.project.state_revision);

    const reloaded = await apiJson(`/api/tools/projects/${projectId}`, "GET", sessionToken);
    assert.equal(reloaded.status, 200);
    const assets = reloaded.body.project.state.assets;
    assert.equal(assets.length, 3);
    assert.equal(assets[0].nameVi, "Chai nước hoa pha lê");
    assert.equal(assets[0].selected.file_path, directReplace.body.file_path);
    assert.equal(assets[1].id, "asset_1");
    assert.equal(assets[1].nameVi, "Hộp quà");
    assert.equal(assets[1].kind, "prop");
    assert.equal(assets[1].selected.file_path, up1.body.file_path);
    assert.equal(assets[2].id, "asset_2");
    assert.equal(assets[2].nameVi, "Nền đá cẩm thạch");
    assert.equal(assets[2].kind, "setting");
    assert.equal(assets[2].selected.file_path, directNew.body.file_path);
    assert.equal(reloaded.body.project.state.scenes[0].startFrame.selected.file_path, startSaved.gwPath);
  } finally {
    await sse.close();
  }
});

test("3. Desk /character-reference syncs both state.characterImages and state.characters when state.characters already exists, and hydrates on Canvas", async () => {
  const { sessionToken, deskToken } = createOwnerAndDesk();

  const created = await apiJson(
    "/api/desk/v1/projects",
    "POST",
    deskToken,
    { name: "Desk Character Sync", orchestrator: "desk" },
    { "idempotency-key": "create-char-sync" },
  );
  assert.equal(created.status, 201);
  const projectId = created.body.project.id as string;

  // Simulate Canvas saving initial state with empty state.characters + state.characterEdges
  const canvasInit = await apiJson(`/api/tools/projects/${projectId}`, "PATCH", sessionToken, {
    base_state_revision: created.body.project.state_revision,
    state: {
      topicInput: "Character sync test",
      sceneCount: 1,
      characters: [
        { id: "character_0", nameVi: "Nhân vật #1", prompt: "", images: [] },
      ],
      characterEdges: [
        { id: "char-root-0", from: "character_0", to: "root" },
      ],
      characterImages: [],
      characterPrompt: "",
      scenes: [
        { id: "S01", plan: { id: "S01", durationSeconds: 5, startPrompt: "Hero enters", endPrompt: "Hero poses", videoPrompt: "Hero walks" }, startFrame: {}, endFrame: {}, video: {} },
      ],
    },
  });
  assert.equal(canvasInit.status, 200);

  // Upload two character reference assets via Desk
  const charUp1 = await uploadDeskBinary(projectId, deskToken, await makePng(255, 0, 128), {
    filename: "hero-1.png",
    mime: "image/png",
    idempotencyKey: "char-up-1",
  });
  assert.equal(charUp1.status, 201);

  const attached = await apiJson(`/api/desk/v1/projects/${projectId}/character-reference`, "POST", deskToken, {
    asset_id: charUp1.body.id,
    prompt: "Cyberpunk heroine in silver jacket",
  });
  assert.equal(attached.status, 200, JSON.stringify(attached.body));
  assert.equal(attached.body.candidates.length, 1);

  const promptOnly = await apiJson(`/api/desk/v1/projects/${projectId}/character-reference`, "POST", deskToken, {
    prompt_only: true,
    prompt: "Cyberpunk heroine in silver neon jacket",
  });
  assert.equal(promptOnly.status, 200, JSON.stringify(promptOnly.body));

  // Direct attach via X-Target-Key: character_0
  const charUp2 = await uploadDeskBinary(projectId, deskToken, await makePng(0, 128, 255), {
    filename: "hero-2.png",
    mime: "image/png",
    targetKey: "character_0",
    idempotencyKey: "char-up-2-direct",
  });
  assert.equal(charUp2.status, 201, JSON.stringify(charUp2.body));

  // Reload project via Canvas GET endpoint and verify both state.characters and state.characterImages
  const reloaded = await apiJson(`/api/tools/projects/${projectId}`, "GET", sessionToken);
  assert.equal(reloaded.status, 200);
  const state = reloaded.body.project.state;
  assert.equal(state.characterImages.length, 2);
  assert.equal(state.characterPrompt, "Cyberpunk heroine in silver neon jacket");
  assert.equal(state.characters.length, 1);
  assert.equal(state.characters[0].id, "character_0");
  assert.equal(state.characters[0].prompt, "Cyberpunk heroine in silver neon jacket");
  assert.equal(state.characters[0].images.length, 2);
  assert.equal(state.characters[0].images[0].file_path, charUp1.body.file_path);
  assert.equal(state.characters[0].images[1].file_path, charUp2.body.file_path);

  const hydrated = hydrateCharactersAndEdges(state);
  assert.equal(hydrated.characters[0]!.images.length, 2);
  assert.equal(hydrated.characters[0]!.images[0]!.file_path, charUp1.body.file_path);
  assert.equal(hydrated.characters[0]!.prompt, "Cyberpunk heroine in silver neon jacket");
  assert.deepEqual(hydrated.characterEdges, [{ id: "char-root-0", from: "character_0", to: "root" }]);

  const serverGraph = resolveCharacterGraph(state);
  assert.equal(serverGraph.characters[0]!.images.length, 2);

  // Stale Canvas PATCH with old base_state_revision is blocked with 409 revision_conflict
  const stalePatch = await apiJson(`/api/tools/projects/${projectId}`, "PATCH", sessionToken, {
    base_state_revision: canvasInit.body.project.state_revision,
    state: {
      ...canvasInit.body.project.state,
      topicInput: "Stale overwrite attempt",
    },
  });
  assert.equal(stalePatch.status, 409);
  assert.equal(stalePatch.body.error, "revision_conflict");

  // Delete one character reference via DELETE /character-reference?asset_id=...
  const deletedOne = await apiJson(
    `/api/desk/v1/projects/${projectId}/character-reference?asset_id=${charUp1.body.id}`,
    "DELETE",
    deskToken,
  );
  assert.equal(deletedOne.status, 200);
  assert.equal(deletedOne.body.candidates.length, 1);

  const afterDel = await apiJson(`/api/tools/projects/${projectId}`, "GET", sessionToken);
  assert.equal(afterDel.body.project.state.characters[0].images.length, 1);
  assert.equal(afterDel.body.project.state.characterImages.length, 1);
  assert.equal(afterDel.body.project.state.characters[0].images[0].file_path, charUp2.body.file_path);

  // Intentional deletion from Canvas at current state_revision works normally
  const currentRev = afterDel.body.project.state_revision;
  const intentionalClear = await apiJson(`/api/tools/projects/${projectId}`, "PATCH", sessionToken, {
    base_state_revision: currentRev,
    state: {
      ...afterDel.body.project.state,
      characters: [{ id: "character_0", nameVi: "Nhân vật #1", prompt: "", images: [] }],
      characterImages: [],
      characterPrompt: "",
    },
  });
  assert.equal(intentionalClear.status, 200);
  assert.equal(intentionalClear.body.project.state.characters[0].images.length, 0);
  assert.equal(intentionalClear.body.project.state.characterImages.length, 0);
});

test("4. Rejection & error paths: non-raster -> 400, foreign project/asset -> 404, cinema_manager blocks Desk /approve -> 409, sparse asset gap -> 409", async () => {
  const { ownerId, sessionToken, deskToken } = createOwnerAndDesk();
  const other = createOwnerAndDesk();

  const created = await apiJson(
    "/api/desk/v1/projects",
    "POST",
    deskToken,
    { name: "Desk Error Paths", orchestrator: "desk" },
    { "idempotency-key": "create-error-paths" },
  );
  assert.equal(created.status, 201);
  const projectId = created.body.project.id as string;

  const otherProj = await apiJson(
    "/api/desk/v1/projects",
    "POST",
    other.deskToken,
    { name: "Other Owner Project", orchestrator: "desk" },
    { "idempotency-key": "create-other-proj" },
  );
  assert.equal(otherProj.status, 201);
  const otherProjectId = otherProj.body.project.id as string;
  const otherAsset = await uploadDeskBinary(otherProjectId, other.deskToken, await makePng(1, 2, 3), {
    filename: "other.png",
    mime: "image/png",
    idempotencyKey: "other-owner-asset",
  });
  assert.equal(otherAsset.status, 201);

  // Non-raster file via POST /assets with X-Target-Key -> 400
  const badDirectUpload = await uploadDeskBinary(projectId, deskToken, Buffer.from("not an image", "utf8"), {
    filename: "notes.txt",
    mime: "text/plain",
    targetKey: "asset_0",
    idempotencyKey: "bad-raster-direct",
  });
  assert.equal(badDirectUpload.status, 400);
  assert.equal(badDirectUpload.body.error, "invalid_asset_image");

  // Non-raster file uploaded as plain asset then passed to POST /approve -> 400
  const txtAsset = await uploadDeskBinary(projectId, deskToken, Buffer.from("plain text", "utf8"), {
    filename: "notes.txt",
    mime: "text/plain",
    idempotencyKey: "plain-txt-asset",
  });
  assert.equal(txtAsset.status, 201);
  const badApprove = await apiJson(`/api/desk/v1/projects/${projectId}/approve`, "POST", deskToken, {
    target_key: "asset_0",
    asset_id: txtAsset.body.id,
  });
  assert.equal(badApprove.status, 400);
  assert.equal(badApprove.body.error, "invalid_asset_image");

  // Non-raster file via owner /manager/approve manual_upload -> 400
  const badSaved = saveGatewayFile({
    ownerId,
    uploaderKind: "owner",
    threadId: projectId,
    filename: "bad.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("bad", "utf8"),
  });
  const badManual = await apiJson(`/api/tools/projects/${projectId}/manager/approve`, "POST", sessionToken, {
    target_key: "asset_0",
    file_path: badSaved.gwPath,
    manual_upload: true,
  });
  assert.equal(badManual.status, 400);
  assert.equal(badManual.body.error, "invalid_frame_upload");

  // Foreign asset -> 404 asset_not_found; foreign project -> 404 project_not_found
  const foreignAssetApprove = await apiJson(`/api/desk/v1/projects/${projectId}/approve`, "POST", deskToken, {
    target_key: "asset_0",
    asset_id: otherAsset.body.id,
  });
  assert.equal(foreignAssetApprove.status, 404);
  assert.equal(foreignAssetApprove.body.error, "asset_not_found");

  const foreignProjApprove = await apiJson(`/api/desk/v1/projects/${otherProjectId}/approve`, "POST", deskToken, {
    target_key: "asset_0",
    asset_id: otherAsset.body.id,
  });
  assert.equal(foreignProjApprove.status, 404);
  assert.equal(foreignProjApprove.body.error, "project_not_found");

  // Sparse asset gap (asset_5 when assets.length === 0) -> 409 resource_no_longer_approvable
  const validAsset = await uploadDeskBinary(projectId, deskToken, await makePng(99, 99, 99), {
    filename: "valid.png",
    mime: "image/png",
    idempotencyKey: "valid-for-sparse-check",
  });
  assert.equal(validAsset.status, 201);
  const sparseApprove = await apiJson(`/api/desk/v1/projects/${projectId}/approve`, "POST", deskToken, {
    target_key: "asset_5",
    asset_id: validAsset.body.id,
  });
  assert.equal(sparseApprove.status, 409);
  assert.equal(sparseApprove.body.error, "resource_no_longer_approvable");

  // cinema_manager mode blocks Desk /approve -> 409 cinema_manager_controls_production
  const switchMgr = await apiJson(`/api/tools/projects/${projectId}`, "PATCH", sessionToken, {
    orchestrator: "cinema_manager",
    llm_managed: false,
  });
  assert.equal(switchMgr.status, 200);
  const blockedInMgr = await apiJson(`/api/desk/v1/projects/${projectId}/approve`, "POST", deskToken, {
    target_key: "asset_0",
    asset_id: validAsset.body.id,
  });
  assert.equal(blockedInMgr.status, 409);
  assert.equal(blockedInMgr.body.error, "cinema_manager_controls_production");
});

test("5. Replacing already-selected 0:startFrame on ingredients Desk project updates both selected and selectedImages, and uppercase asset_id works on character-reference", async () => {
  const { ownerId, sessionToken, deskToken } = createOwnerAndDesk();

  const created = await apiJson(
    "/api/desk/v1/projects",
    "POST",
    deskToken,
    { name: "Ingredients StartFrame Replace", tool_id: "ingredients", orchestrator: "desk" },
    { "idempotency-key": "create-ingredients-replace" },
  );
  assert.equal(created.status, 201);
  const projectId = created.body.project.id as string;

  const sb = await apiJson(`/api/desk/v1/projects/${projectId}/storyboard`, "PUT", deskToken, {
    expected_revision: created.body.project.state_revision,
    topic: "Ingredients replace test",
    scenes: [
      { id: "S01", startPrompt: "Initial ingredients prompt", videoPrompt: "Video prompt", durationSeconds: 5 },
    ],
  });
  assert.equal(sb.status, 200);

  const img1 = saveGatewayFile({
    ownerId,
    uploaderKind: "owner",
    threadId: projectId,
    filename: "ing-1.png",
    mimeType: "image/png",
    buffer: await makePng(10, 20, 30),
  });
  const img2 = saveGatewayFile({
    ownerId,
    uploaderKind: "owner",
    threadId: projectId,
    filename: "ing-2.png",
    mimeType: "image/png",
    buffer: await makePng(40, 50, 60),
  });

  const firstApprove = await apiJson(`/api/tools/projects/${projectId}/manager/approve`, "POST", sessionToken, {
    target_key: "0:startFrame",
    file_path: img1.gwPath,
    manual_upload: true,
  });
  assert.equal(firstApprove.status, 200);

  const replaceApprove = await apiJson(`/api/tools/projects/${projectId}/manager/approve`, "POST", sessionToken, {
    target_key: "0:startFrame",
    file_path: img2.gwPath,
    manual_upload: true,
  });
  assert.equal(replaceApprove.status, 200);

  const reloaded = await apiJson(`/api/tools/projects/${projectId}`, "GET", sessionToken);
  assert.equal(reloaded.status, 200);
  const startFrame = reloaded.body.project.state.scenes[0].startFrame;
  assert.equal(startFrame.selected.file_path, img2.gwPath);
  assert.equal(startFrame.selectedImages.length, 1);
  assert.equal(startFrame.selectedImages[0].file_path, img2.gwPath);

  // Uppercase asset_id on POST & DELETE /character-reference normalizes cleanly
  const charUp = await uploadDeskBinary(projectId, deskToken, await makePng(70, 80, 90), {
    filename: "char-upper.png",
    mime: "image/png",
    idempotencyKey: "char-upper-uuid",
  });
  assert.equal(charUp.status, 201);
  const upperAssetId = String(charUp.body.id).toUpperCase();

  const attachedUpper = await apiJson(`/api/desk/v1/projects/${projectId}/character-reference`, "POST", deskToken, {
    asset_id: upperAssetId,
  });
  assert.equal(attachedUpper.status, 200, JSON.stringify(attachedUpper.body));
  assert.equal(attachedUpper.body.candidates.length, 1);

  const deletedUpper = await apiJson(
    `/api/desk/v1/projects/${projectId}/character-reference?asset_id=${upperAssetId}`,
    "DELETE",
    deskToken,
  );
  assert.equal(deletedUpper.status, 200, JSON.stringify(deletedUpper.body));
  assert.equal(deletedUpper.body.candidates.length, 0);
});

test("6. Current Agent Desk flow: upload without X-Target-Key only records relay_desk_assets; attach via /approve, /storyboard, and /character-reference without re-upload", async () => {
  const { sessionToken, deskToken } = createOwnerAndDesk();
  const created = await apiJson(
    "/api/desk/v1/projects",
    "POST",
    deskToken,
    { name: "Desk Split Upload Attach", orchestrator: "desk" },
    { "idempotency-key": "create-split-flow" },
  );
  assert.equal(created.status, 201);
  const projectId = created.body.project.id as string;

  const assetUp = await uploadDeskBinary(projectId, deskToken, await makePng(11, 22, 33), {
    filename: "prop-plain.png",
    mime: "image/png",
    idempotencyKey: "plain-prop-upload",
  });
  assert.equal(assetUp.status, 201);
  const charUp = await uploadDeskBinary(projectId, deskToken, await makePng(44, 55, 66), {
    filename: "hero-plain.png",
    mime: "image/png",
    idempotencyKey: "plain-hero-upload",
  });
  assert.equal(charUp.status, 201);

  // Without X-Target-Key, state.assets and state.characters remain untouched
  const beforeAttach = await apiJson(`/api/tools/projects/${projectId}`, "GET", sessionToken);
  assert.equal(beforeAttach.status, 200);
  assert.equal(beforeAttach.body.project.state.assets, undefined);
  assert.equal(beforeAttach.body.project.state.characters, undefined);

  // Attach via PUT /storyboard + POST /approve + POST /character-reference using asset_id
  const sb = await apiJson(`/api/desk/v1/projects/${projectId}/storyboard`, "PUT", deskToken, {
    expected_revision: beforeAttach.body.project.state_revision,
    topic: "Split attach",
    assets: [{ id: "asset_0", nameVi: "Đạo cụ", kind: "prop", prompt: "Prop", asset_id: assetUp.body.id }],
    scenes: [{ id: "S01", startPrompt: "Scene 1", videoPrompt: "Video 1", durationSeconds: 5 }],
  });
  assert.equal(sb.status, 200, JSON.stringify(sb.body));
  assert.equal(sb.body.project.state.assets[0].selected.file_path, assetUp.body.file_path);

  const appAsset = await apiJson(`/api/desk/v1/projects/${projectId}/approve`, "POST", deskToken, {
    target_key: "asset_0",
    asset_id: assetUp.body.id,
  });
  assert.equal(appAsset.status, 200);

  const appChar = await apiJson(`/api/desk/v1/projects/${projectId}/character-reference`, "POST", deskToken, {
    asset_id: charUp.body.id,
  });
  assert.equal(appChar.status, 200);

  const afterAttach = await apiJson(`/api/tools/projects/${projectId}`, "GET", sessionToken);
  assert.equal(afterAttach.body.project.state.assets[0].selected.file_path, assetUp.body.file_path);
  assert.equal(afterAttach.body.project.state.characters[0].images[0].file_path, charUp.body.file_path);
  assert.equal(afterAttach.body.project.state.characterImages[0].file_path, charUp.body.file_path);
});

test("7. Pre-fix uploaded data: backfills legacy characterImages when characters[0].images is empty and re-attaches octet-stream PNG assets without re-upload", async () => {
  const { ownerId, sessionToken, deskToken } = createOwnerAndDesk();
  const created = await apiJson(
    "/api/desk/v1/projects",
    "POST",
    deskToken,
    { name: "Pre-fix Legacy Backfill", orchestrator: "desk" },
    { "idempotency-key": "create-prefix-backfill" },
  );
  assert.equal(created.status, 201);
  const projectId = created.body.project.id as string;

  const old1File = saveGatewayFile({
    ownerId,
    uploaderKind: "api",
    threadId: projectId,
    filename: "old1.png",
    mimeType: "image/png",
    buffer: await makePng(100, 10, 10),
  });
  const old2File = saveGatewayFile({
    ownerId,
    uploaderKind: "api",
    threadId: projectId,
    filename: "old2.png",
    mimeType: "image/png",
    buffer: await makePng(10, 100, 10),
  });
  const oddMimeFile = saveGatewayFile({
    ownerId,
    uploaderKind: "api",
    threadId: projectId,
    filename: "odd-mime.png",
    mimeType: "application/octet-stream",
    buffer: await makePng(10, 10, 100),
  });
  // Force mime_type in DB to application/octet-stream (simulating pre-fix binary upload without X-Mime-Type)
  db.prepare("UPDATE relay_files SET mime_type = 'application/octet-stream' WHERE id = ?").run(oddMimeFile.id);

  const old1AssetId = attachDeskAsset(projectId, old1File.id, null, "reference");
  const oddMimeAssetId = attachDeskAsset(projectId, oddMimeFile.id, null, "reference");

  const preFixState = {
    topicInput: "Pre-fix state",
    sceneCount: 1,
    characterPrompt: "Pre-fix hero",
    characterImages: [
      { id: old1AssetId, file_path: old1File.gwPath },
      { id: randomUUID(), file_path: old2File.gwPath },
    ],
    characters: [
      { id: "character_0", nameVi: "Nhân vật #1", prompt: "", images: [] },
    ],
    characterEdges: [
      { id: "char-root-0", from: "character_0", to: "root" },
    ],
    scenes: [
      { id: "S01", plan: { id: "S01", durationSeconds: 5, startPrompt: "S", endPrompt: "E", videoPrompt: "V" }, startFrame: {}, endFrame: {}, video: {} },
    ],
  };
  db.prepare("UPDATE relay_tool_projects SET state_json = ?, state_revision = 5, desk_storyboard_revision = 5 WHERE id = ?")
    .run(JSON.stringify(preFixState), projectId);

  // GET + resolveCharacterGraph expose [old1, old2]
  const loaded = await apiJson(`/api/tools/projects/${projectId}`, "GET", sessionToken);
  assert.equal(loaded.status, 200);
  assert.equal(loaded.body.project.state.characters[0].images.length, 2);
  assert.equal(loaded.body.project.state.characters[0].images[0].file_path, old1File.gwPath);
  assert.equal(loaded.body.project.state.characters[0].images[1].file_path, old2File.gwPath);
  assert.equal(loaded.body.project.state.characters[0].prompt, "Pre-fix hero");
  assert.equal(resolveCharacterGraph(preFixState).characters[0]!.images.length, 2);

  // Re-attaching old1 preserves both [old1, old2] (never wipes old2!)
  const reattachOld1 = await apiJson(`/api/desk/v1/projects/${projectId}/character-reference`, "POST", deskToken, {
    asset_id: old1AssetId,
  });
  assert.equal(reattachOld1.status, 200, JSON.stringify(reattachOld1.body));
  assert.equal(reattachOld1.body.candidates.length, 2);

  // Adding a 3rd image returns 409 character_reference_limit and preserves [old1, old2]
  const thirdBlocked = await apiJson(`/api/desk/v1/projects/${projectId}/character-reference`, "POST", deskToken, {
    asset_id: oddMimeAssetId,
  });
  assert.equal(thirdBlocked.status, 409);
  assert.equal(thirdBlocked.body.error, "character_reference_limit");

  const afterLimit = await apiJson(`/api/tools/projects/${projectId}`, "GET", sessionToken);
  assert.equal(afterLimit.body.project.state.characters[0].images.length, 2);
  assert.equal(afterLimit.body.project.state.characterImages.length, 2);

  // Pre-fix octet-stream PNG asset attaches to asset_0 without re-upload, and to character_0 after clearing 1 slot
  const attachAsset0 = await apiJson(`/api/desk/v1/projects/${projectId}/approve`, "POST", deskToken, {
    target_key: "asset_0",
    asset_id: oddMimeAssetId,
  });
  assert.equal(attachAsset0.status, 200, JSON.stringify(attachAsset0.body));

  const delOld1 = await apiJson(
    `/api/desk/v1/projects/${projectId}/character-reference?asset_id=${old1AssetId}`,
    "DELETE",
    deskToken,
  );
  assert.equal(delOld1.status, 200);
  assert.equal(delOld1.body.candidates.length, 1);

  const attachOddChar = await apiJson(`/api/desk/v1/projects/${projectId}/character-reference`, "POST", deskToken, {
    asset_id: oddMimeAssetId,
  });
  assert.equal(attachOddChar.status, 200, JSON.stringify(attachOddChar.body));
  assert.equal(attachOddChar.body.candidates.length, 2);

  const finalLoaded = await apiJson(`/api/tools/projects/${projectId}`, "GET", sessionToken);
  assert.equal(finalLoaded.body.project.state.assets[0].selected.file_path, oddMimeFile.gwPath);
  assert.equal(finalLoaded.body.project.state.characters[0].images[1].file_path, oddMimeFile.gwPath);
});

test("8. Failed POST /assets with X-Target-Key unlinks newly written disk files while preserving deduplicated committed files", async () => {
  const { ownerId, deskToken } = createOwnerAndDesk();
  const created = await apiJson(
    "/api/desk/v1/projects",
    "POST",
    deskToken,
    { name: "Orphan File Rollback", orchestrator: "desk" },
    { "idempotency-key": "create-orphan-rollback" },
  );
  assert.equal(created.status, 201);
  const projectId = created.body.project.id as string;

  const ownerFilesDir = path.join(getFilesRootDir(), ownerId);
  const listOwnerFiles = () => (fs.existsSync(ownerFilesDir) ? fs.readdirSync(ownerFilesDir).sort() : []);

  // Case A: Failed asset_5 (sparse gap -> 409) with brand-new bytes leaves 0 files in DB & disk
  const filesBeforeA = listOwnerFiles();
  const dbCountBeforeA = (db.prepare("SELECT count(*) AS n FROM relay_files WHERE owner_id = ?").get(ownerId) as { n: number }).n;
  const failSparse = await uploadDeskBinary(projectId, deskToken, await makePng(201, 202, 203), {
    filename: "orphan-sparse.png",
    mime: "image/png",
    targetKey: "asset_5",
    idempotencyKey: "fail-sparse-asset-5",
  });
  assert.equal(failSparse.status, 409);
  assert.deepEqual(listOwnerFiles(), filesBeforeA);
  assert.equal((db.prepare("SELECT count(*) AS n FROM relay_files WHERE owner_id = ?").get(ownerId) as { n: number }).n, dbCountBeforeA);

  // Case B: Fill character_0 to limit (2 images), then 3rd X-Target-Key: character_0 -> 409 leaves 0 new files
  const c1 = await uploadDeskBinary(projectId, deskToken, await makePng(11, 12, 13), {
    filename: "c1.png",
    mime: "image/png",
    targetKey: "character_0",
    idempotencyKey: "fill-c1",
  });
  assert.equal(c1.status, 201);
  const c2 = await uploadDeskBinary(projectId, deskToken, await makePng(21, 22, 23), {
    filename: "c2.png",
    mime: "image/png",
    targetKey: "character_0",
    idempotencyKey: "fill-c2",
  });
  assert.equal(c2.status, 201);

  const filesBeforeB = listOwnerFiles();
  const dbCountBeforeB = (db.prepare("SELECT count(*) AS n FROM relay_files WHERE owner_id = ?").get(ownerId) as { n: number }).n;
  const failLimit = await uploadDeskBinary(projectId, deskToken, await makePng(31, 32, 33), {
    filename: "c3-orphan.png",
    mime: "image/png",
    targetKey: "character_0",
    idempotencyKey: "fail-char-limit-3",
  });
  assert.equal(failLimit.status, 409);
  assert.equal(failLimit.body.error, "character_reference_limit");
  assert.deepEqual(listOwnerFiles(), filesBeforeB);
  assert.equal((db.prepare("SELECT count(*) AS n FROM relay_files WHERE owner_id = ?").get(ownerId) as { n: number }).n, dbCountBeforeB);

  // Case C: Deduplicated rollback (same bytes as c1.png) with X-Target-Key: asset_5 -> 409 MUST NOT delete committed c1.png
  const committedBytes = await makePng(11, 12, 13);
  const failDedup = await uploadDeskBinary(projectId, deskToken, committedBytes, {
    filename: "c1-dup.png",
    mime: "image/png",
    targetKey: "asset_5",
    idempotencyKey: "fail-dedup-rollback",
  });
  assert.equal(failDedup.status, 409);
  assert.deepEqual(listOwnerFiles(), filesBeforeB);
  for (const fname of filesBeforeB) {
    assert.equal(fs.existsSync(path.join(ownerFilesDir, fname)), true);
  }
});
