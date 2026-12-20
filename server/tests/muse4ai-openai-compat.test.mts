import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";

const dir = await mkdtemp(path.join(os.tmpdir(), "relay-muse4ai-compat-"));
process.env.RELAY_DB_PATH = path.join(dir, "relay.db");
process.env.RELAY_SIGNING_SECRET = "isolated-compat-test-signing-secret";
process.env.FREEZE_SUBMIT = "false";
process.env.RELAY_ENABLE_LEGACY_HELPER = "false";
process.env.MUSE4AI_BASE_URL = "";
process.env.MUSE4AI_API_KEY = "";

const records = [
  { id: "account-1", alias: "First", state: "ready", available: true },
  { id: "account-2", alias: "Second", state: "ready", available: true },
];
const seen: Array<{ key: string; prompt: string; account: string }> = [];
const jobs = new Map<string, { id: string; prompt: string; account: string }>();
let replyAccount: string | undefined;
let polledJob: string | undefined;
const upstream = http.createServer(async (req, res) => {
  assert.equal(req.headers.authorization, "Bearer fake-m4a-staff");
  res.setHeader("Content-Type", "application/json");
  if (req.url === "/v1/status") {
    res.end(JSON.stringify({ service: "muse4ai", version: "test", accounts: { items: [] }, key: { scope: "staff" } }));
  } else if (req.url === "/v1/accounts") {
    res.end(JSON.stringify({ accounts: records }));
  } else if (req.method === "POST" && req.url === "/v1/jobs") {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const { kind, prompt, account } = JSON.parse(Buffer.concat(chunks).toString());
    assert.equal(kind, "chat");
    const key = String(req.headers["idempotency-key"]);
    seen.push({ key, prompt, account });
    const match = jobs.get(key);
    if (match && (match.prompt !== prompt || match.account !== account)) {
      res.statusCode = 422;
      res.end(JSON.stringify({ code: "idempotency_conflict" }));
      return;
    }
    const job = match ?? { id: randomUUID(), prompt, account };
    jobs.set(key, job);
    res.statusCode = 202;
    if (prompt === "wait for the result") {
      res.end(JSON.stringify({ jobs: [{ id: job.id, kind, account, status: "queued" }] }));
      return;
    }
    res.end(JSON.stringify({ jobs: [{
      id: job.id, kind, account: replyAccount ?? account, status: "succeeded",
      result: { text: "M4A reply" }, outputs: [],
    }] }));
  } else if (req.method === "GET" && req.url?.startsWith("/v1/jobs/")) {
    polledJob = req.url.split("/").at(-1);
    const job = [...jobs.values()].find((item) => item.id === polledJob);
    res.end(JSON.stringify({
      id: job?.id, kind: "chat", account: job?.account, status: "succeeded",
      result: { text: "M4A result after polling" }, outputs: [],
    }));
  } else {
    res.statusCode = 404;
    res.end("{}");
  }
});
const relay = http.createServer();
for (const server of [upstream, relay]) {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
}
const origin = (server: http.Server) => `http://127.0.0.1:${(server.address() as { port: number }).port}`;
const { db } = await import("../src/db.js");
const { generateApiKeySecret } = await import("../src/apikeys.js");
const { mountGateway } = await import("../src/gateway.js");
const { muse4aiConnection, saveMuse4aiSettings } = await import("../src/muse4ai/settingsStore.js");

const app = express();
mountGateway(app);
relay.on("request", app);
test.after(async () => {
  for (const server of [relay, upstream]) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  db.close();
  await rm(dir, { recursive: true, force: true });
});

const owner = randomUUID();
const legacyOwner = randomUUID();
saveMuse4aiSettings(owner, muse4aiConnection(origin(upstream), "fake-m4a-staff"));
function keyFor(ownerId: string): string {
  const created = generateApiKeySecret();
  db.prepare("INSERT INTO relay_api_keys (id, owner_id, name, prefix, key_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run(randomUUID(), ownerId, "integration", created.prefix, created.keyHash, new Date().toISOString());
  return created.key;
}
const key = keyFor(owner);
const otherKey = keyFor(owner);
const legacyKey = keyFor(legacyOwner);
async function call(route: string, token = key, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${token}`);
  return fetch(`${origin(relay)}${route}`, { ...init, headers });
}
function chat(prompt: string, options: { token?: string; stream?: boolean; model?: string; requestKey?: string } = {}) {
  return call("/v1/chat/completions", options.token ?? key, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Idempotency-Key": options.requestKey ?? "shared-retry-key" },
    body: JSON.stringify({
      model: options.model ?? "account-2",
      messages: [{ role: "user", content: prompt }],
      stream: options.stream,
    }),
  });
}

test("OpenAI aliases list M4A accounts, require a Relay key, and keep unconfigured workspaces isolated", async () => {
  const unauth = await fetch(`${origin(relay)}/v1/models`);
  assert.equal(unauth.status, 401);
  const legacy = await call("/v1/models", legacyKey);
  assert.equal(legacy.status, 503);
  assert.equal((await legacy.json()).error.code, "m4a_not_configured");
  const noConnection = await chat("stays in Relay", { token: legacyKey });
  assert.equal(noConnection.status, 503);
  assert.equal(seen.length, 0);
  const models = await call("/api/v1/models");
  assert.equal(models.status, 200);
  assert.deepEqual((await models.json()).data.map((entry) => [entry.id, entry.display_name]),
    [["account-1", "First"], ["account-2", "Second"]]);
});

test("OpenAI chat uses the model alias, scopes idempotency per Relay key, and delivers SSE", async () => {
  const first = await chat("same body");
  assert.equal(first.status, 200);
  const result = await first.json();
  assert.equal(result.choices[0].message.content, "M4A reply");
  const retry = await chat("same body");
  assert.equal((await retry.json()).id, result.id);
  assert.deepEqual(seen[0], seen[1]);
  assert.equal(seen[0].account, "Second");

  const conflict = await chat("changed body");
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json()).error.code, "idempotency_conflict");

  const separate = await chat("same body", { token: otherKey, stream: true });
  assert.match(separate.headers.get("Content-Type") ?? "", /text\/event-stream/);
  assert.match(await separate.text(), /M4A reply[\s\S]*"finish_reason":"stop"[\s\S]*\[DONE\]/);
  assert.notEqual(seen[0].key, seen.at(-1)?.key);
  assert.equal((await chat("hello", { model: "missing" })).status, 404);
});

test("OpenAI gateway rejects wrong-account output and media without a compliant scheduler", async () => {
  replyAccount = "First";
  const mismatched = await chat("same body");
  assert.equal(mismatched.status, 502);
  assert.equal((await mismatched.json()).error.code, "m4a_account_mismatch");
  const before = seen.length;
  const media = await call("/v1/IMAGES/generations", key, { method: "POST" });
  assert.equal(media.status, 501);
  assert.equal((await media.json()).error.code, "m4a_operation_unavailable");
  assert.equal(seen.length, before);
  const spec = await fetch(`${origin(relay)}/v1/openapi.json?transport=m4a`);
  assert.deepEqual(Object.keys((await spec.json()).paths), ["/models", "/chat/completions"]);
});

test("OpenAI chat polls a queued Muse4AI job before delivering the final response", async () => {
  const response = await chat("wait for the result", { requestKey: "pending-job" });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.id, `chatcmpl-${polledJob}`);
  assert.equal(result.choices[0].message.content, "M4A result after polling");
});
