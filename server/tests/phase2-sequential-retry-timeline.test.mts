import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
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

const { createRequire } = await import("node:module");
const serverRequire = createRequire(import.meta.url);
const Database = serverRequire("better-sqlite3") as new (filename: string) => any;
const { db } = await import("../src/db.js");
const { initSchema } = await import("../src/db/schema.js");
const { sha256Hex } = await import("../src/relay/crypto.js");
const {
  clearInFlightDispatchReservationsForTest,
  clearProjectAgentConsecutiveBlock,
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

test("3. Single-agent polling without dispatch never consumes consecutive_blocked; late success from older job does not clear newer failure", () => {
  clearWorkerCooldownsForTest();
  clearInFlightDispatchReservationsForTest();
  const { ownerId, projectId, muses } = seedProjectAndMuses(1);
  const [onlyAgent] = muses as [typeof muses[0]];
  const hashX = computeDispatchContentHash({ kind: "video", prompt: "Prompt X", refPaths: [] });
  const hashY = computeDispatchContentHash({ kind: "video", prompt: "Prompt Y", refPaths: [] });

  const baseNow = Date.now();
  recordProjectAgentFailure(projectId, onlyAgent.recipient, hashX, baseNow);

  // Repeated polls when no dispatch occurs must NOT consume consecutive_blocked
  assert.deepEqual(reserveMuseRoundRobinTx(projectId, ownerId, "video", muses as any, 1, undefined, undefined, undefined, hashY), []);
  assert.deepEqual(reserveMuseRoundRobinTx(projectId, ownerId, "video", muses as any, 1, undefined, undefined, undefined, hashY), []);
  assert.equal(getProjectAgentExclusionsMap(projectId, baseNow + 1000).get(onlyAgent.recipient)?.consecutiveBlocked, true);

  // Late success from an older job (dispatched before failedAt) must NOT clear newer consecutive_blocked
  clearProjectAgentConsecutiveBlock(projectId, onlyAgent.recipient, baseNow - 2000);
  assert.equal(getProjectAgentExclusionsMap(projectId, baseNow + 1000).get(onlyAgent.recipient)?.consecutiveBlocked, true);
  assert.deepEqual(reserveMuseRoundRobinTx(projectId, ownerId, "video", muses as any, 1, undefined, undefined, undefined, hashY), []);

  // After 5 minutes (PROJECT_AGENT_EXCLUSION_TTL_MS), both failedHashes and consecutiveBlocked auto-release
  assert.equal(getProjectAgentExclusionsMap(projectId, baseNow + 5 * 60_000).size, 0);
  assert.equal(
    reserveMuseRoundRobinTx(projectId, ownerId, "video", muses as any, 1, undefined, undefined, undefined, hashX)?.[0]?.recipient,
    onlyAgent.recipient,
  );

  // Once another agent B actually takes a turn, consecutive_blocked is consumed for A
  const { ownerId: owner2, projectId: p2, muses: twoMuses } = seedProjectAndMuses(2);
  const [agentA2, agentB2] = twoMuses as [typeof muses[0], typeof muses[0]];

  // Two concurrent jobs on agentA2: jobOld dispatched earlier, jobNew fails at baseNow, jobOld succeeds late
  recordProjectAgentFailure(p2, agentA2.recipient, hashX, baseNow);
  clearProjectAgentConsecutiveBlock(p2, agentA2.recipient, baseNow - 2000);
  assert.equal(getProjectAgentExclusionsMap(p2, baseNow + 1000).get(agentA2.recipient)?.consecutiveBlocked, true);

  // Next turn with different content Y must go to agentB2 (not agentA2), consuming agentA2's 1-turn sit-out
  const turnAfter = reserveMuseRoundRobinTx(p2, owner2, "video", twoMuses as any, 1, undefined, undefined, undefined, hashY);
  assert.equal(turnAfter?.[0]?.recipient, agentB2.recipient);
  assert.equal(getProjectAgentExclusionsMap(p2, baseNow + 1000).get(agentA2.recipient)?.consecutiveBlocked, false);

  // Turn after that with different content Y allows agentA2 again
  const turnNext = reserveMuseRoundRobinTx(p2, owner2, "video", twoMuses as any, 1, undefined, undefined, undefined, hashY);
  assert.equal(turnNext?.[0]?.recipient, agentA2.recipient);

  // Verify >64 failed content hashes are retained without truncation and fingerprint is order-independent for refs
  const hOrder1 = computeDispatchContentHash({ kind: "image", prompt: "P", refPaths: ["gw://2/b.png", "gw://1/a.png", "gw://1/a.png"] });
  const hOrder2 = computeDispatchContentHash({ kind: "image", prompt: "P", refPaths: ["gw://1/a.png", "gw://2/b.png"] });
  assert.equal(hOrder1, hOrder2);

  for (let i = 0; i < 70; i++) {
    recordProjectAgentFailure(p2, agentA2.recipient, `hash-${i}`, baseNow + i);
  }
  const allHashes = getProjectAgentExclusionsMap(p2, baseNow + 1000).get(agentA2.recipient)?.failedHashes;
  assert.ok(allHashes?.has("hash-0"), "First failed hash must not be evicted past 64");
  assert.ok(allHashes?.has("hash-69"), "Latest failed hash must be present");

  // Case: Two agents A and B fail simultaneously -> pool >=2 has 0 eligible -> neither is dispatched immediately
  const { ownerId: owner3, projectId: p3, muses: twoMuses3 } = seedProjectAndMuses(2);
  const [a3, b3] = twoMuses3 as [typeof muses[0], typeof muses[0]];
  recordProjectAgentFailure(p3, a3.recipient, hashX, baseNow);
  recordProjectAgentFailure(p3, b3.recipient, hashX, baseNow + 1);
  assert.deepEqual(
    reserveMuseRoundRobinTx(p3, owner3, "video", twoMuses3 as any, 1, undefined, undefined, undefined, hashY),
    [],
    "When both A and B just failed, neither can be dispatched immediately",
  );
  assert.equal(
    selectNextFreeAgent({
      capable: twoMuses3 as any,
      kind: "video",
      cursors: { video: 0 },
      busyRecipients: new Set(),
      ownerId: owner3,
      projectId: p3,
      contentHash: hashY,
    }),
    undefined,
  );
  assert.equal(getProjectAgentExclusionsMap(p3, baseNow + 1000).get(a3.recipient)?.consecutiveBlocked, true);
  assert.equal(getProjectAgentExclusionsMap(p3, baseNow + 1000).get(b3.recipient)?.consecutiveBlocked, true);

  // Case: A just failed (consecutive_blocked) and B is excluded for same content (hashX) -> A must NOT be dispatched
  const { ownerId: owner4, projectId: p4, muses: twoMuses4 } = seedProjectAndMuses(2);
  const [a4, b4] = twoMuses4 as [typeof muses[0], typeof muses[0]];
  recordProjectAgentFailure(p4, b4.recipient, hashX, baseNow);
  // Clear B's consecutive_blocked (e.g. another turn passed), leaving B excluded ONLY for hashX
  clearProjectAgentConsecutiveBlock(p4, b4.recipient, baseNow);
  // Now A fails on hashY -> A has consecutive_blocked=true
  recordProjectAgentFailure(p4, a4.recipient, hashY, baseNow + 100);
  assert.deepEqual(
    reserveMuseRoundRobinTx(p4, owner4, "video", twoMuses4 as any, 1, undefined, undefined, undefined, hashX),
    [],
    "When B is excluded for hashX and A just failed, A must NOT take hashX immediately",
  );
  assert.equal(
    selectNextFreeAgent({
      capable: twoMuses4 as any,
      kind: "video",
      cursors: { video: 0 },
      busyRecipients: new Set(),
      ownerId: owner4,
      projectId: p4,
      contentHash: hashX,
    }),
    undefined,
  );
  assert.equal(getProjectAgentExclusionsMap(p4, baseNow + 1000).get(a4.recipient)?.consecutiveBlocked, true);
});

test("5. Schema upgrade from real main (f6dea66) DB creates relay_project_agent_exclusions and preserves data across restart", () => {
  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
  const worktreeDir = path.join(tmpDir, "main-f6dea66-wt");
  const upgradeDbPath = path.join(tmpDir, "upgrade-from-f6dea66.db");
  const tsxCli = path.join(repoRoot, "server/node_modules/tsx/dist/cli.mjs");

  execFileSync("git", ["worktree", "add", "--detach", worktreeDir, "f6dea66"], { cwd: repoRoot, stdio: "pipe" });
  try {
    fs.symlinkSync(path.join(repoRoot, "server/node_modules"), path.join(worktreeDir, "server/node_modules"));
    // Step 1: Boot real f6dea66 server DB & initSchema to create genuine pre-Phase2 snapshot
    execFileSync(
      process.execPath,
      [
        tsxCli,
        "--input-type=module",
        "-e",
        `
        process.env.RELAY_DB_PATH = ${JSON.stringify(upgradeDbPath)};
        process.env.RELAY_OWNER_ID = "";
        const { db } = await import("./server/src/db.js");
        const { initSchema } = await import("./server/src/db/schema.js");
        initSchema(db);
        const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='relay_project_agent_exclusions'").all();
        if (tables.length !== 0) throw new Error("Expected f6dea66 not to have relay_project_agent_exclusions");
        db.close();
        `,
      ],
      { cwd: worktreeDir, env: { ...process.env, RELAY_DB_PATH: upgradeDbPath, RELAY_OWNER_ID: "" }, stdio: "pipe" },
    );
  } finally {
    execFileSync("git", ["worktree", "remove", "--force", worktreeDir], { cwd: repoRoot, stdio: "pipe" });
  }

  const projId = randomUUID();
  const rec = randomUUID().toLowerCase();
  const hash = computeDispatchContentHash({ kind: "image", prompt: "Upgrade test", refPaths: [] });

  // Step 2: Upgrade DB with current HEAD code and record an exclusion
  execFileSync(
    process.execPath,
    [
      tsxCli,
      "--input-type=module",
      "-e",
      `
      const { db } = await import("./server/src/db.js");
      const { initSchema } = await import("./server/src/db/schema.js");
      const { recordProjectAgentFailure } = await import("./server/src/productionQuota.js");
      initSchema(db);
      recordProjectAgentFailure(${JSON.stringify(projId)}, ${JSON.stringify(rec)}, ${JSON.stringify(hash)}, Date.now());
      db.close();
      `,
    ],
    { cwd: repoRoot, env: { ...process.env, RELAY_DB_PATH: upgradeDbPath, RELAY_OWNER_ID: "" }, stdio: "pipe" },
  );

  // Step 3: Simulate server restart in a fresh process and verify schema + exclusion persistence
  const out = execFileSync(
    process.execPath,
    [
      tsxCli,
      "--input-type=module",
      "-e",
      `
      const { db } = await import("./server/src/db.js");
      const { initSchema } = await import("./server/src/db/schema.js");
      const { getProjectAgentExclusionsMap } = await import("./server/src/productionQuota.js");
      initSchema(db);
      const state = getProjectAgentExclusionsMap(${JSON.stringify(projId)}).get(${JSON.stringify(rec)});
      console.log(JSON.stringify({ hasHash: Boolean(state?.failedHashes.has(${JSON.stringify(hash)})), consecutiveBlocked: Boolean(state?.consecutiveBlocked) }));
      db.close();
      `,
    ],
    { cwd: repoRoot, env: { ...process.env, RELAY_DB_PATH: upgradeDbPath, RELAY_OWNER_ID: "" }, encoding: "utf8" },
  ).trim();
  const parsed = JSON.parse(out.split("\n").pop()!) as { hasHash: boolean; consecutiveBlocked: boolean };
  assert.equal(parsed.hasHash, true);
  assert.equal(parsed.consecutiveBlocked, true);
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
