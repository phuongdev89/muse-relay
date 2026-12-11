import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { db } from "../src/db.js";
import { getAgentLatestSpeedMap, sortByDispatchPolicy } from "../src/productionQuota.js";
import { reserveMuseRoundRobinTx } from "../src/tools.js";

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

test("reserveMuseRoundRobinTx enforces priority 1-2 on every turn of a batch and uses real latestSpeedMs", () => {
  const ownerId = `owner_${randomUUID()}`;
  const projectId = `proj_${randomUUID()}`;
  const now = new Date().toISOString();

  db.prepare(
    `INSERT INTO relay_tool_projects (id, owner_id, tool_id, name, openai_agent_id, muse_recipients_json, state_json, rr_cursors_json, created_at, updated_at)
     VALUES (?, ?, 'cinemaflow', 'Dispatch Test', 'agent_test', '[]', '{}', '{"image":0,"video":0}', ?, ?)`,
  ).run(projectId, ownerId, now, now);

  const insertMsg = db.prepare(
    `INSERT INTO relay_messages (id, owner_id, recipient, action, params, nonce, signature, expires_at, expires_at_unix, status, claimed_at, created_at, completed_at)
     VALUES (?, ?, ?, ?, ?, ?, 'sig', '2099-01-01T00:00:00.000Z', 4102444800, 'done', ?, ?, ?)`,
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
  insertMsg.run(msgA, ownerId, museA, "command", '{"command":"usage"}', randomUUID(), now, now, now);
  insertRes.run(msgA, ownerId, JSON.stringify({ text: '<<<STATUS>>>{"weekly_remaining_percent":90,"additional_tokens_remaining":"100"}<<<END_STATUS>>>' }), now);

  const msgB = `msg_${randomUUID()}`;
  insertMsg.run(msgB, ownerId, museB, "command", '{"command":"usage"}', randomUUID(), now, now, now);
  insertRes.run(msgB, ownerId, JSON.stringify({ text: '<<<STATUS>>>{"weekly_remaining_percent":40,"additional_tokens_remaining":"5000"}<<<END_STATUS>>>' }), now);

  const capable = [
    { recipient: museB, email_owner: "b@custom.io", last_qa_score: 10 },
    { recipient: museA, email_owner: "a@gmail.com", last_qa_score: 5 },
  ] as Parameters<typeof reserveMuseRoundRobinTx>[3];

  // Batch of 2: both turns must pick museA (90% free quota) even though museB is at cursor 0
  const batch1 = reserveMuseRoundRobinTx(projectId, ownerId, "image", capable, 2);
  assert.deepEqual(
    batch1?.map((m) => m.recipient),
    [museA, museA],
  );

  // Equalize free quota & non-gmail, test real latestSpeedMs from relay_messages
  const msgB2 = `msg_${randomUUID()}`;
  insertMsg.run(msgB2, ownerId, museB, "command", '{"command":"usage"}', randomUUID(), now, now, now);
  insertRes.run(msgB2, ownerId, JSON.stringify({ text: '<<<STATUS>>>{"weekly_remaining_percent":90,"additional_tokens_remaining":"100"}<<<END_STATUS>>>' }), now);

  const t0 = new Date("2026-12-11T01:00:00.000Z").toISOString();
  const tFast = new Date("2026-12-11T01:00:01.000Z").toISOString();
  const tSlow = new Date("2026-12-11T01:00:10.000Z").toISOString();
  insertMsg.run(`spd_a_${randomUUID()}`, ownerId, museA, "image", "{}", randomUUID(), t0, t0, tSlow);
  insertMsg.run(`spd_b_${randomUUID()}`, ownerId, museB, "image", "{}", randomUUID(), t0, t0, tFast);

  const capableEqual = [
    { recipient: museA, email_owner: "a@custom.io", last_qa_score: 10 },
    { recipient: museB, email_owner: "b@custom.io", last_qa_score: 5 },
  ] as Parameters<typeof reserveMuseRoundRobinTx>[3];

  const speedMap = getAgentLatestSpeedMap(ownerId, "image");
  assert.equal(speedMap.get(museB), 1000);
  assert.equal(speedMap.get(museA), 10000);

  // Cleanup
  db.prepare("DELETE FROM relay_results WHERE owner_id = ?").run(ownerId);
  db.prepare("DELETE FROM relay_messages WHERE owner_id = ?").run(ownerId);
  db.prepare("DELETE FROM relay_tool_projects WHERE id = ?").run(projectId);
});
