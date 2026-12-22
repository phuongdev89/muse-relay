import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import express from "express";

test("Studio migrates legacy rosters and dispatches Canvas jobs and group chat to eligible M4A accounts", async () => {
  const temp = mkdtempSync(join(tmpdir(), "m4a-studio-"));
  const ownerId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const legacyProject = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const legacyRecipient = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
  const upstreamKey = "test-m4a-studio-key";
  let accountIds = ["m4a-a", "m4a-b"];
  const aliasFor = (id: string) => `${id}@example.test`;
  const submissions: Array<{ kind: string; account: string; prompt: string; reference_ids?: string[] }> = [];
  const upstream = createServer(async (req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.headers.authorization !== `Bearer ${upstreamKey}`) {
      res.writeHead(401).end("{}");
    } else if (req.url === "/v1/status") {
      res.end(JSON.stringify({
        service: "muse4ai", version: "4.0.0", key: { scope: "staff" },
        capabilities: { image_from_text: true, image_edit: true, video_from_text: true, video_from_image: true, chat: true },
        accounts: { items: accountIds.map((id, index) => ({
          alias: aliasFor(id), group: "ready", quota: { weekly_used_percent: 80 - index * 60, stale: false, tier: "ok" },
        })) },
      }));
    } else if (req.url === "/v1/accounts") {
      res.end(JSON.stringify({
        accounts: accountIds.map((id) => ({ id, alias: aliasFor(id), group: "ready", media_rotation: true, max_concurrent: 3 })),
      }));
    } else if (req.url === "/v1/references" && req.method === "POST") {
      for await (const _chunk of req) { /* Drain the upload. */ }
      res.end(JSON.stringify({ reference_id: "ref-123" }));
    } else if (req.url === "/v1/jobs" && req.method === "POST") {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const input = JSON.parse(Buffer.concat(chunks).toString()) as (typeof submissions)[number];
      submissions.push(input);
      const outputs = input.kind === "chat" ? [] : [{
        asset_id: input.kind, available: true, filename: input.kind === "image" ? "frame.png" : "video.mp4",
        bytes: 4, mime: input.kind === "image" ? "image/png" : "video/mp4",
      }];
      const text = input.prompt.startsWith("Describe in") ? '{"description":"<p>Scene summary</p>"}' : "Studio chat reply";
      res.end(JSON.stringify({ jobs: [{
        id: `job-${submissions.length}`, kind: input.kind, account: input.account, status: "succeeded",
        conversation_id: `chat-${input.account}`, outputs, result: { text },
      }] }));
    } else if (req.url === "/v1/assets/image/content" || req.url === "/v1/assets/video/content") {
      res.end("test");
    } else {
      res.writeHead(404).end("{}");
    }
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const upstreamAddress = upstream.address();
  assert.ok(upstreamAddress && typeof upstreamAddress !== "string");

  Object.assign(process.env, {
    RELAY_DB_PATH: join(temp, "relay.db"),
    RELAY_SIGNING_SECRET: "isolated-m4a-studio-test-secret",
    RELAY_OWNER_ID: ownerId,
    RELAY_ENABLE_LEGACY_HELPER: "false",
    OWNER_EMAIL: "studio@example.test",
    OWNER_PASSWORD: "test-password",
    OWNER_PASSWORD_HASH: "",
    MUSE4AI_API_KEY: upstreamKey,
    MUSE4AI_BASE_URL: `http://127.0.0.1:${upstreamAddress.port}`,
  });

  const { db, closeDb } = await import("../src/db.js");
  const { bootstrapOwnerUser, mountAuth } = await import("../src/auth.js");
  const { migrateMuse4aiStudioRoster } = await import("../src/db/muse4aiStudio.js");
  const { mountMuse4aiSettings } = await import("../src/muse4ai/settings.js");

  db.exec("ALTER TABLE relay_tool_projects DROP COLUMN m4a_account_ids_json");
  db.prepare(`
    INSERT INTO relay_tool_projects (
      id, owner_id, tool_id, name, description, openai_agent_id, muse_recipients_json,
      state_json, rr_cursors_json, created_at, updated_at
    ) VALUES (?, ?, 'cinemaflow', 'Existing project', '', '', ?, '{}', '{"image":2}', ?, ?)
  `).run(legacyProject, ownerId, JSON.stringify([legacyRecipient]), new Date().toISOString(), new Date().toISOString());
  migrateMuse4aiStudioRoster(db);
  migrateMuse4aiStudioRoster(db);
  assert.equal(db.pragma("integrity_check", { simple: true }), "ok");

  const { mountOwnerApi } = await import("../src/ownerApi.js");
  const { mountNativeM4aRoomMessages } = await import("../src/muse4ai/nativeRooms.js");
  const { processMuse4aiRoomDelivery } = await import("../src/muse4ai/rooms.js");
  const { mountTools, resolveInterruptedM4aCanvasJobs } = await import("../src/tools.js");
  await bootstrapOwnerUser();
  const app = express();
  mountAuth(app);
  mountMuse4aiSettings(app);
  mountOwnerApi(app);
  mountNativeM4aRoomMessages(app, express.json());
  mountTools(app);
  const relay = app.listen(0, "127.0.0.1");

  try {
    await new Promise<void>((resolve) => relay.once("listening", resolve));
    const address = relay.address();
    assert.ok(address && typeof address !== "string");
    const base = `http://127.0.0.1:${address.port}`;
    const login = await fetch(`${base}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: process.env.OWNER_EMAIL, password: process.env.OWNER_PASSWORD }),
    });
    assert.equal(login.status, 200);
    const { token } = await login.json() as { token: string };
    const request = (path: string, method = "GET", body?: object) => fetch(base + path, {
      method,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: body && JSON.stringify(body),
    });
    const projects = "/api/tools/projects";
    const oldPath = `${projects}/${legacyProject}`;
    const existing = await request(oldPath);
    assert.equal(existing.status, 200, await existing.clone().text());
    const oldProject = (await existing.json()).project;
    assert.deepEqual(oldProject.muse_recipients, []);
    assert.deepEqual(oldProject.m4a_account_ids, []);
    assert.equal(oldProject.production_dispatch_available, true);

    const confirmed = await request(oldPath, "PATCH", { m4a_account_ids: ["m4a-a", "m4a-b"] });
    assert.equal(confirmed.status, 200, await confirmed.clone().text());
    assert.deepEqual((await confirmed.json()).project.m4a_account_ids, ["m4a-a", "m4a-b"]);

    db.prepare("UPDATE relay_tool_projects SET state_json = ? WHERE id = ?").run(
      JSON.stringify({ scenes: [{ plan: { id: "test-scene" }, startFrame: {}, endFrame: {}, video: {} }] }),
      legacyProject,
    );
    const image = await request(`${oldPath}/generate`, "POST", {
      kind: "image", prompt: "A river at dusk", aspect_ratio: "16:9", count: 2,
      target: { scene_index: 0, node_type: "start" },
    });
    assert.equal(image.status, 200, await image.clone().text());
    const { results } = await image.json();
    assert.deepEqual(results.map((result: { recipient: string }) => result.recipient), ["m4a-b", "m4a-a"]);
    assert.ok(results.every((result: { file_paths: string[] }) => result.file_paths[0]?.startsWith("gw:")), JSON.stringify(results));
    const video = await request(`${oldPath}/generate`, "POST", {
      kind: "video", prompt: "Water flows", aspect_ratio: "16:9", duration_seconds: 8,
      target: { scene_index: 0, node_type: "video" },
      reference_file_paths: [results[0].file_paths[0]],
    });
    assert.equal(video.status, 200, await video.clone().text());
    assert.ok((await video.json()).results[0].file_paths[0]?.startsWith("gw:"));
    const saved = (await (await request(oldPath)).json()).project.state.scenes[0];
    assert.ok(saved.startFrame.selected || saved.startFrame.candidates.length > 0);
    assert.ok(saved.video.file_path || saved.video.candidates.length > 0);
    const videoInput = submissions.find(job => job.kind === "video");
    assert.deepEqual(videoInput?.reference_ids, ["ref-123"]);
    assert.match(videoInput!.prompt, /16:9.*8 seconds/);
    const objective = await request(`${oldPath}/media-objective`, "POST", {
      kind: "video", language: "en", media_key: "test-video", prompt: "Water flows",
    });
    assert.equal(objective.status, 200, await objective.clone().text());
    assert.deepEqual(await objective.json(), { description: "<p>Scene summary</p>" });

    const projectChat = await request(`/api/conversations/${oldProject.manager.conversation_id}/openai-messages`);
    assert.equal(projectChat.status, 200);
    const { data: chatMessages } = await projectChat.json() as { data: Array<{ role: string; content: string; file_paths: string[] }> };
    const ownerRequests = chatMessages.filter(message => message.role === "owner");
    assert.equal(ownerRequests.length, 3);
    const imageRequest = ownerRequests.find(message => message.content.includes("tạo ảnh S01/startFrame"));
    assert.match(imageRequest?.content ?? "", /@m4a-b @m4a-a/);
    assert.match(imageRequest?.content ?? "", /A river at dusk/);
    const videoRequest = ownerRequests.find(message => message.content.includes("tạo video S01/video"));
    assert.match(videoRequest?.content ?? "", /Water flows/);
    assert.deepEqual(videoRequest?.file_paths, [results[0].file_paths[0]]);
    assert.ok(ownerRequests.some(message => message.content.includes("Ask video objective (test-video)")));

    const groupId = oldProject.manager.group_id;
    const groupEndpoint = `/api/m4a/groups/${groupId}/messages`;
    for (const [prompt, expected] of [["First message", 2], ["Second message", 2], ["@m4a-a targeted", 1]] as const) {
      const sent = await request(groupEndpoint, "POST", { prompt });
      assert.equal(sent.status, 201, await sent.clone().text());
      assert.equal((await sent.json()).message_ids.length, expected);
    }
    for (let i = 0; i < 5; i++) await processMuse4aiRoomDelivery();
    const thread = await request(`/api/groups/${groupId}/thread`);
    assert.equal((await thread.json()).results.length, 5);

    const draft = { tool_id: "cinemaflow", name: "New project" };
    assert.equal((await request(projects, "POST", { ...draft, m4a_account_ids: [legacyRecipient] })).status, 400);
    const created = await request(projects, "POST", { ...draft, m4a_account_ids: ["m4a-a", "m4a-b"] });
    assert.equal(created.status, 201, await created.clone().text());
    const newProject = (await created.json()).project;
    assert.deepEqual(newProject.muse_recipients, []);
    assert.deepEqual(newProject.m4a_account_ids, ["m4a-a", "m4a-b"]);
    assert.ok(existsSync(join(temp, "studio-projects", newProject.id, "roles.md")));

    db.prepare(`
      INSERT INTO relay_tool_generation_jobs
        (id, project_id, owner_id, scene_index, node_type, kind, status,
          expected_count, jobs_meta_json, created_at, updated_at)
      VALUES ('interrupted', ?, ?, 0, 'video', 'video', 'running',
          1, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
    `).run(legacyProject, ownerId, JSON.stringify([
      { index: 0, recipient: "m4a-b", muse_name: aliasFor("m4a-b"), m4a_connection_id: "pre-restart" },
    ]));
    resolveInterruptedM4aCanvasJobs();
    assert.deepEqual(db.prepare("SELECT status, error FROM relay_tool_generation_jobs WHERE id = 'interrupted'").get(),
      { status: "failed", error: "server_restarted" });
    assert.ok((await (await request(oldPath)).json()).project.state.scenes[0].video.file_path);

    const patched = await request(oldPath, "PATCH", { m4a_account_ids: ["m4a-b"] });
    assert.equal(patched.status, 200, await patched.clone().text());
    assert.deepEqual((await patched.json()).project.m4a_account_ids, ["m4a-b"]);
    accountIds = ["m4a-b", "m4a-c"];
    const accounts = await request("/api/muse4ai/accounts");
    assert.equal(accounts.status, 200, await accounts.clone().text());
    assert.deepEqual((await accounts.json()).accounts.map(({ id }: { id: string }) => id), accountIds);
    const loaded = await request(`${projects}/${newProject.id}`);
    assert.deepEqual((await loaded.json()).project.m4a_account_ids, ["m4a-a", "m4a-b"]);
    assert.equal((await request(`${projects}/${newProject.id}`, "PATCH", { m4a_account_ids: ["m4a-a"] })).status, 400);
    const reset = await request(oldPath, "PATCH", { m4a_account_ids: null });
    assert.equal(reset.status, 200, await reset.clone().text());
    assert.equal((await reset.json()).project.m4a_account_ids, null);

    // Verify reserveM4aProductionWithWait waits when eligible worker is at cap, and fails fast when none are eligible
    const { reserveM4aProduction, reserveM4aProductionWithWait } = await import("../src/muse4ai/production.js");
    const { Muse4aiApiError } = await import("../src/muse4ai/client.js");
    const heldList: Array<Awaited<ReturnType<typeof reserveM4aProduction>>> = [];
    for (;;) {
      try {
        heldList.push(await reserveM4aProduction(ownerId, new Set(["m4a-b"]), "image", 1));
      } catch (err) {
        if (err instanceof Muse4aiApiError && err.code === "no_m4a_production_slot" && err.busyOnly) break;
        throw err;
      }
    }
    let waitCalls = 0;
    try {
      const waited = await reserveM4aProductionWithWait(
        ownerId, new Set(["m4a-b"]), "image", 1, false, undefined,
        {
          waitTimeoutMs: 2_000,
          waitForSlot: async () => {
            waitCalls += 1;
            for (const h of heldList) h.inFlight.releaseAll();
          },
        },
      );
      try {
        assert.equal(waitCalls, 1);
        assert.equal(waited.selected[0]?.id, "m4a-b");
      } finally {
        waited.inFlight.releaseAll();
      }
    } finally {
      for (const h of heldList) h.inFlight.releaseAll();
    }

    let emptyWaitCalls = 0;
    await assert.rejects(
      () =>
        reserveM4aProductionWithWait(
          ownerId, new Set(["m4a-nonexistent"]), "image", 1, false, undefined,
          {
            waitTimeoutMs: 2_000,
            waitForSlot: async () => {
              emptyWaitCalls += 1;
            },
          },
        ),
      (err: unknown) => err instanceof Muse4aiApiError && err.code === "no_m4a_production_slot",
    );
    assert.equal(emptyWaitCalls, 0);
  } finally {
    await Promise.all([
      new Promise<void>((resolve) => relay.close(() => resolve())),
      new Promise<void>((resolve) => upstream.close(() => resolve())),
    ]);
    closeDb();
    rmSync(temp, { recursive: true, force: true });
  }
});
