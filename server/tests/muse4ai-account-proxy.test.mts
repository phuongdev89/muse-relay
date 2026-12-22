import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import express from "express";

test("M4A account & proxy CRUD, preserve proxy on alias edit, failed proxy test (HTTP 200), secret redaction, and routing switches regression", async () => {
  const temp = mkdtempSync(join(tmpdir(), "m4a-account-proxy-"));
  const key = "m4a-staff-secret-key";
  const secretCookie = "session_token=super_secret_cookie_value";
  const secretProxyPass = "super_secret_proxy_pass";

  let accounts: Array<Record<string, unknown>> = [
    {
      id: "acc-1",
      alias: "Main Account",
      group: "ready",
      state: "ready",
      proxy_id: "px-1",
      proxy_label: "US-1",
      is_direct: false,
      employee: null,
      available: true,
      media_rotation: true,
      media_when_staffed: true,
      max_concurrent: 3,
    },
  ];

  let proxies: Array<Record<string, unknown>> = [
    {
      id: "px-1",
      label: "US-1",
      scheme: "http",
      host: "10.0.0.1",
      port: 8080,
      has_auth: true,
      health: "healthy",
      exit_ip_masked: "10.0.0.*",
      country: "US",
      latency_ms: 42,
      last_tested_at: "2026-12-20T17:00:00Z",
      last_error: null,
      account_count: 1,
      is_direct: false,
      created_at: "2026-12-20T16:00:00Z",
    },
  ];

  const upstreamRequests: Array<{ method: string; url: string; body: Record<string, unknown> | null }> = [];

  const upstream = createServer(async (req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.headers.authorization !== `Bearer ${key}`) {
      res.writeHead(401).end('{"code":"unauthorized"}');
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    const body = raw ? JSON.parse(raw) as Record<string, unknown> : null;
    upstreamRequests.push({ method: req.method ?? "GET", url: req.url ?? "/", body });

    if (req.url === "/v1/status" && req.method === "GET") {
      res.end(JSON.stringify({
        service: "muse4ai",
        version: "4.0.0",
        key: { scope: "staff" },
        capabilities: { chat: true, image_from_text: true, video_from_text: true },
        limits: { chat_prompt_max_chars: 32000 },
        accounts: { items: accounts.map((a) => ({ alias: a.alias, waiting_until: null, quota: { stale: false, weekly_used_percent: a.weekly_used_percent ?? 12 } })) },
      }));
      return;
    }

    if (req.url === "/v1/accounts" && req.method === "GET") {
      res.end(JSON.stringify({ accounts }));
      return;
    }

    if (req.url === "/v1/accounts" && req.method === "POST") {
      const id = `acc-${accounts.length + 1}`;
      const proxyInput = typeof body?.proxy === "string" ? body.proxy : "direct";
      const assignedProxy = proxyInput === "random" ? proxies[0] : proxies.find((p) => p.id === proxyInput || p.label === proxyInput);
      if (assignedProxy && assignedProxy.health !== "healthy") {
        res.writeHead(409).end('{"code":"no_proxy"}');
        return;
      }
      const created = {
        id,
        alias: String(body?.alias ?? ""),
        group: body?.mode === "cookie" ? "ready" : "needs_user",
        state: body?.mode === "cookie" ? "ready" : "draft",
        proxy_id: assignedProxy ? assignedProxy.id : null,
        proxy_label: assignedProxy ? assignedProxy.label : null,
        is_direct: !assignedProxy,
        employee: null,
        available: body?.mode === "cookie",
        media_rotation: true,
        media_when_staffed: body?.media_when_staffed ?? true,
        max_concurrent: 3,
      };
      accounts.push(created);
      res.writeHead(201).end(JSON.stringify({ account: created }));
      return;
    }

    if (req.url?.startsWith("/v1/accounts/") && req.method === "PATCH") {
      const ref = decodeURIComponent(req.url.slice("/v1/accounts/".length));
      const idx = accounts.findIndex((a) => a.id === ref || a.alias === ref);
      if (idx === -1) {
        res.writeHead(404).end('{"code":"not_found"}');
        return;
      }
      if (body?.alias === "BusyConflict") {
        res.writeHead(409).end(JSON.stringify({
          code: "account_busy",
          detail: `Account is busy with secret ${secretCookie}`,
        }));
        return;
      }
      const current = accounts[idx];
      // Simulate M4A contract: omitting `proxy` resets to Direct!
      const proxyField = body?.proxy;
      const nextProxy = typeof proxyField === "string" && proxyField !== "direct"
        ? (proxyField === "random" ? proxies[0] : proxies.find((p) => p.id === proxyField || p.label === proxyField))
        : undefined;
      const updated = {
        ...current,
        ...(typeof body?.alias === "string" ? { alias: body.alias } : {}),
        ...(typeof body?.paused === "boolean" ? { group: body.paused ? "paused" : "ready" } : {}),
        ...(typeof body?.max_concurrent === "number" ? { max_concurrent: body.max_concurrent } : {}),
        proxy_id: nextProxy ? nextProxy.id : null,
        proxy_label: nextProxy ? nextProxy.label : null,
        is_direct: !nextProxy,
      };
      accounts[idx] = updated;
      res.end(JSON.stringify({ account: updated }));
      return;
    }

    if (req.url?.startsWith("/v1/accounts/") && req.method === "DELETE") {
      const ref = decodeURIComponent(req.url.slice("/v1/accounts/".length).split("?")[0]);
      accounts = accounts.filter((a) => a.id !== ref);
      res.end(JSON.stringify({ deleted: true, id: ref }));
      return;
    }

    if (req.url === "/v1/proxies" && req.method === "GET") {
      res.end(JSON.stringify({ proxies }));
      return;
    }

    if (req.url === "/v1/proxies" && req.method === "POST") {
      const created = {
        id: `px-${proxies.length + 1}`,
        label: String(body?.label ?? `${body?.host}:${body?.port}`),
        scheme: body?.scheme ?? "http",
        host: String(body?.host),
        port: Number(body?.port),
        username: body?.username ?? "leaked-upstream-user",
        password: body?.password ?? secretProxyPass,
        has_auth: Boolean(body?.username || body?.password),
        health: "untested",
        exit_ip_masked: null,
        country: null,
        latency_ms: null,
        last_tested_at: null,
        last_error: null,
        account_count: 0,
        is_direct: false,
        created_at: "2026-12-20T17:10:00Z",
      };
      proxies.push(created);
      res.writeHead(201).end(JSON.stringify({ proxy: created }));
      return;
    }

    if (req.url?.endsWith("/test") && req.url.startsWith("/v1/proxies/") && req.method === "POST") {
      const id = decodeURIComponent(req.url.slice("/v1/proxies/".length, -"/test".length));
      const idx = proxies.findIndex((p) => p.id === id);
      if (idx === -1) {
        res.writeHead(404).end('{"code":"not_found"}');
        return;
      }
      // Simulate M4A contract: failed proxy test returns HTTP 200 with health: "failed"
      const tested = {
        ...proxies[idx],
        health: proxies[idx].host === "127.0.0.3" ? "failed" : "healthy",
        latency_ms: null,
        last_tested_at: "2026-12-20T17:15:00Z",
        last_error: "ECONNREFUSED",
      };
      proxies[idx] = tested;
      res.end(JSON.stringify({ proxy: tested }));
      return;
    }

    if (req.url?.startsWith("/v1/proxies/") && req.method === "PATCH") {
      const id = decodeURIComponent(req.url.slice("/v1/proxies/".length));
      const idx = proxies.findIndex((p) => p.id === id);
      if (idx === -1) {
        res.writeHead(404).end('{"code":"not_found"}');
        return;
      }
      const updated = {
        ...proxies[idx],
        ...(typeof body?.label === "string" ? { label: body.label } : {}),
        ...(body?.clear_auth ? { has_auth: false } : {}),
      };
      proxies[idx] = updated;
      res.end(JSON.stringify({ proxy: updated }));
      return;
    }

    if (req.url?.startsWith("/v1/proxies/") && req.method === "DELETE") {
      const id = decodeURIComponent(req.url.slice("/v1/proxies/".length));
      proxies = proxies.filter((p) => p.id !== id);
      res.end(JSON.stringify({ deleted: true, id }));
      return;
    }

    res.writeHead(404).end("{}");
  });

  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const addr = upstream.address();
  assert.ok(addr && typeof addr !== "string");
  const endpoint = `http://127.0.0.1:${addr.port}`;

  process.env.RELAY_DB_PATH = join(temp, "relay.db");
  process.env.RELAY_SIGNING_SECRET = "isolated-m4a-account-proxy-secret";
  process.env.RELAY_OWNER_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  process.env.OWNER_EMAIL = "owner@example.test";
  process.env.OWNER_PASSWORD = "owner-password";
  process.env.OWNER_PASSWORD_HASH = "";
  process.env.MUSE4AI_BASE_URL = endpoint;
  process.env.MUSE4AI_API_KEY = key;

  const { closeDb } = await import("../src/db.js");
  const { bootstrapOwnerUser, mountAuth } = await import("../src/auth.js");
  const { mountMuse4aiSettings } = await import("../src/muse4ai/settings.js");
  await bootstrapOwnerUser();
  const app = express();
  mountAuth(app);
  mountMuse4aiSettings(app);
  const relay = app.listen(0, "127.0.0.1");

  try {
    await new Promise<void>((resolve) => relay.once("listening", resolve));
    const relayAddr = relay.address();
    assert.ok(relayAddr && typeof relayAddr !== "string");
    const base = `http://127.0.0.1:${relayAddr.port}`;

    const login = await fetch(`${base}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: process.env.OWNER_EMAIL, password: process.env.OWNER_PASSWORD }),
    });
    assert.equal(login.status, 200);
    const { token } = await login.json() as { token: string };

    const api = (path: string, method = "GET", body?: unknown) =>
      fetch(`${base}/api/muse4ai${path}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });

    // 1. Edit alias WITHOUT sending `proxy` -> Relay must preserve current `px-1` instead of letting M4A reset to Direct
    const renameRes = await api("/accounts/acc-1", "PATCH", { alias: "Renamed Account" });
    assert.equal(renameRes.status, 200);
    const renamed = await renameRes.json() as { account: { alias: string; proxy_id: string | null; is_direct: boolean } };
    assert.equal(renamed.account.alias, "Renamed Account");
    assert.equal(renamed.account.proxy_id, "px-1");
    assert.equal(renamed.account.is_direct, false);

    const lastPatch = [...upstreamRequests].reverse().find((r) => r.method === "PATCH" && r.url === "/v1/accounts/acc-1");
    assert.equal(lastPatch?.body?.proxy, "px-1");

    // 2. Upstream 409 conflict passthrough without leaking upstream error detail
    const conflictRes = await api("/accounts/acc-1", "PATCH", { alias: "BusyConflict" });
    assert.equal(conflictRes.status, 409);
    const conflictText = await conflictRes.text();
    assert.ok(!conflictText.includes(secretCookie), "upstream error detail must not leak secrets");

    // 2b. Reject invalid or whitespace-only proxy on PATCH before calling upstream
    const patchCountBefore = upstreamRequests.filter((r) => r.method === "PATCH").length;
    for (const badProxy of [123, null, "", "   ", { id: "px-1" }]) {
      const badRes = await api("/accounts/acc-1", "PATCH", { alias: "ShouldFail", proxy: badProxy });
      assert.equal(badRes.status, 400);
    }
    const patchCountAfter = upstreamRequests.filter((r) => r.method === "PATCH").length;
    assert.equal(patchCountAfter, patchCountBefore, "invalid proxy must be rejected before calling upstream PATCH");

    // 2c. Explicit proxy: "direct" switches to Direct
    const directRes = await api("/accounts/acc-1", "PATCH", { alias: "Direct Account", proxy: "direct" });
    assert.equal(directRes.status, 200);
    const directData = await directRes.json() as { account: { proxy_id: string | null; is_direct: boolean } };
    assert.equal(directData.account.proxy_id, null);
    assert.equal(directData.account.is_direct, true);

    // 3. Create browser draft with random proxy, and cookie account with secret redaction
    const browserRes = await api("/accounts", "POST", { alias: "Draft Browser", mode: "browser", proxy: "random" });
    assert.equal(browserRes.status, 201);
    const browserData = await browserRes.json() as { account: { id: string; state: string; proxy_id: string | null } };
    assert.equal(browserData.account.state, "draft");
    assert.equal(browserData.account.proxy_id, "px-1");

    proxies[0] = { ...proxies[0], health: "untested" };
    const explicitRes = await api("/accounts", "POST", { alias: "Explicit Proxy", proxy: "px-1" });
    assert.equal(explicitRes.status, 201);
    assert.equal((await explicitRes.json() as { account: { proxy_id: string } }).account.proxy_id, "px-1");
    const preflight = upstreamRequests.findIndex((r) => r.url === "/v1/proxies/px-1/test");
    assert.ok(preflight >= 0);
    assert.equal(upstreamRequests[preflight + 1]?.body?.proxy, "px-1");

    const cookieRes = await api("/accounts", "POST", { alias: "Cookie Acc", mode: "cookie", cookies: secretCookie });
    assert.equal(cookieRes.status, 201);
    const cookieText = await cookieRes.text();
    assert.ok(!cookieText.includes(secretCookie), "cookies must never appear in response");

    // Reject cookies in browser mode
    assert.equal((await api("/accounts", "POST", { alias: "Bad", mode: "browser", cookies: secretCookie })).status, 400);

    // 4. Proxy CRUD + secret redaction + test returning HTTP 200 with health: "failed"
    const createPxRes = await api("/proxies", "POST", {
      scheme: "socks5",
      host: "127.0.0.2",
      port: 1080,
      label: "SG-1",
      username: "proxyuser",
      password: secretProxyPass,
    });
    assert.equal(createPxRes.status, 201);
    const createPxText = await createPxRes.text();
    assert.ok(!createPxText.includes(secretProxyPass), "proxy password must never appear in response");
    assert.ok(!createPxText.includes("proxyuser"), "proxy username must never appear in response");
    const createdPx = JSON.parse(createPxText) as { proxy: { id: string; has_auth: boolean } };
    assert.equal(createdPx.proxy.has_auth, true);

    assert.equal(proxies.find((proxy) => proxy.id === createdPx.proxy.id)?.health, "healthy");
    const rejected = await api("/proxies", "POST", { host: "127.0.0.3", port: 1080 });
    assert.equal(rejected.status, 409);
    assert.equal((await rejected.json() as { error: string }).error, "muse4ai_proxy_test_failed");
    assert.ok(!proxies.some((proxy) => proxy.host === "127.0.0.3"));

    const stored = proxies.find((proxy) => proxy.id === createdPx.proxy.id)!;
    stored.host = "127.0.0.3"; // A previously healthy, saved proxy can later fail.
    const testPxRes = await api(`/proxies/${createdPx.proxy.id}/test`, "POST");
    assert.equal(testPxRes.status, 200);
    const testPx = await testPxRes.json() as { proxy: { health: string; last_error: string | null } };
    assert.equal(testPx.proxy.health, "failed");
    assert.equal(testPx.proxy.last_error, "ECONNREFUSED");

    const patchPxRes = await api(`/proxies/${createdPx.proxy.id}`, "PATCH", { label: "SG-1-Updated", clear_auth: true });
    assert.equal(patchPxRes.status, 200);
    assert.equal((await patchPxRes.json() as { proxy: { has_auth: boolean } }).proxy.has_auth, false);

    assert.equal((await api(`/proxies/${createdPx.proxy.id}`, "DELETE")).status, 200);

    // 5. Regression: three routing switches (chat, image, video) persist across account updates
    const modesRes = await api("/accounts/acc-1/modes", "PUT", { chat: true, image: false, video: true });
    assert.equal(modesRes.status, 200);
    const listRes = await api("/accounts");
    assert.equal(listRes.status, 200);
    const listJson = await listRes.json() as { accounts: Array<{ id: string; modes: Record<string, boolean> }> };
    const acc1 = listJson.accounts.find((a) => a.id === "acc-1");
    assert.deepEqual(acc1?.modes, { chat: true, image: false, video: true });

    const quotaPath = "/accounts/acc-1/quota/refresh";
    delete process.env.MUSE4AI_DESKTOP_URL;
    delete process.env.MUSE4AI_DESKTOP_MIRROR_KEY;
    const unconfigured = await api(quotaPath, "POST");
    assert.equal(unconfigured.status, 503);
    assert.equal((await unconfigured.json()).error, "muse4ai_quota_desktop_unconfigured");

    const originalFetch = globalThis.fetch;
    const quotaRequests: unknown[] = [];
    process.env.MUSE4AI_DESKTOP_URL = "https://desktop.example.test";
    process.env.MUSE4AI_DESKTOP_MIRROR_KEY = "test-mirror-key";
    globalThis.fetch = async (input, init) => {
      if (String(input) !== "https://desktop.example.test/v1/desktop/command") return originalFetch(input, init);
      const command = JSON.parse(String(init?.body));
      assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer test-mirror-key");
      if (command.command === "app.snapshot") {
        return Response.json({ ok: true, data: { accounts: [
          { id: "acc-1", alias: "Direct Account", avatar: 5, lastActiveAt: 1_790_000_000_000 },
          { id: browserData.account.id, alias: "Different Account", avatar: 7, lastActiveAt: 1_790_000_000_000 },
        ] } });
      }
      quotaRequests.push(command);
      const account = accounts.find((item) => item.id === "acc-1");
      assert.ok(account);
      account.weekly_used_percent = 37;
      return Response.json({ ok: true, data: account });
    };
    try {
      const listing = await api("/accounts");
      assert.equal(listing.status, 200);
      const { accounts: listed } = await listing.json() as {
        accounts: Array<{ id: string; avatar?: number; last_active_at?: number }>;
      };
      assert.equal(listed.find((account) => account.id === "acc-1")?.avatar, 5);
      assert.equal(listed.find((account) => account.id === "acc-1")?.last_active_at, 1_790_000_000_000);
      assert.equal(listed.find((account) => account.id === browserData.account.id)?.avatar, undefined);
      assert.equal((await api("/accounts/unknown/quota/refresh", "POST")).status, 404);
      assert.deepEqual(quotaRequests, []);
      const refreshed = await api(quotaPath, "POST");
      assert.equal(refreshed.status, 200);
      const result = await refreshed.json() as { account: { quota: { weekly_used_percent: number } } };
      assert.equal(result.account.quota.weekly_used_percent, 37);
      assert.deepEqual(quotaRequests, [{ command: "account.readQuota", input: { id: "acc-1" } }]);
    } finally {
      globalThis.fetch = originalFetch;
      delete process.env.MUSE4AI_DESKTOP_URL;
      delete process.env.MUSE4AI_DESKTOP_MIRROR_KEY;
    }

    // 6. Delete account
    assert.equal((await api(`/accounts/${browserData.account.id}?force=true`, "DELETE")).status, 200);
  } finally {
    relay.close();
    upstream.close();
    closeDb();
    rmSync(temp, { recursive: true, force: true });
  }
});
