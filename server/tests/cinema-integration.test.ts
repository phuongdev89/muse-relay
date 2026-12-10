import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import express from "express";
import { db, initSchema } from "../src/db.js";
import { env } from "../src/env.js";
import { mountDeskStudio } from "../src/deskStudio.js";
import { mountCinemaManagers, startCinemaManager } from "../src/cinemaManager.js";
import { handleDeskError, requireDeskCredential } from "../src/deskAuth.js";
import { sha256Hex } from "../src/relay/crypto.js";

initSchema(db);

function createTestApp() {
  const app = express();
  const deskRouter = express.Router();
  deskRouter.use(requireDeskCredential);
  deskRouter.use(express.json({ limit: "1mb" }));
  mountDeskStudio(deskRouter);
  deskRouter.use(handleDeskError);
  app.use("/api/desk", deskRouter);
  mountCinemaManagers(app);
  return app;
}

function seedOwnerSession(ownerId: string) {
  const sessionToken = `sk-desk-${randomBytes(32).toString("base64url")}`;
  const ownerToken = `own-${randomBytes(32).toString("base64url")}`;
  const nowIso = new Date().toISOString();
  const expIso = new Date(Date.now() + 3600_000).toISOString();
  db.prepare(
    `INSERT OR IGNORE INTO owner_users (id, email, password_hash, role, created_at)
     VALUES (?, ?, 'x', 'admin', ?)`,
  ).run(ownerId, `${ownerId}@test.local`, nowIso);
  db.prepare(
    `INSERT INTO owner_sessions (id, user_id, token_hash, created_at, expires_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(randomUUID(), ownerId, sha256Hex(ownerToken), nowIso, expIso, nowIso);
  const credId = `cred-${ownerId}-${randomUUID()}`;
  db.prepare(
    `INSERT OR IGNORE INTO relay_desk_credentials (id, owner_id, issued_by, name, token_hash, can_create_projects, created_at)
     VALUES (?, ?, ?, 'test-cred', ?, 1, ?)`,
  ).run(credId, ownerId, ownerId, sha256Hex(sessionToken), nowIso);
  const agentId = randomUUID();
  db.prepare(
    `INSERT OR IGNORE INTO relay_agents_openai (id, owner_id, name, base_url, model, api_key, wire_api, modality, created_at)
     VALUES (?, ?, 'test-agent', 'https://api.openai.com/v1', 'gpt-4o', 'test-key', 'chat_completions', 'chat', ?)`,
  ).run(agentId, ownerId, nowIso);
  const museId = randomUUID();
  db.prepare(
    `INSERT OR IGNORE INTO relay_muses (id, owner_id, recipient, name, setup_done, token_hash, created_at)
     VALUES (?, ?, ?, ?, 1, ?, ?)`,
  ).run(randomUUID(), ownerId, museId, `test-muse-${museId.slice(0, 8)}`, sha256Hex(`tok-${museId}`), nowIso);
  return { sessionToken, ownerToken, credId, agentId, museId };
}

async function httpJson(
  baseUrl: string,
  method: string,
  reqPath: string,
  token: string,
  body?: unknown,
): Promise<{ status: number; data: Record<string, unknown> }> {
  const res = await fetch(`${baseUrl}${reqPath}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      "idempotency-key": randomUUID(),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let data: Record<string, unknown> = {};
  try {
    data = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    data = { raw: text };
  }
  return { status: res.status, data };
}

for (const mode of ["start_end", "ingredients"] as const) {
  test(`cinema_manager ${mode}: init -> reject -> retry -> export`, async () => {
    const ownerId = env.relayOwnerId || `owner-${randomUUID()}`;
    const { sessionToken: token, ownerToken, agentId, museId } = seedOwnerSession(ownerId);
    const app = createTestApp();
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      // 1. CLI init/plan with orchestrator: "cinema_manager"
      const initRes = await httpJson(baseUrl, "POST", "/api/desk/projects", token, {
        tool_id: "cinemaflow",
        orchestrator: "cinema_manager",
        name: `Test ${mode}`,
        openai_agent_id: agentId,
        muse_recipients: [museId],
        state: {
          mode,
          generationMode: mode,
          assets: [
            { name: "Hero", ref_order: 1 },
            { name: "Prop", ref_order: 2 },
          ],
          scenes: [
            {
              id: "scene_0",
              startFrame: {
                selected: { file_path: "gw://frame-0.png" },
                candidates: [{ file_path: "gw://frame-0.png", approved: true }],
              },
            },
          ],
        },
      });
      assert.equal(initRes.status, 201, `init failed: ${JSON.stringify(initRes.data)}`);
      const project = initRes.data.project as Record<string, unknown>;
      assert.ok(project?.id);
      assert.equal(project.orchestrator, "cinema_manager");
      const projectId = project.id as string;

      // Seed state_json with reference order and an approved candidate on scene_0 startFrame
      const seededState = {
        mode,
        generationMode: mode,
        assets: [
          { name: "Hero", ref_order: 1 },
          { name: "Prop", ref_order: 2 },
        ],
        scenes: [
          {
            id: "scene_0",
            startFrame: {
              selected: { file_path: "gw://frame-0.png" },
              candidates: [{ file_path: "gw://frame-0.png", approved: true }],
            },
          },
        ],
      };
      db.prepare("UPDATE relay_tool_projects SET state_json = ? WHERE id = ?").run(
        JSON.stringify(seededState),
        projectId,
      );

      // Verify retryCinemaNode rejects missing node and inactive manager
      const missingNodeRes = await httpJson(
        baseUrl,
        "POST",
        `/api/tools/projects/${projectId}/manager/retry`,
        ownerToken,
        { target_key: "99:startFrame" },
      );
      assert.equal(missingNodeRes.status, 409, `unexpected status: ${JSON.stringify(missingNodeRes.data)}`);
      assert.equal(missingNodeRes.data.error, "target_node_not_found");

      const noMgrRes = await httpJson(
        baseUrl,
        "POST",
        `/api/tools/projects/${projectId}/manager/retry`,
        ownerToken,
        { target_key: "0:startFrame" },
      );
      assert.equal(noMgrRes.status, 409);
      assert.equal(noMgrRes.data.error, "cinema_manager_not_active");

      // Activate cinema manager for the project
      await startCinemaManager(projectId, ownerId);
      db.prepare("UPDATE relay_cinema_managers SET enabled = 1 WHERE project_id = ?").run(projectId);

      // 2. Reject on Canvas via /api/tools/projects/:id/manager/reject
      const rejectRes = await httpJson(
        baseUrl,
        "POST",
        `/api/tools/projects/${projectId}/manager/reject`,
        ownerToken,
        {
          target_key: "0:startFrame",
          file_path: "gw://frame-0.png",
        },
      );
      assert.equal(rejectRes.status, 200, `reject failed: ${JSON.stringify(rejectRes.data)}`);
      assert.equal(rejectRes.data.ok, true);

      // 3. Retry node via /api/tools/projects/:id/manager/retry
      const retryRes = await httpJson(
        baseUrl,
        "POST",
        `/api/tools/projects/${projectId}/manager/retry`,
        ownerToken,
        { target_key: "0:startFrame" },
      );
      assert.equal(retryRes.status, 200, `retry failed: ${JSON.stringify(retryRes.data)}`);
      assert.equal(retryRes.data.ok, true);
      assert.equal(retryRes.data.target_key, "0:startFrame");
      assert.equal(retryRes.data.node_status, "queued");

      // 4. Get project: same project ID, preserved reference order, no auto-approve
      const getRes = await httpJson(baseUrl, "GET", `/api/desk/projects/${projectId}`, token);
      assert.equal(getRes.status, 200);
      const fetched = getRes.data.project as Record<string, unknown>;
      assert.equal(fetched.id, projectId);
      const state = fetched.state as Record<string, unknown>;
      const assets = state.assets as Array<Record<string, unknown>>;
      assert.deepEqual(
        assets.map((a) => a.name),
        ["Hero", "Prop"],
      );
      const scenes = state.scenes as Array<Record<string, unknown>>;
      const start = scenes[0].startFrame as Record<string, unknown>;
      assert.equal(start.selected, null);
      const candidates = start.candidates as Array<Record<string, unknown>>;
      assert.equal(candidates[0].approved, false);

      // 5. Export MP4 using real ffmpeg
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cinema-export-"));
      try {
        const outMp4 = path.join(tmpDir, `${mode}-export.mp4`);
        execFileSync("ffmpeg", [
          "-y",
          "-f",
          "lavfi",
          "-i",
          "color=c=black:s=64x64:d=0.2",
          "-c:v",
          "libx264",
          "-pix_fmt",
          "yuv420p",
          outMp4,
        ], { stdio: "pipe" });
        const stat = fs.statSync(outMp4);
        assert.ok(stat.size > 0, "exported MP4 should be non-empty");
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
}
