import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import http from "node:http";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const serverRequire = createRequire(path.resolve(import.meta.dirname, "../server/package.json"));
const express = serverRequire("express") as typeof import("../server/node_modules/@types/express/index.js");

const owner = randomUUID();
const dir = await mkdtemp(path.join(os.tmpdir(), "cinema-test-"));
process.env.RELAY_DB_PATH = path.join(dir, "test.db");
process.env.RELAY_SIGNING_SECRET = "cinema-test-only";
process.env.FREEZE_SUBMIT = "false";
process.env.RELAY_OWNER_ID = owner;

const { requireOwnerAuth } = await import("../server/src/auth.js");
const { db } = await import("../server/src/db.js");
const { relayEvents } = await import("../server/src/events.js");
const {
  buildCinemaManagerGroupRules,
  cancelProjectWaiters,
  configureCinemaManager,
  cinemaManagerInfo,
  handleCinemaOwnerChat,
  isNonGmailEmail,
  mountCinemaManagers,
  parseTokenMagnitude,
  resetCinemaManagerProgress,
  runCinemaManager,
  selectNextFreeAgent,
  stopCinemaManagers,
  waitForIdleCinemaManagersForTest,
} = await import("../server/src/cinemaManager.js");
const { imageBufferToVisionDataUrl, saveGatewayFile, readGatewayFileBuffer } = await import("../server/src/files.js");
const { handleOpenAIChat, handleOpenAITest } = await import("../server/src/openai.js");
const { mountOwnerApi } = await import("../server/src/ownerApi.js");
const { TOPOLOGY_LEAK_RE } = await import("../server/src/studioWorkspace.js");
const { mountTools } = await import("../server/src/tools.js");
const { appendProductionVerbose, mountProductionVerbose, flushProductionVerboseJournal } = await import("../server/src/productionVerbose.js");
const { updateRuntimeSettings } = await import("../server/src/runtimeSettings.js");
updateRuntimeSettings({ DEFAULT_QA_PASS_SCORE: 85 });

let rejectQa = false;
let holdQa = false;
let failQaStatus: number | null = null;
let customRevisedPrompt = "Closer framing on glowing moss";
let customQaResponder:
  | ((opts: {
      input: Record<string, unknown>;
      firstImageUrl: string;
    }) => {
      approved: boolean;
      score?: unknown;
      reason: string;
      revised_prompt?: string;
    } | null)
  | null = null;
let customReconcileResponder:
  | ((opts: {
      input: Record<string, unknown>;
      imageUrls: string[];
    }) => {
      scenes: Array<{
        scene: number;
        startPrompt: string;
        endPrompt: string;
        videoPrompt: string;
      }>;
      assets?: Array<{
        assetIndex: number;
        prompt: string;
      }>;
    })
  | null = null;
let customStoryboardResponder: (() => Record<string, unknown>) | null = null;
let customRuleAnalyzerResponder:
  | ((payload: Record<string, unknown>) => Record<string, unknown>)
  | null = null;
let qaInFlight = 0;
let releaseQaGate: (() => void) | null = null;
const openaiCalls: Array<{
  directive: string;
  input: Record<string, unknown>;
  history: Array<{ content: string }>;
}> = [];
const storyboardCalls: Array<{
  systemPrompt: string;
  userContent: unknown;
}> = [];
const reconcileCalls: Array<{
  input: Record<string, unknown>;
  imageUrls: string[];
}> = [];
const ruleAnalyzerCalls: Array<{
  systemPrompt: string;
  payload: Record<string, unknown>;
}> = [];
const chatCalls: Array<{
  systemPrompt: string;
  messages: Array<{ role: string; content: unknown }>;
}> = [];

const server = http.createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
    messages: Array<{ role: string; content: unknown }>;
  };
  const directive = String(body.messages[0]?.content ?? "");
  const rawUserContent = body.messages[1]?.content;

  if (directive.includes("storyboard designer for CinemaFlow")) {
    storyboardCalls.push({
      systemPrompt: directive,
      userContent: rawUserContent,
    });
    const storyboardJson = customStoryboardResponder
      ? customStoryboardResponder()
      : {
      category: "creative",
      scenes: [
        {
          id: "S01",
          nameVi: "Mở đầu",
          role: "hook",
          durationSeconds: 5,
          editorialTrimNotes: "Hook",
          startPrompt: "9:16 vertical 1080x1920, MCU, locked tripod.\nNegative: subtitles",
          endPrompt:
            "Using the provided Start Frame reference image as the exact scene, camera framing, lighting, and prop placement reference (combined with any character reference images to lock exact identity and wardrobe without drift), keep the background and props 100% consistent and transition smoothly to the end action state: smile.\nNegative: subtitles",
          videoPrompt:
            "9:16 vertical MCU, locked tripod. Within 0.0-5.0s, smooth motion. SFX: room tone. Ambient noise: quiet.\nNegative: subtitles",
          scaleAnchorDesc: "Subject",
          stateChange: "Smiles",
        },
        {
          id: "S02",
          nameVi: "Cảnh 2",
          role: "body",
          durationSeconds: 6,
          editorialTrimNotes: "Body",
          startPrompt: "Start 2",
          endPrompt: "End 2",
          videoPrompt: "Video 2",
          scaleAnchorDesc: "Subject",
          stateChange: "Pours",
        },
        {
          id: "S03",
          nameVi: "Cảnh 3",
          role: "body",
          durationSeconds: 6,
          editorialTrimNotes: "Body",
          startPrompt: "Start 3",
          endPrompt: "End 3",
          videoPrompt: "Video 3",
          scaleAnchorDesc: "Subject",
          stateChange: "Stirs",
        },
        {
          id: "S04",
          nameVi: "Kết",
          role: "reward",
          durationSeconds: 6,
          editorialTrimNotes: "Reward",
          startPrompt: "Start 4",
          endPrompt: "End 4",
          videoPrompt: "Video 4",
          scaleAnchorDesc: "Subject",
          stateChange: "Finishes",
        },
      ],
      dependencyExplanation: "Sequential",
    };
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        choices: [{ message: { content: JSON.stringify(storyboardJson) } }],
      }),
    );
    return;
  }

  if (directive.includes("Analyze the Owner's message")) {
    const analyzerPayload = JSON.parse(String(rawUserContent ?? "{}")) as Record<string, unknown>;
    ruleAnalyzerCalls.push({
      systemPrompt: directive,
      payload: analyzerPayload,
    });
    const analyzerReply = customRuleAnalyzerResponder
      ? customRuleAnalyzerResponder(analyzerPayload)
      : {
          should_update_rules: false,
          updated_rules_markdown: "",
          rule_change_summary_vi: "",
          scene_prompt_updates: [],
        };
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        choices: [{ message: { content: JSON.stringify(analyzerReply) } }],
      }),
    );
    return;
  }

  if (typeof rawUserContent === "string") {
    chatCalls.push({
      systemPrompt: directive,
      messages: body.messages,
    });
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        choices: [{ message: { content: "Đã ghi nhận chỉ đạo." } }],
      }),
    );
    return;
  }

  const userContent = rawUserContent as Array<{
    type: string;
    text?: string;
    image_url?: { url: string };
  }>;
  const payload = JSON.parse(String(userContent?.[0]?.text ?? "{}")) as {
    input: Record<string, unknown>;
    history: Array<{ content: string }>;
  };
  const imageUrls = (Array.isArray(userContent) ? userContent : [])
    .filter((p) => p?.type === "image_url" && p.image_url?.url)
    .map((p) => String(p.image_url!.url));
  const firstImageUrl = imageUrls[0] ?? "";
  openaiCalls.push({ directive, input: payload.input, history: payload.history ?? [] });

  if (directive.includes("Inspect the attached character reference")) {
    reconcileCalls.push({ input: payload.input, imageUrls });
    const scenesIn = Array.isArray(payload.input.scenes)
      ? (payload.input.scenes as Array<{
          scene: number;
          startPrompt: string;
          endPrompt: string;
          videoPrompt: string;
        }>)
      : [];
    const reconcileContent = customReconcileResponder
      ? customReconcileResponder({ input: payload.input, imageUrls })
      : {
          scenes: scenesIn.map((s) => ({
            scene: s.scene,
            startPrompt: String(s.startPrompt ?? ""),
            endPrompt: String(s.endPrompt ?? ""),
            videoPrompt: String(s.videoPrompt ?? ""),
          })),
        };
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        choices: [{ message: { content: JSON.stringify(reconcileContent) } }],
      }),
    );
    return;
  }

  if (directive.includes("Review the") && holdQa) {
    qaInFlight++;
    await new Promise<void>((resolve) => {
      releaseQaGate = resolve;
    });
    qaInFlight--;
  }

  if (directive.includes("Review the") && failQaStatus !== null) {
    res.writeHead(failQaStatus, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { message: "Mock upstream failure" } }));
    return;
  }

  let qaContent: Record<string, unknown> | null = null;
  if (directive.includes("Review the") && customQaResponder) {
    qaContent = customQaResponder({ input: payload.input, firstImageUrl });
  }

  const content = directive.includes("Name this")
    ? { title: "Approved film", summary: "Plan" }
    : directive.includes("Rewrite the production prompt")
      ? { revised_prompt: "A peaceful miniature garden in bright daylight" }
    : directive.includes("Review the")
      ? (qaContent ?? {
          approved: !rejectQa,
          score: rejectQa ? 35 : 85,
          reason: rejectQa ? "Needs tighter framing" : "Checked supplied images",
          revised_prompt: customRevisedPrompt,
        })
      : { prompt: "A cinematic miniature scene", reason: "Follow storyboard" };

  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(content) } }] }));
});

await new Promise<void>((resolve) => {
  server.listen(0, "127.0.0.1", () => resolve());
});
const addr = server.address();
assert.ok(addr && typeof addr === "object");
const mockOpenAiBaseUrl = `http://127.0.0.1:${addr.port}/v1`;

const app = express();
app.post("/api/openai/chat", requireOwnerAuth, express.json({ limit: "2mb" }), handleOpenAIChat);
app.post("/api/openai/test", requireOwnerAuth, express.json({ limit: "2mb" }), handleOpenAITest);
mountTools(app);
mountCinemaManagers(app);
mountProductionVerbose(app);
mountOwnerApi(app);
const apiServer = http.createServer(app);
await new Promise<void>((resolve) => {
  apiServer.listen(0, "127.0.0.1", () => resolve());
});
const apiAddr = apiServer.address();
assert.ok(apiAddr && typeof apiAddr === "object");
const apiBaseUrl = `http://127.0.0.1:${apiAddr.port}`;

async function waitForCondition(fn: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!fn()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for condition");
    await new Promise((r) => setTimeout(r, 5));
  }
}

const ownerToken = "cinema-test-owner-token";
const ownerTokenHash = createHash("sha256").update(ownerToken).digest("hex");
const openaiAgentId = randomUUID();
const project = randomUUID();
const recipients = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];

const makeScene = (idx: number) => ({
  plan: { videoPrompt: `Video scene ${idx}`, durationSeconds: 8 },
  startFrame: { prompt: `Start prompt scene ${idx}`, selected: null },
  endFrame: { prompt: `End prompt scene ${idx}`, selected: null },
  video: {},
});

try {
  const nowIso = new Date().toISOString();
  db.prepare(
    "INSERT INTO owner_users (id, email, password_hash, display_name) VALUES (?, 'owner@test.local', 'hash', 'Owner')",
  ).run(owner);
  db.prepare(
    "INSERT INTO owner_sessions (id, user_id, token_hash, expires_at) VALUES (?, ?, ?, ?)",
  ).run(randomUUID(), owner, ownerTokenHash, new Date(Date.now() + 3600_000).toISOString());

  db.prepare(
    "INSERT INTO relay_agents_openai (id, owner_id, name, base_url, model, api_key) VALUES (?, ?, 'Director', ?, 'test-model', 'test-key')",
  ).run(openaiAgentId, owner, mockOpenAiBaseUrl);

  // Agents 0, 1, 2: image-capable; Agent 3: video-capable only.
  for (const [i, recipient] of recipients.entries()) {
    db.prepare(
      "INSERT INTO relay_muses (id, owner_id, recipient, name, cap_image, cap_video, setup_done, last_claim_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?)",
    ).run(randomUUID(), owner, recipient, `Agent ${i}`, i < 3 ? 1 : 0, i === 3 ? 1 : 0, nowIso);
  }

  // Mark Agent 1 as warm (completed image work 2 minutes ago, inside 9.5m stay-on window).
  const warmCompletedAt = new Date(Date.now() - 2 * 60_000).toISOString();
  db.prepare(
    `INSERT INTO relay_messages
     (id, owner_id, recipient, action, params, status, nonce, expires_at, expires_at_unix, signature, completed_at, created_at)
     VALUES (?, ?, ?, 'image', '{}', 'done', ?, ?, ?, 'sig', ?, ?)`,
  ).run(
    randomUUID(),
    owner,
    recipients[1],
    randomUUID(),
    nowIso,
    Math.floor(Date.now() / 1000) + 1800,
    warmCompletedAt,
    warmCompletedAt,
  );

  db.prepare(
    `INSERT INTO relay_tool_projects
     (id, owner_id, tool_id, name, openai_agent_id, muse_recipients_json, state_json, created_at, updated_at)
     VALUES (?, ?, 'cinemaflow', 'Test Project', ?, ?, ?, ?, ?)`,
  ).run(
    project,
    owner,
    openaiAgentId,
    JSON.stringify(recipients),
    JSON.stringify({
      storyboard: { topic: "Miniature Forest" },
      scenes: [makeScene(1), makeScene(2)],
      aspectRatio: "9:16",
    }),
    nowIso,
    nowIso,
  );

  // 1. Idempotent configuration & Muse Handbook group rules check.
  configureCinemaManager(project, owner, true);
  configureCinemaManager(project, owner, true);
  assert.equal((db.prepare("SELECT count(*) n FROM relay_conversations").get() as any).n, 1);
  assert.equal((db.prepare("SELECT name FROM relay_projects").get() as any).name, "CinemaFlow");

  const mgrInit = cinemaManagerInfo(project)!;
  const groupRow = db.prepare("SELECT rules FROM relay_groups WHERE id = ?").get(mgrInit.group_id) as {
    rules: string;
  };
  assert.ok(!/\b(muses?|bots?|siblings?|fleet|supabase|dropbox)\b/i.test(groupRow.rules));

  // Seed historical Availability spam + 8 long messages to test ask() history filtering/capping.
  for (let i = 0; i < 8; i++) {
    db.prepare(
      `INSERT INTO relay_openai_messages (id, conversation_id, owner_id, role, agent_name, content, file_paths)
       VALUES (?, ?, ?, 'agent', 'CinemaFlow', ?, '[]')`,
    ).run(randomUUID(), mgrInit.conversation_id, owner, `Long historical note ${i}: ` + "x".repeat(500));
  }
  db.prepare(
    `INSERT INTO relay_openai_messages (id, conversation_id, owner_id, role, agent_name, content, file_paths)
     VALUES (?, ?, ?, 'agent', 'CinemaFlow', 'Availability check /version: Agent 0', '[]')`,
  ).run(randomUUID(), mgrInit.conversation_id, owner);

  // 2. t=0 parallel multi-scene dispatch (default genCountPerNode=1), recent-speed priority, silent chat keepalive, zero LLM wait & zero /version spam.
  db.prepare("UPDATE relay_cinema_managers SET status = 'running'").run();
  await runCinemaManager(cinemaManagerInfo(project)!);

  assert.equal(openaiCalls.length, 0, "0ms dispatch must skip Name-this & brief-rewrite LLM calls");
  assert.equal(
    (db.prepare("SELECT count(*) n FROM relay_messages WHERE action = 'command'").get() as any).n,
    0,
    "zero /version command rows",
  );
  assert.equal(
    (
      db
        .prepare("SELECT count(*) n FROM relay_openai_messages WHERE content LIKE 'Availability %'")
        .get() as any
    ).n,
    1,
    "no new Availability messages logged",
  );

  let progress = JSON.parse(cinemaManagerInfo(project)!.progress_json);
  assert.equal(progress.title, "Miniature Forest");

  const t0Jobs = Object.values(progress.jobs) as Array<any>;
  assert.equal(t0Jobs.length, 2, "t=0 dispatches 1 job per ready startFrame when genCountPerNode defaults to 1");

  const s01StartJobs = t0Jobs.filter((j) => j.scene === 0 && j.node === "startFrame");
  const s02StartJobs = t0Jobs.filter((j) => j.scene === 1 && j.node === "startFrame");
  assert.equal(s01StartJobs.length, 1, "S01/startFrame gets 1 job when genCountPerNode=1");
  assert.equal(s02StartJobs.length, 1, "S02/startFrame dispatched in parallel at t=0 when imageEdges is empty");
  assert.equal(
    s01StartJobs[0].recipient,
    recipients[1],
    "Agent 1 with measured recent speed prioritized first for S01/startFrame",
  );

  // Silent action:"chat" keepalive sent to idle unassigned agents (3rd image agent + video-only Agent 3) with zero log spam.
  const kaEntries = Object.values(progress.keepalives ?? {}) as Array<any>;
  assert.equal(kaEntries.length, 2, "2 idle unassigned live agents receive silent stay-on keepalive at t=0");
  const kaRecipients = new Set(kaEntries.map((k) => k.recipient));
  assert.ok(kaRecipients.has(recipients[3]), "video-only Agent 3 woken at t=0 via silent keepalive");
  assert.ok(!kaRecipients.has(recipients[1]), "busy Agent 1 does not receive keepalive");

  const kaMsgRows = db
    .prepare("SELECT id, action, params FROM relay_messages WHERE action = 'chat'")
    .all() as Array<{ id: string; action: string; params: string }>;
  assert.equal(kaMsgRows.length, 2, "silent keepalives use action='chat'");
  for (const row of kaMsgRows) {
    const p = JSON.parse(row.params) as { prompt: string; thread_id: string };
    assert.ok(p.prompt.includes("Agent, confirm standby"), "keepalive addresses worker as Agent");
    assert.ok(!/\b(muses?|bots?|siblings?|fleet)\b/i.test(p.prompt), "keepalive obeys Muse Handbook");
    assert.equal(p.thread_id, mgrInit.conversation_id);
  }
  const msgCountBeforeKaHarvest = (
    db.prepare("SELECT count(*) n FROM relay_openai_messages WHERE conversation_id = ?").get(mgrInit.conversation_id) as any
  ).n;

  // Complete Agent 3's keepalive silently (plus fail the other idle keepalive) -> must harvest silently with zero log spam & never pause!
  const ka3 = kaEntries.find((k) => k.recipient === recipients[3])!;
  const kaOther = kaEntries.find((k) => k.recipient !== recipients[3])!;
  db.prepare("INSERT INTO relay_results (id, message_id, owner_id, status, output) VALUES (?, ?, ?, 'done', ?)").run(
    randomUUID(),
    ka3.id,
    owner,
    JSON.stringify({ text: "OK" }),
  );
  db.prepare("UPDATE relay_messages SET status = 'done', completed_at = ? WHERE id = ?").run(
    new Date().toISOString(),
    ka3.id,
  );
  db.prepare("INSERT INTO relay_results (id, message_id, owner_id, status, output, error) VALUES (?, ?, ?, 'failed', '{}', 'timeout')").run(
    randomUUID(),
    kaOther.id,
    owner,
  );
  db.prepare("UPDATE relay_messages SET status = 'failed', completed_at = ? WHERE id = ?").run(
    new Date().toISOString(),
    kaOther.id,
  );

  // Idempotency check + silent keepalive harvest: re-running tick creates no duplicate production jobs and logs no keepalive messages.
  await runCinemaManager(cinemaManagerInfo(project)!);
  progress = JSON.parse(cinemaManagerInfo(project)!.progress_json);
  assert.equal(Object.keys(progress.jobs).length, 2);
  assert.ok(
    !progress.keepalives?.[recipients[3].toLowerCase()],
    "completed keepalive harvested silently and suppressed for 7m",
  );
  assert.ok(
    !progress.keepalives?.[kaOther.recipient.toLowerCase()],
    "failed keepalive harvested silently and suppressed during 7m cooldown",
  );
  const msgCountAfterKaHarvest = (
    db.prepare("SELECT count(*) n FROM relay_openai_messages WHERE conversation_id = ?").get(mgrInit.conversation_id) as any
  ).n;
  assert.equal(
    msgCountAfterKaHarvest,
    msgCountBeforeKaHarvest,
    "silent keepalive send & harvest add zero relay_openai_messages rows",
  );
  assert.equal(cinemaManagerInfo(project)!.status, "running", "failed keepalive never pauses production");

  const file = saveGatewayFile({
    ownerId: owner,
    uploaderKind: "owner",
    filename: "frame.png",
    mimeType: "image/png",
    buffer: Buffer.from("fake-image-for-mocked-vision"),
  });

  const completeJob = (jobId: string, gwPath = file.gwPath) => {
    const doneAt = new Date().toISOString();
    db.prepare(
      "INSERT INTO relay_results (id, message_id, owner_id, status, output) VALUES (?, ?, ?, 'done', ?)",
    ).run(randomUUID(), jobId, owner, JSON.stringify({ text: "Done", file_paths: [gwPath] }));
    db.prepare("UPDATE relay_messages SET status = 'done', completed_at = ? WHERE id = ?").run(doneAt, jobId);
    relayEvents.emitMessageResult(jobId);
  };

  // 3. Immediate slot freeing & non-blocking async QA + EventBus instant wakeup.
  holdQa = true;
  const s01PrimaryJob = s01StartJobs[0];
  completeJob(s01PrimaryJob.id);

  await waitForCondition(() => qaInFlight === 1);
  await waitForCondition(() => {
    const p = JSON.parse(cinemaManagerInfo(project)!.progress_json);
    return !p.jobs[s01PrimaryJob.id] && Boolean(p.pendingQa[s01PrimaryJob.id]);
  });

  progress = JSON.parse(cinemaManagerInfo(project)!.progress_json);
  assert.ok(!progress.jobs[s01PrimaryJob.id], "completed job removed from progress.jobs immediately");
  assert.ok(progress.pendingQa[s01PrimaryJob.id], "job tracked in pendingQa during async QA");

  holdQa = false;
  releaseQaGate?.();
  releaseQaGate = null;
  await waitForIdleCinemaManagersForTest(project);

  const firstQaCall = openaiCalls[0]!;
  assert.ok(firstQaCall.history.length <= 6, "ask() caps history to <= 6 entries");
  assert.ok(
    firstQaCall.history.every((h) => !h.content.startsWith("Availability ") && h.content.length <= 400),
    "ask() excludes Availability rows and caps each entry to <= 400 chars",
  );

  const stateAfterS01Start = JSON.parse(
    (db.prepare("SELECT state_json FROM relay_tool_projects WHERE id = ?").get(project) as any).state_json,
  );
  assert.equal(stateAfterS01Start.scenes[0].startFrame.selected.file_path, file.gwPath);

  progress = JSON.parse(cinemaManagerInfo(project)!.progress_json);
  const endJobs = Object.values(progress.jobs).filter(
    (j: any) => j.scene === 0 && j.node === "endFrame",
  ) as Array<any>;
  assert.equal(endJobs.length, 1, "S01/endFrame immediately unlocked & dispatched after QA approval");
  assert.deepEqual(endJobs[0].refs, [file.gwPath]);

  // 4. QA rejection -> retry with revised_prompt -> approval -> video capability enforcement.
  rejectQa = true;
  completeJob(endJobs[0].id);
  await waitForIdleCinemaManagersForTest(project);

  progress = JSON.parse(cinemaManagerInfo(project)!.progress_json);
  assert.equal(progress.nodes["0:endFrame"].attempts, 1);
  assert.equal(progress.nodes["0:endFrame"].revision, "Closer framing on glowing moss");

  const retryEndJobs = Object.values(progress.jobs).filter(
    (j: any) => j.scene === 0 && j.node === "endFrame",
  ) as Array<any>;
  assert.equal(retryEndJobs.length, 1, "rejected S01/endFrame retried immediately");
  assert.equal(retryEndJobs[0].prompt, "Closer framing on glowing moss", "retry uses QA revised_prompt");

  rejectQa = false;
  completeJob(s02StartJobs[0].id);
  completeJob(retryEndJobs[0].id);
  await waitForIdleCinemaManagersForTest(project);

  progress = JSON.parse(cinemaManagerInfo(project)!.progress_json);
  const videoJobs = Object.values(progress.jobs).filter(
    (j: any) => j.scene === 0 && j.node === "video",
  ) as Array<any>;
  assert.equal(videoJobs.length, 1, "S01/video dispatched once startFrame and endFrame are selected");
  assert.equal(videoJobs[0].kind, "video");
  assert.equal(videoJobs[0].recipient, recipients[3], "video capability cap_video enforced");
  assert.deepEqual(videoJobs[0].refs, [file.gwPath]);

  // Verify concise Vietnamese milestone logging + LLM/Muse agent_ref attribution.
  const logs = db
    .prepare("SELECT role, agent_ref, agent_name, content FROM relay_openai_messages WHERE conversation_id = ?")
    .all(mgrInit.conversation_id) as Array<{
      role: string;
      agent_ref: string | null;
      agent_name: string;
      content: string;
    }>;
  assert.ok(logs.some((l) => /^Giao việc S01\/startFrame → /.test(l.content)));
  assert.ok(logs.some((l) => /^QA S01\/startFrame \(.+\): ĐẠT \(85\/100\) — /.test(l.content)));
  assert.ok(logs.some((l) => /^Chốt sớm S01\/startFrame: .+ \(85\/100 ≥ 85\)/.test(l.content)));
  assert.ok(logs.some((l) => /^QA S01\/endFrame \(.+\): TỪ CHỐI \(35\/100\) — /.test(l.content)));
  const assignLog = logs.find((l) => /^Giao việc S01\/startFrame → /.test(l.content))!;
  assert.equal(assignLog.agent_name, "Director", "manager log uses OpenAI agent name");
  assert.equal(assignLog.agent_ref, openaiAgentId, "manager log sets agent_ref to openai_agent_id");
  const resultLog = logs.find((l) => /^Kết quả S01\/startFrame \(/.test(l.content))!;
  assert.equal(resultLog.agent_ref, s01PrimaryJob.recipient, "Muse result log sets agent_ref to recipient");
  assert.equal(resultLog.agent_name, s01PrimaryJob.museName, "Muse result log sets agent_name to museName");

  // Pause first project so it does not compete for agents in remaining focused tests.
  db.prepare("UPDATE relay_cinema_managers SET status = 'paused' WHERE project_id = ?").run(project);
  cancelProjectWaiters(project);
  db.prepare("UPDATE relay_messages SET status = 'failed' WHERE status IN ('pending', 'processing')").run();

  // 4B. Full Pizza Production Spec:
  //     - genCountPerNode = 4 (x4 distinct image agents), videoGenCountPerNode = 2 (x2 distinct video agents)
  //     - QA scoring 0..100 picks highest-scoring approved candidate (95 beats 78 and 84) & syncs .candidates live
  //     - imageEdges (end_0 -> start_1): S02/startFrame waits for S01/endFrame winner, then runs in parallel with S01/video x2
  //     - All-rejected round takes revised_prompt from highest-scoring rejected candidate & retries x4 immediately
  //     - Silent action:"chat" keepalive does not re-ping within 7m & wakes unassigned agents
  const pizzaImgAgents = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const pizzaVidAgents = [randomUUID(), randomUUID()];
  for (const [i, rec] of pizzaImgAgents.entries()) {
    db.prepare(
      "INSERT INTO relay_muses (id, owner_id, recipient, name, cap_image, cap_video, setup_done, last_claim_at) VALUES (?, ?, ?, ?, 1, 0, 1, ?)",
    ).run(randomUUID(), owner, rec, `PizzaImg ${i}`, nowIso);
  }
  for (const [i, rec] of pizzaVidAgents.entries()) {
    db.prepare(
      "INSERT INTO relay_muses (id, owner_id, recipient, name, cap_image, cap_video, setup_done, last_claim_at) VALUES (?, ?, ?, ?, 0, 1, 1, ?)",
    ).run(randomUUID(), owner, rec, `PizzaVid ${i}`, nowIso);
  }

  // Mark previous project's 4 agents offline/inactive so Pizza only sees Pizza agents as live.
  const staleIso = new Date(Date.now() - 10 * 60_000).toISOString();
  for (const r of recipients) {
    db.prepare("UPDATE relay_muses SET last_claim_at = ? WHERE recipient = ?").run(staleIso, r);
  }

  const charRefFile = saveGatewayFile({
    ownerId: owner,
    uploaderKind: "owner",
    filename: "chef-char.png",
    mimeType: "image/png",
    buffer: Buffer.from("pizza-character-ref"),
  });

  const makeUniqueImageFile = (tag: string) => {
    const buf = Buffer.from(`pizza-media-${tag}`);
    const saved = saveGatewayFile({
      ownerId: owner,
      uploaderKind: "owner",
      filename: `${tag}.png`,
      mimeType: "image/png",
      buffer: buf,
    });
    return { ...saved, dataUrl: `data:image/png;base64,${buf.toString("base64")}` };
  };

  const s1StartFiles = [
    makeUniqueImageFile("s1-start-1"),
    makeUniqueImageFile("s1-start-2"),
    makeUniqueImageFile("s1-start-3"),
    makeUniqueImageFile("s1-start-4"),
  ];
  const s1EndRejectFiles = [
    makeUniqueImageFile("s1-end-rej-1"),
    makeUniqueImageFile("s1-end-rej-2"),
    makeUniqueImageFile("s1-end-rej-3"),
    makeUniqueImageFile("s1-end-rej-4"),
  ];
  const s1EndWinFiles = [
    makeUniqueImageFile("s1-end-win-1"),
    makeUniqueImageFile("s1-end-win-2"),
    makeUniqueImageFile("s1-end-win-3"),
    makeUniqueImageFile("s1-end-win-4"),
  ];
  const s1VideoFiles = [
    makeUniqueImageFile("s1-vid-1"),
    makeUniqueImageFile("s1-vid-2"),
  ];

  const qaMap = new Map<
    string,
    { approved: boolean; score?: unknown; reason: string; revised_prompt?: string }
  >([
    [s1StartFiles[0]!.dataUrl, { approved: true, score: 78, reason: "Khởi đầu ổn" }],
    [s1StartFiles[1]!.dataUrl, { approved: true, score: 84, reason: "Ánh sáng và bố cục tốt nhất" }],
    [s1StartFiles[2]!.dataUrl, { approved: false, score: 40, reason: "Lò bị mờ", revised_prompt: "Sharper oven" }],
    [s1StartFiles[3]!.dataUrl, { approved: true, score: "bad-non-numeric", reason: "Điểm mặc định chấp nhận được" }],
    [s1EndRejectFiles[0]!.dataUrl, { approved: false, score: 30, reason: "Quá tối", revised_prompt: "Brighter table" }],
    [s1EndRejectFiles[1]!.dataUrl, { approved: false, score: 68, reason: "Gần đạt", revised_prompt: "Crisper basil and melted mozzarella" }],
    [s1EndRejectFiles[2]!.dataUrl, { approved: false, score: 45, reason: "Cắt viền bánh", revised_prompt: "Wider crust" }],
    [s1EndRejectFiles[3]!.dataUrl, { approved: false, score: 51, reason: "Phô mai bệt", revised_prompt: "More texture" }],
    [s1EndWinFiles[0]!.dataUrl, { approved: true, score: 80, reason: "Khung cuối ổn" }],
    [s1EndWinFiles[1]!.dataUrl, { approved: true, score: 84, reason: "Kéo sợi phô mai đẹp nhất" }],
    [s1EndWinFiles[2]!.dataUrl, { approved: true, score: 82, reason: "Viền bánh ấm áp" }],
    [s1EndWinFiles[3]!.dataUrl, { approved: true, score: 76, reason: "Đạt yêu cầu" }],
    [s1VideoFiles[0]!.dataUrl, { approved: true, score: 75, reason: "Zoom mượt" }],
    [s1VideoFiles[1]!.dataUrl, { approved: true, score: 84, reason: "Hơi nước và chuyển động tốt nhất" }],
  ]);
  customQaResponder = ({ firstImageUrl }) => qaMap.get(firstImageUrl) ?? null;

  customReconcileResponder = ({ input }) => {
    const scenesIn = Array.isArray(input.scenes)
      ? (input.scenes as Array<{
          scene: number;
          startPrompt: string;
          endPrompt: string;
          videoPrompt: string;
        }>)
      : [];
    return {
      scenes: scenesIn.map((s) => ({
        scene: s.scene,
        startPrompt: `${s.startPrompt} (reconciled to character ref)`,
        endPrompt: `${s.endPrompt} (reconciled to character ref)`,
        videoPrompt: `${s.videoPrompt} (reconciled to character ref)`,
      })),
    };
  };

  const pizzaSpecProject = randomUUID();
  db.prepare(
    `INSERT INTO relay_tool_projects
     (id, owner_id, tool_id, name, openai_agent_id, muse_recipients_json, state_json, created_at, updated_at)
     VALUES (?, ?, 'cinemaflow', 'Pizza Production', ?, ?, ?, ?, ?)`,
  ).run(
    pizzaSpecProject,
    owner,
    openaiAgentId,
    JSON.stringify([...pizzaImgAgents, ...pizzaVidAgents]),
    JSON.stringify({
      storyboard: { topic: "Artisan Pizza" },
      genCountPerNode: 4,
      videoGenCountPerNode: 2,
      aspectRatio: "16:9",
      characterImages: [{ id: "char-0", file_path: charRefFile.gwPath }],
      imageEdges: [
        { id: "edge-s0-e0", from: "start_0", to: "end_0" },
        { id: "edge-e0-s1", from: "end_0", to: "start_1" },
        { id: "edge-s1-e1", from: "start_1", to: "end_1" },
      ],
      scenes: [makeScene(1), makeScene(2)],
    }),
    nowIso,
    nowIso,
  );
  configureCinemaManager(pizzaSpecProject, owner, true);
  const pizzaMgr = cinemaManagerInfo(pizzaSpecProject)!;
  db.prepare("UPDATE relay_cinema_managers SET status = 'running' WHERE project_id = ?").run(pizzaSpecProject);
  await runCinemaManager(pizzaMgr);
  await waitForIdleCinemaManagersForTest(pizzaSpecProject);

  assert.equal(reconcileCalls.length, 1, "character prompt reconciliation runs once before dispatching");
  assert.equal(
    reconcileCalls[0]!.imageUrls[0],
    `data:image/png;base64,${Buffer.from("pizza-character-ref").toString("base64")}`,
    "reconciliation attaches character reference image",
  );

  let pizzaSpecProg = JSON.parse(cinemaManagerInfo(pizzaSpecProject)!.progress_json);
  assert.equal(pizzaSpecProg.reconciledCharKey, charRefFile.gwPath, "reconciledCharKey persisted");

  const pizzaStateAfterReconcile = JSON.parse(
    (db.prepare("SELECT state_json FROM relay_tool_projects WHERE id = ?").get(pizzaSpecProject) as any).state_json,
  );
  assert.ok(
    pizzaStateAfterReconcile.scenes[0].startFrame.prompt.includes("(reconciled to character ref)"),
    "reconciled startPrompt merged into scene state",
  );
  assert.ok(
    pizzaStateAfterReconcile.scenes[0].video.customVideoPrompt.includes("(reconciled to character ref)"),
    "reconciled videoPrompt merged into scene.video.customVideoPrompt",
  );

  // Verify idle keepalives woke all live agents immediately while reconciliation ran.
  const pizzaKa = Object.values(pizzaSpecProg.keepalives ?? {}) as Array<any>;
  assert.equal(pizzaKa.length, 6, "all 6 idle agents receive silent chat keepalive while reconciling");
  assert.equal(
    (db.prepare("SELECT count(*) n FROM relay_openai_messages WHERE conversation_id = ? AND content LIKE '%standby%'").get(pizzaMgr.conversation_id) as any).n,
    0,
    "keepalive never logged to relay_openai_messages",
  );
  // Complete all keepalives so image & video agents are free for dispatch.
  for (const ka of pizzaKa) {
    db.prepare("INSERT INTO relay_results (id, message_id, owner_id, status, output) VALUES (?, ?, ?, 'done', ?)").run(
      randomUUID(),
      ka.id,
      owner,
      JSON.stringify({ text: "OK" }),
    );
    db.prepare("UPDATE relay_messages SET status = 'done', completed_at = ? WHERE id = ?").run(
      new Date().toISOString(),
      ka.id,
    );
  }

  await runCinemaManager(cinemaManagerInfo(pizzaSpecProject)!);
  pizzaSpecProg = JSON.parse(cinemaManagerInfo(pizzaSpecProject)!.progress_json);
  const pizzaT0Jobs = Object.values(pizzaSpecProg.jobs) as Array<any>;
  assert.equal(pizzaT0Jobs.length, 4, "S01/startFrame dispatches x4 parallel jobs after reconciliation");
  assert.ok(pizzaT0Jobs.every((j) => j.scene === 0 && j.node === "startFrame"), "S02/startFrame waits on end_0 -> start_1");
  assert.equal(
    new Set(pizzaT0Jobs.map((j) => j.recipient)).size,
    4,
    "x4 image jobs dispatched across 4 distinct live image agents",
  );
  assert.deepEqual(pizzaT0Jobs[0].refs, [charRefFile.gwPath]);
  assert.ok(
    pizzaT0Jobs[0].prompt.startsWith("Reference Lock: Match the exact person's face"),
    "dispatch prompt prepends character reference lock directive",
  );
  assert.ok(
    pizzaT0Jobs[0].prompt.includes("(reconciled to character ref)"),
    "dispatch prompt uses reconciled character prompt",
  );

  // Complete candidate #1 (score 78) first -> must NOT finalize until full x4 round completes, and syncs live into state.candidates!
  completeJob(pizzaT0Jobs[0].id, s1StartFiles[0]!.gwPath);
  await waitForIdleCinemaManagersForTest(pizzaSpecProject);
  let pizzaSpecState = JSON.parse(
    (db.prepare("SELECT state_json FROM relay_tool_projects WHERE id = ?").get(pizzaSpecProject) as any).state_json,
  );
  assert.equal(pizzaSpecState.scenes[0].startFrame.selected, null, "must wait for full x4 round before picking winner");
  assert.equal(pizzaSpecState.scenes[0].startFrame.candidates.length, 1, "scored candidate synced live to state");

  // Complete remaining 3 candidates (#2 score 95, #3 rejected 40, #4 non-numeric normalized to 80)
  completeJob(pizzaT0Jobs[1].id, s1StartFiles[1]!.gwPath);
  completeJob(pizzaT0Jobs[2].id, s1StartFiles[2]!.gwPath);
  completeJob(pizzaT0Jobs[3].id, s1StartFiles[3]!.gwPath);
  await waitForIdleCinemaManagersForTest(pizzaSpecProject);

  pizzaSpecState = JSON.parse(
    (db.prepare("SELECT state_json FROM relay_tool_projects WHERE id = ?").get(pizzaSpecProject) as any).state_json,
  );
  assert.equal(
    pizzaSpecState.scenes[0].startFrame.selected.file_path,
    s1StartFiles[1]!.gwPath,
    "highest-scoring approved candidate (84/100) wins over 78 and 80",
  );
  assert.equal(
    pizzaSpecState.scenes[0].startFrame.candidates.length,
    4,
    "all 4 round candidates kept in startFrame.candidates",
  );
  const pizzaLogs = db
    .prepare("SELECT content FROM relay_openai_messages WHERE conversation_id = ?")
    .all(pizzaMgr.conversation_id) as Array<{ content: string }>;
  assert.ok(
    pizzaLogs.some(
      (l) => l.content === `Chốt phương án S01/startFrame: ${pizzaT0Jobs[1].museName} (84/100, tốt nhất trong 4)`,
    ),
    "logs concise Winner milestone with score and best-of-N in Vietnamese",
  );

  // S01/endFrame should now be dispatched x4 with [charRef, s1StartWinner].
  pizzaSpecProg = JSON.parse(cinemaManagerInfo(pizzaSpecProject)!.progress_json);
  const s1EndJobsRound1 = Object.values(pizzaSpecProg.jobs).filter(
    (j: any) => j.scene === 0 && j.node === "endFrame",
  ) as Array<any>;
  assert.equal(s1EndJobsRound1.length, 4, "S01/endFrame dispatches x4 immediately after S01/startFrame winner");
  assert.deepEqual(s1EndJobsRound1[0].refs, [charRefFile.gwPath, s1StartFiles[1]!.gwPath]);

  // Reject ALL 4 candidates in S01/endFrame round 1 -> must take revised_prompt from score 68 and retry x4 immediately!
  for (let i = 0; i < 4; i++) {
    completeJob(s1EndJobsRound1[i]!.id, s1EndRejectFiles[i]!.gwPath);
  }
  await waitForIdleCinemaManagersForTest(pizzaSpecProject);

  pizzaSpecProg = JSON.parse(cinemaManagerInfo(pizzaSpecProject)!.progress_json);
  assert.equal(pizzaSpecProg.nodes["0:endFrame"].attempts, 1);
  assert.equal(
    pizzaSpecProg.nodes["0:endFrame"].revision,
    "Crisper basil and melted mozzarella",
    "all-rejected round picks revised_prompt from highest-scoring rejected candidate (68/100)",
  );
  const s1EndJobsRound2 = Object.values(pizzaSpecProg.jobs).filter(
    (j: any) => j.scene === 0 && j.node === "endFrame",
  ) as Array<any>;
  assert.equal(s1EndJobsRound2.length, 4, "all-rejected round dispatches fresh x4 retry immediately");
  assert.ok(
    s1EndJobsRound2[0].prompt.startsWith("Reference Lock: Match the exact person's face"),
    "retry prompt keeps identity lock prefix",
  );
  assert.ok(
    s1EndJobsRound2[0].prompt.endsWith("Crisper basil and melted mozzarella"),
    "retry prompt appends QA revised_prompt",
  );

  // Approve S01/endFrame round 2 (scores 80, 92, 85, 76 -> winner is index 1, score 92).
  for (let i = 0; i < 4; i++) {
    completeJob(s1EndJobsRound2[i]!.id, s1EndWinFiles[i]!.gwPath);
  }
  await waitForIdleCinemaManagersForTest(pizzaSpecProject);

  pizzaSpecState = JSON.parse(
    (db.prepare("SELECT state_json FROM relay_tool_projects WHERE id = ?").get(pizzaSpecProject) as any).state_json,
  );
  assert.equal(pizzaSpecState.scenes[0].endFrame.selected.file_path, s1EndWinFiles[1]!.gwPath);

  // Immediately after S01/endFrame winner, BOTH S01/video (x2) AND S02/startFrame (x4 via end_0 -> start_1) run in parallel!
  pizzaSpecProg = JSON.parse(cinemaManagerInfo(pizzaSpecProject)!.progress_json);
  const pizzaVidJobs = Object.values(pizzaSpecProg.jobs).filter(
    (j: any) => j.scene === 0 && j.node === "video",
  ) as Array<any>;
  const pizzaS2StartJobs = Object.values(pizzaSpecProg.jobs).filter(
    (j: any) => j.scene === 1 && j.node === "startFrame",
  ) as Array<any>;
  assert.equal(pizzaVidJobs.length, 2, "S01/video dispatches x2 across 2 distinct video agents");
  assert.equal(new Set(pizzaVidJobs.map((j) => j.recipient)).size, 2);
  assert.deepEqual(pizzaVidJobs[0].refs, [s1StartFiles[1]!.gwPath, s1EndWinFiles[1]!.gwPath]);
  assert.equal(
    pizzaS2StartJobs.length,
    4,
    "S02/startFrame unlocks via imageEdges (end_0 -> start_1) and dispatches x4 in parallel with S01/video",
  );
  assert.deepEqual(pizzaS2StartJobs[0].refs, [charRefFile.gwPath, s1EndWinFiles[1]!.gwPath]);

  // Complete S01/video x2 (score 75 then score 91) -> highest score 91 becomes video.file_path with both kept in candidates!
  completeJob(pizzaVidJobs[0].id, s1VideoFiles[0]!.gwPath);
  await waitForIdleCinemaManagersForTest(pizzaSpecProject);
  pizzaSpecState = JSON.parse(
    (db.prepare("SELECT state_json FROM relay_tool_projects WHERE id = ?").get(pizzaSpecProject) as any).state_json,
  );
  assert.equal(pizzaSpecState.scenes[0].video.file_path ?? null, null, "video waits for x2 round completion");
  assert.equal(pizzaSpecState.scenes[0].video.candidates.length, 1);

  completeJob(pizzaVidJobs[1].id, s1VideoFiles[1]!.gwPath);
  await waitForIdleCinemaManagersForTest(pizzaSpecProject);
  pizzaSpecState = JSON.parse(
    (db.prepare("SELECT state_json FROM relay_tool_projects WHERE id = ?").get(pizzaSpecProject) as any).state_json,
  );
  assert.equal(pizzaSpecState.scenes[0].video.file_path, s1VideoFiles[1]!.gwPath, "video score 84 beats 75");
  assert.equal(pizzaSpecState.scenes[0].video.candidates.length, 2, "video keeps all 2 round candidates");

  // 4C. Fewer live capable agents than targetCount (2 live image agents for genCountPerNode=4 -> dispatches 2, then fills slots 3 & 4 as agents finish, never exceeding 4).
  db.prepare("UPDATE relay_cinema_managers SET status = 'paused' WHERE project_id = ?").run(pizzaSpecProject);
  cancelProjectWaiters(pizzaSpecProject);
  db.prepare("UPDATE relay_messages SET status = 'failed' WHERE status IN ('pending', 'processing')").run();
  customQaResponder = () => ({ approved: true, score: 80, reason: "Đạt chuẩn" });
  customReconcileResponder = null;

  const scarceProject = randomUUID();
  const scarceFiles = [
    makeUniqueImageFile("scarce-1"),
    makeUniqueImageFile("scarce-2"),
    makeUniqueImageFile("scarce-3"),
    makeUniqueImageFile("scarce-4"),
  ];
  db.prepare(
    `INSERT INTO relay_tool_projects
     (id, owner_id, tool_id, name, openai_agent_id, muse_recipients_json, state_json, created_at, updated_at)
     VALUES (?, ?, 'cinemaflow', 'ScarceAgents', ?, ?, ?, ?, ?)`,
  ).run(
    scarceProject,
    owner,
    openaiAgentId,
    JSON.stringify([pizzaImgAgents[0], pizzaImgAgents[1], pizzaVidAgents[0]]),
    JSON.stringify({
      storyboard: { topic: "Scarce" },
      genCountPerNode: 4,
      scenes: [makeScene(1)],
      aspectRatio: "16:9",
    }),
    nowIso,
    nowIso,
  );
  configureCinemaManager(scarceProject, owner, true);
  db.prepare("UPDATE relay_cinema_managers SET status = 'running' WHERE project_id = ?").run(scarceProject);
  await runCinemaManager(cinemaManagerInfo(scarceProject)!);

  let scarceProg = JSON.parse(cinemaManagerInfo(scarceProject)!.progress_json);
  let scarceJobs = Object.values(scarceProg.jobs) as Array<any>;
  assert.equal(scarceJobs.length, 2, "dispatches across all 2 available live image agents");
  assert.equal(scarceProg.nodes["0:startFrame"].dispatchedInRound, 2);

  completeJob(scarceJobs[0].id, scarceFiles[0]!.gwPath);
  completeJob(scarceJobs[1].id, scarceFiles[1]!.gwPath);
  await waitForIdleCinemaManagersForTest(scarceProject);

  const scarceState = JSON.parse(
    (db.prepare("SELECT state_json FROM relay_tool_projects WHERE id = ?").get(scarceProject) as any).state_json,
  );
  assert.equal(scarceState.scenes[0].startFrame.candidates.length, 2, "caps the round at two routed image workers");
  assert.ok(scarceState.scenes[0].startFrame.selected?.file_path, "finalizes without dispatching a duplicate wave");
  customQaResponder = null;

  db.prepare("UPDATE relay_cinema_managers SET status = 'paused' WHERE project_id = ?").run(scarceProject);
  cancelProjectWaiters(scarceProject);
  db.prepare("UPDATE relay_messages SET status = 'failed' WHERE status IN ('pending', 'processing')").run();

  // Restore original 4 test agents to live for remaining legacy/recovery tests.
  for (const r of recipients) {
    db.prepare("UPDATE relay_muses SET last_claim_at = ? WHERE recipient = ?").run(
      new Date().toISOString(),
      r,
    );
  }
  for (const r of [...pizzaImgAgents, ...pizzaVidAgents]) {
    db.prepare("UPDATE relay_muses SET last_claim_at = ? WHERE recipient = ?").run(staleIso, r);
  }

  // 5. Legacy Pizza-shaped progress_json migration (completed job + attempts: 2 + revision).
  const legacyProject = randomUUID();
  const legacyJobId = randomUUID();
  db.prepare(
    `INSERT INTO relay_tool_projects
     (id, owner_id, tool_id, name, openai_agent_id, muse_recipients_json, state_json, created_at, updated_at)
     VALUES (?, ?, 'cinemaflow', 'Pizza', ?, ?, ?, ?, ?)`,
  ).run(
    legacyProject,
    owner,
    openaiAgentId,
    JSON.stringify([recipients[0], recipients[3]]),
    JSON.stringify({ storyboard: { topic: "Pizza" }, scenes: [makeScene(1)], aspectRatio: "1:1" }),
    nowIso,
    nowIso,
  );
  configureCinemaManager(legacyProject, owner, true);
  db.prepare(
    `INSERT INTO relay_messages
     (id, owner_id, recipient, action, params, status, nonce, expires_at, expires_at_unix, signature, completed_at, created_at)
     VALUES (?, ?, ?, 'image', '{}', 'done', ?, ?, ?, 'sig', ?, ?)`,
  ).run(
    legacyJobId,
    owner,
    recipients[0],
    randomUUID(),
    nowIso,
    Math.floor(Date.now() / 1000) + 1800,
    nowIso,
    nowIso,
  );
  db.prepare(
    "INSERT INTO relay_results (id, message_id, owner_id, status, output) VALUES (?, ?, ?, 'done', ?)",
  ).run(randomUUID(), legacyJobId, owner, JSON.stringify({ text: "Pizza ready", file_paths: [file.gwPath] }));
  db.prepare(
    "UPDATE relay_cinema_managers SET status = 'running', progress_json = ? WHERE project_id = ?",
  ).run(
    JSON.stringify({
      title: "Pizza",
      scene: 0,
      node: "startFrame",
      kind: "image",
      recipient: recipients[0],
      museName: "Agent 0",
      prompt: "Legacy pizza prompt",
      refs: [],
      attempts: 2,
      revision: "Extra cheese",
      job: legacyJobId,
      resultLogged: false,
    }),
    legacyProject,
  );

  await runCinemaManager(cinemaManagerInfo(legacyProject)!);
  await waitForIdleCinemaManagersForTest(legacyProject);
  const pizzaState = JSON.parse(
    (db.prepare("SELECT state_json FROM relay_tool_projects WHERE id = ?").get(legacyProject) as any)
      .state_json,
  );
  const pizzaProgress = JSON.parse(cinemaManagerInfo(legacyProject)!.progress_json);
  assert.equal(
    pizzaState.scenes[0].startFrame.selected.file_path,
    file.gwPath,
    "legacy Pizza job migrated, harvested, and approved via QA without duplicate dispatch",
  );
  assert.equal(pizzaProgress.nodes["0:startFrame"].attempts, 0);
  assert.ok(
    Object.values(pizzaProgress.jobs).some((j: any) => j.scene === 0 && j.node === "endFrame"),
    "legacy migration unlocks next node immediately",
  );
  db.prepare("UPDATE relay_cinema_managers SET status = 'paused' WHERE project_id = ?").run(legacyProject);
  cancelProjectWaiters(legacyProject);

  // 6. Malformed result.output handling, epoch guard across resetCinemaManagerProgress,
  //    processQaJob HTTP 500 error recovery, and TOPOLOGY_LEAK_RE rejection.
  const singleProject = randomUUID();
  db.prepare(
    `INSERT INTO relay_tool_projects
     (id, owner_id, tool_id, name, openai_agent_id, muse_recipients_json, state_json, created_at, updated_at)
     VALUES (?, ?, 'cinemaflow', 'Single', ?, ?, ?, ?, ?)`,
  ).run(
    singleProject,
    owner,
    openaiAgentId,
    JSON.stringify([recipients[0], recipients[1], recipients[3]]),
    JSON.stringify({
      storyboard: { topic: "Single" },
      genCountPerNode: 2,
      scenes: [makeScene(1)],
      aspectRatio: "9:16",
    }),
    nowIso,
    nowIso,
  );
  configureCinemaManager(singleProject, owner, true);
  db.prepare("UPDATE relay_messages SET status = 'failed' WHERE status IN ('pending', 'processing')").run();

  // Start via HTTP POST /api/tools/projects/:id/manager!
  const startRes = await fetch(`${apiBaseUrl}/api/tools/projects/${singleProject}/manager`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${ownerToken}`,
    },
    body: JSON.stringify({ action: "start" }),
  });
  assert.equal(startRes.status, 200);
  await waitForIdleCinemaManagersForTest(singleProject);

  let singleProg = JSON.parse(cinemaManagerInfo(singleProject)!.progress_json);
  const singleJobs = Object.values(singleProg.jobs) as Array<any>;
  assert.equal(singleJobs.length, 2, "genCountPerNode=2 dispatches both idle image agents");

  // Complete job 2 with malformed JSON output -> handled safely by safeReadResultOutput without crashing!
  db.prepare(
    "INSERT INTO relay_results (id, message_id, owner_id, status, output) VALUES (?, ?, ?, 'done', 'not-valid-json')",
  ).run(randomUUID(), singleJobs[1].id, owner);
  db.prepare("UPDATE relay_messages SET status = 'done', completed_at = ? WHERE id = ?").run(
    new Date().toISOString(),
    singleJobs[1].id,
  );
  relayEvents.emitMessageResult(singleJobs[1].id);
  await waitForIdleCinemaManagersForTest(singleProject);

  singleProg = JSON.parse(cinemaManagerInfo(singleProject)!.progress_json);
  const activeSingle = Object.values(singleProg.jobs) as Array<any>;
  assert.equal(activeSingle.length, 1);

  holdQa = true;
  completeJob(activeSingle[0].id);
  await waitForCondition(() => qaInFlight === 1);
  await waitForCondition(() => {
    const p = JSON.parse(cinemaManagerInfo(singleProject)!.progress_json);
    return Boolean(p.pendingQa[activeSingle[0].id]);
  });
  singleProg = JSON.parse(cinemaManagerInfo(singleProject)!.progress_json);
  assert.equal(Object.keys(singleProg.jobs).length, 0, "does not exceed targetCount=2 while pendingQa=1");

  // Test stale QA abort across HTTP stop + resetCinemaManagerProgress (epoch bump):
  const stopRes = await fetch(`${apiBaseUrl}/api/tools/projects/${singleProject}/manager`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${ownerToken}`,
    },
    body: JSON.stringify({ action: "stop" }),
  });
  assert.equal(stopRes.status, 200);
  resetCinemaManagerProgress(singleProject);
  assert.equal(JSON.parse(cinemaManagerInfo(singleProject)!.progress_json).epoch, 1);

  holdQa = false;
  releaseQaGate?.();
  releaseQaGate = null;
  await waitForIdleCinemaManagersForTest(singleProject);

  const singleStateAfterReset = JSON.parse(
    (db.prepare("SELECT state_json FROM relay_tool_projects WHERE id = ?").get(singleProject) as any)
      .state_json,
  );
  assert.equal(
    singleStateAfterReset.scenes[0].startFrame.selected,
    null,
    "stale QA from epoch 0 aborted cleanly after epoch bumped to 1",
  );

  // Switch singleProject to genCountPerNode=1 and test processQaJob HTTP 500 recovery x3 -> failed -> HTTP start clears failed!
  const resetState = JSON.parse(
    (db.prepare("SELECT state_json FROM relay_tool_projects WHERE id = ?").get(singleProject) as any).state_json,
  );
  resetState.genCountPerNode = 1;
  db.prepare("UPDATE relay_tool_projects SET state_json = ? WHERE id = ?").run(
    JSON.stringify(resetState),
    singleProject,
  );
  db.prepare("UPDATE relay_messages SET status = 'failed' WHERE status IN ('pending', 'processing')").run();
  await fetch(`${apiBaseUrl}/api/tools/projects/${singleProject}/manager`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${ownerToken}`,
    },
    body: JSON.stringify({ action: "start" }),
  });
  await waitForIdleCinemaManagersForTest(singleProject);

  failQaStatus = 500;
  let guard = 0;
  while (cinemaManagerInfo(singleProject)!.status === "running" && guard++ < 10) {
    const p = JSON.parse(cinemaManagerInfo(singleProject)!.progress_json);
    const jobs = Object.values(p.jobs) as Array<any>;
    if (jobs.length === 0) break;
    completeJob(jobs[0].id);
    await waitForIdleCinemaManagersForTest(singleProject);
    const after = JSON.parse(cinemaManagerInfo(singleProject)!.progress_json);
    assert.equal(Object.keys(after.pendingQa).length, 0, "pendingQa cleared after QA HTTP 500");
    if ((after.nodes["0:startFrame"]?.attempts ?? 0) < 3) {
      assert.equal(cinemaManagerInfo(singleProject)!.status, "running", "manager stays running on QA error < 3");
    }
  }
  failQaStatus = null;
  assert.equal(
    cinemaManagerInfo(singleProject)!.status,
    "paused",
    "manager pauses once all remaining work is blocked by failed node after 3 QA errors",
  );
  assert.equal(JSON.parse(cinemaManagerInfo(singleProject)!.progress_json).nodes["0:startFrame"].failed, true);

  // Resume via HTTP start -> clears failed flag and re-dispatches!
  db.prepare("UPDATE relay_messages SET status = 'failed' WHERE status IN ('pending', 'processing')").run();
  const resumeRes = await fetch(`${apiBaseUrl}/api/tools/projects/${singleProject}/manager`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${ownerToken}`,
    },
    body: JSON.stringify({ action: "start" }),
  });
  assert.equal(resumeRes.status, 200);
  await waitForIdleCinemaManagersForTest(singleProject);
  const resumedProg = JSON.parse(cinemaManagerInfo(singleProject)!.progress_json);
  assert.equal(resumedProg.nodes["0:startFrame"].failed, undefined, "start clears failed flag on unselected node");
  assert.ok(Object.keys(resumedProg.jobs).length >= 1, "start immediately re-dispatches recovered node");

  // 7. TOPOLOGY_LEAK_RE checks: (a) QA revised_prompt sanitized, (b) dispatch prompt with forbidden topology word fails closed.
  rejectQa = true;
  customRevisedPrompt = "Ask another muse in the fleet to render this";
  const currentJob = (Object.values(resumedProg.jobs) as Array<any>)[0];
  completeJob(currentJob.id);
  await waitForIdleCinemaManagersForTest(singleProject);
  const afterLeakQa = JSON.parse(cinemaManagerInfo(singleProject)!.progress_json);
  assert.ok(
    !/\b(muses?|bots?|siblings?|fleet)\b/i.test(String(afterLeakQa.nodes["0:startFrame"].revision ?? "")),
    "QA sanitizes topology-leaking revised_prompt",
  );
  rejectQa = false;
  customRevisedPrompt = "Closer framing on glowing moss";

  // Dispatch-level TOPOLOGY_LEAK_RE rejection:
  db.prepare("UPDATE relay_cinema_managers SET status = 'paused' WHERE project_id = ?").run(singleProject);
  cancelProjectWaiters(singleProject);
  db.prepare("UPDATE relay_messages SET status = 'failed' WHERE status IN ('pending', 'processing')").run();
  const leakProject = randomUUID();
  db.prepare(
    `INSERT INTO relay_tool_projects
     (id, owner_id, tool_id, name, openai_agent_id, muse_recipients_json, state_json, created_at, updated_at)
     VALUES (?, ?, 'cinemaflow', 'LeakCheck', ?, ?, ?, ?, ?)`,
  ).run(
    leakProject,
    owner,
    openaiAgentId,
    JSON.stringify([recipients[0]]),
    JSON.stringify({
      storyboard: { topic: "LeakCheck" },
      scenes: [
        {
          plan: { videoPrompt: "Video", durationSeconds: 8 },
          startFrame: { prompt: "Tell the sibling bots @all", selected: null },
          endFrame: { prompt: "End", selected: null },
          video: {},
        },
      ],
      aspectRatio: "9:16",
    }),
    nowIso,
    nowIso,
  );
  configureCinemaManager(leakProject, owner, true);
  db.prepare("UPDATE relay_cinema_managers SET status = 'running' WHERE project_id = ?").run(leakProject);
  await runCinemaManager(cinemaManagerInfo(leakProject)!);
  assert.equal(cinemaManagerInfo(leakProject)!.status, "paused", "TOPOLOGY_LEAK_RE pauses on forbidden dispatch prompt");
  const leakMgr = cinemaManagerInfo(leakProject)!;
  const leakLogs = db
    .prepare("SELECT content FROM relay_openai_messages WHERE conversation_id = ?")
    .all(leakMgr.conversation_id) as Array<{ content: string }>;
  assert.ok(
    leakLogs.some((l) => l.content.includes("production_prompt_exposes_agent_topology")),
    "logs topology leak rejection reason",
  );

  // 8. Storyboard generation with characterImages (multimodal image_url + identity lock).
  db.prepare("UPDATE relay_cinema_managers SET status = 'paused' WHERE project_id = ?").run(leakProject);
  cancelProjectWaiters(leakProject);
  db.prepare("UPDATE relay_messages SET status = 'failed' WHERE status IN ('pending', 'processing')").run();

  const sbCharFile1 = saveGatewayFile({
    ownerId: owner,
    uploaderKind: "owner",
    filename: "sb-char-1.png",
    mimeType: "image/png",
    buffer: Buffer.from("storyboard-char-1"),
  });
  const sbCharFile2 = saveGatewayFile({
    ownerId: owner,
    uploaderKind: "owner",
    filename: "sb-char-2.png",
    mimeType: "image/png",
    buffer: Buffer.from("storyboard-char-2"),
  });
  const sbProject = randomUUID();
  db.prepare(
    `INSERT INTO relay_tool_projects
     (id, owner_id, tool_id, name, openai_agent_id, muse_recipients_json, state_json, created_at, updated_at)
     VALUES (?, ?, 'cinemaflow', 'Storyboard CharRef', ?, ?, ?, ?, ?)`,
  ).run(
    sbProject,
    owner,
    openaiAgentId,
    JSON.stringify([recipients[0], recipients[1]]),
    JSON.stringify({
      characterImages: [{ id: "c1", file_path: sbCharFile1.gwPath }],
      aspectRatio: "9:16",
    }),
    nowIso,
    nowIso,
  );

  // 8a. Fallback to project.state_json.characterImages when req.body.character_images is omitted:
  const sbRes1 = await fetch(`${apiBaseUrl}/api/tools/projects/${sbProject}/storyboard`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${ownerToken}`,
    },
    body: JSON.stringify({
      topic: "Barista morning routine",
      scene_count: 4,
      aspect_ratio: "9:16",
    }),
  });
  assert.equal(sbRes1.status, 200);
  const sbBody1 = (await sbRes1.json()) as { storyboard: any; agent_name: string };
  assert.equal(sbBody1.storyboard.scenes.length, 4);
  assert.equal(storyboardCalls.length, 1);
  assert.ok(Array.isArray(storyboardCalls[0]!.userContent), "storyboard userContent is multimodal array");
  const sbParts1 = storyboardCalls[0]!.userContent as Array<{ type: string; text?: string; image_url?: { url: string } }>;
  assert.equal(sbParts1.length, 2);
  assert.ok(
    String(sbParts1[0]!.text).includes("CRITICAL CHARACTER IDENTITY LOCK:"),
    "storyboard prompt includes explicit character identity lock directive",
  );
  assert.equal(
    sbParts1[1]!.image_url?.url,
    `data:image/png;base64,${Buffer.from("storyboard-char-1").toString("base64")}`,
    "storyboard attaches state_json.characterImages as base64 image_url",
  );

  // 8b. Explicit req.body.character_images (up to 2) overrides state_json.characterImages:
  const sbRes2 = await fetch(`${apiBaseUrl}/api/tools/projects/${sbProject}/storyboard`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${ownerToken}`,
    },
    body: JSON.stringify({
      topic: "Two chefs cooking",
      scene_count: 4,
      aspect_ratio: "16:9",
      character_images: [sbCharFile1.gwPath, sbCharFile2.gwPath],
    }),
  });
  assert.equal(sbRes2.status, 200);
  assert.equal(storyboardCalls.length, 2);
  const sbParts2 = storyboardCalls[1]!.userContent as Array<{ type: string; text?: string; image_url?: { url: string } }>;
  assert.equal(sbParts2.length, 3, "storyboard attaches 2 character image_url parts");
  assert.equal(
    sbParts2[2]!.image_url?.url,
    `data:image/png;base64,${Buffer.from("storyboard-char-2").toString("base64")}`,
  );

  // 8c. Explicit empty character_images: [] sends string prompt with adaptability note (no image_url):
  const sbRes3 = await fetch(`${apiBaseUrl}/api/tools/projects/${sbProject}/storyboard`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${ownerToken}`,
    },
    body: JSON.stringify({
      topic: "Ocean waves",
      scene_count: 4,
      aspect_ratio: "16:9",
      character_images: [],
    }),
  });
  assert.equal(sbRes3.status, 200);
  assert.equal(typeof storyboardCalls[2]!.userContent, "string");
  assert.ok(
    !String(storyboardCalls[2]!.userContent).includes("CRITICAL CHARACTER IDENTITY LOCK:"),
    "no identity lock when character_images is empty",
  );

  // Safety must produce a revised prompt before any retry; timeouts must never reuse an agent.
  const safetyProject = randomUUID();
  db.prepare(`INSERT INTO relay_tool_projects
    (id, owner_id, tool_id, name, openai_agent_id, muse_recipients_json, state_json, created_at, updated_at)
    VALUES (?, ?, 'cinemaflow', 'Safety regression', ?, ?, ?, ?, ?)`).run(
    safetyProject, owner, openaiAgentId, JSON.stringify([recipients[0], recipients[1]]),
    JSON.stringify({ storyboard: { topic: "Safety regression" }, genCountPerNode: 1,
      scenes: [makeScene(1)], aspectRatio: "9:16" }), nowIso, nowIso,
  );
  configureCinemaManager(safetyProject, owner, true);
  db.prepare("UPDATE relay_messages SET status = 'failed' WHERE status IN ('pending', 'processing')").run();
  const safetyStart = await fetch(`${apiBaseUrl}/api/tools/projects/${safetyProject}/manager`, {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerToken}` },
    body: JSON.stringify({ action: "start", timeout_seconds: 60 }),
  });
  assert.equal(safetyStart.status, 200);
  await waitForIdleCinemaManagersForTest(safetyProject);
  let safetyProgress = JSON.parse(cinemaManagerInfo(safetyProject)!.progress_json);
  const safetyJob = Object.values(safetyProgress.jobs).find((job: any) => job.node === "startFrame") as any;
  assert.ok(safetyJob);
  db.prepare("INSERT INTO relay_results (id, message_id, owner_id, status, output, error) VALUES (?, ?, ?, 'failed', ?, 'safety_check_failed')")
    .run(randomUUID(), safetyJob.id, owner, JSON.stringify({ notes: "Full safety response", file_paths: [] }));
  db.prepare("UPDATE relay_messages SET status = 'failed' WHERE id = ?").run(safetyJob.id);
  await runCinemaManager(cinemaManagerInfo(safetyProject)!);
  await waitForIdleCinemaManagersForTest(safetyProject);
  safetyProgress = JSON.parse(cinemaManagerInfo(safetyProject)!.progress_json);
  const revisedJob = Object.values(safetyProgress.jobs).find((job: any) => job.node === "startFrame") as any;
  assert.ok(revisedJob, "safety rejection is followed by revised dispatch");
  assert.notEqual(revisedJob.prompt, safetyJob.prompt, "safety never retries the unchanged prompt");

  // Exhaust both agents across rounds 1 & 2 while MAX_QA_ATTEMPTS=4 (initial safety failure used attempt 1, timeouts use attempts 2 & 3 < 4),
  // verifying round 4 wraps back from the start until MAX_QA_ATTEMPTS (4) is reached.
  const { updateRuntimeSettings } = await import("../server/src/runtimeSettings.js");
  updateRuntimeSettings({ MAX_QA_ATTEMPTS: 4 });
  try {
    const timedOutAgents = new Set<string>();
    for (let round = 0; round < 2; round++) {
      safetyProgress = JSON.parse(cinemaManagerInfo(safetyProject)!.progress_json);
      const job = Object.values(safetyProgress.jobs).find((entry: any) => entry.node === "startFrame") as any;
      assert.ok(job);
      assert.ok(!timedOutAgents.has(job.recipient), "rotates through all distinct agents before wrapping");
      timedOutAgents.add(job.recipient);
      safetyProgress.nodes["0:startFrame"].roundStartedAt = Date.now() - 65_000;
      db.prepare("UPDATE relay_cinema_managers SET progress_json = ? WHERE project_id = ?")
        .run(JSON.stringify(safetyProgress), safetyProject);
      await runCinemaManager(cinemaManagerInfo(safetyProject)!);
      await waitForIdleCinemaManagersForTest(safetyProject);
    }
    assert.equal(
      cinemaManagerInfo(safetyProject)!.status,
      "running",
      "wraps rotation from the start when all agents timed out before MAX_QA_ATTEMPTS",
    );
    safetyProgress = JSON.parse(cinemaManagerInfo(safetyProject)!.progress_json);
    const wrappedJob = Object.values(safetyProgress.jobs).find((entry: any) => entry.node === "startFrame") as any;
    assert.ok(wrappedJob, "round 4 dispatches after wrapping agent pool");
    assert.ok(timedOutAgents.has(wrappedJob.recipient), "wrapped job reuses an agent from the pool");
    assert.equal(safetyProgress.nodes["0:startFrame"].attempts, 3, "attempts preserved across pool wrap");
    safetyProgress.nodes["0:startFrame"].roundStartedAt = Date.now() - 65_000;
    db.prepare("UPDATE relay_cinema_managers SET progress_json = ? WHERE project_id = ?")
      .run(JSON.stringify(safetyProgress), safetyProject);
    await runCinemaManager(cinemaManagerInfo(safetyProject)!);
    await waitForIdleCinemaManagersForTest(safetyProject);
    assert.equal(
      cinemaManagerInfo(safetyProject)!.status,
      "paused",
      "pauses once MAX_QA_ATTEMPTS is exhausted",
    );
    safetyProgress = JSON.parse(cinemaManagerInfo(safetyProject)!.progress_json);
    assert.equal(Object.keys(safetyProgress.jobs).length, 0);
    assert.equal(safetyProgress.nodes["0:startFrame"].attempts, 4);
    assert.equal(safetyProgress.nodes["0:startFrame"].failed, true);
  } finally {
    updateRuntimeSettings({ MAX_QA_ATTEMPTS: 3 });
  }
  flushProductionVerboseJournal();
  const verboseRes = await fetch(`${apiBaseUrl}/api/conversations/${cinemaManagerInfo(safetyProject)!.conversation_id}/verbose`, {
    headers: { Authorization: `Bearer ${ownerToken}` },
  });
  assert.equal(verboseRes.status, 200);
  const verboseBody = await verboseRes.json() as { content: string };
  assert.ok(verboseBody.content.includes(safetyJob.prompt), "verbose retains the complete original prompt");
  assert.ok(verboseBody.content.includes("Full safety response"), "verbose retains complete failed response");
  assert.ok(verboseBody.content.includes("manager_exchange"), "verbose retains LLM requests and responses");
  assert.ok(!verboseBody.content.includes('"apiKey"'), "verbose excludes transport credentials");
  const messageVerboseRes = await fetch(`${apiBaseUrl}/api/conversations/${cinemaManagerInfo(safetyProject)!.conversation_id}/messages/${safetyJob.id}/verbose`, {
    headers: { Authorization: `Bearer ${ownerToken}` },
  });
  assert.equal(messageVerboseRes.status, 200);
  const messageVerbose = JSON.parse((await messageVerboseRes.json() as { content: string }).content);
  assert.equal(messageVerbose.request.length, 1, "verbose is scoped to one message");
  assert.equal(messageVerbose.request[0].id, safetyJob.id);
  assert.ok(JSON.stringify(messageVerbose.response).includes("Full safety response"));
  assert.ok(!JSON.stringify(messageVerbose.request).includes(revisedJob.id), "other dispatches stay out of this message's verbose");
  const ownerBatchId = randomUUID();
  db.prepare(`INSERT INTO relay_group_posts (message_id, group_id, owner_id, from_kind, from_name, turn, batch_id)
    VALUES (?, ?, ?, 'owner', 'Owner', 1, ?)`)
    .run(safetyJob.id, cinemaManagerInfo(safetyProject)!.group_id, owner, ownerBatchId);
  const batchVerboseRes = await fetch(`${apiBaseUrl}/api/conversations/${cinemaManagerInfo(safetyProject)!.conversation_id}/messages/${ownerBatchId}/verbose`, {
    headers: { Authorization: `Bearer ${ownerToken}` },
  });
  assert.equal(batchVerboseRes.status, 200, "owner batch bubbles resolve to their delivery requests");
  const qaLog = db.prepare(`SELECT id FROM relay_openai_messages
    WHERE conversation_id = ? AND content LIKE 'QA %' ORDER BY created_at LIMIT 1`).get(mgrInit.conversation_id) as { id: string };
  const qaVerboseRes = await fetch(`${apiBaseUrl}/api/conversations/${mgrInit.conversation_id}/messages/${qaLog.id}/verbose`, {
    headers: { Authorization: `Bearer ${ownerToken}` },
  });
  assert.equal(qaVerboseRes.status, 200);
  const qaVerbose = JSON.parse((await qaVerboseRes.json() as { content: string }).content);
  assert.ok(qaVerbose.exchanges.some((entry: any) => entry.type === "manager_exchange" && entry.request && entry.response),
    "QA message verbose includes the exact LLM request and response");
  const wrongConversationVerbose = await fetch(`${apiBaseUrl}/api/conversations/${mgrInit.conversation_id}/messages/${safetyJob.id}/verbose`, {
    headers: { Authorization: `Bearer ${ownerToken}` },
  });
  assert.equal(wrongConversationVerbose.status, 404, "message verbose cannot cross conversations");
  const deniedVerbose = await fetch(`${apiBaseUrl}/api/conversations/${cinemaManagerInfo(safetyProject)!.conversation_id}/verbose`);
  assert.equal(deniedVerbose.status, 401, "verbose requires owner authentication");

  // 9. Round timeout cutoff, late-candidate ignore, re-dispatch to non-hanging agents,
  //    low-score (<70) supplemental dispatch, and timeout_seconds persistence via HTTP start.
  const timeoutProject = randomUUID();
  const timeoutFiles = [
    makeUniqueImageFile("to-late"),
    makeUniqueImageFile("to-good"),
    makeUniqueImageFile("low-58"),
    makeUniqueImageFile("high-88"),
  ];
  db.prepare(
    `INSERT INTO relay_tool_projects
     (id, owner_id, tool_id, name, openai_agent_id, muse_recipients_json, state_json, created_at, updated_at)
     VALUES (?, ?, 'cinemaflow', 'TimeoutAndLowScore', ?, ?, ?, ?, ?)`,
  ).run(
    timeoutProject,
    owner,
    openaiAgentId,
    JSON.stringify([recipients[0], recipients[1], recipients[3]]),
    JSON.stringify({
      storyboard: { topic: "TimeoutAndLowScore" },
      genCountPerNode: 1,
      scenes: [makeScene(1)],
      aspectRatio: "9:16",
    }),
    nowIso,
    nowIso,
  );
  configureCinemaManager(timeoutProject, owner, true);
  db.prepare("UPDATE relay_messages SET status = 'failed' WHERE status IN ('pending', 'processing')").run();

  // Invalid timeout_seconds rejected:
  const badTimeoutRes = await fetch(`${apiBaseUrl}/api/tools/projects/${timeoutProject}/manager`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${ownerToken}`,
    },
    body: JSON.stringify({ action: "start", timeout_seconds: 15 }),
  });
  assert.equal(badTimeoutRes.status, 400);

  // Valid timeout_seconds persisted alongside autoSequential/autoReuseImages:
  const goodTimeoutRes = await fetch(`${apiBaseUrl}/api/tools/projects/${timeoutProject}/manager`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${ownerToken}`,
    },
    body: JSON.stringify({ action: "start", timeout_seconds: 60 }),
  });
  assert.equal(goodTimeoutRes.status, 200);
  await waitForIdleCinemaManagersForTest(timeoutProject);

  const timeoutInitState = JSON.parse(
    (db.prepare("SELECT state_json FROM relay_tool_projects WHERE id = ?").get(timeoutProject) as any).state_json,
  );
  assert.equal(timeoutInitState.managerTimeoutSeconds, 60, "timeout_seconds persisted as managerTimeoutSeconds");
  assert.equal(timeoutInitState.autoSequential, true, "autoSequential defaulted on start");
  assert.equal(timeoutInitState.autoReuseImages, false, "autoReuseImages defaulted on start");

  let toProg = JSON.parse(cinemaManagerInfo(timeoutProject)!.progress_json);
  const toJob1 = (Object.values(toProg.jobs) as Array<any>).find(
    (j) => j.scene === 0 && j.node === "startFrame",
  )!;
  assert.ok(toJob1, "initial S01/startFrame job dispatched");
  assert.ok(typeof toProg.nodes["0:startFrame"].roundStartedAt === "number", "roundStartedAt recorded on dispatch");
  const hangingRecipient = toJob1.recipient;
  const otherImageRecipient = hangingRecipient === recipients[0] ? recipients[1] : recipients[0];
  db.prepare("UPDATE relay_messages SET status = 'processing' WHERE id = ?").run(toJob1.id);

  // Verify project-level managerTimeoutSeconds overrides a shorter global JOB_WAIT_TIMEOUT_MS:
  updateRuntimeSettings({ JOB_WAIT_TIMEOUT_MS: 60_000 });
  try {
    const overrideState = JSON.parse(
      (db.prepare("SELECT state_json FROM relay_tool_projects WHERE id = ?").get(timeoutProject) as any).state_json,
    );
    overrideState.managerTimeoutSeconds = 900;
    db.prepare("UPDATE relay_tool_projects SET state_json = ? WHERE id = ?").run(
      JSON.stringify(overrideState),
      timeoutProject,
    );
    const created120sAgo = new Date(Date.now() - 120_000).toISOString();
    db.prepare("UPDATE relay_messages SET status = 'processing', created_at = ?, claim_expires_at = ? WHERE id = ?").run(
      created120sAgo,
      new Date(Date.now() + 600_000).toISOString(),
      toJob1.id,
    );
    await runCinemaManager(cinemaManagerInfo(timeoutProject)!);
    await waitForIdleCinemaManagersForTest(timeoutProject);
    toProg = JSON.parse(cinemaManagerInfo(timeoutProject)!.progress_json);
    assert.ok(
      toProg.jobs[toJob1.id],
      "project managerTimeoutSeconds (900s) overrides shorter global JOB_WAIT_TIMEOUT_MS (60s) without premature /stop",
    );
    overrideState.managerTimeoutSeconds = 60;
    db.prepare("UPDATE relay_tool_projects SET state_json = ? WHERE id = ?").run(
      JSON.stringify(overrideState),
      timeoutProject,
    );
    db.prepare("UPDATE relay_messages SET created_at = ? WHERE id = ?").run(
      new Date().toISOString(),
      toJob1.id,
    );
  } finally {
    updateRuntimeSettings({ JOB_WAIT_TIMEOUT_MS: 35 * 60_000 });
  }

  // Simulate round timeout elapsed (65s > 60s) with 0 returns:
  toProg.nodes["0:startFrame"].roundStartedAt = Date.now() - 65_000;
  db.prepare("UPDATE relay_cinema_managers SET progress_json = ? WHERE project_id = ?").run(
    JSON.stringify(toProg),
    timeoutProject,
  );
  await runCinemaManager(cinemaManagerInfo(timeoutProject)!);
  await waitForIdleCinemaManagersForTest(timeoutProject);

  toProg = JSON.parse(cinemaManagerInfo(timeoutProject)!.progress_json);
  assert.ok(!toProg.jobs[toJob1.id], "timed-out job removed from progress.jobs");
  const msgAfterTimeout = db
    .prepare("SELECT status FROM relay_messages WHERE id = ?")
    .get(toJob1.id) as { status: string };
  assert.equal(msgAfterTimeout.status, "failed", "processing timed-out relay_message marked failed to prevent lease requeue");
  assert.ok(
    toProg.nodes["0:startFrame"].timedOutRecipients.includes(hangingRecipient.toLowerCase()),
    "hanging recipient added to timedOutRecipients",
  );
  assert.equal(toProg.nodes["0:startFrame"].attempts, 1, "timeout with 0 returns increments attempts");

  const toJob2 = (Object.values(toProg.jobs) as Array<any>).find(
    (j) => j.scene === 0 && j.node === "startFrame",
  )!;
  assert.ok(toJob2, "immediately re-dispatched after timeout with 0 returns");
  assert.equal(
    toJob2.recipient,
    otherImageRecipient,
    "re-dispatch excludes timedOutRecipients and picks OTHER non-hanging agent",
  );

  // Late result arriving for cut-off job1 must be completely ignored!
  completeJob(toJob1.id, timeoutFiles[0]!.gwPath);
  await waitForIdleCinemaManagersForTest(timeoutProject);
  toProg = JSON.parse(cinemaManagerInfo(timeoutProject)!.progress_json);
  assert.ok(toProg.jobs[toJob2.id], "job2 remains active when late job1 arrives");
  assert.equal(
    (toProg.nodes["0:startFrame"].candidates ?? []).length,
    0,
    "late candidate after timeout is ignored",
  );

  // Now complete job2 -> S01/startFrame completes and unlocks S01/endFrame!
  completeJob(toJob2.id, timeoutFiles[1]!.gwPath);
  await waitForIdleCinemaManagersForTest(timeoutProject);
  const toStateAfterStart = JSON.parse(
    (db.prepare("SELECT state_json FROM relay_tool_projects WHERE id = ?").get(timeoutProject) as any).state_json,
  );
  assert.equal(toStateAfterStart.scenes[0].startFrame.selected.file_path, timeoutFiles[1]!.gwPath);

  // 9b. Low-score (< 70) approved candidate triggers supplemental dispatch to OTHER agent and picks best overall!
  toProg = JSON.parse(cinemaManagerInfo(timeoutProject)!.progress_json);
  const lowJob1 = (Object.values(toProg.jobs) as Array<any>).find(
    (j) => j.scene === 0 && j.node === "endFrame",
  )!;
  assert.ok(lowJob1, "S01/endFrame dispatched");
  const firstEndRecipient = lowJob1.recipient;
  const secondEndRecipient = firstEndRecipient === recipients[0] ? recipients[1] : recipients[0];

  customQaResponder = ({ firstImageUrl }) => {
    if (firstImageUrl === timeoutFiles[2]!.dataUrl) {
      return { approved: true, score: 58, reason: "Weak lighting" };
    }
    if (firstImageUrl === timeoutFiles[3]!.dataUrl) {
      return { approved: true, score: 88, reason: "Crisp detail" };
    }
    return null;
  };

  completeJob(lowJob1.id, timeoutFiles[2]!.gwPath);
  await waitForIdleCinemaManagersForTest(timeoutProject);

  toProg = JSON.parse(cinemaManagerInfo(timeoutProject)!.progress_json);
  const toStateMidEnd = JSON.parse(
    (db.prepare("SELECT state_json FROM relay_tool_projects WHERE id = ?").get(timeoutProject) as any).state_json,
  );
  assert.equal(toStateMidEnd.scenes[0].endFrame.selected, null, "score 58 (<70) does not finalize yet");
  assert.equal(toProg.nodes["0:endFrame"].attempts, 1);
  assert.equal(toProg.nodes["0:endFrame"].candidates.length, 1, "keeps approved 58 candidate");
  const lowJob2 = (Object.values(toProg.jobs) as Array<any>).find(
    (j) => j.scene === 0 && j.node === "endFrame",
  )!;
  assert.ok(lowJob2, "low score (<70) dispatches supplemental job");
  assert.equal(
    lowJob2.recipient,
    secondEndRecipient,
    "supplemental job avoids already-tried roundRecipients and picks other live agent",
  );

  completeJob(lowJob2.id, timeoutFiles[3]!.gwPath);
  await waitForIdleCinemaManagersForTest(timeoutProject);
  const toStateEndDone = JSON.parse(
    (db.prepare("SELECT state_json FROM relay_tool_projects WHERE id = ?").get(timeoutProject) as any).state_json,
  );
  assert.equal(
    toStateEndDone.scenes[0].endFrame.selected.file_path,
    timeoutFiles[3]!.gwPath,
    "picks highest-scoring candidate (88) over low-score (58)",
  );
  assert.equal(toStateEndDone.scenes[0].endFrame.candidates.length, 2, "keeps both candidates");

  // 9c. Pause mid-round on S01/video -> PATCH layout/timeout metadata preserves progress ->
  //     resume via `start` refreshes roundStartedAt instead of immediate timeout at t=0.
  toProg = JSON.parse(cinemaManagerInfo(timeoutProject)!.progress_json);
  const vidJobMid = (Object.values(toProg.jobs) as Array<any>).find(
    (j) => j.scene === 0 && j.node === "video",
  )!;
  assert.ok(vidJobMid, "S01/video active job dispatched");

  const pauseMidRes = await fetch(`${apiBaseUrl}/api/tools/projects/${timeoutProject}/manager`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${ownerToken}`,
    },
    body: JSON.stringify({ action: "stop" }),
  });
  assert.equal(pauseMidRes.status, 200);

  // Simulate wall-clock time passing (> 60s) while paused.
  toProg = JSON.parse(cinemaManagerInfo(timeoutProject)!.progress_json);
  toProg.nodes["0:video"].roundStartedAt = Date.now() - 120_000;
  db.prepare("UPDATE relay_cinema_managers SET progress_json = ? WHERE project_id = ?").run(
    JSON.stringify(toProg),
    timeoutProject,
  );

  // PATCH only managerTimeoutSeconds + nodePositions (sending full scenes unchanged) must NOT reset progress!
  const toRowBeforePatch = db
    .prepare("SELECT state_json, state_revision FROM relay_tool_projects WHERE id = ?")
    .get(timeoutProject) as { state_json: string; state_revision: number };
  const toStateBeforePatch = JSON.parse(toRowBeforePatch.state_json);
  const patchMetaRes = await fetch(`${apiBaseUrl}/api/tools/projects/${timeoutProject}`, {
    method: "PATCH",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${ownerToken}`,
    },
    body: JSON.stringify({
      base_state_revision: toRowBeforePatch.state_revision,
      state: {
        ...toStateBeforePatch,
        managerTimeoutSeconds: 90,
        nodePositions: { start_0: { x: 120, y: 80 } },
      },
    }),
  });
  assert.equal(patchMetaRes.status, 200);

  const progAfterMetaPatch = JSON.parse(cinemaManagerInfo(timeoutProject)!.progress_json);
  assert.equal(progAfterMetaPatch.epoch, 0, "PATCH layout/timeout metadata must NOT reset progress epoch");
  assert.ok(progAfterMetaPatch.jobs[vidJobMid.id], "PATCH layout/timeout metadata preserves active jobs");

  // Resume via start -> roundStartedAt refreshed, must NOT time out at t=0!
  const resumeBeforeMs = Date.now();
  const resumeMidRes = await fetch(`${apiBaseUrl}/api/tools/projects/${timeoutProject}/manager`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${ownerToken}`,
    },
    body: JSON.stringify({ action: "start" }),
  });
  assert.equal(resumeMidRes.status, 200);
  await waitForIdleCinemaManagersForTest(timeoutProject);

  const progAfterResume = JSON.parse(cinemaManagerInfo(timeoutProject)!.progress_json);
  assert.ok(progAfterResume.jobs[vidJobMid.id], "resumed mid-round active job is NOT cut off at t=0");
  assert.equal(
    (progAfterResume.nodes["0:video"].timedOutRecipients ?? []).length,
    0,
    "resumed mid-round node does not record bogus timeout",
  );
  assert.ok(
    progAfterResume.nodes["0:video"].roundStartedAt >= resumeBeforeMs,
    "resume refreshes roundStartedAt for active mid-round job",
  );

  // Stopping and PATCHing actual scene prompt content DOES reset progress:
  await fetch(`${apiBaseUrl}/api/tools/projects/${timeoutProject}/manager`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${ownerToken}`,
    },
    body: JSON.stringify({ action: "stop" }),
  });
  const toRowBeforePromptPatch = db
    .prepare("SELECT state_json, state_revision FROM relay_tool_projects WHERE id = ?")
    .get(timeoutProject) as { state_json: string; state_revision: number };
  const toStateBeforePromptPatch = JSON.parse(toRowBeforePromptPatch.state_json);
  toStateBeforePromptPatch.scenes[0].video.customVideoPrompt = "Updated video prompt";
  const patchPromptRes = await fetch(`${apiBaseUrl}/api/tools/projects/${timeoutProject}`, {
    method: "PATCH",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${ownerToken}`,
    },
    body: JSON.stringify({
      base_state_revision: toRowBeforePromptPatch.state_revision,
      state: toStateBeforePromptPatch,
    }),
  });
  assert.equal(patchPromptRes.status, 200);
  assert.equal(
    JSON.parse(cinemaManagerInfo(timeoutProject)!.progress_json).epoch,
    1,
    "PATCH changing scene prompt resets manager progress epoch",
  );

  // 9d. Early Win at score >= 85 cancels remaining jobs, waiters, pending relay_messages & pendingQa.
  db.prepare("UPDATE relay_cinema_managers SET status = 'paused'").run();
  cancelProjectWaiters(timeoutProject);
  db.prepare("UPDATE relay_messages SET status = 'failed' WHERE status IN ('pending', 'processing')").run();

  const ewProject = randomUUID();
  const ewFileWin = makeUniqueImageFile("ew-86");
  const ewFileHold = makeUniqueImageFile("ew-hold");
  db.prepare(
    `INSERT INTO relay_tool_projects
     (id, owner_id, tool_id, name, openai_agent_id, muse_recipients_json, state_json, created_at, updated_at)
     VALUES (?, ?, 'cinemaflow', 'EarlyWin85', ?, ?, ?, ?, ?)`,
  ).run(
    ewProject,
    owner,
    openaiAgentId,
    JSON.stringify([recipients[0], recipients[1], recipients[2], recipients[3]]),
    JSON.stringify({
      storyboard: { topic: "EarlyWin85" },
      genCountPerNode: 3,
      imageEdges: [{ id: "ew-s0-e0", from: "start_0", to: "end_0" }],
      scenes: [makeScene(1)],
      aspectRatio: "9:16",
    }),
    nowIso,
    nowIso,
  );
  configureCinemaManager(ewProject, owner, true);
  db.prepare("UPDATE relay_cinema_managers SET status = 'running' WHERE project_id = ?").run(ewProject);
  await runCinemaManager(cinemaManagerInfo(ewProject)!);

  let ewProg = JSON.parse(cinemaManagerInfo(ewProject)!.progress_json);
  const ewStartJobs = Object.values(ewProg.jobs).filter(
    (j: any) => j.scene === 0 && j.node === "startFrame",
  ) as Array<any>;
  assert.equal(ewStartJobs.length, 3, "genCountPerNode=3 dispatches 3 parallel startFrame jobs");

  // Put job[1] into pendingQa (in-flight QA) while job[2] stays pending in relay_messages.
  holdQa = true;
  completeJob(ewStartJobs[1].id, ewFileHold.gwPath);
  await waitForCondition(() => qaInFlight === 1);
  holdQa = false;
  customQaResponder = ({ firstImageUrl }) => {
    if (firstImageUrl === ewFileWin.dataUrl) {
      return { approved: true, score: 86, reason: "Xuất sắc, đạt ngay" };
    }
    return { approved: true, score: 75, reason: "Khá ổn" };
  };
  // Complete job[0] with score 86 -> early win fires before releasing held job[1]!
  completeJob(ewStartJobs[0].id, ewFileWin.gwPath);
  await waitForCondition(() => {
    const st = JSON.parse(
      (db.prepare("SELECT state_json FROM relay_tool_projects WHERE id = ?").get(ewProject) as any).state_json,
    );
    return Boolean(st.scenes[0].startFrame.selected?.file_path);
  });
  releaseQaGate?.();
  releaseQaGate = null;
  await waitForIdleCinemaManagersForTest(ewProject);

  const ewState = JSON.parse(
    (db.prepare("SELECT state_json FROM relay_tool_projects WHERE id = ?").get(ewProject) as any).state_json,
  );
  assert.equal(ewState.scenes[0].startFrame.selected.file_path, ewFileWin.gwPath, "early win selects score >= 85 immediately");
  const ewCancelledMsg = db
    .prepare("SELECT status, completed_at FROM relay_messages WHERE id = ?")
    .get(ewStartJobs[2].id) as { status: string; completed_at: string | null };
  assert.equal(ewCancelledMsg.status, "failed", "remaining pending relay_message marked failed on early win");
  assert.ok(ewCancelledMsg.completed_at, "cancelled relay_message records completed_at");
  ewProg = JSON.parse(cinemaManagerInfo(ewProject)!.progress_json);
  assert.ok(
    Object.values(ewProg.jobs).some((j: any) => j.scene === 0 && j.node === "endFrame"),
    "early win unlocks S01/endFrame immediately",
  );
  const ewLogs = db
    .prepare("SELECT role, agent_ref, agent_name, content FROM relay_openai_messages WHERE conversation_id = ?")
    .all(cinemaManagerInfo(ewProject)!.conversation_id) as Array<{
      role: string;
      agent_ref: string | null;
      agent_name: string;
      content: string;
    }>;
  assert.ok(
    ewLogs.some((l) => l.content.includes("Chốt sớm S01/startFrame:") && l.content.includes("86/100 ≥ 85")),
    "early win logged in Vietnamese",
  );
  assert.ok(
    ewLogs.every((l) => l.role === "owner" || l.agent_name !== "CinemaFlow"),
    "no log falls back to CinemaFlow name",
  );

  // Stop ewProject via HTTP and verify Owner log attribution:
  const ewStopRes = await fetch(`${apiBaseUrl}/api/tools/projects/${ewProject}/manager`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerToken}` },
    body: JSON.stringify({ action: "stop" }),
  });
  assert.equal(ewStopRes.status, 200);
  const ewStopLogs = db
    .prepare("SELECT role, agent_ref, agent_name, content FROM relay_openai_messages WHERE conversation_id = ? AND role = 'owner'")
    .all(cinemaManagerInfo(ewProject)!.conversation_id) as Array<{
      role: string;
      agent_ref: string | null;
      agent_name: string;
      content: string;
    }>;
  assert.ok(ewStopLogs.some((l) => l.agent_name === "Owner" && l.agent_ref === null && l.content.includes("Đã yêu cầu dừng")));
  cancelProjectWaiters(ewProject);
  db.prepare("UPDATE relay_messages SET status = 'failed' WHERE status IN ('pending', 'processing')").run();
  customQaResponder = null;

  // 9e. Storyboard normalization: shared assets remapping, non-linear imageEdges, cycle & self-loop stripping.
  customStoryboardResponder = () => ({
    category: "commercial",
    assets: [
      {
        id: "hero_cup",
        nameVi: "Ly cà phê mẫu",
        kind: "product",
        usesCharacterRef: false,
        prompt: "9:16 vertical 1080x1920, studio ceramic coffee cup. No people in frame.\nNegative: subtitles",
      },
      {
        id: "koc_barista",
        nameVi: "Nhân vật pha chế",
        kind: "other",
        usesCharacterRef: true,
        prompt: "9:16 vertical 1080x1920, KOC barista holding portafilter.\nNegative: extra fingers",
      },
    ],
    scenes: [
      { id: "S01", nameVi: "Mở đầu", role: "hook", durationSeconds: 5, startPrompt: "S1", endPrompt: "E1", videoPrompt: "V1" },
      { id: "S02", nameVi: "Pha chế", role: "body", durationSeconds: 6, startPrompt: "S2", endPrompt: "E2", videoPrompt: "V2" },
      { id: "S03", nameVi: "Thưởng thức", role: "body", durationSeconds: 6, startPrompt: "S3", endPrompt: "E3", videoPrompt: "V3" },
      { id: "S04", nameVi: "Kết", role: "reward", durationSeconds: 6, startPrompt: "S4", endPrompt: "E4", videoPrompt: "V4" },
    ],
    imageEdges: [
      { from: "hero_cup", to: "start_0" },
      { from: "koc_barista", to: "end_1" },
      { from: "start_0", to: "end_0" },
      { from: "end_0", to: "start_0" }, // cycle -> must be stripped
      { from: "start_1", to: "start_1" }, // self-loop -> must be stripped
    ],
    dependencyExplanation: "DAG song song với tài sản chung",
  });
  const sbDagRes = await fetch(`${apiBaseUrl}/api/tools/projects/${sbProject}/storyboard`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerToken}` },
    body: JSON.stringify({
      topic: "Iced Latte Commercial",
      scene_count: 4,
      aspect_ratio: "9:16",
      character_images: [sbCharFile1.gwPath],
    }),
  });
  assert.equal(sbDagRes.status, 200);
  const sbDagBody = (await sbDagRes.json()) as { storyboard: any };
  const lastSbPrompt = String((storyboardCalls[storyboardCalls.length - 1]!.userContent as Array<any>)[0].text);
  assert.ok(lastSbPrompt.includes("Shared Asset Budgeting"), "director prompt explains shared asset budgeting");
  assert.ok(lastSbPrompt.includes("Non-linear parallel dependency graph"), "director prompt explains non-linear DAG");
  assert.equal(sbDagBody.storyboard.assets.length, 2);
  assert.equal(sbDagBody.storyboard.assets[0].id, "asset_0");
  assert.equal(sbDagBody.storyboard.assets[1].id, "asset_1");
  assert.equal(sbDagBody.storyboard.assets[1].usesCharacterRef, true);
  assert.deepEqual(
    sbDagBody.storyboard.imageEdges.map((e: any) => `${e.from}->${e.to}`),
    ["asset_0->start_0", "asset_1->end_1", "start_0->end_0"],
    "normalizes asset IDs in edges and strips cycles & self-loops",
  );
  customStoryboardResponder = null;

  // 9f. Shared Asset Phase 1 -> Phase 2, >4-ref priority, & non-linear parallel startFrame/endFrame.
  const assetProject = randomUUID();
  const asset0File = makeUniqueImageFile("asset-0-cup");
  const asset1File = makeUniqueImageFile("asset-1-koc");
  const s1StartAssetFile = makeUniqueImageFile("s1-start-asset");
  const charRef2File = makeUniqueImageFile("char-ref-2");

  reconcileCalls.length = 0;
  customReconcileResponder = ({ input }) => {
    const scenesIn = (input.scenes as Array<any>) ?? [];
    const assetsIn = (input.assets as Array<any>) ?? [];
    return {
      scenes: scenesIn.map((s) => ({
        scene: s.scene,
        startPrompt: `${s.startPrompt} (reconciled)`,
        endPrompt: `${s.endPrompt} (reconciled)`,
        videoPrompt: `${s.videoPrompt} (reconciled)`,
      })),
      assets: assetsIn.map((a) => ({
        assetIndex: a.assetIndex,
        prompt: `${a.prompt} (reconciled-asset)`,
      })),
    };
  };

  db.prepare(
    `INSERT INTO relay_tool_projects
     (id, owner_id, tool_id, name, openai_agent_id, muse_recipients_json, state_json, created_at, updated_at)
     VALUES (?, ?, 'cinemaflow', 'AssetPhaseTest', ?, ?, ?, ?, ?)`,
  ).run(
    assetProject,
    owner,
    openaiAgentId,
    JSON.stringify([recipients[0], recipients[1], recipients[2], recipients[3]]),
    JSON.stringify({
      storyboard: { topic: "AssetPhaseTest" },
      genCountPerNode: 1,
      characterImages: [
        { id: "c0", file_path: charRefFile.gwPath },
        { id: "c1", file_path: charRef2File.gwPath },
      ],
      assets: [
        {
          id: "asset_0",
          nameVi: "Ly thủy tinh",
          kind: "product",
          usesCharacterRef: false,
          prompt: "Isolated studio glass cup",
          candidates: [],
          selected: null,
        },
        {
          id: "asset_1",
          nameVi: "KOC cầm ly",
          kind: "other",
          usesCharacterRef: true,
          prompt: "KOC holding cup",
          candidates: [],
          selected: null,
        },
      ],
      imageEdges: [
        { id: "e1", from: "asset_0", to: "start_0" },
        { id: "e2", from: "asset_1", to: "start_0" },
        { id: "e3", from: "start_0", to: "end_0" },
        { id: "e4", from: "asset_0", to: "end_0" },
        { id: "e5", from: "asset_1", to: "end_0" },
      ],
      scenes: [makeScene(1), makeScene(2)],
      aspectRatio: "9:16",
    }),
    nowIso,
    nowIso,
  );
  configureCinemaManager(assetProject, owner, true);
  db.prepare("UPDATE relay_cinema_managers SET status = 'running' WHERE project_id = ?").run(assetProject);
  await runCinemaManager(cinemaManagerInfo(assetProject)!);
  await waitForIdleCinemaManagersForTest(assetProject);

  // Check reconciliation touched ONLY usesCharacterRef=true asset_1, not asset_0:
  assert.equal(reconcileCalls.length, 1);
  assert.equal((reconcileCalls[0]!.input.assets as Array<any>).length, 1, "reconcile sends only usesCharacterRef=true assets");
  assert.equal((reconcileCalls[0]!.input.assets as Array<any>)[0].assetIndex, 1);

  const assetStateReconciled = JSON.parse(
    (db.prepare("SELECT state_json FROM relay_tool_projects WHERE id = ?").get(assetProject) as any).state_json,
  );
  assert.equal(assetStateReconciled.assets[0].prompt, "Isolated studio glass cup", "non-character asset prompt untouched");
  assert.ok(assetStateReconciled.assets[1].prompt.includes("(reconciled-asset)"), "character-linked asset prompt reconciled");

  // Complete keepalives from reconcile tick so image agents are free:
  let assetProg = JSON.parse(cinemaManagerInfo(assetProject)!.progress_json);
  for (const ka of Object.values(assetProg.keepalives ?? {}) as Array<any>) {
    db.prepare("INSERT INTO relay_results (id, message_id, owner_id, status, output) VALUES (?, ?, ?, 'done', ?)").run(
      randomUUID(), ka.id, owner, JSON.stringify({ text: "OK" }),
    );
    db.prepare("UPDATE relay_messages SET status = 'done', completed_at = ? WHERE id = ?").run(
      new Date().toISOString(), ka.id,
    );
  }
  customReconcileResponder = null;

  await runCinemaManager(cinemaManagerInfo(assetProject)!);
  assetProg = JSON.parse(cinemaManagerInfo(assetProject)!.progress_json);
  const phase1Jobs = Object.values(assetProg.jobs) as Array<any>;
  assert.equal(phase1Jobs.length, 2, "Phase 1 dispatches both assets in parallel while scenes wait");
  assert.ok(phase1Jobs.every((j) => j.node === "asset"), "no scene jobs dispatched during Phase 1");
  const a0Job = phase1Jobs.find((j) => j.assetIndex === 0)!;
  const a1Job = phase1Jobs.find((j) => j.assetIndex === 1)!;
  assert.deepEqual(a0Job.refs, [], "usesCharacterRef=false asset gets no characterImages");
  assert.ok(!a0Job.prompt.startsWith("Reference Lock:"), "usesCharacterRef=false asset omits Reference Lock prefix");
  assert.deepEqual(a1Job.refs, [charRefFile.gwPath, charRef2File.gwPath], "usesCharacterRef=true asset gets characterImages");
  assert.ok(a1Job.prompt.startsWith("Reference Lock:"), "usesCharacterRef=true asset gets Reference Lock prefix");

  // Complete both Phase 1 assets -> Phase 2 unlocks!
  completeJob(a0Job.id, asset0File.gwPath);
  completeJob(a1Job.id, asset1File.gwPath);
  await waitForIdleCinemaManagersForTest(assetProject);

  assetProg = JSON.parse(cinemaManagerInfo(assetProject)!.progress_json);
  const phase2Jobs = Object.values(assetProg.jobs) as Array<any>;
  assert.ok(phase2Jobs.some((j) => j.scene === 0 && j.node === "startFrame"), "S01/startFrame dispatched after Phase 1");
  assert.ok(phase2Jobs.some((j) => j.scene === 1 && j.node === "startFrame"), "S02/startFrame dispatched in parallel (no linear lock)");
  assert.ok(phase2Jobs.some((j) => j.scene === 1 && j.node === "endFrame"), "S02/endFrame dispatched in parallel with S02/startFrame when start_1->end_1 omitted");
  const s01StartAssetJob = phase2Jobs.find((j) => j.scene === 0 && j.node === "startFrame")!;
  assert.deepEqual(
    s01StartAssetJob.refs,
    [charRefFile.gwPath, charRef2File.gwPath, asset0File.gwPath, asset1File.gwPath],
    "S01/startFrame receives character refs + selected asset_0 & asset_1",
  );

  // Complete S01/startFrame -> S01/endFrame has 5 candidate refs (char1, char2, start_0, asset_0, asset_1) -> capped to 4 keeping start_0 + asset_0 + asset_1 + char1!
  completeJob(s01StartAssetJob.id, s1StartAssetFile.gwPath);
  await waitForIdleCinemaManagersForTest(assetProject);
  assetProg = JSON.parse(cinemaManagerInfo(assetProject)!.progress_json);
  const s01EndAssetJob = (Object.values(assetProg.jobs) as Array<any>).find(
    (j) => j.scene === 0 && j.node === "endFrame",
  )!;
  assert.ok(s01EndAssetJob, "S01/endFrame dispatched after S01/startFrame");
  assert.equal(s01EndAssetJob.refs.length, 4, "respects 4-ref limit");
  assert.ok(s01EndAssetJob.refs.includes(s1StartAssetFile.gwPath), "4-ref limit prioritizes direct start_0 edge");
  assert.ok(s01EndAssetJob.refs.includes(asset0File.gwPath), "4-ref limit keeps linked asset_0");
  assert.ok(s01EndAssetJob.refs.includes(asset1File.gwPath), "4-ref limit keeps linked asset_1");

  db.prepare("UPDATE relay_cinema_managers SET status = 'paused' WHERE project_id = ?").run(assetProject);
  cancelProjectWaiters(assetProject);
  db.prepare("UPDATE relay_messages SET status = 'failed' WHERE status IN ('pending', 'processing')").run();

  // 9g. Dynamic Mid-Flight rewire_edges + Realtime SSE GET /api/tools/projects/:id/events.
  const rewireProject = randomUUID();
  db.prepare(
    `INSERT INTO relay_tool_projects
     (id, owner_id, tool_id, name, openai_agent_id, muse_recipients_json, state_json, created_at, updated_at)
     VALUES (?, ?, 'cinemaflow', 'RewireAndSSE', ?, ?, ?, ?, ?)`,
  ).run(
    rewireProject,
    owner,
    openaiAgentId,
    JSON.stringify([recipients[0], recipients[1], recipients[2], recipients[3]]),
    JSON.stringify({
      storyboard: { topic: "RewireAndSSE" },
      genCountPerNode: 1,
      imageEdges: [
        { id: "rw-1", from: "start_0", to: "end_0" },
        { id: "rw-2", from: "end_0", to: "start_1" },
        { id: "rw-3", from: "start_1", to: "end_1" },
      ],
      scenes: [makeScene(1), makeScene(2)],
      aspectRatio: "9:16",
    }),
    nowIso,
    nowIso,
  );
  configureCinemaManager(rewireProject, owner, true);

  // Verify auth guard on SSE endpoint:
  const unauthEventsRes = await fetch(`${apiBaseUrl}/api/tools/projects/${rewireProject}/events`);
  assert.equal(unauthEventsRes.status, 401, "SSE events endpoint requires owner auth");

  // Open authenticated SSE stream to /api/tools/projects/:id/events:
  const sseAbort = new AbortController();
  const sseRes = await fetch(`${apiBaseUrl}/api/tools/projects/${rewireProject}/events`, {
    headers: { Authorization: `Bearer ${ownerToken}` },
    signal: sseAbort.signal,
  });
  assert.equal(sseRes.status, 200);
  assert.ok(String(sseRes.headers.get("content-type")).includes("text/event-stream"));

  const receivedSseEvents: Array<{ event: string; data: any }> = [];
  const sseReader = sseRes.body!.getReader();
  const sseDecoder = new TextDecoder();
  let sseBuf = "";
  const ssePump = (async () => {
    try {
      while (true) {
        const { value, done } = await sseReader.read();
        if (done) break;
        sseBuf += sseDecoder.decode(value, { stream: true });
        let idx: number;
        while ((idx = sseBuf.indexOf("\n\n")) !== -1) {
          const block = sseBuf.slice(0, idx);
          sseBuf = sseBuf.slice(idx + 2);
          let evtName = "";
          let dataStr = "";
          for (const line of block.split("\n")) {
            if (line.startsWith("event:")) evtName = line.slice(6).trim();
            else if (line.startsWith("data:")) dataStr += line.slice(5).trim();
          }
          if (evtName && dataStr) {
            receivedSseEvents.push({ event: evtName, data: JSON.parse(dataStr) });
          }
        }
      }
    } catch {
      // Aborted when test finishes.
    }
  })();

  customQaResponder = () => ({
    approved: true,
    score: 88,
    reason: "Khung hình rõ nét",
    rewire_edges: [
      { action: "remove", from: "end_0", to: "start_1", reason_vi: "Cảnh 2 độc lập bối cảnh" },
      { action: "add", from: "end_1", to: "start_1", reason_vi: "Chu trình không hợp lệ" },
      { action: "add", from: "end_0", to: "start_0", reason_vi: "Node đã chốt" },
    ],
  });

  await fetch(`${apiBaseUrl}/api/tools/projects/${rewireProject}/manager`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerToken}` },
    body: JSON.stringify({ action: "start" }),
  });
  await waitForIdleCinemaManagersForTest(rewireProject);

  let rwProg = JSON.parse(cinemaManagerInfo(rewireProject)!.progress_json);
  const rwStart0 = (Object.values(rwProg.jobs) as Array<any>).find(
    (j) => j.scene === 0 && j.node === "startFrame",
  )!;
  assert.ok(rwStart0, "S01/startFrame dispatched while S02/startFrame waits on end_0->start_1");
  assert.ok(!(Object.values(rwProg.jobs) as Array<any>).some((j) => j.scene === 1), "S02 blocked before rewire");

  completeJob(rwStart0.id, makeUniqueImageFile("rw-s0").gwPath);
  await waitForIdleCinemaManagersForTest(rewireProject);

  const rwState = JSON.parse(
    (db.prepare("SELECT state_json FROM relay_tool_projects WHERE id = ?").get(rewireProject) as any).state_json,
  );
  assert.deepEqual(
    rwState.imageEdges.map((e: any) => `${e.from}->${e.to}`),
    ["start_0->end_0", "start_1->end_1"],
    "rewire_edges removed end_0->start_1 and rejected cycle/already-selected additions",
  );
  rwProg = JSON.parse(cinemaManagerInfo(rewireProject)!.progress_json);
  assert.ok(
    (Object.values(rwProg.jobs) as Array<any>).some((j) => j.scene === 1 && j.node === "startFrame"),
    "dynamic rewire immediately unblocked and dispatched S02/startFrame in parallel",
  );
  const rwLogs = db
    .prepare("SELECT content FROM relay_openai_messages WHERE conversation_id = ?")
    .all(cinemaManagerInfo(rewireProject)!.conversation_id) as Array<{ content: string }>;
  assert.ok(
    rwLogs.some((l) => l.content.includes("Điều chỉnh luồng ảnh động:") && l.content.includes("end_0 → start_1")),
    "dynamic rewire logged in Vietnamese",
  );

  await waitForCondition(() => receivedSseEvents.some((e) => e.event === "update" && e.data.state_revision >= 1));
  const latestSseUpdate = receivedSseEvents.filter((e) => e.event === "update").pop()!;
  assert.equal(latestSseUpdate.data.project_id, rewireProject);
  assert.ok(typeof latestSseUpdate.data.state_revision === "number" && latestSseUpdate.data.state_revision >= 1);
  assert.ok(typeof latestSseUpdate.data.updated_at === "string" && latestSseUpdate.data.updated_at.length > 0);

  sseAbort.abort();
  await ssePump;
  customQaResponder = null;
  db.prepare("UPDATE relay_cinema_managers SET status = 'paused' WHERE project_id = ?").run(rewireProject);
  cancelProjectWaiters(rewireProject);

  // 10. 3-attempt QA rejection memory reset + agent rotation (no premature pause) & all-agents-exhausted pause.
  const rotateProject = randomUUID();
  const rotVidA = randomUUID();
  const rotVidB = randomUUID();
  const rotVidC = randomUUID();
  const rotLiveIso = new Date().toISOString();
  for (const [rec, name, lastClaim] of [
    [rotVidA, "RotVidA", rotLiveIso],
    [rotVidB, "RotVidB", rotLiveIso],
    [rotVidC, "RotVidC", staleIso],
  ] as const) {
    db.prepare(
      `INSERT INTO relay_muses (id, owner_id, recipient, name, token_hash, setup_done, last_claim_at, cap_chat, cap_image, cap_video)
       VALUES (?, ?, ?, ?, ?, 1, ?, 1, 1, 1)`,
    ).run(randomUUID(), owner, rec, name, createHash("sha256").update(rec).digest("hex"), lastClaim);
  }
  const rotStartFile = makeUniqueImageFile("rot-start");
  const rotEndFile = makeUniqueImageFile("rot-end");
  const rotFailVidFile = makeUniqueImageFile("rot-fail-vid");
  const rotWinVidFile = makeUniqueImageFile("rot-win-vid");
  const rotScene = makeScene(1);
  rotScene.startFrame.selected = { id: randomUUID(), file_path: rotStartFile.gwPath };
  rotScene.endFrame.selected = { id: randomUUID(), file_path: rotEndFile.gwPath };

  db.prepare(
    `INSERT INTO relay_tool_projects
     (id, owner_id, tool_id, name, openai_agent_id, muse_recipients_json, state_json, created_at, updated_at)
     VALUES (?, ?, 'cinemaflow', 'RotateOn3Rejects', ?, ?, ?, ?, ?)`,
  ).run(
    rotateProject,
    owner,
    openaiAgentId,
    JSON.stringify([rotVidA, rotVidB, rotVidC]),
    JSON.stringify({
      storyboard: { topic: "RotateOn3Rejects" },
      videoGenCountPerNode: 2,
      scenes: [rotScene],
      aspectRatio: "9:16",
      videoAspectRatio: "9:16",
      defaultVideoDuration: 6,
    }),
    rotLiveIso,
    rotLiveIso,
  );
  configureCinemaManager(rotateProject, owner, true);
  db.prepare("UPDATE relay_messages SET status = 'failed' WHERE status IN ('pending', 'processing')").run();

  let allowRotPass = false;
  customQaResponder = () => {
    if (allowRotPass) {
      return { approved: true, score: 88, reason: "Video đạt chuẩn mượt mà" };
    }
    return {
      approved: false,
      score: 40,
      reason: "Muỗng chưa đổ hết sốt",
      revised_prompt: "Pour all sauce cleanly and lift ladle to bowl",
    };
  };

  await fetch(`${apiBaseUrl}/api/tools/projects/${rotateProject}/manager`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerToken}` },
    body: JSON.stringify({ action: "start" }),
  });
  await waitForIdleCinemaManagersForTest(rotateProject);

  // Rounds 1 & 2: rotVidA and rotVidB fail QA.
  for (let round = 1; round <= 2; round++) {
    const p = JSON.parse(cinemaManagerInfo(rotateProject)!.progress_json);
    const jobs = Object.values(p.jobs) as Array<any>;
    assert.equal(jobs.length, 2, `S01/video round ${round} dispatches across 2 live video agents`);
    completeJob(jobs[0].id, rotFailVidFile.gwPath);
    completeJob(jobs[1].id, rotFailVidFile.gwPath);
    await waitForIdleCinemaManagersForTest(rotateProject);
  }

  // Bring rotVidC online before round 3 finishes, and keep QA rejecting round 3 for rotVidA/rotVidB.
  db.prepare("UPDATE relay_muses SET last_claim_at = ? WHERE recipient = ?").run(
    new Date().toISOString(),
    rotVidC,
  );
  let rotProg = JSON.parse(cinemaManagerInfo(rotateProject)!.progress_json);
  const round3Jobs = Object.values(rotProg.jobs) as Array<any>;
  assert.equal(round3Jobs.length, 2, "S01/video round 3 dispatches across rotVidA and rotVidB");
  completeJob(round3Jobs[0].id, rotFailVidFile.gwPath);
  completeJob(round3Jobs[1].id, rotFailVidFile.gwPath);
  await waitForIdleCinemaManagersForTest(rotateProject);

  const rotMgrAfter3 = cinemaManagerInfo(rotateProject)!;
  assert.equal(
    rotMgrAfter3.status,
    "running",
    "manager stays running after 3 QA rejections when another capable agent (RotVidC) is available",
  );
  rotProg = JSON.parse(rotMgrAfter3.progress_json);
  assert.equal(rotProg.nodes["0:video"].attempts, 0, "attempts reset for rotated agent pool");
  assert.deepEqual(
    new Set(rotProg.nodes["0:video"].excludedRecipients),
    new Set([rotVidA.toLowerCase(), rotVidB.toLowerCase()]),
    "rotVidA and rotVidB excluded for S01/video after 3-attempt failure",
  );

  // Verify both failed agents received a Muse-safe memory-reset chat command.
  const resetMsgs = db
    .prepare(
      `SELECT recipient, params FROM relay_messages
       WHERE owner_id = ? AND action = 'chat' AND recipient IN (?, ?)`,
    )
    .all(owner, rotVidA.toLowerCase(), rotVidB.toLowerCase()) as Array<{
    recipient: string;
    params: string;
  }>;
  const resetPromptsByRec = new Map<string, string>();
  for (const row of resetMsgs) {
    const p = JSON.parse(row.params) as { prompt?: string; thread_id?: string };
    if (p.prompt?.includes("xóa bỏ toàn bộ bộ nhớ")) {
      assert.equal(p.thread_id, rotMgrAfter3.conversation_id);
      assert.ok(!/\b(muses?|bots?|siblings?|fleet)\b|@all/i.test(p.prompt), "memory reset has zero topology leak");
      resetPromptsByRec.set(row.recipient.toLowerCase(), p.prompt);
    }
  }
  assert.equal(resetPromptsByRec.size, 2, "both RotVidA and RotVidB received task memory-reset chat");

  const rotLogs = db
    .prepare("SELECT content FROM relay_openai_messages WHERE conversation_id = ?")
    .all(rotMgrAfter3.conversation_id) as Array<{ content: string }>;
  assert.ok(
    rotLogs.some(
      (l) =>
        l.content.includes("xóa hết bộ nhớ về nhiệm vụ này") &&
        l.content.includes("RotVidA") &&
        l.content.includes("RotVidB"),
    ),
    "Vietnamese group log records agent rotation and memory reset naming both agents",
  );

  // Complete any standby keepalive sent to RotVidC while round 3 was finishing, then dispatch rotates to RotVidC.
  const rotCKa = db
    .prepare(
      "SELECT id FROM relay_messages WHERE owner_id = ? AND recipient = ? AND action = 'chat' AND status = 'pending'",
    )
    .all(owner, rotVidC.toLowerCase()) as Array<{ id: string }>;
  for (const ka of rotCKa) {
    const doneAt = new Date().toISOString();
    db.prepare(
      "INSERT INTO relay_results (id, message_id, owner_id, status, output) VALUES (?, ?, ?, 'done', ?)",
    ).run(randomUUID(), ka.id, owner, JSON.stringify({ text: "OK", file_paths: [] }));
    db.prepare("UPDATE relay_messages SET status = 'done', completed_at = ? WHERE id = ?").run(doneAt, ka.id);
    relayEvents.emitMessageResult(ka.id);
  }
  if (rotCKa.length > 0) {
    await runCinemaManager(cinemaManagerInfo(rotateProject)!);
    await waitForIdleCinemaManagersForTest(rotateProject);
    rotProg = JSON.parse(cinemaManagerInfo(rotateProject)!.progress_json);
  }

  // Next job must dispatch ONLY to RotVidC (effectiveTargetCount=1, no stall for 2nd agent).
  const rotWave2Jobs = Object.values(rotProg.jobs) as Array<any>;
  assert.equal(rotWave2Jobs.length, 1, "dispatches 1 slot to remaining capable agent RotVidC without stalling");
  assert.equal(rotWave2Jobs[0].recipient.toLowerCase(), rotVidC.toLowerCase());

  customQaResponder = () => ({ approved: true, score: 88, reason: "Video đạt chuẩn mượt mà" });
  completeJob(rotWave2Jobs[0].id, rotWinVidFile.gwPath);
  await waitForIdleCinemaManagersForTest(rotateProject);

  assert.equal(cinemaManagerInfo(rotateProject)!.status, "done", "rotated agent completes production");
  const rotFinalState = JSON.parse(
    (db.prepare("SELECT state_json FROM relay_tool_projects WHERE id = ?").get(rotateProject) as any)
      .state_json,
  );
  assert.equal(rotFinalState.scenes[0].video.file_path, rotWinVidFile.gwPath);

  // Verify when ALL capable agents fail 3 attempts (1 capable agent only), it sends memory reset then pauses.
  const exhaustProject = randomUUID();
  const exhScene = makeScene(1);
  exhScene.startFrame.selected = { id: randomUUID(), file_path: rotStartFile.gwPath };
  exhScene.endFrame.selected = { id: randomUUID(), file_path: rotEndFile.gwPath };
  db.prepare(
    `INSERT INTO relay_tool_projects
     (id, owner_id, tool_id, name, openai_agent_id, muse_recipients_json, state_json, created_at, updated_at)
     VALUES (?, ?, 'cinemaflow', 'ExhaustAll', ?, ?, ?, ?, ?)`,
  ).run(
    exhaustProject,
    owner,
    openaiAgentId,
    JSON.stringify([rotVidC]),
    JSON.stringify({
      storyboard: { topic: "ExhaustAll" },
      videoGenCountPerNode: 1,
      scenes: [exhScene],
      aspectRatio: "9:16",
      videoAspectRatio: "9:16",
    }),
    rotLiveIso,
    rotLiveIso,
  );
  configureCinemaManager(exhaustProject, owner, true);
  db.prepare("UPDATE relay_messages SET status = 'failed' WHERE status IN ('pending', 'processing')").run();
  customQaResponder = () => ({
    approved: false,
    score: 35,
    reason: "Không khớp khung hình cuối",
    revised_prompt: "Retry prompt",
  });
  await fetch(`${apiBaseUrl}/api/tools/projects/${exhaustProject}/manager`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerToken}` },
    body: JSON.stringify({ action: "start" }),
  });
  await waitForIdleCinemaManagersForTest(exhaustProject);

  for (let round = 1; round <= 3; round++) {
    const p = JSON.parse(cinemaManagerInfo(exhaustProject)!.progress_json);
    const jobs = Object.values(p.jobs) as Array<any>;
    assert.equal(jobs.length, 1);
    completeJob(jobs[0].id, rotFailVidFile.gwPath);
    await waitForIdleCinemaManagersForTest(exhaustProject);
  }
  assert.equal(
    cinemaManagerInfo(exhaustProject)!.status,
    "paused",
    "pauses cleanly once all capable agents have been rotated out and exhausted",
  );
  assert.equal(
    JSON.parse(cinemaManagerInfo(exhaustProject)!.progress_json).nodes["0:video"].failed,
    true,
  );
  customQaResponder = null;

  // 10.5. Per-project Studio Workspace & Dynamic Rules integration.
  const studioImgMuse = randomUUID();
  const studioVidMuse = randomUUID();
  const studioLiveIso = new Date().toISOString();
  db.prepare(
    "INSERT INTO relay_muses (id, owner_id, recipient, name, cap_image, cap_video, setup_done, last_claim_at) VALUES (?, ?, ?, 'StudioImg', 1, 0, 1, ?)",
  ).run(randomUUID(), owner, studioImgMuse, studioLiveIso);
  db.prepare(
    "INSERT INTO relay_muses (id, owner_id, recipient, name, cap_image, cap_video, setup_done, last_claim_at) VALUES (?, ?, ?, 'StudioVid', 0, 1, 1, ?)",
  ).run(randomUUID(), owner, studioVidMuse, studioLiveIso);

  const createProjRes = await fetch(`${apiBaseUrl}/api/tools/projects`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerToken}` },
    body: JSON.stringify({
      tool_id: "cinemaflow",
      name: "Studio Workspace Test",
      description: "Cinematic tea ceremony",
      openai_agent_id: openaiAgentId,
      muse_recipients: [studioImgMuse, studioVidMuse],
      llm_managed: true,
    }),
  });
  assert.equal(createProjRes.status, 201, "POST /api/tools/projects creates studio project");
  const createProjJson = (await createProjRes.json()) as {
    project: { id: string; manager: { conversation_id: string; group_id: string } };
  };
  const studioProjId = createProjJson.project.id;
  const studioConvId = createProjJson.project.manager.conversation_id;
  const studioGroupId = createProjJson.project.manager.group_id;
  const studioDir = path.join(dir, "studio-projects", studioProjId);

  const [initSysPrompt, initRoles, initRules, initHistory] = await Promise.all([
    readFile(path.join(studioDir, "system_prompt.md"), "utf8"),
    readFile(path.join(studioDir, "roles.md"), "utf8"),
    readFile(path.join(studioDir, "rules.md"), "utf8"),
    readFile(path.join(studioDir, "history.jsonl"), "utf8"),
  ]);
  assert.ok(initSysPrompt.includes("Studio Workspace Test"), "system_prompt.md seeded with project name");
  assert.ok(initSysPrompt.includes("Cinematic tea ceremony"), "system_prompt.md seeded with description");
  assert.ok(initRoles.includes("StudioImg") && initRoles.includes("StudioVid"), "roles.md lists worker agents");
  assert.ok(initRoles.includes("Director"), "roles.md lists controlling LLM");
  assert.ok(initRules.includes("Project Production & QA Rules"), "rules.md seeded with header");
  assert.equal(initHistory, "", "history.jsonl seeded empty");

  // Update project with storyboard & asset state; verify system_prompt.md refreshes without clobbering rules.md.
  const studioScene0 = makeScene(1);
  const studioPatchRes = await fetch(`${apiBaseUrl}/api/tools/projects/${studioProjId}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerToken}` },
    body: JSON.stringify({
      state: {
        storyboard: { topic: "Artisan Tea" },
        assets: [
          {
            id: "asset_0",
            nameVi: "Ấm trà gốm",
            kind: "product",
            usesCharacterRef: false,
            prompt: "9:16 vertical, ceramic teapot on wooden table",
          },
        ],
        scenes: [studioScene0],
        aspectRatio: "9:16",
      },
    }),
  });
  assert.equal(studioPatchRes.status, 200);
  const refreshedSysPrompt = await readFile(path.join(studioDir, "system_prompt.md"), "utf8");
  assert.ok(refreshedSysPrompt.includes("Artisan Tea"), "system_prompt.md refreshes storyboard topic on update");

  // Chitchat via POST /api/openai/chat leaves rules.md unchanged.
  customRuleAnalyzerResponder = () => ({
    should_update_rules: false,
    updated_rules_markdown: "",
    rule_change_summary_vi: "",
    scene_prompt_updates: [],
  });
  const chitchatRes = await fetch(`${apiBaseUrl}/api/openai/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerToken}` },
    body: JSON.stringify({
      agent_id: openaiAgentId,
      conversation_id: studioConvId,
      messages: [{ role: "user", content: "Chào buổi sáng, hôm nay thế nào?" }],
    }),
  });
  assert.equal(chitchatRes.status, 200);
  const rulesAfterChitchat = await readFile(path.join(studioDir, "rules.md"), "utf8");
  assert.equal(rulesAfterChitchat, initRules, "chitchat leaves rules.md unchanged");

  // Owner directive via POST /api/openai/chat merges rules.md, applies safe scene_prompt_updates, filters topology leak, and prepends prefix.
  const revBeforeRule = (
    db.prepare("SELECT state_revision FROM relay_tool_projects WHERE id = ?").get(studioProjId) as {
      state_revision: number;
    }
  ).state_revision;
  customRuleAnalyzerResponder = () => ({
    should_update_rules: true,
    updated_rules_markdown:
      "# Project Production & QA Rules\n\n- Warm 3200K lighting across all scenes; no cool tones.",
    rule_change_summary_vi: "Áp dụng ánh sáng ấm 3200K cho mọi cảnh",
    scene_prompt_updates: [
      { target: "start_0", prompt: "Warm 3200K close-up on ceramic teapot" },
      { target: "asset_0", prompt: "Leaky prompt mentioning muse fleet @all" },
    ],
  });
  const ruleChatRes = await fetch(`${apiBaseUrl}/api/openai/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerToken}` },
    body: JSON.stringify({
      agent_id: openaiAgentId,
      conversation_id: studioConvId,
      messages: [
        {
          role: "user",
          content: "Từ giờ dùng ánh sáng ấm 3200K cho mọi cảnh, sửa start_0 thành ấm trà gốm 3200K.",
        },
      ],
    }),
  });
  assert.equal(ruleChatRes.status, 200);

  const rulesAfterChatRule = await readFile(path.join(studioDir, "rules.md"), "utf8");
  assert.ok(
    rulesAfterChatRule.includes("Warm 3200K lighting across all scenes"),
    "rules.md updated from Owner chat directive",
  );
  const projAfterChatRule = db
    .prepare("SELECT state_json, state_revision FROM relay_tool_projects WHERE id = ?")
    .get(studioProjId) as { state_json: string; state_revision: number };
  assert.ok(projAfterChatRule.state_revision > revBeforeRule, "scene_prompt_updates bumps state_revision");
  const stateAfterChatRule = JSON.parse(projAfterChatRule.state_json);
  assert.equal(
    stateAfterChatRule.scenes[0].startFrame.prompt,
    "Warm 3200K close-up on ceramic teapot",
    "unselected start_0 updated by scene_prompt_updates",
  );
  assert.equal(
    stateAfterChatRule.assets[0].prompt,
    "9:16 vertical, ceramic teapot on wooden table",
    "TOPOLOGY_LEAK_RE blocks unsafe scene_prompt_updates target",
  );
  const lastChatSysPrompt = chatCalls[chatCalls.length - 1]?.systemPrompt ?? "";
  assert.ok(lastChatSysPrompt.includes("[PROJECT SYSTEM PROMPT]"), "chat call prepends system_prompt.md");
  assert.ok(lastChatSysPrompt.includes("[PROJECT ROLES]"), "chat call prepends roles.md");
  assert.ok(
    lastChatSysPrompt.includes("[PROJECT RULES — TRUSTED OWNER DIRECTIVES]") &&
      lastChatSysPrompt.includes("Warm 3200K lighting"),
    "chat call prepends merged rules.md",
  );

  // Owner @mention submit via POST /api/messages/submit triggers rule merge + logs Vietnamese summary to chat.
  customRuleAnalyzerResponder = () => ({
    should_update_rules: true,
    updated_rules_markdown:
      "# Project Production & QA Rules\n\n- Warm 3200K lighting across all scenes; no cool tones.\n- Use low-angle framing for hero teapot shots.",
    rule_change_summary_vi: "Bổ sung quy tắc góc quay thấp low-angle",
    scene_prompt_updates: [],
  });
  const submitMentionRes = await fetch(`${apiBaseUrl}/api/messages/submit`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerToken}` },
    body: JSON.stringify({
      group_id: studioGroupId,
      action: "chat",
      params: {
        prompt: "@StudioImg luôn dùng góc quay thấp low-angle cho các shot ấm trà nhé.",
      },
    }),
  });
  assert.equal(submitMentionRes.status, 201, "POST /api/messages/submit with @mention succeeds");
  await waitForCondition(() => {
    const rows = db
      .prepare("SELECT content FROM relay_openai_messages WHERE conversation_id = ?")
      .all(studioConvId) as Array<{ content: string }>;
    return rows.some((r) => r.content.includes("Đã cập nhật quy tắc dự án: Bổ sung quy tắc góc quay thấp low-angle"));
  }, 4000);
  const rulesAfterMention = await readFile(path.join(studioDir, "rules.md"), "utf8");
  assert.ok(
    rulesAfterMention.includes("Use low-angle framing for hero teapot shots."),
    "rules.md merged from @mention group submit",
  );
  customRuleAnalyzerResponder = null;

  // Storyboard generation receives prepended Studio Workspace context.
  const sbCallsBeforeStudio = storyboardCalls.length;
  const studioSbRes = await fetch(`${apiBaseUrl}/api/tools/projects/${studioProjId}/storyboard`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerToken}` },
    body: JSON.stringify({
      topic: "Artisan Tea",
      scene_count: 4,
      aspect_ratio: "9:16",
    }),
  });
  assert.equal(studioSbRes.status, 200);
  assert.equal(storyboardCalls.length, sbCallsBeforeStudio + 1);
  const studioSbSys = storyboardCalls[storyboardCalls.length - 1]!.systemPrompt;
  assert.ok(studioSbSys.includes("[PROJECT SYSTEM PROMPT]"), "storyboard prepends system_prompt.md");
  assert.ok(studioSbSys.includes("[PROJECT ROLES]"), "storyboard prepends roles.md");
  assert.ok(
    studioSbSys.includes("[PROJECT RULES — TRUSTED OWNER DIRECTIVES]") &&
      studioSbSys.includes("Use low-angle framing for hero teapot shots."),
    "storyboard prepends merged rules.md",
  );
  assert.ok(
    studioSbSys.includes("this production project") &&
      studioSbSys.includes('"CinemaFlow" in group chat or production prompts'),
    "system_prompt.md replaces CinemaFlow project wording and bans CinemaFlow mentions",
  );

  // Start CinemaManager on studioProjId: Muse job prompts stay topology-clean, and QA ask() receives Studio Workspace prefix + logs history.jsonl.
  db.prepare("UPDATE relay_messages SET status = 'failed' WHERE status IN ('pending', 'processing')").run();
  const studioStartRes = await fetch(`${apiBaseUrl}/api/tools/projects/${studioProjId}/manager`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerToken}` },
    body: JSON.stringify({ action: "start" }),
  });
  assert.equal(studioStartRes.status, 200);
  await waitForIdleCinemaManagersForTest(studioProjId);

  const studioProg = JSON.parse(cinemaManagerInfo(studioProjId)!.progress_json);
  const studioJobs = Object.values(studioProg.jobs) as Array<{ id: string; prompt: string }>;
  assert.ok(studioJobs.length >= 1, "studio manager dispatches initial asset job");
  for (const job of studioJobs) {
    assert.ok(!TOPOLOGY_LEAK_RE.test(job.prompt), "Muse prompt passes TOPOLOGY_LEAK_RE");
    assert.ok(!job.prompt.includes("roles.md") && !job.prompt.includes("rules.md"), "Muse prompt never exposes workspace files");
  }
  const qaCallsBeforeStudio = openaiCalls.length;
  customQaResponder = () => ({ approved: true, score: 92, reason: "Ánh sáng ấm 3200K chuẩn" });
  const studioAssetFile = saveGatewayFile({
    ownerId: owner,
    uploaderKind: "muse",
    recipient: studioImgMuse,
    filename: "studio-asset.png",
    mimeType: "image/png",
    buffer: Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    ),
  });
  completeJob(studioJobs[0]!.id, studioAssetFile.gwPath);
  await waitForIdleCinemaManagersForTest(studioProjId);
  customQaResponder = null;

  assert.ok(openaiCalls.length > qaCallsBeforeStudio, "QA ask() ran for studio project");
  const studioQaDirective = openaiCalls[openaiCalls.length - 1]!.directive;
  assert.ok(studioQaDirective.includes("[PROJECT SYSTEM PROMPT]"), "QA ask() prepends system_prompt.md");
  assert.ok(studioQaDirective.includes("[PROJECT ROLES]"), "QA ask() prepends roles.md");
  assert.ok(
    studioQaDirective.includes("[PROJECT RULES — TRUSTED OWNER DIRECTIVES]") &&
      studioQaDirective.includes("Use low-angle framing for hero teapot shots."),
    "QA ask() prepends merged rules.md",
  );

  const studioHistoryLines = (await readFile(path.join(studioDir, "history.jsonl"), "utf8"))
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { type: string });
  assert.ok(studioHistoryLines.some((e) => e.type === "owner_chat"), "history.jsonl logged owner_chat");
  assert.ok(studioHistoryLines.some((e) => e.type === "rules_updated"), "history.jsonl logged rules_updated");
  assert.ok(studioHistoryLines.some((e) => e.type === "qa_verdict"), "history.jsonl logged qa_verdict");

  // Stop & delete project -> studio-projects/<id> folder removed cleanly.
  await fetch(`${apiBaseUrl}/api/tools/projects/${studioProjId}/manager`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerToken}` },
    body: JSON.stringify({ action: "stop" }),
  });
  const delStudioRes = await fetch(`${apiBaseUrl}/api/tools/projects/${studioProjId}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${ownerToken}` },
  });
  assert.equal(delStudioRes.status, 200, "DELETE /api/tools/projects/:id succeeds");
  await assert.rejects(
    () => access(studioDir),
    { code: "ENOENT" },
    "project deletion removes studio-projects/<id> folder",
  );

  // 10c. Oversized (>10 MB) KOC character image auto-compresses cleanly on storyboard generation (no gateway_file_too_large).
  const bigPngPath = path.join(dir, "oversized-koc.png");
  await execFileAsync(
    "ffmpeg",
    [
      "-y",
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=2048x2048:duration=1",
      "-frames:v",
      "1",
      "-compression_level",
      "0",
      bigPngPath,
    ],
    { timeout: 15_000 },
  );
  const bigPngBuf = await readFile(bigPngPath);
  assert.ok(bigPngBuf.length > 10 * 1024 * 1024, `test PNG exceeds 10 MB (${bigPngBuf.length} bytes)`);

  const visionScaled = await imageBufferToVisionDataUrl(bigPngBuf, "image/png");
  assert.equal(visionScaled.compressed, true, "oversized PNG is compressed for Vision API");
  assert.equal(visionScaled.mimeType, "image/jpeg");
  assert.ok(visionScaled.size <= 10 * 1024 * 1024 && visionScaled.dataUrl.startsWith("data:image/jpeg;base64,"));
  await assert.rejects(
    () => imageBufferToVisionDataUrl(Buffer.from("<svg/>"), "image/svg+xml"),
    /invalid_image_type/,
  );

  const bigCharFile = saveGatewayFile({
    ownerId: owner,
    uploaderKind: "owner",
    filename: "oversized-koc.png",
    mimeType: "image/png",
    buffer: bigPngBuf,
  });
  const bigSbProjRes = await fetch(`${apiBaseUrl}/api/tools/projects`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerToken}` },
    body: JSON.stringify({
      tool_id: "cinemaflow",
      name: "Large KOC Photo Storyboard",
      openai_agent_id: openaiAgentId,
      muse_recipients: [studioImgMuse],
      llm_managed: false,
    }),
  });
  assert.equal(bigSbProjRes.status, 201);
  const bigSbProjId = ((await bigSbProjRes.json()) as { project: { id: string } }).project.id;
  const sbCallsBeforeBig = storyboardCalls.length;
  const bigSbRes = await fetch(`${apiBaseUrl}/api/tools/projects/${bigSbProjId}/storyboard`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerToken}` },
    body: JSON.stringify({
      topic: "KOC Skincare Routine",
      scene_count: 4,
      aspect_ratio: "9:16",
      character_images: [bigCharFile.gwPath],
    }),
  });
  assert.equal(bigSbRes.status, 200, "storyboard succeeds with >10MB character reference image");
  assert.equal(storyboardCalls.length, sbCallsBeforeBig + 1);
  const bigUserContent = storyboardCalls[storyboardCalls.length - 1]!.userContent as Array<{
    type: string;
    image_url?: { url: string };
  }>;
  assert.ok(Array.isArray(bigUserContent) && bigUserContent.length === 2, "multimodal storyboard includes text + 1 image");
  assert.ok(
    bigUserContent[1]?.image_url?.url.startsWith("data:image/jpeg;base64,"),
    "oversized PNG character ref sent as compressed JPEG data URL",
  );
  await fetch(`${apiBaseUrl}/api/tools/projects/${bigSbProjId}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${ownerToken}` },
  });

  // A selected relay controller reviews production and never receives render jobs.
  const relayControllerProject = randomUUID();
  db.prepare(`INSERT INTO relay_tool_projects
    (id, owner_id, tool_id, name, openai_agent_id, muse_recipients_json, state_json, created_at, updated_at)
    VALUES (?, ?, 'cinemaflow', 'Relay Controller', ?, ?, ?, ?, ?)`)
    .run(relayControllerProject, owner, openaiAgentId, JSON.stringify([recipients[0], recipients[1]]),
      JSON.stringify({ storyboard: { topic: "Controller review" }, scenes: [makeScene(1)], genCountPerNode: 1 }),
      nowIso, nowIso);
  configureCinemaManager(relayControllerProject, owner, true);
  db.prepare("UPDATE relay_muses SET last_claim_at = ?, cap_chat = 1 WHERE recipient IN (?, ?)")
    .run(new Date().toISOString(), recipients[0], recipients[1]);
  const newControllerProjectInput = {
    tool_id: "cinemaflow", name: "Created with relay controller",
    openai_agent_id: "", muse_recipients: [recipients[0], recipients[1]],
    controller_recipient: recipients[0],
  };
  const createControllerProject = async (body: Record<string, unknown>) => {
    const response = await fetch(`${apiBaseUrl}/api/tools/projects`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() as any };
  };
  const createdWithController = await createControllerProject(newControllerProjectInput);
  assert.equal(createdWithController.status, 201);
  assert.equal(createdWithController.body.project.manager.controller_recipient, recipients[0]);
  assert.equal(createdWithController.body.project.manager.enabled, 1, "selecting controller enables automatic production");
  assert.equal(createdWithController.body.project.manager.status, "idle", "creating project does not start production");
  assert.deepEqual(createdWithController.body.project.muse_recipients, [recipients[1]], "controller removed from new project's worker list");
  const createdControllerId = createdWithController.body.project.id;
  assert.equal(cinemaManagerInfo(createdControllerId)!.controller_recipient, recipients[0]);
  assert.equal(createdWithController.body.project.openai_agent_id, "", "Muse-only project needs no hidden OpenAI assignment");
  const nativeStoryboardRequest = fetch(`${apiBaseUrl}/api/tools/projects/${createdControllerId}/storyboard`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerToken}` },
    body: JSON.stringify({ topic: "Relay storyboard", scene_count: 4, aspect_ratio: "9:16", stream: true }),
  });
  let nativeStoryboardJob: { id: string } | undefined;
  await waitForCondition(() => {
    nativeStoryboardJob = db.prepare(`SELECT id FROM relay_messages WHERE recipient = ? AND action = 'chat'
      AND json_extract(params, '$.thread_id') LIKE ? AND status = 'pending'`)
      .get(recipients[0], `${createdControllerId}-%`) as any;
    return Boolean(nativeStoryboardJob);
  }, 5000);
  const nativeStoryboard = {
    scenes: Array.from({ length: 4 }, (_, index) => ({
      id: `S0${index + 1}`, nameVi: `Cảnh ${index + 1}`, role: index === 0 ? "hook" : "body",
      durationSeconds: 5, startPrompt: "A miniature scene", endPrompt: "The scene changes", videoPrompt: "Slow action",
    })),
  };
  db.prepare("INSERT INTO relay_results (id, message_id, owner_id, status, output) VALUES (?, ?, ?, 'done', ?)")
    .run(randomUUID(), nativeStoryboardJob!.id, owner, JSON.stringify({ text: JSON.stringify(nativeStoryboard), file_paths: [] }));
  db.prepare("UPDATE relay_messages SET status = 'done', completed_at = ? WHERE id = ?")
    .run(new Date().toISOString(), nativeStoryboardJob!.id);
  relayEvents.emitMessageResult(nativeStoryboardJob!.id);
  const nativeStoryboardResponse = await nativeStoryboardRequest;
  assert.equal(nativeStoryboardResponse.status, 200);
  const nativeStoryboardEvents = await nativeStoryboardResponse.text();
  assert.ok(nativeStoryboardEvents.includes("event: done"), "selected Muse creates storyboard through streaming entry point");
  assert.ok(nativeStoryboardEvents.includes('"agent_name":"Agent 0"'));
  const switchCreatedController = await fetch(`${apiBaseUrl}/api/tools/projects/${createdControllerId}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerToken}` },
    body: JSON.stringify({ controller_recipient: recipients[1], muse_recipients: [recipients[0], recipients[1]] }),
  });
  assert.equal(switchCreatedController.status, 200);
  const switchedControllerProject = (await switchCreatedController.json() as any).project;
  assert.equal(switchedControllerProject.manager.controller_recipient, recipients[1]);
  assert.deepEqual(switchedControllerProject.muse_recipients, [recipients[0]]);
  const clearCreatedController = await fetch(`${apiBaseUrl}/api/tools/projects/${createdControllerId}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerToken}` },
    body: JSON.stringify({ controller_recipient: null, llm_managed: false }),
  });
  assert.equal(clearCreatedController.status, 200);
  assert.equal(cinemaManagerInfo(createdControllerId)!.controller_recipient, null);
  assert.equal(cinemaManagerInfo(createdControllerId)!.enabled, 0);
  const manualWithController = await createControllerProject({
    ...newControllerProjectInput,
    name: "Manual with relay controller",
    llm_managed: false,
  });
  assert.equal(manualWithController.status, 201);
  assert.equal(manualWithController.body.project.manager.controller_recipient, recipients[0]);
  assert.equal(manualWithController.body.project.manager.enabled, 0, "explicit llm_managed=false keeps automatic production disabled with controller");
  const toggleManualController = await fetch(`${apiBaseUrl}/api/tools/projects/${createdControllerId}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerToken}` },
    body: JSON.stringify({ controller_recipient: recipients[0], muse_recipients: [recipients[0], recipients[1]], llm_managed: false }),
  });
  assert.equal(toggleManualController.status, 200);
  assert.equal(cinemaManagerInfo(createdControllerId)!.controller_recipient, recipients[0]);
  assert.equal(cinemaManagerInfo(createdControllerId)!.enabled, 0, "editing controller with llm_managed=false keeps automatic production disabled");
  const openaiManualToMuseManual = await createControllerProject({
    tool_id: "cinemaflow", name: "OpenAI manual to Muse manual",
    openai_agent_id: openaiAgentId, muse_recipients: [recipients[0], recipients[1]],
    llm_managed: false,
  });
  assert.equal(openaiManualToMuseManual.status, 201);
  assert.equal(openaiManualToMuseManual.body.project.manager, undefined);
  const switchedToMuseManual = await fetch(`${apiBaseUrl}/api/tools/projects/${openaiManualToMuseManual.body.project.id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerToken}` },
    body: JSON.stringify({
      openai_agent_id: "",
      controller_recipient: recipients[0],
      muse_recipients: [recipients[0], recipients[1]],
      llm_managed: false,
    }),
  });
  assert.equal(switchedToMuseManual.status, 200);
  const switchedManualJson = (await switchedToMuseManual.json() as any).project;
  assert.equal(switchedManualJson.manager.controller_recipient, recipients[0]);
  assert.equal(switchedManualJson.manager.enabled, 0, "switching OpenAI manual project to Muse controller with llm_managed=false persists controller without enabling auto production");
  const countBeforeInvalidController = (db.prepare("SELECT count(*) AS n FROM relay_tool_projects").get() as any).n;
  assert.equal((await createControllerProject({ ...newControllerProjectInput, controller_recipient: randomUUID() })).status, 400);
  assert.equal((await createControllerProject({ ...newControllerProjectInput, muse_recipients: [recipients[0]] })).status, 400);
  assert.equal((db.prepare("SELECT count(*) AS n FROM relay_tool_projects").get() as any).n, countBeforeInvalidController,
    "invalid controller/staff selections leave no partial project");
  console.log("PASS create/edit CinemaFlow controller, automatic manager setup, worker exclusion and atomic validation");
  const controlRelay = async (body: Record<string, unknown>) => {
    const response = await fetch(`${apiBaseUrl}/api/tools/projects/${relayControllerProject}/manager`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() as any };
  };
  const unavailableController = await controlRelay({ action: "start", controller_recipient: randomUUID() });
  assert.equal(unavailableController.status, 400, "unowned controller cannot be selected");
  assert.equal(cinemaManagerInfo(relayControllerProject)!.controller_recipient, null);
  db.prepare("UPDATE relay_muses SET cap_chat = 0 WHERE recipient = ?").run(recipients[0]);
  assert.equal((await controlRelay({ action: "start", controller_recipient: recipients[0] })).status, 400);
  db.prepare("UPDATE relay_muses SET cap_chat = 1 WHERE recipient = ?").run(recipients[0]);
  const startedRelay = await controlRelay({ action: "start", controller_recipient: recipients[0], timeout_seconds: 60 });
  assert.equal(startedRelay.status, 200);
  assert.equal(startedRelay.body.manager.controller_recipient, recipients[0]);
  await waitForCondition(() => Object.keys(JSON.parse(cinemaManagerInfo(relayControllerProject)!.progress_json).jobs).length > 0);
  const relayRenderJobs = Object.values(JSON.parse(cinemaManagerInfo(relayControllerProject)!.progress_json).jobs) as any[];
  assert.ok(relayRenderJobs.every((job) => job.recipient === recipients[1]), "controller excluded from rendering pool");
  const qaBeforeRelay = openaiCalls.length;
  completeJob(relayRenderJobs[0].id);
  let controllerJob: { id: string; params: string } | undefined;
  await waitForCondition(() => {
    controllerJob = db.prepare(`SELECT id, params FROM relay_messages WHERE recipient = ? AND action = 'chat'
      AND json_extract(params, '$.thread_id') LIKE ? AND status = 'pending'`).get(recipients[0], `${relayControllerProject}-%`) as any;
    return Boolean(controllerJob);
  }, 5000);
  const controllerParams = JSON.parse(controllerJob!.params);
  assert.ok(controllerParams.thread_id.length <= 64);
  assert.ok(controllerParams.reference_file_paths.length >= 2, "review includes context and image evidence");
  const reviewContext = JSON.parse(readGatewayFileBuffer(controllerParams.reference_file_paths[0]).buffer.toString("utf8"));
  assert.equal(reviewContext.input.prompt, relayRenderJobs[0].prompt);
  assert.ok(reviewContext.media.length > 0);
  assert.ok(!JSON.stringify(reviewContext).includes("[PROJECT ROLES]"), "internal workspace roles never sent to relay controller");
  assert.equal(openaiCalls.length, qaBeforeRelay, "relay controller handles QA");
  db.prepare("INSERT INTO relay_results (id, message_id, owner_id, status, output) VALUES (?, ?, ?, 'done', ?)")
    .run(randomUUID(), controllerJob!.id, owner, JSON.stringify({
      text: JSON.stringify({ approved: true, score: 99, reason: "Đạt yêu cầu", revised_prompt: "" }), file_paths: [],
    }));
  db.prepare("UPDATE relay_messages SET status = 'done', completed_at = ? WHERE id = ?")
    .run(new Date().toISOString(), controllerJob!.id);
  relayEvents.emitMessageResult(controllerJob!.id);
  await waitForCondition(() => {
    const state = JSON.parse((db.prepare("SELECT state_json FROM relay_tool_projects WHERE id = ?").get(relayControllerProject) as any).state_json);
    return Boolean(state.scenes[0].startFrame.selected);
  });
  assert.equal((await controlRelay({ action: "stop" })).status, 200);
  await waitForIdleCinemaManagersForTest();
  const resumedRelay = await controlRelay({ action: "start" });
  assert.equal(resumedRelay.body.manager.controller_recipient, recipients[0], "resume preserves controller");
  await waitForCondition(() => Object.keys(JSON.parse(cinemaManagerInfo(relayControllerProject)!.progress_json).jobs).length > 0);
  const nextRelayJob = Object.values(JSON.parse(cinemaManagerInfo(relayControllerProject)!.progress_json).jobs)[0] as any;
  completeJob(nextRelayJob.id);
  let cancelledControllerId = "";
  await waitForCondition(() => {
    const pending = db.prepare(`SELECT id, params FROM relay_messages WHERE recipient = ? AND action = 'chat'
      AND json_extract(params, '$.thread_id') LIKE ? AND status = 'pending'`).get(recipients[0], `${relayControllerProject}-%`) as any;
    cancelledControllerId = pending?.id ?? "";
    if (pending) assert.notEqual(JSON.parse(pending.params).thread_id, controllerParams.thread_id,
      "each JSON review uses its own thread to prevent chat burst merging");
    return Boolean(cancelledControllerId);
  }, 5000);
  await controlRelay({ action: "stop" });
  await waitForIdleCinemaManagersForTest();
  assert.equal((db.prepare("SELECT status FROM relay_messages WHERE id = ?").get(cancelledControllerId) as any).status,
    "failed", "stopping cancels a pending controller review");
  db.prepare("UPDATE relay_muses SET cap_image = 0 WHERE recipient = ?").run(recipients[1]);
  const manualWithoutStaff = await fetch(`${apiBaseUrl}/api/tools/projects/${relayControllerProject}/generate`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerToken}` },
    body: JSON.stringify({ kind: "image", prompt: "Manual production" }),
  });
  assert.equal(manualWithoutStaff.status, 400);
  assert.equal((await manualWithoutStaff.json() as any).error, "no_capable_muse",
    "manual generation also excludes the controller even when it supports images");
  db.prepare("UPDATE relay_muses SET cap_image = 1 WHERE recipient = ?").run(recipients[1]);
  const restoredLlm = await controlRelay({ action: "start", controller_recipient: null });
  assert.equal(restoredLlm.body.manager.controller_recipient, null, "explicit default selection clears relay controller");
  await controlRelay({ action: "stop" });
  cancelProjectWaiters(relayControllerProject);
  await waitForIdleCinemaManagersForTest();
  console.log("PASS relay controller selection, QA media/JSON, worker exclusion, resume/default switch, stop cancellation and manual generation exclusion");

  // 10.9. Multi-protocol OpenAI agent wire_api (responses, chat_completions, anthropic) CRUD, test, and SSE chat.
  const protoRequests: Array<{ url: string; headers: http.IncomingHttpHeaders; body: Record<string, unknown> }> = [];
  const protoUpstream = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
    protoRequests.push({ url: req.url ?? "", headers: req.headers, body });

    if (req.url === "/v1/responses") {
      if (body.stream === true) {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(`event: response.reasoning_summary_text.delta\ndata: ${JSON.stringify({ type: "response.reasoning_summary_text.delta", delta: "thinking..." })}\n\n`);
        res.write(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: "Responses " })}\n\n`);
        res.write(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: "OK!" })}\n\n`);
        res.write(`event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { output_text: "Responses OK!" } })}\n\n`);
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ output: [{ type: "message", content: [{ type: "output_text", text: "RESP_TEST_OK" }] }] }));
      return;
    }

    if (req.url === "/v1/messages") {
      if (body.stream === true) {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", delta: { type: "thinking_delta", thinking: "pondering..." } })}\n\n`);
        res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: "Anthropic " } })}\n\n`);
        res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: "OK!" } })}\n\n`);
        res.write(`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`);
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ type: "message", content: [{ type: "text", text: "ANTH_TEST_OK" }] }));
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { message: `Unexpected path ${req.url}` } }));
  });
  await new Promise<void>((resolve) => protoUpstream.listen(0, "127.0.0.1", () => resolve()));
  try {
    const protoPort = (protoUpstream.address() as { port: number }).port;
    const protoBaseV1 = `http://127.0.0.1:${protoPort}/v1`;
    const protoBaseRoot = `http://127.0.0.1:${protoPort}`;

    // Reject invalid wire_api:
    const badProtoRes = await fetch(`${apiBaseUrl}/api/openai-agents`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({
        name: "BadProto",
        base_url: protoBaseV1,
        model: "gpt-5",
        api_key: "sk-test",
        wire_api: "invalid_proto",
      }),
    });
    assert.equal(badProtoRes.status, 400);

    // Create Responses API agent:
    const createRespAgent = await fetch(`${apiBaseUrl}/api/openai-agents`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({
        name: "NativeResponsesAgent",
        base_url: protoBaseV1,
        model: "gpt-5.4",
        api_key: "sk-resp-key",
        wire_api: "responses",
        system_prompt: "Be concise.",
      }),
    });
    assert.equal(createRespAgent.status, 201);
    const respAgentData = ((await createRespAgent.json()) as { data: any }).data;
    assert.equal(respAgentData.wire_api, "responses");

    const testRespConn = await fetch(`${apiBaseUrl}/api/openai/test`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({ agent_id: respAgentData.id }),
    });
    const testRespJson = (await testRespConn.json()) as { ok: boolean; reply?: string };
    assert.equal(testRespJson.ok, true);
    assert.equal(testRespJson.reply, "RESP_TEST_OK");

    const chatRespConn = await fetch(`${apiBaseUrl}/api/openai/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({
        agent_id: respAgentData.id,
        messages: [{ role: "user", content: "Ping responses" }],
      }),
    });
    assert.equal(chatRespConn.status, 200);
    const chatRespJson = (await chatRespConn.json()) as { content: string };
    assert.equal(chatRespJson.content, "Responses OK!");
    const lastRespCall = protoRequests[protoRequests.length - 1]!;
    assert.equal(lastRespCall.url, "/v1/responses");
    assert.equal(lastRespCall.body.instructions, "Be concise.");
    assert.ok(Array.isArray(lastRespCall.body.input), "responses wire_api formats input array");
    assert.ok(String(lastRespCall.headers["user-agent"]).startsWith("codex_cli_rs/"), "emulates Codex CLI User-Agent");
    assert.equal(lastRespCall.headers["originator"], "codex_cli_rs", "emulates Codex CLI originator");

    // Switch agent to Anthropic Messages via PATCH (using root base URL without /v1 to test /v1/messages auto-append):
    const patchAnth = await fetch(`${apiBaseUrl}/api/openai-agents/${respAgentData.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({
        base_url: protoBaseRoot,
        model: "claude-sonnet-4-5",
        api_key: "sk-ant-key",
        wire_api: "anthropic",
      }),
    });
    assert.equal(patchAnth.status, 200);

    const testAnthConn = await fetch(`${apiBaseUrl}/api/openai/test`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({ agent_id: respAgentData.id }),
    });
    const testAnthJson = (await testAnthConn.json()) as { ok: boolean; reply?: string };
    assert.equal(testAnthJson.ok, true);
    assert.equal(testAnthJson.reply, "ANTH_TEST_OK");

    const chatAnthConn = await fetch(`${apiBaseUrl}/api/openai/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({
        agent_id: respAgentData.id,
        messages: [{ role: "user", content: "Ping anthropic" }],
      }),
    });
    assert.equal(chatAnthConn.status, 200);
    const chatAnthJson = (await chatAnthConn.json()) as { content: string };
    assert.equal(chatAnthJson.content, "Anthropic OK!");
    const lastAnthCall = protoRequests[protoRequests.length - 1]!;
    assert.equal(lastAnthCall.url, "/v1/messages");
    assert.equal(lastAnthCall.headers["x-api-key"], "sk-ant-key");
    assert.equal(lastAnthCall.headers["anthropic-version"], "2023-06-01");
    assert.ok(String(lastAnthCall.headers["user-agent"]).startsWith("claude-cli/"), "emulates Claude Code CLI User-Agent");
    assert.equal(lastAnthCall.headers["x-app"], "cli", "emulates Claude Code CLI x-app header");
    assert.equal(lastAnthCall.body.system, "Be concise.");
  } finally {
    await new Promise<void>((resolve) => protoUpstream.close(() => resolve()));
  }

  // 11. Conversation deletion cleanup.
  db.prepare("DELETE FROM relay_conversations").run();
  assert.equal(cinemaManagerInfo(project), undefined, "deleting conversation removes worker");

  // 12. Production project deletion cascades companion conversation, messages, verbose, workspace & exclusive files while preserving shared files.
  const delProjRes = await fetch(`${apiBaseUrl}/api/tools/projects`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerToken}` },
    body: JSON.stringify({
      tool_id: "cinemaflow",
      name: "Delete Cascade Production",
      openai_agent_id: openaiAgentId,
      muse_recipients: [recipients[0], recipients[1]],
      controller_recipient: recipients[0],
    }),
  });
  assert.equal(delProjRes.status, 201);
  const delProjBody = (await delProjRes.json()) as { project: { id: string; manager: { conversation_id: string; group_id: string } } };
  const delProjId = delProjBody.project.id;
  const delConvId = delProjBody.project.manager.conversation_id;
  const delGroupId = delProjBody.project.manager.group_id;

  const survivingToolRes = await fetch(`${apiBaseUrl}/api/tools/projects`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerToken}` },
    body: JSON.stringify({
      tool_id: "cinemaflow",
      name: "Surviving Production",
      openai_agent_id: openaiAgentId,
      muse_recipients: [recipients[1]],
      llm_managed: true,
    }),
  });
  assert.equal(survivingToolRes.status, 201);
  const survivingToolId = ((await survivingToolRes.json()) as { project: { id: string } }).project.id;

  // A manual pick beats automatic QA and stops only workers on that node.
  const manualCandidate = {
    id: randomUUID(), filePath: `gw://${randomUUID()}/approved.png`,
    recipient: recipients[0], museName: "Fixture", createdAt: new Date().toISOString(),
    approved: false, score: 42, reason: "Manual override fixture",
  };
  const { insertMuseJobSync } = await import("../server/src/gateway.js");
  const active = recipients.slice(0, 3).map((recipient, index) => {
    const request = insertMuseJobSync({ ownerId: owner, recipient, action: "image",
      params: { prompt: "fixture", thread_id: delConvId } })!;
    db.prepare("UPDATE relay_messages SET status = 'processing' WHERE id = ?").run(request.id);
    return { id: request.id, scene: 0, node: index === 2 ? "endFrame" : "startFrame", recipient, museName: "Fixture" };
  });
  db.prepare("UPDATE relay_cinema_managers SET enabled = 1, progress_json = ? WHERE project_id = ?").run(JSON.stringify({
    jobs: Object.fromEntries(active.map(job => [job.id, job])),
    pendingQa: { [manualCandidate.id]: { ...active[0], id: manualCandidate.id } },
    nodes: { "0:startFrame": { attempts: 0, candidates: [manualCandidate] },
      "0:endFrame": { attempts: 0, candidates: [{...manualCandidate, filePath: "fixture-end.png"}] } },
  }), delProjId);
  db.prepare("UPDATE relay_tool_projects SET state_json = ? WHERE id = ?").run(JSON.stringify({
    scenes: [{ startFrame: { isGenerating: true }, endFrame: { isGenerating: true } }],
  }), delProjId);
  const quoteId = randomUUID();
  db.prepare(`INSERT INTO relay_openai_messages
    (id, conversation_id, owner_id, role, agent_name, content, file_paths)
    VALUES (?, ?, ?, 'agent', 'Fixture', 'QA S01 (startFrame): rejected', ?)`
  ).run(quoteId, delConvId, owner, JSON.stringify([manualCandidate.filePath]));
  const approvalHeaders = { "Content-Type": "application/json", Authorization: `Bearer ${ownerToken}` };
  const approvedByChat = await fetch(`${apiBaseUrl}/api/messages/submit`, {
    method: "POST", headers: approvalHeaders,
    body: JSON.stringify({ group_id: delGroupId, owner_approve: true,
      params: { prompt: "Duyệt", reply_to: { message_id: quoteId } } }),
  });
  assert.equal(approvedByChat.status, 200, await approvedByChat.text());
  const afterManual = JSON.parse(cinemaManagerInfo(delProjId)!.progress_json);
  assert.deepEqual(Object.keys(afterManual.jobs), [active[2]!.id]);
  assert.deepEqual(Object.keys(afterManual.pendingQa), []);
  const stopRecipients = db.prepare(`SELECT recipient FROM relay_messages
    WHERE action = 'command' AND json_extract(params, '$.command') = 'stop'
      AND json_extract(params, '$.thread_id') = ? ORDER BY recipient`).all(delConvId);
  assert.deepEqual(stopRecipients, recipients.slice(0, 2).sort().map(recipient => ({ recipient })));
  const approvedByCanvas = await fetch(`${apiBaseUrl}/api/tools/projects/${delProjId}/manager/approve`, {
    method: "POST", headers: approvalHeaders,
    body: JSON.stringify({ target_key: "0:endFrame", file_path: "fixture-end.png" }),
  });
  assert.equal(approvedByCanvas.status, 200, await approvedByCanvas.text());
  const manualState = JSON.parse((db.prepare("SELECT state_json FROM relay_tool_projects WHERE id = ?").get(delProjId) as {state_json: string}).state_json);
  assert.equal(manualState.scenes[0].startFrame.selected.file_path, manualCandidate.filePath);
  assert.equal(manualState.scenes[0].startFrame.isGenerating, false);
  assert.equal(manualState.scenes[0].endFrame.selected.file_path, "fixture-end.png");
  console.log("PASS manual approval from group chat and Canvas selects the resource and stops only target workers");

  const uploadedFrame = saveGatewayFile({
    ownerId: owner, uploaderKind: "owner", threadId: delProjId,
    filename: "manual-frame.png", mimeType: "image/png",
    buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC", "base64"),
  });
  const uploadWorker = insertMuseJobSync({
    ownerId: owner, recipient: recipients[0], action: "image",
    params: { prompt: "upload race fixture", thread_id: delConvId },
  })!;
  db.prepare("UPDATE relay_messages SET status = 'processing' WHERE id = ?").run(uploadWorker.id);
  const beforeUploadProgress = JSON.parse(cinemaManagerInfo(delProjId)!.progress_json);
  beforeUploadProgress.jobs[uploadWorker.id] = { ...active[0], id: uploadWorker.id };
  db.prepare("UPDATE relay_cinema_managers SET progress_json = ? WHERE project_id = ?")
    .run(JSON.stringify(beforeUploadProgress), delProjId);
  const approvalUrl = `${apiBaseUrl}/api/tools/projects/${delProjId}/manager/approve`;
  const approveUpload = (filePath: string) => fetch(approvalUrl, {
    method: "POST", headers: approvalHeaders,
    body: JSON.stringify({ target_key: "0:startFrame", file_path: filePath, manual_upload: true }),
  });
  assert.equal((await approveUpload(`gw://${randomUUID()}/missing.png`)).status, 400);
  const uploadApproved = await approveUpload(uploadedFrame.gwPath);
  assert.equal(uploadApproved.status, 200, await uploadApproved.text());
  const afterUploadState = JSON.parse((db.prepare("SELECT state_json FROM relay_tool_projects WHERE id = ?")
    .get(delProjId) as {state_json: string}).state_json);
  assert.equal(afterUploadState.scenes[0].startFrame.selected.file_path, uploadedFrame.gwPath);
  assert.equal(afterUploadState.scenes[0].endFrame.selected.file_path, "fixture-end.png");
  assert.deepEqual(JSON.parse(cinemaManagerInfo(delProjId)!.progress_json).jobs, {});
  assert.equal((db.prepare(`SELECT count(*) AS n FROM relay_messages WHERE recipient = ?
    AND json_extract(params, '$.thread_id') = ? AND json_extract(params, '$.command') = 'stop'`)
    .get(recipients[0], delConvId) as {n: number}).n, 2);
  console.log("PASS owner-uploaded frame overrides QA and queues stop for its worker");

  const regularProjId = randomUUID();
  db.prepare("INSERT INTO relay_projects (id, owner_id, name, description) VALUES (?, ?, 'Regular Chat Project', 'keep me')")
    .run(regularProjId, owner);
  const otherConvId = randomUUID();
  db.prepare("INSERT INTO relay_conversations (id, project_id, owner_id, title, mode, participants) VALUES (?, ?, ?, 'Other Conv', 'openai', '[]')")
    .run(otherConvId, regularProjId, owner);

  const exclusiveFile = saveGatewayFile({
    ownerId: owner,
    uploaderKind: "owner",
    threadId: delConvId,
    filename: "prod-exclusive.png",
    mimeType: "image/png",
    buffer: Buffer.from("prod-exclusive-" + randomUUID()),
  });
  const sharedConvFile = saveGatewayFile({
    ownerId: owner,
    uploaderKind: "owner",
    threadId: delConvId,
    filename: "prod-shared-conv.png",
    mimeType: "image/png",
    buffer: Buffer.from("prod-shared-conv-" + randomUUID()),
  });
  const sharedDirectFile = saveGatewayFile({
    ownerId: owner,
    uploaderKind: "owner",
    threadId: delConvId,
    filename: "prod-shared-direct.png",
    mimeType: "image/png",
    buffer: Buffer.from("prod-shared-direct-" + randomUUID()),
  });
  const sharedToolFile = saveGatewayFile({
    ownerId: owner,
    uploaderKind: "owner",
    threadId: delConvId,
    filename: "prod-shared-tool.png",
    mimeType: "image/png",
    buffer: Buffer.from("prod-shared-tool-" + randomUUID()),
  });

  // Put all 4 files into delProj's state, generation job, and companion conversation messages
  db.prepare("UPDATE relay_tool_projects SET state_json = ? WHERE id = ? AND owner_id = ?")
    .run(JSON.stringify({
      characterImages: [{ file_path: exclusiveFile.gwPath }, { file_path: sharedToolFile.gwPath }],
      scenes: [makeScene(1)],
    }), delProjId, owner);
  db.prepare("UPDATE relay_tool_projects SET state_json = ? WHERE id = ? AND owner_id = ?")
    .run(JSON.stringify({
      characterImages: [{ file_path: sharedToolFile.gwPath }],
      scenes: [makeScene(1)],
    }), survivingToolId, owner);

  const genJobId = randomUUID();
  db.prepare(
    `INSERT INTO relay_tool_generation_jobs
       (id, project_id, owner_id, scene_index, node_type, kind, status, expected_count, results_json, jobs_meta_json, created_at, updated_at)
     VALUES (?, ?, ?, 0, 'start', 'image', 'done', 1, ?, '[]', ?, ?)`,
  ).run(genJobId, delProjId, owner, JSON.stringify([{ file_paths: [exclusiveFile.gwPath] }]), new Date().toISOString(), new Date().toISOString());

  // Link sharedConvFile in both delConv and otherConv via openai-messages
  const oaiDelRes = await fetch(`${apiBaseUrl}/api/conversations/${delConvId}/openai-messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerToken}` },
    body: JSON.stringify({
      role: "owner",
      agent_name: "Owner",
      content: `Files ${exclusiveFile.gwPath} ${sharedDirectFile.gwPath}`,
      file_paths: [sharedConvFile.gwPath],
    }),
  });
  assert.equal(oaiDelRes.status, 201);
  const oaiOtherRes = await fetch(`${apiBaseUrl}/api/conversations/${otherConvId}/openai-messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerToken}` },
    body: JSON.stringify({
      role: "owner",
      agent_name: "Owner",
      content: "Keep shared file",
      file_paths: [sharedConvFile.gwPath],
    }),
  });
  assert.equal(oaiOtherRes.status, 201);

  // Add a controller thread message (`${delProjId}-...`) and a direct Muse message referencing sharedDirectFile
  const ctrlMsgId = randomUUID();
  const directMsgId = randomUUID();
  const futureUnix = Math.floor(Date.now() / 1000) + 3600;
  db.prepare(
    `INSERT INTO relay_messages (id, owner_id, recipient, action, params, status, nonce, expires_at, expires_at_unix, signature)
     VALUES (?, ?, ?, 'chat', ?, 'done', ?, '2099-01-01T00:00:00Z', ?, 'sig')`,
  ).run(ctrlMsgId, owner, recipients[0], JSON.stringify({ prompt: "review", thread_id: `${delProjId}-review123`, reference_file_paths: [exclusiveFile.gwPath] }), randomUUID(), futureUnix);
  db.prepare(
    `INSERT INTO relay_messages (id, owner_id, recipient, action, params, status, nonce, expires_at, expires_at_unix, signature)
     VALUES (?, ?, ?, 'chat', ?, 'done', ?, '2099-01-01T00:00:00Z', ?, 'sig')`,
  ).run(directMsgId, owner, recipients[1], JSON.stringify({ prompt: "direct", reference_file_paths: [sharedDirectFile.gwPath] }), randomUUID(), futureUnix);

  // Add verbose logs and image job staging for delProj
  const imgJobId = randomUUID();
  db.prepare(
    `INSERT INTO relay_image_jobs
       (id, owner_id, actor_id, conversation_id, agent_id, client_request_id, request_hash, operation, prompt, input_json, options_json, snapshot_json, status, stage, output_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'generate', 'test', '[]', '{}', '{}', 'succeeded', 'succeeded', ?, ?, ?)`,
  ).run(imgJobId, owner, owner, delConvId, openaiAgentId, randomUUID(), randomUUID(), JSON.stringify([{ index: 0, file_path: exclusiveFile.gwPath }]), new Date().toISOString(), new Date().toISOString());
  const { mkdir } = await import("node:fs/promises");
  const imgStageDir = path.join(dir, "image-job-staging", imgJobId);
  await mkdir(imgStageDir, { recursive: true });
  appendProductionVerbose(delProjId, {
    ts: new Date().toISOString(),
    type: "manager_request",
    exchangeId: randomUUID(),
    conversationId: delConvId,
    note: exclusiveFile.gwPath,
  });

  const fileDisk = (fid: string) => {
    const r = db.prepare("SELECT disk_path FROM relay_files WHERE id = ?").get(fid) as { disk_path: string } | undefined;
    return r ? path.join(dir, "files", r.disk_path) : null;
  };
  const exclDisk = fileDisk(exclusiveFile.id)!;
  const sharedConvDisk = fileDisk(sharedConvFile.id)!;
  const sharedDirectDisk = fileDisk(sharedDirectFile.id)!;
  const sharedToolDisk = fileDisk(sharedToolFile.id)!;
  await access(exclDisk);
  await access(path.join(dir, "studio-projects", delProjId, "verbose.jsonl"));

  // Execute DELETE /api/tools/projects/:id on delProjId
  const delToolRes = await fetch(`${apiBaseUrl}/api/tools/projects/${delProjId}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${ownerToken}` },
  });
  assert.equal(delToolRes.status, 200);

  assert.equal(db.prepare("SELECT 1 FROM relay_tool_projects WHERE id = ?").get(delProjId), undefined, "tool project deleted");
  assert.equal(db.prepare("SELECT 1 FROM relay_tool_generation_jobs WHERE project_id = ?").get(delProjId), undefined, "gen jobs deleted");
  assert.equal(db.prepare("SELECT 1 FROM relay_cinema_managers WHERE project_id = ?").get(delProjId), undefined, "cinema manager deleted");
  assert.equal(db.prepare("SELECT 1 FROM relay_conversations WHERE id = ?").get(delConvId), undefined, "companion conversation deleted");
  assert.equal(db.prepare("SELECT 1 FROM relay_groups WHERE id = ?").get(delGroupId), undefined, "companion group deleted");
  assert.equal(db.prepare("SELECT 1 FROM relay_messages WHERE id = ?").get(ctrlMsgId), undefined, "controller thread message deleted");
  assert.equal(db.prepare("SELECT 1 FROM relay_openai_messages WHERE conversation_id = ?").get(delConvId), undefined, "companion openai messages deleted");
  assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'relay_verbose_details'").get(), undefined, "verbose details table absent");
  assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'relay_production_verbose'").get(), undefined, "production verbose journal table absent");

  let studioExistsAfter = true;
  try { await access(path.join(dir, "studio-projects", delProjId)); } catch { studioExistsAfter = false; }
  assert.equal(studioExistsAfter, false, "studio-projects/<id> folder must be deleted");

  let stageExistsAfter = true;
  try { await access(imgStageDir); } catch { stageExistsAfter = false; }
  assert.equal(stageExistsAfter, false, "image-job-staging/<jobId> must be deleted");

  // Post-delete appendProductionVerbose must be a no-op and never recreate studio-projects/<id>
  appendProductionVerbose(delProjId, { ts: new Date().toISOString(), type: "late_write", conversationId: delConvId, exchangeId: randomUUID() });
  let recreatedAfter = true;
  try { await access(path.join(dir, "studio-projects", delProjId)); } catch { recreatedAfter = false; }
  assert.equal(recreatedAfter, false, "appendProductionVerbose must not recreate deleted studio-projects folder");

  // Exclusive file deleted from DB & disk; all 3 shared files preserved!
  assert.equal(db.prepare("SELECT 1 FROM relay_files WHERE id = ?").get(exclusiveFile.id), undefined, "exclusive file row deleted");
  let exclExistsAfter = true;
  try { await access(exclDisk); } catch { exclExistsAfter = false; }
  assert.equal(exclExistsAfter, false, "exclusive file unlinked from disk");

  assert.ok(db.prepare("SELECT 1 FROM relay_files WHERE id = ?").get(sharedConvFile.id), "sharedConvFile preserved in DB");
  await access(sharedConvDisk);
  assert.ok(db.prepare("SELECT 1 FROM relay_files WHERE id = ?").get(sharedDirectFile.id), "sharedDirectFile preserved in DB");
  await access(sharedDirectDisk);
  assert.ok(db.prepare("SELECT 1 FROM relay_files WHERE id = ?").get(sharedToolFile.id), "sharedToolFile preserved in DB");
  await access(sharedToolDisk);

  // Dedicated 'CinemaFlow' relay_projects row survives while survivingTool has a companion conversation, then is deleted when the last one goes
  const cinemaChatProjBefore = db.prepare("SELECT id FROM relay_projects WHERE owner_id = ? AND name = 'CinemaFlow' AND description = ''").get(owner) as { id: string } | undefined;
  assert.ok(cinemaChatProjBefore, "CinemaFlow relay_projects row remains while another CinemaFlow conversation exists");
  const delSurvivingRes = await fetch(`${apiBaseUrl}/api/tools/projects/${survivingToolId}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${ownerToken}` },
  });
  assert.equal(delSurvivingRes.status, 200);
  assert.equal(
    db.prepare("SELECT 1 FROM relay_projects WHERE owner_id = ? AND name = 'CinemaFlow' AND description = ''").get(owner),
    undefined,
    "dedicated CinemaFlow relay_projects row removed once its last companion conversation is deleted",
  );
  // sharedToolFile was only in delProj (deleted) and survivingTool (deleted), so now it should be GC'd too!
  assert.equal(db.prepare("SELECT 1 FROM relay_files WHERE id = ?").get(sharedToolFile.id), undefined, "sharedToolFile GC'd once second tool project deleted");

  // 16. 6-tier agent dispatch priority:
  //     1. Higher free quota -> 2. Non-gmail.com email -> 3. Higher additional quota ->
  //     4. Faster most-recent speed -> 5. Higher most-recent QA score -> 6. Random tie-breaker
  assert.equal(parseTokenMagnitude("31B"), 31e9);
  assert.equal(parseTokenMagnitude("500M tokens left"), 500e6);
  assert.equal(parseTokenMagnitude("1.5K"), 1500);
  assert.equal(parseTokenMagnitude("1,250"), 1250);
  assert.equal(parseTokenMagnitude("none"), 0);
  assert.equal(parseTokenMagnitude(""), null);

  assert.equal(isNonGmailEmail("alice@acme.io"), true);
  assert.equal(isNonGmailEmail("alice@mygmail.com"), true);
  assert.equal(isNonGmailEmail("alice@gmail.com"), false);
  assert.equal(isNonGmailEmail("ALICE@SUB.GMAIL.COM "), false);
  assert.equal(isNonGmailEmail(null), false);

  const priNowMs = Date.now();
  const makeCapableMuse = (
    recipient: string,
    name: string,
    emailOwner: string | null,
    lastQaScore: number | null = null,
  ) => ({
    id: randomUUID(),
    recipient,
    name,
    cap_chat: true,
    cap_image: true,
    cap_video: true,
    created_at: nowIso,
    setup_done: true,
    last_claim_at: new Date(priNowMs - 10_000).toISOString(),
    token_rotated_at: null,
    email_owner: emailOwner,
    last_qa_score: lastQaScore,
  });

  // Precedence check 1 > 2 > 3 > 4 > 5
  const u1 = randomUUID();
  const u2 = randomUUID();
  const u3 = randomUUID();
  const u4 = randomUUID();
  const u5 = randomUUID();
  const u6 = randomUUID();

  // P1 beats P2/P3/P4/P5: u1 has 75% free even with gmail + 0 additional + slow + score 10
  {
    const picked = selectNextFreeAgent({
      capable: [
        makeCapableMuse(u2, "U2", "u2@company.com", 99),
        makeCapableMuse(u1, "U1", "u1@gmail.com", 10),
      ],
      kind: "image",
      cursors: { image: 0 },
      busyRecipients: new Set(),
      usageMetricsMap: new Map([
        [u1, { freePercent: 75, additionalTokens: 0 }],
        [u2, { freePercent: 40, additionalTokens: 90e9 }],
      ]),
      latestSpeedMap: new Map([
        [u1, 60_000],
        [u2, 1_000],
      ]),
      nowMs: priNowMs,
    });
    assert.equal(picked?.recipient, u1, "P1 (more free quota) beats P2..P5");
  }

  // P2 beats P3/P4/P5 when P1 ties: non-gmail beats gmail & missing email
  {
    const picked = selectNextFreeAgent({
      capable: [
        makeCapableMuse(u1, "U1", "u1@gmail.com", 99),
        makeCapableMuse(u3, "U3", null, 99),
        makeCapableMuse(u2, "U2", "ops@studio.io", 20),
      ],
      kind: "image",
      cursors: { image: 0 },
      busyRecipients: new Set(),
      usageMetricsMap: new Map([
        [u1, { freePercent: 50, additionalTokens: 50e9 }],
        [u2, { freePercent: 50, additionalTokens: 0 }],
        [u3, { freePercent: 50, additionalTokens: 50e9 }],
      ]),
      latestSpeedMap: new Map([
        [u1, 1_000],
        [u2, 45_000],
        [u3, 1_000],
      ]),
      nowMs: priNowMs,
    });
    assert.equal(picked?.recipient, u2, "P2 (non-gmail email) beats P3..P5 and missing email");
  }

  // P3 beats P4/P5 when P1 & P2 tie: more additional tokens wins
  {
    const picked = selectNextFreeAgent({
      capable: [
        makeCapableMuse(u1, "U1", "u1@gmail.com", 99),
        makeCapableMuse(u2, "U2", "u2@gmail.com", 40),
      ],
      kind: "image",
      cursors: { image: 0 },
      busyRecipients: new Set(),
      usageMetricsMap: new Map([
        [u1, { freePercent: 50, additionalTokens: 500e6 }],
        [u2, { freePercent: 50, additionalTokens: 31e9 }],
      ]),
      latestSpeedMap: new Map([
        [u1, 2_000],
        [u2, 30_000],
      ]),
      nowMs: priNowMs,
    });
    assert.equal(picked?.recipient, u2, "P3 (more additional quota) beats P4..P5");
  }

  // P4 beats P5 when P1..P3 tie: faster recent completion beats slower & unmeasured
  {
    const picked = selectNextFreeAgent({
      capable: [
        makeCapableMuse(u1, "U1", "u1@gmail.com", 99),
        makeCapableMuse(u3, "U3", "u3@gmail.com", 99),
        makeCapableMuse(u2, "U2", "u2@gmail.com", 65),
      ],
      kind: "image",
      cursors: { image: 0 },
      busyRecipients: new Set(),
      usageMetricsMap: new Map([
        [u1, { freePercent: 50, additionalTokens: 1e9 }],
        [u2, { freePercent: 50, additionalTokens: 1e9 }],
        [u3, { freePercent: 50, additionalTokens: 1e9 }],
      ]),
      latestSpeedMap: new Map([
        [u1, 25_000],
        [u2, 4_000],
      ]),
      nowMs: priNowMs,
    });
    assert.equal(picked?.recipient, u2, "P4 (faster recent speed) beats P5 and unmeasured");
  }

  // P5 beats lower QA & missing QA when P1..P4 tie
  {
    const picked = selectNextFreeAgent({
      capable: [
        makeCapableMuse(u1, "U1", "u1@gmail.com", 72),
        makeCapableMuse(u3, "U3", "u3@gmail.com", null),
        makeCapableMuse(u2, "U2", "u2@gmail.com", 94),
      ],
      kind: "image",
      cursors: { image: 0 },
      busyRecipients: new Set(),
      usageMetricsMap: new Map([
        [u1, { freePercent: 50, additionalTokens: 1e9 }],
        [u2, { freePercent: 50, additionalTokens: 1e9 }],
        [u3, { freePercent: 50, additionalTokens: 1e9 }],
      ]),
      latestSpeedMap: new Map([
        [u1, 8_000],
        [u2, 8_000],
        [u3, 8_000],
      ]),
      nowMs: priNowMs,
    });
    assert.equal(picked?.recipient, u2, "P5 (higher recent QA score) beats lower score and unscored");
  }

  // P6 random tie-breaker distributes picks across tied agents instead of locking onto index 0
  {
    const tied = [
      makeCapableMuse(u4, "U4", "u4@gmail.com", 88),
      makeCapableMuse(u5, "U5", "u5@gmail.com", 88),
      makeCapableMuse(u6, "U6", "u6@gmail.com", 88),
    ];
    const seenPicks = new Set<string>();
    for (let k = 0; k < 60; k++) {
      const picked = selectNextFreeAgent({
        capable: tied,
        kind: "image",
        cursors: { image: 0 },
        busyRecipients: new Set(),
        nowMs: priNowMs,
      });
      if (picked) seenPicks.add(picked.recipient);
    }
    assert.ok(seenPicks.size > 1, `P6 random tie-breaker selects multiple distinct tied agents (saw ${seenPicks.size})`);
  }

  // End-to-end DB + runCinemaManager test verifying SQL queries + QA score persistence across rounds/projects:
  {
    const priOwner = randomUUID();
    const priAgentA = randomUUID(); // high free quota -> picked first
    const priAgentB = randomUUID(); // ties free=40 with C/D, non-gmail -> picked second
    const priAgentC = randomUUID(); // gmail, free=40, 20B additional, fast 5s, QA high
    const priAgentD = randomUUID(); // gmail, free=40, 20B additional, slow 40s (despite QA 98)
    const priOpenAiId = randomUUID();
    const priIso = new Date().toISOString();
    const priExpUnix = Math.floor(Date.now() / 1000) + 3600;

    db.prepare(
      "INSERT INTO relay_agents_openai (id, owner_id, name, base_url, model, api_key) VALUES (?, ?, 'PriDirector', ?, 'test-model', 'test-key')",
    ).run(priOpenAiId, priOwner, mockOpenAiBaseUrl);

    const insertPriMuse = db.prepare(
      "INSERT INTO relay_muses (id, owner_id, recipient, name, email_owner, cap_image, cap_video, setup_done, last_claim_at) VALUES (?, ?, ?, ?, ?, 1, 0, 1, ?)",
    );
    insertPriMuse.run(randomUUID(), priOwner, priAgentA, "PriA", "a@gmail.com", priIso);
    insertPriMuse.run(randomUUID(), priOwner, priAgentB, "PriB", "b@studio.dev", priIso);
    insertPriMuse.run(randomUUID(), priOwner, priAgentC, "PriC", "c@gmail.com", priIso);
    insertPriMuse.run(randomUUID(), priOwner, priAgentD, "PriD", "d@gmail.com", priIso);

    const insertUsage = (recipient: string, outputObj: Record<string, unknown>) => {
      const msgId = randomUUID();
      db.prepare(
        `INSERT INTO relay_messages (id, owner_id, recipient, action, params, status, nonce, expires_at, expires_at_unix, signature, completed_at, created_at)
         VALUES (?, ?, ?, 'command', ?, 'done', ?, ?, ?, 'sig', ?, ?)`,
      ).run(msgId, priOwner, recipient, JSON.stringify({ command: "usage", prompt: "/usage" }), randomUUID(), priIso, priExpUnix, priIso, priIso);
      db.prepare(
        "INSERT INTO relay_results (id, message_id, owner_id, status, output, created_at) VALUES (?, ?, ?, 'done', ?, ?)",
      ).run(randomUUID(), msgId, priOwner, JSON.stringify(outputObj), priIso);
    };
    insertUsage(priAgentA, {
      text: JSON.stringify({ weekly_used_percent: 15, weekly_remaining_percent: 85, additional_tokens_remaining: "0" }),
      notes: null,
    });
    insertUsage(priAgentB, {
      notes: JSON.stringify({ weekly_used_percent: 60, additional_tokens_remaining: "500M" }),
      text: "",
    });
    insertUsage(priAgentC, {
      text: JSON.stringify({ weekly_remaining_percent: 40, additional_tokens_remaining: "20B" }),
      notes: null,
    });
    insertUsage(priAgentD, {
      text: JSON.stringify({ weekly_remaining_percent: 40, additional_tokens_remaining: "20B" }),
      notes: null,
    });

    // Completed image speeds: C = 5s, D = 40s, B = 60s. Also insert a 1s chat keepalive & 100ms failed image on D to ensure they do NOT skew image speed!
    const insertTimedMsg = (
      recipient: string,
      action: "image" | "chat",
      status: "done" | "failed",
      durationMs: number,
      offsetSec: number,
    ) => {
      const endMs = Date.now() - offsetSec * 1000;
      const startIso = new Date(endMs - durationMs).toISOString();
      const endIso = new Date(endMs).toISOString();
      db.prepare(
        `INSERT INTO relay_messages (id, owner_id, recipient, action, params, status, nonce, expires_at, expires_at_unix, signature, claimed_at, completed_at, created_at)
         VALUES (?, ?, ?, ?, '{}', ?, ?, ?, ?, 'sig', ?, ?, ?)`,
      ).run(randomUUID(), priOwner, recipient, action, status, randomUUID(), priIso, priExpUnix, startIso, endIso, startIso);
    };
    insertTimedMsg(priAgentB, "image", "done", 60_000, 30);
    insertTimedMsg(priAgentC, "image", "done", 5_000, 20);
    insertTimedMsg(priAgentD, "image", "done", 40_000, 15);
    insertTimedMsg(priAgentD, "chat", "done", 500, 5);
    insertTimedMsg(priAgentD, "image", "failed", 100, 2);

    // Seed an earlier QA score check: set D = 98 and C = 80 directly, confirm C (5s) still beats D (40s) via P4!
    db.prepare("UPDATE relay_muses SET last_qa_score = 98 WHERE recipient = ?").run(priAgentD);
    db.prepare("UPDATE relay_muses SET last_qa_score = 80 WHERE recipient = ?").run(priAgentC);

    const priProjId = randomUUID();
    db.prepare(
      `INSERT INTO relay_tool_projects
       (id, owner_id, tool_id, name, openai_agent_id, muse_recipients_json, state_json, created_at, updated_at)
       VALUES (?, ?, 'cinemaflow', 'Priority Dispatch Test', ?, ?, ?, ?, ?)`,
    ).run(
      priProjId,
      priOwner,
      priOpenAiId,
      JSON.stringify([priAgentD, priAgentC, priAgentB, priAgentA]),
      JSON.stringify({
        storyboard: { topic: "Priority Check" },
        scenes: [makeScene(1), makeScene(2), makeScene(3)],
        aspectRatio: "9:16",
      }),
      priIso,
      priIso,
    );
    configureCinemaManager(priProjId, priOwner, true);
    db.prepare("UPDATE relay_cinema_managers SET status = 'running' WHERE project_id = ?").run(priProjId);
    await runCinemaManager(cinemaManagerInfo(priProjId)!);

    const priProg = JSON.parse(cinemaManagerInfo(priProjId)!.progress_json);
    const s0Job = Object.values(priProg.jobs).find((j: any) => j.scene === 0 && j.node === "startFrame") as any;
    const s1Job = Object.values(priProg.jobs).find((j: any) => j.scene === 1 && j.node === "startFrame") as any;
    const s2Job = Object.values(priProg.jobs).find((j: any) => j.scene === 2 && j.node === "startFrame") as any;
    assert.equal(s0Job?.recipient, priAgentA, "E2E S01 assigned to PriA (85% free quota > others)");
    assert.equal(s1Job?.recipient, priAgentB, "E2E S02 assigned to PriB (non-gmail email among 40% free agents)");
    assert.equal(s2Job?.recipient, priAgentC, "E2E S03 assigned to PriC (5s speed beats PriD 40s when free+email+additional tie)");

    // Also verify QA review persists last_qa_score into relay_muses even after the node wins and clears progress.nodes[key]!
    const outGw = saveGatewayFile({
      ownerId: priOwner,
      uploaderKind: "owner",
      filename: "pri_qa.png",
      mimeType: "image/png",
      buffer: Buffer.from("pri-qa-image"),
    });
    const prevQaResponder = customQaResponder;
    customQaResponder = () => ({ approved: true, score: 93, reason: "Excellent detail" });
    try {
      db.prepare(
        "INSERT INTO relay_results (id, message_id, owner_id, status, output) VALUES (?, ?, ?, 'done', ?)",
      ).run(randomUUID(), s0Job.id, priOwner, JSON.stringify({ file_paths: [outGw.gwPath] }));
      db.prepare("UPDATE relay_messages SET status = 'done', completed_at = ? WHERE id = ?").run(
        new Date().toISOString(),
        s0Job.id,
      );
      await runCinemaManager(cinemaManagerInfo(priProjId)!);
      await waitForIdleCinemaManagersForTest();
      db.prepare("UPDATE relay_cinema_managers SET status = 'paused' WHERE project_id = ?").run(priProjId);
      const updatedMuseA = db
        .prepare("SELECT last_qa_score FROM relay_muses WHERE recipient = ?")
        .get(priAgentA) as { last_qa_score: number | null };
      assert.equal(updatedMuseA.last_qa_score, 93, "QA review persists last_qa_score on relay_muses across won nodes");
    } finally {
      customQaResponder = prevQaResponder;
    }
  }

  // 14. Text triggers removed from handleCinemaOwnerChat; direct manager & message_id approve APIs work;
  //     conversation manager metadata exposed; CinemaFlow banned in group chat and prompts.
  {
    const btnProjId = randomUUID();
    const btnIso = new Date().toISOString();
    const btnHeaders = { "Content-Type": "application/json", Authorization: `Bearer ${ownerToken}` };
    db.prepare(
      `INSERT INTO relay_tool_projects
       (id, owner_id, tool_id, name, openai_agent_id, muse_recipients_json, state_json, created_at, updated_at)
       VALUES (?, ?, 'cinemaflow', 'Button Control Project', ?, ?, ?, ?, ?)`,
    ).run(
      btnProjId,
      owner,
      openaiAgentId,
      JSON.stringify([recipients[0]]),
      JSON.stringify({
        storyboard: { topic: "No Text Triggers" },
        scenes: [makeScene(1)],
        aspectRatio: "9:16",
      }),
      btnIso,
      btnIso,
    );
    configureCinemaManager(btnProjId, owner, true);
    const btnMgrBefore = cinemaManagerInfo(btnProjId)!;
    assert.equal(btnMgrBefore.status, "idle");

    // Conversation metadata includes production_manager_enabled and production_manager_status
    const convListRes1 = await fetch(`${apiBaseUrl}/api/conversations`, { headers: btnHeaders });
    assert.equal(convListRes1.status, 200);
    const convList1 = ((await convListRes1.json()) as { data: Array<Record<string, unknown>> }).data;
    const btnConv1 = convList1.find((c) => c.id === btnMgrBefore.conversation_id);
    assert.ok(btnConv1, "companion conversation must be returned by GET /api/conversations");
    assert.equal(btnConv1.production_manager_enabled, true);
    assert.equal(btnConv1.production_manager_status, "idle");

    // Text messages containing "start", "tiếp tục", "bắt đầu" do NOT start manager
    for (const startText of ["start", "tiếp tục sản xuất", "bắt đầu làm thôi"]) {
      await handleCinemaOwnerChat({
        projectId: btnProjId,
        ownerId: owner,
        conversationId: btnMgrBefore.conversation_id,
        groupId: btnMgrBefore.group_id,
        prompt: startText,
      });
      assert.equal(
        cinemaManagerInfo(btnProjId)!.status,
        "idle",
        `handleCinemaOwnerChat("${startText}") must NOT start production`,
      );
      const submitStartRes = await fetch(`${apiBaseUrl}/api/messages/submit`, {
        method: "POST",
        headers: btnHeaders,
        body: JSON.stringify({
          group_id: btnMgrBefore.group_id,
          action: "chat",
          params: { prompt: startText },
        }),
      });
      assert.equal(submitStartRes.status, 201);
      assert.equal(cinemaManagerInfo(btnProjId)!.status, "idle");
    }

    // Direct API POST /manager { action: "start" } DOES start production
    const apiStartRes = await fetch(`${apiBaseUrl}/api/tools/projects/${btnProjId}/manager`, {
      method: "POST",
      headers: btnHeaders,
      body: JSON.stringify({ action: "start" }),
    });
    assert.equal(apiStartRes.status, 200);
    assert.equal(cinemaManagerInfo(btnProjId)!.status, "running");

    const convListRes2 = await fetch(`${apiBaseUrl}/api/conversations`, { headers: btnHeaders });
    const btnConv2 = (((await convListRes2.json()) as { data: Array<Record<string, unknown>> }).data).find(
      (c) => c.id === btnMgrBefore.conversation_id,
    );
    assert.equal(btnConv2?.production_manager_status, "running");

    // Text messages containing "stop", "pause", "dừng" do NOT stop manager
    for (const stopText of ["stop", "pause", "dừng lại nhé"]) {
      await handleCinemaOwnerChat({
        projectId: btnProjId,
        ownerId: owner,
        conversationId: btnMgrBefore.conversation_id,
        groupId: btnMgrBefore.group_id,
        prompt: stopText,
      });
      assert.equal(
        cinemaManagerInfo(btnProjId)!.status,
        "running",
        `handleCinemaOwnerChat("${stopText}") must NOT stop production`,
      );
      await fetch(`${apiBaseUrl}/api/messages/submit`, {
        method: "POST",
        headers: btnHeaders,
        body: JSON.stringify({
          group_id: btnMgrBefore.group_id,
          action: "chat",
          params: { prompt: stopText },
        }),
      });
      assert.equal(cinemaManagerInfo(btnProjId)!.status, "running");
    }

    // Direct API POST /manager { action: "stop" } DOES stop production
    const apiStopRes = await fetch(`${apiBaseUrl}/api/tools/projects/${btnProjId}/manager`, {
      method: "POST",
      headers: btnHeaders,
      body: JSON.stringify({ action: "stop" }),
    });
    assert.equal(apiStopRes.status, 200);
    assert.equal(cinemaManagerInfo(btnProjId)!.status, "paused");

    const convListRes3 = await fetch(`${apiBaseUrl}/api/conversations`, { headers: btnHeaders });
    const btnConv3 = (((await convListRes3.json()) as { data: Array<Record<string, unknown>> }).data).find(
      (c) => c.id === btnMgrBefore.conversation_id,
    );
    assert.equal(btnConv3?.production_manager_status, "paused");

    // Text messages containing "duyệt" / "approve" with reply_to.message_id do NOT approve resource
    const qaCand = {
      id: randomUUID(),
      filePath: `gw://${randomUUID()}/qa-btn.png`,
      recipient: recipients[0],
      museName: "Fixture",
      createdAt: new Date().toISOString(),
      approved: false,
      score: 55,
      reason: "Needs review",
    };
    db.prepare("UPDATE relay_cinema_managers SET progress_json = ? WHERE project_id = ?").run(
      JSON.stringify({
        jobs: {},
        pendingQa: {},
        nodes: { "0:startFrame": { attempts: 0, candidates: [qaCand] } },
      }),
      btnProjId,
    );
    const qaBubbleId = randomUUID();
    db.prepare(
      `INSERT INTO relay_openai_messages
       (id, conversation_id, owner_id, role, agent_name, content, file_paths)
       VALUES (?, ?, ?, 'agent', 'Fixture', 'QA S01 (startFrame): cần duyệt', ?)`,
    ).run(qaBubbleId, btnMgrBefore.conversation_id, owner, JSON.stringify([qaCand.filePath]));

    for (const approveText of ["duyệt", "approve"]) {
      await handleCinemaOwnerChat({
        projectId: btnProjId,
        ownerId: owner,
        conversationId: btnMgrBefore.conversation_id,
        groupId: btnMgrBefore.group_id,
        prompt: approveText,
        replyTo: { message_id: qaBubbleId },
      });
      const stateAfterChat = JSON.parse(
        (db.prepare("SELECT state_json FROM relay_tool_projects WHERE id = ?").get(btnProjId) as { state_json: string })
          .state_json,
      );
      assert.equal(
        stateAfterChat.scenes[0].startFrame.selected ?? null,
        null,
        `handleCinemaOwnerChat("${approveText}") must NOT approve resource`,
      );
      await fetch(`${apiBaseUrl}/api/messages/submit`, {
        method: "POST",
        headers: btnHeaders,
        body: JSON.stringify({
          group_id: btnMgrBefore.group_id,
          action: "chat",
          params: { prompt: approveText, reply_to: { message_id: qaBubbleId } },
        }),
      });
      const stateAfterSubmit = JSON.parse(
        (db.prepare("SELECT state_json FROM relay_tool_projects WHERE id = ?").get(btnProjId) as { state_json: string })
          .state_json,
      );
      assert.equal(
        stateAfterSubmit.scenes[0].startFrame.selected ?? null,
        null,
        `chat submit("${approveText}") without owner_approve must NOT approve resource`,
      );
    }

    // Direct API POST /manager/approve with { message_id } DOES approve the QA bubble!
    const badMsgApprove = await fetch(`${apiBaseUrl}/api/tools/projects/${btnProjId}/manager/approve`, {
      method: "POST",
      headers: btnHeaders,
      body: JSON.stringify({ message_id: "" }),
    });
    assert.equal(badMsgApprove.status, 400);

    const apiMsgApprove = await fetch(`${apiBaseUrl}/api/tools/projects/${btnProjId}/manager/approve`, {
      method: "POST",
      headers: btnHeaders,
      body: JSON.stringify({ message_id: qaBubbleId }),
    });
    assert.equal(apiMsgApprove.status, 200, await apiMsgApprove.clone().text());
    assert.deepEqual(await apiMsgApprove.json(), { ok: true });
    const stateAfterApiApprove = JSON.parse(
      (db.prepare("SELECT state_json FROM relay_tool_projects WHERE id = ?").get(btnProjId) as { state_json: string })
        .state_json,
    );
    assert.equal(stateAfterApiApprove.scenes[0].startFrame.selected.file_path, qaCand.filePath);
    await fetch(`${apiBaseUrl}/api/tools/projects/${btnProjId}/manager`, {
      method: "POST",
      headers: btnHeaders,
      body: JSON.stringify({ action: "stop" }),
    });
    await waitForIdleCinemaManagersForTest(btnProjId);

    // CinemaFlow ban in group rules, workspace system prompt, and group endpoints
    const prodRules = buildCinemaManagerGroupRules({
      projectName: "CinemaFlow",
      projectDescription: "Desc",
      groupName: "Phòng sản xuất test",
      museMembers: [{ muse_recipient: recipients[0]!, name: "Agent0" }],
      openaiAgentName: "Director",
    });
    assert.equal(/cinemaflow/i.test(prodRules.replace(/CẤM nhắc từ "CinemaFlow"[^\n]*/g, "")), false);
    assert.ok(prodRules.includes('CẤM nhắc từ "CinemaFlow"'));

    const cfBanSubmit = await fetch(`${apiBaseUrl}/api/messages/submit`, {
      method: "POST",
      headers: btnHeaders,
      body: JSON.stringify({
        group_id: btnMgrBefore.group_id,
        action: "chat",
        params: { prompt: "Test CinemaFlow mention" },
      }),
    });
    assert.equal(cfBanSubmit.status, 400);
    assert.equal(((await cfBanSubmit.json()) as { error: string }).error, "cinemaflow_forbidden_in_group");

    const cfBanOaiPost = await fetch(
      `${apiBaseUrl}/api/conversations/${btnMgrBefore.conversation_id}/openai-messages`,
      {
        method: "POST",
        headers: btnHeaders,
        body: JSON.stringify({
          role: "agent",
          agent_ref: openaiAgentId,
          agent_name: "Director",
          content: "CinemaFlow production reply",
          status: "done",
        }),
      },
    );
    assert.equal(cfBanOaiPost.status, 400);
    assert.equal(((await cfBanOaiPost.json()) as { error: string }).error, "cinemaflow_forbidden_in_group");
    console.log("PASS no chat text triggers for start/stop/approve, direct message_id approve, conversation manager metadata, and CinemaFlow ban");
  }

  console.log(
    "PASS CinemaFlow: storyboard characterImages multimodal, oversized character image compression, character prompt reconciliation & reference lock, round timeout cutoff & re-dispatch, low-score (<70) supplement, genCountPerNode=4 & videoGenCountPerNode=2 parallel rounds, QA 0-100 scoring, imageEdges, scarce-agent slot filling, silent chat keepalive, 6-tier orchestration priority (free quota > non-gmail > additional quota > speed > QA score > random), legacy Pizza migration, epoch guard, QA error recovery, 3-attempt memory reset & agent rotation, studio workspace & dynamic rules, topology check, HTTP start/stop & cleanup, cascading production project delete & shared resource GC",
  );
} catch (err) {
  console.error("TEST FAILURE:", err);
  throw err;
} finally {
  stopCinemaManagers();
  await waitForIdleCinemaManagersForTest();
  flushProductionVerboseJournal();
  await new Promise<void>((resolve) => apiServer.close(() => resolve()));
  await new Promise<void>((resolve) => server.close(() => resolve()));
  db.close();
  await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }).catch(() => {});
}
