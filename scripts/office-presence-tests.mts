import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

const dir = await mkdtemp(path.join(os.tmpdir(), "office-presence-"));
process.env.RELAY_DB_PATH = path.join(dir, "test.db");
process.env.RELAY_SIGNING_SECRET = "office-presence-test";
const owner = randomUUID();
process.env.RELAY_OWNER_ID = owner;
const { db } = await import("../server/src/db.js");
const { configureCinemaManager, cinemaManagerInfo, stopCinemaManagers } = await import("../server/src/cinemaManager.js");
const { registerOfficeRoutes } = await import("../server/src/office.js");
const require = createRequire(path.resolve(import.meta.dirname, "../server/package.json"));
const express = require("express");
const app = express();
registerOfficeRoutes(app);
const server = app.listen(0, "127.0.0.1");
await new Promise<void>((resolve) => server.once("listening", resolve));
const address = server.address() as { port: number };
const token = randomUUID();
const project = randomUUID();
const agent = randomUUID();
const recipient = randomUUID();
const now = new Date().toISOString();
const old = new Date(Date.now() - 149 * 60_000).toISOString();
const messageId = randomUUID();
try {
  db.prepare("INSERT INTO owner_users (id, email, password_hash, display_name) VALUES (?, 'office@test.local', 'hash', 'Owner')").run(owner);
  db.prepare("INSERT INTO owner_sessions (id, user_id, token_hash, expires_at) VALUES (?, ?, ?, ?)")
    .run(randomUUID(), owner, createHash("sha256").update(token).digest("hex"), new Date(Date.now() + 3600_000).toISOString());
  db.prepare("INSERT INTO relay_agents_openai (id, owner_id, name, base_url, model, api_key) VALUES (?, ?, 'Director', 'http://127.0.0.1:1', 'test', 'test')")
    .run(agent, owner);
  db.prepare("INSERT INTO relay_muses (id, owner_id, recipient, name, setup_done, last_claim_at, cap_image) VALUES (?, ?, ?, 'Worker', 1, ?, 1)")
    .run(randomUUID(), owner, recipient, now);
  db.prepare(`INSERT INTO relay_tool_projects
    (id, owner_id, tool_id, name, openai_agent_id, muse_recipients_json, state_json, created_at, updated_at)
    VALUES (?, ?, 'cinemaflow', 'Office presence', ?, ?, '{}', ?, ?)`)
    .run(project, owner, agent, JSON.stringify([recipient]), now, now);
  configureCinemaManager(project, owner, true);
  const manager = cinemaManagerInfo(project)!;
  const insertMessage = (id: string, action: string, prompt: string, createdAt: string) => {
    db.prepare(`INSERT INTO relay_messages
      (id, owner_id, recipient, action, params, status, nonce, expires_at, expires_at_unix, signature, created_at, completed_at)
      VALUES (?, ?, ?, ?, ?, 'done', ?, ?, ?, 'test', ?, ?)`)
      .run(id, owner, recipient, action, JSON.stringify({ prompt, thread_id: manager.conversation_id }),
        randomUUID(), now, Math.floor(Date.now() / 1000) + 1800, createdAt, createdAt);
  };
  insertMessage(messageId, "image", "A peaceful garden", old);
  const getWorker = async () => {
    const response = await fetch(`http://127.0.0.1:${address.port}/api/office/rooms/${project}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    return body.members.find((member: any) => member.member_kind === "muse");
  };
  let worker = await getWorker();
  assert.equal(worker.connection_state, "live");
  assert.equal(worker.muse_online, true);
  assert.equal(worker.live_status, "sleeping", "fresh polling cannot keep a worker awake 149 minutes after work");

  insertMessage(randomUUID(), "chat", "Agent, confirm standby for upcoming production work. Reply briefly with OK.", now);
  worker = await getWorker();
  assert.equal(worker.live_status, "sleeping", "standby ping must not wake the avatar");

  db.prepare("UPDATE relay_messages SET completed_at = ? WHERE id = ?").run(new Date(Date.now() - 5 * 60_000).toISOString(), messageId);
  worker = await getWorker();
  assert.equal(worker.live_status, "idle_awake", "real work within ten minutes keeps the worker awake");

  db.prepare("UPDATE relay_messages SET completed_at = ?, status = 'processing', claim_expires_at = ?, created_at = ? WHERE id = ?")
    .run(null, new Date(Date.now() + 20 * 60_000).toISOString(), now, messageId);
  worker = await getWorker();
  assert.equal(worker.live_status, "working", "a valid active claim keeps the worker at the desk");

  const progress = { epoch: 0, nodes: {}, pendingQa: {}, jobs: {
    [messageId]: { id: messageId, recipient, prompt: "Stale work", startedAt: Date.now() - 149 * 60_000 },
  } };
  db.prepare("UPDATE relay_cinema_managers SET status = 'paused', progress_json = ? WHERE project_id = ?")
    .run(JSON.stringify(progress), project);
  db.prepare("UPDATE relay_messages SET created_at = ?, claim_expires_at = ? WHERE id = ?").run(old, old, messageId);
  worker = await getWorker();
  assert.equal(worker.live_status, "sleeping", "paused manager and expired processing jobs cannot keep the avatar working");

  db.prepare("UPDATE relay_cinema_managers SET status = 'running' WHERE project_id = ?").run(project);
  worker = await getWorker();
  assert.equal(worker.live_status, "sleeping", "running manager cannot revive an expired job");
  console.log("PASS office presence: heartbeat, idle sleep, standby, recent work, active claims, paused and expired jobs");
} finally {
  stopCinemaManagers();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  db.close();
  await rm(dir, { recursive: true, force: true });
}
