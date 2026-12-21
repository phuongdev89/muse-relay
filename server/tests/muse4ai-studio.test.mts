import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import express from "express";

test("Studio migrates legacy rosters and accepts only current owner M4A accounts", async () => {
  const temp = mkdtempSync(join(tmpdir(), "m4a-studio-"));
  const ownerId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const legacyProject = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const legacyRecipient = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
  const upstreamKey = "test-m4a-studio-key";
  let accountIds = ["m4a-a", "m4a-b"];
  const upstream = createServer((req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.headers.authorization !== `Bearer ${upstreamKey}`) {
      res.writeHead(401).end("{}");
    } else if (req.url === "/v1/status") {
      res.end(JSON.stringify({
        service: "muse4ai", version: "4.0.0", key: { scope: "staff" }, accounts: { items: [] },
      }));
    } else if (req.url === "/v1/accounts") {
      res.end(JSON.stringify({
        accounts: accountIds.map((id) => ({ id, alias: id })),
      }));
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

  const { mountTools } = await import("../src/tools.js");
  await bootstrapOwnerUser();
  const app = express();
  mountAuth(app);
  mountMuse4aiSettings(app);
  mountTools(app, { productionDispatchAvailable: false });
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
    assert.equal(oldProject.m4a_account_ids, null);
    for (const kind of ["image", "video"]) {
      for (const action of ["generate", "media-objective"]) {
        const denied = await request(`${oldPath}/${action}`, "POST", { kind, prompt: "test" });
        assert.equal(denied.status, 503);
        assert.deepEqual(await denied.json(), { error: "m4a_production_dispatch_unavailable" });
      }
    }
    assert.equal(oldProject.production_dispatch_available, false);

    const draft = { tool_id: "cinemaflow", name: "New project" };
    assert.equal((await request(projects, "POST", { ...draft, m4a_account_ids: [legacyRecipient] })).status, 400);
    const created = await request(projects, "POST", { ...draft, m4a_account_ids: ["m4a-a", "m4a-b"] });
    assert.equal(created.status, 201, await created.clone().text());
    const newProject = (await created.json()).project;
    assert.deepEqual(newProject.muse_recipients, []);
    assert.deepEqual(newProject.m4a_account_ids, ["m4a-a", "m4a-b"]);
    assert.ok(existsSync(join(temp, "studio-projects", newProject.id, "roles.md")));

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
  } finally {
    await Promise.all([
      new Promise<void>((resolve) => relay.close(() => resolve())),
      new Promise<void>((resolve) => upstream.close(() => resolve())),
    ]);
    closeDb();
    rmSync(temp, { recursive: true, force: true });
  }
});
