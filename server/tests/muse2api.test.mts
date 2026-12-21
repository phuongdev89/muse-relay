import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import express from "express";

test("Muse2API mode survives reload and isolates gateway threads by login session", async () => {
  const directory = await mkdtemp(join(tmpdir(), "relay-muse2api-"));
  const thread = "https://muse.ai/thread/12345678-1234-4321-8765-123456789012";
  const requests: { path?: string; authorization?: string; account: unknown; body: unknown }[] = [];
  const upstream = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    requests.push({
      path: req.url,
      authorization: req.headers.authorization,
      account: req.headers["x-account-id"],
      body: JSON.parse(body),
    });
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(': keepalive\n\ndata: {"choices":[{"delta":{"content":"Xin ');
    res.end(`chào"}}]}\n\ndata: ${JSON.stringify({ thread, choices: [] })}\n\ndata: [DONE]\n\n`);
  });
  const listen = async (server: Server) => {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    return `http://127.0.0.1:${address.port}`;
  };

  const upstreamOrigin = await listen(upstream);
  const ownerEmail = "muse2api@example.test";
  const password = "muse2api-test-password";
  Object.assign(process.env, {
    RELAY_DB_PATH: join(directory, "relay.db"),
    RELAY_OWNER_ID: "",
    OWNER_EMAIL: ownerEmail,
    OWNER_PASSWORD: password,
    OWNER_PASSWORD_HASH: "",
    MUSE2API_BASE_URL: upstreamOrigin + "/v1/",
    MUSE2API_API_KEY: "test-m2a-key",
    MUSE2API_ACCOUNT_ID: "acc_test",
    MUSE4AI_BASE_URL: upstreamOrigin,
    MUSE4AI_API_KEY: "test-m4a-key",
  });
  const { bootstrapOwnerUser, mountAuth } = await import("../src/auth.js");
  const { closeDb } = await import("../src/db.js");
  const { mountMuse2api } = await import("../src/muse2api.js");
  const { mountMuse4aiSettings } = await import("../src/muse4ai/settings.js");
  await bootstrapOwnerUser();
  const app = express();
  mountAuth(app);
  mountMuse2api(app);
  mountMuse4aiSettings(app);
  const local = createServer(app);
  const base = await listen(local);

  try {
    async function login(apiMode: string) {
      const response = await fetch(base + "/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: ownerEmail, password, apiMode }),
      });
      assert.equal(response.status, 200);
      const envelope = await response.json();
      assert.equal(envelope.user.apiMode, apiMode);
      return envelope.token as string;
    }
    function call(path: string, token: string, body?: object, method = body ? "POST" : "GET") {
      return fetch(base + path, {
        method,
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: body && JSON.stringify(body),
      });
    }

    const m4a = await login("muse4ai");
    const settings = await call("/api/muse4ai/settings", m4a);
    assert.deepEqual(await settings.json(), {
      configured: true, endpoint: upstreamOrigin, source: "environment", studio_provider: "muse4ai",
    });
    assert.equal((await call("/api/muse4ai/settings", m4a, { apiKey: "ignored" }, "PUT")).status, 404);

    const m2a = await login("muse2api");
    const me = await call("/api/auth/me", m2a);
    assert.equal((await me.json()).user.apiMode, "muse2api");
    assert.equal((await call("/api/muse2api/chat", m4a, { message: "denied" })).status, 403);

    const first = await call("/api/muse2api/chat", m2a, { message: "Hello" });
    assert.equal(first.status, 200);
    const { reply, conversationId } = await first.json();
    assert.equal(reply, "Xin chào");
    assert.equal(typeof conversationId, "string");
    assert.notEqual(conversationId, thread);

    const other = await login("muse2api");
    assert.equal((await call("/api/muse2api/chat", other, { message: "denied", conversationId })).status, 404);
    const next = await call("/api/muse2api/chat", m2a, { message: "Again", conversationId });
    assert.equal(next.status, 200);
    assert.deepEqual(await next.json(), { reply: "Xin chào", conversationId });
    assert.deepEqual(requests, ["Hello", "Again"].map((content, index) => ({
      path: "/v1/chat/completions",
      authorization: "Bearer test-m2a-key",
      account: "acc_test",
      body: { model: "muse-chat", messages: [{ role: "user", content }], stream: true, thread: index ? thread : null },
    })));
  } finally {
    await Promise.all([local, upstream].map((server) => new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
      server.closeAllConnections();
    })));
    closeDb();
    await rm(directory, { recursive: true, force: true });
  }
});
