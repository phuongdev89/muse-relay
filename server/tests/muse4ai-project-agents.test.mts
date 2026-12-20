import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";

const directory = await mkdtemp(path.join(os.tmpdir(), "relay-m4a-project-agents-"));
const owner = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const oldProject = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const otherProject = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
Object.assign(process.env, {
  RELAY_DB_PATH: path.join(directory, "relay.db"),
  RELAY_OWNER_ID: owner,
  RELAY_SIGNING_SECRET: "isolated-project-agents-signing-secret",
  RELAY_ENABLE_LEGACY_HELPER: "false",
  OWNER_EMAIL: "project-agents@example.test",
  OWNER_PASSWORD: "isolated-password",
  OWNER_PASSWORD_HASH: "",
  MUSE4AI_BASE_URL: "",
  MUSE4AI_API_KEY: "",
});

let records = [{ id: "CaseSensitive", alias: "First" }, { id: "other-account", alias: "Second" }];
const upstream = http.createServer((req, res) => {
  if (req.headers.authorization !== "Bearer isolated-staff") {
    res.writeHead(401).end();
    return;
  }
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify(req.url === "/v1/status"
    ? { service: "muse4ai", version: "test", accounts: { items: [] }, key: { scope: "staff" } }
    : { accounts: records }));
});

const { db, closeDb } = await import("../src/db.js");
const { bootstrapOwnerUser, mountAuth } = await import("../src/auth.js");
const { mountOwnerApi } = await import("../src/ownerApi.js");
const { muse4aiConnection, saveMuse4aiSettings } = await import("../src/muse4ai/settingsStore.js");
await bootstrapOwnerUser();
const app = express();
mountAuth(app);
mountOwnerApi(app);
const local = http.createServer(app);
for (const server of [upstream, local]) {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
}
const origin = (server: http.Server) => `http://127.0.0.1:${(server.address() as { port: number }).port}`;
saveMuse4aiSettings(owner, muse4aiConnection(origin(upstream), "isolated-staff"));
test.after(async () => {
  for (const server of [local, upstream]) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  closeDb();
  await rm(directory, { recursive: true, force: true });
});

test("existing chat projects use the live M4A directory with owner-scoped overrides", async () => {
  const insert = db.prepare("INSERT INTO relay_projects(id, owner_id, name) VALUES (?, ?, ?)");
  insert.run(oldProject, owner, "Old project");
  insert.run(otherProject, "other-owner", "Other workspace");
  db.prepare(`
    INSERT INTO relay_project_agents(id, project_id, owner_id, agent_kind, agent_ref, agent_name)
    VALUES ('old-assignment', ?, ?, 'muse', 'old-recipient', 'Old agent')
  `).run(oldProject, owner);

  const login = await fetch(`${origin(local)}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: process.env.OWNER_EMAIL, password: process.env.OWNER_PASSWORD }),
  });
  assert.equal(login.status, 200);
  const { token } = await login.json();
  function request(route: string, method = "GET", body?: object) {
    return fetch(origin(local) + route, {
      method,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: body && JSON.stringify(body),
    });
  }
  async function members() {
    const res = await request("/api/project-agents");
    assert.equal(res.status, 200);
    const { data } = await res.json();
    assert.ok(data.every((row: { project_id: string; agent_kind: string }) =>
      row.project_id === oldProject && row.agent_kind === "m4a"));
    return data.map((row: { agent_ref: string }) => row.agent_ref);
  }

  const path = `/api/projects/${oldProject}/agents`;
  assert.deepEqual(await members(), ["CaseSensitive", "other-account"]);
  assert.equal((await request(`/api/projects/${otherProject}/agents`, "PUT", {
    desired: [], m4a_account_ids: ["CaseSensitive"],
  })).status, 404);
  assert.equal((await request(path, "PUT", { desired: [], m4a_account_ids: ["casesensitive"] })).status, 400);
  assert.equal((await request(path, "PUT", { desired: [], m4a_account_ids: ["CaseSensitive"] })).status, 200);
  assert.deepEqual(await members(), ["CaseSensitive"]);
  records = [...records, { id: "new-account", alias: "Third" }];
  assert.deepEqual(await members(), ["CaseSensitive"]);
  assert.equal((await request(`${path}/m4a/CaseSensitive`, "DELETE")).status, 200);
  assert.deepEqual(await members(), []);
  assert.ok(db.prepare("SELECT 1 FROM relay_project_agents WHERE id = 'old-assignment'").get());
});
