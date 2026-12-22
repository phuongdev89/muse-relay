import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";
import sharp from "sharp";

const tempDir = mkdtempSync(path.join(tmpdir(), "muse-relay-studio-obj-"));
process.env.RELAY_ENABLE_LEGACY_HELPER = "true";
process.env.RELAY_DB_PATH = path.join(tempDir, "test.db");
process.env.RELAY_OWNER_ID = "";

const { db } = await import("../src/db.js");
const { requireOwnerAuth } = await import("../src/auth.js");
const { mountTools } = await import("../src/tools.js");
const { saveGatewayFile } = await import("../src/files.js");
const { handleResourceThumb } = await import("../src/resources.js");
const { collectEligibleObjectiveTargets } = await import(
  "../../dashboard/src/components/studio/canvasAssets.ts"
);
const {
  clearObjectiveCacheForTests,
  computeTrimmedPromptSha1,
  executeObjectiveDescribeWithSave,
  getCachedObjective,
  invalidateCachedObjective,
  setCachedObjective,
} = await import("../../dashboard/src/components/studio/mediaObjectiveStore.ts");
const { splitAgentBadgeSegments } = await import("../../dashboard/src/lib/mentions.ts");

test.after(() => {
  try {
    db.close();
  } catch {
    // ignore
  }
  rmSync(tempDir, { recursive: true, force: true });
});

function createOwnerAndSession() {
  const ownerId = randomUUID();
  const now = new Date().toISOString();
  const sessionToken = randomBytes(24).toString("base64url");
  const tokenHash = createHash("sha256").update(sessionToken).digest("hex");
  db.prepare(
    "INSERT INTO owner_users (id, email, password_hash, role, created_at, updated_at) VALUES (?, ?, 'unused', 'admin', ?, ?)",
  ).run(ownerId, `owner-${ownerId}@test.local`, now, now);
  db.prepare(
    "INSERT INTO owner_sessions (id, user_id, token_hash, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(
    randomUUID(),
    ownerId,
    tokenHash,
    now,
    new Date(Date.now() + 3600_000).toISOString(),
    now,
  );
  return { ownerId, sessionToken };
}

function seedIngredientsProject(ownerId: string, scenes: Array<{ id: string; startPrompt: string; videoPrompt: string }>) {
  const projectId = randomUUID();
  const now = new Date().toISOString();
  const state = {
    aspectRatio: "16:9",
    scenes: scenes.map((s, idx) => ({
      plan: {
        id: s.id,
        nameVi: `Cảnh ${idx + 1}`,
        role: "body",
        durationSeconds: 5,
        startPrompt: s.startPrompt,
        endPrompt: "",
        videoPrompt: s.videoPrompt,
      },
      startFrame: { prompt: s.startPrompt, candidates: [], selected: null, selectedImages: [] },
      endFrame: { prompt: "", candidates: [], selected: null },
      video: { candidates: [], file_path: null },
    })),
  };
  db.prepare(
    `INSERT INTO relay_tool_projects (id, owner_id, tool_id, name, description, openai_agent_id, muse_recipients_json, state_json, state_revision, orchestrator, created_at, updated_at)
     VALUES (?, ?, 'ingredients', 'Objectives Test', '', '', '[]', ?, 1, 'cinema_manager', ?, ?)`,
  ).run(projectId, ownerId, JSON.stringify(state), now, now);
  return { projectId, state };
}

test("collectEligibleObjectiveTargets collects image and video prompts across scenes and skips empty prompts", () => {
  const targets = collectEligibleObjectiveTargets({
    scenes: [
      {
        plan: {
          id: "S01",
          nameVi: "Cảnh 1",
          role: "hook",
          durationSeconds: 5,
          startPrompt: "  Cat on sofa  ",
          endPrompt: "",
          videoPrompt: "Cat jumps off sofa",
        },
        startFrame: { prompt: "  Cat on sofa  ", candidates: [], selected: null },
        endFrame: { prompt: "", candidates: [], selected: null },
        video: { candidates: [], file_path: null },
      },
      {
        plan: {
          id: "S02",
          nameVi: "Cảnh 2",
          role: "body",
          durationSeconds: 5,
          startPrompt: "",
          endPrompt: "",
          videoPrompt: "Old video prompt",
        },
        startFrame: { prompt: "   ", candidates: [], selected: null },
        endFrame: { prompt: "", candidates: [], selected: null },
        video: { candidates: [], file_path: null, customVideoPrompt: "Custom video prompt" },
      },
    ] as never,
    characters: [],
    characterEdges: [],
    assets: [],
  });

  assert.equal(targets.length, 3);
  assert.deepEqual(
    targets.map((t) => [t.sceneId, t.kind, t.prompt]),
    [
      ["S01", "image", "Cat on sofa"],
      ["S01", "video", "Cat jumps off sofa"],
      ["S02", "video", "Custom video prompt"],
    ],
  );
  assert.equal(targets[0]!.promptSha1, computeTrimmedPromptSha1("Cat on sofa"));
});

test("mediaObjectiveStore invalidates on trimmed SHA-1 change and preserves on whitespace-only change", () => {
  clearObjectiveCacheForTests();
  const sha1 = computeTrimmedPromptSha1("Sunny cafe table");
  setCachedObjective("p1", '["image","start","S01"]', "<p>Cafe</p>", sha1);

  // Whitespace-only change keeps objective
  assert.equal(
    getCachedObjective("p1", '["image","start","S01"]', computeTrimmedPromptSha1("  Sunny cafe table \n")),
    "<p>Cafe</p>",
  );

  // Content change invalidates objective
  assert.equal(
    getCachedObjective("p1", '["image","start","S01"]', computeTrimmedPromptSha1("Rainy street")),
    undefined,
  );

  invalidateCachedObjective("p1", '["image","start","S01"]');
  assert.equal(getCachedObjective("p1", '["image","start","S01"]'), undefined);
});

test("Server prunes stale image/video objectives on SHA-1 change, keeps whitespace-only, backfills legacy null hash, and blocks late stale generation", async () => {
  const { ownerId, sessionToken } = createOwnerAndSession();
  const rec = randomUUID();
  const tokenHash = createHash("sha256").update(`tok-${rec}`).digest("hex");
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO relay_muses (id, owner_id, name, recipient, token_hash, cap_chat, cap_image, cap_video, last_claim_at, created_at)
     VALUES (?, ?, 'ObjMuse', ?, ?, 1, 1, 1, ?, ?)`,
  ).run(randomUUID(), ownerId, rec, tokenHash, now, now);

  const { projectId, state } = seedIngredientsProject(ownerId, [
    { id: "S01", startPrompt: "Initial start prompt", videoPrompt: "Initial video prompt" },
    { id: "S02", startPrompt: "Legacy start prompt", videoPrompt: "Legacy video prompt" },
  ]);
  db.prepare("UPDATE relay_tool_projects SET muse_recipients_json = ? WHERE id = ?").run(
    JSON.stringify([rec]),
    projectId,
  );

  const s1StartKey = JSON.stringify(["image", "start", "S01"]);
  const s1VideoKey = JSON.stringify(["video", "video", "S01"]);
  const s2StartKey = JSON.stringify(["image", "start", "S02"]);

  // Seed S01 with SHA-1 and S02 with legacy NULL hash
  db.prepare(
    "INSERT INTO relay_tool_media_objectives (project_id, media_key, description, prompt_sha1) VALUES (?, ?, ?, ?)",
  ).run(projectId, s1StartKey, "<p>Start S01</p>", computeTrimmedPromptSha1("Initial start prompt"));
  db.prepare(
    "INSERT INTO relay_tool_media_objectives (project_id, media_key, description, prompt_sha1) VALUES (?, ?, ?, ?)",
  ).run(projectId, s1VideoKey, "<p>Video S01</p>", computeTrimmedPromptSha1("Initial video prompt"));
  db.prepare(
    "INSERT INTO relay_tool_media_objectives (project_id, media_key, description, prompt_sha1) VALUES (?, ?, ?, NULL)",
  ).run(projectId, s2StartKey, "<p>Legacy S02</p>");

  const app = express();
  app.use(express.json({ limit: "2mb" }));
  mountTools(app);
  app.post("/api/resources/thumb", requireOwnerAuth, (req, res, next) => {
    void handleResourceThumb(req, res).catch(next);
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. Whitespace-only edit on S01 start + S02 start -> both kept, S02 backfilled with hash
    const nextStateWs = structuredClone(state);
    nextStateWs.scenes[0]!.startFrame.prompt = "  Initial start prompt  ";
    nextStateWs.scenes[1]!.startFrame.prompt = "  Legacy start prompt\n";
    const patchWsRes = await fetch(`${baseUrl}/api/tools/projects/${projectId}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${sessionToken}`,
      },
      body: JSON.stringify({ state: nextStateWs }),
    });
    assert.equal(patchWsRes.status, 200);

    const getS1Start = await fetch(
      `${baseUrl}/api/tools/projects/${projectId}/media-objective?media_key=${encodeURIComponent(s1StartKey)}`,
      { headers: { Authorization: `Bearer ${sessionToken}` } },
    ).then((r) => r.json() as Promise<{ description: string | null }>);
    assert.equal(getS1Start.description, "<p>Start S01</p>");

    const s2Row = db
      .prepare("SELECT description, prompt_sha1 FROM relay_tool_media_objectives WHERE project_id = ? AND media_key = ?")
      .get(projectId, s2StartKey) as { description: string; prompt_sha1: string | null } | undefined;
    assert.equal(s2Row?.description, "<p>Legacy S02</p>");
    assert.equal(s2Row?.prompt_sha1, computeTrimmedPromptSha1("Legacy start prompt"));

    // 2. Content change on S01 start and S01 video -> both deleted and stay deleted on reload
    const nextStateChanged = structuredClone(nextStateWs);
    nextStateChanged.scenes[0]!.startFrame.prompt = "Changed start prompt";
    nextStateChanged.scenes[0]!.video.customVideoPrompt = "Changed video prompt";
    const patchChangedRes = await fetch(`${baseUrl}/api/tools/projects/${projectId}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${sessionToken}`,
      },
      body: JSON.stringify({ state: nextStateChanged }),
    });
    assert.equal(patchChangedRes.status, 200);

    const getAfterStart = await fetch(
      `${baseUrl}/api/tools/projects/${projectId}/media-objective?media_key=${encodeURIComponent(s1StartKey)}`,
      { headers: { Authorization: `Bearer ${sessionToken}` } },
    ).then((r) => r.json() as Promise<{ description: string | null }>);
    assert.equal(getAfterStart.description, null);

    const getAfterVideo = await fetch(
      `${baseUrl}/api/tools/projects/${projectId}/media-objective?media_key=${encodeURIComponent(s1VideoKey)}`,
      { headers: { Authorization: `Bearer ${sessionToken}` } },
    ).then((r) => r.json() as Promise<{ description: string | null }>);
    assert.equal(getAfterVideo.description, null);

    // 3. Late generation result for old prompt must NOT be written back after prompt changed mid-flight
    let releaseFakeLlm!: () => void;
    let fakeLlmCalled!: () => void;
    const fakeLlmCalledPromise = new Promise<void>((r) => { fakeLlmCalled = r; });
    const releaseFakeLlmPromise = new Promise<void>((r) => { releaseFakeLlm = r; });

    const fakeLlmServer = http.createServer(async (_req, res) => {
      fakeLlmCalled();
      await releaseFakeLlmPromise;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({ description: "<p>Stale late response</p>" }),
              },
            },
          ],
        }),
      );
    });
    await new Promise<void>((resolve) => fakeLlmServer.listen(0, "127.0.0.1", resolve));
    const llmPort = (fakeLlmServer.address() as { port: number }).port;
    const llmAgentId = randomUUID();
    db.prepare(
      "INSERT INTO relay_agents_openai (id, owner_id, name, base_url, model, api_key) VALUES (?, ?, 'Director', ?, 'gpt-test', 'sk-test')",
    ).run(llmAgentId, ownerId, `http://127.0.0.1:${llmPort}/v1`);
    db.prepare("UPDATE relay_tool_projects SET openai_agent_id = ?, orchestrator = 'desk' WHERE id = ?").run(
      llmAgentId,
      projectId,
    );

    const postPromise = fetch(`${baseUrl}/api/tools/projects/${projectId}/media-objective`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${sessionToken}`,
      },
      body: JSON.stringify({
        media_key: s1StartKey,
        prompt: "Changed start prompt",
        kind: "image",
        language: "vi",
        has_character_reference: false,
        force: true,
      }),
    });

    await fakeLlmCalledPromise;

    // Change prompt again while generation is still in flight
    const nextStateMidFlight = structuredClone(nextStateChanged);
    nextStateMidFlight.scenes[0]!.startFrame.prompt = "Newest start prompt";
    const patchMidRes = await fetch(`${baseUrl}/api/tools/projects/${projectId}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${sessionToken}`,
      },
      body: JSON.stringify({ state: nextStateMidFlight }),
    });
    assert.equal(patchMidRes.status, 200);

    // Release the late response from fake LLM
    releaseFakeLlm();
    const postRes = await postPromise;
    await new Promise<void>((resolve) => fakeLlmServer.close(() => resolve()));
    assert.equal(postRes.status, 409, await postRes.clone().text());

    const verifyDb = db
      .prepare("SELECT description FROM relay_tool_media_objectives WHERE project_id = ? AND media_key = ?")
      .get(projectId, s1StartKey) as { description: string } | undefined;
    assert.equal(verifyDb, undefined);

    // 4. WebP attachment preview (with image/webp and with missing/octet-stream MIME)
    const webpBuf = await sharp({
      create: { width: 8, height: 8, channels: 3, background: { r: 20, g: 120, b: 220 } },
    })
      .webp()
      .toBuffer();

    const savedWebp = await saveGatewayFile({
      ownerId,
      uploaderKind: "owner",
      filename: "sample.webp",
      mimeType: "image/webp",
      buffer: webpBuf,
    });
    const savedMissingMime = await saveGatewayFile({
      ownerId,
      uploaderKind: "owner",
      filename: "no-mime.webp",
      mimeType: "application/octet-stream",
      buffer: webpBuf,
    });

    const thumbOk = await fetch(`${baseUrl}/api/resources/thumb`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${sessionToken}`,
      },
      body: JSON.stringify({ path: savedWebp.gwPath, variant: "card" }),
    });
    assert.equal(thumbOk.status, 200);
    assert.equal(thumbOk.headers.get("content-type"), "image/webp");

    const thumbFallback = await fetch(`${baseUrl}/api/resources/thumb`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${sessionToken}`,
      },
      body: JSON.stringify({ path: savedMissingMime.gwPath, variant: "card" }),
    });
    assert.equal(thumbFallback.status, 200);
    assert.equal(thumbFallback.headers.get("content-type"), "image/webp");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("Mention badge matcher highlights @Name and @all while preserving regular emails", () => {
  const segs = splitAgentBadgeSegments(
    "Ping @Alice and @all, ignore user@example.com",
    ["Alice", "Bob"],
    { includeAll: true },
  );
  const mentions = segs.filter((s) => s.type === "mention").map((s) => s.text);
  assert.deepEqual(mentions, ["@Alice", "@all"]);
});

test("GET with stale prompt_sha1 from another tab does not delete newer objective, legacy path-keyed NULL hash rows are pruned on prompt change, and END node prompts are tracked", async () => {
  const { ownerId, sessionToken } = createOwnerAndSession();
  const { projectId, state } = seedIngredientsProject(ownerId, [
    { id: "S01", startPrompt: "Tab B new prompt", videoPrompt: "Video prompt" },
    { id: "S02", startPrompt: "Legacy old prompt", videoPrompt: "V2" },
  ]);
  // Add an END frame prompt on S01 to verify END node scope as well
  (state.scenes[0]!.endFrame as { prompt: string }).prompt = "Initial END prompt";
  db.prepare("UPDATE relay_tool_projects SET state_json = ? WHERE id = ?").run(
    JSON.stringify(state),
    projectId,
  );

  const s1StartKey = JSON.stringify(["image", "start", "S01"]);
  const s1EndKey = JSON.stringify(["image", "end", "S01"]);
  const s2StartKey = JSON.stringify(["image", "start", "S02"]);
  const s2LegacyPathKey = JSON.stringify(["image", "start", "S02", "gw://legacy/old.png"]);

  db.prepare(
    "INSERT INTO relay_tool_media_objectives (project_id, media_key, description, prompt_sha1) VALUES (?, ?, ?, ?)",
  ).run(projectId, s1StartKey, "<p>Tab B valid objective</p>", computeTrimmedPromptSha1("Tab B new prompt"));
  db.prepare(
    "INSERT INTO relay_tool_media_objectives (project_id, media_key, description, prompt_sha1) VALUES (?, ?, ?, ?)",
  ).run(projectId, s1EndKey, "<p>END objective</p>", computeTrimmedPromptSha1("Initial END prompt"));
  db.prepare(
    "INSERT INTO relay_tool_media_objectives (project_id, media_key, description, prompt_sha1) VALUES (?, ?, ?, NULL)",
  ).run(projectId, s2LegacyPathKey, "<p>Legacy path objective</p>");

  const app = express();
  app.use(express.json({ limit: "2mb" }));
  mountTools(app);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. Stale tab A sends GET with old prompt_sha1 -> receives null, MUST NOT delete Tab B's valid objective
    const staleSha1 = computeTrimmedPromptSha1("Tab A old prompt");
    const staleGetRes = await fetch(
      `${baseUrl}/api/tools/projects/${projectId}/media-objective?media_key=${encodeURIComponent(s1StartKey)}&prompt_sha1=${staleSha1}`,
      { headers: { Authorization: `Bearer ${sessionToken}` } },
    ).then((r) => r.json() as Promise<{ description: string | null }>);
    assert.equal(staleGetRes.description, null);

    // Tab B's valid objective is still intact
    const validSha1 = computeTrimmedPromptSha1("Tab B new prompt");
    const validGetRes = await fetch(
      `${baseUrl}/api/tools/projects/${projectId}/media-objective?media_key=${encodeURIComponent(s1StartKey)}&prompt_sha1=${validSha1}`,
      { headers: { Authorization: `Bearer ${sessionToken}` } },
    ).then((r) => r.json() as Promise<{ description: string | null }>);
    assert.equal(validGetRes.description, "<p>Tab B valid objective</p>");

    // 2. Change S02 start prompt & S01 end prompt via PATCH -> legacy path-keyed NULL hash row and END row must be pruned
    const nextState = structuredClone(state);
    nextState.scenes[1]!.startFrame.prompt = "New S02 prompt";
    (nextState.scenes[0]!.endFrame as { prompt: string }).prompt = "Changed END prompt";
    const patchRes = await fetch(`${baseUrl}/api/tools/projects/${projectId}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${sessionToken}`,
      },
      body: JSON.stringify({ state: nextState }),
    });
    assert.equal(patchRes.status, 200);

    // Legacy path-keyed row must NOT reappear on GET
    const s2GetRes = await fetch(
      `${baseUrl}/api/tools/projects/${projectId}/media-objective?media_key=${encodeURIComponent(s2StartKey)}`,
      { headers: { Authorization: `Bearer ${sessionToken}` } },
    ).then((r) => r.json() as Promise<{ description: string | null }>);
    assert.equal(s2GetRes.description, null);

    // END row must also be pruned
    const s1EndGetRes = await fetch(
      `${baseUrl}/api/tools/projects/${projectId}/media-objective?media_key=${encodeURIComponent(s1EndKey)}`,
      { headers: { Authorization: `Bearer ${sessionToken}` } },
    ).then((r) => r.json() as Promise<{ description: string | null }>);
    assert.equal(s1EndGetRes.description, null);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("SQLite migration adds prompt_sha1 column to pre-existing relay_tool_media_objectives without data loss", async () => {
  const { default: Database } = await import("better-sqlite3");
  const { initSchema } = await import("../src/db/schema.js");
  const migDbPath = path.join(tempDir, "migration-check.db");
  const migDb = new Database(migDbPath);
  try {
    // Seed legacy schema without prompt_sha1
    migDb.exec(`
      CREATE TABLE owner_users (id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'admin', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE relay_tool_projects (id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, tool_id TEXT NOT NULL, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', openai_agent_id TEXT NOT NULL DEFAULT '', muse_recipients_json TEXT NOT NULL DEFAULT '[]', state_json TEXT NOT NULL DEFAULT '{}', state_revision INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'active', rr_cursors_json TEXT NOT NULL DEFAULT '{}', orchestrator TEXT NOT NULL DEFAULT 'cinema_manager', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE relay_tool_media_objectives (
        project_id TEXT NOT NULL,
        media_key TEXT NOT NULL,
        description TEXT NOT NULL,
        PRIMARY KEY (project_id, media_key)
      );
      INSERT INTO relay_tool_media_objectives (project_id, media_key, description) VALUES ('p-mig', '["image","start","S01"]', '<p>Existing</p>');
    `);

    initSchema(migDb);

    const cols = migDb.prepare("PRAGMA table_info(relay_tool_media_objectives)").all() as Array<{ name: string }>;
    assert.ok(cols.some((c) => c.name === "prompt_sha1"));

    const row = migDb
      .prepare("SELECT description, prompt_sha1 FROM relay_tool_media_objectives WHERE project_id = 'p-mig'")
      .get() as { description: string; prompt_sha1: string | null } | undefined;
    assert.equal(row?.description, "<p>Existing</p>");
    assert.equal(row?.prompt_sha1, null);
  } finally {
    migDb.close();
  }
});

test("POST with stale prompt A after prompt B is saved and has objective returns 409, keeps B's objective, and never calls provider", async () => {
  const { ownerId, sessionToken } = createOwnerAndSession();
  let providerCalled = 0;
  const fakeLlmServer = http.createServer((_req, res) => {
    providerCalled += 1;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ description: "<p>Should not be called</p>" }) } }],
      }),
    );
  });
  await new Promise<void>((resolve) => fakeLlmServer.listen(0, "127.0.0.1", resolve));
  const llmPort = (fakeLlmServer.address() as { port: number }).port;
  const llmAgentId = randomUUID();
  db.prepare(
    "INSERT INTO relay_agents_openai (id, owner_id, name, base_url, model, api_key) VALUES (?, ?, 'Director', ?, 'gpt-test', 'sk-test')",
  ).run(llmAgentId, ownerId, `http://127.0.0.1:${llmPort}/v1`);

  const { projectId } = seedIngredientsProject(ownerId, [
    { id: "S01", startPrompt: "Prompt B", videoPrompt: "Video B" },
  ]);
  db.prepare("UPDATE relay_tool_projects SET openai_agent_id = ?, orchestrator = 'desk' WHERE id = ?").run(
    llmAgentId,
    projectId,
  );

  const s1StartKey = JSON.stringify(["image", "start", "S01"]);
  db.prepare(
    "INSERT INTO relay_tool_media_objectives (project_id, media_key, description, prompt_sha1) VALUES (?, ?, ?, ?)",
  ).run(projectId, s1StartKey, "<p>Objective B</p>", computeTrimmedPromptSha1("Prompt B"));

  const app = express();
  app.use(express.json({ limit: "2mb" }));
  mountTools(app);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // Non-force POST with stale Prompt A from an older tab
    const postNonForce = await fetch(`${baseUrl}/api/tools/projects/${projectId}/media-objective`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${sessionToken}`,
      },
      body: JSON.stringify({
        media_key: s1StartKey,
        prompt: "Prompt A",
        kind: "image",
        language: "vi",
        has_character_reference: false,
      }),
    });
    assert.equal(postNonForce.status, 409);

    // Force POST with stale Prompt A must also reject before touching DB or calling provider
    const postForce = await fetch(`${baseUrl}/api/tools/projects/${projectId}/media-objective`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${sessionToken}`,
      },
      body: JSON.stringify({
        media_key: s1StartKey,
        prompt: "Prompt A",
        kind: "image",
        language: "vi",
        has_character_reference: false,
        force: true,
      }),
    });
    assert.equal(postForce.status, 409);

    assert.equal(providerCalled, 0);
    const row = db
      .prepare("SELECT description, prompt_sha1 FROM relay_tool_media_objectives WHERE project_id = ? AND media_key = ?")
      .get(projectId, s1StartKey) as { description: string; prompt_sha1: string } | undefined;
    assert.equal(row?.description, "<p>Objective B</p>");
    assert.equal(row?.prompt_sha1, computeTrimmedPromptSha1("Prompt B"));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await new Promise<void>((resolve) => fakeLlmServer.close(() => resolve()));
  }
});

test("executeObjectiveDescribeWithSave waits for snapshot save before single or batch POST and aborts POST on save failure", async () => {
  // 1. Single-node gen waits for save before POST
  const events: string[] = [];
  const singleRes = await executeObjectiveDescribeWithSave({
    beforeSave: async () => {
      await new Promise((r) => setTimeout(r, 15));
      events.push("saved");
      return null;
    },
    runPost: async () => {
      events.push("post-single");
      return { description: "<p>OK</p>" };
    },
  });
  assert.equal(singleRes.ok, true);
  assert.deepEqual(events, ["saved", "post-single"]);

  // 2. Batch gen waits for save before dispatching any POST
  const batchEvents: string[] = [];
  const batchGate = await executeObjectiveDescribeWithSave({
    beforeSave: async () => {
      await new Promise((r) => setTimeout(r, 15));
      batchEvents.push("saved-batch");
      return null;
    },
    runPost: async () => {
      batchEvents.push("post-1");
      batchEvents.push("post-2");
      return true;
    },
  });
  assert.equal(batchGate.ok, true);
  assert.deepEqual(batchEvents, ["saved-batch", "post-1", "post-2"]);

  // 3. Save failure prevents POST from firing
  let postCalledOnFail = false;
  const failedRes = await executeObjectiveDescribeWithSave({
    beforeSave: async () => "save_conflict",
    runPost: async () => {
      postCalledOnFail = true;
      return { description: "<p>Never</p>" };
    },
  });
  assert.deepEqual(failedRes, { ok: false, saveError: "save_conflict" });
  assert.equal(postCalledOnFail, false);
});
