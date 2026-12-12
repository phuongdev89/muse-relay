import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-dispatch-policy-"));
process.env.RELAY_DB_PATH = path.join(tmpDir, "test-relay.db");

const { db } = await import("../src/db.js");
const { getAgentLatestSpeedMap, sortByDispatchPolicy } = await import("../src/productionQuota.js");
const { reserveMuseRoundRobinTx } = await import("../src/tools.js");

test.after(() => {
  try {
    db.close();
  } catch {
    // Ignore close errors during test teardown.
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("priority 1 (freeQuotaPercent) beats secondary mechanisms (unusedInRound, rejections, rrOffset)", () => {
  const ranked = sortByDispatchPolicy([
    {
      item: "low-quota-unused",
      freeQuotaPercent: 40,
      nonGmailEmail: true,
      unusedInRound: true,
      rejections: 0,
      rrOffset: 0,
      additionalTokens: 9999,
      latestSpeedMs: 100,
      latestQaScore: 10,
      randomOrder: 0.1,
    },
    {
      item: "high-quota-used",
      freeQuotaPercent: 80,
      nonGmailEmail: false,
      unusedInRound: false,
      rejections: 3,
      rrOffset: 2,
      additionalTokens: 0,
      latestSpeedMs: 5000,
      latestQaScore: 1,
      randomOrder: 0.9,
    },
  ]);
  assert.equal(ranked[0]?.item, "high-quota-used");
});

test("priority 2 (nonGmailEmail) beats secondary mechanisms when freeQuotaPercent is equal", () => {
  const ranked = sortByDispatchPolicy([
    {
      item: "gmail-unused",
      freeQuotaPercent: 75,
      nonGmailEmail: false,
      unusedInRound: true,
      rejections: 0,
      rrOffset: 0,
      additionalTokens: 9999,
      latestSpeedMs: 100,
      latestQaScore: 10,
      randomOrder: 0.1,
    },
    {
      item: "custom-domain-used",
      freeQuotaPercent: 75,
      nonGmailEmail: true,
      unusedInRound: false,
      rejections: 2,
      rrOffset: 1,
      additionalTokens: 0,
      latestSpeedMs: 5000,
      latestQaScore: 1,
      randomOrder: 0.9,
    },
  ]);
  assert.equal(ranked[0]?.item, "custom-domain-used");
});

test("secondary mechanisms apply after priorities 1-2 and before priority 3 (additionalTokens)", () => {
  const ranked = sortByDispatchPolicy([
    {
      item: "used-more-tokens",
      freeQuotaPercent: 75,
      nonGmailEmail: true,
      unusedInRound: false,
      rejections: 0,
      rrOffset: 0,
      additionalTokens: 5000,
      latestSpeedMs: 100,
      latestQaScore: 10,
      randomOrder: 0.1,
    },
    {
      item: "unused-fewer-tokens",
      freeQuotaPercent: 75,
      nonGmailEmail: true,
      unusedInRound: true,
      rejections: 0,
      rrOffset: 1,
      additionalTokens: 100,
      latestSpeedMs: 5000,
      latestQaScore: 1,
      randomOrder: 0.9,
    },
  ]);
  assert.equal(ranked[0]?.item, "unused-fewer-tokens");
});

test("priorities 3-5 (additionalTokens -> latestSpeedMs -> latestQaScore) apply in order", () => {
  const ranked = sortByDispatchPolicy([
    {
      item: "slower",
      freeQuotaPercent: 50,
      nonGmailEmail: true,
      unusedInRound: true,
      rejections: 0,
      rrOffset: 0,
      additionalTokens: 1000,
      latestSpeedMs: 3000,
      latestQaScore: 10,
      randomOrder: 0.1,
    },
    {
      item: "faster",
      freeQuotaPercent: 50,
      nonGmailEmail: true,
      unusedInRound: true,
      rejections: 0,
      rrOffset: 0,
      additionalTokens: 1000,
      latestSpeedMs: 1000,
      latestQaScore: 5,
      randomOrder: 0.9,
    },
  ]);
  assert.equal(ranked[0]?.item, "faster");
});

test("reserveMuseRoundRobinTx ranks all eligible Muses per slot without pre-filtering already-used agents", () => {
  const ownerId = `owner_${randomUUID()}`;
  const projectId = `proj_${randomUUID()}`;
  const now = new Date().toISOString();

  db.prepare(
    `INSERT INTO relay_tool_projects (id, owner_id, tool_id, name, openai_agent_id, muse_recipients_json, state_json, rr_cursors_json, created_at, updated_at)
     VALUES (?, ?, 'cinemaflow', 'Shack Corner Test', 'agent_test', '[]', '{}', '{"image":8,"video":0}', ?, ?)`,
  ).run(projectId, ownerId, now, now);

  const insertMsg = db.prepare(
    `INSERT INTO relay_messages (id, owner_id, recipient, action, params, nonce, signature, expires_at, expires_at_unix, status, claimed_at, created_at, completed_at)
     VALUES (?, ?, ?, ?, ?, ?, 'sig', '2099-01-01T00:00:00.000Z', 4102444800, 'done', ?, ?, ?)`,
  );
  const insertRes = db.prepare(
    `INSERT INTO relay_results (message_id, owner_id, status, output, created_at)
     VALUES (?, ?, 'done', ?, ?)`,
  );

  const specs = [
    { name: "low", email: "low@monteam.net", free: 17, add: "1B", speedSec: 100 },
    { name: "m9", email: "m9@monteam.net", free: 27, add: "1B", speedSec: 110 },
    { name: "m8", email: "m8@monteam.net", free: 31, add: "1B", speedSec: 269 },
    { name: "m7", email: "m7@gmail.com", free: 34, add: "18B", speedSec: null },
    { name: "m6", email: "m6@gmail.com", free: 58, add: "3B", speedSec: 120 },
    { name: "m5", email: "m5@monteam.net", free: 76, add: "1B", speedSec: null },
    { name: "m4", email: "m4@gmail.com", free: 86, add: "3.8B", speedSec: 346 },
    { name: "m3", email: "m3@monteam.net", free: 91, add: "1B", speedSec: null },
    { name: "billy", email: "billy@monteam.net", free: 92, add: "1B", speedSec: 64 },
    { name: "brandon", email: "brandon@monteam.net", free: 92, add: "1B", speedSec: 200 },
  ];

  const capable = specs.map((s) => {
    const rec = randomUUID().toLowerCase();
    const uId = `usage_${randomUUID()}`;
    insertMsg.run(uId, ownerId, rec, "command", '{"command":"usage"}', randomUUID(), now, now, now);
    insertRes.run(
      uId,
      ownerId,
      JSON.stringify({
        text: JSON.stringify({
          weekly_remaining_percent: s.free,
          additional_tokens_remaining: s.add,
        }),
      }),
      now,
    );
    if (s.speedSec !== null) {
      const t0 = new Date("2026-12-11T01:00:00.000Z").toISOString();
      const t1 = new Date(Date.parse(t0) + s.speedSec * 1000).toISOString();
      insertMsg.run(`spd_${randomUUID()}`, ownerId, rec, "image", "{}", randomUUID(), t0, t0, t1);
    }
    return { recipient: rec, name: s.name, email_owner: s.email, last_qa_score: null };
  }) as Parameters<typeof reserveMuseRoundRobinTx>[3];

  const batch = reserveMuseRoundRobinTx(projectId, ownerId, "image", capable, 9);
  assert.ok(batch);
  const names = batch.map((m) => m.name);
  // billy & brandon share 92% + non-gmail (> m3's 91%), so they win all 9 slots; unusedInRound alternates them first
  assert.equal(names.length, 9);
  assert.equal(names[0], "billy");
  assert.equal(names[1], "brandon");
  assert.ok(names.every((n) => n === "billy" || n === "brandon"));

  db.prepare("DELETE FROM relay_results WHERE owner_id = ?").run(ownerId);
  db.prepare("DELETE FROM relay_messages WHERE owner_id = ?").run(ownerId);
  db.prepare("DELETE FROM relay_tool_projects WHERE id = ?").run(projectId);
});

test("reserveMuseRoundRobinTx enforces priority 1-2, prefers idle Muses, wraps only after full round, and uses real latestSpeedMs", () => {
  const ownerId = `owner_${randomUUID()}`;
  const projectId = `proj_${randomUUID()}`;
  const now = new Date().toISOString();

  db.prepare(
    `INSERT INTO relay_tool_projects (id, owner_id, tool_id, name, openai_agent_id, muse_recipients_json, state_json, rr_cursors_json, created_at, updated_at)
     VALUES (?, ?, 'cinemaflow', 'Dispatch Test', 'agent_test', '[]', '{}', '{"image":0,"video":0}', ?, ?)`,
  ).run(projectId, ownerId, now, now);

  const insertMsg = db.prepare(
    `INSERT INTO relay_messages (id, owner_id, recipient, action, params, nonce, signature, expires_at, expires_at_unix, status, claimed_at, created_at, completed_at)
     VALUES (?, ?, ?, ?, ?, ?, 'sig', '2099-01-01T00:00:00.000Z', 4102444800, ?, ?, ?, ?)`,
  );
  const insertRes = db.prepare(
    `INSERT INTO relay_results (message_id, owner_id, status, output, created_at)
     VALUES (?, ?, 'done', ?, ?)`,
  );

  const museA = randomUUID().toLowerCase();
  const museB = randomUUID().toLowerCase();

  // Muse A: 90% free quota, gmail.com
  // Muse B: 40% free quota, custom.io
  const msgA = `msg_${randomUUID()}`;
  insertMsg.run(msgA, ownerId, museA, "command", '{"command":"usage"}', randomUUID(), "done", now, now, now);
  insertRes.run(msgA, ownerId, JSON.stringify({ text: '<<<STATUS>>>{"weekly_remaining_percent":90,"additional_tokens_remaining":"100"}<<<END_STATUS>>>' }), now);

  const msgB = `msg_${randomUUID()}`;
  insertMsg.run(msgB, ownerId, museB, "command", '{"command":"usage"}', randomUUID(), "done", now, now, now);
  insertRes.run(msgB, ownerId, JSON.stringify({ text: '<<<STATUS>>>{"weekly_remaining_percent":40,"additional_tokens_remaining":"5000"}<<<END_STATUS>>>' }), now);

  const capable = [
    { recipient: museB, email_owner: "b@custom.io", last_qa_score: 10 },
    { recipient: museA, email_owner: "a@gmail.com", last_qa_score: 5 },
  ] as Parameters<typeof reserveMuseRoundRobinTx>[3];

  // Concurrent batch of 2: museA (90% > 40%) wins both slots even though already used in the same batch
  const batch1 = reserveMuseRoundRobinTx(projectId, ownerId, "image", capable, 2);
  assert.deepEqual(
    batch1?.map((m) => m.recipient),
    [museA, museA],
  );

  // Sequential single-slot dispatches when both are idle still honor priority 1 (museA)
  const seq1 = reserveMuseRoundRobinTx(projectId, ownerId, "image", capable, 1);
  const seq2 = reserveMuseRoundRobinTx(projectId, ownerId, "image", capable, 1);
  assert.deepEqual(seq1?.map((m) => m.recipient), [museA]);
  assert.deepEqual(seq2?.map((m) => m.recipient), [museA]);

  // Batch larger than pool (count=4): already-used museA still wins all 4 slots due to Priority 1 (90% > 40%)
  const batchWrap = reserveMuseRoundRobinTx(projectId, ownerId, "image", capable, 4);
  assert.deepEqual(
    batchWrap?.map((m) => m.recipient),
    [museA, museA, museA, museA],
  );

  // Active processing image job on museA does NOT override Priority 1 (90% > 40%), so museA still wins
  const activeImgId = `busy_${randomUUID()}`;
  const pendingCmdId = `cmd_${randomUUID()}`;
  insertMsg.run(activeImgId, ownerId, museA, "image", "{}", randomUUID(), "processing", now, now, null);
  insertMsg.run(pendingCmdId, ownerId, museB, "command", '{"command":"usage"}', randomUUID(), "pending", null, now, null);

  const whileBusyDiffQuota = reserveMuseRoundRobinTx(projectId, ownerId, "image", capable, 1);
  assert.deepEqual(whileBusyDiffQuota?.map((m) => m.recipient), [museA]);

  // When Priority 1 (90% == 90%) and Priority 2 (non-gmail == non-gmail) are tied, idle museB beats busy museA
  const tiedCapable = [
    { recipient: museB, email_owner: "b@custom.io", last_qa_score: 10 },
    { recipient: museA, email_owner: "a@custom.io", last_qa_score: 5 },
  ] as Parameters<typeof reserveMuseRoundRobinTx>[3];
  db.prepare("DELETE FROM relay_results WHERE message_id = ?").run(msgB);
  insertRes.run(msgB, ownerId, JSON.stringify({ text: '<<<STATUS>>>{"weekly_remaining_percent":90,"additional_tokens_remaining":"5000"}<<<END_STATUS>>>' }), now);

  const whileBusyTied = reserveMuseRoundRobinTx(projectId, ownerId, "image", tiedCapable, 1);
  assert.deepEqual(whileBusyTied?.map((m) => m.recipient), [museB]);

  db.prepare("DELETE FROM relay_messages WHERE id IN (?, ?)").run(activeImgId, pendingCmdId);

  // Equal quota (90% == 90%), non-gmail (museB) vs gmail (museA): already-used museB wins all 3 slots in batch
  const nonGmailVsGmail = [
    { recipient: museA, email_owner: "a@gmail.com", last_qa_score: 10 },
    { recipient: museB, email_owner: "b@custom.io", last_qa_score: 5 },
  ] as Parameters<typeof reserveMuseRoundRobinTx>[3];
  const batchNonGmail = reserveMuseRoundRobinTx(projectId, ownerId, "image", nonGmailVsGmail, 3);
  assert.deepEqual(
    batchNonGmail?.map((m) => m.recipient),
    [museB, museB, museB],
  );

  // Equal quota (90% == 90%) and equal non-gmail: unusedInRound distributes across both Muses in batch
  const batchTiedAll = reserveMuseRoundRobinTx(projectId, ownerId, "image", tiedCapable, 4);
  assert.equal(batchTiedAll?.length, 4);
  assert.equal(batchTiedAll?.filter((m) => m.recipient === museA).length, 2);
  assert.equal(batchTiedAll?.filter((m) => m.recipient === museB).length, 2);

  // Real latestSpeedMs from relay_messages
  const t0 = new Date("2026-12-11T01:00:00.000Z").toISOString();
  const tFast = new Date("2026-12-11T01:00:01.000Z").toISOString();
  const tSlow = new Date("2026-12-11T01:00:10.000Z").toISOString();
  insertMsg.run(`spd_a_${randomUUID()}`, ownerId, museA, "image", "{}", randomUUID(), "done", t0, t0, tSlow);
  insertMsg.run(`spd_b_${randomUUID()}`, ownerId, museB, "image", "{}", randomUUID(), "done", t0, t0, tFast);

  const speedMap = getAgentLatestSpeedMap(ownerId, "image");
  assert.equal(speedMap.get(museB), 1000);
  assert.equal(speedMap.get(museA), 10000);

  // Cleanup
  db.prepare("DELETE FROM relay_results WHERE owner_id = ?").run(ownerId);
  db.prepare("DELETE FROM relay_messages WHERE owner_id = ?").run(ownerId);
  db.prepare("DELETE FROM relay_tool_projects WHERE id = ?").run(projectId);
});
