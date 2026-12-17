import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import express from "express";

const sessionRoot = path.resolve(import.meta.dirname, "../../.scratch/2026-12-10_diagnosing-bugs_cinema-manager-start/temp");
await fs.mkdir(sessionRoot, { recursive: true });
const testRoot = await fs.mkdtemp(path.join(sessionRoot, "http-"));
process.env.RELAY_DB_PATH = path.join(testRoot, "relay.db");
process.env.RELAY_OWNER_ID = randomUUID();
process.env.FREEZE_SUBMIT = "true";
process.env.RELAY_SIGNING_SECRET = "isolated-manager-start-fixture";
const { db, dbPath } = await import("../src/db.js");
const { mountDeskStudio } = await import("../src/deskStudio.js");
const { handleDeskError, requireDeskCredential, requireDeskProject, requireDeskProjectCreate } = await import("../src/deskAuth.js");
const { sha256Hex } = await import("../src/relay/crypto.js");
const { saveGatewayFile } = await import("../src/files.js");
const { relayEvents } = await import("../src/events.js");
const { ensureStudioWorkspace } = await import("../src/studioWorkspace.js");
const { cancelProjectWaiters, stopCinemaManagers, waitForIdleCinemaManagersForTest } = await import("../src/cinemaManager.js");
assert.equal(dbPath, process.env.RELAY_DB_PATH);

test("Desk enables Cinema Manager and exposes scoped, idempotent production start", async () => {
  const ownerId = process.env.RELAY_OWNER_ID!;
  const credentialId = randomUUID();
  const token = `sk-desk-${randomBytes(32).toString("base64url")}`;
  const readerToken = `sk-desk-${randomBytes(32).toString("base64url")}`;
  const readerId = randomUUID();
  const agentId = randomUUID();
  const recipient = randomUUID();
  const now = new Date().toISOString();
  db.prepare("INSERT INTO owner_users (id, email, password_hash, role) VALUES (?, ?, 'unused', 'admin')")
    .run(ownerId, `${ownerId}@test.invalid`);
  for (const [credential, secret] of [[credentialId, token], [readerId, readerToken]]) {
    db.prepare("INSERT INTO relay_desk_credentials (id, owner_id, issued_by, name, token_hash, can_create_projects, created_at) VALUES (?, ?, ?, 'fixture', ?, 1, ?)")
      .run(credential, ownerId, ownerId, sha256Hex(secret), now);
  }
  db.prepare("INSERT INTO relay_agents_openai (id, owner_id, name, base_url, model, api_key) VALUES (?, ?, 'fixture', 'http://127.0.0.1:1', 'fixture', 'unused')")
    .run(agentId, ownerId);
  db.prepare("INSERT INTO relay_muses (id, owner_id, recipient, name, token_hash, setup_done, cap_image, cap_video, last_claim_at) VALUES (?, ?, ?, 'fixture', ?, 1, 1, 1, ?)")
    .run(randomUUID(), ownerId, recipient, sha256Hex("isolated-fixture"), now);
  const usageId = randomUUID();
  db.prepare("INSERT INTO relay_messages (id, owner_id, recipient, action, params, status, nonce, expires_at, expires_at_unix, signature, created_at) VALUES (?, ?, ?, 'command', '{\"command\":\"usage\"}', 'done', ?, ?, ?, '', ?)")
    .run(usageId, ownerId, recipient, randomUUID(), now, Math.floor(Date.now() / 1000), now);
  db.prepare("INSERT INTO relay_results (id, message_id, owner_id, status, output, created_at) VALUES (?, ?, ?, 'done', '{\"weekly_remaining_percent\":100}', ?)")
    .run(randomUUID(), usageId, ownerId, now);
  const app = express();
  const router = express.Router();
  router.use(requireDeskCredential);
  router.post("/projects", requireDeskProjectCreate);
  router.use("/projects/:id", requireDeskProject);
  router.use(express.json());
  mountDeskStudio(router);
  router.use(handleDeskError);
  app.use("/api/desk/v1", router);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${address.port}/api/desk/v1`;
  let qaRequests = 0;
  let rejectReview = true;
  const upstream = http.createServer(async (req, res) => {
    for await (const chunk of req) void chunk;
    qaRequests += 1;
    res.writeHead(rejectReview ? 422 : 200, { "content-type": "application/json" });
    res.end(JSON.stringify(rejectReview
      ? { error: { message: "input rejected by content safety screening" } }
      : { choices: [{ message: { content: JSON.stringify({ approved: true, score: 90, reason: "approved after controller recovered" }) } }] }));
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  async function request(route: string, body: unknown, bearer = token, method = "POST") {
    const response = await fetch(`${baseUrl}${route}`, {
      method,
      headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json", "idempotency-key": randomUUID() },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() as Record<string, any> };
  }
  let projectId: string | undefined;
  try {
    const created = await request("/projects", {
      name: "Manager startup regression", tool_id: "cinemaflow", orchestrator: "cinema_manager", openai_agent_id: agentId, muse_recipients: [recipient],
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    projectId = created.body.project.id;
    assert.equal(created.body.project.manager.enabled, 1, "Cinema Manager projects must enable the selected orchestrator");
    const route = `/projects/${projectId}/manager`;
    assert.equal((await request(route, { action: "start" }, readerToken)).status, 404);
    db.prepare("INSERT INTO relay_desk_project_grants (credential_id, project_id, scope) VALUES (?, ?, 'read')").run(readerId, projectId);
    assert.equal((await request(route, { action: "start" }, readerToken)).status, 403);
    assert.equal((await request(route, { action: "bogus" })).status, 400);
    const frozen = await request(route, { action: "start" });
    assert.equal(frozen.status, 503, JSON.stringify(frozen.body));
    assert.equal(frozen.body.error, "submit_frozen");
    db.prepare("UPDATE relay_cinema_managers SET enabled = 0 WHERE project_id = ?").run(projectId);
    assert.equal((await request(route, { action: "start" })).status, 503);
    assert.equal((db.prepare("SELECT enabled FROM relay_cinema_managers WHERE project_id = ?").get(projectId) as { enabled: number }).enabled, 1);
    process.env.FREEZE_SUBMIT = "false";
    const noStoryboard = await request(route, { action: "start" });
    assert.equal(noStoryboard.status, 400, JSON.stringify(noStoryboard.body));
    assert.equal(noStoryboard.body.error, "storyboard_required");
    const saved = await request(`/projects/${projectId}/storyboard`, {
      expected_revision: created.body.project.state_revision,
      topic: "LED duck",
      scenes: [{ id: "scene-1", nameVi: "Duck", durationSeconds: 5, startPrompt: "Glowing duck", endPrompt: "Duck smiles", videoPrompt: "Duck glows" }],
    }, token, "PUT");
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    const started = await Promise.all([request(route, { action: "start" }), request(route, { action: "start" })]);
    for (const result of started) assert.equal(result.status, 200, JSON.stringify(result.body));
    await waitForIdleCinemaManagersForTest(projectId);
    const manager = db.prepare("SELECT status, progress_json FROM relay_cinema_managers WHERE project_id = ?").get(projectId) as { status: string; progress_json: string };
    assert.equal(manager.status, "running");
    const jobs = JSON.parse(manager.progress_json).jobs;
    assert.equal(Object.keys(jobs).length, 1, "Concurrent resumes must enqueue exactly one production job");
    const firstJobId = Object.keys(jobs)[0];
    assert.equal(jobs[firstJobId].node, "startFrame");
    const listed = await request(`/projects/${projectId}/jobs`, undefined, token, "GET");
    assert.equal(listed.status, 200);
    assert.equal(listed.body.jobs.length, 1, "Desk must list the real Cinema Manager job");
    assert.equal(listed.body.jobs[0].id, firstJobId);
    assert.equal(listed.body.jobs[0].scene_id, "scene-1");
    assert.equal(listed.body.jobs[0].node_type, "start");
    const fetched = await request(`/projects/${projectId}/jobs/${firstJobId}`, undefined, token, "GET");
    assert.equal(fetched.status, 200);
    assert.equal(fetched.body.job.id, firstJobId);
    assert.equal((await request(route, { action: "start" })).status, 200);
    await waitForIdleCinemaManagersForTest(projectId);
    const afterRepeat = db.prepare("SELECT progress_json FROM relay_cinema_managers WHERE project_id = ?").get(projectId) as { progress_json: string };
    assert.deepEqual(Object.keys(JSON.parse(afterRepeat.progress_json).jobs), [firstJobId]);
    const upstreamAddress = upstream.address() as { port: number };
    db.prepare("UPDATE relay_agents_openai SET base_url = ? WHERE id = ?")
      .run(`http://127.0.0.1:${upstreamAddress.port}/v1`, agentId);
    const file = saveGatewayFile({
      ownerId, uploaderKind: "owner", filename: "duck.png", mimeType: "image/png",
      buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jWocAAAAASUVORK5CYII=", "base64"),
    });
    db.prepare("UPDATE relay_messages SET status = 'done', completed_at = ? WHERE id = ?").run(new Date().toISOString(), firstJobId);
    db.prepare("INSERT INTO relay_results (id, message_id, owner_id, status, output) VALUES (?, ?, ?, 'done', ?)")
      .run(randomUUID(), firstJobId, ownerId, JSON.stringify({ file_paths: [file.gwPath] }));
    relayEvents.emitMessageResult(firstJobId);
    await waitForIdleCinemaManagersForTest(projectId);
    const afterQa = db.prepare("SELECT status, progress_json FROM relay_cinema_managers WHERE project_id = ?").get(projectId) as { status: string; progress_json: string };
    assert.equal(afterQa.status, "paused", "A content safety rejection must pause production");
    assert.equal(qaRequests, 1, "Content safety rejections must not be retried automatically");
    assert.ok(JSON.parse(afterQa.progress_json).pendingQa[firstJobId], "Keep the completed media pending QA");
    const afterSnapshot = await request(`/projects/${projectId}`, undefined, token, "GET");
    assert.match(afterSnapshot.body.project.manager.last_error, /content safety screening/);
    const qaJob = await request(`/projects/${projectId}/jobs/${firstJobId}`, undefined, token, "GET");
    assert.equal(qaJob.body.job.status, "running");
    assert.equal(qaJob.body.job.phase, "qa");
    assert.deepEqual(qaJob.body.job.result_asset_ids, [], "Unapproved media must not be treated as selected output");
    const legacyProgress = JSON.parse(afterQa.progress_json);
    legacyProgress.pendingQa = {};
    db.prepare("UPDATE relay_cinema_managers SET progress_json = ? WHERE project_id = ?")
      .run(JSON.stringify(legacyProgress), projectId);
    rejectReview = false;
    assert.equal((await request(route, { action: "start" })).status, 200);
    await waitForIdleCinemaManagersForTest(projectId);
    assert.equal(qaRequests, 2, "Resume must review the retained media once");
    const approved = await request(`/projects/${projectId}/jobs/${firstJobId}`, undefined, token, "GET");
    assert.equal(approved.body.job.status, "succeeded");
    assert.equal(approved.body.job.phase, "approved");
    assert.equal(approved.body.job.result_asset_ids.length, 1);
    const startJobs = db.prepare("SELECT COUNT(*) AS count FROM relay_cinema_jobs WHERE project_id = ? AND target_key = '0:startFrame'")
      .get(projectId) as { count: number };
    assert.equal(startJobs.count, 1, "Controller recovery must not regenerate the retained node");
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    if (projectId) {
      cancelProjectWaiters(projectId);
      await waitForIdleCinemaManagersForTest(projectId);
      await ensureStudioWorkspace(projectId, ownerId);
    }
    stopCinemaManagers();
    await new Promise<void>((resolve, reject) => upstream.close((error) => error ? reject(error) : resolve()));
    db.close();
  }
});
