import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import express from "express";

test("M4A settings verifies staff access and returns account IDs without exposing the key", async () => {
  const temp = mkdtempSync(join(tmpdir(), "m4a-settings-"));
  const key = "m4a-settings-test-key";
  const upstream = createServer((req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.headers.authorization !== `Bearer ${key}`) {
      res.writeHead(401).end('{"code":"unauthorized"}');
    } else if (req.url === "/v1/status") {
      res.end(JSON.stringify({
        service: "muse4ai", version: "4.0.0", key: { scope: "staff" },
        capabilities: { chat: true, image_from_text: true, video_from_text: false }, limits: { chat_prompt_max_chars: 32000 },
        accounts: { items: [{ alias: "Friendly name", waiting_until: null, quota: { stale: false } }] },
      }));
    } else if (req.url === "/v1/accounts") {
      res.end(JSON.stringify({ accounts: [{
        id: "m4a-account-id", alias: "Friendly name", state: "ready", group: "ready",
        employee: null, available: true, media_rotation: true, max_concurrent: 3,
      }] }));
    } else {
      res.writeHead(404).end("{}");
    }
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const address = upstream.address();
  assert.ok(address && typeof address !== "string");
  const endpoint = `http://127.0.0.1:${address.port}`;
  process.env.RELAY_DB_PATH = join(temp, "relay.db");
  process.env.RELAY_SIGNING_SECRET = "isolated-m4a-settings-suite-secret";
  process.env.RELAY_OWNER_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  process.env.OWNER_EMAIL = "test@example.test";
  process.env.OWNER_PASSWORD = "test-password";
  process.env.OWNER_PASSWORD_HASH = "";
  process.env.MUSE4AI_BASE_URL = "";
  process.env.MUSE4AI_API_KEY = "";

  const { closeDb, db } = await import("../src/db.js");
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
    const session = await login.json() as { token: string };
    const request = (path: string, method = "GET", body?: object) => fetch(base + "/api/muse4ai" + path, {
      method,
      headers: { Authorization: `Bearer ${session.token}`, "Content-Type": "application/json" },
      body: body && JSON.stringify(body),
    });
    assert.equal((await request("/accounts")).status, 503);
    assert.equal((await request("/settings", "PUT", { endpoint, apiKey: "wrong" })).status, 422);
    const probe = await request("/settings/test", "POST", { endpoint, apiKey: key });
    assert.equal(probe.status, 200, await probe.clone().text());
    assert.equal((await probe.json() as { accounts: number }).accounts, 1);
    assert.equal(db.prepare("SELECT count(*) FROM relay_muse4ai_settings").pluck().get(), 0);
    const saved = await request("/settings", "PUT", { endpoint, apiKey: key });
    assert.deepEqual(await saved.json(), { configured: true, source: "settings", endpoint });
    const ciphertext = db.prepare("SELECT encrypted_key FROM relay_muse4ai_settings").pluck().get();
    assert.equal(typeof ciphertext, "string");
    assert.ok(!String(ciphertext).includes(key));
    const accountsReply = await request("/accounts");
    assert.equal(accountsReply.status, 200);
    const accounts = await accountsReply.json() as {
      accounts: Array<{ id: string; alias: string; modes: Record<string, boolean> }>;
    };
    assert.equal(accounts.accounts[0]?.id, "m4a-account-id");
    assert.equal(accounts.accounts[0]?.alias, "Friendly name");
    assert.deepEqual(accounts.accounts[0]?.modes, { chat: true, image: true, video: false });
    assert.ok(!JSON.stringify(accounts).includes(key));
    assert.equal((await request("/accounts/m4a-account-id/modes", "PUT", { chat: false })).status, 400);
    const modes = { chat: false, image: true, video: true };
    assert.equal((await request("/accounts/unknown/modes", "PUT", modes)).status, 404);
    const savedModes = await request("/accounts/m4a-account-id/modes", "PUT", modes);
    assert.equal(savedModes.status, 200, await savedModes.clone().text());
    const { account } = await savedModes.json();
    assert.deepEqual(account.configured_modes, modes);
    assert.deepEqual(account.modes, { chat: false, image: true, video: false });
    const { accounts: accountsAfterSave } = await (await request("/accounts")).json();
    assert.deepEqual(accountsAfterSave[0].configured_modes, modes);
    assert.deepEqual(accountsAfterSave[0].modes, account.modes);
    const testSaved = await request("/settings/test", "POST", { endpoint });
    assert.equal(testSaved.status, 200);
    const changedOrigin = await request("/settings/test", "POST", { endpoint: "http://127.0.0.1:1" });
    assert.equal(changedOrigin.status, 400);
  } finally {
    relay.close();
    upstream.close();
    closeDb();
    rmSync(temp, { recursive: true, force: true });
  }
});
