import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";
import sharp from "sharp";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-char-scope-"));
process.env.RELAY_ENABLE_LEGACY_HELPER = "true";
process.env.RELAY_DB_PATH = path.join(tmpDir, "test-relay.db");
process.env.RELAY_SIGNING_SECRET = "char-scope-test-secret";
process.env.FREEZE_SUBMIT = "false";

const { db } = await import("../src/db.js");
const { sha256Hex } = await import("../src/relay/crypto.js");
const { saveGatewayFile } = await import("../src/files.js");
const { attachDeskAsset } = await import("../src/deskAssetStore.js");
const {
  buildScopedReconcilePlan,
  resolveCharacterGraph,
  resolveCharacterRefsForTarget,
} = await import("../src/characterScope.js");
const {
  hydrateCharactersAndEdges,
  nextCharacterId,
  resolveCharacterRefPathsForTarget: resolveFrontendCharacterRefPaths,
  syncLegacyCharacterFields,
} = await import("../../dashboard/src/components/studio/canvasCharacters.ts");
const {
  handleDeskError,
  requireDeskCredential,
  requireDeskProject,
  requireDeskProjectCreate,
} = await import("../src/deskAuth.js");
const { mountDeskStudio } = await import("../src/deskStudio.js");
const { mountTools } = await import("../src/tools.js");
const {
  configureCinemaManager,
  resetCinemaManagerProgress,
  runCinemaManager,
  stopCinemaManagers,
  waitForIdleCinemaManagersForTest,
} = await import("../src/cinemaManager.js");

const VALID_2X2_PNG = await sharp({
  create: { width: 2, height: 2, channels: 3, background: { r: 10, g: 200, b: 30 } },
})
  .png()
  .toBuffer();

const app = express();
app.use(express.json({ limit: "2mb" }));
mountTools(app);

const deskRouter = express.Router();
deskRouter.use(requireDeskCredential);
deskRouter.post("/projects", requireDeskProjectCreate);
deskRouter.use("/projects/:id", requireDeskProject);
mountDeskStudio(deskRouter);
deskRouter.use(handleDeskError);
app.use("/api/desk/v1", deskRouter);

const server = http.createServer(app);
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = (server.address() as { port: number }).port;
const baseUrl = `http://127.0.0.1:${port}`;

let openAiImageCalls = 0;
const imageUpstream = http.createServer(async (req, res) => {
  for await (const chunk of req) void chunk;
  openAiImageCalls += 1;
  res.writeHead(200, { "content-type": "application/json" });
  res.end(
    JSON.stringify({
      data: [{ b64_json: VALID_2X2_PNG.toString("base64") }],
    }),
  );
});
await new Promise<void>((resolve) => imageUpstream.listen(0, "127.0.0.1", resolve));
const imageUpstreamPort = (imageUpstream.address() as { port: number }).port;

let qaUpstreamShouldApprove = true;
const qaUpstream = http.createServer(async (req, res) => {
  for await (const chunk of req) void chunk;
  res.writeHead(200, { "content-type": "application/json" });
  res.end(
    JSON.stringify({
      choices: [
        {
          message: {
            content: JSON.stringify({
              approved: qaUpstreamShouldApprove,
              score: 95,
              reason: "ok",
            }),
          },
        },
      ],
    }),
  );
});
await new Promise<void>((resolve) => qaUpstream.listen(0, "127.0.0.1", resolve));
const qaUpstreamPort = (qaUpstream.address() as { port: number }).port;

test.after(async () => {
  stopCinemaManagers();
  await waitForIdleCinemaManagersForTest();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await new Promise<void>((resolve) => imageUpstream.close(() => resolve()));
  await new Promise<void>((resolve) => qaUpstream.close(() => resolve()));
  try {
    db.close();
  } catch {
    // Ignore close errors.
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function createTestOwner() {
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

  return { ownerId, sessionToken, deskToken };
}

let nextImgColor = 1;
async function createGatewayImage(ownerId: string, label: string) {
  const n = nextImgColor++;
  const pngBuffer = await sharp({
    create: {
      width: 2,
      height: 2,
      channels: 3,
      background: { r: n % 256, g: (n * 37) % 256, b: (n * 73) % 256 },
    },
  })
    .png()
    .toBuffer();
  const saved = saveGatewayFile({
    ownerId,
    uploaderKind: "owner",
    threadId: null,
    filename: `${label}.png`,
    mimeType: "image/png",
    buffer: pngBuffer,
  });
  return { id: saved.id, gwPath: saved.gwPath };
}

function seedUsageReport(ownerId: string, recipient: string, freePercent = 100) {
  const msgId = randomUUID();
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO relay_messages (id, owner_id, recipient, action, params, status, nonce, expires_at, expires_at_unix, signature, created_at)
     VALUES (?, ?, ?, 'command', '{"command":"usage"}', 'done', ?, ?, ?, '', ?)`,
  ).run(msgId, ownerId, recipient, randomUUID(), now, Math.floor(Date.now() / 1000) + 300, now);
  db.prepare(
    `INSERT INTO relay_results (id, message_id, owner_id, status, output, created_at)
     VALUES (?, ?, ?, 'done', ?, ?)`,
  ).run(randomUUID(), msgId, ownerId, JSON.stringify({ weekly_remaining_percent: freePercent }), now);
}

function createLiveMuse(
  ownerId: string,
  opts: { name: string; capImage?: boolean; capVideo?: boolean; capChat?: boolean; email?: string },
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
    opts.email ?? `${opts.name.toLowerCase()}@corp.invalid`,
    createHash("sha256").update(token).digest("hex"),
    opts.capChat ? 1 : 0,
    opts.capImage === false ? 0 : 1,
    opts.capVideo ? 1 : 0,
    now,
    now,
  );
  return { recipient, token };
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

test("1. Legacy Canvas hydration (characterImages + characterPrompt -> character_0 -> root) and reload", async () => {
  const { ownerId, sessionToken } = createTestOwner();
  const img1 = await createGatewayImage(ownerId, "legacy-1");
  const img2 = await createGatewayImage(ownerId, "legacy-2");

  const legacyState = {
    topicInput: "Legacy topic",
    sceneCount: 2,
    aspectRatio: "9:16",
    genCountPerNode: 1,
    characterPrompt: "Hero in red jacket",
    characterImages: [
      { id: "c1", file_path: img1.gwPath },
      { id: "c2", file_path: img2.gwPath },
    ],
    scenes: [
      {
        id: "s0",
        plan: { id: "s0", durationSeconds: 5, startPrompt: "S0 start", videoPrompt: "S0 vid" },
        startFrame: { prompt: "S0 start", candidates: [] },
        endFrame: { prompt: "S0 end", candidates: [] },
        video: { candidates: [] },
      },
      {
        id: "s1",
        plan: { id: "s1", durationSeconds: 5, startPrompt: "S1 start", videoPrompt: "S1 vid" },
        startFrame: { prompt: "S1 start", candidates: [] },
        endFrame: { prompt: "S1 end", candidates: [] },
        video: { candidates: [] },
      },
    ],
  };

  const backendGraph = resolveCharacterGraph(legacyState);
  assert.equal(backendGraph.legacyHydrated, true);
  assert.equal(backendGraph.characters.length, 1);
  assert.equal(backendGraph.characters[0]!.id, "0");
  assert.deepEqual(backendGraph.edges, [
    { id: "char-edge-default", from: "character_0", to: "root" },
  ]);
  assert.deepEqual(resolveCharacterRefsForTarget(legacyState, "start_0"), [
    img1.gwPath,
    img2.gwPath,
  ]);
  assert.deepEqual(resolveCharacterRefsForTarget(legacyState, "video_1"), [
    img1.gwPath,
    img2.gwPath,
  ]);

  const frontendHydrated = hydrateCharactersAndEdges(legacyState);
  assert.equal(frontendHydrated.characters.length, 1);
  assert.equal(frontendHydrated.characters[0]!.id, "character_0");
  assert.equal(frontendHydrated.characters[0]!.prompt, "Hero in red jacket");
  assert.deepEqual(frontendHydrated.characterEdges, [
    { id: "char-root-0", from: "character_0", to: "root" },
  ]);

  // Save via project API and reload -> stays intact
  const legacyMuse = createLiveMuse(ownerId, { name: "LegacyMuse", capImage: true });
  const chatAgentId = randomUUID();
  db.prepare(
    `INSERT INTO relay_agents_openai (id, owner_id, name, base_url, model, api_key, modality, created_at)
     VALUES (?, ?, 'LegacyChat', ?, 'gpt-4o', 'k', 'chat', ?)`,
  ).run(chatAgentId, ownerId, `http://127.0.0.1:${qaUpstreamPort}`, new Date().toISOString());

  const created = await apiJson("/api/tools/projects", "POST", sessionToken, {
    tool_id: "cinemaflow",
    name: `Legacy Reload ${randomUUID()}`,
    openai_agent_id: chatAgentId,
    muse_recipients: [legacyMuse.recipient],
  });
  assert.equal(created.status, 201);
  const projectId = created.body.project.id as string;

  const patched = await apiJson(`/api/tools/projects/${projectId}`, "PATCH", sessionToken, {
    state: legacyState,
    base_state_revision: created.body.project.state_revision,
  });
  assert.equal(patched.status, 200);

  const reloaded = await apiJson(`/api/tools/projects/${projectId}`, "GET", sessionToken);
  assert.equal(reloaded.status, 200);
  const reloadedFront = hydrateCharactersAndEdges(reloaded.body.project.state);
  assert.equal(reloadedFront.characters.length, 1);
  assert.equal(reloadedFront.characters[0]!.id, "character_0");
  assert.deepEqual(reloadedFront.characterEdges, [
    { id: "char-root-0", from: "character_0", to: "root" },
  ]);
  assert.deepEqual(resolveCharacterRefsForTarget(reloaded.body.project.state, "end_1"), [
    img1.gwPath,
    img2.gwPath,
  ]);
});

test("2. Unlimited (>4) character nodes added, saved, LLM-generated, and reloaded cleanly", async () => {
  const { ownerId, sessionToken } = createTestOwner();
  const chatAgentId = randomUUID();
  const agentId = randomUUID();
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO relay_agents_openai (id, owner_id, name, base_url, model, api_key, modality, created_at)
     VALUES (?, ?, 'ChatLead', ?, 'gpt-4o', 'k', 'chat', ?)`,
  ).run(chatAgentId, ownerId, `http://127.0.0.1:${qaUpstreamPort}`, now);
  db.prepare(
    `INSERT INTO relay_agents_openai (id, owner_id, name, base_url, model, api_key, modality, image_config_json, created_at)
     VALUES (?, ?, 'CharGen', ?, 'gpt-image-1', 'k', 'image', ?, ?)`,
  ).run(
    agentId,
    ownerId,
    `http://127.0.0.1:${imageUpstreamPort}`,
    JSON.stringify({ max_input_images: 4, supports_edits: true }),
    now,
  );

  const muse2 = createLiveMuse(ownerId, { name: "CharGenMuse", capImage: true });
  const created = await apiJson("/api/tools/projects", "POST", sessionToken, {
    tool_id: "cinemaflow",
    name: `Six Characters ${randomUUID()}`,
    openai_agent_id: chatAgentId,
    muse_recipients: [muse2.recipient],
  });
  assert.equal(created.status, 201);
  const projectId = created.body.project.id as string;

  const characters = await Promise.all(
    Array.from({ length: 6 }, async (_, i) => {
      const img = await createGatewayImage(ownerId, `char-${i}`);
      return {
        id: `character_${i}`,
        nameVi: `Nhân vật #${i + 1}`,
        prompt: `Character ${i} appearance`,
        images: [{ id: `img_${i}`, file_path: img.gwPath }],
      };
    }),
  );
  assert.equal(nextCharacterId(characters), "character_6");

  const characterEdges = [
    { id: "e0", from: "character_0", to: "root" },
    { id: "e1", from: "character_1", to: "branch_0" },
    { id: "e2", from: "character_2", to: "start_0" },
    { id: "e3", from: "character_3", to: "end_1" },
    { id: "e4", from: "character_4", to: "video_1" },
    { id: "e5", from: "character_5", to: "asset_0" },
  ];

  const scenes = [0, 1].map((idx) => ({
    id: `scene-${idx}`,
    plan: { id: `scene-${idx}`, durationSeconds: 5, startPrompt: `S${idx}`, videoPrompt: `V${idx}` },
    startFrame: { prompt: `S${idx}`, candidates: [] },
    endFrame: { prompt: `E${idx}`, candidates: [] },
    video: { candidates: [] },
  }));
  const assets = [{ id: "asset-0", nameVi: "Prop 0", kind: "prop", prompt: "Prop", usesCharacterRef: false }];

  const saveRes = await apiJson(`/api/tools/projects/${projectId}`, "PATCH", sessionToken, {
    state: {
      topicInput: "Six chars",
      sceneCount: 2,
      characters,
      characterEdges,
      scenes,
      assets,
      imageAgentId: agentId,
    },
    base_state_revision: created.body.project.state_revision,
  });
  assert.equal(saveRes.status, 200);

  // Generate an image on character_4 via LLM endpoint; ID & edges must stay intact after reload
  const genChar4 = await apiJson(
    `/api/tools/projects/${projectId}/nodes/generate-llm-image`,
    "POST",
    sessionToken,
    { node_key: "character_4", agent_id: agentId, prompt: "Character 4 portrait" },
  );
  assert.equal(genChar4.status, 200, JSON.stringify(genChar4.body));
  assert.equal(genChar4.body.candidates.length, 2);

  const reloaded = await apiJson(`/api/tools/projects/${projectId}`, "GET", sessionToken);
  assert.equal(reloaded.status, 200);
  const srvChars = reloaded.body.project.state.characters as Array<{ id: string; images: unknown[] }>;
  assert.equal(srvChars.length, 6);
  assert.deepEqual(
    srvChars.map((c) => c.id),
    ["character_0", "character_1", "character_2", "character_3", "character_4", "character_5"],
  );
  assert.equal(srvChars[4]!.images.length, 2);

  const hydrated = hydrateCharactersAndEdges(reloaded.body.project.state, {
    sceneCount: 2,
    assetCount: 1,
  });
  assert.equal(hydrated.characters.length, 6);
  assert.equal(hydrated.characterEdges.length, 6);
  assert.ok(hydrated.characterEdges.some((e) => e.from === "character_4" && e.to === "video_1"));
});

test("3. root / branch_i / start_i / end_i / video_i / asset_k scoping, overlap merge + deduplication", async () => {
  const { ownerId } = createTestOwner();
  const imgShared = (await createGatewayImage(ownerId, "shared")).gwPath;
  const imgRootOnly = (await createGatewayImage(ownerId, "root-only")).gwPath;
  const imgBranch0 = (await createGatewayImage(ownerId, "branch-0")).gwPath;
  const imgStart0 = (await createGatewayImage(ownerId, "start-0")).gwPath;
  const imgEnd0 = (await createGatewayImage(ownerId, "end-0")).gwPath;
  const imgVideo0 = (await createGatewayImage(ownerId, "video-0")).gwPath;
  const imgAsset1 = (await createGatewayImage(ownerId, "asset-1")).gwPath;

  const characters = [
    { id: "character_0", nameVi: "C0", prompt: "C0", images: [{ id: "a", file_path: imgRootOnly }, { id: "b", file_path: imgShared }] },
    { id: "character_1", nameVi: "C1", prompt: "C1", images: [{ id: "c", file_path: imgShared }, { id: "d", file_path: imgBranch0 }] },
    { id: "character_2", nameVi: "C2", prompt: "C2", images: [{ id: "e", file_path: imgStart0 }] },
    { id: "character_3", nameVi: "C3", prompt: "C3", images: [{ id: "f", file_path: imgEnd0 }] },
    { id: "character_4", nameVi: "C4", prompt: "C4", images: [{ id: "g", file_path: imgVideo0 }] },
    { id: "character_5", nameVi: "C5", prompt: "C5", images: [{ id: "h", file_path: imgAsset1 }] },
  ];
  const characterEdges = [
    { id: "e-root", from: "character_0", to: "root" },
    { id: "e-b0", from: "character_1", to: "branch_0" },
    { id: "e-s0", from: "character_2", to: "start_0" },
    { id: "e-e0", from: "character_3", to: "end_0" },
    { id: "e-v0", from: "character_4", to: "video_0" },
    { id: "e-a1", from: "character_5", to: "asset_1" },
  ];
  const assets = [
    { id: "a0", nameVi: "A0", kind: "character", prompt: "A0", usesCharacterRef: true },
    { id: "a1", nameVi: "A1", kind: "prop", prompt: "A1", usesCharacterRef: false },
    { id: "a2", nameVi: "A2", kind: "prop", prompt: "A2", usesCharacterRef: false },
  ];
  const state = { characters, characterEdges, assets, scenes: [{}, {}] };

  // start_0 gets root (imgRootOnly, imgShared) + branch_0 (dedup imgShared -> imgBranch0) + start_0 (imgStart0)
  const expectedStart0 = [imgRootOnly, imgShared, imgBranch0, imgStart0];
  assert.deepEqual(resolveCharacterRefsForTarget(state, "start_0"), expectedStart0);
  assert.deepEqual(resolveFrontendCharacterRefPaths(characters, characterEdges, "start_0", assets), expectedStart0);

  // end_0 gets root + branch_0 + end_0 (no start_0)
  const expectedEnd0 = [imgRootOnly, imgShared, imgBranch0, imgEnd0];
  assert.deepEqual(resolveCharacterRefsForTarget(state, "end_0"), expectedEnd0);
  assert.deepEqual(resolveFrontendCharacterRefPaths(characters, characterEdges, "end_0", assets), expectedEnd0);

  // video_0 gets root + branch_0 + video_0
  const expectedVideo0 = [imgRootOnly, imgShared, imgBranch0, imgVideo0];
  assert.deepEqual(resolveCharacterRefsForTarget(state, "video_0"), expectedVideo0);
  assert.deepEqual(resolveFrontendCharacterRefPaths(characters, characterEdges, "video_0", assets), expectedVideo0);

  // Scene 1 gets ONLY root
  assert.deepEqual(resolveCharacterRefsForTarget(state, "start_1"), [imgRootOnly, imgShared]);
  assert.deepEqual(resolveCharacterRefsForTarget(state, "video_1"), [imgRootOnly, imgShared]);

  // asset_0 (usesCharacterRef: true) gets root; asset_1 (usesCharacterRef: false + direct edge) gets ONLY asset_1; asset_2 gets []
  assert.deepEqual(resolveCharacterRefsForTarget(state, "asset_0"), [imgRootOnly, imgShared]);
  assert.deepEqual(resolveCharacterRefsForTarget(state, "asset_1"), [imgAsset1]);
  assert.deepEqual(resolveCharacterRefsForTarget(state, "asset_2"), []);
  assert.deepEqual(resolveFrontendCharacterRefPaths(characters, characterEdges, "asset_0", assets), [imgRootOnly, imgShared]);
  assert.deepEqual(resolveFrontendCharacterRefPaths(characters, characterEdges, "asset_1", assets), [imgAsset1]);
  assert.deepEqual(resolveFrontendCharacterRefPaths(characters, characterEdges, "asset_2", assets), []);
});

test("4. Deleting character_0 -> root persists across save + reload and leaves only remaining edges", async () => {
  const { ownerId, sessionToken } = createTestOwner();
  const img0 = (await createGatewayImage(ownerId, "c0")).gwPath;
  const img1 = (await createGatewayImage(ownerId, "c1")).gwPath;

  const chatAgentId = randomUUID();
  db.prepare(
    `INSERT INTO relay_agents_openai (id, owner_id, name, base_url, model, api_key, modality, created_at)
     VALUES (?, ?, 'DeleteChat', ?, 'gpt-4o', 'k', 'chat', ?)`,
  ).run(chatAgentId, ownerId, `http://127.0.0.1:${qaUpstreamPort}`, new Date().toISOString());

  const delMuse = createLiveMuse(ownerId, { name: "DelRootMuse", capImage: true });
  const created = await apiJson("/api/tools/projects", "POST", sessionToken, {
    tool_id: "cinemaflow",
    name: `Delete Root Edge ${randomUUID()}`,
    openai_agent_id: chatAgentId,
    muse_recipients: [delMuse.recipient],
  });
  assert.equal(created.status, 201);
  const projectId = created.body.project.id as string;

  const initialChars = [
    { id: "character_0", nameVi: "C0", prompt: "Root hero", images: [{ id: "i0", file_path: img0 }] },
    { id: "character_1", nameVi: "C1", prompt: "Scene1 guest", images: [{ id: "i1", file_path: img1 }] },
  ];
  const initialEdges = [
    { id: "edge-root", from: "character_0", to: "root" },
    { id: "edge-b1", from: "character_1", to: "branch_1" },
  ];
  const scenes = [
    { id: "s0", plan: { id: "s0", durationSeconds: 5, startPrompt: "S0", videoPrompt: "V0" }, startFrame: { prompt: "S0" }, video: {} },
    { id: "s1", plan: { id: "s1", durationSeconds: 5, startPrompt: "S1", videoPrompt: "V1" }, startFrame: { prompt: "S1" }, video: {} },
  ];

  const firstSave = await apiJson(`/api/tools/projects/${projectId}`, "PATCH", sessionToken, {
    state: {
      ...syncLegacyCharacterFields(initialChars, initialEdges),
      characters: initialChars,
      characterEdges: initialEdges,
      scenes,
    },
    base_state_revision: created.body.project.state_revision,
  });
  assert.equal(firstSave.status, 200);

  // Now delete character_0 -> root edge, leaving ONLY character_1 -> branch_1
  const remainingEdges = initialEdges.filter((e) => e.id !== "edge-root");
  const afterDeleteLegacy = syncLegacyCharacterFields(initialChars, remainingEdges);
  assert.equal(afterDeleteLegacy.characterPrompt, "");
  assert.deepEqual(afterDeleteLegacy.characterImages, []);

  const secondSave = await apiJson(`/api/tools/projects/${projectId}`, "PATCH", sessionToken, {
    state: {
      ...afterDeleteLegacy,
      characters: initialChars,
      characterEdges: remainingEdges,
      scenes,
    },
    base_state_revision: firstSave.body.project.state_revision,
  });
  assert.equal(secondSave.status, 200);

  const reloaded = await apiJson(`/api/tools/projects/${projectId}`, "GET", sessionToken);
  assert.equal(reloaded.status, 200);

  const reloadedFront = hydrateCharactersAndEdges(reloaded.body.project.state, { sceneCount: 2 });
  assert.deepEqual(reloadedFront.characterEdges, [{ id: "edge-b1", from: "character_1", to: "branch_1" }]);
  assert.deepEqual(resolveCharacterRefsForTarget(reloaded.body.project.state, "root"), []);
  assert.deepEqual(resolveCharacterRefsForTarget(reloaded.body.project.state, "start_0"), []);
  assert.deepEqual(resolveCharacterRefsForTarget(reloaded.body.project.state, "start_1"), [img1]);
  assert.deepEqual(buildScopedReconcilePlan(reloaded.body.project.state).allRefs, [img1]);
});

test("5a. Dispatch ref limits: cinemaManager buildNodeRefs rejects image > 4 and video > 5 without silent drop", async () => {
  const { ownerId, sessionToken } = createTestOwner();
  const qaAgentId = randomUUID();
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO relay_agents_openai (id, owner_id, name, base_url, model, api_key, modality, created_at)
     VALUES (?, ?, 'QA', ?, 'gpt-4o', 'k', 'chat', ?)`,
  ).run(qaAgentId, ownerId, `http://127.0.0.1:${qaUpstreamPort}`, now);
  const worker = createLiveMuse(ownerId, { name: "CMWorker", capImage: true, capVideo: true });
  seedUsageReport(ownerId, worker.recipient, 100);

  // Case A: image node start_0 receives 5 scoped character refs -> must pause with error, 0 relay_messages created
  const p5Img = await apiJson("/api/tools/projects", "POST", sessionToken, {
    tool_id: "cinemaflow",
    name: `CM Img Limit ${randomUUID()}`,
    openai_agent_id: qaAgentId,
    muse_recipients: [worker.recipient],
  });
  assert.equal(p5Img.status, 201);
  const pidImg = p5Img.body.project.id as string;
  const imgPaths = await Promise.all(
    Array.from({ length: 5 }, async (_, i) => (await createGatewayImage(ownerId, `cm-img-${i}`)).gwPath),
  );

  await apiJson(`/api/tools/projects/${pidImg}`, "PATCH", sessionToken, {
    state: {
      characters: [{ id: "character_0", nameVi: "C0", prompt: "C0", images: imgPaths.map((p, i) => ({ id: `p${i}`, file_path: p })) }],
      characterEdges: [{ id: "e0", from: "character_0", to: "start_0" }],
      scenes: [
        {
          id: "s0",
          plan: { id: "s0", durationSeconds: 5, startPrompt: "S0", endPrompt: "E0", videoPrompt: "V0" },
          startFrame: { prompt: "S0" },
          endFrame: { prompt: "E0" },
          video: {},
        },
      ],
    },
    base_state_revision: p5Img.body.project.state_revision,
  });

  configureCinemaManager(pidImg, ownerId, true);
  resetCinemaManagerProgress(pidImg);
  // Pre-mark reconcile done so CinemaManager goes directly to dispatch -> buildNodeRefs
  db.prepare("UPDATE relay_cinema_managers SET status = 'running', progress_json = ? WHERE project_id = ?")
    .run(
      JSON.stringify({
        epoch: 1,
        reconciledCharKey: `${imgPaths.join("|")}::character_0->start_0`,
        nodes: {},
        logs: [],
      }),
      pidImg,
    );
  const mgrRowImg = db.prepare("SELECT * FROM relay_cinema_managers WHERE project_id = ?").get(pidImg) as any;
  await runCinemaManager(mgrRowImg);

  const afterImgMgr = db.prepare("SELECT status, conversation_id FROM relay_cinema_managers WHERE project_id = ?").get(pidImg) as any;
  assert.equal(afterImgMgr.status, "paused");
  const imgPauseMsg = db
    .prepare("SELECT content FROM relay_openai_messages WHERE conversation_id = ? ORDER BY rowid DESC LIMIT 1")
    .get(afterImgMgr.conversation_id) as { content: string } | undefined;
  assert.match(imgPauseMsg?.content ?? "", /Vượt giới hạn tham chiếu ảnh \(5\/4\)/);
  const imgMsgs = db.prepare("SELECT * FROM relay_messages WHERE owner_id = ? AND action = 'image'").all(ownerId);
  assert.equal(imgMsgs.length, 0, "CinemaManager must NOT dispatch truncated image refs");

  // Case B: video node video_0 has 2 selected frames + 4 scoped character refs = 6 (> 5) -> must pause with error
  const p6Vid = await apiJson("/api/tools/projects", "POST", sessionToken, {
    tool_id: "cinemaflow",
    name: `CM Vid Limit ${randomUUID()}`,
    openai_agent_id: qaAgentId,
    muse_recipients: [worker.recipient],
  });
  assert.equal(p6Vid.status, 201);
  const pidVid = p6Vid.body.project.id as string;
  const sFrame = (await createGatewayImage(ownerId, "cm-sf")).gwPath;
  const eFrame = (await createGatewayImage(ownerId, "cm-ef")).gwPath;
  const vChars = await Promise.all(
    Array.from({ length: 4 }, async (_, i) => (await createGatewayImage(ownerId, `cm-vc-${i}`)).gwPath),
  );

  await apiJson(`/api/tools/projects/${pidVid}`, "PATCH", sessionToken, {
    state: {
      characters: [{ id: "character_0", nameVi: "C0", prompt: "C0", images: vChars.map((p, i) => ({ id: `vc${i}`, file_path: p })) }],
      characterEdges: [{ id: "e0", from: "character_0", to: "video_0" }],
      scenes: [
        {
          id: "s0",
          plan: { id: "s0", durationSeconds: 5, startPrompt: "S0", endPrompt: "E0", videoPrompt: "V0" },
          startFrame: { prompt: "S0", selected: { id: "sf", file_path: sFrame } },
          endFrame: { prompt: "E0", selected: { id: "ef", file_path: eFrame } },
          video: {},
        },
      ],
    },
    base_state_revision: p6Vid.body.project.state_revision,
  });

  configureCinemaManager(pidVid, ownerId, true);
  resetCinemaManagerProgress(pidVid);
  db.prepare("UPDATE relay_cinema_managers SET status = 'running', progress_json = ? WHERE project_id = ?")
    .run(
      JSON.stringify({
        epoch: 1,
        reconciledCharKey: `${vChars.join("|")}::character_0->video_0`,
        nodes: {},
        logs: [],
      }),
      pidVid,
    );
  const mgrRowVid = db.prepare("SELECT * FROM relay_cinema_managers WHERE project_id = ?").get(pidVid) as any;
  await runCinemaManager(mgrRowVid);

  const afterVidMgr = db.prepare("SELECT status, conversation_id FROM relay_cinema_managers WHERE project_id = ?").get(pidVid) as any;
  assert.equal(afterVidMgr.status, "paused");
  const vidPauseMsg = db
    .prepare("SELECT content FROM relay_openai_messages WHERE conversation_id = ? ORDER BY rowid DESC LIMIT 1")
    .get(afterVidMgr.conversation_id) as { content: string } | undefined;
  assert.match(vidPauseMsg?.content ?? "", /Vượt giới hạn tham chiếu video \(6\/5\)/);
  const vidMsgs = db.prepare("SELECT * FROM relay_messages WHERE owner_id = ? AND action = 'video'").all(ownerId);
  assert.equal(vidMsgs.length, 0, "CinemaManager must NOT dispatch truncated video refs");
});

test("5b. Dispatch ref limits: tools collectLlmNodeReferencePaths, enqueueDeskStudioJob, and handleProjectGenerate reject over-limit without silent drop", async () => {
  const { ownerId, sessionToken, deskToken } = createTestOwner();
  const imgAgentId = randomUUID();
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO relay_agents_openai (id, owner_id, name, base_url, model, api_key, modality, image_config_json, created_at)
     VALUES (?, ?, 'LlmRefAgent', ?, 'gpt-image-1', 'k', 'image', ?, ?)`,
  ).run(
    imgAgentId,
    ownerId,
    `http://127.0.0.1:${imageUpstreamPort}`,
    JSON.stringify({ max_input_images: 4, supports_edits: true }),
    now,
  );
  const worker = createLiveMuse(ownerId, { name: "DeskRefWorker", capImage: true, capVideo: true });

  const deskCreated = await apiJson(
    "/api/desk/v1/projects",
    "POST",
    deskToken,
    {
      name: `Ref Limits ${randomUUID()}`,
      orchestrator: "desk",
      tool_id: "cinemaflow",
      muse_recipients: [worker.recipient],
    },
    { "idempotency-key": randomUUID() },
  );
  assert.equal(deskCreated.status, 201);
  const projectId = deskCreated.body.project.id as string;

  const imgs = await Promise.all(
    Array.from({ length: 6 }, async (_, i) => createGatewayImage(ownerId, `limit-${i}`)),
  );
  const deskAssetIds = imgs.map((img) => attachDeskAsset(projectId, img.id, "s0", "reference"));

  // Setup state: 3 scoped char refs on start_0 + 2 incoming imageEdges => 5 (>4) for collectLlmNodeReferencePaths
  // Also 5 scoped char refs on asset_0 => 5 (>4)
  // Also 3 scoped char refs on video_0 for Desk video frames (>2) & ingredients (>5 when combined with 3 explicit assets)
  const statePatch = await apiJson(`/api/tools/projects/${projectId}`, "PATCH", sessionToken, {
    state: {
      imageAgentId: imgAgentId,
      characters: [
        {
          id: "character_0",
          nameVi: "Char0",
          prompt: "Char0",
          images: imgs.slice(0, 3).map((im, i) => ({ id: `c0-${i}`, file_path: im.gwPath })),
        },
        {
          id: "character_1",
          nameVi: "Char1",
          prompt: "Char1",
          images: imgs.slice(3, 5).map((im, i) => ({ id: `c1-${i}`, file_path: im.gwPath })),
        },
      ],
      characterEdges: [
        { id: "ce1", from: "character_0", to: "start_0" },
        { id: "ce2", from: "character_0", to: "end_0" },
        { id: "ce3", from: "character_0", to: "video_0" },
        { id: "ce4", from: "character_0", to: "asset_0" },
        { id: "ce5", from: "character_1", to: "asset_0" },
      ],
      assets: [
        { id: "a0", nameVi: "Asset0", kind: "prop", prompt: "Asset0 prompt", usesCharacterRef: false },
        { id: "a1", nameVi: "Asset1", kind: "prop", prompt: "Asset1 prompt", selected: { id: "a1s", file_path: imgs[3]!.gwPath } },
        { id: "a2", nameVi: "Asset2", kind: "prop", prompt: "Asset2 prompt", selected: { id: "a2s", file_path: imgs[4]!.gwPath } },
      ],
      imageEdges: [
        { id: "ie1", from: "asset_1", to: "start_0" },
        { id: "ie2", from: "asset_2", to: "start_0" },
      ],
      scenes: [
        {
          id: "s0",
          plan: { id: "s0", durationSeconds: 5, startPrompt: "S0 prompt", endPrompt: "E0 prompt", videoPrompt: "V0 prompt" },
          startFrame: { prompt: "S0 prompt", selected: { id: "s0s", file_path: imgs[3]!.gwPath } },
          endFrame: { prompt: "E0 prompt", selected: { id: "e0s", file_path: imgs[4]!.gwPath } },
          video: {},
        },
      ],
    },
    base_state_revision: deskCreated.body.project.state_revision,
  });
  assert.equal(statePatch.status, 200);

  // Switch start_0 to unselected on a second project or test end_0? Wait: let's add scene s1 unselected for LLM image test
  const statePatch2 = await apiJson(`/api/tools/projects/${projectId}`, "PATCH", sessionToken, {
    state: {
      ...statePatch.body.project.state,
      characterEdges: [
        ...statePatch.body.project.state.characterEdges,
        { id: "ce6", from: "character_0", to: "start_1" },
      ],
      imageEdges: [
        ...statePatch.body.project.state.imageEdges,
        { id: "ie3", from: "asset_1", to: "start_1" },
        { id: "ie4", from: "asset_2", to: "start_1" },
      ],
      scenes: [
        ...statePatch.body.project.state.scenes,
        {
          id: "s1",
          plan: { id: "s1", durationSeconds: 5, startPrompt: "S1 prompt", endPrompt: "E1 prompt", videoPrompt: "V1 prompt" },
          startFrame: { prompt: "S1 prompt" },
          endFrame: { prompt: "E1 prompt" },
          video: {},
        },
      ],
    },
    base_state_revision: statePatch.body.project.state_revision,
  });
  assert.equal(statePatch2.status, 200);

  // Temporarily switch project to cinema_manager to test web LLM node endpoint on start_1 and asset_0
  db.prepare("UPDATE relay_tool_projects SET orchestrator = 'cinema_manager' WHERE id = ?").run(projectId);
  openAiImageCalls = 0;

  const llmOverScene = await apiJson(
    `/api/tools/projects/${projectId}/nodes/generate-llm-image`,
    "POST",
    sessionToken,
    { node_key: "start_1", agent_id: imgAgentId, prompt: "S1 prompt" },
  );
  assert.equal(llmOverScene.status, 400, JSON.stringify(llmOverScene.body));
  assert.equal(llmOverScene.body.error, "reference_limit_exceeded");
  assert.equal(llmOverScene.body.details.received_count, 5);
  assert.equal(llmOverScene.body.details.max_input_images, 4);

  const llmOverAsset = await apiJson(
    `/api/tools/projects/${projectId}/nodes/generate-llm-image`,
    "POST",
    sessionToken,
    { node_key: "asset_0", agent_id: imgAgentId, prompt: "Asset0 prompt" },
  );
  assert.equal(llmOverAsset.status, 400, JSON.stringify(llmOverAsset.body));
  assert.equal(llmOverAsset.body.error, "reference_limit_exceeded");
  assert.equal(llmOverAsset.body.details.received_count, 5);
  assert.equal(openAiImageCalls, 0, "LLM image upstream must not be called when refs exceed max_input_images");

  // handleProjectGenerate: image > 4 (2 explicit + 3 scoped char on start_1 = 5) -> 400 too_many_references
  const manualImgOver = await apiJson(
    `/api/tools/projects/${projectId}/generate`,
    "POST",
    sessionToken,
    {
      kind: "image",
      target: { scene_index: 1, node_type: "start" },
      prompt: "Manual image over limit",
      aspect_ratio: "9:16",
      count: 1,
      reference_file_paths: [imgs[3]!.gwPath, imgs[4]!.gwPath],
    },
  );
  assert.equal(manualImgOver.status, 400, JSON.stringify(manualImgOver.body));
  assert.equal(manualImgOver.body.error, "too_many_references");

  // handleProjectGenerate: video > 5 (3 explicit + 3 scoped char on video_0 = 6) -> 400 too_many_references
  const manualVidOver = await apiJson(
    `/api/tools/projects/${projectId}/generate`,
    "POST",
    sessionToken,
    {
      kind: "video",
      target: { scene_index: 0, node_type: "video" },
      prompt: "Manual video over limit",
      aspect_ratio: "9:16",
      count: 1,
      reference_file_paths: [imgs[3]!.gwPath, imgs[4]!.gwPath, imgs[5]!.gwPath],
    },
  );
  assert.equal(manualVidOver.status, 400, JSON.stringify(manualVidOver.body));
  assert.equal(manualVidOver.body.error, "too_many_references");

  // Restore desk orchestrator and test enqueueDeskStudioJob limits
  db.prepare("UPDATE relay_tool_projects SET orchestrator = 'desk' WHERE id = ?").run(projectId);

  // Desk image > 4: 2 explicit + 3 scoped char = 5 -> accepted (no hard cap for Muse image references)
  const deskImgOver = await apiJson(
    `/api/desk/v1/projects/${projectId}/jobs`,
    "POST",
    deskToken,
    {
      scene_id: "s1",
      kind: "image",
      node_type: "start",
      count: 1,
      reference_asset_ids: [deskAssetIds[3], deskAssetIds[4]],
    },
    { "idempotency-key": randomUUID() },
  );
  assert.notEqual(deskImgOver.body?.error, "reference_asset_limit_exceeded", JSON.stringify(deskImgOver.body));
  assert.ok(deskImgOver.status === 200 || deskImgOver.status === 202, JSON.stringify(deskImgOver.body));

  // Desk video frames > 2: 2 frame refs + 3 scoped char on video_0 = 5 -> 400 reference_asset_limit_exceeded
  const deskFramesOver = await apiJson(
    `/api/desk/v1/projects/${projectId}/jobs`,
    "POST",
    deskToken,
    {
      scene_id: "s0",
      kind: "video",
      node_type: "video",
      video_mode: "frames",
      reference_asset_ids: [deskAssetIds[3], deskAssetIds[4]],
      count: 1,
    },
    { "idempotency-key": randomUUID() },
  );
  assert.equal(deskFramesOver.status, 400, JSON.stringify(deskFramesOver.body));
  assert.equal(deskFramesOver.body.error, "reference_asset_limit_exceeded");
  assert.equal(deskFramesOver.body.details.video_mode, "frames");
  assert.equal(deskFramesOver.body.details.max_reference_assets, 2);

  // Create an ingredients Desk project for video_mode: "ingredients" (>5 vs === 5)
  const ingCreated = await apiJson(
    "/api/desk/v1/projects",
    "POST",
    deskToken,
    {
      name: `Ingredients Ref Limits ${randomUUID()}`,
      tool_id: "ingredients",
      orchestrator: "desk",
      muse_recipients: [worker.recipient],
    },
    { "idempotency-key": randomUUID() },
  );
  assert.equal(ingCreated.status, 201);
  const ingProjectId = ingCreated.body.project.id as string;
  const ingAssetIds = imgs.map((img) => attachDeskAsset(ingProjectId, img.id, "s0", "reference"));
  const ingPatch = await apiJson(`/api/tools/projects/${ingProjectId}`, "PATCH", sessionToken, {
    state: {
      characters: [
        {
          id: "character_0",
          nameVi: "Char0",
          prompt: "Char0",
          images: imgs.slice(0, 3).map((im, i) => ({ id: `ic0-${i}`, file_path: im.gwPath })),
        },
      ],
      characterEdges: [{ id: "ice1", from: "character_0", to: "video_0" }],
      scenes: [
        {
          id: "s0",
          plan: { id: "s0", durationSeconds: 5, startPrompt: "S0 prompt", videoPrompt: "V0 prompt" },
          startFrame: { prompt: "S0 prompt", selected: { id: "is0s", file_path: imgs[0]!.gwPath } },
          video: {},
        },
      ],
    },
    base_state_revision: ingCreated.body.project.state_revision,
  });
  assert.equal(ingPatch.status, 200);

  // Desk video ingredients > 5: 3 explicit + 3 scoped char = 6 -> 400 reference_asset_limit_exceeded
  const deskIngredientsOver = await apiJson(
    `/api/desk/v1/projects/${ingProjectId}/jobs`,
    "POST",
    deskToken,
    {
      scene_id: "s0",
      kind: "video",
      node_type: "video",
      video_mode: "ingredients",
      count: 1,
      reference_asset_ids: [ingAssetIds[3], ingAssetIds[4], ingAssetIds[5]],
    },
    { "idempotency-key": randomUUID() },
  );
  assert.equal(deskIngredientsOver.status, 400, JSON.stringify(deskIngredientsOver.body));
  assert.equal(deskIngredientsOver.body.error, "reference_asset_limit_exceeded");
  assert.equal(deskIngredientsOver.body.details.max_reference_assets, 5);

  // Desk video ingredients == 5 (2 explicit + 3 scoped char = 5) -> 202 accepted with all 5 refs preserved
  const deskIngredientsOk = await apiJson(
    `/api/desk/v1/projects/${ingProjectId}/jobs`,
    "POST",
    deskToken,
    {
      scene_id: "s0",
      kind: "video",
      node_type: "video",
      video_mode: "ingredients",
      count: 1,
      reference_asset_ids: [ingAssetIds[3], ingAssetIds[4]],
    },
    { "idempotency-key": randomUUID() },
  );
  assert.equal(deskIngredientsOk.status, 202, JSON.stringify(deskIngredientsOk.body));

  // Wait briefly for detached job dispatch to insert relay_message and verify all 5 refs were sent
  let dispatchedMsg: { params: string } | undefined;
  for (let i = 0; i < 40; i++) {
    dispatchedMsg = db
      .prepare("SELECT params FROM relay_messages WHERE owner_id = ? AND action = 'video' ORDER BY rowid DESC LIMIT 1")
      .get(ownerId) as { params: string } | undefined;
    if (dispatchedMsg) break;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.ok(dispatchedMsg, "Expected Desk ingredients job to dispatch relay_message");
  const msgParams = JSON.parse(dispatchedMsg.params) as { reference_file_paths?: string[] };
  assert.equal(msgParams.reference_file_paths?.length, 5);

  const cancelRes = await apiJson(
    `/api/desk/v1/projects/${ingProjectId}/jobs/${deskIngredientsOk.body.job_id}/cancel`,
    "POST",
    deskToken,
    {},
    { "idempotency-key": randomUUID() },
  );
  assert.equal(cancelRes.status, 200);
  await new Promise((r) => setTimeout(r, 50));
});
