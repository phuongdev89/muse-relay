import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-onboarding-usage-"));
const expectedDbPath = path.join(tmpDir, "relay.db");
process.env.RELAY_DB_PATH = expectedDbPath;

const { db, dbPath } = await import("../src/db.js");
const { ensureInitialUsageRequest, recordClaimHeartbeat, resolveMuse } = await import(
  "../src/relay/queue.js"
);

test.after(() => {
  try {
    db.close();
  } catch {
    // ignore
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("uses isolated temporary DB path", () => {
  assert.equal(dbPath, expectedDbPath);
});

test("ensureInitialUsageRequest sends /usage once and deduplicates concurrent/reconnect calls", async () => {
  const ownerId = `owner_${randomUUID()}`;
  const recipient = randomUUID().toLowerCase();

  const results = await Promise.all([
    Promise.resolve().then(() => ensureInitialUsageRequest({ ownerId, recipient })),
    Promise.resolve().then(() => ensureInitialUsageRequest({ ownerId, recipient })),
  ]);
  assert.equal(results.filter(Boolean).length, 1);

  const rows = db
    .prepare(
      `SELECT id FROM relay_messages
       WHERE owner_id = ? AND LOWER(recipient) = ? AND action = 'command' AND json_extract(params, '$.command') = 'usage'`,
    )
    .all(ownerId, recipient);
  assert.equal(rows.length, 1);
});

test("ensureInitialUsageRequest does not re-request when old usage record already exists in DB", () => {
  const ownerId = `owner_${randomUUID()}`;
  const recipient = randomUUID().toLowerCase();
  const oldDate = "2026-01-01T00:00:00.000Z";

  db.prepare(
    `INSERT INTO relay_messages (id, owner_id, recipient, action, params, nonce, signature, expires_at, expires_at_unix, status, created_at)
     VALUES (?, ?, ?, 'command', '{"command":"usage","prompt":"/usage"}', ?, 'sig', '2099-01-01T00:00:00.000Z', 4102444800, 'done', ?)`,
  ).run(`msg_${randomUUID()}`, ownerId, recipient, randomUUID(), oldDate);

  const sent = ensureInitialUsageRequest({ ownerId, recipient });
  assert.equal(sent, false);

  const rows = db
    .prepare(
      `SELECT id FROM relay_messages
       WHERE owner_id = ? AND LOWER(recipient) = ? AND action = 'command' AND json_extract(params, '$.command') = 'usage'`,
    )
    .all(ownerId, recipient);
  assert.equal(rows.length, 1);
});

test("ensureInitialUsageRequest retries cleanly after an insert failure and creates only one request", () => {
  const ownerId = `owner_${randomUUID()}`;
  const recipient = randomUUID().toLowerCase();

  db.exec(`
    CREATE TRIGGER block_usage_insert_once
    BEFORE INSERT ON relay_messages
    BEGIN
      SELECT RAISE(ABORT, 'simulated insert failure');
    END;
  `);

  const firstAttempt = ensureInitialUsageRequest({ ownerId, recipient });
  assert.equal(firstAttempt, false);

  db.exec("DROP TRIGGER block_usage_insert_once;");

  const retryAttempt = ensureInitialUsageRequest({ ownerId, recipient });
  assert.equal(retryAttempt, true);

  const rows = db
    .prepare(
      `SELECT id FROM relay_messages
       WHERE owner_id = ? AND LOWER(recipient) = ? AND action = 'command' AND json_extract(params, '$.command') = 'usage'`,
    )
    .all(ownerId, recipient);
  assert.equal(rows.length, 1);
});

test("valid token auth triggers initial /usage on heartbeat; invalid token creates no request", () => {
  const ownerId = `owner_${randomUUID()}`;
  const museId = randomUUID();
  const recipient = randomUUID().toLowerCase();
  const rawToken = `tok_${randomUUID()}`;
  const tokenHash = createHash("sha256").update(rawToken).digest("hex");
  const now = new Date().toISOString();

  db.prepare(
    `INSERT INTO relay_muses (id, owner_id, recipient, name, token_hash, setup_done, last_claim_at, created_at)
     VALUES (?, ?, ?, 'AuthAgent', ?, 0, NULL, ?)`,
  ).run(museId, ownerId, recipient, tokenHash, now);

  // Invalid token must not resolve muse or create /usage
  const badMuse = resolveMuse("wrong-token");
  assert.equal(badMuse, null);
  assert.equal(
    (
      db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM relay_messages WHERE owner_id = ? AND action = 'command' AND json_extract(params, '$.command') = 'usage'`,
        )
        .get(ownerId) as { cnt: number }
    ).cnt,
    0,
  );

  // Valid token resolves muse and first heartbeat triggers exactly 1 /usage
  const validMuse = resolveMuse(rawToken);
  assert.ok(validMuse);
  recordClaimHeartbeat(validMuse, null, null, true);

  const rows = db
    .prepare(
      `SELECT id FROM relay_messages
       WHERE owner_id = ? AND LOWER(recipient) = ? AND action = 'command' AND json_extract(params, '$.command') = 'usage'`,
    )
    .all(ownerId, recipient);
  assert.equal(rows.length, 1);
});
