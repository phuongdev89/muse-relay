import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import express from "express";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-gen-counters-"));
process.env.RELAY_DB_PATH = path.join(tmpDir, "test-relay.db");
process.env.RELAY_SIGNING_SECRET = "agent-counters-test-secret";
process.env.RELAY_OWNER_ID = "";
process.env.FREEZE_SUBMIT = "false";

const { db, dbPath, initSchema } = await import("../src/db.js");
const { sha256Hex } = await import("../src/relay/crypto.js");
const { saveGatewayFile } = await import("../src/files.js");
const { mountOwnerApi } = await import("../src/ownerApi.js");
const {
  claimMessage,
  submitRelayMessageSync,
  submitResult,
  sweepExpiredLeases,
} = await import("../src/relay/queue.js");
import type { ResolvedMuse } from "../src/relay/queue.js";
const {
  reconcileGenerationSystemTermination,
  terminateRelayMessageWithGenerationCounter,
} = await import("../src/relay/generationCounters.js");
const {
  cutoffTimedOutRounds,
  stopCinemaManagers,
  waitForIdleCinemaManagersForTest,
} = await import("../src/cinemaManager.js");

assert.equal(dbPath, process.env.RELAY_DB_PATH);

const app = express();
app.use(express.json({ limit: "2mb" }));
mountOwnerApi(app);

const server = http.createServer(app);
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = (server.address() as { port: number }).port;
const baseUrl = `http://127.0.0.1:${port}`;

test.after(async () => {
  stopCinemaManagers();
  await waitForIdleCinemaManagersForTest();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await new Promise((resolve) => setTimeout(resolve, 50));
  try {
    db.close();
  } catch {
    // ignore
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function createUserSession(role: "admin" | "user" = "admin", workspaceOwnerId?: string) {
  const userId = randomUUID();
  const sessionToken = randomBytes(24).toString("base64url");
  const now = new Date().toISOString();
  const exp = new Date(Date.now() + 3600_000).toISOString();
  db.prepare(
    "INSERT INTO owner_users (id, email, password_hash, role, workspace_owner_id, created_at) VALUES (?, ?, 'hash', ?, ?, ?)",
  ).run(userId, `${userId}@test.local`, role, workspaceOwnerId ?? null, now);
  db.prepare(
    "INSERT INTO owner_sessions (id, user_id, token_hash, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(randomUUID(), userId, sha256Hex(sessionToken), now, exp, now);
  return { userId, sessionToken };
}

function createTestMuse(ownerId: string, name: string): ResolvedMuse {
  const id = randomUUID();
  const recipient = randomUUID();
  const token = `tok-${randomBytes(16).toString("hex")}`;
  db.prepare(
    `INSERT INTO relay_muses (id, owner_id, recipient, name, token_hash, cap_chat, cap_image, cap_video, setup_done)
     VALUES (?, ?, ?, ?, ?, 1, 1, 1, 1)`,
  ).run(id, ownerId, recipient, name, sha256Hex(token));
  return {
    id,
    ownerId,
    recipient,
    name,
    setupDone: true,
    lastClaimAt: new Date().toISOString(),
    relayVersion: null,
    patchSeq: null,
  };
}

function getMuseCounters(recipient: string): {
  gen_image_count: number;
  gen_video_count: number;
  gen_counter_epoch: number;
  gen_counter_reset_at: string | null;
} {
  return db
    .prepare(
      `SELECT gen_image_count, gen_video_count, gen_counter_epoch, gen_counter_reset_at
       FROM relay_muses
       WHERE LOWER(recipient) = ?`,
    )
    .get(recipient.toLowerCase()) as {
    gen_image_count: number;
    gen_video_count: number;
    gen_counter_epoch: number;
    gen_counter_reset_at: string | null;
  };
}

function enqueueJob(ownerId: string, recipient: string, action: "chat" | "image" | "video" | "command", prompt = "test") {
  const res = submitRelayMessageSync(ownerId, {
    recipient,
    action,
    params:
      action === "command"
        ? { command: "usage", prompt: "/usage" }
        : { prompt },
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return String(res.body.message_id);
}

function claimNext(muse: ResolvedMuse, expectedMessageId?: string): { messageId: string; claimId: string } {
  while (true) {
    const payload = claimMessage(muse, { relayVersion: "2.0.3", patchSeq: 7 }) as {
      message: { id: string; action?: string; claim_id: string } | null;
    };
    assert.ok(payload.message, "expected claimable message");
    if (expectedMessageId && payload.message.id !== expectedMessageId && payload.message.action === "command") {
      continue;
    }
    if (expectedMessageId) {
      assert.equal(payload.message.id, expectedMessageId);
    }
    return {
      messageId: payload.message.id,
      claimId: payload.message.claim_id.toLowerCase(),
    };
  }
}

function uploadOutputFile(muse: ResolvedMuse, messageId: string, claimId: string, filename: string, mimeType = "image/png"): string {
  const saved = saveGatewayFile({
    ownerId: muse.ownerId,
    uploaderKind: "muse",
    recipient: muse.recipient,
    messageId,
    claimId,
    filename,
    mimeType,
    buffer: Buffer.from(`mock-${filename}-${randomUUID()}`),
  });
  return saved.gwPath;
}

async function apiJson(urlPath: string, method: string, token: string, body?: unknown) {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

test("additive schema migration adds generation counter columns & ledger idempotently on legacy DB", () => {
  const legacyPath = path.join(tmpDir, "legacy-migration.db");
  const legacyDb = new Database(legacyPath);
  legacyDb.exec(`
    CREATE TABLE relay_muses (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      recipient TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      token_hash TEXT,
      created_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00.000Z',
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
    INSERT INTO relay_muses (id, owner_id, recipient, name)
    VALUES ('m1', 'owner-legacy', '11111111-1111-4111-8111-111111111111', 'Legacy Muse');
  `);

  initSchema(legacyDb);
  // Safe repeated invocation on already-migrated schema
  initSchema(legacyDb);

  const row = legacyDb
    .prepare(
      "SELECT name, gen_image_count, gen_video_count, gen_counter_epoch, gen_counter_reset_at FROM relay_muses WHERE id = 'm1'",
    )
    .get() as Record<string, unknown>;
  assert.equal(row.name, "Legacy Muse");
  assert.equal(row.gen_image_count, 0);
  assert.equal(row.gen_video_count, 0);
  assert.equal(row.gen_counter_epoch, 0);
  assert.equal(row.gen_counter_reset_at, null);

  const tbl = legacyDb
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'relay_agent_generation_attempts'")
    .get() as { name?: string } | undefined;
  assert.equal(tbl?.name, "relay_agent_generation_attempts");
  legacyDb.close();
});

test("counts image/video attempts independently (batch=1, retry=separate, replay=1, agent fail=0, pending cancel=0)", async () => {
  const { userId: ownerId } = createUserSession("admin");
  const museA = createTestMuse(ownerId, "Counter Muse A");
  const museB = createTestMuse(ownerId, "Counter Muse B");

  // Pending unclaimed message cancelled -> 0
  const pendingMsgId = enqueueJob(ownerId, museA.recipient, "image", "never claimed");
  db.prepare("UPDATE relay_messages SET status = 'failed' WHERE id = ?").run(pendingMsgId);
  reconcileGenerationSystemTermination(db, {
    messageId: pendingMsgId,
    ownerId,
    outcome: "cancelled",
    nowIso: new Date().toISOString(),
  });
  assert.deepEqual(getMuseCounters(museA.recipient), {
    gen_image_count: 0,
    gen_video_count: 0,
    gen_counter_epoch: 0,
    gen_counter_reset_at: null,
  });

  // Chat and command actions -> 0
  const chatMsgId = enqueueJob(ownerId, museA.recipient, "chat", "hello");
  const chatClaim = claimNext(museA, chatMsgId);
  const chatRes = await submitResult(museA, {
    message_id: chatClaim.messageId,
    claim_id: chatClaim.claimId,
    status: "done",
    output: { text: "hi" },
  });
  assert.equal(chatRes.status, 200);
  assert.equal(getMuseCounters(museA.recipient).gen_image_count, 0);
  assert.equal(getMuseCounters(museA.recipient).gen_video_count, 0);

  // Batch image (3 output files inside 1 attempt) -> +1 image
  const imgMsgId = enqueueJob(ownerId, museA.recipient, "image", "batch 3");
  const imgClaim = claimNext(museA, imgMsgId);
  const f1 = uploadOutputFile(museA, imgClaim.messageId, imgClaim.claimId, "1.png");
  const f2 = uploadOutputFile(museA, imgClaim.messageId, imgClaim.claimId, "2.png");
  const f3 = uploadOutputFile(museA, imgClaim.messageId, imgClaim.claimId, "3.png");
  const imgDone = await submitResult(museA, {
    message_id: imgClaim.messageId,
    claim_id: imgClaim.claimId,
    status: "done",
    output: { file_paths: [f1, f2, f3], notes: "batch" },
  });
  assert.equal(imgDone.status, 200);
  assert.equal(getMuseCounters(museA.recipient).gen_image_count, 1);

  // Exact replay + conflicting flip attempt must NOT double-count or flip
  const imgReplay = await submitResult(museA, {
    message_id: imgClaim.messageId,
    claim_id: imgClaim.claimId,
    status: "done",
    output: { file_paths: [f1, f2, f3], notes: "batch" },
  });
  assert.equal(imgReplay.status, 200);
  assert.equal(getMuseCounters(museA.recipient).gen_image_count, 1);

  const flipConflict = await submitResult(museA, {
    message_id: imgClaim.messageId,
    claim_id: imgClaim.claimId,
    status: "failed",
    error: "try flip to failed",
  });
  assert.equal(flipConflict.status, 409);
  assert.equal(getMuseCounters(museA.recipient).gen_image_count, 1);

  // Agent reports fail -> 0 (and retry message = +1 separate attempt)
  const failMsgId = enqueueJob(ownerId, museA.recipient, "image", "fails first");
  const failClaim = claimNext(museA, failMsgId);
  const imgFail = await submitResult(museA, {
    message_id: failClaim.messageId,
    claim_id: failClaim.claimId,
    status: "failed",
    error: "provider_error",
  });
  assert.equal(imgFail.status, 200);
  assert.equal(getMuseCounters(museA.recipient).gen_image_count, 1);

  // Conflicting attempt to flip agent_failed -> done must NOT increase count
  const failFlip = await submitResult(museA, {
    message_id: failClaim.messageId,
    claim_id: failClaim.claimId,
    status: "done",
    output: { file_paths: [uploadOutputFile(museA, failClaim.messageId, failClaim.claimId, "late-flip.png")] },
  });
  assert.equal(failFlip.status, 409);
  assert.equal(getMuseCounters(museA.recipient).gen_image_count, 1);

  // Separate video attempt on Muse A and image attempt on Muse B remain isolated
  const vidMsgId = enqueueJob(ownerId, museA.recipient, "video", "clip 1");
  const vidClaim = claimNext(museA, vidMsgId);
  const vFile = uploadOutputFile(museA, vidClaim.messageId, vidClaim.claimId, "out.mp4", "video/mp4");
  assert.equal(
    (
      await submitResult(museA, {
        message_id: vidClaim.messageId,
        claim_id: vidClaim.claimId,
        status: "done",
        output: { file_paths: [vFile] },
      })
    ).status,
    200,
  );
  const bMsgId = enqueueJob(ownerId, museB.recipient, "image", "muse B img");
  const bClaim = claimNext(museB, bMsgId);
  assert.equal(
    (
      await submitResult(museB, {
        message_id: bClaim.messageId,
        claim_id: bClaim.claimId,
        status: "done",
        output: { file_paths: [uploadOutputFile(museB, bClaim.messageId, bClaim.claimId, "b.png")] },
      })
    ).status,
    200,
  );

  assert.equal(getMuseCounters(museA.recipient).gen_image_count, 1);
  assert.equal(getMuseCounters(museA.recipient).gen_video_count, 1);
  assert.equal(getMuseCounters(museB.recipient).gen_image_count, 1);
  assert.equal(getMuseCounters(museB.recipient).gen_video_count, 0);
});

test("timeout and post-claim cancel count +1, late callbacks reconcile correctly while keeping 409 & security checks", async () => {
  const { userId: ownerId } = createUserSession("admin");
  const muse = createTestMuse(ownerId, "Timeout Muse");
  const foreignMuse = createTestMuse(ownerId, "Foreign Muse");

  // 1. Lease timeout via sweepExpiredLeases -> +1, late done -> stays 1 & keeps 409
  const msgTimeoutDone = enqueueJob(ownerId, muse.recipient, "image", "timeout then done");
  const tdClaim = claimNext(muse, msgTimeoutDone);
  const pastIso = new Date(Date.now() - 120_000).toISOString();
  db.prepare("UPDATE relay_messages SET claim_expires_at = ? WHERE id = ?").run(pastIso, msgTimeoutDone);
  sweepExpiredLeases();
  assert.equal(getMuseCounters(muse.recipient).gen_image_count, 1);

  const lateDoneFile = uploadOutputFile(muse, tdClaim.messageId, tdClaim.claimId, "late-done.png");
  const lateDoneRes = await submitResult(muse, {
    message_id: tdClaim.messageId,
    claim_id: tdClaim.claimId,
    status: "done",
    output: { file_paths: [lateDoneFile] },
  });
  assert.equal(lateDoneRes.status, 409);
  assert.equal(lateDoneRes.body.error, "result_already_exists");
  assert.equal(getMuseCounters(muse.recipient).gen_image_count, 1);
  // Original system relay_results row stays lease_expired
  const origResRow = db
    .prepare("SELECT status, error, claim_id FROM relay_results WHERE message_id = ?")
    .get(msgTimeoutDone) as { status: string; error: string; claim_id: string | null };
  assert.equal(origResRow.error, "lease_expired");
  assert.equal(origResRow.claim_id, null);

  // 2. Lease timeout -> +1, late valid agent_failed -> returns 409 & rolls back count to 0
  const msgTimeoutFail = enqueueJob(ownerId, muse.recipient, "video", "timeout then agent fail");
  const tfClaim = claimNext(muse, msgTimeoutFail);
  db.prepare("UPDATE relay_messages SET claim_expires_at = ? WHERE id = ?").run(pastIso, msgTimeoutFail);
  sweepExpiredLeases();
  assert.equal(getMuseCounters(muse.recipient).gen_video_count, 1);

  const lateFailRes = await submitResult(muse, {
    message_id: tfClaim.messageId,
    claim_id: tfClaim.claimId,
    status: "failed",
    error: "model_oom",
  });
  assert.equal(lateFailRes.status, 409);
  assert.equal(getMuseCounters(muse.recipient).gen_video_count, 0);

  // Duplicate late fail replay cannot decrement again
  const lateFailDup = await submitResult(muse, {
    message_id: tfClaim.messageId,
    claim_id: tfClaim.claimId,
    status: "failed",
    error: "model_oom",
  });
  assert.equal(lateFailDup.status, 409);
  assert.equal(getMuseCounters(muse.recipient).gen_video_count, 0);

  // 3. Expired claim BEFORE sweepExpiredLeases -> tampered foreign file fails 403 and does NOT count; valid late done counts +1 with 409 claim_expired
  const msgExp = enqueueJob(ownerId, muse.recipient, "image", "expired lease race");
  const expClaim = claimNext(muse, msgExp);
  const foreignFile = uploadOutputFile(foreignMuse, expClaim.messageId, expClaim.claimId, "foreign.png");
  db.prepare("UPDATE relay_messages SET claim_expires_at = ? WHERE id = ?").run(pastIso, msgExp);

  const badSecurity = await submitResult(muse, {
    message_id: expClaim.messageId,
    claim_id: expClaim.claimId,
    status: "done",
    output: { file_paths: [foreignFile] },
  });
  assert.equal(badSecurity.status, 403);
  assert.equal(getMuseCounters(muse.recipient).gen_image_count, 1);

  const validExpFile = uploadOutputFile(muse, expClaim.messageId, expClaim.claimId, "valid-exp.png");
  const validExpLate = await submitResult(muse, {
    message_id: expClaim.messageId,
    claim_id: expClaim.claimId,
    status: "done",
    output: { file_paths: [validExpFile] },
  });
  assert.equal(validExpLate.status, 409);
  assert.equal(validExpLate.body.error, "claim_expired");
  assert.equal(getMuseCounters(muse.recipient).gen_image_count, 2);

  // 4. Cancel AFTER claim -> +1
  const msgCancelAfterClaim = enqueueJob(ownerId, muse.recipient, "video", "cancel after claim");
  claimNext(muse, msgCancelAfterClaim);
  db.prepare("UPDATE relay_messages SET status = 'failed', completed_at = ? WHERE id = ?").run(
    new Date().toISOString(),
    msgCancelAfterClaim,
  );
  reconcileGenerationSystemTermination(db, {
    messageId: msgCancelAfterClaim,
    ownerId,
    outcome: "cancelled",
    nowIso: new Date().toISOString(),
  });
  assert.equal(getMuseCounters(muse.recipient).gen_video_count, 1);
});

test("owner/admin RBAC, per-agent reset preserves jobs & history, and pre-reset callbacks cannot subtract post-reset counts or go negative", async () => {
  const ownerA = createUserSession("admin");
  const memberA = createUserSession("user", ownerA.userId);
  const ownerB = createUserSession("admin");

  const museA = createTestMuse(ownerA.userId, "Reset Target A");
  const museOther = createTestMuse(ownerA.userId, "Untouched Muse");

  // Give museA 2 images (1 done, 1 lease-expired timeout) + 1 video (done) + usage report + project job
  const mDone = enqueueJob(ownerA.userId, museA.recipient, "image", "pre-reset img done");
  const cDone = claimNext(museA, mDone);
  await submitResult(museA, {
    message_id: cDone.messageId,
    claim_id: cDone.claimId,
    status: "done",
    output: { file_paths: [uploadOutputFile(museA, cDone.messageId, cDone.claimId, "d.png")] },
  });

  const mPreTimeout = enqueueJob(ownerA.userId, museA.recipient, "image", "pre-reset timeout");
  const cPreTimeout = claimNext(museA, mPreTimeout);
  db.prepare("UPDATE relay_messages SET claim_expires_at = ? WHERE id = ?").run(
    new Date(Date.now() - 60_000).toISOString(),
    mPreTimeout,
  );
  sweepExpiredLeases();

  // Also keep one pre-reset claimed attempt unresolved so we can test late done after reset
  const mPreInflight = enqueueJob(ownerA.userId, museA.recipient, "video", "pre-reset in-flight");
  const cPreInflight = claimNext(museA, mPreInflight);

  // Give museOther 1 image
  const mOther = enqueueJob(ownerA.userId, museOther.recipient, "image", "other img");
  const cOther = claimNext(museOther, mOther);
  await submitResult(museOther, {
    message_id: cOther.messageId,
    claim_id: cOther.claimId,
    status: "done",
    output: { file_paths: [uploadOutputFile(museOther, cOther.messageId, cOther.claimId, "o.png")] },
  });

  // Check GET /api/muses owner scoping
  const listA = await apiJson("/api/muses", "GET", ownerA.sessionToken);
  assert.equal(listA.status, 200);
  const rowsA = listA.body.data as Array<Record<string, unknown>>;
  const rowMuseA = rowsA.find((r) => r.recipient === museA.recipient);
  assert.equal(rowMuseA?.gen_image_count, 2);
  assert.equal(rowMuseA?.gen_video_count, 0);

  const listB = await apiJson("/api/muses", "GET", ownerB.sessionToken);
  assert.equal(listB.status, 200);
  assert.equal((listB.body.data as unknown[]).length, 0);

  // Cross-owner reset blocked (404), non-admin user reset blocked (403)
  const crossReset = await apiJson(
    `/api/muses/${museA.recipient}/reset-counters`,
    "POST",
    ownerB.sessionToken,
  );
  assert.equal(crossReset.status, 404);

  const nonAdminReset = await apiJson(
    `/api/muses/${museA.recipient}/reset-counters`,
    "POST",
    memberA.sessionToken,
  );
  assert.equal(nonAdminReset.status, 403);

  // Admin ownerA resets museA
  const resetOk = await apiJson(
    `/api/muses/${museA.recipient}/reset-counters`,
    "POST",
    ownerA.sessionToken,
  );
  assert.equal(resetOk.status, 200);
  const resetData = resetOk.body.data as Record<string, unknown>;
  assert.equal(resetData.gen_image_count, 0);
  assert.equal(resetData.gen_video_count, 0);
  assert.ok(typeof resetData.gen_counter_reset_at === "string");

  // Untouched Muse + existing relay_messages/relay_results history preserved
  assert.equal(getMuseCounters(museOther.recipient).gen_image_count, 1);
  const msgCount = db
    .prepare("SELECT COUNT(*) AS n FROM relay_messages WHERE owner_id = ? AND recipient = ? AND action IN ('image', 'video')")
    .get(ownerA.userId, museA.recipient) as { n: number };
  assert.equal(msgCount.n, 3);
  const resCount = db
    .prepare("SELECT COUNT(*) AS n FROM relay_results WHERE message_id IN (?, ?)")
    .get(mDone, mPreTimeout) as { n: number };
  assert.equal(resCount.n, 2);

  // Post-reset: new image succeeds (+1)
  const mPost = enqueueJob(ownerA.userId, museA.recipient, "image", "post-reset img");
  const cPost = claimNext(museA, mPost);
  await submitResult(museA, {
    message_id: cPost.messageId,
    claim_id: cPost.claimId,
    status: "done",
    output: { file_paths: [uploadOutputFile(museA, cPost.messageId, cPost.claimId, "post.png")] },
  });
  assert.equal(getMuseCounters(museA.recipient).gen_image_count, 1);

  // Now pre-reset timed-out attempt reports late agent_failed -> MUST NOT decrement epoch-1 count (stays 1!)
  const preFailAfterReset = await submitResult(museA, {
    message_id: cPreTimeout.messageId,
    claim_id: cPreTimeout.claimId,
    status: "failed",
    error: "late fail from old epoch",
  });
  assert.equal(preFailAfterReset.status, 409);
  assert.equal(getMuseCounters(museA.recipient).gen_image_count, 1);

  // Pre-reset claimed video attempt finishes done after reset -> MUST NOT resurrect post-reset video count (stays 0)
  const preDoneAfterReset = await submitResult(museA, {
    message_id: cPreInflight.messageId,
    claim_id: cPreInflight.claimId,
    status: "done",
    output: {
      file_paths: [
        uploadOutputFile(museA, cPreInflight.messageId, cPreInflight.claimId, "old-vid.mp4", "video/mp4"),
      ],
    },
  });
  assert.equal(preDoneAfterReset.status, 200);
  assert.equal(getMuseCounters(museA.recipient).gen_video_count, 0);

  // Persistence across DB re-open (simulated server restart)
  const reopened = new Database(dbPath, { readonly: true });
  const persisted = reopened
    .prepare("SELECT gen_image_count, gen_video_count, gen_counter_epoch, gen_counter_reset_at FROM relay_muses WHERE LOWER(recipient) = ?")
    .get(museA.recipient.toLowerCase()) as Record<string, unknown>;
  reopened.close();
  assert.equal(persisted.gen_image_count, 1);
  assert.equal(persisted.gen_video_count, 0);
  assert.equal(persisted.gen_counter_epoch, 1);
  assert.ok(typeof persisted.gen_counter_reset_at === "string");
});

test("interleaved concurrent callbacks and reset keep non-negative consistent counts", async () => {
  const { userId: ownerId, sessionToken } = createUserSession("admin");
  const muse = createTestMuse(ownerId, "Race Muse");

  const msgs = [
    enqueueJob(ownerId, muse.recipient, "image", "race 1"),
    enqueueJob(ownerId, muse.recipient, "video", "race 2"),
    enqueueJob(ownerId, muse.recipient, "image", "race 3"),
  ];
  const claims = msgs.map((id) => claimNext(muse, id));

  const [, , resetRes] = await Promise.all([
    submitResult(muse, {
      message_id: claims[0]!.messageId,
      claim_id: claims[0]!.claimId,
      status: "done",
      output: { file_paths: [uploadOutputFile(muse, claims[0]!.messageId, claims[0]!.claimId, "r1.png")] },
    }),
    submitResult(muse, {
      message_id: claims[1]!.messageId,
      claim_id: claims[1]!.claimId,
      status: "done",
      output: { file_paths: [uploadOutputFile(muse, claims[1]!.messageId, claims[1]!.claimId, "r2.mp4", "video/mp4")] },
    }),
    apiJson(`/api/muses/${muse.recipient}/reset-counters`, "POST", sessionToken),
  ]);
  assert.equal(resetRes.status, 200);

  // Late failure of attempt 3 (started before reset) after reset must keep counts at 0
  await submitResult(muse, {
    message_id: claims[2]!.messageId,
    claim_id: claims[2]!.claimId,
    status: "failed",
    error: "race_agent_fail",
  });
  const after = getMuseCounters(muse.recipient);
  assert.equal(after.gen_image_count, 0);
  assert.equal(after.gen_video_count, 0);
  assert.equal(after.gen_counter_epoch, 1);
});

test("buildInstructions opens on line 1 with secure form RELAY_TOKEN prompt and satisfies Handbook rules", async () => {
  const { loadRuntimeConfig } = await import("../../dashboard/src/lib/config.js");
  const { buildInstructions } = await import("../../dashboard/src/lib/instructions.js");
  const prevFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({
        publicBaseUrl: "https://relay.example.com",
        ownerDisplayName: "Owner",
        fileStorage: "gateway",
        patchPublicKey: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
        authConfigured: true,
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  try {
    await loadRuntimeConfig();
  } finally {
    globalThis.fetch = prevFetch;
  }
  const fakeRecipient = "99999999-9999-4999-8999-999999999999";
  const output = buildInstructions({ name: "Agent Alpha", recipient: fakeRecipient });
  const lines = output.split(/\r?\n/);

  assert.match(lines[0] ?? "", /form bảo mật/i);
  assert.match(lines[0] ?? "", /RELAY_TOKEN/);
  assert.match(lines[0] ?? "", /Secure Vault/);
  assert.ok(lines[0]!.indexOf("HƯỚNG DẪN KẾT NỐI RELAY") === -1);
  assert.ok(output.indexOf(lines[0]!) < output.indexOf("HƯỚNG DẪN KẾT NỐI RELAY (Agent Alpha)"));
  assert.ok(output.includes("api_hosts` = `relay.example.com`"));

  // Check Muse Handbook & legacy hygiene on template prose
  const cleanProse = output
    .replaceAll("https://github.com/phuongdev89/muse-relay-helper", "")
    .replaceAll("https://github.com/phuongdev89/muse-webapp-relay-watcher", "");
  assert.equal(/\bmuse\b|\bbot\b|handbook|chapter|old relay|dropbox|supabase/i.test(cleanProse), false);
});

test("Manager termination and shared helper roll back message, ledger, and counter atomically on counter failure, then count once on retry", async () => {
  const { userId: ownerId } = createUserSession("admin");
  const muse = createTestMuse(ownerId, "Atomic Manager Muse");
  const projectId = randomUUID();
  const relayProjectId = randomUUID();
  const convId = randomUUID();
  const nowIso = new Date().toISOString();

  db.prepare(
    `INSERT INTO relay_projects (id, owner_id, name, description, created_at)
     VALUES (?, ?, 'Atomic Proj', '', ?)`,
  ).run(relayProjectId, ownerId, nowIso);
  db.prepare(
    `INSERT INTO relay_conversations (id, owner_id, project_id, title, mode, participants, created_at)
     VALUES (?, ?, ?, 'Atomic Conv', 'muse_single', '[]', ?)`,
  ).run(convId, ownerId, relayProjectId, nowIso);

  const msgId = enqueueJob(ownerId, muse.recipient, "image", "manager timeout atomic");
  const claimed = claimNext(muse, msgId);

  const progress = {
    epoch: 1,
    jobs: {
      [msgId]: {
        id: msgId,
        scene: 0,
        node: "startFrame" as const,
        kind: "image" as const,
        recipient: muse.recipient,
        museName: muse.name,
        prompt: "manager timeout atomic",
        refs: [],
        startedAt: Date.now() - 120_000,
      },
    },
    pendingQa: {},
    nodes: {
      "0:startFrame": {
        attempts: 1,
        roundStartedAt: Date.now() - 120_000,
      },
    },
  };
  const manager = {
    project_id: projectId,
    owner_id: ownerId,
    conversation_id: convId,
    group_id: convId,
    enabled: 1,
    status: "running",
    progress_json: JSON.stringify(progress),
    updated_at: nowIso,
  };
  const state = {
    scenes: [{ plan: { id: "scene-1", name: "S1" }, startFrame: { candidates: [] } }],
  };

  // Fault injection: force UPDATE relay_muses counter increment to abort after ledger update
  const trigName = `trg_fail_counter_${muse.id.replace(/-/g, "")}`;
  db.exec(`
    CREATE TRIGGER ${trigName}
    BEFORE UPDATE OF gen_image_count ON relay_muses
    WHEN LOWER(NEW.recipient) = '${muse.recipient.toLowerCase()}'
    BEGIN
      SELECT RAISE(ABORT, 'injected_counter_failure');
    END;
  `);

  try {
    assert.throws(
      () =>
        cutoffTimedOutRounds({
          m: manager,
          state,
          progress,
          nowMs: Date.now(),
          roundTimeoutMs: 60_000,
        }),
      /injected_counter_failure/,
    );

    // Every layer must have rolled back together: message still processing, ledger still claimed/0, counter still 0
    const msgAfterFail = db
      .prepare("SELECT status, completed_at FROM relay_messages WHERE id = ?")
      .get(msgId) as { status: string; completed_at: string | null };
    assert.equal(msgAfterFail.status, "processing");
    assert.equal(msgAfterFail.completed_at, null);

    const attemptAfterFail = db
      .prepare(
        "SELECT outcome, counted, resolved_at FROM relay_agent_generation_attempts WHERE message_id = ? AND claim_id = ?",
      )
      .get(msgId, claimed.claimId) as { outcome: string; counted: number; resolved_at: string | null };
    assert.equal(attemptAfterFail.outcome, "claimed");
    assert.equal(attemptAfterFail.counted, 0);
    assert.equal(attemptAfterFail.resolved_at, null);
    assert.equal(getMuseCounters(muse.recipient).gen_image_count, 0);
    assert.ok(progress.jobs[msgId], "active job tracking remains intact on rollback");

    // Clear injected fault and retry the real Manager cutoff path -> commits atomically with count = 1
    db.exec(`DROP TRIGGER IF EXISTS ${trigName};`);
    cutoffTimedOutRounds({
      m: manager,
      state,
      progress,
      nowMs: Date.now(),
      roundTimeoutMs: 60_000,
    });

    const msgAfterRetry = db
      .prepare("SELECT status FROM relay_messages WHERE id = ?")
      .get(msgId) as { status: string };
    assert.equal(msgAfterRetry.status, "failed");

    const attemptAfterRetry = db
      .prepare(
        "SELECT outcome, counted FROM relay_agent_generation_attempts WHERE message_id = ? AND claim_id = ?",
      )
      .get(msgId, claimed.claimId) as { outcome: string; counted: number };
    assert.equal(attemptAfterRetry.outcome, "timeout");
    assert.equal(attemptAfterRetry.counted, 1);
    assert.equal(getMuseCounters(muse.recipient).gen_image_count, 1);
    assert.equal(progress.jobs[msgId], undefined);

    // Also verify nested outer transaction savepoint rollback + standalone retry via shared helper
    const nestedMsgId = enqueueJob(ownerId, muse.recipient, "video", "nested savepoint");
    const nestedClaim = claimNext(muse, nestedMsgId);
    assert.throws(() => {
      db.transaction(() => {
        const changed = terminateRelayMessageWithGenerationCounter(db, {
          messageId: nestedMsgId,
          ownerId,
          outcome: "cancelled",
          nowIso: new Date().toISOString(),
        });
        assert.equal(changed, true);
        throw new Error("outer_tx_abort");
      }).immediate();
    }, /outer_tx_abort/);

    assert.equal(
      (db.prepare("SELECT status FROM relay_messages WHERE id = ?").get(nestedMsgId) as { status: string }).status,
      "processing",
    );
    assert.equal(
      (
        db
          .prepare(
            "SELECT outcome, counted FROM relay_agent_generation_attempts WHERE message_id = ? AND claim_id = ?",
          )
          .get(nestedMsgId, nestedClaim.claimId) as { outcome: string; counted: number }
      ).counted,
      0,
    );
    assert.equal(getMuseCounters(muse.recipient).gen_video_count, 0);

    // Standalone call commits atomically and adds +1 video exactly once
    assert.equal(
      terminateRelayMessageWithGenerationCounter(db, {
        messageId: nestedMsgId,
        ownerId,
        outcome: "cancelled",
        nowIso: new Date().toISOString(),
      }),
      true,
    );
    assert.equal(getMuseCounters(muse.recipient).gen_video_count, 1);
  } finally {
    db.exec(`DROP TRIGGER IF EXISTS ${trigName};`);
  }
});
