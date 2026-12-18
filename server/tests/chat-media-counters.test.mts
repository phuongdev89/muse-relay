import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { Duplex } from "node:stream";
import test from "node:test";
import Database from "better-sqlite3";
import express from "express";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-chat-media-counters-"));
process.env.RELAY_DB_PATH = path.join(tmpDir, "test-relay.db");
process.env.RELAY_SIGNING_SECRET = "chat-media-counters-test-secret";
process.env.RELAY_OWNER_ID = "";
process.env.FREEZE_SUBMIT = "false";

const { db, initSchema } = await import("../src/db.js");
const { sha256Hex } = await import("../src/relay/crypto.js");
const { saveGatewayFile } = await import("../src/files.js");
const { mountRelayRoutes } = await import("../src/relay/routes.js");
const { mountOwnerApi } = await import("../src/ownerApi.js");
const { mountGateway } = await import("../src/gateway.js");
const {
  claimMessage,
  submitRelayMessageSync,
  submitResult,
  sweepExpiredLeases,
} = await import("../src/relay/queue.js");
import type { ResolvedMuse } from "../src/relay/queue.js";
const {
  resetMuseGenerationCounters,
  terminateRelayMessageWithGenerationCounter,
} = await import("../src/relay/generationCounters.js");

initSchema(db);

const app = express();
mountGateway(app);
mountRelayRoutes(app);
mountOwnerApi(app);

async function dispatchHttp(
  urlPath: string,
  options: {
    method?: string;
    headers?: Record<string, string>;
    body?: string | Buffer;
  } = {},
): Promise<{ status: number; rawBody: string; json: () => Promise<Record<string, any>> }> {
  const chunks: Buffer[] = [];
  const reqSocket = new Duplex({ read() {}, write(_c, _e, cb) { cb(); } });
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
  req.headers = { host: "chat-media.test" };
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
    rawBody: body,
    json: async () => (body ? (JSON.parse(body) as Record<string, any>) : {}),
  };
}

test.after(() => {
  try {
    db.close();
  } catch {
    // ignore
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function createUser(role: "admin" | "user" = "admin") {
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

  const apiKey = `sk-test-${randomBytes(16).toString("hex")}`;
  db.prepare(
    "INSERT INTO relay_api_keys (id, owner_id, name, prefix, key_hash, created_at) VALUES (?, ?, 'gw-test', ?, ?, ?)",
  ).run(randomUUID(), userId, apiKey.slice(0, 12), sha256Hex(apiKey), now);

  return { userId, sessionToken, apiKey };
}

function createMuse(ownerId: string, name: string): { muse: ResolvedMuse; token: string } {
  const id = randomUUID();
  const recipient = randomUUID();
  const token = `tok-${randomBytes(16).toString("hex")}`;
  db.prepare(
    `INSERT INTO relay_muses
       (id, owner_id, recipient, name, token_hash, cap_chat, cap_image, cap_video, setup_done)
     VALUES (?, ?, ?, ?, ?, 1, 1, 1, 1)`,
  ).run(id, ownerId, recipient, name, sha256Hex(token));
  return {
    token,
    muse: {
      id,
      ownerId,
      recipient,
      name,
      setupDone: true,
      lastClaimAt: new Date().toISOString(),
      relayVersion: null,
      patchSeq: null,
    },
  };
}

async function claimNextWork(muse: ResolvedMuse, expectedAction?: "chat" | "image" | "video"): Promise<any> {
  for (let i = 0; i < 30; i++) {
    const claimed = claimMessage(muse, { relayVersion: "2.0.3", patchSeq: 7 }).message as any;
    if (!claimed) {
      await new Promise((r) => setTimeout(r, 25));
      continue;
    }
    if (claimed.action === "command" && claimed.params?.command === "usage") {
      await submitResult(muse, {
        message_id: claimed.id,
        claim_id: claimed.claim_id,
        status: "done",
        output: {
          text: JSON.stringify({
            command: "usage",
            plan: "Pro",
            weekly_used_percent: 0,
            weekly_remaining_percent: 100,
            weekly_reset_at: new Date().toISOString(),
            additional_tokens_used_percent: 0,
            additional_tokens_remaining: "0",
            checked_at: new Date().toISOString(),
          }),
        },
      });
      continue;
    }
    if (expectedAction) assert.equal(claimed.action, expectedAction);
    return claimed;
  }
  assert.fail(`Timed out waiting to claim ${expectedAction ?? "message"}`);
}

function getMuseCounters(recipient: string) {
  return db
    .prepare(
      `SELECT gen_image_count, gen_video_count, gen_counter_epoch, gen_counter_reset_at
       FROM relay_muses WHERE LOWER(recipient) = ?`,
    )
    .get(recipient.toLowerCase()) as {
    gen_image_count: number;
    gen_video_count: number;
    gen_counter_epoch: number;
    gen_counter_reset_at: string | null;
  };
}

function getAttempts(messageId: string, claimId?: string) {
  if (claimId) {
    return db
      .prepare(
        `SELECT message_id, claim_id, media_type, counter_epoch, counted, outcome, terminal_payload_sha256
         FROM relay_agent_generation_attempts
         WHERE message_id = ? AND claim_id = ?
         ORDER BY media_type ASC`,
      )
      .all(messageId, claimId) as Array<Record<string, any>>;
  }
  return db
    .prepare(
      `SELECT message_id, claim_id, media_type, counter_epoch, counted, outcome, terminal_payload_sha256
       FROM relay_agent_generation_attempts
       WHERE message_id = ?
       ORDER BY media_type ASC`,
    )
    .all(messageId) as Array<Record<string, any>>;
}

async function postReportProgress(token: string, body: Record<string, unknown>) {
  return dispatchHttp("/functions/v1/report_progress", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-relay-token": token,
    },
    body: JSON.stringify(body),
  });
}

test("1. Legacy PK migration preserves counters/epochs, rolls back atomically on failure, and stays idempotent", () => {
  const legacyPath = path.join(tmpDir, "legacy-pk-migration.db");
  const legacyDb = new Database(legacyPath);
  initSchema(legacyDb);

  // Downgrade relay_agent_generation_attempts to the v1 schema (PK (message_id, claim_id), no 'excluded').
  legacyDb.exec(`
    DROP TABLE relay_agent_generation_attempts;
    CREATE TABLE relay_agent_generation_attempts (
      message_id TEXT NOT NULL,
      claim_id TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      recipient TEXT NOT NULL,
      media_type TEXT NOT NULL CHECK (media_type IN ('image', 'video')),
      counter_epoch INTEGER NOT NULL DEFAULT 0,
      counted INTEGER NOT NULL DEFAULT 0 CHECK (counted IN (0, 1)),
      outcome TEXT NOT NULL CHECK (outcome IN ('claimed', 'done', 'timeout', 'agent_failed', 'cancelled', 'system_failed')),
      terminal_payload_sha256 TEXT,
      claimed_at TEXT NOT NULL,
      resolved_at TEXT,
      PRIMARY KEY (message_id, claim_id)
    );
  `);

  const ownerId = randomUUID();
  const museId = randomUUID();
  const recipient = randomUUID();
  const resetAt = "2026-12-17T23:00:00.000Z";
  legacyDb
    .prepare(
      `INSERT INTO relay_muses
         (id, owner_id, recipient, name, token_hash, gen_image_count, gen_video_count, gen_counter_epoch, gen_counter_reset_at)
       VALUES (?, ?, ?, 'LegacyMuse', ?, 4, 2, 3, ?)`,
    )
    .run(museId, ownerId, recipient, sha256Hex("legacy-tok"), resetAt);

  const msgDone = randomUUID();
  const claimDone = randomUUID();
  const msgTimeout = randomUUID();
  const claimTimeout = randomUUID();
  const msgFail = randomUUID();
  const claimFail = randomUUID();
  const insertRow = legacyDb.prepare(
    `INSERT INTO relay_agent_generation_attempts
       (message_id, claim_id, owner_id, recipient, media_type, counter_epoch,
        counted, outcome, terminal_payload_sha256, claimed_at, resolved_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '2026-12-17T22:00:00.000Z', ?)`,
  );
  insertRow.run(msgDone, claimDone, ownerId, recipient, "image", 3, 1, "done", "sha-done", "2026-12-17T22:01:00.000Z");
  insertRow.run(msgTimeout, claimTimeout, ownerId, recipient, "video", 3, 1, "timeout", null, "2026-12-17T22:02:00.000Z");
  insertRow.run(msgFail, claimFail, ownerId, recipient, "image", 2, 0, "agent_failed", "sha-fail", "2026-12-17T22:03:00.000Z");

  // Fault injection via temporary trigger during INSERT into relay_agent_generation_attempts_new?
  // Because table *_new is created inside tx, inject fault by inserting a trigger AFTER creation isn't possible externally;
  // instead force a CHECK constraint violation on a pre-existing trigger or read-only/corrupt state won't work cleanly,
  // so verify rollback with a temp trigger on DROP? Wait: SQLite supports triggers only on existing tables, EXCEPT
  // we can use a DELETE trigger or a SELECT-time RAISE function via legacyDb.function!
  legacyDb.function("fault_once", { deterministic: false }, () => {
    throw new Error("simulated_migration_abort");
  });
  // Inject a view/trigger on existing table? No, trigger BEFORE DELETE on relay_agent_generation_attempts fires when dropping?
  // Wait: SQLite DROP TABLE does not fire DELETE triggers; instead wrap a custom function in a generated/existing check OR verify via db.transaction + fault.
  // Actually let's test atomic rollback cleanly using a trigger on relay_agent_generation_attempts BEFORE INSERT during reverse, OR create a temp test table check!
  // Wait: if we pre-create relay_agent_generation_attempts_new? No, migration runs DROP TABLE IF EXISTS relay_agent_generation_attempts_new first!
  // Can we make sqlite_master or another check fail, OR verify rollback via SQLite authorizer / trigger?
  // Even better: better-sqlite3 supports `db.function` — no, let's test real rollback with `db.prepare` / `SAVEPOINT` AND test a malformed existing row that violates CHECK?
  // No, legacy CHECK already matches! What about SQLite `PRAGMA query_only = ON`? That blocks DDL cleanly, OR attaching a trigger to `relay_agent_generation_attempts_new` is impossible before creation,
  // UNLESS we hook `SQLITE` busy/readonly or check! Let's check: setting a trigger on `sqlite_master` is disabled, BUT we can override `legacyDb.exec` OR test `PRAGMA query_only = ON`!
  // Wait: let's test BOTH:
  // (a) Fault inside migration transaction via monkey-patching `legacyDb.prepare` for the post-INSERT count check or DROP step on a copy of legacyDb!
  const origExec = legacyDb.exec.bind(legacyDb);
  let injected = false;
  legacyDb.exec = ((sql: string) => {
    if (!injected && sql.includes("DROP TABLE relay_agent_generation_attempts;")) {
      injected = true;
      origExec(
        `INSERT INTO relay_muses (id, owner_id, recipient, name, token_hash)
         VALUES ('should-rollback', '${ownerId}', 'roll-rec', 'X', '${sha256Hex("x")}')`,
      );
      throw new Error("injected_drop_failure");
    }
    return origExec(sql);
  }) as typeof legacyDb.exec;

  assert.throws(() => initSchema(legacyDb), /injected_drop_failure/);
  legacyDb.exec = origExec;

  // Verify FULL rollback: old PK still intact, all 3 rows still present, NO stray _new table, NO 'should-rollback' row, counters unchanged.
  assert.equal(
    legacyDb.prepare("SELECT 1 FROM sqlite_master WHERE name = 'relay_agent_generation_attempts_new'").get(),
    undefined,
  );
  assert.equal(legacyDb.prepare("SELECT 1 FROM relay_muses WHERE id = 'should-rollback'").get(), undefined);
  assert.equal(
    (legacyDb.prepare("SELECT COUNT(*) AS n FROM relay_agent_generation_attempts").get() as { n: number }).n,
    3,
  );
  const museBeforeSuccess = legacyDb
    .prepare("SELECT gen_image_count, gen_video_count, gen_counter_epoch, gen_counter_reset_at FROM relay_muses WHERE id = ?")
    .get(museId) as Record<string, any>;
  assert.deepEqual(museBeforeSuccess, {
    gen_image_count: 4,
    gen_video_count: 2,
    gen_counter_epoch: 3,
    gen_counter_reset_at: resetAt,
  });

  // Now run migration cleanly twice (must succeed & stay idempotent).
  initSchema(legacyDb);
  initSchema(legacyDb);

  const pkCols = (
    legacyDb.prepare("PRAGMA table_info('relay_agent_generation_attempts')").all() as Array<{ name: string; pk: number }>
  )
    .filter((c) => c.pk > 0)
    .sort((a, b) => a.pk - b.pk)
    .map((c) => c.name);
  assert.deepEqual(pkCols, ["message_id", "claim_id", "media_type"]);

  const museAfter = legacyDb
    .prepare("SELECT gen_image_count, gen_video_count, gen_counter_epoch, gen_counter_reset_at FROM relay_muses WHERE id = ?")
    .get(museId) as Record<string, any>;
  assert.deepEqual(museAfter, museBeforeSuccess);

  const migratedRows = legacyDb
    .prepare("SELECT message_id, media_type, counter_epoch, counted, outcome, terminal_payload_sha256 FROM relay_agent_generation_attempts ORDER BY claimed_at ASC")
    .all() as Array<Record<string, any>>;
  assert.deepEqual(migratedRows, [
    { message_id: msgDone, media_type: "image", counter_epoch: 3, counted: 1, outcome: "done", terminal_payload_sha256: "sha-done" },
    { message_id: msgTimeout, media_type: "video", counter_epoch: 3, counted: 1, outcome: "timeout", terminal_payload_sha256: null },
    { message_id: msgFail, media_type: "image", counter_epoch: 2, counted: 0, outcome: "agent_failed", terminal_payload_sha256: "sha-fail" },
  ]);

  // Same (message_id, claim_id) can now hold both image + video rows!
  const dualMsg = randomUUID();
  const dualClaim = randomUUID();
  insertRow.run(dualMsg, dualClaim, ownerId, recipient, "image", 3, 1, "done", "sha-dual", "2026-12-17T22:04:00.000Z");
  insertRow.run(dualMsg, dualClaim, ownerId, recipient, "video", 3, 1, "done", "sha-dual", "2026-12-17T22:04:00.000Z");
  assert.equal(
    (legacyDb.prepare("SELECT COUNT(*) AS n FROM relay_agent_generation_attempts WHERE message_id = ?").get(dualMsg) as { n: number }).n,
    2,
  );

  legacyDb.close();
});

test("2. Plain chat, owner attachment analysis (even with resource_type=image), cropped charts, and WebP previews stay 0", async () => {
  const { userId } = createUser();
  const { muse, token } = createMuse(userId, "ChatNonGenMuse");

  // 2a. Plain text chat (done + timeout) -> 0/0
  const plainDoneSub = submitRelayMessageSync(userId, {
    recipient: muse.recipient,
    action: "chat",
    params: { prompt: "Xin chao, hom nay the nao?" },
  });
  assert.equal(plainDoneSub.status, 201);
  const plainClaim = await claimNextWork(muse, "chat");
  assert.equal((await postReportProgress(token, { runner_id: "r1", stage: "processing", message_id: plainClaim.id, claim_id: plainClaim.claim_id })).status, 200);
  const plainRes = await submitResult(muse, {
    message_id: plainClaim.id,
    claim_id: plainClaim.claim_id,
    status: "done",
    output: { text: "Chao ban!" },
  });
  assert.equal(plainRes.status, 200);
  assert.deepEqual(getAttempts(plainClaim.id), []);

  const plainTimeoutSub = submitRelayMessageSync(userId, {
    recipient: muse.recipient,
    action: "chat",
    params: { prompt: "Ke mot cau chuyen ngan" },
  });
  const plainTimeoutClaim = await claimNextWork(muse, "chat");
  db.prepare("UPDATE relay_messages SET claim_expires_at = ? WHERE id = ?").run(
    new Date(Date.now() - 10_000).toISOString(),
    plainTimeoutClaim.id,
  );
  sweepExpiredLeases();

  // 2b. Owner attaches an image + resource_type='image' (analysis only; agent echoes or uploads chart/crop)
  const ownerInputFile = saveGatewayFile({
    ownerId: userId,
    uploaderKind: "owner",
    filename: "receipt.png",
    mimeType: "image/png",
    buffer: Buffer.from(`owner-input-${randomUUID()}`),
  });
  const analyzeSub = submitRelayMessageSync(userId, {
    recipient: muse.recipient,
    action: "chat",
    params: {
      prompt: "Phan tich buc anh hoa don nay va ve bieu do PNG giup anh",
      resource_type: "image",
      reference_file_paths: [ownerInputFile.gwPath],
    },
  });
  assert.equal(analyzeSub.status, 201);
  const analyzeMsg = db.prepare("SELECT params FROM relay_messages WHERE id = ?").get(analyzeSub.body.message_id) as { params: string };
  assert.equal(JSON.parse(analyzeMsg.params).media_type, "image");

  const analyzeClaim = await claimNextWork(muse, "chat");
  const chartFile = saveGatewayFile({
    ownerId: userId,
    uploaderKind: "muse",
    recipient: muse.recipient,
    messageId: analyzeClaim.id,
    claimId: analyzeClaim.claim_id,
    filename: "chart.png",
    mimeType: "image/png",
    buffer: Buffer.from(`matplotlib-chart-${randomUUID()}`),
  });
  assert.equal(
    (
      await submitResult(muse, {
        message_id: analyzeClaim.id,
        claim_id: analyzeClaim.claim_id,
        status: "done",
        output: { text: "Da phan tich xong", file_paths: [chartFile.gwPath] },
      })
    ).status,
    200,
  );

  // 2c. Video quota exhausted -> agent builds preview.webp WITHOUT starting image tool
  const webpSub = submitRelayMessageSync(userId, {
    recipient: muse.recipient,
    action: "chat",
    params: { prompt: "Tao video con qua" },
  });
  const webpClaim = await claimNextWork(muse, "chat");
  assert.equal(
    (
      await postReportProgress(token, {
        runner_id: "r1",
        stage: "processing",
        message_id: webpClaim.id,
        claim_id: webpClaim.claim_id,
        media_types: ["video"],
      })
    ).status,
    200,
  );
  const previewWebp = saveGatewayFile({
    ownerId: userId,
    uploaderKind: "muse",
    recipient: muse.recipient,
    messageId: webpClaim.id,
    claimId: webpClaim.claim_id,
    filename: "preview.webp",
    mimeType: "image/webp",
    buffer: Buffer.from(`webp-preview-${randomUUID()}`),
  });
  // Video generation failed, only local preview uploaded -> agent reports failed
  assert.equal(
    (
      await submitResult(muse, {
        message_id: webpClaim.id,
        claim_id: webpClaim.claim_id,
        status: "failed",
        error: "video_daily_budget_exhausted",
        output: { file_paths: [previewWebp.gwPath], text: "Preview only" },
      })
    ).status,
    200,
  );

  assert.deepEqual(
    {
      gen_image_count: getMuseCounters(muse.recipient).gen_image_count,
      gen_video_count: getMuseCounters(muse.recipient).gen_video_count,
    },
    { gen_image_count: 0, gen_video_count: 0 },
  );
  assert.equal(plainTimeoutSub.status, 201);
});

test("3. report_progress.media_types validation, auth/claim security, command isolation, and single + dual chat generation", async () => {
  const { userId, apiKey } = createUser();
  const { muse, token } = createMuse(userId, "ChatGenMuse");
  const { token: foreignToken } = createMuse(userId, "ForeignMuse");

  const sub = submitRelayMessageSync(userId, {
    recipient: muse.recipient,
    action: "chat",
    params: { prompt: "Tao anh poster va 1 video clip 8s tu poster do" },
  });
  assert.equal(sub.status, 201);
  const claim = claimMessage(muse, { relayVersion: "2.0.3", patchSeq: 7 }).message as any;

  // Auth & validation failures
  assert.equal(
    (await postReportProgress(foreignToken, { runner_id: "r", stage: "processing", message_id: claim.id, claim_id: claim.claim_id, media_types: ["image"] })).status,
    409,
  );
  assert.equal(
    (await postReportProgress(token, { runner_id: "r", stage: "done", message_id: claim.id, claim_id: claim.claim_id, media_types: ["image"] })).status,
    400,
  );
  assert.equal(
    (await postReportProgress(token, { runner_id: "r", stage: "processing", message_id: claim.id, claim_id: claim.claim_id, media_types: ["both"] })).status,
    400,
  );
  assert.equal(
    (await postReportProgress(token, { runner_id: "r", stage: "processing", message_id: claim.id, claim_id: claim.claim_id, media_types: "image" })).status,
    400,
  );

  // Command jobs never count even if a buggy client sends media_types
  const cmdSub = submitRelayMessageSync(userId, {
    recipient: muse.recipient,
    action: "command",
    params: { command: "usage", prompt: "/usage" },
  });
  assert.equal(cmdSub.status, 201);
  const cmdClaim = claimMessage(muse, { relayVersion: "2.0.3", patchSeq: 7 }).message as any;
  assert.equal(cmdClaim.action, "command");
  assert.equal(
    (await postReportProgress(token, { runner_id: "r", stage: "processing", message_id: cmdClaim.id, claim_id: cmdClaim.claim_id, media_types: ["image"] })).status,
    200,
  );
  assert.deepEqual(getAttempts(cmdClaim.id), []);
  assert.equal(
    (await submitResult(muse, { message_id: cmdClaim.id, claim_id: cmdClaim.claim_id, status: "done", output: { text: "{\"ok\":true}" } })).status,
    200,
  );

  // Repeated image progress -> 1 row; then adding video -> 2 rows (image + video)
  assert.equal(
    (await postReportProgress(token, { runner_id: "r", stage: "processing", message_id: claim.id, claim_id: claim.claim_id, media_types: ["image", "image"] })).status,
    200,
  );
  assert.equal(
    (await postReportProgress(token, { runner_id: "r", stage: "processing", message_id: claim.id, claim_id: claim.claim_id, media_types: ["image", "video"] })).status,
    200,
  );
  assert.equal(getAttempts(claim.id, claim.claim_id).length, 2);

  // Multiple output files of same modality still count 1 image + 1 video
  const img1 = saveGatewayFile({
    ownerId: userId, uploaderKind: "muse", recipient: muse.recipient, messageId: claim.id, claimId: claim.claim_id,
    filename: "p1.png", mimeType: "image/png", buffer: Buffer.from(`p1-${randomUUID()}`),
  });
  const img2 = saveGatewayFile({
    ownerId: userId, uploaderKind: "muse", recipient: muse.recipient, messageId: claim.id, claimId: claim.claim_id,
    filename: "p2.png", mimeType: "image/png", buffer: Buffer.from(`p2-${randomUUID()}`),
  });
  const vid1 = saveGatewayFile({
    ownerId: userId, uploaderKind: "muse", recipient: muse.recipient, messageId: claim.id, claimId: claim.claim_id,
    filename: "v1.mp4", mimeType: "video/mp4", buffer: Buffer.from(`v1-${randomUUID()}`),
  });
  const donePayload = {
    message_id: claim.id,
    claim_id: claim.claim_id,
    status: "done",
    output: { text: "Xong anh va video", file_paths: [img1.gwPath, img2.gwPath, vid1.gwPath] },
  };
  assert.equal((await submitResult(muse, donePayload)).status, 200);
  // Idempotent replay keeps 1 + 1; conflicting submit returns 409; stale progress rejected 409
  assert.equal((await submitResult(muse, donePayload)).status, 200);
  assert.equal(
    (await submitResult(muse, { message_id: claim.id, claim_id: claim.claim_id, status: "failed", error: "late_flip" })).status,
    409,
  );
  assert.equal(
    (await postReportProgress(token, { runner_id: "r", stage: "processing", message_id: claim.id, claim_id: claim.claim_id, media_types: ["video"] })).status,
    409,
  );

  // Also test group chat fanout turn (action='chat')
  const groupId = randomUUID();
  db.prepare("INSERT INTO relay_groups (id, owner_id, name, rules) VALUES (?, ?, 'ChatMediaGroup', NULL)").run(groupId, userId);
  db.prepare("INSERT INTO relay_group_members (group_id, muse_recipient, name) VALUES (?, ?, 'ChatGenMuse')").run(groupId, muse.recipient);
  const groupSub = submitRelayMessageSync(userId, {
    group_id: groupId,
    action: "chat",
    params: { prompt: "@ChatGenMuse tao giup anh 1 video ngan" },
  });
  assert.equal(groupSub.status, 201);
  const groupClaim = await claimNextWork(muse, "chat");
  assert.equal(
    (await postReportProgress(token, { runner_id: "r", stage: "processing", message_id: groupClaim.id, claim_id: groupClaim.claim_id, media_types: ["video"] })).status,
    200,
  );
  const gVid = saveGatewayFile({
    ownerId: userId, uploaderKind: "muse", recipient: muse.recipient, messageId: groupClaim.id, claimId: groupClaim.claim_id,
    filename: "g.mp4", mimeType: "video/mp4", buffer: Buffer.from(`g-${randomUUID()}`),
  });
  assert.equal(
    (await submitResult(muse, { message_id: groupClaim.id, claim_id: groupClaim.claim_id, status: "done", output: { text: "Done", file_paths: [gVid.gwPath] } })).status,
    200,
  );

  // Gateway /v1/chat/completions route also enqueues action='chat'
  const gwChatPromise = dispatchHttp("/v1/chat/completions", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({ model: `muse/${muse.recipient}`, messages: [{ role: "user", content: "tao 1 anh" }] }),
  });
  let earlyGwRes: { status: number; body: any } | null = null;
  void gwChatPromise.then(async (r) => {
    earlyGwRes = { status: r.status, body: await r.json().catch(() => ({})) };
  });
  let gwClaim: any = null;
  for (let i = 0; i < 30; i++) {
    if (earlyGwRes) break;
    const c = claimMessage(muse, { relayVersion: "2.0.3", patchSeq: 7 }).message as any;
    if (c && c.action === "chat") { gwClaim = c; break; }
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.ok(gwClaim, `Expected chat claim from /v1/chat/completions, earlyRes=${JSON.stringify(earlyGwRes)}`);
  assert.equal(gwChatPromise instanceof Promise, true);
  assert.equal(
    (await postReportProgress(token, { runner_id: "r", stage: "processing", message_id: gwClaim.id, claim_id: gwClaim.claim_id, media_types: ["image"] })).status,
    200,
  );
  const gwImg = saveGatewayFile({
    ownerId: userId, uploaderKind: "muse", recipient: muse.recipient, messageId: gwClaim.id, claimId: gwClaim.claim_id,
    filename: "gw.png", mimeType: "image/png", buffer: Buffer.from(`gw-${randomUUID()}`),
  });
  assert.equal(
    (await submitResult(muse, { message_id: gwClaim.id, claim_id: gwClaim.claim_id, status: "done", output: { text: "OK", file_paths: [gwImg.gwPath] } })).status,
    200,
  );
  const gwHttpRes = await gwChatPromise;
  assert.equal(gwHttpRes.status, 200);

  const c = getMuseCounters(muse.recipient);
  assert.equal(c.gen_image_count, 2);
  assert.equal(c.gen_video_count, 2);
});

test("4. Chat timeouts (pre-upload with media_types), post-claim cancel, late callbacks, and reset epoch isolation", async () => {
  const { userId } = createUser();
  const { muse, token } = createMuse(userId, "TimeoutChatMuse");

  // 4a. Timeout BEFORE upload after report_progress(media_types=['image','video']) -> +1 image, +1 video
  submitRelayMessageSync(userId, {
    recipient: muse.recipient,
    action: "chat",
    params: { prompt: "Tao anh va video roi treo timeout truoc khi upload" },
  });
  const c1 = await claimNextWork(muse, "chat");
  assert.equal(
    (await postReportProgress(token, { runner_id: "r", stage: "processing", message_id: c1.id, claim_id: c1.claim_id, media_types: ["image", "video"] })).status,
    200,
  );
  db.prepare("UPDATE relay_claim_progress SET at = ? WHERE message_id = ?").run(
    new Date(Date.now() - 400_000).toISOString(),
    c1.id,
  );
  sweepExpiredLeases();

  assert.equal(getMuseCounters(muse.recipient).gen_image_count, 1);
  assert.equal(getMuseCounters(muse.recipient).gen_video_count, 1);

  // Late done after timeout -> 409 and NO extra increment
  const lateImg = saveGatewayFile({
    ownerId: userId, uploaderKind: "muse", recipient: muse.recipient, messageId: c1.id, claimId: c1.claim_id,
    filename: "late.png", mimeType: "image/png", buffer: Buffer.from(`late-${randomUUID()}`),
  });
  const lateDone = await submitResult(muse, {
    message_id: c1.id,
    claim_id: c1.claim_id,
    status: "done",
    output: { text: "Late done", file_paths: [lateImg.gwPath] },
  });
  assert.equal(lateDone.status, 409);
  assert.equal(getMuseCounters(muse.recipient).gen_image_count, 1);
  assert.equal(getMuseCounters(muse.recipient).gen_video_count, 1);

  // 4b. Timeout (+1 image -> 2) followed by late agent_failed -> decrements back to 1
  submitRelayMessageSync(userId, {
    recipient: muse.recipient,
    action: "chat",
    params: { prompt: "Tao anh roi timeout nhung agent bao fail muon" },
  });
  const c2 = await claimNextWork(muse, "chat");
  assert.equal(
    (await postReportProgress(token, { runner_id: "r", stage: "processing", message_id: c2.id, claim_id: c2.claim_id, media_types: ["image"] })).status,
    200,
  );
  assert.equal(
    terminateRelayMessageWithGenerationCounter(db, {
      messageId: c2.id,
      ownerId: userId,
      outcome: "timeout",
      nowIso: new Date().toISOString(),
      clearClaimExpires: true,
    }),
    true,
  );
  assert.equal(getMuseCounters(muse.recipient).gen_image_count, 2);

  const lateFail = await submitResult(muse, {
    message_id: c2.id,
    claim_id: c2.claim_id,
    status: "failed",
    error: "provider_rejected",
  });
  assert.equal(lateFail.status, 409);
  assert.equal(getMuseCounters(muse.recipient).gen_image_count, 1);

  // 4c. Post-claim cancel -> +1 video; pre-claim cancel -> 0
  submitRelayMessageSync(userId, {
    recipient: muse.recipient,
    action: "chat",
    params: { prompt: "Huy sau claim" },
  });
  const c3 = await claimNextWork(muse, "chat");
  assert.equal(
    (await postReportProgress(token, { runner_id: "r", stage: "processing", message_id: c3.id, claim_id: c3.claim_id, media_types: ["video"] })).status,
    200,
  );
  assert.equal(
    terminateRelayMessageWithGenerationCounter(db, {
      messageId: c3.id,
      ownerId: userId,
      outcome: "cancelled",
      nowIso: new Date().toISOString(),
      clearClaimExpires: true,
    }),
    true,
  );
  assert.equal(getMuseCounters(muse.recipient).gen_video_count, 2);

  const preClaimSub = submitRelayMessageSync(userId, {
    recipient: muse.recipient,
    action: "chat",
    params: { prompt: "Huy truoc claim" },
  });
  assert.equal(
    terminateRelayMessageWithGenerationCounter(db, {
      messageId: preClaimSub.body.message_id as string,
      ownerId: userId,
      outcome: "cancelled",
      nowIso: new Date().toISOString(),
    }),
    true,
  );

  // 4d. Reset counters & verify pre-reset timed-out job receiving late fail cannot decrement post-reset 0!
  submitRelayMessageSync(userId, {
    recipient: muse.recipient,
    action: "chat",
    params: { prompt: "Pre-reset timeout then late fail after reset" },
  });
  const c4 = await claimNextWork(muse, "chat");
  assert.equal(
    (await postReportProgress(token, { runner_id: "r", stage: "processing", message_id: c4.id, claim_id: c4.claim_id, media_types: ["image"] })).status,
    200,
  );
  db.prepare("UPDATE relay_claim_progress SET at = ? WHERE message_id = ?").run(
    new Date(Date.now() - 400_000).toISOString(),
    c4.id,
  );
  sweepExpiredLeases();
  assert.equal(getMuseCounters(muse.recipient).gen_image_count, 2);

  const resetRes = resetMuseGenerationCounters(db, { ownerId: userId, recipient: muse.recipient });
  assert.ok(resetRes);
  assert.equal(resetRes.gen_image_count, 0);
  assert.equal(resetRes.gen_video_count, 0);
  assert.equal(resetRes.gen_counter_epoch, 1);

  assert.equal(
    (await submitResult(muse, { message_id: c4.id, claim_id: c4.claim_id, status: "failed", error: "too_late" })).status,
    409,
  );
  assert.equal(getMuseCounters(muse.recipient).gen_image_count, 0);
  assert.equal(getMuseCounters(muse.recipient).gen_video_count, 0);
});

test("5. Child media job deduplication prevents double-counting via parent_message_id and relay_files provenance", async () => {
  const { userId, apiKey } = createUser();
  const { muse: parentMuse, token: parentToken } = createMuse(userId, "ParentMuse");
  const { muse: childMuse } = createMuse(userId, "ChildMuse");

  // 5a. Explicit parent_message_id correlation + mixed direct modality:
  // Parent starts ['image', 'video']; image is delegated to child via Gateway /v1/images/generations
  // with parent_message_id, while video is generated directly by parent.
  submitRelayMessageSync(userId, {
    recipient: parentMuse.recipient,
    action: "chat",
    params: { prompt: "Tao anh qua job con va tu tao video" },
  });
  const pClaim = await claimNextWork(parentMuse, "chat");
  assert.equal(
    (await postReportProgress(parentToken, { runner_id: "r", stage: "processing", message_id: pClaim.id, claim_id: pClaim.claim_id, media_types: ["image", "video"] })).status,
    200,
  );

  // Dispatch child image job via Gateway with parent_message_id
  const gwChildPromise = dispatchHttp("/v1/images/generations", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: `muse/${childMuse.recipient}`,
      prompt: "Anh con",
      parent_message_id: pClaim.id,
    }),
  });
  const childClaim = await claimNextWork(childMuse, "image");

  const childImgFile = saveGatewayFile({
    ownerId: userId, uploaderKind: "muse", recipient: childMuse.recipient, messageId: childClaim.id, claimId: childClaim.claim_id,
    filename: "child-img.png", mimeType: "image/png", buffer: Buffer.from(`child-img-${randomUUID()}`),
  });
  assert.equal(
    (await submitResult(childMuse, { message_id: childClaim.id, claim_id: childClaim.claim_id, status: "done", output: { file_paths: [childImgFile.gwPath] } })).status,
    200,
  );
  const gwChildRes = await gwChildPromise;
  assert.equal(gwChildRes.status, 200);

  // Child completion excludes parent's 'image' row while leaving parent's 'video' active!
  const pAttemptsMid = getAttempts(pClaim.id, pClaim.claim_id);
  assert.equal(pAttemptsMid.find((r) => r.media_type === "image")?.outcome, "excluded");
  assert.equal(pAttemptsMid.find((r) => r.media_type === "video")?.outcome, "claimed");

  const parentVidFile = saveGatewayFile({
    ownerId: userId, uploaderKind: "muse", recipient: parentMuse.recipient, messageId: pClaim.id, claimId: pClaim.claim_id,
    filename: "parent-vid.mp4", mimeType: "video/mp4", buffer: Buffer.from(`parent-vid-${randomUUID()}`),
  });
  assert.equal(
    (await submitResult(parentMuse, { message_id: pClaim.id, claim_id: pClaim.claim_id, status: "done", output: { text: "Xong", file_paths: [parentVidFile.gwPath] } })).status,
    200,
  );

  // ChildMuse: 1 image, 0 video; ParentMuse: 0 image (excluded), 1 video!
  assert.equal(getMuseCounters(childMuse.recipient).gen_image_count, 1);
  assert.equal(getMuseCounters(childMuse.recipient).gen_video_count, 0);
  assert.equal(getMuseCounters(parentMuse.recipient).gen_image_count, 0);
  assert.equal(getMuseCounters(parentMuse.recipient).gen_video_count, 1);

  // 5b. Parent timed out BEFORE child claimed -> child claiming decrements parent's timeout count!
  submitRelayMessageSync(userId, {
    recipient: parentMuse.recipient,
    action: "chat",
    params: { prompt: "Parent timeouts first, child arrives later" },
  });
  const p2Claim = await claimNextWork(parentMuse, "chat");
  assert.equal(
    (await postReportProgress(parentToken, { runner_id: "r", stage: "processing", message_id: p2Claim.id, claim_id: p2Claim.claim_id, media_types: ["video"] })).status,
    200,
  );
  db.prepare("UPDATE relay_claim_progress SET at = ? WHERE message_id = ?").run(
    new Date(Date.now() - 400_000).toISOString(),
    p2Claim.id,
  );
  sweepExpiredLeases();
  assert.equal(getMuseCounters(parentMuse.recipient).gen_video_count, 2);

  submitRelayMessageSync(userId, {
    recipient: childMuse.recipient,
    action: "video",
    params: { prompt: "Child video", parent_message_id: p2Claim.id },
  });
  const c2Claim = await claimNextWork(childMuse, "video");
  const c2Vid = saveGatewayFile({
    ownerId: userId, uploaderKind: "muse", recipient: childMuse.recipient, messageId: c2Claim.id, claimId: c2Claim.claim_id,
    filename: "c2.mp4", mimeType: "video/mp4", buffer: Buffer.from(`c2-${randomUUID()}`),
  });
  assert.equal(
    (await submitResult(childMuse, { message_id: c2Claim.id, claim_id: c2Claim.claim_id, status: "done", output: { file_paths: [c2Vid.gwPath] } })).status,
    200,
  );
  assert.equal(getMuseCounters(childMuse.recipient).gen_video_count, 1);
  assert.equal(getMuseCounters(parentMuse.recipient).gen_video_count, 1);

  // 5c. Shared output file provenance WITHOUT parent_message_id (parent re-uploads child's output bytes during claim)
  submitRelayMessageSync(userId, {
    recipient: parentMuse.recipient,
    action: "chat",
    params: { prompt: "Parent forwards child image bytes without parent_message_id" },
  });
  const p3Claim = await claimNextWork(parentMuse, "chat");
  assert.equal(
    (await postReportProgress(parentToken, { runner_id: "r", stage: "processing", message_id: p3Claim.id, claim_id: p3Claim.claim_id, media_types: ["image"] })).status,
    200,
  );

  // Child image runs during p3Claim's window
  submitRelayMessageSync(userId, {
    recipient: childMuse.recipient,
    action: "image",
    params: { prompt: "Child image without explicit parent_message_id" },
  });
  const c3Claim = await claimNextWork(childMuse, "image");
  const sharedBytes = Buffer.from(`shared-child-bytes-${randomUUID()}`);
  const c3File = saveGatewayFile({
    ownerId: userId, uploaderKind: "muse", recipient: childMuse.recipient, messageId: c3Claim.id, claimId: c3Claim.claim_id,
    filename: "c3.png", mimeType: "image/png", buffer: sharedBytes,
  });
  assert.equal(
    (await submitResult(childMuse, { message_id: c3Claim.id, claim_id: c3Claim.claim_id, status: "done", output: { file_paths: [c3File.gwPath] } })).status,
    200,
  );

  // Parent re-uploads identical bytes -> saveGatewayFile deduplicates to c3File (origin = c3Claim.id),
  // adding relay_file_claims for (p3Claim.id, p3Claim.claim_id). Provenance excludes Parent's image count!
  const p3Reupload = saveGatewayFile({
    ownerId: userId, uploaderKind: "muse", recipient: parentMuse.recipient, messageId: p3Claim.id, claimId: p3Claim.claim_id,
    filename: "forwarded.png", mimeType: "image/png", buffer: sharedBytes,
  });
  assert.equal(p3Reupload.deduplicated, true);
  assert.equal(
    (await submitResult(parentMuse, { message_id: p3Claim.id, claim_id: p3Claim.claim_id, status: "done", output: { text: "Day ne", file_paths: [p3Reupload.gwPath] } })).status,
    200,
  );
  assert.equal(getMuseCounters(childMuse.recipient).gen_image_count, 2);
  assert.equal(getMuseCounters(parentMuse.recipient).gen_image_count, 0);
});

test("6. Tightened parent correlation: pending/failed children, old claim retries, and parent_claim_id scope", async () => {
  const { userId, apiKey } = createUser();
  const { muse: parentMuse, token: parentToken } = createMuse(userId, "ParentCorrMuse");
  const { muse: childMuse } = createMuse(userId, "ChildCorrMuse");

  // Validation: parent_claim_id without parent_message_id -> 400
  const missingParentRes = await dispatchHttp("/v1/images/generations", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ model: `muse/${childMuse.recipient}`, prompt: "bad", parent_claim_id: randomUUID() }),
  });
  assert.equal(missingParentRes.status, 400);
  assert.equal((await missingParentRes.json()).error.code, "invalid_parent_claim_id");

  // 6a. Unclaimed 'pending' child + 'agent_failed' child must NOT exclude parent's genuine generation
  submitRelayMessageSync(userId, {
    recipient: parentMuse.recipient,
    action: "chat",
    params: { prompt: "Parent creates real image despite failed/pending children" },
  });
  const p1 = await claimNextWork(parentMuse, "chat");
  assert.equal(
    (await postReportProgress(parentToken, { runner_id: "r", stage: "processing", message_id: p1.id, claim_id: p1.claim_id, media_types: ["image"] })).status,
    200,
  );
  // Stale unclaimed pending child
  const cPendingSub = submitRelayMessageSync(userId, {
    recipient: childMuse.recipient,
    action: "image",
    params: { prompt: "Never claimed child", parent_message_id: p1.id, parent_claim_id: p1.claim_id },
  });
  const cPendingId = cPendingSub.body.message_id as string;
  // Agent-failed child
  submitRelayMessageSync(userId, {
    recipient: childMuse.recipient,
    action: "image",
    params: { prompt: "Failed child", parent_message_id: p1.id, parent_claim_id: p1.claim_id },
  });
  const cFail = await claimNextWork(childMuse, "image");
  assert.equal(
    (await submitResult(childMuse, { message_id: cFail.id, claim_id: cFail.claim_id, status: "failed", error: "provider_err" })).status,
    200,
  );

  // Now parent submits real generated image -> MUST count +1 for parent despite pending & agent_failed children!
  const p1File = saveGatewayFile({
    ownerId: userId, uploaderKind: "muse", recipient: parentMuse.recipient, messageId: p1.id, claimId: p1.claim_id,
    filename: "p1-own.png", mimeType: "image/png", buffer: Buffer.from(`p1-own-${randomUUID()}`),
  });
  assert.equal(
    (await submitResult(parentMuse, { message_id: p1.id, claim_id: p1.claim_id, status: "done", output: { text: "Done", file_paths: [p1File.gwPath] } })).status,
    200,
  );
  assert.equal(getMuseCounters(childMuse.recipient).gen_image_count, 0);
  assert.equal(getMuseCounters(parentMuse.recipient).gen_image_count, 1);

  // Clean up remaining unclaimed child from 6a (also proves unclaimed cancel = 0) before 6b FIFO queue!
  const leftoverChildId = cFail.id === cPendingId
    ? (db.prepare("SELECT id FROM relay_messages WHERE owner_id = ? AND status = 'pending' AND action = 'image' LIMIT 1").get(userId) as { id: string }).id
    : cPendingId;
  terminateRelayMessageWithGenerationCounter(db, {
    messageId: leftoverChildId,
    ownerId: userId,
    outcome: "cancelled",
    nowIso: new Date().toISOString(),
  });

  // 6b. Old child from claim_1 must NOT exclude a new retry claim_2 on the same parent message!
  submitRelayMessageSync(userId, {
    recipient: parentMuse.recipient,
    action: "chat",
    params: { prompt: "Retry claim_2 after claim_1 had child_1" },
  });
  const pRetry1 = await claimNextWork(parentMuse, "chat");
  assert.equal(
    (await postReportProgress(parentToken, { runner_id: "r", stage: "processing", message_id: pRetry1.id, claim_id: pRetry1.claim_id, media_types: ["image"] })).status,
    200,
  );
  submitRelayMessageSync(userId, {
    recipient: childMuse.recipient,
    action: "image",
    params: { prompt: "Child from claim_1", parent_message_id: pRetry1.id },
  });
  const cOld = await claimNextWork(childMuse, "image");
  const cOldFile = saveGatewayFile({
    ownerId: userId, uploaderKind: "muse", recipient: childMuse.recipient, messageId: cOld.id, claimId: cOld.claim_id,
    filename: "cold.png", mimeType: "image/png", buffer: Buffer.from(`cold-${randomUUID()}`),
  });
  assert.equal(
    (await submitResult(childMuse, { message_id: cOld.id, claim_id: cOld.claim_id, status: "done", output: { file_paths: [cOldFile.gwPath] } })).status,
    200,
  );
  assert.equal(getAttempts(pRetry1.id, pRetry1.claim_id)[0]?.outcome, "excluded");

  // Requeue pRetry1 to simulate stale watcher recovery -> claim_2 starts AFTER child_1.created_at
  db.prepare(
    "UPDATE relay_claim_progress SET at = ? WHERE message_id = ?",
  ).run(new Date(Date.now() - 400_000).toISOString(), pRetry1.id);
  sweepExpiredLeases();

  // Make claim_2 strictly newer than cOld's created_at (backdate cOld & pRetry1 claim_1 5s so clock comparison is deterministic)
  db.prepare("UPDATE relay_messages SET created_at = ? WHERE id = ?").run(
    new Date(Date.now() - 5_000).toISOString(),
    cOld.id,
  );
  const pRetry2 = await claimNextWork(parentMuse, "chat");
  assert.equal(pRetry2.id, pRetry1.id);
  assert.notEqual(pRetry2.claim_id, pRetry1.claim_id);
  assert.equal(
    (await postReportProgress(parentToken, { runner_id: "r", stage: "processing", message_id: pRetry2.id, claim_id: pRetry2.claim_id, media_types: ["image"] })).status,
    200,
  );
  assert.equal(getAttempts(pRetry2.id, pRetry2.claim_id)[0]?.outcome, "claimed");
  const pRetry2File = saveGatewayFile({
    ownerId: userId, uploaderKind: "muse", recipient: parentMuse.recipient, messageId: pRetry2.id, claimId: pRetry2.claim_id,
    filename: "pRetry2.png", mimeType: "image/png", buffer: Buffer.from(`retry2-${randomUUID()}`),
  });
  assert.equal(
    (await submitResult(parentMuse, { message_id: pRetry2.id, claim_id: pRetry2.claim_id, status: "done", output: { text: "Recovered own gen", file_paths: [pRetry2File.gwPath] } })).status,
    200,
  );
  // ParentMuse now has 2 images (p1 + pRetry2); ChildMuse has 1 (cOld)!
  assert.equal(getMuseCounters(parentMuse.recipient).gen_image_count, 2);
  assert.equal(getMuseCounters(childMuse.recipient).gen_image_count, 1);

  // 6c. Explicit parent_claim_id scopes strictly to the named claim (mismatched parent_claim_id does NOT exclude)
  submitRelayMessageSync(userId, {
    recipient: parentMuse.recipient,
    action: "chat",
    params: { prompt: "Scoped by parent_claim_id" },
  });
  const pScoped = await claimNextWork(parentMuse, "chat");
  assert.equal(
    (await postReportProgress(parentToken, { runner_id: "r", stage: "processing", message_id: pScoped.id, claim_id: pScoped.claim_id, media_types: ["video"] })).status,
    200,
  );
  submitRelayMessageSync(userId, {
    recipient: childMuse.recipient,
    action: "video",
    params: { prompt: "Wrong claim ref", parent_message_id: pScoped.id, parent_claim_id: randomUUID() },
  });
  const cWrongClaim = await claimNextWork(childMuse, "video");
  const cWrongVid = saveGatewayFile({
    ownerId: userId, uploaderKind: "muse", recipient: childMuse.recipient, messageId: cWrongClaim.id, claimId: cWrongClaim.claim_id,
    filename: "cwrong.mp4", mimeType: "video/mp4", buffer: Buffer.from(`cw-${randomUUID()}`),
  });
  assert.equal(
    (await submitResult(childMuse, { message_id: cWrongClaim.id, claim_id: cWrongClaim.claim_id, status: "done", output: { file_paths: [cWrongVid.gwPath] } })).status,
    200,
  );
  // Wrong parent_claim_id left pScoped active!
  assert.equal(getAttempts(pScoped.id, pScoped.claim_id)[0]?.outcome, "claimed");

  // Now matching parent_claim_id excludes pScoped
  submitRelayMessageSync(userId, {
    recipient: childMuse.recipient,
    action: "video",
    params: { prompt: "Exact claim ref", parent_message_id: pScoped.id, parent_claim_id: pScoped.claim_id },
  });
  const cExactClaim = await claimNextWork(childMuse, "video");
  const cExactVid = saveGatewayFile({
    ownerId: userId, uploaderKind: "muse", recipient: childMuse.recipient, messageId: cExactClaim.id, claimId: cExactClaim.claim_id,
    filename: "cexact.mp4", mimeType: "video/mp4", buffer: Buffer.from(`cx-${randomUUID()}`),
  });
  assert.equal(
    (await submitResult(childMuse, { message_id: cExactClaim.id, claim_id: cExactClaim.claim_id, status: "done", output: { file_paths: [cExactVid.gwPath] } })).status,
    200,
  );
  assert.equal(getAttempts(pScoped.id, pScoped.claim_id)[0]?.outcome, "excluded");
  assert.equal(getMuseCounters(parentMuse.recipient).gen_video_count, 0);
  assert.equal(getMuseCounters(childMuse.recipient).gen_video_count, 2);
});
