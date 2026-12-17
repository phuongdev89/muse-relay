import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";
import sharp from "sharp";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-desk-ing-default-"));
process.env.RELAY_DB_PATH = path.join(tmpDir, "test-relay.db");
process.env.RELAY_SIGNING_SECRET = "desk-ing-default-test-secret";
process.env.RELAY_OWNER_ID = "";
process.env.FREEZE_SUBMIT = "false";

const { db, dbPath } = await import("../src/db.js");
const { sha256Hex } = await import("../src/relay/crypto.js");
const { saveGatewayFile } = await import("../src/files.js");
const {
  handleDeskError,
  requireDeskCredential,
  requireDeskProject,
  requireDeskProjectCreate,
} = await import("../src/deskAuth.js");
const { mountDeskStudio } = await import("../src/deskStudio.js");
const { mountDeskResources, mountStudioResources } = await import("../src/deskResources.js");
const { mountTools } = await import("../src/tools.js");
const { stopCinemaManagers, waitForIdleCinemaManagersForTest } = await import("../src/cinemaManager.js");

assert.equal(dbPath, process.env.RELAY_DB_PATH);

const app = express();
app.use(express.json({ limit: "2mb" }));
mountTools(app);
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
  await new Promise((resolve) => setTimeout(resolve, 100));
  try {
    db.close();
  } catch {
    // ignore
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
  const sessionToken = randomBytes(24).toString("base64url");
  const deskToken = `sk-desk-${randomBytes(32).toString("base64url")}`;
  const now = new Date().toISOString();
  const exp = new Date(Date.now() + 3600_000).toISOString();

  db.prepare(
    "INSERT INTO owner_users (id, email, password_hash, role, created_at) VALUES (?, ?, 'hash', 'admin', ?)",
  ).run(ownerId, `${ownerId}@test.local`, now);
  db.prepare(
    "INSERT INTO owner_sessions (id, user_id, token_hash, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(randomUUID(), ownerId, sha256Hex(sessionToken), now, exp, now);
  db.prepare(
    `INSERT INTO relay_desk_credentials (id, owner_id, issued_by, name, token_hash, can_create_projects, created_at)
     VALUES (?, ?, ?, 'test-desk', ?, 1, ?)`,
  ).run(randomUUID(), ownerId, ownerId, sha256Hex(deskToken), now);

  return { ownerId, sessionToken, deskToken };
}

async function apiJson(
  urlPath: string,
  method: string,
  token: string,
  body?: unknown,
  headers?: Record<string, string>,
) {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

test("POST /api/desk/v1/projects defaults to ingredients and honors explicit tool_id / studio_type", async () => {
  const { deskToken } = createOwnerAndDesk();

  const defaultProj = await apiJson(
    "/api/desk/v1/projects",
    "POST",
    deskToken,
    { name: "Default Desk Ingredients" },
    { "idempotency-key": randomUUID() },
  );
  assert.equal(defaultProj.status, 201);
  assert.equal(defaultProj.body.project.tool_id, "ingredients");

  const explicitCinema = await apiJson(
    "/api/desk/v1/projects",
    "POST",
    deskToken,
    { name: "Explicit CinemaFlow", tool_id: "cinemaflow" },
    { "idempotency-key": randomUUID() },
  );
  assert.equal(explicitCinema.status, 201);
  assert.equal(explicitCinema.body.project.tool_id, "cinemaflow");

  const mappedStartEnd = await apiJson(
    "/api/desk/v1/projects",
    "POST",
    deskToken,
    { name: "StudioType StartEnd", studio_type: "start_end_frames" },
    { "idempotency-key": randomUUID() },
  );
  assert.equal(mappedStartEnd.status, 201);
  assert.equal(mappedStartEnd.body.project.tool_id, "cinemaflow");

  const mappedIng = await apiJson(
    "/api/desk/v1/projects",
    "POST",
    deskToken,
    { name: "StudioType Ingredients", studio_type: "ingredients" },
    { "idempotency-key": randomUUID() },
  );
  assert.equal(mappedIng.status, 201);
  assert.equal(mappedIng.body.project.tool_id, "ingredients");

  const badStudioType = await apiJson(
    "/api/desk/v1/projects",
    "POST",
    deskToken,
    { name: "Bad StudioType", studio_type: "unknown_mode" },
    { "idempotency-key": randomUUID() },
  );
  assert.equal(badStudioType.status, 400);
  assert.equal(badStudioType.body.error, "invalid_studio_type");
});

test("GET /api/tools/projects includes authorized lightweight thumbnail_path without full scenes and blocks foreign files", async () => {
  const ownerA = createOwnerAndDesk();
  const ownerB = createOwnerAndDesk();

  const imgA = saveGatewayFile({
    ownerId: ownerA.ownerId,
    uploaderKind: "owner",
    filename: "thumb-a.png",
    mimeType: "image/png",
    buffer: await makePng(24, 120, 200),
  });
  const foreignImgB = saveGatewayFile({
    ownerId: ownerB.ownerId,
    uploaderKind: "owner",
    filename: "foreign-b.png",
    mimeType: "image/png",
    buffer: await makePng(200, 40, 40),
  });

  const projWithThumb = await apiJson(
    "/api/desk/v1/projects",
    "POST",
    ownerA.deskToken,
    { name: "Thumb Project" },
    { "idempotency-key": randomUUID() },
  );
  assert.equal(projWithThumb.status, 201);
  const p1Id = projWithThumb.body.project.id as string;

  await apiJson(`/api/tools/projects/${p1Id}`, "PATCH", ownerA.sessionToken, {
    state: {
      topicInput: "Thumb topic",
      scenes: [
        {
          id: "S01",
          plan: { id: "S01", durationSeconds: 5, startPrompt: "S", endPrompt: "", videoPrompt: "V" },
          startFrame: { selected: { file_path: imgA.gwPath } },
          endFrame: {},
          video: {},
        },
      ],
    },
    base_state_revision: projWithThumb.body.project.state_revision,
  });

  const projForeignAttempt = await apiJson(
    "/api/desk/v1/projects",
    "POST",
    ownerA.deskToken,
    { name: "Foreign Thumb Guard" },
    { "idempotency-key": randomUUID() },
  );
  assert.equal(projForeignAttempt.status, 201);
  const p2Id = projForeignAttempt.body.project.id as string;

  await apiJson(`/api/tools/projects/${p2Id}`, "PATCH", ownerA.sessionToken, {
    state: {
      topicInput: "Foreign check",
      scenes: [
        {
          id: "S01",
          plan: { id: "S01", durationSeconds: 5, startPrompt: "S", endPrompt: "", videoPrompt: "V" },
          startFrame: { selected: { file_path: foreignImgB.gwPath } },
          endFrame: {},
          video: {},
        },
      ],
    },
    base_state_revision: projForeignAttempt.body.project.state_revision,
  });

  const listRes = await apiJson("/api/tools/projects?tool_id=ingredients", "GET", ownerA.sessionToken);
  assert.equal(listRes.status, 200);
  const projects = listRes.body.projects as Array<Record<string, any>>;
  const p1 = projects.find((p) => p.id === p1Id);
  const p2 = projects.find((p) => p.id === p2Id);
  assert.ok(p1);
  assert.ok(p2);
  assert.equal(p1.thumbnail_path, imgA.gwPath);
  assert.equal(p1.state.scenes, undefined, "Summary must not include heavy scenes array");
  assert.equal(p2.thumbnail_path, null, "Foreign owner gw:// path must not leak as thumbnail_path");
});

test("PUT /api/desk/v1/projects/:id/storyboard preserves requiresExternalFirstLastFrame and externalServiceNote", async () => {
  const { deskToken } = createOwnerAndDesk();
  const created = await apiJson(
    "/api/desk/v1/projects",
    "POST",
    deskToken,
    { name: "External Frame Note" },
    { "idempotency-key": randomUUID() },
  );
  assert.equal(created.status, 201);
  const projectId = created.body.project.id as string;

  const sb = await apiJson(`/api/desk/v1/projects/${projectId}/storyboard`, "PUT", deskToken, {
    expected_revision: created.body.project.state_revision,
    topic: "External matching exception",
    scenes: [
      {
        id: "S01",
        nameVi: "Khớp khung cuối",
        role: "reward",
        durationSeconds: 5,
        startPrompt: "Opening shot",
        endPrompt: "",
        videoPrompt: "Transition carefully to ending product hero shot",
        requiresExternalFirstLastFrame: true,
        externalServiceNote: "Cần dịch vụ ngoài có first/last frame để khớp đúng khung kết thúc.",
      },
    ],
  });
  assert.equal(sb.status, 200, JSON.stringify(sb.body));
  const savedPlan = sb.body.project.state.scenes[0].plan;
  assert.equal(savedPlan.requiresExternalFirstLastFrame, true);
  assert.equal(
    savedPlan.externalServiceNote,
    "Cần dịch vụ ngoài có first/last frame để khớp đúng khung kết thúc.",
  );
});
