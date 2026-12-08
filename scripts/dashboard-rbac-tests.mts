/** Isolated dashboard authorization regressions. Run after npm --prefix server run build. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID, randomBytes, scryptSync, createHash } from "node:crypto";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { setTimeout as delay } from "node:timers/promises";

const root = path.resolve(import.meta.dirname, "..");
const requireServer = createRequire(path.join(root, "server/package.json"));
const Database = requireServer("better-sqlite3");
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "muse-relay-rbac-"));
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
try {
  let ready = false;
  for (let attempt = 0; attempt < 100; attempt++) {
    if (child.exitCode !== null) throw new Error(`Isolated server exited: ${logs}`);
    try { ready = (await fetch(base + "/api/health")).ok; } catch { /* startup */ }
    if (ready) break;
    await delay(100);
  }
  assert.ok(ready, `Isolated server did not become ready: ${logs}`);
  let adminToken = "";
  let userId = "";
  let userToken = "";
  const memberEmail = "member@rbac.invalid";
  await test("legacy account migrates to admin and keeps workspace", async () => {
    const result = await login(email, password);
    adminToken = result.token;
    assert.equal(result.user.role, "admin");
    assert.equal(result.user.id, ownerId);
    assert.equal(result.user.workspaceOwnerId, ownerId);
    assert.equal((await request("/api/auth/me", adminToken)).user.role, "admin");
    assert.equal((await request("/api/admin/users", adminToken)).users.length, 1);
    await request("/api/admin/users", undefined, "GET", undefined, 401);
  });
  await test("admin creates default user and validates account input", async () => {
    const result = await request("/api/admin/users", adminToken, "POST", {
      email: " Member@rbac.invalid ", password: userPassword, displayName: "Member",
    }, 201);
    userId = result.user.id;
    assert.equal(result.user.email, memberEmail);
    assert.equal(result.user.role, "user");
    assert.equal(result.user.disabled, false);
    assert.ok(!("password_hash" in result.user));
    await request("/api/admin/users", adminToken, "POST", {
      email: memberEmail, password: userPassword, displayName: "Duplicate",
    }, 409);
    for (const override of [{ role: "owner" }, { password: "short" }, { email: "bad" }]) {
      await request("/api/admin/users", adminToken, "POST", {
        email: "bad-input@rbac.invalid", password: userPassword, displayName: "Input", ...override,
      }, 400);
    }
  });
  await test("user signs in with owner allowlist enabled and sees actor identity", async () => {
    const result = await login(memberEmail, userPassword);
    userToken = result.token;
    assert.equal(result.user.role, "user");
    assert.equal(result.user.id, userId);
    assert.equal(result.user.workspaceOwnerId, ownerId);
    assert.equal((await request("/api/auth/me", userToken)).user.id, userId);
  });
  await test("cookie sessions preserve CSRF checks on account management", async () => {
    const response = await fetch(base + "/api/admin/users", {
      method: "POST", headers: { Cookie: `mr_session=${adminToken}`, "Content-Type": "application/json",
        Origin: "https://untrusted.invalid" },
      body: JSON.stringify({ email: "csrf@rbac.invalid", password: userPassword, displayName: "CSRF" }),
    });
    assert.equal(response.status, 403);
    assert.equal((await response.json()).error, "csrf_rejected");
    const sameOrigin = await fetch(base + "/api/auth/me", { headers: { Cookie: `mr_session=${userToken}` } });
    assert.equal(sameOrigin.status, 200);
    assert.equal((await sameOrigin.json()).user.role, "user");
  });
  await test("user shares dashboard workspace read/write", async () => {
    const created = await request("/api/projects", adminToken, "POST", { name: "Admin Project" }, 201);
    const shared = await request("/api/projects", userToken);
    assert.ok(shared.data.some((row: { id: string }) => row.id === created.data.id));
    const memberProject = await request("/api/projects", userToken, "POST", { name: "Member Project" }, 201);
    const adminProjects = await request("/api/projects", adminToken);
    assert.ok(adminProjects.data.some((row: { id: string }) => row.id === memberProject.data.id));
    await request("/api/usage/summary", userToken);
    await request("/api/usage/relay-summary", userToken);
  });
  await test("all Mission Control management APIs deny ordinary users", async () => {
    const denied: [string, string][] = [
      ["GET", "/api/admin/users"], ["POST", "/api/admin/users"],
      ["PATCH", `/api/admin/users/${userId}`], ["DELETE", `/api/admin/users/${ownerId}`],
      ["GET", "/api/keys"], ["POST", "/api/keys"], ["DELETE", `/api/keys/${randomUUID()}`],
      ["GET", "/api/desk/credentials"], ["DELETE", `/api/desk/credentials/${randomUUID()}`],
      ["POST", `/api/keys/${randomUUID()}/revoke`], ["GET", "/api/usage/logs"],
      ["GET", "/api/patches/migrations"], ["POST", "/api/patches/migrations"],
      ["POST", "/api/patches/sync"], ["POST", "/api/patches/retry"],
      ["DELETE", "/api/patches/migrations"], ["DELETE", `/api/patches/migrations/${randomUUID()}`],
      ["POST", "/api/muses"], ["PATCH", "/api/muses/example"], ["POST", "/api/muses/example/rotate-token"],
      ["DELETE", "/api/agents/muses/example"], ["DELETE", "/api/agents/openai/example"],
      ["POST", "/api/openai-agents"], ["PATCH", "/api/openai-agents/example"],
      ["POST", "/api/openai/test"], ["GET", "/api/settings/runtime"],
      ["PATCH", "/api/settings/runtime"], ["POST", "/api/settings/runtime/reset"],
    ];
    for (const [method, url] of denied) await request(url, userToken, method, method === "GET" ? undefined : {}, 403);
  });
  await test("user agent listing excludes upstream API secrets", async () => {
    const isolated = new Database(databasePath);
    isolated.prepare(`INSERT INTO relay_agents_openai
      (id, owner_id, name, base_url, model, api_key, wire_api, system_prompt, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run("rbac-fixture-agent", ownerId, "Fixture", "https://example.invalid", "fixture", "rbac-upstream-secret", "chat_completions", "", now);
    isolated.close();
    const memberAgents = await request("/api/openai-agents", userToken);
    assert.equal(memberAgents.data[0].api_key, "");
    const adminAgents = await request("/api/openai-agents", adminToken);
    assert.equal(adminAgents.data[0].api_key, "rbac-upstream-secret");
  });
  await test("user password change targets actor and revokes other actor sessions", async () => {
    const otherToken = (await login(memberEmail, userPassword)).token;
    await request("/api/auth/password", userToken, "POST", {
      currentPassword: userPassword, newPassword: "Changed-User-Password-2026",
    });
    await request("/api/auth/me", otherToken, "GET", undefined, 401);
    await request("/api/auth/me", userToken);
    await login(memberEmail, userPassword, 401);
    userToken = (await login(memberEmail, "Changed-User-Password-2026")).token;
    adminToken = (await login(email, password)).token;
  });
  await test("admin self access and workspace owner are protected", async () => {
    await request(`/api/admin/users/${ownerId}`, adminToken, "PATCH", { role: "user" }, 409);
    await request(`/api/admin/users/${ownerId}`, adminToken, "PATCH", { disabled: true }, 409);
    await request(`/api/admin/users/${ownerId}`, adminToken, "DELETE", undefined, 409);
    await request(`/api/admin/users/${userId}`, adminToken, "PATCH", { role: "owner" }, 400);
    await request(`/api/admin/users/${userId}`, adminToken, "PATCH", { workspace_owner_id: userId }, 400);
  });
  await test("role promotion and demotion revoke prior sessions", async () => {
    await request(`/api/admin/users/${userId}`, adminToken, "PATCH", { role: "admin", displayName: "Promoted" });
    await request("/api/admin/users", userToken, "GET", undefined, 401);
    userToken = (await login(memberEmail, "Changed-User-Password-2026")).token;
    assert.equal((await request("/api/auth/me", userToken)).user.role, "admin");
    await request("/api/admin/users", userToken);
    await request(`/api/admin/users/${ownerId}`, userToken, "DELETE", undefined, 409);
    await request(`/api/admin/users/${userId}`, userToken, "PATCH", { role: "user" }, 409);
    await request(`/api/admin/users/${userId}`, adminToken, "PATCH", { role: "user" });
    await request("/api/admin/users", userToken, "GET", undefined, 401);
    userToken = (await login(memberEmail, "Changed-User-Password-2026")).token;
    await request("/api/admin/users", userToken, "GET", undefined, 403);
  });
  await test("disable, re-enable, password reset and delete revoke account access", async () => {
    await request(`/api/admin/users/${userId}`, adminToken, "PATCH", { disabled: true });
    await request("/api/auth/me", userToken, "GET", undefined, 401);
    await login(memberEmail, "Changed-User-Password-2026", 401);
    await request(`/api/admin/users/${userId}`, adminToken, "PATCH", { disabled: false });
    userToken = (await login(memberEmail, "Changed-User-Password-2026")).token;
    await request(`/api/admin/users/${userId}`, adminToken, "PATCH", { password: "Reset-User-Password-2026" });
    await request("/api/auth/me", userToken, "GET", undefined, 401);
    userToken = (await login(memberEmail, "Reset-User-Password-2026")).token;
    await request(`/api/admin/users/${userId}`, adminToken, "DELETE");
    await request("/api/auth/me", userToken, "GET", undefined, 401);
    assert.ok(!(await request("/api/admin/users", adminToken)).users.some((row: { id: string }) => row.id === userId));
  });
  await test("foreign workspace accounts cannot be listed, modified or authenticated", async () => {
    const foreignId = randomUUID();
    const isolated = new Database(databasePath);
    isolated.prepare(`INSERT INTO owner_users (id, email, password_hash, display_name, role, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(foreignId, "foreign@rbac.invalid", hashPassword(password), "Foreign", "admin", now, now);
    const raw = randomBytes(32).toString("base64url");
    isolated.prepare(`INSERT INTO owner_sessions (id, user_id, token_hash, created_at, expires_at)
      VALUES (?, ?, ?, ?, ?)`).run(randomUUID(), foreignId, createHash("sha256").update(raw).digest("hex"), now, new Date(Date.now() + 60_000).toISOString());
    isolated.close();
    assert.ok(!(await request("/api/admin/users", adminToken)).users.some((row: { id: string }) => row.id === foreignId));
    await request(`/api/admin/users/${foreignId}`, adminToken, "PATCH", { displayName: "Hacked" }, 404);
    await request(`/api/admin/users/${foreignId}`, adminToken, "DELETE", undefined, 404);
    await login("foreign@rbac.invalid", password, 403);
    await request("/api/projects", raw, "GET", undefined, 403);
  });
  console.log(`Dashboard RBAC: ${passed}/${passed} scenarios passed (isolated SQLite).`);
} catch (error) {
  console.error(error);
  console.error(logs);
  process.exitCode = 1;
} finally {
  if (child.exitCode === null) child.send("SIGTERM");
  await Promise.race([exited, delay(5_000, undefined, { ref: false }).then(() => { if (child.exitCode === null) child.kill("SIGKILL"); })]);
  fs.rmSync(temporary, { recursive: true, force: true });
}
