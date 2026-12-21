import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-dispatch-policy-"));
process.env.RELAY_ENABLE_LEGACY_HELPER = "true";
process.env.RELAY_DB_PATH = path.join(tmpDir, "test-relay.db");
process.env.RELAY_SIGNING_SECRET = "dispatch-policy-test-secret";

const { db } = await import("../src/db.js");
const {
  clearInFlightDispatchReservationsForTest,
  clearWorkerCooldownsForTest,
  DISPATCH_SOFT_CAP_TASKS_PER_AGENT,
  getActiveProductionLoadMap,
  getAgentLatestSpeedMap,
  isWorkerInCooldown,
  MAX_ACTIVE_TASKS_PER_AGENT,
  reserveInFlightDispatchSlots,
  sortByDispatchPolicy,
} = await import("../src/productionQuota.js");
const { claimMessage, resolveMuse, submitResult, sweepExpiredLeases } = await import("../src/relay/queue.js");
const { sha256Hex } = await import("../src/relay/crypto.js");
const {
  configureCinemaManager,
  cinemaManagerInfo,
  runCinemaManager,
  selectNextFreeAgent,
  stopCinemaManagers,
  waitForIdleCinemaManagersForTest,
} = await import("../src/cinemaManager.js");
const { mountTools, reserveMuseRoundRobinTx } = await import("../src/tools.js");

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

test("reserveMuseRoundRobinTx spreads multi-candidate jobs across distinct workers first (P1->P2 within group) while 1-candidate calls follow strict P1->P2", () => {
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
  // Multi-candidate job (count=9): Group 1 selects all 9 highest-ranked unused-in-job workers first, ordered by P1 -> P2
  assert.equal(names.length, 9);
  assert.deepEqual(names, ["billy", "brandon", "m3", "m4", "m5", "m6", "m7", "m8", "m9"]);

  // Separate 1-candidate dispatches keep baseline strict P1 -> P2 ordering (billy x3, brandon x3, m3 x3)
  const insertActiveMsg = db.prepare(
    `INSERT INTO relay_messages (id, owner_id, recipient, action, params, nonce, signature, expires_at, expires_at_unix, status, claimed_at, created_at)
     VALUES (?, ?, ?, 'image', '{}', ?, 'sig', '2099-01-01T00:00:00.000Z', 4102444800, 'processing', ?, ?)`,
  );
  const singlePicks: string[] = [];
  for (let i = 0; i < 9; i++) {
    const one = reserveMuseRoundRobinTx(projectId, ownerId, "image", capable, 1);
    assert.equal(one?.length, 1);
    singlePicks.push(one![0]!.name);
    insertActiveMsg.run(`active_${i}_${randomUUID()}`, ownerId, one![0]!.recipient, randomUUID(), now, now);
  }
  assert.equal(singlePicks.filter((n) => n === "billy").length, 3);
  assert.equal(singlePicks.filter((n) => n === "brandon").length, 3);
  assert.equal(singlePicks.filter((n) => n === "m3").length, 3);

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

  // Multi-candidate batch of 2: Group 1 picks museA (90%) for slot 0, then unused museB (40%) for slot 1
  const batch1 = reserveMuseRoundRobinTx(projectId, ownerId, "image", capable, 2);
  assert.deepEqual(
    batch1?.map((m) => m.recipient),
    [museA, museB],
  );

  // Sequential single-slot dispatches when both are idle still honor priority 1 (museA)
  const seq1 = reserveMuseRoundRobinTx(projectId, ownerId, "image", capable, 1);
  const seq2 = reserveMuseRoundRobinTx(projectId, ownerId, "image", capable, 1);
  assert.deepEqual(seq1?.map((m) => m.recipient), [museA]);
  assert.deepEqual(seq2?.map((m) => m.recipient), [museA]);

  // Multi-candidate batch larger than worker count (count=4 on 2 workers): Group 1 picks [museA, museB],
  // then Group 2 repeats highest-P1 worker museA up to system cap (3), leaving slot 3 for museB?
  // Wait: museA has 1 load after slot 0, so Group 2 picks museA at slot 2 (load=2) and museA at slot 3 (load=3).
  const batchWrap = reserveMuseRoundRobinTx(projectId, ownerId, "image", capable, 4);
  assert.deepEqual(
    batchWrap?.map((m) => m.recipient),
    [museA, museB, museA, museA],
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

  // Equal quota (90% == 90%), non-gmail (museB) vs gmail (museA):
  // Multi-candidate batch of 3 picks P2 museB first, unused museA second, then Group 2 repeats P2 museB;
  // single-candidate dispatches keep picking non-gmail museB strictly.
  const nonGmailVsGmail = [
    { recipient: museA, email_owner: "a@gmail.com", last_qa_score: 10 },
    { recipient: museB, email_owner: "b@custom.io", last_qa_score: 5 },
  ] as Parameters<typeof reserveMuseRoundRobinTx>[3];
  const batchNonGmail = reserveMuseRoundRobinTx(projectId, ownerId, "image", nonGmailVsGmail, 3);
  assert.deepEqual(
    batchNonGmail?.map((m) => m.recipient),
    [museB, museA, museB],
  );
  const singleNonGmail1 = reserveMuseRoundRobinTx(projectId, ownerId, "image", nonGmailVsGmail, 1);
  const singleNonGmail2 = reserveMuseRoundRobinTx(projectId, ownerId, "image", nonGmailVsGmail, 1);
  assert.deepEqual(singleNonGmail1?.map((m) => m.recipient), [museB]);
  assert.deepEqual(singleNonGmail2?.map((m) => m.recipient), [museB]);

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

test("sortByDispatchPolicy applies soft cap (3) and lowest activeLoad strictly after P1-P2 and before P3", () => {
  assert.equal(DISPATCH_SOFT_CAP_TASKS_PER_AGENT, 3);
  assert.equal(MAX_ACTIVE_TASKS_PER_AGENT, 3);

  // P1 beats soft cap + lowest load
  const p1OverCap = sortByDispatchPolicy([
    {
      item: "low-quota-idle",
      freeQuotaPercent: 50,
      nonGmailEmail: true,
      activeLoad: 0,
      unusedInRound: true,
      preferred: true,
      additionalTokens: 99_000,
      latestSpeedMs: 100,
      latestQaScore: 100,
      randomOrder: 0.01,
    },
    {
      item: "high-quota-over-cap",
      freeQuotaPercent: 80,
      nonGmailEmail: false,
      activeLoad: 6,
      unusedInRound: false,
      preferred: false,
      additionalTokens: 0,
      latestSpeedMs: 50_000,
      latestQaScore: 1,
      randomOrder: 0.99,
    },
  ]);
  assert.equal(p1OverCap[0]?.item, "high-quota-over-cap");

  // P2 beats soft cap + lowest load when P1 ties
  const p2OverCap = sortByDispatchPolicy([
    {
      item: "gmail-idle",
      freeQuotaPercent: 80,
      nonGmailEmail: false,
      activeLoad: 0,
      unusedInRound: true,
      preferred: true,
      additionalTokens: 99_000,
      latestSpeedMs: 100,
      latestQaScore: 100,
      randomOrder: 0.01,
    },
    {
      item: "corp-over-cap",
      freeQuotaPercent: 80,
      nonGmailEmail: true,
      activeLoad: 6,
      unusedInRound: false,
      preferred: false,
      additionalTokens: 0,
      latestSpeedMs: 50_000,
      latestQaScore: 1,
      randomOrder: 0.99,
    },
  ]);
  assert.equal(p2OverCap[0]?.item, "corp-over-cap");

  // Within same P1+P2 tier: under soft cap (< 4) beats at/over soft cap (>= 4) even if over-cap is unusedInRound & preferred
  const softCapWins = sortByDispatchPolicy([
    {
      item: "over-cap-preferred",
      freeQuotaPercent: 80,
      nonGmailEmail: true,
      activeLoad: 4,
      unusedInRound: true,
      preferred: true,
      additionalTokens: 99_000,
      latestSpeedMs: 100,
      latestQaScore: 100,
      randomOrder: 0.01,
    },
    {
      item: "under-cap-used",
      freeQuotaPercent: 80,
      nonGmailEmail: true,
      activeLoad: 2,
      unusedInRound: false,
      preferred: false,
      additionalTokens: 0,
      latestSpeedMs: 50_000,
      latestQaScore: 1,
      randomOrder: 0.99,
    },
  ]);
  assert.equal(softCapWins[0]?.item, "under-cap-used");

  // Within same P1+P2 tier & under soft cap: lower activeLoad beats higher activeLoad and beats P3 (additionalTokens)
  const lowerLoadWins = sortByDispatchPolicy([
    {
      item: "load-2-rich-tokens",
      freeQuotaPercent: 80,
      nonGmailEmail: true,
      activeLoad: 2,
      unusedInRound: true,
      additionalTokens: 50_000,
      latestSpeedMs: 100,
      latestQaScore: 100,
      randomOrder: 0.01,
    },
    {
      item: "load-1-fewer-tokens",
      freeQuotaPercent: 80,
      nonGmailEmail: true,
      activeLoad: 1,
      unusedInRound: true,
      additionalTokens: 100,
      latestSpeedMs: 50_000,
      latestQaScore: 1,
      randomOrder: 0.99,
    },
  ]);
  assert.equal(lowerLoadWins[0]?.item, "load-1-fewer-tokens");
});

test("getActiveProductionLoadMap counts queued + running + unlinked jobs + in-flight reservations accurately", () => {
  clearInFlightDispatchReservationsForTest();
  const ownerId = `owner_${randomUUID()}`;
  const projectId = `proj_${randomUUID()}`;
  const now = new Date().toISOString();
  const futureUnix = Math.floor(Date.now() / 1000) + 3600;

  const agentA = randomUUID().toLowerCase();
  const agentB = randomUUID().toLowerCase();
  const agentC = randomUUID().toLowerCase();

  db.prepare(
    `INSERT INTO relay_tool_projects (id, owner_id, tool_id, name, openai_agent_id, muse_recipients_json, state_json, rr_cursors_json, created_at, updated_at)
     VALUES (?, ?, 'cinemaflow', 'Load Count Test', 'agent_test', ?, '{}', '{"image":0,"video":0}', ?, ?)`,
  ).run(projectId, ownerId, JSON.stringify([agentA, agentB, agentC]), now, now);

  // 2 active production messages on agentA (1 pending, 1 processing) + 1 non-production command message (ignored) + 1 done message (ignored)
  const insertMsg = db.prepare(
    `INSERT INTO relay_messages (id, owner_id, recipient, action, params, nonce, signature, expires_at, expires_at_unix, status, created_at)
     VALUES (?, ?, ?, ?, '{}', ?, 'sig', '2099-01-01T00:00:00.000Z', ?, ?, ?)`,
  );
  insertMsg.run(randomUUID(), ownerId, agentA, "video", randomUUID(), futureUnix, "pending", now);
  insertMsg.run(randomUUID(), ownerId, agentA, "image", randomUUID(), futureUnix, "processing", now);
  insertMsg.run(randomUUID(), ownerId, agentA, "command", randomUUID(), futureUnix, "pending", now);
  insertMsg.run(randomUUID(), ownerId, agentA, "video", randomUUID(), futureUnix, "done", now);

  // 1 unlinked manual detached job slot on agentB + 1 already-completed unlinked slot on agentC (in results_json -> excluded) + 1 linked slot on agentC (excluded)
  db.prepare(
    `INSERT INTO relay_tool_generation_jobs (
       id, project_id, owner_id, scene_index, node_type, kind, status, expected_count,
       jobs_meta_json, results_json, created_at, updated_at
     ) VALUES (?, ?, ?, 0, 'video', 'video', 'running', 3, ?, ?, ?, ?)`,
  ).run(
    randomUUID(),
    projectId,
    ownerId,
    JSON.stringify([
      { index: 0, recipient: agentB, muse_name: "B" },
      { index: 1, recipient: agentC, muse_name: "C" },
      { index: 2, recipient: agentC, muse_name: "C", message_id: "already-linked" },
    ]),
    JSON.stringify([{ index: 1, recipient: agentC, muse_name: "C", file_paths: [], error: "agent_unavailable" }]),
    now,
    now,
  );

  // 1 in-flight reservation on agentB
  const reservation = reserveInFlightDispatchSlots(ownerId, [agentB, agentA]);
  try {
    const loadMap = getActiveProductionLoadMap(ownerId);
    assert.equal(loadMap.get(agentA), 3); // 2 relay_messages + 1 in-flight
    assert.equal(loadMap.get(agentB), 2); // 1 unlinked job slot + 1 in-flight
    assert.equal(loadMap.get(agentC) ?? 0, 0); // completed/linked slots ignored

    // Verify reserveMuseRoundRobinTx picks lowest-load equal-tier agentC first
    const capable = [
      { recipient: agentA, name: "A", email_owner: "a@company.org", last_qa_score: 99 },
      { recipient: agentB, name: "B", email_owner: "b@company.org", last_qa_score: 99 },
      { recipient: agentC, name: "C", email_owner: "c@company.org", last_qa_score: 10 },
    ] as Parameters<typeof reserveMuseRoundRobinTx>[3];
    const picked = reserveMuseRoundRobinTx(projectId, ownerId, "video", capable, 1);
    assert.equal(picked?.[0]?.recipient, agentC);

    reservation.releaseRecipient(agentA);
    assert.equal(getActiveProductionLoadMap(ownerId).get(agentA), 2);
  } finally {
    reservation.releaseAll();
    clearInFlightDispatchReservationsForTest();
    db.prepare("DELETE FROM relay_tool_generation_jobs WHERE owner_id = ?").run(ownerId);
    db.prepare("DELETE FROM relay_messages WHERE owner_id = ?").run(ownerId);
    db.prepare("DELETE FROM relay_tool_projects WHERE id = ?").run(projectId);
  }
});

test("Manual /generate and Cinema Manager enforce Priority 1 (freeQuotaPercent) and Priority 2 (nonGmailEmail) even over soft cap / load", async () => {
  clearInFlightDispatchReservationsForTest();
  const ownerId = `owner_${randomUUID()}`;
  const openAiId = randomUUID();
  const projectId = randomUUID();
  const cmProjId = randomUUID();
  const now = new Date().toISOString();
  const futureUnix = Math.floor(Date.now() / 1000) + 3600;

  const highGmail = randomUUID().toLowerCase();
  const midCorp = randomUUID().toLowerCase();
  const lowCorp = randomUUID().toLowerCase();

  db.prepare(
    "INSERT INTO owner_users (id, email, password_hash, display_name) VALUES (?, ?, 'test', 'Owner')",
  ).run(ownerId, `${ownerId}@test.local`);
  db.prepare(
    "INSERT INTO relay_agents_openai (id, owner_id, name, base_url, model, api_key) VALUES (?, ?, 'Director', 'https://example.test', 'test', 'test')",
  ).run(openAiId, ownerId);

  const insertMuse = db.prepare(
    `INSERT INTO relay_muses (id, owner_id, recipient, name, email_owner, cap_chat, cap_image, cap_video, setup_done, last_claim_at)
     VALUES (?, ?, ?, ?, ?, 1, 1, 1, 1, ?)`,
  );
  insertMuse.run(randomUUID(), ownerId, highGmail, "HighGmail", "high@gmail.com", now);
  insertMuse.run(randomUUID(), ownerId, midCorp, "MidCorp", "mid@company.org", now);
  insertMuse.run(randomUUID(), ownerId, lowCorp, "LowCorp", "low@company.org", now);

  const seedUsage = (recipient: string, freePercent: number, additionalTokens = 0) => {
    const msgId = randomUUID();
    db.prepare(
      `INSERT INTO relay_messages (id, owner_id, recipient, action, params, nonce, signature, expires_at, expires_at_unix, status, created_at)
       VALUES (?, ?, ?, 'command', '{"command":"usage"}', ?, 'sig', '2099-01-01T00:00:00.000Z', ?, 'done', ?)`,
    ).run(msgId, ownerId, recipient, randomUUID(), futureUnix, now);
    db.prepare(
      "INSERT INTO relay_results (id, message_id, owner_id, status, output, created_at) VALUES (?, ?, ?, 'done', ?, ?)",
    ).run(
      randomUUID(),
      msgId,
      ownerId,
      JSON.stringify({ notes: { weekly_remaining_percent: freePercent, additional_tokens_remaining: additionalTokens } }),
      now,
    );
  };

  // Case 1: highGmail has 90% free + 2 active tasks (< 3 cap, still has slot), midCorp has 60% free + 0 active tasks
  seedUsage(highGmail, 90, 0);
  seedUsage(midCorp, 60, 50_000_000);
  seedUsage(lowCorp, 40, 50_000_000);

  for (let i = 0; i < 2; i++) {
    db.prepare(
      `INSERT INTO relay_messages (id, owner_id, recipient, action, params, nonce, signature, expires_at, expires_at_unix, status, created_at)
       VALUES (?, ?, ?, 'image', '{}', ?, 'sig', '2099-01-01T00:00:00.000Z', ?, 'processing', ?)`,
    ).run(randomUUID(), ownerId, highGmail, randomUUID(), futureUnix, now);
  }

  db.prepare(
    `INSERT INTO relay_tool_projects (id, owner_id, tool_id, name, orchestrator, openai_agent_id, muse_recipients_json, state_json, created_at, updated_at)
     VALUES (?, ?, 'cinemaflow', 'Manual Dispatch Test', 'cinema_manager', ?, ?, '{}', ?, ?)`,
  ).run(projectId, ownerId, openAiId, JSON.stringify([lowCorp, midCorp, highGmail]), now, now);

  const app = express();
  mountTools(app);
  const generateHandler = (app as any).router.stack.find(
    (l: any) => l.route?.path === "/api/tools/projects/:id/generate" && l.route.methods.post,
  ).route.stack.at(-1).handle;
  const cancelAllHandler = (app as any).router.stack.find(
    (l: any) => l.route?.path === "/api/tools/projects/:id/jobs/cancel-all" && l.route.methods.post,
  ).route.stack.at(-1).handle;

  const cancelAllProjectJobs = async () => {
    const req: any = {
      params: { id: projectId },
      query: {},
      body: {},
      auth: { userId: ownerId, actorId: ownerId, role: "admin", displayName: "Owner" },
    };
    const res: any = { statusCode: 200, status(n: number) { this.statusCode = n; return this; }, json() {} };
    await Promise.resolve(cancelAllHandler(req, res));
  };

  const invokeGenerate = async (body: Record<string, unknown>) => {
    let statusCode = 200;
    const events: Array<{ event: string; data: any }> = [];
    let settled = false;
    let handlerPromise!: Promise<unknown>;
    const res: any = new EventEmitter();
    res.writableEnded = false;
    res.destroyed = false;
    res.status = (n: number) => {
      statusCode = n;
      return res;
    };
    res.setHeader = () => {};
    res.flushHeaders = () => {};
    res.json = (payload: any) => {
      res.writableEnded = true;
      events.push({ event: "json", data: payload });
    };
    res.end = () => {
      res.writableEnded = true;
    };
    await new Promise<void>((resolve, reject) => {
      res.write = (chunk: string) => {
        const m = /event:\s*(\S+)\ndata:\s*(.+)\n/.exec(chunk);
        if (m) {
          events.push({ event: m[1]!, data: JSON.parse(m[2]!) });
          if (m[1] === "started" && !settled) {
            settled = true;
            res.emit("close");
            resolve();
          }
        }
        return true;
      };
      handlerPromise = Promise.resolve(
        generateHandler(
          {
            body: { ...body, stream: true },
            params: { id: projectId },
            query: {},
            auth: { userId: ownerId, actorId: ownerId, role: "admin", displayName: "Owner" },
          },
          res,
        ),
      );
      handlerPromise
        .then(() => {
          if (!settled) {
            settled = true;
            resolve();
          }
        })
        .catch(reject);
    });
    await cancelAllProjectJobs();
    await handlerPromise.catch(() => {});
    return { statusCode, events };
  };

  try {
    // Manual generate: P1 wins among slot-available agents (highGmail 90% at 2/3 beats midCorp 60%)
    const manP1 = await invokeGenerate({ kind: "image", prompt: "P1 manual check", aspect_ratio: "9:16", count: 1 });
    assert.equal(manP1.statusCode, 200, JSON.stringify(manP1.events));
    const manP1Jobs = manP1.events.find((e) => e.event === "started")?.data?.jobs;
    assert.equal(manP1Jobs?.[0]?.recipient, highGmail);

    // When highGmail reaches 3/3 active tasks (no slot left), Manual generate skips it and picks midCorp (60% > 40%)
    db.prepare(
      `INSERT INTO relay_messages (id, owner_id, recipient, action, params, nonce, signature, expires_at, expires_at_unix, status, created_at)
       VALUES (?, ?, ?, 'image', '{}', ?, 'sig', '2099-01-01T00:00:00.000Z', ?, 'processing', ?)`,
    ).run(randomUUID(), ownerId, highGmail, randomUUID(), futureUnix, now);
    const manP1Full = await invokeGenerate({ kind: "image", prompt: "P1 cap check", aspect_ratio: "9:16", count: 1 });
    assert.equal(manP1Full.statusCode, 200, JSON.stringify(manP1Full.events));
    assert.equal(manP1Full.events.find((e) => e.event === "started")?.data?.jobs?.[0]?.recipient, midCorp);

    // Case 2: Equal quota (60% == 60%) between highGmail and midCorp; midCorp has 2 active tasks (< 3), highGmail has 0 -> P2 (non-gmail) wins!
    await new Promise((r) => setTimeout(r, 20));
    clearInFlightDispatchReservationsForTest();
    db.prepare("DELETE FROM relay_tool_generation_jobs WHERE owner_id = ?").run(ownerId);
    db.prepare("DELETE FROM relay_messages WHERE owner_id = ? AND action = 'image'").run(ownerId);
    seedUsage(highGmail, 60, 90_000_000);
    for (let i = 0; i < 2; i++) {
      db.prepare(
        `INSERT INTO relay_messages (id, owner_id, recipient, action, params, nonce, signature, expires_at, expires_at_unix, status, created_at)
         VALUES (?, ?, ?, 'image', '{}', ?, 'sig', '2099-01-01T00:00:00.000Z', ?, 'processing', ?)`,
      ).run(randomUUID(), ownerId, midCorp, randomUUID(), futureUnix, now);
    }
    const manP2 = await invokeGenerate({ kind: "image", prompt: "P2 manual check", aspect_ratio: "9:16", count: 1 });
    assert.equal(manP2.statusCode, 200, JSON.stringify(manP2.events));
    const manP2Jobs = manP2.events.find((e) => e.event === "started")?.data?.jobs;
    assert.equal(manP2Jobs?.[0]?.recipient, midCorp);

    // Cinema Manager selectNextFreeAgent with activeLoadMap (within slot-available agents < 3):
    const muses = db.prepare("SELECT * FROM relay_muses WHERE owner_id = ?").all(ownerId) as any[];
    const usageMap = new Map([
      [highGmail, { freePercent: 85, additionalTokens: 0 }],
      [midCorp, { freePercent: 60, additionalTokens: 50_000_000 }],
      [lowCorp, { freePercent: 60, additionalTokens: 50_000_000 }],
    ]);
    // P1 beats lower load while highGmail < 3
    const cmP1 = selectNextFreeAgent({
      capable: muses,
      kind: "image",
      cursors: { image: 0 },
      busyRecipients: new Set(),
      activeLoadMap: new Map([[highGmail, 2], [midCorp, 0], [lowCorp, 0]]),
      usageMetricsMap: usageMap,
    });
    assert.equal(cmP1?.recipient, highGmail);

    // P2 beats lower load when P1 ties and midCorp < 3
    usageMap.set(highGmail, { freePercent: 60, additionalTokens: 90_000_000 });
    const cmP2 = selectNextFreeAgent({
      capable: muses,
      kind: "image",
      cursors: { image: 0 },
      busyRecipients: new Set(),
      activeLoadMap: new Map([[midCorp, 2], [highGmail, 0], [lowCorp, 0]]),
      usageMetricsMap: usageMap,
    });
    assert.ok(cmP2?.recipient === midCorp || cmP2?.recipient === lowCorp);
    assert.notEqual(cmP2?.recipient, highGmail);

    // Cinema Manager runCinemaManager respects unlinked Desk queued slots on another project of the same owner
    await new Promise((r) => setTimeout(r, 20));
    clearInFlightDispatchReservationsForTest();
    db.prepare("DELETE FROM relay_tool_generation_jobs WHERE owner_id = ?").run(ownerId);
    db.prepare("DELETE FROM relay_messages WHERE owner_id = ? AND action = 'image'").run(ownerId);
    db.prepare(
      `INSERT INTO relay_tool_projects (id, owner_id, tool_id, name, orchestrator, openai_agent_id, muse_recipients_json, state_json, created_at, updated_at)
       VALUES (?, ?, 'cinemaflow', 'CM Cross Check', 'cinema_manager', ?, ?, ?, ?, ?)`,
    ).run(
      cmProjId,
      ownerId,
      openAiId,
      JSON.stringify([highGmail, midCorp]),
      JSON.stringify({ storyboard: { topic: "Cross" }, scenes: [{ plan: { startPrompt: "S1", endPrompt: "E1", videoPrompt: "V1", durationSeconds: 8 }, startFrame: { prompt: "S1" }, endFrame: { prompt: "E1" }, video: {} }] }),
      now,
      now,
    );
    // Desk queues an unlinked job on midCorp -> Cinema Manager must see midCorp as busy and avoid double-booking midCorp!
    db.prepare(
      `INSERT INTO relay_tool_generation_jobs (id, project_id, owner_id, scene_index, node_type, kind, status, expected_count, jobs_meta_json, results_json, desk_launch_json, created_at, updated_at)
       VALUES (?, ?, ?, 0, 'image', 'image', 'queued', 1, ?, '[]', '{}', ?, ?)`,
    ).run(randomUUID(), projectId, ownerId, JSON.stringify([{ index: 0, recipient: midCorp, muse_name: "MidCorp" }]), now, now);

    configureCinemaManager(cmProjId, ownerId, true);
    db.prepare("UPDATE relay_cinema_managers SET status = 'running' WHERE project_id = ?").run(cmProjId);
    await runCinemaManager(cinemaManagerInfo(cmProjId)!);
    await waitForIdleCinemaManagersForTest(cmProjId);
    const cmProg = JSON.parse(cinemaManagerInfo(cmProjId)!.progress_json);
    const cmJobs = Object.values(cmProg.jobs) as Array<{ recipient: string }>;
    assert.ok(cmJobs.length >= 1);
    assert.ok(cmJobs.every((j) => j.recipient !== midCorp), "Cinema Manager must skip agent with queued Desk slot");
  } finally {
    await cancelAllProjectJobs().catch(() => {});
    db.prepare("UPDATE relay_cinema_managers SET status = 'paused' WHERE owner_id = ?").run(ownerId);
    stopCinemaManagers();
    await waitForIdleCinemaManagersForTest(cmProjId).catch(() => {});
    await new Promise((r) => setTimeout(r, 100));
    clearInFlightDispatchReservationsForTest();
    db.prepare("DELETE FROM relay_cinema_jobs WHERE owner_id = ?").run(ownerId);
    db.prepare("DELETE FROM relay_cinema_managers WHERE owner_id = ?").run(ownerId);
    db.prepare("DELETE FROM relay_conversations WHERE owner_id = ?").run(ownerId);
    db.prepare("DELETE FROM relay_projects WHERE owner_id = ?").run(ownerId);
    db.prepare("DELETE FROM relay_tool_generation_jobs WHERE owner_id = ?").run(ownerId);
    db.prepare("DELETE FROM relay_results WHERE owner_id = ?").run(ownerId);
    db.prepare("DELETE FROM relay_messages WHERE owner_id = ?").run(ownerId);
    db.prepare("DELETE FROM relay_tool_projects WHERE owner_id = ?").run(ownerId);
    db.prepare("DELETE FROM relay_muses WHERE owner_id = ?").run(ownerId);
    db.prepare("DELETE FROM relay_agents_openai WHERE id = ?").run(openAiId);
    db.prepare("DELETE FROM owner_users WHERE id = ?").run(ownerId);
  }
});

test("claimMessage and sweepExpiredLeases prevent duplicate lease delivery and release slots on error", async () => {
  clearWorkerCooldownsForTest();
  const prevOwnerEnv = process.env.RELAY_OWNER_ID;
  const ownerId = randomUUID();
  process.env.RELAY_OWNER_ID = ownerId;
  const recipient = randomUUID().toLowerCase();
  const token = `tok-lease-${randomUUID()}`;
  const now = new Date().toISOString();

  try {
    db.prepare(
      `INSERT INTO relay_muses (id, owner_id, recipient, name, token_hash, cap_chat, cap_image, cap_video, setup_done, last_claim_at)
       VALUES (?, ?, ?, 'LeaseMuse', ?, 1, 1, 1, 1, ?)`,
    ).run(randomUUID(), ownerId, recipient, sha256Hex(token), now);

    // Seed a completed /usage command so recordClaimHeartbeat does not auto-enqueue an extra /usage command on firstClaim.
    db.prepare(
      `INSERT INTO relay_messages (id, owner_id, recipient, action, params, nonce, signature, expires_at, expires_at_unix, status, created_at)
       VALUES (?, ?, ?, 'command', '{"command":"usage"}', ?, 'sig', '2099-01-01T00:00:00.000Z', ?, 'done', ?)`,
    ).run(randomUUID(), ownerId, recipient, randomUUID(), Math.floor(Date.now() / 1000) + 3600, now);

    const { insertMuseJobSync } = await import("../src/gateway.js");
    const msg = insertMuseJobSync({
      ownerId,
      recipient,
      action: "video",
      params: { prompt: "lease isolation" },
    });
    assert.ok(msg);
    assert.equal(getActiveProductionLoadMap(ownerId).get(recipient), 1);

    const resolved = resolveMuse(token)!;
    const firstClaim = claimMessage(resolved, { relayVersion: "2.0.3", patchSeq: 7 });
    assert.ok(firstClaim.message);
    const secondClaim = claimMessage(resolved, { relayVersion: "2.0.3", patchSeq: 7 });
    assert.equal(secondClaim.message, null, "already-leased processing message cannot be claimed twice");

    // Simulate expired processing lease -> sweepExpiredLeases closes it, triggers cooldown, and frees slot
    db.prepare("UPDATE relay_messages SET claim_expires_at = ? WHERE id = ?")
      .run(new Date(Date.now() - 60_000).toISOString(), msg.id);
    const swept = sweepExpiredLeases();
    assert.equal(swept.expiredMessages, 1);
    assert.equal(getActiveProductionLoadMap(ownerId).get(recipient) ?? 0, 0);
    assert.equal(isWorkerInCooldown(ownerId, recipient), true);

    // Expired/failed message cannot be re-claimed or submitted with stale claim_id
    const afterExpiryClaim = claimMessage(resolved, { relayVersion: "2.0.3", patchSeq: 7 });
    assert.equal(afterExpiryClaim.message, null);
    const staleSubmit = await submitResult(resolved, {
      message_id: msg.id,
      claim_id: (firstClaim.message as { claim_id: string }).claim_id,
      status: "done",
      output: { text: "late", file_paths: [], notes: null },
      error: null,
    });
    assert.equal(staleSubmit.status, 409);
  } finally {
    if (prevOwnerEnv === undefined) delete process.env.RELAY_OWNER_ID;
    else process.env.RELAY_OWNER_ID = prevOwnerEnv;
    clearWorkerCooldownsForTest();
    db.prepare("DELETE FROM relay_claim_progress").run();
    db.prepare("DELETE FROM relay_results WHERE owner_id = ?").run(ownerId);
    db.prepare("DELETE FROM relay_messages WHERE owner_id = ?").run(ownerId);
    db.prepare("DELETE FROM relay_muses WHERE owner_id = ?").run(ownerId);
  }
});
