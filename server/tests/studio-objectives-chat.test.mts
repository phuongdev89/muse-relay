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
