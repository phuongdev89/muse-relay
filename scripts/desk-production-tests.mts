/** Isolated Desk production session, ping-pong, group chat, and Canvas control acceptance tests. */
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
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "relay-desk-prod-test-"));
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
  email: "owner@desk-prod.invalid",
  password: "Desk-Production-Password",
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
      RELAY_SIGNING_SECRET: "desk-prod-isolated-test-signing-secret",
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
  method: string,
  url: string,
  token?: string,
  expected = 200,
  body?: unknown,
  extraHeaders: Record<string, string> = {},
) {
  const headers: Record<string, string> = { ...extraHeaders };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(base + url, {
    method,
    headers,
    signal: AbortSignal.timeout(10_000),
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const content = await response.text();
  assert.equal(response.status, expected, `${method} ${url}: ${content}`);
  return JSON.parse(content);
}

try {
  await start();
  const login = await request("POST", "/api/auth/login", undefined, 200, {
    email: owner.email,
    password: owner.password,
  });
  const admin = login.token as string;
  const writer = await request("POST", "/api/desk/credentials", admin, 201, {
    name: "Desk Agent",
    can_create_projects: true,
  });

  // Seed a Muse so project creation & group roster work.
  const recipient = randomUUID();
  const agentToken = randomUUID();
  const db = new Database(path.join(temp, "relay.db"));
  db.prepare(
    `INSERT INTO relay_muses (id, owner_id, recipient, name, token_hash, setup_done, last_claim_at)
     VALUES (?, ?, ?, ?, ?, 1, ?)`,
  ).run(randomUUID(), owner.id, recipient, "Worker1", createHash("sha256").update(agentToken).digest("hex"), new Date().toISOString());

  // 1. Create project & group, start session
  const created = await request("POST", desk + "/projects", writer.token, 201, {
    name: "Desk Production QA",
    orchestrator: "desk",
  }, { "Idempotency-Key": "create-proj" });
  const projectId = created.project.id as string;
  const projectUrl = `${desk}/projects/${projectId}`;
  const ownerProjUrl = `/api/tools/projects/${projectId}`;

  const group = await request("POST", projectUrl + "/groups", writer.token, 201, {
    name: "Desk QA Group",
    members: [{ muse_recipient: recipient, name: "Worker1" }],
  }, { "Idempotency-Key": "create-group" });

  const launchId = randomUUID();
  const started = await request("POST", projectUrl + "/production/start", writer.token, 200, {
    launch_id: launchId,
    group_id: group.id,
  });
  assert.equal(started.production.status, "active");
  assert.equal(started.production.connected, true);
  assert.ok(started.session_id);
  assert.ok(started.challenge);

  // Idempotent replay with same launch_id works; different launch_id fails
  const replayed = await request("POST", projectUrl + "/production/start", writer.token, 200, {
    launch_id: launchId,
    group_id: group.id,
  });
  assert.equal(replayed.session_id, started.session_id);
  await request("POST", projectUrl + "/production/start", writer.token, 409, {
    launch_id: randomUUID(),
    group_id: group.id,
  });

  // Owner manual writes are locked while Desk is active
  await request("PATCH", ownerProjUrl, admin, 409, { name: "Blocked Manual" });

  // Heartbeat rotates challenge, supports previous_challenge retry, rejects bad challenge
  const hb1 = await request("POST", projectUrl + "/production/heartbeat", writer.token, 200, {
    session_id: started.session_id,
    challenge: started.challenge,
  });
  assert.notEqual(hb1.challenge, started.challenge);
  const hbRetry = await request("POST", projectUrl + "/production/heartbeat", writer.token, 200, {
    session_id: started.session_id,
    challenge: started.challenge,
  });
  assert.equal(hbRetry.challenge, hb1.challenge);
  await request("POST", projectUrl + "/production/heartbeat", writer.token, 409, {
    session_id: started.session_id,
    challenge: "invalid-challenge",
  });
  console.log("PASS 1. Session start, launch idempotency, owner lock, and ping-pong challenge rotation");

  // 2. Pause from owner button, manual edit while paused, Resume with revision sync
  const paused = await request("POST", ownerProjUrl + "/production", admin, 200, {
    session_id: started.session_id,
    command_sequence: 0,
    action: "pause",
  });
  assert.equal(paused.production.status, "paused");
  assert.equal(paused.production.command_sequence, 1);

  // Owner manual edit succeeds while paused
  const manualEdit = await request("PATCH", ownerProjUrl, admin, 200, {
    name: "Desk Production QA (Edited)",
  });
  const editedRevision = manualEdit.project.state_revision as number;

  // Desk receives pause command via pong and acks it
  const hbPause = await request("POST", projectUrl + "/production/heartbeat", writer.token, 200, {
    session_id: started.session_id,
    challenge: hb1.challenge,
  });
  assert.deepEqual(hbPause.commands, [{ sequence: 1, action: "pause" }]);

  // Desk write is rejected while paused
  await request("PUT", projectUrl + "/storyboard", writer.token, 409, {
    expected_revision: editedRevision,
    scenes: [{ id: "s1", nameVi: "S1", role: "hook", durationSeconds: 5, startPrompt: "A", videoPrompt: "B" }],
  }, { "X-Desk-Session": started.session_id });

  const hbPauseAck = await request("POST", projectUrl + "/production/heartbeat", writer.token, 200, {
    session_id: started.session_id,
    challenge: hbPause.challenge,
    ack_command: 1,
  });
  assert.deepEqual(hbPauseAck.commands, []);
  assert.equal(hbPauseAck.production.status, "paused");

  // Owner requests Resume -> resume_pending
  const resumeReq = await request("POST", ownerProjUrl + "/production", admin, 200, {
    session_id: started.session_id,
    command_sequence: 1,
    action: "resume",
  });
  assert.equal(resumeReq.production.status, "resume_pending");
  assert.equal(resumeReq.production.command_sequence, 2);

  const hbResumeCmd = await request("POST", projectUrl + "/production/heartbeat", writer.token, 200, {
    session_id: started.session_id,
    challenge: hbPauseAck.challenge,
  });
  assert.deepEqual(hbResumeCmd.commands, [{ sequence: 2, action: "resume" }]);

  // Stale resume_revision is rejected
  await request("POST", projectUrl + "/production/heartbeat", writer.token, 409, {
    session_id: started.session_id,
    challenge: hbResumeCmd.challenge,
    ack_command: 2,
    resume_revision: editedRevision - 1,
  });

  // Synced resume_revision activates Desk again
  const hbResumeAck = await request("POST", projectUrl + "/production/heartbeat", writer.token, 200, {
    session_id: started.session_id,
    challenge: hbResumeCmd.challenge,
    ack_command: 2,
    resume_revision: editedRevision,
  });
  assert.equal(hbResumeAck.production.status, "active");
  await request("PATCH", ownerProjUrl, admin, 409, { name: "Blocked Again" });
  console.log("PASS 2. Pause unlocks manual edits, Resume requires synced Canvas revision");

  // 3. Group chat owner messages, ordering, claim/effect dedup, pause from chat, reply identity
  const otherGroup = await request("POST", "/api/groups", admin, 201, {
    name: "Unrelated Group",
    members: [{ muse_recipient: recipient, name: "Worker1" }],
  });
  await request("POST", "/api/messages/submit", admin, 201, {
    group_id: otherGroup.id,
    action: "chat",
    params: { prompt: "Ignore me from other group" },
  });
  await request("POST", "/api/messages/submit", admin, 201, {
    group_id: group.id,
    action: "chat",
    params: { prompt: "First owner instruction" },
  });
  await request("POST", "/api/messages/submit", admin, 201, {
    group_id: group.id,
    action: "chat",
    params: { prompt: "Second owner instruction" },
  });

  const hbChat = await request("POST", projectUrl + "/production/heartbeat", writer.token, 200, {
    session_id: started.session_id,
    challenge: hbResumeAck.challenge,
  });
  assert.equal(hbChat.messages.length, 2);
  assert.equal(hbChat.messages[0].text, "First owner instruction");
  assert.equal(hbChat.messages[0].can_produce, true);
  assert.equal(hbChat.messages[1].text, "Second owner instruction");

  // Out-of-order claim is rejected
  await request(
    "POST",
    `${projectUrl}/production/messages/${hbChat.messages[1].id}/claim`,
    writer.token,
    409,
    {},
    { "X-Desk-Session": started.session_id },
  );

  // Claim first message in order
  const claimed1 = await request(
    "POST",
    `${projectUrl}/production/messages/${hbChat.messages[0].id}/claim`,
    writer.token,
    200,
    {},
    { "X-Desk-Session": started.session_id },
  );
  assert.equal(claimed1.message.id, hbChat.messages[0].id);

  // Effect tied to owner message succeeds once and rejects duplicate attempt
  await request("PUT", projectUrl + "/storyboard", writer.token, 200, {
    expected_revision: editedRevision,
    scenes: [{ id: "s1", nameVi: "Scene 1", role: "hook", durationSeconds: 5, startPrompt: "A", videoPrompt: "B" }],
  }, {
    "X-Desk-Session": started.session_id,
    "X-Desk-Owner-Message": hbChat.messages[0].id,
  });
  await request("PUT", projectUrl + "/storyboard", writer.token, 409, {
    expected_revision: editedRevision,
    scenes: [{ id: "s1", nameVi: "Scene 1", role: "hook", durationSeconds: 5, startPrompt: "A", videoPrompt: "B" }],
  }, {
    "X-Desk-Session": started.session_id,
    "X-Desk-Owner-Message": hbChat.messages[0].id,
    "Idempotency-Key": "dup-effect",
  });

  // Pause via group chat control and reply as Desk agent
  const chatPaused = await request("POST", projectUrl + "/production/control", writer.token, 200, {
    session_id: started.session_id,
    message_id: hbChat.messages[0].id,
    action: "pause",
  });
  assert.equal(chatPaused.production.status, "paused");

  await request(
    "POST",
    `${projectUrl}/production/messages/${hbChat.messages[0].id}/complete`,
    writer.token,
    200,
    { text: "Đã tạm dừng theo yêu cầu của bạn." },
    { "X-Desk-Session": started.session_id },
  );
  const groupHistory = await request("GET", projectUrl + "/groups/" + group.id + "/messages", writer.token);
  assert.ok(groupHistory.items.some((item: { text: string; from_name: string }) =>
    item.text === "Đã tạm dừng theo yêu cầu của bạn." && item.from_name === "Desk Agent",
  ));

  // Message sent while paused has can_produce: false and does not auto-resume
  await request("POST", "/api/messages/submit", admin, 201, {
    group_id: group.id,
    action: "chat",
    params: { prompt: "Question while paused" },
  });
  const hbWhilePaused = await request("POST", projectUrl + "/production/heartbeat", writer.token, 200, {
    session_id: started.session_id,
    challenge: hbChat.challenge,
  });
  assert.equal(hbWhilePaused.production.status, "paused");
  const pausedMsg = hbWhilePaused.messages.find((m: { text: string }) => m.text === "Question while paused");
  assert.equal(pausedMsg?.can_produce, false);
  console.log("PASS 3. Group chat inbox ordering, effect dedup, chat pause, Desk reply identity, and paused non-production");

  // 4. Stop supersedes pending Resume and terminates session
  const seqNow = hbWhilePaused.production.command_sequence as number;
  await request("POST", ownerProjUrl + "/production", admin, 200, {
    session_id: started.session_id,
    command_sequence: seqNow,
    action: "resume",
  });
  const stoppedReq = await request("POST", ownerProjUrl + "/production", admin, 200, {
    session_id: started.session_id,
    command_sequence: seqNow + 1,
    action: "stop",
  });
  assert.equal(stoppedReq.production.status, "stop_pending");

  const hbStopCmd = await request("POST", projectUrl + "/production/heartbeat", writer.token, 200, {
    session_id: started.session_id,
    challenge: hbWhilePaused.challenge,
  });
  assert.deepEqual(hbStopCmd.commands, [{ sequence: seqNow + 2, action: "stop" }]);

  const hbStopAck = await request("POST", projectUrl + "/production/heartbeat", writer.token, 200, {
    session_id: started.session_id,
    challenge: hbStopCmd.challenge,
    ack_command: seqNow + 2,
  });
  assert.equal(hbStopAck.production.status, "stopped");

  // Old session cannot extend lease or accept new challenges after stop
  const stopReplay = await request("POST", projectUrl + "/production/heartbeat", writer.token, 200, {
    session_id: started.session_id,
    challenge: hbStopCmd.challenge,
  });
  assert.equal(stopReplay.production.status, "stopped");
  assert.equal(stopReplay.challenge, null);
  await request("POST", projectUrl + "/production/heartbeat", writer.token, 409, {
    session_id: started.session_id,
    challenge: "new-challenge-after-stop",
  });
  await request("PATCH", ownerProjUrl, admin, 200, { name: "Manual After Stop" });
  console.log("PASS 4. Stop supersedes Resume, terminates ping-pong, and leaves Canvas manual");

  // 5. New session & lease expiry (disconnected)
  const restarted = await request("POST", projectUrl + "/production/start", writer.token, 200, {
    launch_id: randomUUID(),
    group_id: group.id,
  });
  assert.equal(restarted.production.status, "active");
  db.prepare("UPDATE relay_desk_production_sessions SET expires_ms = ? WHERE project_id = ?")
    .run(Date.now() - 5_000, projectId);
  const disconnected = await request("GET", ownerProjUrl + "/production", admin);
  assert.equal(disconnected.production.status, "disconnected");
  assert.equal(disconnected.production.connected, false);
  await request("PATCH", ownerProjUrl, admin, 200, { name: "Manual After Disconnect" });
  db.close();
  console.log("PASS 5. Lease expiry transitions to disconnected and restores manual Canvas control");
  console.log("ALL DESK PRODUCTION TESTS PASSED");
} finally {
  await stop();
  fs.rmSync(temp, { recursive: true, force: true });
}
