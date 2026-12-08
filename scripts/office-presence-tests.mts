import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

const dir = await mkdtemp(path.join(os.tmpdir(), "office-presence-"));
process.env.RELAY_DB_PATH = path.join(dir, "test.db");
process.env.RELAY_SIGNING_SECRET = "office-presence-test";
process.env.OWNER_DISPLAY_NAME = "Boss Env Name";
const owner = randomUUID();
process.env.RELAY_OWNER_ID = owner;
const { db } = await import("../server/src/db.js");
const { configureCinemaManager, cinemaManagerInfo, ensureCinemaManagerConversation, stopCinemaManagers } = await import("../server/src/cinemaManager.js");
const { registerOfficeRoutes, recordOfficeApprovalsFromStateDiff } = await import("../server/src/office.js");
const { mountOwnerApi } = await import("../server/src/ownerApi.js");
const { mountTools } = await import("../server/src/tools.js");
const require = createRequire(path.resolve(import.meta.dirname, "../server/package.json"));
const express = require("express");
const app = express();
registerOfficeRoutes(app);
mountOwnerApi(app);
mountTools(app);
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
  assert.equal(worker.live_status, "idle_awake", "fresh polling matches sidebar Live even with no recent work");

  const report = db.prepare(`INSERT INTO relay_reported_status (muse_id, status, at)
    SELECT id, ?, ? FROM relay_muses WHERE recipient = ?
    ON CONFLICT(muse_id) DO UPDATE SET status = excluded.status, at = excluded.at`);
  report.run("Sleep", now, recipient);
  assert.equal((await getWorker()).live_status, "sleeping");
  report.run("Live", now, recipient);
  assert.equal((await getWorker()).live_status, "idle_awake");
  report.run("Live", old, recipient);
  assert.equal((await getWorker()).connection_state, "offline");
  db.prepare("DELETE FROM relay_reported_status").run();

  insertMessage(randomUUID(), "chat", "Agent, confirm standby for upcoming production work. Reply briefly with OK.", now);
  worker = await getWorker();
  assert.equal(worker.live_status, "idle_awake", "a Live worker stays idle after standby ping");

  db.prepare("UPDATE relay_messages SET completed_at = ? WHERE id = ?").run(new Date(Date.now() - 5 * 60_000).toISOString(), messageId);
  worker = await getWorker();
  assert.equal(worker.live_status, "idle_awake", "real work within ten minutes keeps the worker awake");

  db.prepare("UPDATE relay_messages SET completed_at = ?, status = 'processing', claim_expires_at = ?, created_at = ? WHERE id = ?")
    .run(null, new Date(Date.now() + 20 * 60_000).toISOString(), now, messageId);
  worker = await getWorker();
  assert.equal(worker.live_status, "working", "a valid active claim keeps the worker active");
  assert.equal(worker.active_jobs_count, 1, "active claim sets active_jobs_count to 1 in room");
  assert.equal(worker.active_action, "image", "room presence identifies the active image claim");

  const progress = { epoch: 0, nodes: {}, pendingQa: {}, jobs: {
    [messageId]: { id: messageId, recipient, prompt: "Stale work", startedAt: Date.now() - 149 * 60_000 },
  } };
  db.prepare("UPDATE relay_cinema_managers SET status = 'paused', progress_json = ? WHERE project_id = ?")
    .run(JSON.stringify(progress), project);
  db.prepare("UPDATE relay_messages SET created_at = ?, claim_expires_at = ? WHERE id = ?").run(old, old, messageId);
  worker = await getWorker();
  assert.equal(worker.live_status, "idle_awake", "expired jobs do not override the Live connection");
  assert.equal(worker.active_jobs_count, 0, "expired processing job gives active_jobs_count = 0 in room");

  db.prepare("UPDATE relay_cinema_managers SET status = 'running' WHERE project_id = ?").run(project);
  worker = await getWorker();
  assert.equal(worker.live_status, "idle_awake", "running manager cannot revive an expired job");
  assert.equal(worker.active_jobs_count, 0);

  // ---- Fleet-wide Office endpoint (GET /api/office/fleet) ----
  const unauthFleet = await fetch(`http://127.0.0.1:${address.port}/api/office/fleet`);
  assert.equal(unauthFleet.status, 401, "fleet endpoint requires owner auth");

  const secondRecipient = randomUUID();
  const secondMuseCreatedAt = new Date(Date.now() + 1000).toISOString();
  db.prepare(
    "INSERT INTO relay_muses (id, owner_id, recipient, name, setup_done, last_claim_at, cap_image, created_at) VALUES (?, ?, ?, 'Artist', 1, ?, 1, ?)",
  ).run(randomUUID(), owner, secondRecipient, now, secondMuseCreatedAt);

  // Another owner's Muse must never leak into this owner's fleet
  const otherOwner = randomUUID();
  db.prepare(
    "INSERT INTO relay_muses (id, owner_id, recipient, name, setup_done, last_claim_at, cap_image) VALUES (?, ?, ?, 'Outsider', 1, ?, 1)",
  ).run(randomUUID(), otherOwner, randomUUID(), now);

  const getFleet = async () => {
    const response = await fetch(`http://127.0.0.1:${address.port}/api/office/fleet`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(response.status, 200);
    return (await response.json()) as any;
  };

  let fleet = await getFleet();
  assert.equal(fleet.room.project_id, "fleet");
  assert.equal(fleet.room.room_title, "Agent Office 3D");
  assert.equal(fleet.room.conversation_id, null);
  assert.deepEqual(fleet.tasks, []);
  assert.deepEqual(fleet.pendingApprovals, []);
  assert.equal(fleet.approvedDocsCount, 0);
  assert.equal(fleet.conversation, null);
  assert.equal(fleet.chatProject, null);
  assert.equal(fleet.director, null);
  assert.equal(fleet.members.length, 2, "fleet includes all owner Muses even without a project");
  assert.equal(fleet.members[0].display_name, "Worker");
  assert.equal(fleet.members[0].active_jobs_count, 0, "sleeping fleet Muse has active_jobs_count = 0");
  assert.equal(fleet.members[1].display_name, "Artist");
  assert.equal(fleet.members[1].active_jobs_count, 0, "idle/sleeping fleet Muse has active_jobs_count = 0");
  assert.equal(fleet.members[1].project_id, "fleet");
  assert.equal(fleet.members[1].member_kind, "muse");
  assert.equal(fleet.members[1].role_label, "Specialist");
  assert.equal(fleet.members[1].zone_id, "workroom");

  // Standby ping ignored on fleet (both done and active pending standby ping)
  const standbyId = randomUUID();
  db.prepare(
    `INSERT INTO relay_messages
      (id, owner_id, recipient, action, params, status, nonce, expires_at, expires_at_unix, signature, created_at, completed_at)
     VALUES (?, ?, ?, 'chat', ?, 'done', ?, ?, ?, 'test', ?, ?)`,
  ).run(
    standbyId,
    owner,
    secondRecipient,
    JSON.stringify({ prompt: "Agent, confirm standby for upcoming production work. Reply briefly with OK." }),
    randomUUID(),
    now,
    Math.floor(Date.now() / 1000) + 1800,
    now,
    now,
  );
  const standbyPendingId = randomUUID();
  db.prepare(
    `INSERT INTO relay_messages
      (id, owner_id, recipient, action, params, status, nonce, expires_at, expires_at_unix, signature, created_at)
     VALUES (?, ?, ?, 'chat', ?, 'pending', ?, ?, ?, 'test', ?)`,
  ).run(
    standbyPendingId,
    owner,
    secondRecipient,
    JSON.stringify({ prompt: "Agent, confirm standby for upcoming production work. Reply briefly with OK." }),
    randomUUID(),
    now,
    Math.floor(Date.now() / 1000) + 1800,
    now,
  );
  fleet = await getFleet();
  let artist = fleet.members.find((m: any) => m.display_name === "Artist");
  assert.equal(artist.connection_state, "live");
  assert.equal(artist.live_status, "idle_awake", "Live agent remains idle after standby ping");
  assert.equal(artist.active_jobs_count, 0, "standby ping must not increment active_jobs_count");
  db.prepare("DELETE FROM relay_messages WHERE id = ?").run(standbyPendingId);

  // Active claim -> working (active_jobs_count = 1, deduplicated across progress.jobs & relay_messages)
  const artistMsgId = randomUUID();
  db.prepare(
    `INSERT INTO relay_messages
      (id, owner_id, recipient, action, params, status, nonce, expires_at, expires_at_unix, signature, claim_expires_at, created_at)
     VALUES (?, ?, ?, 'image', ?, 'processing', ?, ?, ?, 'test', ?, ?)`,
  ).run(
    artistMsgId,
    owner,
    secondRecipient,
    JSON.stringify({ prompt: "Paint sunset skyline" }),
    randomUUID(),
    now,
    Math.floor(Date.now() / 1000) + 1800,
    new Date(Date.now() + 20 * 60_000).toISOString(),
    now,
  );
  fleet = await getFleet();
  artist = fleet.members.find((m: any) => m.display_name === "Artist");
  assert.equal(artist.live_status, "working", "active claim marks fleet Muse as working");
  assert.equal(artist.activity_state, "working");
  assert.equal(artist.active_action, "image", "fleet presence identifies the active image claim");
  assert.equal(artist.active_jobs_count, 1, "active processing message yields active_jobs_count = 1");

  const progressWithArtistJob = {
    epoch: 0,
    nodes: {},
    pendingQa: {},
    jobs: {
      ...progress.jobs,
      [artistMsgId]: { id: artistMsgId, recipient: secondRecipient, prompt: "Paint sunset skyline", startedAt: Date.now() - 10_000 },
    },
  };
  db.prepare("UPDATE relay_cinema_managers SET progress_json = ? WHERE project_id = ?")
    .run(JSON.stringify(progressWithArtistJob), project);
  fleet = await getFleet();
  artist = fleet.members.find((m: any) => m.display_name === "Artist");
  assert.equal(artist.active_jobs_count, 1, "same job in progress.jobs and relay_messages must not double-count");

  // Second distinct active job for the same Muse -> active_jobs_count = 2
  const artistMsgId2 = randomUUID();
  db.prepare(
    `INSERT INTO relay_messages
      (id, owner_id, recipient, action, params, status, nonce, expires_at, expires_at_unix, signature, created_at)
     VALUES (?, ?, ?, 'image', ?, 'pending', ?, ?, ?, 'test', ?)`,
  ).run(
    artistMsgId2,
    owner,
    secondRecipient,
    JSON.stringify({ prompt: "Paint mountain dawn" }),
    randomUUID(),
    now,
    Math.floor(Date.now() / 1000) + 1800,
    now,
  );
  fleet = await getFleet();
  artist = fleet.members.find((m: any) => m.display_name === "Artist");
  assert.equal(artist.active_jobs_count, 2, "two distinct active jobs for same Muse yield active_jobs_count = 2");

  db.prepare("DELETE FROM relay_messages WHERE id = ?").run(artistMsgId2);
  db.prepare("UPDATE relay_cinema_managers SET progress_json = ? WHERE project_id = ?")
    .run(JSON.stringify(progress), project);

  // Recent done -> presenting
  db.prepare("UPDATE relay_messages SET status = 'done', completed_at = ?, claim_expires_at = NULL WHERE id = ?")
    .run(now, artistMsgId);
  fleet = await getFleet();
  artist = fleet.members.find((m: any) => m.display_name === "Artist");
  assert.equal(artist.live_status, "presenting", "recent done within 25s shows presenting");
  assert.equal(artist.activity_state, "presenting");
  assert.equal(artist.active_jobs_count, 0, "done job yields active_jobs_count = 0");

  // Done >25s ago but <10m ago -> idle_awake
  const fiveMinAgo = new Date(Date.now() - 5 * 60_000).toISOString();
  db.prepare("UPDATE relay_messages SET created_at = ?, completed_at = ? WHERE id = ?")
    .run(fiveMinAgo, fiveMinAgo, artistMsgId);
  fleet = await getFleet();
  artist = fleet.members.find((m: any) => m.display_name === "Artist");
  assert.equal(artist.live_status, "idle_awake", "work within 10m keeps fleet Muse idle_awake");
  assert.equal(artist.activity_state, "idle");
  assert.equal(artist.active_jobs_count, 0, "idle_awake Muse has active_jobs_count = 0");

  // Stale/expired processing -> sleeping
  db.prepare("UPDATE relay_messages SET status = 'processing', completed_at = NULL, created_at = ?, claim_expires_at = ? WHERE id = ?")
    .run(old, old, artistMsgId);
  fleet = await getFleet();
  artist = fleet.members.find((m: any) => m.display_name === "Artist");
  assert.equal(artist.live_status, "idle_awake", "stale work does not make a Live agent sleep");
  assert.equal(artist.activity_state, "idle");
  assert.equal(artist.active_jobs_count, 0, "sleeping Muse with expired job has active_jobs_count = 0");

  // Fleet director summary from relay_openai_messages
  const oaiMsgId = randomUUID();
  db.prepare(
    `INSERT INTO relay_openai_messages
      (id, conversation_id, owner_id, role, agent_name, content, status, created_at)
     VALUES (?, ?, ?, 'agent', 'Director', '', 'pending', ?)`,
  ).run(oaiMsgId, manager.conversation_id, owner, now);
  fleet = await getFleet();
  assert.ok(fleet.director, "pending OpenAI message populates fleet director");
  assert.equal(fleet.director.agent_name, "Director");
  assert.equal(fleet.director.live_status, "thinking");
  assert.ok(fleet.director.bubble_text);
  assert.equal(fleet.director.bubble_kind, "chat");
  assert.equal(fleet.director.event_id, `oai-pending-${oaiMsgId}`);

  db.prepare("UPDATE relay_openai_messages SET status = 'done', content = 'Ready for scene 2' WHERE id = ?")
    .run(oaiMsgId);
  fleet = await getFleet();
  assert.ok(fleet.director);
  assert.equal(fleet.director.live_status, "speaking");

  db.prepare("UPDATE relay_openai_messages SET created_at = ? WHERE id = ?").run(old, oaiMsgId);
  fleet = await getFleet();
  assert.equal(fleet.director, null, "expired OpenAI activity clears fleet director");

  // Fleet zones & projects isolation (0 -> 1 -> 2 projects)
  assert.deepEqual(
    fleet.room.zones.map((z: any) => z.id),
    ["workroom", "lounge", "canteen", "dorm"],
    "fleet zones reflect new office layout",
  );
  assert.deepEqual(fleet.projects, [{ id: project, name: "Office presence" }]);

  // Another owner's project must never leak into this owner's fleet
  const foreignProject = randomUUID();
  db.prepare(`INSERT INTO relay_tool_projects
    (id, owner_id, tool_id, name, openai_agent_id, muse_recipients_json, state_json, created_at, updated_at)
    VALUES (?, ?, 'cinemaflow', 'Foreign Film', ?, '[]', '{}', ?, ?)`)
    .run(foreignProject, otherOwner, agent, now, now);

  // 0 -> 1 -> 2 projects progression for owner
  db.prepare("DELETE FROM relay_tool_projects WHERE id = ? AND owner_id = ?").run(project, owner);
  fleet = await getFleet();
  assert.deepEqual(fleet.projects, [], "owner with 0 projects gets empty projects list");
  assert.deepEqual(fleet.recentApprovals, []);

  const proj1 = randomUUID();
  const proj2 = randomUUID();
  const t1 = new Date(Date.now() + 1000).toISOString();
  const t2 = new Date(Date.now() + 2000).toISOString();
  db.prepare(`INSERT INTO relay_tool_projects
    (id, owner_id, tool_id, name, openai_agent_id, muse_recipients_json, state_json, created_at, updated_at)
    VALUES (?, ?, 'cinemaflow', 'Alpha Film', ?, '[]', '{}', ?, ?)`)
    .run(proj1, owner, agent, t1, t1);

  fleet = await getFleet();
  assert.deepEqual(fleet.projects, [{ id: proj1, name: "Alpha Film" }]);

  db.prepare(`INSERT INTO relay_tool_projects
    (id, owner_id, tool_id, name, openai_agent_id, muse_recipients_json, state_json, created_at, updated_at)
    VALUES (?, ?, 'cinemaflow', 'Beta Film', ?, '[]', '{}', ?, ?)`)
    .run(proj2, owner, agent, t2, t2);

  fleet = await getFleet();
  assert.deepEqual(fleet.projects, [
    { id: proj1, name: "Alpha Film" },
    { id: proj2, name: "Beta Film" },
  ]);

  // Recent resource approvals from state diff (and no duplicate emission when unchanged)
  const prevState = {
    assets: [{ nameVi: "Chú mèo cam", selected: null }],
    scenes: [
      {
        plan: { nameVi: "Mở màn" },
        startFrame: { selected: null },
        endFrame: { selected: null },
        video: { file_path: "" },
      },
    ],
  };
  const nextState = {
    assets: [{ nameVi: "Chú mèo cam", selected: { file_path: "/files/cat.png" } }],
    scenes: [
      {
        plan: { nameVi: "Mở màn" },
        startFrame: { selected: { file_path: "/files/s1_start.png" } },
        endFrame: { selected: { file_path: "/files/s1_end.png" } },
        video: { file_path: "/files/s1.mp4" },
      },
    ],
  };

  // Approvals for otherOwner must not leak into owner's fleet
  recordOfficeApprovalsFromStateDiff(
    otherOwner,
    foreignProject,
    "Foreign Film",
    JSON.stringify(prevState),
    JSON.stringify(nextState),
  );

  const emitted = recordOfficeApprovalsFromStateDiff(
    owner,
    proj1,
    "Alpha Film",
    JSON.stringify(prevState),
    JSON.stringify(nextState),
  );
  assert.equal(emitted.length, 4);

  const duplicateEmitted = recordOfficeApprovalsFromStateDiff(
    owner,
    proj1,
    "Alpha Film",
    JSON.stringify(nextState),
    JSON.stringify(nextState),
  );
  assert.equal(duplicateEmitted.length, 0, "unchanged state must not emit duplicate approval events");

  fleet = await getFleet();
  assert.equal(fleet.recentApprovals.length, 4);
  for (const ev of fleet.recentApprovals) {
    assert.ok(typeof ev.event_id === "string" && ev.event_id.length > 0);
    assert.equal(ev.project_id, proj1);
    assert.equal(ev.project_name, "Alpha Film");
    assert.ok(typeof ev.created_at === "string" && ev.created_at.length > 0);
  }
  assert.deepEqual(
    fleet.recentApprovals.map((e: any) => ({ kind: e.kind, label: e.label })),
    [
      { kind: "asset", label: "ảnh Chú mèo cam" },
      { kind: "startFrame", label: "shot đầu Cảnh 1 (Mở màn)" },
      { kind: "endFrame", label: "shot cuối Cảnh 1 (Mở màn)" },
      { kind: "video", label: "video Cảnh 1 (Mở màn)" },
    ],
  );

  // Deleting an earlier approved asset/scene with stable IDs must not emit false approvals for shifted items
  const twoItemState = {
    assets: [
      { id: "asset-1", nameVi: "A1", selected: { file_path: "/files/a1.png" } },
      { id: "asset-2", nameVi: "A2", selected: { file_path: "/files/a2.png" } },
    ],
    scenes: [
      { plan: { id: "S01", nameVi: "C1" }, startFrame: { selected: { file_path: "/files/s1.png" } }, endFrame: { selected: null }, video: { file_path: "" } },
      { plan: { id: "S02", nameVi: "C2" }, startFrame: { selected: { file_path: "/files/s2.png" } }, endFrame: { selected: null }, video: { file_path: "" } },
    ],
  };
  const afterDeleteFirstState = {
    assets: [twoItemState.assets[1]],
    scenes: [twoItemState.scenes[1]],
  };
  const shiftEmitted = recordOfficeApprovalsFromStateDiff(
    owner,
    proj1,
    "Alpha Film",
    JSON.stringify(twoItemState),
    JSON.stringify(afterDeleteFirstState),
  );
  assert.equal(shiftEmitted.length, 0, "deleting an earlier asset/scene must not falsely trigger approvals for remaining items");

  // Project completion status ("active" | "done") & Office fleet filtering
  const patchProject = async (id: string, payload: Record<string, unknown>) => {
    const response = await fetch(`http://127.0.0.1:${address.port}/api/tools/projects/${id}`, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });
    return { status: response.status, body: (await response.json()) as any };
  };

  const getProjectResp = await fetch(`http://127.0.0.1:${address.port}/api/tools/projects/${proj1}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(getProjectResp.status, 200);
  const proj1Record = ((await getProjectResp.json()) as any).project;
  assert.equal(proj1Record.status, "active", "newly inserted project defaults to status 'active'");

  // Invalid status returns 400 without mutating DB
  const invalidPatch = await patchProject(proj1, { status: "invalid" });
  assert.equal(invalidPatch.status, 400);
  assert.equal(invalidPatch.body.error, "invalid_status");
  const statusAfterInvalid = db.prepare("SELECT status FROM relay_tool_projects WHERE id = ?").get(proj1) as { status: string };
  assert.equal(statusAfterInvalid.status, "active", "invalid status must not mutate DB");

  // Status-only Done patch succeeds even while manager is running, pauses manager, and hides project + approvals from fleet
  configureCinemaManager(proj1, owner, true);
  db.prepare("UPDATE relay_cinema_managers SET status = 'running' WHERE project_id = ?").run(proj1);
  const blockedMixedPatch = await patchProject(proj1, { name: "Blocked Rename", status: "done" });
  assert.equal(blockedMixedPatch.status, 409, "non-status-only patch still blocked while manager is running");

  const donePatch = await patchProject(proj1, { status: "done" });
  assert.equal(donePatch.status, 200);
  assert.equal(donePatch.body.project.status, "done");
  assert.equal(donePatch.body.project.manager?.status, "paused", "marking Done pauses running manager");

  fleet = await getFleet();
  assert.deepEqual(fleet.projects, [{ id: proj2, name: "Beta Film" }], "Done project is hidden from fleet");
  assert.deepEqual(fleet.recentApprovals, [], "recentApprovals from Done project are hidden from fleet");

  // Re-activating restores project and its recent approvals in fleet
  const activePatch = await patchProject(proj1, { status: "active" });
  assert.equal(activePatch.status, 200);
  assert.equal(activePatch.body.project.status, "active");

  fleet = await getFleet();
  assert.deepEqual(fleet.projects, [
    { id: proj1, name: "Alpha Film" },
    { id: proj2, name: "Beta Film" },
  ]);
  assert.equal(fleet.recentApprovals.length, 4, "restored active project approvals appear in fleet again");

  // Manual-control project Office identity (Boss from env, Secretary = primary LLM name)
  const manualLeadAgent = randomUUID();
  const rogueAgent = randomUUID();
  db.prepare("INSERT INTO relay_agents_openai (id, owner_id, name, base_url, model, api_key) VALUES (?, ?, 'Manual Lead LLM', 'http://127.0.0.1:1', 'test', 'test')")
    .run(manualLeadAgent, owner);
  db.prepare("INSERT INTO relay_agents_openai (id, owner_id, name, base_url, model, api_key) VALUES (?, ?, 'Rogue Subagent', 'http://127.0.0.1:1', 'test', 'test')")
    .run(rogueAgent, owner);
  db.prepare("UPDATE relay_tool_projects SET openai_agent_id = ?, updated_at = ? WHERE id = ?")
    .run(manualLeadAgent, new Date(Date.now() + 1000).toISOString(), proj2);
  db.prepare("DELETE FROM relay_cinema_managers WHERE project_id = ?").run(proj2);

  // Even if another agent submits a result or the project isn't the active LLM one, manual room & fleet keep Boss = env & Secretary = primary LLM
  const manualRoomResp = await fetch(`http://127.0.0.1:${address.port}/api/office/rooms/${proj2}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(manualRoomResp.status, 200);
  const manualRoom = (await manualRoomResp.json()) as any;
  assert.equal(manualRoom.control_mode, "manual");
  assert.equal(manualRoom.boss_name, "Boss Env Name");
  assert.equal(manualRoom.secretary_name, "Manual Lead LLM");

  // Make proj2 the most recently updated active project and simulate another muse processing/receiving a job
  const activeManualMsgId = randomUUID();
  insertMessage(activeManualMsgId, "image", "Manual job result", new Date(Date.now() + 2000).toISOString());
  db.prepare("UPDATE relay_messages SET status = 'pending', completed_at = NULL WHERE id = ?")
    .run(activeManualMsgId);
  db.prepare("UPDATE relay_tool_projects SET updated_at = ? WHERE id = ?")
    .run(new Date(Date.now() + 3000).toISOString(), proj2);
  fleet = await getFleet();
  assert.equal(fleet.control_mode, "manual");
  assert.equal(fleet.boss_name, "Boss Env Name");
  assert.equal(fleet.secretary_name, "Manual Lead LLM");
  assert.equal(fleet.director?.display_name, "Boss Env Name", "fleet director must preserve env ownerDisplayName in manual mode");
  db.prepare("UPDATE relay_messages SET status = 'done', completed_at = ? WHERE id = ?").run(now, activeManualMsgId);

  // Deleted candidate paths must stay deleted when saving while a generation job is running, without blocking newer results
  const serverRunningState = {
    scenes: [
      {
        id: "sc-run",
        startFrame: {
          prompt: "Scene run",
          candidates: [
            { id: "cand-1", file_path: "/tmp/cand-1.png", file_name: "cand-1.png", mime_type: "image/png" },
            { id: "cand-2", file_path: "/tmp/cand-2.png", file_name: "cand-2.png", mime_type: "image/png" },
            { id: "cand-3", file_path: "/tmp/cand-3.png", file_name: "cand-3.png", mime_type: "image/png" },
          ],
          status: "generating",
        },
      },
    ],
  };
  db.prepare("UPDATE relay_tool_projects SET state_json = ? WHERE id = ?")
    .run(JSON.stringify(serverRunningState), proj2);
  db.prepare(`INSERT INTO relay_tool_generation_jobs
    (id, project_id, owner_id, scene_index, node_type, kind, status,
     expected_count, results_json, jobs_meta_json, last_state_revision,
     error, created_at, updated_at)
    VALUES (?, ?, ?, 0, 'start', 'image', 'running', 4, '[]', '[]', 0, NULL, ?, ?)`)
    .run(randomUUID(), proj2, owner, now, now);

  const deleteWhileRunningPatch = await patchProject(proj2, {
    state: {
      scenes: [
        {
          id: "sc-run",
          startFrame: {
            prompt: "Scene run",
            candidates: [
              { id: "cand-2", file_path: "/tmp/cand-2.png", file_name: "cand-2.png", mime_type: "image/png" },
            ],
            status: "generating",
          },
        },
      ],
    },
    deleted_candidate_paths: ["/tmp/cand-1.png"],
  });
  assert.equal(deleteWhileRunningPatch.status, 200);
  const patchedState =
    typeof deleteWhileRunningPatch.body.project.state_json === "string"
      ? JSON.parse(deleteWhileRunningPatch.body.project.state_json)
      : deleteWhileRunningPatch.body.project.state;
  const patchedPaths = (patchedState.scenes?.[0]?.startFrame?.candidates || []).map((c: any) => c.file_path);
  assert.deepEqual(
    patchedPaths,
    ["/tmp/cand-2.png", "/tmp/cand-3.png"],
    "deleted_candidate_paths stays deleted while newer server result cand-3 is preserved",
  );

  // ---- Office Fleet Lounge Guests driven by groupchats (unattached, shared project, rename, delete) ----
  db.prepare("DELETE FROM relay_cinema_managers WHERE owner_id = ?").run(owner);
  db.prepare("DELETE FROM relay_groups WHERE owner_id = ?").run(owner);
  const foreignGroupId = randomUUID();
  db.prepare("INSERT INTO relay_groups (id, owner_id, name, rules, created_at) VALUES (?, ?, 'Foreign Groupchat', NULL, ?)")
    .run(foreignGroupId, otherOwner, now);

  fleet = await getFleet();
  assert.deepEqual(fleet.guests, [], "owner with 0 groupchats gets empty guests list and ignores foreign groupchats");

  const apiJson = async (method: string, route: string, body?: unknown) => {
    const response = await fetch(`http://127.0.0.1:${address.port}${route}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: response.status, body: (await response.json()) as any };
  };

  // 1) Groupchat NOT attached to any project
  const secondMuseRec = randomUUID();
  db.prepare("INSERT INTO relay_muses (id, owner_id, recipient, name, setup_done, last_claim_at, cap_chat) VALUES (?, ?, ?, 'Helper', 1, ?, 1)")
    .run(randomUUID(), owner, secondMuseRec, now);
  db.prepare("UPDATE relay_muses SET cap_chat = 1 WHERE owner_id = ? AND recipient = ?").run(owner, recipient);

  const standaloneGroupRes = await apiJson("POST", "/api/groups", {
    name: "Standalone Group",
    members: [{ muse_recipient: recipient, name: "Worker" }],
  });
  assert.equal(standaloneGroupRes.status, 201);
  const standaloneGroupId = standaloneGroupRes.body.id as string;

  fleet = await getFleet();
  assert.deepEqual(
    fleet.guests,
    [{ id: standaloneGroupId, name: "Standalone Group", project_id: null }],
    "unattached groupchat appears as an office guest with its groupchat name",
  );

  // 2) Multiple groupchats sharing the same chat project (must NOT be merged)
  const sharedChatProjRes = await apiJson("POST", "/api/projects", {
    name: "Shared Chat Project",
    description: "",
  });
  assert.equal(sharedChatProjRes.status, 201);
  const sharedChatProjId = sharedChatProjRes.body.data.id as string;

  const grpARes = await apiJson("POST", "/api/groups", {
    name: "Nhóm Kịch Bản",
    members: [
      { muse_recipient: recipient, name: "Worker" },
      { muse_recipient: secondMuseRec, name: "Helper" },
    ],
  });
  assert.equal(grpARes.status, 201);
  const grpAId = grpARes.body.id as string;
  const convARes = await apiJson("POST", "/api/conversations", {
    project_id: sharedChatProjId,
    title: "Nhóm Kịch Bản",
    mode: "muse_group",
    group_id: grpAId,
    participants: [
      { kind: "muse", ref: recipient, name: "Worker" },
      { kind: "muse", ref: secondMuseRec, name: "Helper" },
    ],
  });
  assert.equal(convARes.status, 201);
  const convAId = convARes.body.data.id as string;

  const grpBRes = await apiJson("POST", "/api/groups", {
    name: "Nhóm Hậu Kỳ",
    members: [
      { muse_recipient: recipient, name: "Worker" },
      { muse_recipient: secondMuseRec, name: "Helper" },
    ],
  });
  assert.equal(grpBRes.status, 201);
  const grpBId = grpBRes.body.id as string;
  const convBRes = await apiJson("POST", "/api/conversations", {
    project_id: sharedChatProjId,
    title: "Nhóm Hậu Kỳ",
    mode: "muse_group",
    group_id: grpBId,
    participants: [
      { kind: "muse", ref: recipient, name: "Worker" },
      { kind: "muse", ref: secondMuseRec, name: "Helper" },
    ],
  });
  assert.equal(convBRes.status, 201);

  // Also test two groupchats linked to the same Studio tool project (proj2)
  const deskGrpRes = await apiJson("POST", "/api/groups", {
    name: "Studio Desk Subteam",
    members: [{ muse_recipient: recipient, name: "Worker" }],
  });
  assert.equal(deskGrpRes.status, 201);
  const deskGrpId = deskGrpRes.body.id as string;
  db.prepare("INSERT INTO relay_desk_project_groups (project_id, group_id) VALUES (?, ?)").run(proj2, deskGrpId);
  const proj2Manager = ensureCinemaManagerConversation(proj2, owner, false);

  fleet = await getFleet();
  assert.equal(fleet.guests.length, 5, "all 5 groupchats appear separately without merging shared projects");
  assert.deepEqual(
    fleet.guests.map((g: any) => ({ id: g.id, name: g.name, project_id: g.project_id })),
    [
      { id: standaloneGroupId, name: "Standalone Group", project_id: null },
      { id: grpAId, name: "Nhóm Kịch Bản", project_id: sharedChatProjId },
      { id: grpBId, name: "Nhóm Hậu Kỳ", project_id: sharedChatProjId },
      { id: deskGrpId, name: "Studio Desk Subteam", project_id: proj2 },
      { id: proj2Manager.group_id, name: "Beta Film", project_id: proj2 },
    ],
  );

  // 3) Renaming a groupchat updates display name while keeping groupchat ID stable
  const renameRes = await apiJson("PATCH", `/api/conversations/${convAId}`, {
    title: "Nhóm Kịch Bản v2",
  });
  assert.equal(renameRes.status, 200);
  fleet = await getFleet();
  const renamedGuest = fleet.guests.find((g: any) => g.id === grpAId);
  assert.deepEqual(
    renamedGuest,
    { id: grpAId, name: "Nhóm Kịch Bản v2", project_id: sharedChatProjId },
    "renaming groupchat updates guest name with identical stable groupchat ID",
  );
  assert.equal(fleet.guests.length, 5);

  // 4) Deleting groupchats removes only the deleted guest(s)
  const delConvRes = await apiJson("DELETE", `/api/conversations/${convAId}`);
  assert.equal(delConvRes.status, 200);
  fleet = await getFleet();
  assert.ok(!fleet.guests.some((g: any) => g.id === grpAId), "deleted conversation groupchat leaves guests");
  assert.ok(fleet.guests.some((g: any) => g.id === grpBId), "sibling groupchat on same project stays in guests");

  const delStandaloneRes = await apiJson("DELETE", `/api/groups/${standaloneGroupId}`);
  assert.equal(delStandaloneRes.status, 200);
  fleet = await getFleet();
  assert.deepEqual(
    fleet.guests.map((g: any) => g.id),
    [grpBId, deskGrpId, proj2Manager.group_id],
    "deleting standalone groupchat removes it cleanly",
  );

  // 5) Marking attached project "done" must NOT hide its groupchats from guests; only deletion or owner scope change removes a guest
  const doneProj2Res = await patchProject(proj2, { status: "done" });
  assert.equal(doneProj2Res.status, 200);
  fleet = await getFleet();
  assert.deepEqual(
    fleet.guests.map((g: any) => g.id),
    [grpBId, deskGrpId, proj2Manager.group_id],
    "groupchats attached to a done project still remain as office guests",
  );

  // Out-of-scope owner_id removes groupchat from owner's fleet.guests
  db.prepare("UPDATE relay_groups SET owner_id = ? WHERE id = ?").run(otherOwner, deskGrpId);
  fleet = await getFleet();
  assert.deepEqual(
    fleet.guests.map((g: any) => g.id),
    [grpBId, proj2Manager.group_id],
    "groupchat outside owner scope is excluded from guests",
  );

  // 6) Regression: "Phòng Muse" 3 mixed groupchats + unattached groupchat + workspace_owner_id user session
  const phongMuseProjId = randomUUID();
  db.prepare("INSERT INTO relay_projects (id, owner_id, name, description, created_at) VALUES (?, ?, 'Phòng Muse', '', ?)")
    .run(phongMuseProjId, owner, now);
  const phongMuseTitles = ["Video bandit", "Karma", "Wild Karma 3"];
  const phongMuseGroupIds: string[] = [];
  for (const title of phongMuseTitles) {
    const gRes = await apiJson("POST", "/api/groups", {
      name: title,
      members: [
        { muse_recipient: recipient, name: "Worker" },
        { muse_recipient: secondMuseRec, name: "Helper" },
      ],
    });
    assert.equal(gRes.status, 201);
    const gid = gRes.body.id as string;
    phongMuseGroupIds.push(gid);
    const cRes = await apiJson("POST", "/api/conversations", {
      project_id: phongMuseProjId,
      title,
      mode: "mixed",
      group_id: gid,
      participants: [
        { kind: "muse", ref: recipient, name: "Worker" },
        { kind: "muse", ref: secondMuseRec, name: "Helper" },
        { kind: "openai", ref: manualLeadAgent, name: "Manual Lead LLM" },
      ],
    });
    assert.equal(cRes.status, 201);
  }
  const delegateUserId = randomUUID();
  const delegateToken = randomUUID();
  db.prepare("INSERT INTO owner_users (id, email, password_hash, display_name, role, workspace_owner_id) VALUES (?, 'delegate@test.local', 'hash', 'Delegate', 'user', ?)")
    .run(delegateUserId, owner);
  db.prepare("INSERT INTO owner_sessions (id, user_id, token_hash, expires_at) VALUES (?, ?, ?, ?)")
    .run(randomUUID(), delegateUserId, createHash("sha256").update(delegateToken).digest("hex"), new Date(Date.now() + 3600_000).toISOString());

  const delegateFleetResp = await fetch(`http://127.0.0.1:${address.port}/api/office/fleet`, {
    headers: { Authorization: `Bearer ${delegateToken}` },
  });
  assert.equal(delegateFleetResp.status, 200);
  const delegateFleet = (await delegateFleetResp.json()) as any;
  for (let i = 0; i < phongMuseTitles.length; i++) {
    const match = delegateFleet.guests.find((g: any) => g.id === phongMuseGroupIds[i]);
    assert.deepEqual(
      match,
      { id: phongMuseGroupIds[i], name: phongMuseTitles[i], project_id: phongMuseProjId },
      `workspace delegate sees Phòng Muse groupchat guest "${phongMuseTitles[i]}"`,
    );
  }

  console.log("PASS office presence: heartbeat, idle sleep, standby, recent work, active claims, paused and expired jobs, plus fleet endpoint");
} finally {
  stopCinemaManagers();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  db.close();
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
}
