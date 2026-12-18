/** Isolated Desk HTTP acceptance. Run after npm --prefix server run build. */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const root = path.resolve(import.meta.dirname, "..");
const Database = createRequire(path.join(root, "server/package.json"))("better-sqlite3");
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "relay-desk-test-"));
const allocatePort = net.createServer();
await new Promise<void>((resolve, reject) => {
  allocatePort.once("error", reject);
  allocatePort.listen(0, "127.0.0.1", resolve);
});
const port = (allocatePort.address() as net.AddressInfo).port;
await new Promise<void>((resolve, reject) => allocatePort.close((error) => error ? reject(error) : resolve()));
const base = `http://127.0.0.1:${port}`;
const desk = "/api/desk/v1";
const owner = {
  id: randomUUID(),
  email: "owner@desk-test.invalid",
  password: "Desk-Integration-Password",
};
let child: ChildProcess | undefined;
let logs = "";

async function start() {
  child = spawn(process.execPath, [path.join(root, "server/dist/index.js")], {
    cwd: root,
    env: {
      ...process.env,
      PORT: String(port),
      RELAY_DB_PATH: path.join(temp, "relay.db"),
      RELAY_OWNER_ID: owner.id,
      OWNER_EMAIL: owner.email,
      OWNER_PASSWORD: owner.password,
      OWNER_PASSWORD_HASH: "",
      RELAY_SIGNING_SECRET: "desk-isolated-test-signing-secret",
      PATCH_PRIVATE_KEY: "",
      PATCH_PUBLIC_KEY: "",
      PATCH_PRIVATE_KEY_PATH: path.join(temp, "unused.pem"),
      FREEZE_SUBMIT: "false",
      SHUTDOWN_GRACE_MS: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout?.on("data", (chunk) => { logs += String(chunk); });
  child.stderr?.on("data", (chunk) => { logs += String(chunk); });
  for (let attempt = 0; attempt < 200 && child.exitCode === null; attempt++) {
    if (await fetch(base + "/api/health").then((response) => response.ok, () => false)) return;
    await delay(100);
  }
  throw new Error(`Test server failed to start\n${logs}`);
}

async function stop() {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const terminated = new Promise<void>((resolve) => child?.once("exit", () => resolve()));
  child.kill("SIGTERM");
  await terminated;
}

async function request(
  method: string, url: string, token?: string, expected = 200, body?: unknown, key?: string,
) {
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (key) headers["Idempotency-Key"] = key;
  const response = await fetch(base + url, {
    method, headers, signal: AbortSignal.timeout(10_000),
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const content = await response.text();
  assert.equal(response.status, expected, `${method} ${url}: ${content}`);
  return JSON.parse(content);
}

async function pollAgent(token: string, seconds = 0) {
  const response = await fetch(base + "/functions/v1/claim_message", {
    method: "POST",
    headers: { "X-Relay-Token": token, "Content-Type": "application/json" },
    body: JSON.stringify({ wait_seconds: seconds }),
    signal: AbortSignal.timeout(10_000),
  });
  assert.equal(response.status, 200);
  return (await response.json()).message;
}

try {
  await start();
  const login = await request("POST", "/api/auth/login", undefined, 200, {
    email: owner.email, password: owner.password,
  });
  const admin = login.token as string;
  const writer = await request("POST", "/api/desk/credentials", admin, 201, {
    name: "Writer", can_create_projects: true,
  });
  const reader = await request("POST", "/api/desk/credentials", admin, 201, { name: "Reader" });
  const legacy = await request("POST", "/api/keys", admin, 201, { name: "Legacy" });

  assert.equal((await request("GET", desk + "/capabilities", writer.token)).can_create_projects, true);
  await request("GET", desk + "/capabilities", legacy.key, 401);
  await request("GET", desk + "/capabilities", admin, 401);
  await request("GET", "/v1/models", legacy.key);
  await request("GET", "/v1/models", writer.token, 401);
  const listed = await request("GET", "/api/desk/credentials", admin);
  assert.equal(listed.credentials.length, 2);
  assert.equal(listed.credentials.find((row: { id: string }) => row.id === writer.id)?.token, writer.token);
  await request("GET", "/api/desk/credentials", writer.token, 401);
  const disposable = await request("POST", "/api/desk/credentials", admin, 201, { name: "Disposable" });
  const disposableUrl = "/api/desk/credentials/" + disposable.id;
  await request("DELETE", disposableUrl, writer.token, 401);
  await request("DELETE", disposableUrl, admin);
  await request("GET", desk + "/capabilities", disposable.token, 401);
  const afterDeletion = await request("GET", "/api/desk/credentials", admin);
  assert.equal(afterDeletion.credentials.length, 2);
  console.log("PASS Desk credentials are isolated from owner sessions and /v1 keys");

  const recipient = randomUUID();
  const imageAgentId = randomUUID();
  const agentToken = randomUUID();
  const fixture = new Database(path.join(temp, "relay.db"));
  fixture.prepare(
    `INSERT INTO relay_muses (id, owner_id, recipient, name, token_hash, setup_done, last_claim_at)
     VALUES (?, ?, ?, ?, ?, 1, ?)`,
  ).run(randomUUID(), owner.id, recipient, "Fixture", createHash("sha256").update(agentToken).digest("hex"), new Date().toISOString());
  fixture.prepare(`
    INSERT INTO relay_agents_openai (id, owner_id, name, base_url, model, api_key, modality)
    VALUES (?, ?, 'Fixture image fallback', 'http://127.0.0.1', 'fixture-image', 'fixture-key', 'image')
  `).run(imageAgentId, owner.id);
  fixture.close();
  const draft = { name: "Desk acceptance", orchestrator: "desk", tool_id: "cinemaflow" };
  await request("POST", desk + "/projects", reader.token, 403, draft, "project-key");
  await request("POST", desk + "/projects", writer.token, 400, draft);
  const [first, second] = await Promise.all([
    request("POST", desk + "/projects", writer.token, 201, draft, "project-key"),
    request("POST", desk + "/projects", writer.token, 201, {
      orchestrator: draft.orchestrator, name: draft.name, tool_id: draft.tool_id,
    }, "project-key"),
  ]);
  assert.equal(first.project.id, second.project.id);
  assert.deepEqual(first.project.muse_recipients, [recipient]);
  assert.equal(first.project.state.imageAgentId, imageAgentId);
  const project = `${desk}/projects/${first.project.id}`;
  await request("POST", desk + "/projects", writer.token, 409, { ...draft, name: "Other" }, "project-key");
  const web = await request("GET", `/api/tools/projects/${first.project.id}`, admin);
  assert.equal(web.project.id, first.project.id);
  const webProjectUrl = `/api/tools/projects/${first.project.id}`;
  await request("PATCH", webProjectUrl, admin, 200, {
    state: { ...web.project.state, aspectRatio: "16:9", genCountPerNode: 3, videoGenCountPerNode: 6, defaultVideoDuration: 7 },
    base_state_revision: web.project.state_revision,
  });
  assert.deepEqual((await request("GET", project, writer.token)).project.config, {
    aspect_ratio: "16:9",
    image_count: 3,
    video_count: 6,
    video_duration: 7,
    quality_tier: "fast",
    qa_mode: "none",
    quality_requirements: {
      capable_image_count: 1,
      live_image_count: 1,
      capable_video_count: 1,
      live_video_count: 1,
      image_min_workers: 1,
      video_min_workers: 1,
      image_threshold_reachable: true,
      video_threshold_reachable: true,
    },
  });
  await request("PATCH", project + "/config", writer.token, 200, { video_count: 1 });
  const ingredients = await request("POST", desk + "/projects", writer.token, 201, {
    name: "Ingredients acceptance",
  }, "ingredients-project");
  assert.equal(ingredients.project.tool_id, "ingredients");
  const ingredientProjects = await request("GET", "/api/tools/projects?tool_id=ingredients", admin);
  assert.deepEqual(ingredientProjects.projects.map((row: { id: string }) => row.id), [ingredients.project.id]);
  const deskList = await request("GET", desk + "/projects", writer.token);
  assert.ok(deskList.projects.some((row: { id: string }) => row.id === first.project.id));
  const deskIngredientsList = await request("GET", desk + "/projects?tool_id=ingredients", writer.token);
  assert.deepEqual(deskIngredientsList.projects.map((row: { id: string }) => row.id), [ingredients.project.id]);
  console.log("PASS concurrent creates share one Studio project and detect conflicting replay");

  await request("GET", project, reader.token, 404);
  await request("GET", project + "/jobs", reader.token, 404);
  await request("GET", project + "/assets", reader.token, 404);
  await request("GET", project + "/groups", reader.token, 404);
  const grant = `/api/desk/credentials/${reader.id}/projects/${first.project.id}`;
  await request("PUT", grant, admin, 200, { scope: "read" });
  assert.equal((await request("GET", project, reader.token)).project.id, first.project.id);
  await request("PATCH", project, reader.token, 403, { name: "Forbidden" });
  await request("POST", project + "/jobs", reader.token, 403, {}, "forbidden-job");
  await request("POST", `/api/desk/credentials/${reader.id}/revoke`, admin);
  await request("GET", project, reader.token, 401);
  console.log("PASS project grants, read/write separation and revocation");

  const sceneId = "scene-one";
  const currentRev = (await request("GET", project, writer.token)).project.state_revision;
  const board = {
    expected_revision: currentRev,
    scenes: [{
      id: sceneId, nameVi: "Scene one", role: "hook", durationSeconds: 5,
      startPrompt: "A blue square", videoPrompt: "A blue square moves slowly",
    }],
  };
  await request("PUT", project + "/storyboard", writer.token, 200, board);
  await request("PUT", project + "/storyboard", writer.token, 409, board);
  console.log("PASS storyboard revision detects stale writes");

  // 6000-char Vietnamese prompt acceptance and 6001-char rejection
  const latestAfterBoard = await request("GET", project, writer.token);
  const viPrompt6000 = "á".repeat(6000);
  await request("PUT", project + "/storyboard", writer.token, 200, {
    expected_revision: latestAfterBoard.project.state_revision,
    scenes: [{
      id: sceneId, nameVi: "Scene one", role: "hook", durationSeconds: 5,
      startPrompt: viPrompt6000, videoPrompt: "A blue square moves slowly",
    }],
  });
  const latestAfter6000 = await request("GET", project, writer.token);
  await request("PUT", project + "/storyboard", writer.token, 400, {
    expected_revision: latestAfter6000.project.state_revision,
    scenes: [{
      id: sceneId, nameVi: "Scene one", role: "hook", durationSeconds: 5,
      startPrompt: "á".repeat(6001), videoPrompt: "A blue square moves slowly",
    }],
  });
  console.log("PASS 6000-char Vietnamese prompt accepted and 6001-char rejected");

  const other = await request("POST", desk + "/projects", writer.token, 201, { ...draft, name: "Other" }, "other-project");
  const otherProject = `${desk}/projects/${other.project.id}`;
  const content = "isolated export fixture";
  const uploadAsset = (body: string) => fetch(base + project + "/assets", {
    method: "POST", signal: AbortSignal.timeout(10_000),
    headers: {
      Authorization: `Bearer ${writer.token}`,
      "Content-Type": "application/octet-stream",
      "X-Mime-Type": "text/plain",
      "X-File-Name": encodeURIComponent("Bản xuất.txt"),
      "X-Asset-Kind": "export",
      "X-Scene-Id": sceneId,
      "Idempotency-Key": "upload",
    },
    body,
  });
  const [upload, duplicateUpload] = await Promise.all([uploadAsset(content), uploadAsset(content)]);
  assert.equal(upload.status, 201, `Asset upload returned ${upload.status}`);
  assert.equal(duplicateUpload.status, 201);
  const asset = await upload.json();
  assert.equal((await duplicateUpload.json()).id, asset.id);
  assert.equal((await uploadAsset(content + " changed")).status, 409);
  const download = await fetch(base + project + "/assets/" + asset.id, {
    headers: { Authorization: `Bearer ${writer.token}` },
  });
  assert.equal(download.status, 200);
  assert.equal(await download.text(), content);
  await request("GET", otherProject + "/assets/" + asset.id, writer.token, 404);
  console.log("PASS export attachment downloads only from its own project");

  const group = await request("POST", project + "/groups", writer.token, 201, {
    name: "Acceptance group", members: [{ muse_recipient: recipient, name: "Fixture" }],
  }, "group");
  const messages = project + "/groups/" + group.id + "/messages";
  await request("GET", otherProject + "/groups/" + group.id, writer.token, 404);
  await request("POST", messages, writer.token, 201, { text: "Hello without a mention" }, "message");
  const history = await request("GET", messages, writer.token);
  assert.ok(history.items.some((item: { text: string }) => item.text === "Hello without a mention"));
  assert.equal(await pollAgent(agentToken), null);
  const mention = { text: "@Fixture hello", reference_asset_ids: [asset.id] };
  const [firstMention, repeatedMention] = await Promise.all([
    request("POST", messages, writer.token, 201, mention, "mentioned-message"),
    request("POST", messages, writer.token, 201, mention, "mentioned-message"),
  ]);
  assert.deepEqual(firstMention.message_ids, repeatedMention.message_ids);
  const groupClaim = await pollAgent(agentToken);
  assert.equal(groupClaim?.id, firstMention.message_ids[0]);
  assert.equal(groupClaim?.action, "chat");
  assert.equal(groupClaim?.params.reference_file_paths.length, 1);
  const groupResult = await fetch(base + "/functions/v1/submit_result", {
    method: "POST",
    headers: { "X-Relay-Token": agentToken, "Content-Type": "application/json" },
    body: JSON.stringify({
      message_id: groupClaim.id, claim_id: groupClaim.claim_id, status: "done",
      output: { text: "Fixture reply" },
    }),
  });
  assert.equal(groupResult.status, 200);
  assert.equal(await pollAgent(agentToken), null);
  console.log("PASS project group history and same-key mention dispatch, with no dispatch for unmentioned text");

  const mediaRequest = { scene_id: sceneId, kind: "video" };
  await request("PUT", otherProject + "/storyboard", writer.token, 200, board);
  await request("POST", otherProject + "/jobs", writer.token, 404, {
    ...mediaRequest, reference_asset_ids: [asset.id],
  }, "foreign-resource");
  const jobRequests = await Promise.all([
    request("POST", project + "/jobs", writer.token, 202, mediaRequest, "video"),
    request("POST", project + "/jobs", writer.token, 202, mediaRequest, "video"),
  ]);
  const jobId = jobRequests[0].job_id;
  assert.equal(jobRequests[1].job_id, jobId);
  const jobUrl = project + "/jobs/" + jobId;
  await request("GET", otherProject + "/jobs/" + jobId, writer.token, 404);
  await request("PATCH", project, writer.token, 409, { orchestrator: "cinema_manager" });

  const claimed = await pollAgent(agentToken, 5);
  assert.equal(claimed?.action, "video");
  assert.equal(claimed?.params.prompt, board.scenes[0]?.videoPrompt);
  assert.equal((await request("GET", jobUrl, writer.token)).job.status, "running");
  console.log("PASS concurrent job requests share one dispatch and lock orchestration");

  await stop();
  await start();
  const replay = await request("POST", desk + "/projects", writer.token, 201, draft, "project-key");
  assert.equal(replay.project.id, first.project.id);
  assert.equal((await request("POST", project + "/jobs", writer.token, 202, mediaRequest, "video")).job_id, jobId);
  assert.equal((await request("GET", jobUrl, writer.token)).job.status, "running");
  const afterRestart = new Database(path.join(temp, "relay.db"), { readonly: true });
  assert.equal(afterRestart.prepare(
    "SELECT COUNT(*) AS count FROM relay_messages WHERE owner_id = ? AND recipient = ? AND action = 'video'",
  ).get(owner.id, recipient).count, 1);
  afterRestart.close();
  await request("GET", project, reader.token, 401);
  console.log("PASS restart preserves active job, replay identities and revocation");

  const rendered = Buffer.from("Synthetic video output for the isolated HTTP fixture");
  const resultUpload = await fetch(base + "/functions/v1/upload", {
    method: "POST",
    headers: {
      "X-Relay-Token": agentToken,
      "Content-Type": "application/octet-stream",
      "X-File-Name": "generated.mp4",
      "X-Message-Id": claimed.id,
      "X-Claim-Id": claimed.claim_id,
      "X-Content-Sha256": createHash("sha256").update(rendered).digest("hex"),
    },
    body: rendered,
  });
  assert.equal(resultUpload.status, 201);
  const output = await resultUpload.json();
  const result = await fetch(base + "/functions/v1/submit_result", {
    method: "POST",
    headers: { "X-Relay-Token": agentToken, "Content-Type": "application/json" },
    body: JSON.stringify({
      message_id: claimed.id, claim_id: claimed.claim_id, status: "done",
      output: { file_paths: [output.gw_path] },
    }),
  });
  assert.equal(result.status, 200);
  let finished = (await request("GET", jobUrl, writer.token)).job;
  for (let attempt = 0; attempt < 100 && finished.status === "running"; attempt++) {
    await delay(50);
    finished = (await request("GET", jobUrl, writer.token)).job;
  }
  assert.equal(finished.status, "succeeded", JSON.stringify(finished));
  assert.equal(finished.result_asset_ids.length, 1);
  const jobAsset = await fetch(base + project + "/assets/" + finished.result_asset_ids[0], {
    headers: { Authorization: `Bearer ${writer.token}` },
  });
  assert.equal(jobAsset.status, 200);
  assert.deepEqual(Buffer.from(await jobAsset.arrayBuffer()), rendered);
  assert.ok((await request("GET", `/api/tools/projects/${first.project.id}/jobs?include_history=1`, admin)).jobs.some(
    (job: { id: string }) => job.id === jobId,
  ));
  console.log("PASS synthetic video completion becomes a shared Studio job and downloadable asset");

  const anotherJob = await request("POST", project + "/jobs", writer.token, 202, mediaRequest, "another-video");
  const anotherUrl = project + "/jobs/" + anotherJob.job_id;
  const cancelled = (await request("POST", anotherUrl + "/cancel", writer.token)).job;
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.cancellation_requested, true);
  assert.equal((await request("GET", anotherUrl, writer.token)).job.status, "cancelled");
  await request("PATCH", project, writer.token, 200, { orchestrator: "cinema_manager" });
  await request("POST", project + "/jobs", writer.token, 409, mediaRequest, "manager-owns-project");
  console.log("PASS cancellation is visible and Desk enqueue respects orchestration");

  await request("PATCH", project, writer.token, 200, { orchestrator: "desk" });
  const activeJob = await request("POST", project + "/jobs", writer.token, 202, mediaRequest, "claimed-video");
  let activeClaim = await pollAgent(agentToken, 2);
  for (let attempt = 0; attempt < 4 && activeClaim?.action !== "video"; attempt++) {
    activeClaim = await pollAgent(agentToken, 2);
  }
  assert.equal(activeClaim?.action, "video");
  const activeCancel = await request("POST", project + "/jobs/" + activeJob.job_id + "/cancel", writer.token);
  assert.equal(activeCancel.job.status, "cancelled");
  assert.equal(activeCancel.job.cancellation_requested, true);
  await request("PATCH", project, writer.token, 409, { orchestrator: "cinema_manager" });
  await request("POST", project + "/jobs", writer.token, 409, mediaRequest, "claimed-retry");
  console.log("PASS claimed work holds orchestration and prevents duplicate generation after cancellation");
} catch (error) {
  console.error(logs);
  throw error;
} finally {
  await stop();
  fs.rmSync(temp, { recursive: true, force: true });
}
