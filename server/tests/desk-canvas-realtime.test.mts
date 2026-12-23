import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import express from "express";

import { mergeRefreshedProjectMedia } from "../../dashboard/src/lib/canvasArrange.ts";
import type { CinemaFlowAssetState, CinemaFlowProjectState, CinemaFlowSceneState } from "../../dashboard/src/types.ts";

function mkScene(id: string): CinemaFlowSceneState {
  return {
    plan: {
      id,
      nameVi: id,
      role: "body",
      durationSeconds: 8,
      startPrompt: "sp",
      endPrompt: "ep",
      videoPrompt: "vp",
    },
    startFrame: { prompt: "sp", candidates: [], selected: null },
    endFrame: { prompt: "ep", candidates: [], selected: null },
    video: { file_path: null, candidates: [] },
  };
}

function mkAsset(id: string, nameVi: string, filePath?: string): CinemaFlowAssetState {
  return {
    id,
    nameVi,
    kind: "prop",
    prompt: "p",
    candidates: [],
    selected: filePath ? { id: `sel-${id}`, file_path: filePath, created_at: "" } : null,
  };
}

test("mergeRefreshedProjectMedia: syncs Desk asset add/update/delete while preserving unsaved local edits", () => {
  const savedSnapshot: CinemaFlowProjectState = {
    topicInput: "",
    sceneCount: 1,
    aspectRatio: "9:16",
    genCountPerNode: 1,
    videoAspectRatio: "9:16",
    videoGenCountPerNode: 1,
    defaultVideoDuration: 8,
    autoSequential: false,
    autoReuseImages: false,
    scenes: [mkScene("S01")],
    assets: [
      mkAsset("a0", "Old Name", "gw://a0/v1.png"),
      mkAsset("a2", "To Delete", "gw://a2/v1.png"),
    ],
  };

  // Local has unsaved rename on a1_dirty? Let's test a0 clean (updated by Desk) + a_dirty local unsaved
  const dirtyAsset = mkAsset("a_dirty", "Local Unsaved Name", "gw://dirty/local.png");
  const prevAssets = [
    mkAsset("a0", "Old Name", "gw://a0/v1.png"),
    dirtyAsset,
    mkAsset("a2", "To Delete", "gw://a2/v1.png"),
  ];
  const savedWithDirty: CinemaFlowProjectState = {
    ...savedSnapshot,
    assets: [
      mkAsset("a0", "Old Name", "gw://a0/v1.png"),
      mkAsset("a_dirty", "Server Name", "gw://dirty/server.png"),
      mkAsset("a2", "To Delete", "gw://a2/v1.png"),
    ],
  };

  const serverAssets = [
    mkAsset("a0", "Desk Renamed", "gw://a0/v2.png"),
    mkAsset("a_dirty", "Server Name", "gw://dirty/other.png"),
    mkAsset("a1", "Desk Added", "gw://a1/v1.png"),
  ];

  const merged = mergeRefreshedProjectMedia({
    prevScenes: [mkScene("S01")],
    prevAssets,
    serverScenes: [mkScene("S01")],
    serverAssets,
    lastSavedSnapshotObj: savedWithDirty,
    deletedPaths: new Set(),
  });

  assert.equal(merged.assetsChanged, true);
  assert.deepEqual(
    merged.assets.map((a) => [a.id, a.nameVi, a.selected?.file_path ?? null]),
    [
      ["a0", "Desk Renamed", "gw://a0/v2.png"],
      ["a_dirty", "Local Unsaved Name", "gw://dirty/local.png"],
      ["a1", "Desk Added", "gw://a1/v1.png"],
    ],
  );
});

test("mergeRefreshedProjectMedia: keeps locally deselected frame/asset/video null on Desk refresh", () => {
  const savedScene = mkScene("S01");
  savedScene.startFrame.selected = { id: "sf-1", file_path: "gw://sf/1.png", created_at: "" };
  savedScene.video.file_path = "gw://vid/1.mp4";

  const localScene = mkScene("S01");
  localScene.startFrame.selected = null; // user deselected locally, not yet saved
  localScene.video.file_path = null; // user cleared video locally, not yet saved

  const serverScene = mkScene("S01");
  serverScene.startFrame.selected = { id: "sf-1", file_path: "gw://sf/1.png", created_at: "" };
  serverScene.video.file_path = "gw://vid/1.mp4";

  const savedSnapshot: CinemaFlowProjectState = {
    topicInput: "",
    sceneCount: 1,
    aspectRatio: "9:16",
    genCountPerNode: 1,
    videoAspectRatio: "9:16",
    videoGenCountPerNode: 1,
    defaultVideoDuration: 8,
    autoSequential: false,
    autoReuseImages: false,
    scenes: [savedScene],
    assets: [mkAsset("a0", "Asset 0", "gw://a0/1.png")],
  };

  const localDeselectedAsset = mkAsset("a0", "Asset 0"); // selected: null locally

  const merged = mergeRefreshedProjectMedia({
    prevScenes: [localScene],
    prevAssets: [localDeselectedAsset],
    serverScenes: [serverScene],
    serverAssets: [mkAsset("a0", "Asset 0", "gw://a0/1.png")],
    lastSavedSnapshotObj: savedSnapshot,
    deletedPaths: new Set(),
  });

  assert.equal(merged.scenes[0]!.startFrame.selected, null);
  assert.equal(merged.scenes[0]!.video.file_path, null);
  assert.equal(merged.assets[0]!.selected, null);
});

test("Desk API asset-node write emits project SSE update and isolates other projects", async () => {
  const temp = mkdtempSync(join(tmpdir(), "relay-desk-rt-"));
  const ownerId = "11111111-1111-4111-8111-111111111111";
  const projectId = "33333333-3333-4333-8333-333333333333";
  const otherProjectId = "44444444-4444-4444-8444-444444444444";

  Object.assign(process.env, {
    RELAY_DB_PATH: join(temp, "relay.db"),
    RELAY_SIGNING_SECRET: "isolated-desk-rt-secret",
    RELAY_OWNER_ID: ownerId,
    RELAY_ENABLE_LEGACY_HELPER: "false",
    OWNER_EMAIL: "desk-rt@example.test",
    OWNER_PASSWORD: "test-password",
    OWNER_PASSWORD_HASH: "",
    MUSE_DESK_TOKEN: "desk-rt-token",
  });

  const { db, closeDb } = await import("../src/db.js");
  const { sha256Hex } = await import("../src/apikeys.js");
  const { bootstrapOwnerUser, mountAuth } = await import("../src/auth.js");
  const {
    handleDeskError,
    requireDeskCredential,
    requireDeskProject,
  } = await import("../src/deskAuth.js");
  const { mountDeskStudio } = await import("../src/deskStudio.js");
  const { mountTools } = await import("../src/tools.js");

  let appServer: ReturnType<express.Express["listen"]> | undefined;
  const sseAbort = new AbortController();

  try {
    await bootstrapOwnerUser();
    const now = new Date().toISOString();
    const initialState = {
      scenes: [mkScene("S01")],
      assets: [],
    };
    db.prepare(
      `INSERT INTO relay_tool_projects (id, owner_id, tool_id, name, description, openai_agent_id, muse_recipients_json, m4a_account_ids_json, state_json, orchestrator, created_at, updated_at)
       VALUES (?, ?, 'cinemaflow', 'Desk RT', '', '', '[]', '[]', ?, 'desk', ?, ?)`,
    ).run(projectId, ownerId, JSON.stringify(initialState), now, now);
    db.prepare(
      `INSERT INTO relay_tool_projects (id, owner_id, tool_id, name, description, openai_agent_id, muse_recipients_json, m4a_account_ids_json, state_json, orchestrator, created_at, updated_at)
       VALUES (?, ?, 'cinemaflow', 'Other Desk RT', '', '', '[]', '[]', ?, 'desk', ?, ?)`,
    ).run(otherProjectId, ownerId, JSON.stringify(initialState), now, now);

    const credId = "22222222-2222-4222-8222-222222222222";
    const deskToken = `sk-desk-${"A".repeat(43)}`;
    db.prepare(
      `INSERT INTO relay_desk_credentials (id, owner_id, issued_by, name, token_hash, token_secret, can_create_projects, created_at)
       VALUES (?, ?, ?, 'desk-rt', ?, ?, 1, ?)`,
    ).run(credId, ownerId, ownerId, sha256Hex(deskToken), deskToken, now);
    db.prepare(
      `INSERT INTO relay_desk_project_grants (credential_id, project_id, scope) VALUES (?, ?, 'write')`,
    ).run(credId, projectId);
    db.prepare(
      `INSERT INTO relay_desk_project_grants (credential_id, project_id, scope) VALUES (?, ?, 'write')`,
    ).run(credId, otherProjectId);

    const app = express();
    app.use(express.json());
    mountAuth(app);
    mountTools(app);
    const deskRouter = express.Router();
    deskRouter.use(requireDeskCredential);
    deskRouter.use("/projects/:id", requireDeskProject);
    mountDeskStudio(deskRouter);
    deskRouter.use(handleDeskError);
    app.use("/api/desk/v1", deskRouter);
    appServer = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => appServer!.once("listening", resolve));
    const appAddress = appServer.address();
    assert.ok(appAddress && typeof appAddress !== "string");
    const baseUrl = `http://127.0.0.1:${appAddress.port}`;

    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "desk-rt@example.test", password: "test-password" }),
    });
    assert.equal(loginRes.status, 200);
    const { token: ownerToken } = (await loginRes.json()) as { token: string };

    const sseRes = await fetch(`${baseUrl}/api/tools/projects/${projectId}/events`, {
      headers: { Authorization: `Bearer ${ownerToken}`, Accept: "text/event-stream" },
      signal: sseAbort.signal,
    });
    assert.equal(sseRes.status, 200);
    assert.ok(sseRes.body);

    const receivedUpdates: Array<{ project_id: string }> = [];
    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    let sseBuf = "";
    const pump = (async () => {
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          sseBuf += decoder.decode(value, { stream: true });
          const frames = sseBuf.split("\n\n");
          sseBuf = frames.pop() ?? "";
          for (const frame of frames) {
            if (frame.includes("event: update")) {
              const dataLine = frame.split("\n").find((l) => l.startsWith("data: "));
              if (dataLine) {
                receivedUpdates.push(JSON.parse(dataLine.slice(6)) as { project_id: string });
              }
            }
          }
        }
      } catch {
        // aborted
      }
    })();

    const deskHeaders = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${deskToken}`,
    };

    // 1) Create asset node on projectId -> emits update
    const createRes = await fetch(`${baseUrl}/api/desk/v1/projects/${projectId}/asset-nodes`, {
      method: "POST",
      headers: { ...deskHeaders, "Idempotency-Key": "idem-rt-create-1" },
      body: JSON.stringify({ name: "Lantern", kind: "prop", prompt: "glowing lantern" }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as { asset_node: { id: string } };

    // 2) Patch asset node on projectId -> emits update
    const patchRes = await fetch(`${baseUrl}/api/desk/v1/projects/${projectId}/asset-nodes/${created.asset_node.id}`, {
      method: "PATCH",
      headers: deskHeaders,
      body: JSON.stringify({ name: "Golden Lantern" }),
    });
    assert.equal(patchRes.status, 200);

    // 3) Create asset node on otherProjectId -> must NOT emit on projectId's SSE stream
    const otherCreate = await fetch(`${baseUrl}/api/desk/v1/projects/${otherProjectId}/asset-nodes`, {
      method: "POST",
      headers: { ...deskHeaders, "Idempotency-Key": "idem-rt-create-2" },
      body: JSON.stringify({ name: "Other Asset", kind: "prop", prompt: "other" }),
    });
    assert.equal(otherCreate.status, 201);

    const deadline = Date.now() + 3000;
    while (receivedUpdates.length < 2 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.ok(receivedUpdates.length >= 2, "should receive SSE updates for projectId");
    assert.ok(receivedUpdates.every((ev) => ev.project_id === projectId));

    sseAbort.abort();
    await pump;
  } finally {
    sseAbort.abort();
    appServer?.closeAllConnections?.();
    await new Promise<void>((resolve) => (appServer ? appServer.close(() => resolve()) : resolve()));
    closeDb();
    rmSync(temp, { recursive: true, force: true });
  }
});
