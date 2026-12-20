import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";

const dir = await mkdtemp(path.join(os.tmpdir(), "relay-muse4ai-private-"));
const ownerId = randomUUID();
const otherOwnerId = randomUUID();
const recipient = randomUUID();
const projectId = randomUUID();
const threadId = randomUUID();
const sessionToken = randomUUID();
const otherToken = randomUUID();
const assetBytes = Buffer.from("The test answer attachment.\n");
const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const calls: Array<{ key: string; body: Record<string, unknown> }> = [];
const uploads: Buffer[] = [];
const jobIds = new Map<string, string>();
const remoteConversations = new Map<string, string>();
let loseNextCreateResponse = true;
let changeNextConversation = false;

const upstream = http.createServer(async (req, res) => {
  assert.equal(req.headers.authorization, "Bearer fake-private-api-key");
  const json = (status: number, payload: unknown) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(payload));
  };
  if (req.method === "POST" && req.url === "/v1/references") {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    uploads.push(Buffer.concat(chunks));
    assert.equal(req.headers["x-file-name"], "notes.txt");
    json(201, { reference_id: "remote-ref-1" });
  } else if (req.method === "POST" && req.url === "/v1/jobs") {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    const key = String(req.headers["idempotency-key"]);
    calls.push({ key, body });
    const id = jobIds.get(key) ?? randomUUID();
    jobIds.set(key, id);
    if (!remoteConversations.has(id)) {
      remoteConversations.set(id, changeNextConversation ? randomUUID() : body.conversation_id ?? randomUUID());
      changeNextConversation = false;
    }
    if (loseNextCreateResponse) {
      loseNextCreateResponse = false;
      req.socket.destroy();
      return;
    }
    json(202, { jobs: [{ id, kind: "chat", status: "queued", conversation_id: null }] });
  } else if (req.method === "GET" && req.url?.startsWith("/v1/jobs/")) {
    const id = req.url.slice("/v1/jobs/".length);
    json(200, {
      id, kind: "chat", status: "succeeded", account: "PRIVATE-AGENT", conversation_id: remoteConversations.get(id),
      result: { text: "Test answer" },
      outputs: [
        { asset_id: "remote-asset", filename: "answer.txt", mime: "text/plain", bytes: assetBytes.length, sha256: sha256(assetBytes), available: true },
      ],
    });
  } else if (req.method === "GET" && req.url === "/v1/assets/remote-asset/content") {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end(assetBytes);
  } else {
    json(404, { code: "not_found" });
  }
});
await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
const origin = (server: http.Server) => `http://127.0.0.1:${(server.address() as { port: number }).port}`;

process.env.RELAY_DB_PATH = path.join(dir, "relay.db");
process.env.RELAY_OWNER_ID = "";
process.env.RELAY_SIGNING_SECRET = "private-chat-test-secret";
process.env.FREEZE_SUBMIT = "false";
process.env.MUSE4AI_BASE_URL = origin(upstream);
process.env.MUSE4AI_API_KEY = "fake-private-api-key";
process.env.MUSE4AI_ACCOUNT_MAP = JSON.stringify({ [recipient]: "private-agent" });
process.env.MUSE4AI_PRIVATE_CHAT_ENABLED = "true";

const { db, initSchema } = await import("../src/db.js");
const { saveGatewayFile, getGatewayFileForOwner } = await import("../src/files.js");
const { mountOwnerApi } = await import("../src/ownerApi.js");
const { runMuse4aiPrivateChatTick } = await import("../src/muse4ai/privateChat.js");

const app = express();
mountOwnerApi(app);
const relay = http.createServer(app);
await new Promise<void>((resolve) => relay.listen(0, "127.0.0.1", resolve));

test.after(async () => {
  for (const server of [relay, upstream]) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  db.close();
  await rm(dir, { recursive: true, force: true });
});

const now = new Date().toISOString();
for (const [id, token] of [[ownerId, sessionToken], [otherOwnerId, otherToken]] as const) {
  db.prepare("INSERT INTO owner_users (id, email, password_hash, role) VALUES (?, ?, 'unused', 'admin')")
    .run(id, `${id}@example.test`);
  db.prepare(`
    INSERT INTO owner_sessions (id, user_id, token_hash, created_at, expires_at, last_seen_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(randomUUID(), id, sha256(token), now, new Date(Date.now() + 3_600_000).toISOString(), now);
}
db.prepare("INSERT INTO relay_muses (id, owner_id, recipient, name) VALUES (?, ?, ?, 'Agent')")
  .run(randomUUID(), ownerId, recipient);
db.prepare("INSERT INTO relay_projects (id, owner_id, name) VALUES (?, ?, 'Project')")
  .run(projectId, ownerId);
db.prepare(`
  INSERT INTO relay_conversations (id, project_id, owner_id, title, mode, participants)
  VALUES (?, ?, ?, 'Private chat', 'muse_single', ?)
`).run(threadId, projectId, ownerId, JSON.stringify([{ kind: "muse", ref: recipient, name: "Agent" }]));
const legacyId = randomUUID();
db.prepare(`
  INSERT INTO relay_messages (id, owner_id, recipient, action, params, status, nonce, expires_at, expires_at_unix, signature, created_at)
  VALUES (?, ?, ?, 'chat', ?, 'done', ?, ?, 1000, 'sig', '2025-01-01T00:00:00.000Z')
`).run(legacyId, ownerId, recipient, JSON.stringify({ prompt: "from v2", thread_id: threadId }), randomUUID(), now);

function submit(
  prompt: string,
  options: { requestId?: string; thread?: string | null; paths?: string[]; reply?: object; token?: string } = {},
): Promise<Response> {
  return fetch(`${origin(relay)}/api/messages/submit`, {
    method: "POST",
    headers: { Authorization: `Bearer ${options.token ?? sessionToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      recipient,
      action: "chat",
      client_request_id: options.requestId ?? randomUUID(),
      params: {
        prompt,
        thread_id: options.thread === undefined ? threadId : options.thread,
        reference_file_paths: options.paths,
        reply_to: options.reply,
      },
    }),
  });
}

async function timeline(thread: string | null = threadId, token = sessionToken, tail = "") {
  const query = new URLSearchParams();
  if (thread) query.set("thread_id", thread);
  const result = await fetch(`${origin(relay)}/api/muses/${recipient}/thread?${query}${tail}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(result.status, 200);
  return result.json();
}

async function tickNow() {
  db.prepare("UPDATE relay_muse4ai_private_turns SET next_poll_ms = 0").run();
  await runMuse4aiPrivateChatTick();
}

test("private REST chat preserves v2 history, retries across a lost response, scopes files, and continues", async () => {
  initSchema(db);
  const own = saveGatewayFile({ ownerId, uploaderKind: "owner", filename: "notes.txt", buffer: Buffer.from("My notes") });
  const foreign = saveGatewayFile({ ownerId: otherOwnerId, uploaderKind: "owner", filename: "secret.txt", buffer: Buffer.from("Other notes") });
  assert.equal((await submit("Cross-owner", { token: otherToken })).status, 404);
  assert.equal((await submit("Foreign file", { paths: [foreign.gwPath] })).status, 400);
  process.env.FREEZE_SUBMIT = "true";
  assert.equal((await submit("Frozen")).status, 503);
  process.env.FREEZE_SUBMIT = "false";

  const requestId = randomUUID();
  const options = { requestId, paths: [own.gwPath] };
  const first = await submit("Read the notes", options);
  assert.equal(first.status, 201);
  const firstId = (await first.json()).message_id;
  assert.equal((await (await submit("Read the notes", options)).json()).message_id, firstId);
  assert.equal((await submit("Different message", options)).status, 409);
  assert.equal((await submit("Concurrent turn")).status, 409);

  const pending = await timeline();
  assert.deepEqual(pending.items.map((item: { message: { id: string } }) => item.message.id), [legacyId, firstId]);
  assert.equal(pending.items[1].message.status, "pending");
  assert.equal(pending.items[1].message.transport, "muse4ai");
  assert.deepEqual((await timeline(threadId, otherToken)).items, []);

  await tickNow();
  assert.equal(calls.length, 1);
  assert.equal((await timeline()).items[1].message.status, "pending");
  db.prepare("UPDATE relay_muse4ai_private_turns SET connection_id = 'different-connection' WHERE id = ?").run(firstId);
  await tickNow();
  assert.equal(calls.length, 1);
  assert.equal((await timeline()).items[1].message.transport_note, "muse4ai_account_unavailable");
  const { muse4aiConnectionId } = await import("../src/muse4ai/client.js");
  db.prepare("UPDATE relay_muse4ai_private_turns SET connection_id = ? WHERE id = ?").run(muse4aiConnectionId, firstId);
  await tickNow();
  assert.deepEqual(calls[0], calls[1]);
  assert.equal(calls[0]?.body.account, "private-agent");
  assert.deepEqual(calls[0]?.body.attachments, ["remote-ref-1"]);
  assert.equal(uploads.length, 1);
  assert.equal(jobIds.size, 1);
  await tickNow();
  const completed = await timeline();
  const result = completed.items[1].result;
  assert.equal(result.status, "done");
  assert.equal(result.output.text, "Test answer");
  assert.ok(getGatewayFileForOwner(result.output.file_paths[0], ownerId));
  assert.equal(getGatewayFileForOwner(result.output.file_paths[0], otherOwnerId), null);
  assert.equal(JSON.stringify(completed).includes("remote-asset"), false);
  assert.equal(JSON.stringify(completed).includes("fake-private-api-key"), false);

  assert.equal((await submit("More details?", {
    reply: { message_id: firstId, sender: "Agent", excerpt: "Test answer" },
  })).status, 201);
  await tickNow();
  assert.equal(calls[2]?.body.conversation_id, [...remoteConversations.values()][0]);
  assert.equal(calls[2]?.body.prompt, '[Replying to Agent: "Test answer"]\nMore details?');
  await tickNow();

  changeNextConversation = true;
  assert.equal((await submit("Check the conversation handle")).status, 201);
  await tickNow();
  await tickNow();
  const mismatch = (await timeline()).items.at(-1);
  assert.equal(mismatch.result.status, "failed");
  assert.equal(mismatch.result.error, "muse4ai_conversation_mismatch");

  const lastPage = await timeline(threadId, sessionToken, "&limit=1");
  const prevQuery = new URLSearchParams({
    limit: "1", before: lastPage.next_cursor.before, before_id: lastPage.next_cursor.before_id,
  });
  const prevPage = await timeline(threadId, sessionToken, `&${prevQuery}`);
  assert.notEqual(lastPage.items[0].message.id, prevPage.items[0].message.id);
});

test("standalone room has a separate conversation and clear removes its history", async () => {
  const first = await submit("Standalone", { thread: null });
  assert.equal(first.status, 201);
  await tickNow();
  assert.equal(calls.at(-1)?.body.conversation_id, undefined);
  await tickNow();
  const standalone = await timeline(null);
  assert.equal(standalone.items.length, 1);
  assert.equal(standalone.items[0].result.output.text, "Test answer");
  assert.equal((await timeline(threadId)).items.length, 4);
  const cleared = await fetch(`${origin(relay)}/api/muses/${recipient}/thread`, {
    method: "DELETE", headers: { Authorization: `Bearer ${sessionToken}` },
  });
  assert.equal(cleared.status, 200);
  assert.equal((await timeline(null)).items.length, 0);
  assert.equal((await timeline(threadId)).items.length, 4);
});
