/** Isolated dashboard authorization regressions. Run after npm --prefix server run build. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID, randomBytes, scryptSync, createHash } from "node:crypto";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import net from "node:net";
import { setTimeout as delay } from "node:timers/promises";

const root = path.resolve(import.meta.dirname, "..");
const requireServer = createRequire(path.join(root, "server/package.json"));
const Database = requireServer("better-sqlite3");
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "muse-relay-image-"));
const databasePath = path.join(temporary, "relay.db");
const ownerId = randomUUID();
const email = "admin@rbac.invalid";
const password = "Admin-RBAC-Password-2026";
const userPassword = "User-RBAC-Password-2026";
const hashPassword = (value: string) => {
  const salt = randomBytes(16).toString("hex");
  return `scrypt$${salt}$${scryptSync(value, salt, 64).toString("hex")}`;
};
// Exercise the additive migration of an existing account, not just a fresh schema.
const fixture = new Database(databasePath);
fixture.exec(`CREATE TABLE owner_users (id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE,
 password_hash TEXT NOT NULL, display_name TEXT NOT NULL DEFAULT 'Owner',
 created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`);
const now = new Date().toISOString();
fixture.prepare("INSERT INTO owner_users VALUES (?, ?, ?, ?, ?, ?)")
  .run(ownerId, email, hashPassword(password), "Original Admin", now, now);
fixture.close();
const port = await new Promise<number>((resolve, reject) => {
  const listener = net.createServer();
  listener.on("error", reject);
  listener.listen(0, "127.0.0.1", () => {
    const address = listener.address() as net.AddressInfo;
    listener.close(() => resolve(address.port));
  });
});
const base = `http://127.0.0.1:${port}`;
let logs = "";
const child = spawn(process.execPath, [path.join(root, "server/dist/index.js")], {
  cwd: root,
  env: { ...process.env, PORT: String(port), RELAY_DB_PATH: databasePath,
    RELAY_OWNER_ID: ownerId, OWNER_EMAIL: email, OWNER_PASSWORD: password,
    OWNER_PASSWORD_HASH: "", OWNER_DISPLAY_NAME: "RBAC Admin", PUBLIC_BASE_URL: "",
    RELAY_SIGNING_SECRET: "isolated-rbac-signing-secret", FREEZE_SUBMIT: "false",
    PATCH_PRIVATE_KEY: "", PATCH_PUBLIC_KEY: "", PATCH_PRIVATE_KEY_PATH: path.join(temporary, "no-key.pem"),
    SHUTDOWN_GRACE_MS: "0" },
  stdio: ["ignore", "pipe", "pipe", "ipc"],
});
child.stdout!.on("data", chunk => { logs += String(chunk); });
child.stderr!.on("data", chunk => { logs += String(chunk); });
const exited = new Promise<void>(resolve => child.once("exit", () => resolve()));
let passed = 0;
async function request(url: string, token?: string, method = "GET", body?: unknown, expected = 200) {
  const response = await fetch(base + url, {
    method, signal: AbortSignal.timeout(10_000),
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}),
      "Content-Type": "application/json", "X-Requested-With": "fetch" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  assert.equal(response.status, expected, `${method} ${url}: ${text}`);
  return JSON.parse(text);
}
async function login(accountEmail: string, accountPassword: string, expected = 200) {
  return request("/api/auth/login", undefined, "POST", { email: accountEmail, password: accountPassword }, expected);
}
async function test(name: string, action: () => Promise<void>) {
  await action();
  passed++;
  console.log(`PASS ${name}`);
}
const sharp = requireServer("sharp");
const png = await sharp({create:{width:2,height:2,channels:3,background:"red"}}).png().toBuffer();
const calls: string[] = [];
const upstream = http.createServer(async (req, res) => {
  for await (const _ of req) { /* drain */ }
  calls.push(req.url ?? "");
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify({data:[{b64_json:png.toString("base64")}]}));
});
await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve));
try {
  let ready = false;
  for (let attempt = 0; attempt < 100; attempt++) {
    if (child.exitCode !== null) throw new Error(`Isolated server exited: ${logs}`);
    try { ready = (await fetch(base + "/api/health")).ok; } catch { /* startup */ }
    if (ready) break;
    await delay(100);
  }
  assert.ok(ready, `Isolated server did not become ready: ${logs}`);
  const { token } = await login(email, password);
  const url = `http://127.0.0.1:${(upstream.address() as net.AddressInfo).port}/v1`;
  const { data: agent } = await request("/api/openai-agents", token, "POST", {
    name: "Image fixture", modality: "image", base_url: url, model: "fixture", api_key: "fixture-key",
  }, 201);
  const { data: project } = await request("/api/projects", token, "POST", {name:"Image fixture"}, 201);
  await request(`/api/projects/${project.id}/agents`, token, "PUT", {
    desired:[{agent_kind:"openai",agent_ref:agent.id,agent_name:agent.name}],
  });
  const { data: chat } = await request("/api/conversations", token, "POST", {
    project_id:project.id,title:"Images",mode:"openai",participants:[{kind:"openai",ref:agent.id,name:agent.name}],
  }, 201);
  const endpoint = `/api/conversations/${chat.id}/image-jobs`;
  const body = {agent_id:agent.id,client_request_id:randomUUID(),prompt:"Red square"};
  async function finish(id: string) {
    for (let i=0;i<100;i++) {
      const {job} = await request(`/api/image-jobs/${id}`,token);
      if (["succeeded","failed","unknown"].includes(job.status)) {
        assert.equal(job.status,"succeeded",JSON.stringify(job));
        return job;
      }
      await delay(100);
    }
    throw new Error("Image job timed out");
  }
  await test("generate, reuse request ID, and edit saved Gateway image", async () => {
    const {job} = await request(endpoint,token,"POST",body,202);
    const repeated = await request(endpoint,token,"POST",body,202);
    assert.equal(repeated.job.id,job.id);
    const generated = await finish(job.id);
    assert.match(generated.output_file_paths[0],/^gw:\/\//);
    const edit = await request(endpoint,token,"POST",{
      ...body,client_request_id:randomUUID(),reference_file_paths:generated.output_file_paths,
    },202);
    await finish(edit.job.id);
    assert.deepEqual(calls,["/v1/images/generations","/v1/images/edits"]);
    await request(`/api/openai-messages/${job.result_message_id}`,token,"PATCH",{content:"wrong path"},403);
    await request(`/api/agents/openai/${agent.id}`,token,"DELETE");
    assert.equal((await request(endpoint,token)).jobs.length,2);
  });
} finally {
  upstream.close();
  if (child.exitCode === null) child.send("SIGTERM");
  await exited;
  fs.rmSync(temporary,{recursive:true,force:true});
}
