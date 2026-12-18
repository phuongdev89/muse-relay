import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import http, { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { Duplex } from "node:stream";
import test from "node:test";
import Database from "better-sqlite3";
import express from "express";
import { WebSocket } from "ws";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-relay-210-"));
process.env.RELAY_DB_PATH = path.join(tmpDir, "test-relay.db");
process.env.RELAY_SIGNING_SECRET = "relay-210-contract-test-secret";
process.env.RELAY_OWNER_ID = "";
process.env.FREEZE_SUBMIT = "false";

const { db, initSchema, cleanupMuseLocalData } = await import("../src/db.js");
const { sha256Hex } = await import("../src/relay/crypto.js");
const { getGatewayFileById, saveGatewayFile } = await import("../src/files.js");
const {
  attachRelayWebSocket,
  closeRelayWebSockets,
  mountRelayRoutes,
} = await import("../src/relay/index.js");
const { mountOwnerApi } = await import("../src/ownerApi.js");
const {
  claimMessage,
  submitRelayMessageSync,
  submitResult,
  sweepExpiredLeases,
} = await import("../src/relay/queue.js");
const { validateParams } = await import("../src/relay/validation.js");
const { relayEvents } = await import("../src/events.js");

initSchema(db);

const app = express();
mountRelayRoutes(app);
mountOwnerApi(app);

async function dispatchHttp(
  urlPath: string,
  options: {
    method?: string;
    headers?: Record<string, string>;
    body?: string | Buffer;
  } = {},
): Promise<{
  status: number;
  headers: Record<string, string | string[] | undefined>;
  rawBody: string;
  json: () => Promise<Record<string, any>>;
}> {
  const chunks: Buffer[] = [];
  const reqSocket = new Duplex({
    read() {},
    write(_c, _e, cb) {
      cb();
    },
  });
  const resSocket = new Duplex({
    read() {},
    write(chunk, _encoding, callback) {
      chunks.push(Buffer.from(chunk));
      callback();
    },
  });
  const req = new IncomingMessage(reqSocket as any);
  req.method = options.method ?? "GET";
  req.url = urlPath;
  req.headers = { host: "relay210.test" };
  for (const [k, v] of Object.entries(options.headers ?? {})) {
    req.headers[k.toLowerCase()] = v;
  }
  const bodyBuf =
    options.body === undefined
      ? undefined
      : Buffer.isBuffer(options.body)
        ? options.body
        : Buffer.from(options.body, "utf8");
  if (bodyBuf !== undefined) {
    req.headers["content-length"] = String(bodyBuf.length);
  }
  const res = new ServerResponse(req);
  res.assignSocket(resSocket as any);
  await new Promise<void>((resolve, reject) => {
    res.once("finish", resolve);
    res.once("error", reject);
    app.handle(req, res);
    setImmediate(() => {
      if (bodyBuf !== undefined) req.push(bodyBuf);
      req.push(null);
    });
  });
  const raw = Buffer.concat(chunks).toString("utf8");
  reqSocket.destroy();
  resSocket.destroy();
  const sepIdx = raw.indexOf("\r\n\r\n");
  const body = sepIdx >= 0 ? raw.slice(sepIdx + 4) : "";
  return {
    status: res.statusCode,
    headers: res.getHeaders() as Record<string, string | string[] | undefined>,
    rawBody: body,
    json: async () => (body ? (JSON.parse(body) as Record<string, any>) : {}),
  };
}

function createOwnerUser(role: "admin" | "user" = "admin") {
  const userId = randomUUID();
  const sessionToken = randomBytes(24).toString("base64url");
  const now = new Date().toISOString();
  const exp = new Date(Date.now() + 3600_000).toISOString();
  db.prepare(
    "INSERT INTO owner_users (id, email, password_hash, role, created_at) VALUES (?, ?, 'hash', ?, ?)",
  ).run(userId, `${userId}@test.local`, role, now);
  db.prepare(
    "INSERT INTO owner_sessions (id, user_id, token_hash, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(randomUUID(), userId, sha256Hex(sessionToken), now, exp, now);
  return {
    userId,
    sessionToken,
    authHeader: `Bearer ${sessionToken}`,
  };
}

function createMuse(ownerId: string, name = "Muse210") {
  const id = randomUUID();
  const recipient = randomUUID();
  const token = `tok_${randomBytes(24).toString("hex")}`;
  const patchToken = `ptok_${randomBytes(24).toString("hex")}`;
  db.prepare(
    `INSERT INTO relay_muses (id, owner_id, recipient, name, token_hash, patch_token_hash, cap_chat, cap_image, cap_video)
     VALUES (?, ?, ?, ?, ?, ?, 1, 1, 1)`,
  ).run(id, ownerId, recipient, name, sha256Hex(token), sha256Hex(patchToken));
  return { id, ownerId, recipient, name, token, patchToken };
}

async function claimNextIgnoringInitialUsage(
  token: string,
  museId?: string,
): Promise<Record<string, any>> {
  for (let i = 0; i < 3; i++) {
    const headers: Record<string, string> = {
      "x-relay-token": token,
      "content-type": "application/json",
    };
    if (museId) headers["x-muse-id"] = museId;
    const res = await dispatchHttp("/functions/v1/claim_message", {
      method: "POST",
      headers,
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 200);
    const json = await res.json();
    if (!json.message) return json;
    if (
      json.message.action === "command" &&
      json.message.params?.command === "usage"
    ) {
      await dispatchHttp("/functions/v1/submit_result", {
        method: "POST",
        headers,
        body: JSON.stringify({
          message_id: json.message.id,
          claim_id: json.message.claim_id,
          status: "done",
          output: { text: "usage ok", notes: "{}" },
        }),
      });
      continue;
    }
    return json;
  }
  throw new Error("Expected non-usage message");
}

test.after(() => {
  closeRelayWebSockets();
  try {
    db.close();
  } catch {
    // ignore
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("1. Additive migration on pre-2.1.0 SQLite DB is idempotent and preserves existing rows & frozen schema", () => {
  const preDbPath = path.join(tmpDir, "pre-210.db");
  const preDb = new Database(preDbPath);
  preDb.pragma("foreign_keys = ON");

  preDb.exec(`
    CREATE TABLE owner_users (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      display_name TEXT NOT NULL DEFAULT 'Owner',
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );
    CREATE TABLE owner_sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES owner_users(id) ON DELETE CASCADE,
      token_hash TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      expires_at TEXT NOT NULL,
      last_seen_at TEXT
    );
    CREATE TABLE relay_muses (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      recipient TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 64),
      token_hash TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      last_claim_at TEXT,
      setup_done INTEGER NOT NULL DEFAULT 0,
      first_connected_at TEXT,
      last_result_at TEXT,
      token_rotated_at TEXT,
      email_owner TEXT,
      cap_chat INTEGER NOT NULL DEFAULT 1,
      cap_image INTEGER NOT NULL DEFAULT 1,
      cap_video INTEGER NOT NULL DEFAULT 1,
      relay_version TEXT,
      patch_seq INTEGER,
      relay_features TEXT,
      relay_code_sha256 TEXT,
      version_checked_at TEXT,
      patch_token_hash TEXT,
      last_qa_score REAL,
      last_qa_at TEXT
    );
    CREATE TABLE relay_messages (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      recipient TEXT NOT NULL CHECK (
        recipient = 'nyx'
        OR (
          length(recipient) = 36
          AND recipient GLOB '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'
        )
      ),
      action TEXT NOT NULL CHECK (action IN ('chat', 'image', 'video', 'command')),
      params TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'done', 'failed')),
      nonce TEXT NOT NULL UNIQUE,
      expires_at TEXT NOT NULL,
      expires_at_unix INTEGER NOT NULL,
      signature TEXT NOT NULL,
      claim_id TEXT,
      claim_expires_at TEXT,
      claimed_at TEXT,
      completed_at TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );
    CREATE TABLE relay_results (
      id TEXT PRIMARY KEY,
      message_id TEXT NOT NULL UNIQUE REFERENCES relay_messages(id) ON DELETE CASCADE,
      owner_id TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('done', 'failed')),
      output TEXT NOT NULL DEFAULT '{"file_paths":[],"notes":null}',
      error TEXT,
      claim_id TEXT,
      payload_sha256 TEXT,
      worker_chat_id TEXT,
      runner_id TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );
    CREATE TABLE relay_files (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      uploader_kind TEXT NOT NULL CHECK (uploader_kind IN ('owner', 'muse', 'api')),
      recipient TEXT,
      thread_id TEXT,
      filename TEXT NOT NULL,
      mime_type TEXT NOT NULL DEFAULT 'application/octet-stream',
      size_bytes INTEGER NOT NULL,
      sha256 TEXT NOT NULL,
      disk_path TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );
    CREATE TABLE relay_conversations (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      title TEXT NOT NULL,
      mode TEXT NOT NULL,
      group_id TEXT,
      participants TEXT NOT NULL DEFAULT '[]',
      system_prompt TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );
    CREATE TABLE relay_agents_openai (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      name TEXT NOT NULL,
      base_url TEXT NOT NULL,
      model TEXT NOT NULL,
      api_key TEXT NOT NULL,
      wire_api TEXT NOT NULL DEFAULT 'chat_completions',
      system_prompt TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );
    CREATE TABLE relay_openai_messages (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      role TEXT NOT NULL,
      agent_ref TEXT,
      agent_name TEXT NOT NULL,
      content TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'done',
      error TEXT,
      file_paths TEXT NOT NULL DEFAULT '[]',
      reply_to TEXT,
      turn INTEGER,
      claimed_at TEXT,
      fanout_dispatched_at TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );
    CREATE TABLE relay_tool_projects (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      tool_id TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      openai_agent_id TEXT NOT NULL,
      muse_recipients_json TEXT NOT NULL,
      state_json TEXT NOT NULL DEFAULT '{}',
      status TEXT NOT NULL DEFAULT 'active',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE relay_tool_generation_jobs (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      scene_index INTEGER NOT NULL,
      node_type TEXT NOT NULL,
      kind TEXT NOT NULL,
      status TEXT NOT NULL,
      expected_count INTEGER NOT NULL DEFAULT 1,
      results_json TEXT NOT NULL DEFAULT '[]',
      jobs_meta_json TEXT NOT NULL DEFAULT '[]',
      error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE relay_cinema_managers (
      project_id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      group_id TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'idle',
      progress_json TEXT NOT NULL DEFAULT '{}',
      updated_at TEXT NOT NULL
    );
    CREATE TABLE relay_desk_credentials (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      issued_by TEXT NOT NULL,
      name TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      can_create_projects INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      revoked_at TEXT
    );
    CREATE TABLE relay_patch_results (
      id TEXT PRIMARY KEY,
      patch_id TEXT NOT NULL UNIQUE,
      owner_id TEXT NOT NULL,
      status TEXT NOT NULL,
      result TEXT NOT NULL DEFAULT '{}',
      error TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );
  `);

  const legacyOwner = randomUUID();
  const legacyRec = randomUUID();
  const legacyMsg = randomUUID();
  const legacyRes = randomUUID();
  preDb.prepare(
    "INSERT INTO relay_muses (id, owner_id, recipient, name, token_hash) VALUES (?, ?, ?, ?, ?)",
  ).run(randomUUID(), legacyOwner, legacyRec, "LegacyMuse", sha256Hex("legacy-tok"));
  preDb.prepare(
    "INSERT INTO relay_messages (id, owner_id, recipient, action, params, status, nonce, expires_at, expires_at_unix, signature) VALUES (?, ?, ?, 'chat', '{\"prompt\":\"hi\"}', 'done', ?, ?, 9999999999, 'sig')",
  ).run(legacyMsg, legacyOwner, legacyRec, randomUUID(), "2099-01-01T00:00:00.000Z");
  preDb.prepare(
    "INSERT INTO relay_results (id, message_id, owner_id, status, output) VALUES (?, ?, ?, 'done', '{\"text\":\"legacy ok\"}')",
  ).run(legacyRes, legacyMsg, legacyOwner);

  // Run initSchema twice to guarantee idempotency.
  initSchema(preDb);
  initSchema(preDb);

  const colNames = (table: string) =>
    (preDb.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(
      (c) => c.name,
    );

  assert.ok(colNames("relay_muses").includes("last_muse_id"));
  assert.ok(colNames("relay_messages").includes("claim_muse_id"));
  assert.ok(colNames("relay_results").includes("muse_id"));
  assert.ok(colNames("relay_files").includes("muse_id"));

  const tables = (
    preDb
      .prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .all() as Array<{ name: string }>
  ).map((t) => t.name);
  assert.ok(tables.includes("relay_message_progress"));
  assert.ok(tables.includes("relay_muse_notifications"));

  const indexes = (
    preDb
      .prepare("SELECT name FROM sqlite_master WHERE type='index'")
      .all() as Array<{ name: string }>
  ).map((i) => i.name);
  assert.ok(indexes.includes("idx_relay_message_progress_msg_seq"));
  assert.ok(indexes.includes("idx_relay_muse_notifications_dedup"));
  assert.ok(indexes.includes("idx_relay_muse_notifications_thread"));

  // Existing rows intact
  const keptMsg = preDb
    .prepare("SELECT status, claim_muse_id FROM relay_messages WHERE id = ?")
    .get(legacyMsg) as { status: string; claim_muse_id: string | null };
  assert.equal(keptMsg.status, "done");
  assert.equal(keptMsg.claim_muse_id, null);

  // Frozen CHECK constraint on relay_results.status still rejects 'progress'
  assert.throws(() => {
    preDb.prepare(
      "INSERT INTO relay_results (id, message_id, owner_id, status) VALUES (?, ?, ?, 'progress')",
    ).run(randomUUID(), legacyMsg, legacyOwner);
  });

  preDb.close();
});

test("2. Multi-submit progress: sequential/out-of-order seq, concurrent duplicate seq, concurrent vs final, ownership 403, fixed 1800s lease, sweeper interaction", async () => {
  const owner = createOwnerUser();
  const muse = createMuse(owner.userId, "ProgressMuse");
  const museIdA = randomUUID();
  const museIdB = randomUUID();

  // Submit & claim message with X-Muse-Id = museIdA
  const sub = submitRelayMessageSync(owner.userId, {
    recipient: muse.recipient,
    action: "chat",
    params: { prompt: "Long task" },
  });
  assert.equal(sub.status, 201);
  const messageId = String(sub.body.message_id);

  const claimRes = await dispatchHttp("/functions/v1/claim_message", {
    method: "POST",
    headers: {
      "x-relay-token": muse.token,
      "x-muse-id": museIdA,
      "content-type": "application/json",
    },
    body: JSON.stringify({}),
  });
  assert.equal(claimRes.status, 200);
  const claimJson = await claimRes.json();
  const claimId = String(claimJson.message.claim_id);
  const initialExpiresAt = String(claimJson.message.claim_expires_at);

  // Track that emitMessageResult is NOT fired during progress
  let resultEventsFired = 0;
  const resultWaitPromise = relayEvents
    .waitForMessageResult(messageId, 120)
    .then((hit) => {
      if (hit) resultEventsFired += 1;
    });

  // Upload a gw:// file bound to this claim with X-Muse-Id
  const upRes = await dispatchHttp("/functions/v1/upload", {
    method: "POST",
    headers: {
      "x-relay-token": muse.token,
      "x-muse-id": museIdA,
      "x-message-id": messageId,
      "x-claim-id": claimId,
      "x-file-name": "step1.txt",
      "content-type": "application/octet-stream",
    },
    body: Buffer.from("step-1-artifact", "utf8"),
  });
  assert.equal(upRes.status, 201);
  const upJson = await upRes.json();
  const gwPath = String(upJson.gw_path);
  const fileRec = getGatewayFileById(String(upJson.id));
  assert.equal(fileRec?.muse_id, museIdA);

  // seq=1 with need_extend_lease=false keeps initial lease
  const p1 = await dispatchHttp("/functions/v1/submit_result", {
    method: "POST",
    headers: {
      "x-relay-token": muse.token,
      "x-muse-id": museIdA,
      "x-worker-chat-id": "chat-1",
      "x-runner-id": "runner-1",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      message_id: messageId,
      claim_id: claimId,
      status: "progress",
      seq: 1,
      need_extend_lease: false,
      output: { file_paths: [gwPath], notes: "step 1", text: "Starting step 1" },
    }),
  });
  assert.equal(p1.status, 200);
  const p1Json = await p1.json();
  assert.equal(p1Json.ok, true);
  assert.equal(p1Json.status, "progress");
  assert.equal(p1Json.seq, 1);
  assert.equal(p1Json.claim_expires_at, initialExpiresAt);

  // Force claim_expires_at to a future +3600s timestamp to prove need_extend_lease=true RESETS to received + 1800s (not cumulative!) and NOT +600s
  const inflatedIso = new Date(Date.now() + 3600 * 1000).toISOString();
  db.prepare("UPDATE relay_messages SET claim_expires_at = ? WHERE id = ?").run(
    inflatedIso,
    messageId,
  );

  // Concurrent duplicate same seq=2 with need_extend_lease=true
  const beforeExtendMs = Date.now();
  const p2Body = JSON.stringify({
    message_id: messageId,
    claim_id: claimId,
    status: "progress",
    seq: 2,
    need_extend_lease: true,
    output: { file_paths: [], notes: null, text: "Step 2 running" },
  });
  const [p2a, p2b, p2c] = await Promise.all([
    dispatchHttp("/functions/v1/submit_result", {
      method: "POST",
      headers: {
        "x-relay-token": muse.token,
        "x-muse-id": museIdA,
        "content-type": "application/json",
      },
      body: p2Body,
    }),
    dispatchHttp("/functions/v1/submit_result", {
      method: "POST",
      headers: {
        "x-relay-token": muse.token,
        "x-muse-id": museIdA,
        "content-type": "application/json",
      },
      body: p2Body,
    }),
    dispatchHttp("/functions/v1/submit_result", {
      method: "POST",
      headers: {
        "x-relay-token": muse.token,
        "x-muse-id": museIdA,
        "content-type": "application/json",
      },
      body: p2Body,
    }),
  ]);
  const afterExtendMs = Date.now();
  assert.equal(p2a.status, 200);
  assert.equal(p2b.status, 200);
  assert.equal(p2c.status, 200);
  const p2Jsons = await Promise.all([p2a.json(), p2b.json(), p2c.json()]);
  const nonDupCount = p2Jsons.filter((j) => j.duplicate !== true).length;
  const dupCount = p2Jsons.filter((j) => j.duplicate === true).length;
  assert.equal(nonDupCount, 1);
  assert.equal(dupCount, 2);

  const extendedExpiresMs = Date.parse(String(p2Jsons[0]!.claim_expires_at));
  assert.ok(
    extendedExpiresMs >= beforeExtendMs + 1800 * 1000 - 1000 &&
      extendedExpiresMs <= afterExtendMs + 1800 * 1000 + 1000,
    `Expected fixed 1800s reset, got ${extendedExpiresMs - beforeExtendMs}ms`,
  );
  // All 3 returned identical claim_expires_at (no re-extension on duplicate)
  assert.equal(p2Jsons[0]!.claim_expires_at, p2Jsons[1]!.claim_expires_at);
  assert.equal(p2Jsons[1]!.claim_expires_at, p2Jsons[2]!.claim_expires_at);

  const seq2Count = (
    db
      .prepare(
        "SELECT COUNT(*) AS cnt FROM relay_message_progress WHERE message_id = ? AND claim_id = ? AND seq = 2",
      )
      .get(messageId, claimId) as { cnt: number }
  ).cnt;
  assert.equal(seq2Count, 1);

  // Out-of-order seq=5 then seq=4, with omitted need_extend_lease keeping extendedExpiresMs
  const p5 = await dispatchHttp("/functions/v1/submit_result", {
    method: "POST",
    headers: {
      "x-relay-token": muse.token,
      "x-muse-id": museIdA,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      message_id: messageId,
      claim_id: claimId,
      status: "progress",
      seq: 5,
      output: { text: "Step 5 arrived early" },
    }),
  });
  assert.equal(p5.status, 200);
  assert.equal((await p5.json()).claim_expires_at, p2Jsons[0]!.claim_expires_at);

  const p4 = await dispatchHttp("/functions/v1/submit_result", {
    method: "POST",
    headers: {
      "x-relay-token": muse.token,
      "x-muse-id": museIdA,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      message_id: messageId,
      claim_id: claimId,
      status: "progress",
      seq: 4,
      output: { text: "Step 4 arrived late" },
    }),
  });
  assert.equal(p4.status, 200);

  // Ownership checks with X-Muse-Id: wrong UUID -> 403, missing X-Muse-Id -> 403
  const wrongMuseProgress = await dispatchHttp("/functions/v1/submit_result", {
    method: "POST",
    headers: {
      "x-relay-token": muse.token,
      "x-muse-id": museIdB,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      message_id: messageId,
      claim_id: claimId,
      status: "progress",
      seq: 6,
      need_extend_lease: true,
      output: { text: "Hijack" },
    }),
  });
  assert.equal(wrongMuseProgress.status, 403);
  assert.equal((await wrongMuseProgress.json()).error, "muse_id_mismatch");

  const missingMuseProgress = await dispatchHttp("/functions/v1/submit_result", {
    method: "POST",
    headers: {
      "x-relay-token": muse.token,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      message_id: messageId,
      claim_id: claimId,
      status: "progress",
      seq: 6,
      output: { text: "Missing muse id" },
    }),
  });
  assert.equal(missingMuseProgress.status, 403);
  assert.equal((await missingMuseProgress.json()).error, "muse_id_mismatch");

  // Non-boolean need_extend_lease -> 400
  const badExtend = await dispatchHttp("/functions/v1/submit_result", {
    method: "POST",
    headers: {
      "x-relay-token": muse.token,
      "x-muse-id": museIdA,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      message_id: messageId,
      claim_id: claimId,
      status: "progress",
      seq: 6,
      need_extend_lease: "yes",
    }),
  });
  assert.equal(badExtend.status, 400);

  // Verify message is still processing, no relay_results row yet, and emitMessageResult did NOT fire
  await resultWaitPromise;
  assert.equal(resultEventsFired, 0);
  const msgStatusMid = db
    .prepare("SELECT status FROM relay_messages WHERE id = ?")
    .get(messageId) as { status: string };
  assert.equal(msgStatusMid.status, "processing");
  assert.equal(
    db.prepare("SELECT 1 FROM relay_results WHERE message_id = ?").get(messageId),
    undefined,
  );

  // Verify report_progress + submit_result(progress) sweeper interaction:
  // report_progress creates relay_claim_progress row; backdate it to 290s ago, then submit progress -> refreshed!
  const rp = await dispatchHttp("/functions/v1/report_progress", {
    method: "POST",
    headers: {
      "x-relay-token": muse.token,
      "x-muse-id": museIdA,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      runner_id: "runner-1",
      stage: "processing",
      message_id: messageId,
      claim_id: claimId,
    }),
  });
  assert.equal(rp.status, 200);
  db.prepare("UPDATE relay_claim_progress SET at = ? WHERE message_id = ?").run(
    new Date(Date.now() - 290_000).toISOString(),
    messageId,
  );
  const p6 = await dispatchHttp("/functions/v1/submit_result", {
    method: "POST",
    headers: {
      "x-relay-token": muse.token,
      "x-muse-id": museIdA,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      message_id: messageId,
      claim_id: claimId,
      status: "progress",
      seq: 6,
      need_extend_lease: true,
      output: { text: "Keep alive" },
    }),
  });
  assert.equal(p6.status, 200);
  const cpAfter = db
    .prepare("SELECT at FROM relay_claim_progress WHERE message_id = ?")
    .get(messageId) as { at: string };
  assert.ok(Date.now() - Date.parse(cpAfter.at) < 10_000);
  sweepExpiredLeases();
  assert.equal(
    (
      db
        .prepare("SELECT status FROM relay_messages WHERE id = ?")
        .get(messageId) as { status: string }
    ).status,
    "processing",
  );

  // Thread API displays progress ordered by seq ASC (1, 2, 4, 5, 6)
  const threadRes = await dispatchHttp(
    `/api/muses/${encodeURIComponent(muse.recipient)}/thread`,
    { headers: { authorization: owner.authHeader } },
  );
  assert.equal(threadRes.status, 200);
  const threadJson = await threadRes.json();
  const threadItem = threadJson.items.find((i: any) => i.message.id === messageId);
  assert.ok(threadItem);
  assert.deepEqual(
    threadItem.progress.map((p: any) => p.seq),
    [1, 2, 4, 5, 6],
  );
  assert.equal(threadItem.message.claim_muse_id, museIdA);

  // Fleet activity also exposes progress array on each item
  const activityRes = await dispatchHttp("/api/fleet/activity?limit=20", {
    headers: { authorization: owner.authHeader },
  });
  assert.equal(activityRes.status, 200);
  const activityJson = await activityRes.json();
  const actItem = activityJson.items.find((i: any) => i.message.id === messageId);
  assert.ok(actItem);
  assert.deepEqual(
    actItem.progress.map((p: any) => p.seq),
    [1, 2, 4, 5, 6],
  );
  assert.ok(Array.isArray(activityJson.notifications));

  // Concurrent progress vs done race: serialized cleanly
  const [raceProg, raceDone] = await Promise.all([
    dispatchHttp("/functions/v1/submit_result", {
      method: "POST",
      headers: {
        "x-relay-token": muse.token,
        "x-muse-id": museIdA,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        message_id: messageId,
        claim_id: claimId,
        status: "progress",
        seq: 7,
        output: { text: "Late progress" },
      }),
    }),
    dispatchHttp("/functions/v1/submit_result", {
      method: "POST",
      headers: {
        "x-relay-token": muse.token,
        "x-muse-id": museIdA,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        message_id: messageId,
        claim_id: claimId,
        status: "done",
        output: { text: "Final answer" },
      }),
    }),
  ]);
  assert.equal(raceDone.status, 200);
  assert.ok(raceProg.status === 200 || raceProg.status === 409);

  // Progress after final -> 409 result_already_exists
  const afterFinal = await dispatchHttp("/functions/v1/submit_result", {
    method: "POST",
    headers: {
      "x-relay-token": muse.token,
      "x-muse-id": museIdA,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      message_id: messageId,
      claim_id: claimId,
      status: "progress",
      seq: 8,
      output: { text: "Too late" },
    }),
  });
  assert.equal(afterFinal.status, 409);
  assert.equal((await afterFinal.json()).error, "result_already_exists");

  // Legacy (null, null) claim & progress works, while (null, non-null) returns 403
  const subLegacy = submitRelayMessageSync(owner.userId, {
    recipient: muse.recipient,
    action: "chat",
    params: { prompt: "Legacy task" },
  });
  const legacyMsgId = String(subLegacy.body.message_id);
  const legacyClaimJson = await claimNextIgnoringInitialUsage(muse.token);
  assert.equal(legacyClaimJson.message.id, legacyMsgId);
  const legacyClaimId = String(legacyClaimJson.message.claim_id);

  const legacyProgOk = await dispatchHttp("/functions/v1/submit_result", {
    method: "POST",
    headers: { "x-relay-token": muse.token, "content-type": "application/json" },
    body: JSON.stringify({
      message_id: legacyMsgId,
      claim_id: legacyClaimId,
      status: "progress",
      seq: 1,
      output: { text: "Legacy ok" },
    }),
  });
  assert.equal(legacyProgOk.status, 200);

  const legacyProgHijack = await dispatchHttp("/functions/v1/submit_result", {
    method: "POST",
    headers: {
      "x-relay-token": muse.token,
      "x-muse-id": museIdB,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      message_id: legacyMsgId,
      claim_id: legacyClaimId,
      status: "progress",
      seq: 2,
      output: { text: "Hijack legacy" },
    }),
  });
  assert.equal(legacyProgHijack.status, 403);
  assert.equal((await legacyProgHijack.json()).error, "muse_id_mismatch");

  // Silent sweeper requeue clears claim_muse_id
  const subSweep = submitRelayMessageSync(owner.userId, {
    recipient: muse.recipient,
    action: "chat",
    params: { prompt: "Sweep test" },
  });
  // Finish legacy first so claim_message picks subSweep
  await dispatchHttp("/functions/v1/submit_result", {
    method: "POST",
    headers: { "x-relay-token": muse.token, "content-type": "application/json" },
    body: JSON.stringify({
      message_id: legacyMsgId,
      claim_id: legacyClaimId,
      status: "done",
      output: { text: "done" },
    }),
  });
  const sweepClaimJson = await claimNextIgnoringInitialUsage(muse.token, museIdA);
  const sweepMsgId = String(subSweep.body.message_id);
  assert.equal(sweepClaimJson.message.id, sweepMsgId);
  const sweepClaimId = String(sweepClaimJson.message.claim_id);
  await dispatchHttp("/functions/v1/report_progress", {
    method: "POST",
    headers: {
      "x-relay-token": muse.token,
      "x-muse-id": museIdA,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      runner_id: "runner-1",
      stage: "processing",
      message_id: sweepMsgId,
      claim_id: sweepClaimId,
    }),
  });
  db.prepare("UPDATE relay_claim_progress SET at = ? WHERE message_id = ?").run(
    new Date(Date.now() - 310_000).toISOString(),
    sweepMsgId,
  );
  sweepExpiredLeases();
  const requeuedRow = db
    .prepare("SELECT status, claim_id, claim_muse_id FROM relay_messages WHERE id = ?")
    .get(sweepMsgId) as {
    status: string;
    claim_id: string | null;
    claim_muse_id: string | null;
  };
  assert.equal(requeuedRow.status, "pending");
  assert.equal(requeuedRow.claim_id, null);
  assert.equal(requeuedRow.claim_muse_id, null);
});

test("3. Proactive notify: kinds, validations, direct/group routing, concurrent & 7-day boundary dedupe, no 5/day limit", async () => {
  const owner = createOwnerUser();
  const otherOwner = createOwnerUser();
  const muse = createMuse(owner.userId, "NotifyMuse");
  const otherMuse = createMuse(owner.userId, "OtherMuse");
  const museId = randomUUID();

  // Create a group where muse is a member, and a forbidden group where muse is NOT a member
  const grpAllowedRes = await dispatchHttp("/api/groups", {
    method: "POST",
    headers: { authorization: owner.authHeader, "content-type": "application/json" },
    body: JSON.stringify({
      name: "Allowed Group",
      members: [{ muse_recipient: muse.recipient, name: muse.name }],
    }),
  });
  assert.equal(grpAllowedRes.status, 201);
  const allowedGroupId = String((await grpAllowedRes.json()).id);

  const grpForbiddenRes = await dispatchHttp("/api/groups", {
    method: "POST",
    headers: { authorization: owner.authHeader, "content-type": "application/json" },
    body: JSON.stringify({
      name: "Forbidden Group",
      members: [{ muse_recipient: otherMuse.recipient, name: otherMuse.name }],
    }),
  });
  assert.equal(grpForbiddenRes.status, 201);
  const forbiddenGroupId = String((await grpForbiddenRes.json()).id);

  const otherOwnerGrpRes = await dispatchHttp("/api/groups", {
    method: "POST",
    headers: {
      authorization: otherOwner.authHeader,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      name: "Other Owner Group",
      members: [{ muse_recipient: muse.recipient, name: muse.name }],
    }),
  });
  assert.equal(otherOwnerGrpRes.status, 201);
  const otherOwnerGroupId = String((await otherOwnerGrpRes.json()).id);

  // Validation failures
  const badKind = await dispatchHttp("/functions/v1/submit_result", {
    method: "POST",
    headers: { "x-relay-token": muse.token, "content-type": "application/json" },
    body: JSON.stringify({
      message_id: randomUUID(),
      claim_id: null,
      status: "notify",
      recipient: muse.recipient,
      thread_id: null,
      kind: "alert",
      text: "Invalid kind",
      dedup_key: "k-bad-kind",
    }),
  });
  assert.equal(badKind.status, 400);

  const nonNullClaim = await dispatchHttp("/functions/v1/submit_result", {
    method: "POST",
    headers: { "x-relay-token": muse.token, "content-type": "application/json" },
    body: JSON.stringify({
      message_id: randomUUID(),
      claim_id: randomUUID(),
      status: "notify",
      recipient: muse.recipient,
      thread_id: null,
      kind: "notify",
      text: "Has claim id",
      dedup_key: "k-non-null-claim",
    }),
  });
  assert.equal(nonNullClaim.status, 400);

  const wrongRec = await dispatchHttp("/functions/v1/submit_result", {
    method: "POST",
    headers: { "x-relay-token": muse.token, "content-type": "application/json" },
    body: JSON.stringify({
      message_id: randomUUID(),
      claim_id: null,
      status: "notify",
      recipient: otherMuse.recipient,
      thread_id: null,
      kind: "notify",
      text: "Wrong recipient",
      dedup_key: "k-wrong-rec",
    }),
  });
  assert.equal(wrongRec.status, 403);
  assert.equal((await wrongRec.json()).error, "recipient_mismatch");

  for (const badThread of [forbiddenGroupId, otherOwnerGroupId]) {
    const r = await dispatchHttp("/functions/v1/submit_result", {
      method: "POST",
      headers: { "x-relay-token": muse.token, "content-type": "application/json" },
      body: JSON.stringify({
        message_id: randomUUID(),
        claim_id: null,
        status: "notify",
        recipient: muse.recipient,
        thread_id: badThread,
        kind: "notify",
        text: "Unauthorized thread",
        dedup_key: `k-forbid-${badThread}`,
      }),
    });
    assert.equal(r.status, 403);
    assert.equal((await r.json()).error, "thread_forbidden");
  }

  // All 3 valid kinds (direct + group)
  const n1Id = randomUUID();
  const n1 = await dispatchHttp("/functions/v1/submit_result", {
    method: "POST",
    headers: {
      "x-relay-token": muse.token,
      "x-muse-id": museId,
      "x-worker-chat-id": "wc-notify",
      "x-runner-id": "rn-notify",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      message_id: n1Id,
      claim_id: null,
      status: "notify",
      recipient: muse.recipient,
      thread_id: null,
      kind: "notify",
      text: "Direct notification",
      dedup_key: "direct-1",
    }),
  });
  assert.equal(n1.status, 200);
  assert.deepEqual(await n1.json(), {
    ok: true,
    message_id: n1Id,
    status: "notify",
    duplicate: false,
  });

  const n2 = await dispatchHttp("/functions/v1/submit_result", {
    method: "POST",
    headers: {
      "x-relay-token": muse.token,
      "x-muse-id": museId,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      message_id: randomUUID(),
      claim_id: null,
      status: "notify",
      recipient: muse.recipient,
      thread_id: allowedGroupId,
      kind: "error_report",
      text: "Group error report",
      dedup_key: "grp-err-1",
    }),
  });
  assert.equal(n2.status, 200);
  assert.equal((await n2.json()).duplicate, false);

  const n3 = await dispatchHttp("/functions/v1/submit_result", {
    method: "POST",
    headers: {
      "x-relay-token": muse.token,
      "x-muse-id": museId,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      message_id: randomUUID(),
      claim_id: null,
      status: "notify",
      recipient: muse.recipient,
      thread_id: null,
      kind: "question",
      text: "Question for owner",
      dedup_key: "direct-q-1",
    }),
  });
  assert.equal(n3.status, 200);

  // Direct thread includes direct notifications only; group thread includes group notifications only
  const directThread = await (
    await dispatchHttp(`/api/muses/${encodeURIComponent(muse.recipient)}/thread`, {
      headers: { authorization: owner.authHeader },
    })
  ).json();
  assert.equal(directThread.notifications.length, 2);
  assert.deepEqual(
    directThread.notifications.map((x: any) => x.kind),
    ["notify", "question"],
  );
  assert.equal(directThread.notifications[0].muse_id, museId);

  const groupThread = await (
    await dispatchHttp(`/api/groups/${allowedGroupId}/thread`, {
      headers: { authorization: owner.authHeader },
    })
  ).json();
  assert.equal(groupThread.notifications.length, 1);
  assert.equal(groupThread.notifications[0].kind, "error_report");

  // Conversation-bound thread_id: member allowed, non-member forbidden
  const projId = randomUUID();
  const allowedConvId = randomUUID();
  const forbiddenConvId = randomUUID();
  db.prepare(
    `INSERT INTO relay_projects (id, owner_id, name) VALUES (?, ?, 'NotifyProj')`,
  ).run(projId, owner.userId);
  db.prepare(
    `INSERT INTO relay_conversations (id, project_id, owner_id, title, mode, group_id, participants)
     VALUES (?, ?, ?, 'AllowedConv', 'muse_group', ?, ?)`,
  ).run(
    allowedConvId,
    projId,
    owner.userId,
    allowedGroupId,
    JSON.stringify([{ kind: "muse", ref: muse.recipient, name: muse.name }]),
  );
  db.prepare(
    `INSERT INTO relay_conversations (id, project_id, owner_id, title, mode, group_id, participants)
     VALUES (?, ?, ?, 'ForbiddenConv', 'muse_single', NULL, ?)`,
  ).run(
    forbiddenConvId,
    projId,
    owner.userId,
    JSON.stringify([{ kind: "muse", ref: otherMuse.recipient, name: otherMuse.name }]),
  );

  const convAllowedRes = await dispatchHttp("/functions/v1/submit_result", {
    method: "POST",
    headers: { "x-relay-token": muse.token, "content-type": "application/json" },
    body: JSON.stringify({
      message_id: randomUUID(),
      claim_id: null,
      status: "notify",
      recipient: muse.recipient,
      thread_id: allowedConvId,
      kind: "notify",
      text: "Conv notification",
      dedup_key: "conv-allowed-1",
    }),
  });
  assert.equal(convAllowedRes.status, 200);

  const convForbiddenRes = await dispatchHttp("/functions/v1/submit_result", {
    method: "POST",
    headers: { "x-relay-token": muse.token, "content-type": "application/json" },
    body: JSON.stringify({
      message_id: randomUUID(),
      claim_id: null,
      status: "notify",
      recipient: muse.recipient,
      thread_id: forbiddenConvId,
      kind: "notify",
      text: "Conv forbidden",
      dedup_key: "conv-forbidden-1",
    }),
  });
  assert.equal(convForbiddenRes.status, 403);
  assert.equal((await convForbiddenRes.json()).error, "thread_forbidden");

  // Group thread also surfaces notifications sent to bound conversation_id
  const groupThreadWithConv = await (
    await dispatchHttp(`/api/groups/${allowedGroupId}/thread`, {
      headers: { authorization: owner.authHeader },
    })
  ).json();
  assert.equal(groupThreadWithConv.notifications.length, 2);

  // Fleet activity surfaces notifications for owner
  const fleetActNotif = await (
    await dispatchHttp("/api/fleet/activity?limit=20", {
      headers: { authorization: owner.authHeader },
    })
  ).json();
  assert.ok(fleetActNotif.notifications.length >= 4);

  // Concurrent dedupe with same dedup_key (different message_id) -> 1 row only
  const concRes = await Promise.all(
    [0, 1, 2, 3].map(() =>
      dispatchHttp("/functions/v1/submit_result", {
        method: "POST",
        headers: {
          "x-relay-token": muse.token,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          message_id: randomUUID(),
          claim_id: null,
          status: "notify",
          recipient: muse.recipient,
          thread_id: null,
          kind: "notify",
          text: "Concurrent alert",
          dedup_key: "concurrent-dedup-key",
        }),
      }),
    ),
  );
  const concJsons = await Promise.all(concRes.map((r) => r.json()));
  assert.equal(concJsons.filter((j) => j.duplicate === false).length, 1);
  assert.equal(concJsons.filter((j) => j.duplicate === true).length, 3);
  const firstId = concJsons.find((j) => j.duplicate === false)!.message_id;
  for (const j of concJsons) {
    assert.equal(j.message_id, firstId);
  }
  const concCount = (
    db
      .prepare(
        "SELECT COUNT(*) AS cnt FROM relay_muse_notifications WHERE owner_id = ? AND dedup_key = 'concurrent-dedup-key'",
      )
      .get(owner.userId) as { cnt: number }
  ).cnt;
  assert.equal(concCount, 1);

  // 7-day boundary: 7d - 1s -> duplicate: true; >= 7d -> new row created
  const boundaryKey = "boundary-7d-key";
  const bId1 = randomUUID();
  const sevenDaysMs = 7 * 86_400_000;
  db.prepare(
    `INSERT INTO relay_muse_notifications
       (id, owner_id, recipient, thread_id, kind, text, dedup_key, created_at, created_at_ms)
     VALUES (?, ?, ?, NULL, 'notify', 'Oldish', ?, ?, ?)`,
  ).run(
    bId1,
    owner.userId,
    muse.recipient,
    boundaryKey,
    new Date(Date.now() - (sevenDaysMs - 5000)).toISOString(),
    Date.now() - (sevenDaysMs - 5000),
  );
  const within7d = await (
    await dispatchHttp("/functions/v1/submit_result", {
      method: "POST",
      headers: { "x-relay-token": muse.token, "content-type": "application/json" },
      body: JSON.stringify({
        message_id: randomUUID(),
        claim_id: null,
        status: "notify",
        recipient: muse.recipient,
        thread_id: null,
        kind: "notify",
        text: "Retry within 7d",
        dedup_key: boundaryKey,
      }),
    })
  ).json();
  assert.equal(within7d.duplicate, true);
  assert.equal(within7d.message_id, bId1);

  // Move existing row to exact >= 7d ago -> new row allowed
  db.prepare(
    "UPDATE relay_muse_notifications SET created_at_ms = ? WHERE id = ?",
  ).run(Date.now() - sevenDaysMs, bId1);
  const bId2 = randomUUID();
  const past7d = await (
    await dispatchHttp("/functions/v1/submit_result", {
      method: "POST",
      headers: { "x-relay-token": muse.token, "content-type": "application/json" },
      body: JSON.stringify({
        message_id: bId2,
        claim_id: null,
        status: "notify",
        recipient: muse.recipient,
        thread_id: null,
        kind: "notify",
        text: "After 7d",
        dedup_key: boundaryKey,
      }),
    })
  ).json();
  assert.equal(past7d.duplicate, false);
  assert.equal(past7d.message_id, bId2);

  // No server-side 5/day limit: 8 distinct notifications succeed
  for (let i = 0; i < 8; i++) {
    const r = await dispatchHttp("/functions/v1/submit_result", {
      method: "POST",
      headers: { "x-relay-token": muse.token, "content-type": "application/json" },
      body: JSON.stringify({
        message_id: randomUUID(),
        claim_id: null,
        status: "notify",
        recipient: muse.recipient,
        thread_id: null,
        kind: "notify",
        text: `Msg ${i}`,
        dedup_key: `no-cap-${i}`,
      }),
    });
    assert.equal(r.status, 200);
    assert.equal((await r.json()).duplicate, false);
  }

  // cleanupMuseLocalData removes notifications & progress for deleted Muse
  cleanupMuseLocalData(owner.userId, muse.recipient);
  const remainingNotifs = (
    db
      .prepare(
        "SELECT COUNT(*) AS cnt FROM relay_muse_notifications WHERE owner_id = ? AND recipient = ?",
      )
      .get(owner.userId, muse.recipient) as { cnt: number }
  ).cnt;
  assert.equal(remainingNotifs, 0);
});

test("4. X-Muse-Id across HTTP & WS: invalid 400, missing compatible, persisted & exposed, never logs token", async () => {
  const owner = createOwnerUser();
  const muse = createMuse(owner.userId, "HeaderMuse");
  const museIdWs = randomUUID();
  const museIdFrame = randomUUID();

  // CORS header includes x-muse-id
  const optRes = await dispatchHttp("/functions/v1/submit_result", {
    method: "OPTIONS",
  });
  assert.equal(optRes.status, 204);
  assert.ok(
    String(optRes.headers["access-control-allow-headers"] ?? "")
      .toLowerCase()
      .includes("x-muse-id"),
  );

  // Invalid X-Muse-Id -> 400 invalid_muse_id across HTTP endpoints
  for (const ep of [
    "/functions/v1/claim_message",
    "/functions/v1/submit_result",
    "/functions/v1/report_progress",
    "/functions/v1/upload",
    "/functions/v1/claim_patch",
    "/functions/v1/submit_patch_result",
  ]) {
    const r = await dispatchHttp(ep, {
      method: "POST",
      headers: {
        "x-relay-token": muse.token,
        "x-muse-id": "not-a-uuid",
        "content-type": "application/json",
      },
      body: JSON.stringify({}),
    });
    assert.equal(r.status, 400, `Expected 400 on ${ep}, got ${r.status}`);
    assert.equal((await r.json()).error, "invalid_muse_id");
  }

  // Invalid X-Muse-Id on GET /files/:id -> 400
  const badFileHdr = await dispatchHttp(`/functions/v1/files/${randomUUID()}`, {
    method: "GET",
    headers: { "x-relay-token": muse.token, "x-muse-id": "bad-uuid" },
  });
  assert.equal(badFileHdr.status, 400);
  assert.equal((await badFileHdr.json()).error, "invalid_muse_id");

  // Capture structured logs to verify X-Muse-Id logged and X-Relay-Token NEVER logged
  const loggedLines: string[] = [];
  const origInfo = console.info;
  console.info = (...args: unknown[]) => {
    loggedLines.push(args.map(String).join(" "));
  };

  const server = http.createServer(app);
  attachRelayWebSocket(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  const wsUrl = `ws://127.0.0.1:${addr.port}/functions/v1/ws`;

  try {
    // WS handshake with invalid X-Muse-Id -> HTTP 400 invalid_muse_id
    const badWsRes = await new Promise<{ status: number; body: string }>(
      (resolve, reject) => {
        const ws = new WebSocket(wsUrl, {
          headers: { "x-relay-token": muse.token, "x-muse-id": "invalid-ws-id" },
        });
        ws.on("unexpected-response", (_req, res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c) => chunks.push(Buffer.from(c)));
          res.on("end", () =>
            resolve({
              status: res.statusCode ?? 0,
              body: Buffer.concat(chunks).toString("utf8"),
            }),
          );
        });
        ws.on("open", () => {
          ws.close();
          reject(new Error("Expected 400 on invalid X-Muse-Id WS upgrade"));
        });
        ws.on("error", () => {});
      },
    );
    assert.equal(badWsRes.status, 400);
    assert.equal(JSON.parse(badWsRes.body).error, "invalid_muse_id");

    // Valid WS handshake with X-Muse-Id updates relay_muses.last_muse_id
    const ws = new WebSocket(wsUrl, {
      headers: { "x-relay-token": muse.token, "x-muse-id": museIdWs },
    });
    const frames: Record<string, any>[] = [];
    const waitFrame = (pred: (f: Record<string, any>) => boolean) =>
      new Promise<Record<string, any>>((resolve, reject) => {
        const existing = frames.findIndex(pred);
        if (existing >= 0) {
          resolve(frames.splice(existing, 1)[0]!);
          return;
        }
        const timer = setTimeout(() => reject(new Error("WS frame timeout")), 4000);
        const listener = (buf: Buffer) => {
          const f = JSON.parse(buf.toString("utf8")) as Record<string, any>;
          if (pred(f)) {
            clearTimeout(timer);
            ws.off("message", listener);
            resolve(f);
          }
        };
        ws.on("message", listener);
      });
    ws.on("message", (buf) => {
      frames.push(JSON.parse(buf.toString("utf8")));
    });

    const welcome = await waitFrame((f) => f.type === "welcome");
    assert.equal(welcome.recipient, muse.recipient);

    // Check /api/muses surfaces last_muse_id = museIdWs
    const musesRes = await (
      await dispatchHttp("/api/muses", {
        headers: { authorization: owner.authHeader },
      })
    ).json();
    const museDto = musesRes.data.find((m: any) => m.recipient === muse.recipient);
    assert.equal(museDto.last_muse_id, museIdWs);

    // Queue a message, claim via HTTP without X-Muse-Id (legacy-compatible) or with museIdWs,
    // then submit done via WS with optional frame muse_id override = museIdFrame
    const sub = submitRelayMessageSync(owner.userId, {
      recipient: muse.recipient,
      action: "chat",
      params: { prompt: "WS submit check" },
    });
    const msgId = String(sub.body.message_id);
    const claimed = await claimNextIgnoringInitialUsage(muse.token, museIdWs);
    assert.equal(claimed.message.id, msgId);
    const claimId = String(claimed.message.claim_id);

    ws.send(
      JSON.stringify({
        type: "submit_result",
        id: "ws-ack-1",
        muse_id: museIdFrame,
        message_id: msgId,
        claim_id: claimId,
        status: "done",
        output: { text: "WS done!" },
      }),
    );
    const ack = await waitFrame(
      (f) => f.type === "submit_result_ack" && f.id === "ws-ack-1",
    );
    assert.equal(ack.status, 200);
    ws.close();

    // Verify relay_results.muse_id and relay_muses.last_muse_id updated to museIdFrame
    const resRow = db
      .prepare("SELECT muse_id FROM relay_results WHERE message_id = ?")
      .get(msgId) as { muse_id: string | null };
    assert.equal(resRow.muse_id, museIdFrame);

    const threadAfter = await (
      await dispatchHttp(`/api/muses/${encodeURIComponent(muse.recipient)}/thread`, {
        headers: { authorization: owner.authHeader },
      })
    ).json();
    const item = threadAfter.items.find((i: any) => i.message.id === msgId);
    assert.equal(item.result.muse_id, museIdFrame);

    // Structured logs include muse_id and NEVER leak token
    assert.ok(loggedLines.some((l) => l.includes(museIdWs)));
    assert.ok(loggedLines.some((l) => l.includes(museIdFrame)));
    assert.ok(!loggedLines.some((l) => l.includes(muse.token)));
  } finally {
    console.info = origInfo;
    closeRelayWebSockets();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("5. /progress <message_id> command & POST /api/messages/:id/ask-progress (all 5 states + timeout without altering original)", async () => {
  const owner = createOwnerUser();
  const muse = createMuse(owner.userId, "AskProgressMuse");

  // Command validation
  const normCmd = validateParams("command", {
    command: "progress",
    prompt: `/progress  ${"ABCDEF12-3456-4789-8ABC-DEF012345678"}`,
  });
  assert.equal(
    normCmd.params.prompt,
    "/progress abcdef12-3456-4789-8abc-def012345678",
  );
  assert.throws(() =>
    validateParams("command", { command: "progress", prompt: "/progress bad" }),
  );

  // Seed a processing message
  const sub = submitRelayMessageSync(owner.userId, {
    recipient: muse.recipient,
    action: "chat",
    params: { prompt: "Long running job" },
  });
  const targetMsgId = String(sub.body.message_id);
  const claimed = claimMessage(
    {
      id: muse.id,
      ownerId: owner.userId,
      recipient: muse.recipient,
      name: muse.name,
      setupDone: true,
      lastClaimAt: null,
      relayVersion: null,
      patchSeq: null,
      lastMuseId: null,
    },
    { relayVersion: "2.1.0", patchSeq: 10 },
  );
  const origClaimExpiresAt = String((claimed.message as any).claim_expires_at);

  // Non-processing returns 409; unknown returns 404
  const notFoundAsk = await dispatchHttp(`/api/messages/${randomUUID()}/ask-progress`, {
    method: "POST",
    headers: { authorization: owner.authHeader, "content-type": "application/json" },
    body: JSON.stringify({ timeout_ms: 100 }),
  });
  assert.equal(notFoundAsk.status, 404);

  // Test timeout -> "worker chưa phản hồi", original message stays processing with unchanged lease
  const timeoutAsk = await dispatchHttp(`/api/messages/${targetMsgId}/ask-progress`, {
    method: "POST",
    headers: { authorization: owner.authHeader, "content-type": "application/json" },
    body: JSON.stringify({ timeout_ms: 120 }),
  });
  assert.equal(timeoutAsk.status, 200);
  const timeoutJson = await timeoutAsk.json();
  assert.equal(timeoutJson.ok, false);
  assert.equal(timeoutJson.timed_out, true);
  assert.equal(timeoutJson.message, "worker chưa phản hồi");

  const origAfterTimeout = db
    .prepare("SELECT status, claim_expires_at FROM relay_messages WHERE id = ?")
    .get(targetMsgId) as { status: string; claim_expires_at: string };
  assert.equal(origAfterTimeout.status, "processing");
  assert.equal(origAfterTimeout.claim_expires_at, origClaimExpiresAt);

  // Mark timed-out command done so queue only has the next command
  const firstCmdClaim = await claimNextIgnoringInitialUsage(muse.token);
  await submitResult(
    {
      id: muse.id,
      ownerId: owner.userId,
      recipient: muse.recipient,
      name: muse.name,
      setupDone: true,
      lastClaimAt: null,
      relayVersion: null,
      patchSeq: null,
      lastMuseId: null,
    },
    {
      message_id: firstCmdClaim.message.id,
      claim_id: firstCmdClaim.message.claim_id,
      status: "failed",
      error: "late_discard",
    },
  );

  // Test all 5 states ("processing", "stuck", "done", "failed", "not_found")
  for (const state of ["processing", "stuck", "done", "failed", "not_found"] as const) {
    const askPromise = dispatchHttp(`/api/messages/${targetMsgId}/ask-progress`, {
      method: "POST",
      headers: { authorization: owner.authHeader, "content-type": "application/json" },
      body: JSON.stringify({ timeout_ms: 2000 }),
    });

    // Wait briefly for the command to enqueue, then claim & answer it
    await new Promise((r) => setTimeout(r, 25));
    const cmdClaim = await claimNextIgnoringInitialUsage(muse.token);
    assert.ok(cmdClaim.message, `Expected /progress command for state=${state}`);
    assert.equal(cmdClaim.message.action, "command");
    assert.equal(cmdClaim.message.params.command, "progress");
    assert.equal(cmdClaim.message.params.prompt, `/progress ${targetMsgId}`);

    const payload = {
      message_id: targetMsgId,
      state,
      progress_seq: 3,
      last_progress_text: `State is ${state}`,
      last_progress_at: "2026-12-18T03:00:00.000Z",
      claim_expires_at: origClaimExpiresAt,
    };
    await dispatchHttp("/functions/v1/submit_result", {
      method: "POST",
      headers: { "x-relay-token": muse.token, "content-type": "application/json" },
      body: JSON.stringify({
        message_id: cmdClaim.message.id,
        claim_id: cmdClaim.message.claim_id,
        status: "done",
        output: { text: JSON.stringify(payload) },
      }),
    });

    const askRes = await askPromise;
    assert.equal(askRes.status, 200);
    const askJson = await askRes.json();
    assert.equal(askJson.ok, true);
    assert.equal(askJson.timed_out, false);
    assert.equal(askJson.progress.state, state);
    assert.equal(askJson.progress.message_id, targetMsgId);
    assert.equal(askJson.progress.progress_seq, 3);
  }

  // Original message is STILL processing and claim_expires_at untouched!
  const origFinal = db
    .prepare("SELECT status, claim_expires_at FROM relay_messages WHERE id = ?")
    .get(targetMsgId) as { status: string; claim_expires_at: string };
  assert.equal(origFinal.status, "processing");
  assert.equal(origFinal.claim_expires_at, origClaimExpiresAt);
});

test("6. /watcher command validation & GET /api/fleet/watcher-reports strict 3-key shape", async () => {
  const owner = createOwnerUser();
  const muse = createMuse(owner.userId, "WatcherMuse");

  const validWatcher = validateParams("command", { command: "watcher" });
  assert.equal(validWatcher.params.prompt, "/watcher");
  assert.throws(() =>
    validateParams("command", { command: "watcher", prompt: "/watcher extra" }),
  );

  // Submit /watcher command, claim & submit done with noisy extra keys / by_state to verify strict sanitization
  const sub = submitRelayMessageSync(owner.userId, {
    recipient: muse.recipient,
    action: "command",
    params: { command: "watcher", prompt: "/watcher" },
  });
  assert.equal(sub.status, 201);

  const claimRes = await claimNextIgnoringInitialUsage(muse.token);

  const watcherPayload = {
    messages: { total: 4, pending: 1, processing: 2, done: 1, by_state: { bad: 99 } },
    runners: { total: 2, idle: 1, processing: 1, by_state: { nested: 1 } },
    workers: { total: 2, alive: 2 },
    extra_top_level: { should_be_stripped: true },
  };
  const submitRes = await dispatchHttp("/functions/v1/submit_result", {
    method: "POST",
    headers: { "x-relay-token": muse.token, "content-type": "application/json" },
    body: JSON.stringify({
      message_id: claimRes.message.id,
      claim_id: claimRes.message.claim_id,
      status: "done",
      output: { text: JSON.stringify(watcherPayload) },
    }),
  });
  assert.equal(submitRes.status, 200);

  const reportsRes = await dispatchHttp("/api/fleet/watcher-reports", {
    headers: { authorization: owner.authHeader },
  });
  assert.equal(reportsRes.status, 200);
  const reportsJson = await reportsRes.json();
  assert.equal(reportsJson.rows.length, 1);

  const report = reportsJson.rows[0].report;
  assert.deepEqual(Object.keys(report).sort(), ["messages", "runners", "workers"]);
  assert.deepEqual(report.messages, { total: 4, pending: 1, processing: 2, done: 1 });
  assert.deepEqual(report.runners, { total: 2, idle: 1, processing: 1 });
  assert.deepEqual(report.workers, { total: 2, alive: 2 });
  assert.equal("by_state" in report.messages, false);
  assert.equal("extra_top_level" in report, false);
});
