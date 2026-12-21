import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? JSON.parse(raw) as Record<string, unknown> : {};
}

test("M4A account execution/cookies PATCH validation and employee CRUD/sync/account routes", async () => {
  const temp = mkdtempSync(path.join(os.tmpdir(), "relay-m4a-emp-"));
  process.env.RELAY_DB_PATH = path.join(temp, "relay.db");
  process.env.RELAY_SIGNING_SECRET = "isolated-m4a-emp-secret";
  process.env.RELAY_OWNER_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  process.env.OWNER_EMAIL = "owner@example.test";
  process.env.OWNER_PASSWORD = "owner-password-123";
  process.env.OWNER_PASSWORD_HASH = "";
  process.env.MUSE4AI_BASE_URL = "";
  process.env.MUSE4AI_API_KEY = "";
  process.env.MUSE4AI_ENCRYPTION_SECRET = "test-m4a-secret-32-chars-minimum!";

  const receivedPatches: Array<Record<string, unknown>> = [];
  const employees: Array<Record<string, unknown>> = [
    {
      id: "em_1",
      handle: "scriptwriter",
      name: "Scriptwriter",
      description: "Writes video scripts",
      avatar: 0,
      status: "needs_account",
      label: "Chưa có tài khoản",
      has_account: false,
      open_tasks: 0,
      running_tasks: 0,
      current_task: null,
      last_backup_at: null,
      created_at: "2026-12-20T00:00:00.000Z",
      updated_at: "2026-12-20T00:00:00.000Z",
      version: 1,
      account: null,
      swap_mode: "merge",
      auto_swap: false,
      files: 3,
      bytes: 512,
    },
  ];
  const accounts = [
    {
      id: "acc-1",
      alias: "Muse 1",
      group: "ready",
      state: "ready",
      proxy_id: null,
      proxy_label: null,
      is_direct: true,
      employee: null,
      available: true,
      media_rotation: true,
      media_when_staffed: true,
      max_concurrent: 10,
    },
  ];

  const upstream = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    res.setHeader("Content-Type", "application/json");
    if (req.method === "GET" && url.pathname === "/v1/status") {
      res.end(JSON.stringify({
        service: "muse4ai",
        version: "2.1.1-beta.4",
        key: { scope: "staff" },
        capabilities: { chat: true, image_from_text: true, video_from_text: true },
        limits: {},
        accounts: { items: [{ alias: "Muse 1", group: "ready", waiting_until: null, quota: { plan: "Free", weekly_used_percent: 10, stale: false, tier: "free" } }] },
      }));
      return;
    }
    if (req.method === "GET" && url.pathname === "/v1/accounts") {
      res.end(JSON.stringify({ accounts }));
      return;
    }
    if (req.method === "PATCH" && url.pathname === "/v1/accounts/acc-1") {
      const body = await readJson(req);
      receivedPatches.push(body);
      if (typeof body.max_concurrent === "number") accounts[0].max_concurrent = body.max_concurrent;
      res.end(JSON.stringify({ account: accounts[0] }));
      return;
    }
    if (req.method === "GET" && url.pathname === "/v1/employees") {
      res.end(JSON.stringify({ employees }));
      return;
    }
    if (req.method === "POST" && url.pathname === "/v1/employees") {
      const body = await readJson(req);
      const created = {
        id: "em_2",
        handle: typeof body.handle === "string" ? body.handle : "designer",
        name: String(body.name),
        description: typeof body.description === "string" ? body.description : "",
        avatar: 0,
        status: body.account ? "ready" : "needs_account",
        label: body.account ? "Sẵn sàng" : "Chưa có tài khoản",
        has_account: Boolean(body.account),
        open_tasks: 0,
        running_tasks: 0,
        current_task: null,
        last_backup_at: null,
        created_at: "2026-12-21T00:00:00.000Z",
        updated_at: "2026-12-21T00:00:00.000Z",
        version: 1,
        account: body.account ? "Muse 1" : null,
        swap_mode: body.swap_mode ?? "merge",
        auto_swap: Boolean(body.auto_swap),
        files: 0,
        bytes: 0,
      };
      employees.push(created);
      res.statusCode = 201;
      res.end(JSON.stringify({ employee: created }));
      return;
    }
    if (req.method === "PATCH" && url.pathname === "/v1/employees/em_1") {
      const body = await readJson(req);
      Object.assign(employees[0], body);
      res.end(JSON.stringify({ employee: employees[0] }));
      return;
    }
    if (req.method === "POST" && url.pathname === "/v1/employees/em_1/account") {
      const body = await readJson(req);
      employees[0].has_account = true;
      employees[0].account = String(body.account);
      employees[0].status = "ready";
      res.end(JSON.stringify({ swap: { status: "done" }, employee: employees[0] }));
      return;
    }
    if (req.method === "POST" && url.pathname === "/v1/employees/em_1/sync") {
      employees[0].last_backup_at = "2026-12-21T01:00:00.000Z";
      res.end(JSON.stringify({ changed: true, changed_files: 2, files: 5, files_read: 5, snapshot_id: "snap_1", employee: employees[0] }));
      return;
    }
    if (req.method === "DELETE" && url.pathname === "/v1/employees/em_1/account") {
      employees[0].has_account = false;
      employees[0].account = null;
      employees[0].status = "needs_account";
      res.end(JSON.stringify({ employee: employees[0] }));
      return;
    }
    if (req.method === "DELETE" && url.pathname === "/v1/employees/em_2") {
      res.end(JSON.stringify({ deleted: true, id: "em_2" }));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ code: "not_found" }));
  });

  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const upstreamPort = (upstream.address() as { port: number }).port;

  process.env.MUSE4AI_BASE_URL = `http://127.0.0.1:${upstreamPort}`;
  process.env.MUSE4AI_API_KEY = "msk_test_staff";

  const { closeDb } = await import("../src/db.js");
  const { bootstrapOwnerUser, mountAuth } = await import("../src/auth.js");
  await bootstrapOwnerUser();
  const { mountMuse4aiSettings } = await import("../src/muse4ai/settings.js");


  const app = express();
  mountAuth(app);
  mountMuse4aiSettings(app);
  const relay = createServer(app);
  await new Promise<void>((resolve) => relay.listen(0, "127.0.0.1", resolve));
  const relayOrigin = `http://127.0.0.1:${(relay.address() as { port: number }).port}`;
  const base = `${relayOrigin}/api/muse4ai`;

  const loginRes = await fetch(`${relayOrigin}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Requested-With": "fetch" },
    body: JSON.stringify({ email: process.env.OWNER_EMAIL, password: process.env.OWNER_PASSWORD }),
  });
  assert.equal(loginRes.status, 200);
  const { token } = await loginRes.json() as { token: string };

  const api = (p: string, method = "GET", body?: unknown) => fetch(base + p, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      "X-Requested-With": "fetch",
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

  try {
    // 1. Account PATCH validation for OpenAPI fields (exec_mode, max_concurrent 1..20, ui_max_concurrent 1..5, cookies)
    assert.equal((await api("/accounts/acc-1", "PATCH", { max_concurrent: 21 })).status, 400);
    assert.equal((await api("/accounts/acc-1", "PATCH", { ui_max_concurrent: 6 })).status, 400);
    assert.equal((await api("/accounts/acc-1", "PATCH", { cookies: "   " })).status, 400);

    const secretCookie = "c_user=123; xs=secret_token_value";
    const okPatch = await api("/accounts/acc-1", "PATCH", {
      exec_mode: "ui",
      max_concurrent: 8,
      ui_max_concurrent: 3,
      cookies: secretCookie,
    });
    assert.equal(okPatch.status, 200);
    const okPatchText = await okPatch.text();
    assert.ok(!okPatchText.includes(secretCookie), "cookies must not leak in response");
    assert.equal(receivedPatches[0].exec_mode, "ui");
    assert.equal(receivedPatches[0].max_concurrent, 8);
    assert.equal(receivedPatches[0].ui_max_concurrent, 3);
    assert.equal(receivedPatches[0].cookies, secretCookie);

    // 2. Employee CRUD + sync + account attach/detach
    const listRes = await api("/employees");
    assert.equal(listRes.status, 200);
    const listJson = await listRes.json() as { employees: Array<{ id: string }> };
    assert.equal(listJson.employees.length, 1);

    assert.equal((await api("/employees", "POST", { name: "" })).status, 400);
    assert.equal((await api("/employees", "POST", { name: "Ok", swap_mode: "invalid" })).status, 400);

    const createRes = await api("/employees", "POST", { name: "Designer", handle: "designer", swap_mode: "clean", auto_swap: true });
    assert.equal(createRes.status, 201);

    const patchEmp = await api("/employees/em_1", "PATCH", { name: "Lead Scriptwriter", auto_swap: true });
    assert.equal(patchEmp.status, 200);
    assert.equal((await patchEmp.json() as { employee: { name: string } }).employee.name, "Lead Scriptwriter");

    const attachRes = await api("/employees/em_1/account", "POST", { account: "acc-1", mode: "merge" });
    assert.equal(attachRes.status, 200);
    assert.equal((await attachRes.json() as { employee: { has_account: boolean } }).employee.has_account, true);

    const syncRes = await api("/employees/em_1/sync", "POST");
    assert.equal(syncRes.status, 200);
    assert.equal((await syncRes.json() as { changed_files: number }).changed_files, 2);

    const detachRes = await api("/employees/em_1/account", "DELETE");
    assert.equal(detachRes.status, 200);
    assert.equal((await detachRes.json() as { employee: { has_account: boolean } }).employee.has_account, false);

    const delRes = await api("/employees/em_2", "DELETE");
    assert.equal(delRes.status, 200);
  } finally {
    relay.close();
    relay.closeAllConnections();
    upstream.close();
    upstream.closeAllConnections();
    closeDb();
    rmSync(temp, { recursive: true, force: true });
  }
});
