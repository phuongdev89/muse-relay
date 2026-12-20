import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-phase2-seq-retry-tl-"));
process.env.RELAY_DB_PATH = path.join(tmpDir, "test-relay.db");
process.env.RELAY_SIGNING_SECRET = "phase2-test-secret";
process.env.FREEZE_SUBMIT = "false";
process.env.RELAY_OWNER_ID = "";

const { db } = await import("../src/db.js");
const { sha256Hex } = await import("../src/relay/crypto.js");
const {
  clearInFlightDispatchReservationsForTest,
  clearWorkerCooldownsForTest,
  computeDispatchContentHash,
  getProjectAgentExclusionsMap,
  recordProjectAgentFailure,
} = await import("../src/productionQuota.js");
const { reserveMuseRoundRobinTx } = await import("../src/tools.js");
const { selectNextFreeAgent } = await import("../src/cinemaManager.js");
const { shouldSkipSequentialFrame } = await import(
  "../../dashboard/src/components/studio/canvasAssets.ts"
);
const {
  buildTimelineSegments,
  clampTimelineWidth,
  getConnectedTimelineVideos,
  resolveTimelinePosition,
  TIMELINE_MAX_WIDTH,
  TIMELINE_MIN_WIDTH,
  TIMELINE_NODE_KEY,
} = await import("../../dashboard/src/lib/timelinePreview.ts");

test.after(() => {
  try {
    db.close();
  } catch {
    // Ignore close errors.
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function seedProjectAndMuses(agentCount: number) {
  const ownerId = randomUUID();
  const projectId = randomUUID();
  const now = new Date().toISOString();
  db.prepare(
    "INSERT INTO owner_users (id, email, password_hash, role, created_at, updated_at) VALUES (?, ?, 'unused', 'admin', ?, ?)",
  ).run(ownerId, `${ownerId}@test.invalid`, now, now);

  const muses = Array.from({ length: agentCount }, (_, idx) => {
    const recipient = randomUUID().toLowerCase();
    const name = `Agent-${idx + 1}`;
    db.prepare(
      `INSERT INTO relay_muses (
         id, owner_id, recipient, name, email_owner, token_hash, setup_done,
         cap_chat, cap_image, cap_video, last_claim_at, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, 1, 1, 1, 1, ?, ?)`,
    ).run(randomUUID(), ownerId, recipient, name, `a${idx + 1}@corp.invalid`, sha256Hex(randomUUID()), now, now);

    const msgId = `usage_${randomUUID()}`;
    const futureUnix = Math.floor(Date.now() / 1000) + 3600;
    db.prepare(
      `INSERT INTO relay_messages (id, owner_id, recipient, action, params, nonce, signature, expires_at, expires_at_unix, status, claimed_at, created_at, completed_at)
       VALUES (?, ?, ?, 'command', '{"command":"usage"}', ?, 'sig', '2099-01-01T00:00:00.000Z', ?, 'done', ?, ?, ?)`,
    ).run(msgId, ownerId, recipient, randomUUID(), futureUnix, now, now, now);
    db.prepare(
      "INSERT INTO relay_results (id, message_id, owner_id, status, output, created_at) VALUES (?, ?, ?, 'done', ?, ?)",
    ).run(
      randomUUID(),
      msgId,
      ownerId,
      JSON.stringify({ text: `<<<STATUS>>>{"weekly_remaining_percent":${90 - idx * 10},"additional_tokens_remaining":"100"}<<<END_STATUS>>>` }),
      now,
    );
    return {
      recipient,
      name,
      email_owner: `a${idx + 1}@corp.invalid`,
      last_qa_score: null,
      setup_done: true,
      last_claim_at: now,
      cap_chat: true,
      cap_image: true,
      cap_video: true,
    };
  });

  db.prepare(
    `INSERT INTO relay_tool_projects (id, owner_id, tool_id, name, openai_agent_id, muse_recipients_json, state_json, rr_cursors_json, created_at, updated_at)
     VALUES (?, ?, 'cinemaflow', 'Phase2 Test', '', ?, '{}', '{"image":0,"video":0,"chat":0}', ?, ?)`,
  ).run(projectId, ownerId, JSON.stringify(muses.map((m) => m.recipient)), now, now);

  return { ownerId, projectId, muses };
}

test("1. Sequential generation skips nodes with selected media, unselected candidates, or active generation, and only runs empty nodes", () => {
  const emptyFrame = { selected: null, candidates: [], isGenerating: false };
  const withCandidates = {
    selected: null,
    candidates: [{ id: "c1", file_path: "gw://1/a.png" }, { id: "c2", file_path: "gw://2/b.png" }],
    isGenerating: false,
  };
  const withSelected = {
    selected: { id: "s1", file_path: "gw://3/c.png" },
    candidates: [],
    isGenerating: false,
  };
  const withActiveGen = { selected: null, candidates: [], isGenerating: true };
  const withIngredients = {
    selected: null,
    selectedImages: [{ id: "i1", file_path: "gw://4/d.png" }],
    candidates: [],
    isGenerating: false,
  };

  assert.equal(shouldSkipSequentialFrame(emptyFrame, false), false);
  assert.equal(shouldSkipSequentialFrame(withCandidates, false), true);
  assert.equal(shouldSkipSequentialFrame(withSelected, false), true);
  assert.equal(shouldSkipSequentialFrame(withActiveGen, false), true);
  assert.equal(shouldSkipSequentialFrame(withIngredients, true), true);
  assert.equal(shouldSkipSequentialFrame(emptyFrame, true), false);
});

test("2. Agent failure excludes failed agent from same-content retries and next turn, allows different content on subsequent turn, and stays project-scoped", () => {
  clearWorkerCooldownsForTest();
  clearInFlightDispatchReservationsForTest();
  const { ownerId, projectId, muses } = seedProjectAndMuses(2);
  const [agentA, agentB] = muses as [typeof muses[0], typeof muses[0]];
  const otherProjectId = randomUUID();
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO relay_tool_projects (id, owner_id, tool_id, name, openai_agent_id, muse_recipients_json, state_json, rr_cursors_json, created_at, updated_at)
     VALUES (?, ?, 'cinemaflow', 'Independent Project', '', ?, '{}', '{"image":0,"video":0,"chat":0}', ?, ?)`,
  ).run(otherProjectId, ownerId, JSON.stringify([agentA.recipient, agentB.recipient]), now, now);

  const hashX = computeDispatchContentHash({ kind: "image", prompt: "Prompt X", refPaths: [] });
  const hashY = computeDispatchContentHash({ kind: "image", prompt: "Prompt Y", refPaths: [] });
  const hashZ = computeDispatchContentHash({ kind: "image", prompt: "Prompt Z", refPaths: [] });

  // Initially Agent-1 (90% quota) wins
  const initialPick = reserveMuseRoundRobinTx(projectId, ownerId, "image", muses as any, 1, undefined, undefined, undefined, hashX);
  assert.equal(initialPick?.[0]?.recipient, agentA.recipient);

  // Agent-1 fails on Prompt X (e.g. content_policy_rejected / timeout / any error)
  recordProjectAgentFailure(projectId, agentA.recipient, hashX);

  // Independent project is NOT affected (Agent-1 still wins there)
  const otherPick = reserveMuseRoundRobinTx(otherProjectId, ownerId, "image", muses as any, 1, undefined, undefined, undefined, hashX);
  assert.equal(otherPick?.[0]?.recipient, agentA.recipient);

  // Retry of Prompt X in same project -> Agent-1 is excluded -> picks Agent-2
  const retryX = reserveMuseRoundRobinTx(projectId, ownerId, "image", muses as any, 1, undefined, undefined, undefined, hashX);
  assert.equal(retryX?.[0]?.recipient, agentB.recipient);

  // Turn after that with Prompt X -> Agent-1 is STILL excluded for Prompt X
  const retryXAgain = reserveMuseRoundRobinTx(projectId, ownerId, "image", muses as any, 1, undefined, undefined, undefined, hashX);
  assert.equal(retryXAgain?.[0]?.recipient, agentB.recipient);

  // Simulate another failure on Agent-1 for Prompt Y -> immediate next turn with DIFFERENT Prompt Z still excludes Agent-1
  recordProjectAgentFailure(projectId, agentA.recipient, hashY);
  const nextTurnDiff = reserveMuseRoundRobinTx(projectId, ownerId, "image", muses as any, 1, undefined, undefined, undefined, hashZ);
  assert.equal(nextTurnDiff?.[0]?.recipient, agentB.recipient, "Immediate next turn must exclude Agent-1 even for different content");

  // Turn AFTER that with DIFFERENT Prompt Z -> Agent-1 is eligible again and wins by P1 quota (90% > 80%)
  const laterTurnDiff = reserveMuseRoundRobinTx(projectId, ownerId, "image", muses as any, 1, undefined, undefined, undefined, hashZ);
  assert.equal(laterTurnDiff?.[0]?.recipient, agentA.recipient, "Turn after next with different content allows Agent-1 again");

  // Verify SQLite persistence across reads (survives restart)
  const persisted = getProjectAgentExclusionsMap(projectId);
  assert.equal(persisted.get(agentA.recipient)?.failedHashes.has(hashX), true);
  assert.equal(persisted.get(agentA.recipient)?.failedHashes.has(hashY), true);
  assert.equal(persisted.get(agentA.recipient)?.consecutiveBlocked, false);

  // Verify selectNextFreeAgent (Cinema Manager) honors the same exclusion
  recordProjectAgentFailure(projectId, agentA.recipient, hashX);
  const mgrPickSame = selectNextFreeAgent({
    capable: muses as any,
    kind: "image",
    cursors: { image: 0 },
    busyRecipients: new Set(),
    ownerId,
    projectId,
    contentHash: hashX,
  });
  assert.equal(mgrPickSame?.recipient, agentB.recipient);
});

test("3. Single-agent project blocks same-content retry and immediate next turn, then recovers on turn after next with different content", () => {
  clearWorkerCooldownsForTest();
  clearInFlightDispatchReservationsForTest();
  const { ownerId, projectId, muses } = seedProjectAndMuses(1);
  const [onlyAgent] = muses as [typeof muses[0]];
  const hashX = computeDispatchContentHash({ kind: "video", prompt: "Prompt X", refPaths: [] });
  const hashY = computeDispatchContentHash({ kind: "video", prompt: "Prompt Y", refPaths: [] });

  recordProjectAgentFailure(projectId, onlyAgent.recipient, hashX);

  // Retry of Prompt X -> blocked (returns empty)
  const retryX = reserveMuseRoundRobinTx(projectId, ownerId, "video", muses as any, 1, undefined, undefined, undefined, hashX);
  assert.deepEqual(retryX, []);

  // Immediate next turn even with different Prompt Y -> blocked (consumes 1-turn sit-out)
  const nextTurnY = reserveMuseRoundRobinTx(projectId, ownerId, "video", muses as any, 1, undefined, undefined, undefined, hashY);
  assert.deepEqual(nextTurnY, []);

  // Turn after next with different Prompt Y -> eligible again
  const laterTurnY = reserveMuseRoundRobinTx(projectId, ownerId, "video", muses as any, 1, undefined, undefined, undefined, hashY);
  assert.equal(laterTurnY?.[0]?.recipient, onlyAgent.recipient);
});

test("4. Timeline resize clamps width safely and empty segments preserve gap slots at start/middle/end/consecutive/all-gap", () => {
  assert.equal(clampTimelineWidth(undefined), undefined);
  assert.equal(clampTimelineWidth(Number.NaN), undefined);
  assert.equal(clampTimelineWidth(120), TIMELINE_MIN_WIDTH);
  assert.equal(clampTimelineWidth(1500), TIMELINE_MAX_WIDTH);
  assert.equal(clampTimelineWidth(560.4), 560);

  const makeScene = (id: string, durationSeconds: number, filePath: string | null) => ({
    plan: {
      id,
      nameVi: id,
      role: "body" as const,
      durationSeconds,
      editorialTrimNotes: "",
      startPrompt: "",
      endPrompt: "",
      videoPrompt: "",
    },
    video: {
      file_path: filePath,
      candidates: [],
      isRendering: false,
      error: null,
    },
  });

  // Gap at start (S1=4s gap), middle (S3=6s gap), consecutive (S4=5s gap), end (S6=7s gap)
  const scenes = [
    makeScene("S1", 4, null),
    makeScene("S2", 8, "gw://v2/s2.mp4"),
    makeScene("S3", 6, null),
    makeScene("S4", 5, null),
    makeScene("S5", 8, "gw://v5/s5.mp4"),
    makeScene("S6", 7, null),
  ];
  const edges = scenes.map((_, idx) => ({
    id: `e_${idx}`,
    from: `video_${idx}`,
    to: TIMELINE_NODE_KEY,
  }));

  const connected = getConnectedTimelineVideos(scenes, edges);
  const { segments, totalDurationSec } = buildTimelineSegments(connected, {
    "gw://v2/s2.mp4": 7.5,
    "gw://v5/s5.mp4": 9.0,
  });

  assert.equal(segments.length, 6);
  assert.equal(totalDurationSec, 4 + 7.5 + 6 + 5 + 9.0 + 7);
  assert.deepEqual(
    segments.map((s) => s.isGap),
    [true, false, true, true, false, true],
  );

  // Scrubbing into start gap -> empty player (isGap=true, filePath="")
  const posStartGap = resolveTimelinePosition(segments, 2.0);
  assert.equal(posStartGap?.segment.isGap, true);
  assert.equal(posStartGap?.segment.filePath, "");

  // Scrubbing into S2 -> exact clip & local offset
  const posS2 = resolveTimelinePosition(segments, 6.5);
  assert.equal(posS2?.segment.isGap, false);
  assert.equal(posS2?.segment.filePath, "gw://v2/s2.mp4");
  assert.equal(posS2?.localTimeSec, 2.5);

  // Scrubbing into consecutive middle gap -> isGap=true
  const posMidGap = resolveTimelinePosition(segments, 18.0);
  assert.equal(posMidGap?.segment.isGap, true);

  // Scrubbing across gap to S5 -> exact clip & local offset (4 + 7.5 + 6 + 5 = 22.5)
  const posS5 = resolveTimelinePosition(segments, 24.5);
  assert.equal(posS5?.segment.isGap, false);
  assert.equal(posS5?.segment.filePath, "gw://v5/s5.mp4");
  assert.equal(posS5?.localTimeSec, 2.0);

  // All-gap timeline still builds all slots
  const allGapScenes = [makeScene("G1", 5, null), makeScene("G2", 6, null)];
  const allGap = buildTimelineSegments(
    getConnectedTimelineVideos(allGapScenes, [
      { id: "g1", from: "video_0", to: TIMELINE_NODE_KEY },
      { id: "g2", from: "video_1", to: TIMELINE_NODE_KEY },
    ]),
  );
  assert.equal(allGap.segments.length, 2);
  assert.equal(allGap.totalDurationSec, 11);
  assert.ok(allGap.segments.every((s) => s.isGap));
});
