import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const tempDir = mkdtempSync(path.join(tmpdir(), "muse-relay-llm-chat-"));
process.env.RELAY_DB_PATH = path.join(tempDir, "test.db");

const { db } = await import("../src/db.js");
const { initSchema } = await import("../src/db/schema.js");
const { ensureCinemaManagerConversation, cinemaManagerInfo } = await import("../src/cinemaManager.js");
const { updateProjectTx } = await import("../src/tools.js");
const {
  buildComposerMentionNames,
  resolveConvSendRoute,
  selectOpenAITargets,
  shouldRequireMention,
} = await import("../../dashboard/src/lib/conversationRouting.ts");
const { parseMentionSpans } = await import("../../dashboard/src/lib/mentions.ts");

test.after(() => {
  try {
    db.close();
  } catch {
    // ignore
  }
  rmSync(tempDir, { recursive: true, force: true });
});

function seedOwnerProjectAndAgents() {
  const ownerId = randomUUID();
  const oaiId = randomUUID();
  const muse1 = randomUUID();
  const muse2 = randomUUID();
  const projectId = randomUUID();

  db.prepare(
    "INSERT INTO relay_agents_openai (id, owner_id, name, base_url, model, api_key) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(oaiId, ownerId, "GPT-6.2-Sol", "https://api.example.com/v1", "gpt-6.2", "sk-test");
  db.prepare(
    "INSERT INTO relay_muses (id, owner_id, name, recipient, token_hash, cap_chat, cap_image, cap_video) VALUES (?, ?, ?, ?, NULL, 1, 1, 1)",
  ).run(randomUUID(), ownerId, "Nyx", muse1);
  db.prepare(
    "INSERT INTO relay_muses (id, owner_id, name, recipient, token_hash, cap_chat, cap_image, cap_video) VALUES (?, ?, ?, ?, NULL, 1, 1, 1)",
  ).run(randomUUID(), ownerId, "Koda", muse2);
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO relay_tool_projects (id, owner_id, tool_id, name, description, openai_agent_id, muse_recipients_json, state_json, orchestrator, created_at, updated_at)
     VALUES (?, ?, 'cinemaflow', 'Test Project', '', '', ?, '{"scenes":[]}', 'cinema_manager', ?, ?)`,
  ).run(projectId, ownerId, JSON.stringify([muse1, muse2]), now, now);

  return { ownerId, oaiId, muse1, muse2, projectId };
}

test("switching project controller to OpenAI LLM syncs conversation mode from muse_group to mixed and back", () => {
  const { ownerId, oaiId, muse1, projectId } = seedOwnerProjectAndAgents();

  const initialMgr = ensureCinemaManagerConversation(projectId, ownerId, false);
  const convBefore = db
    .prepare("SELECT mode, participants FROM relay_conversations WHERE id = ?")
    .get(initialMgr.conversation_id) as { mode: string; participants: string };
  assert.equal(convBefore.mode, "muse_group");

  updateProjectTx.immediate({
    projectId,
    ownerId,
    openaiAgentId: oaiId,
    controllerRecipient: null,
    now: new Date().toISOString(),
  });

  const convAfterOai = db
    .prepare("SELECT mode, participants FROM relay_conversations WHERE id = ?")
    .get(initialMgr.conversation_id) as { mode: string; participants: string };
  assert.equal(convAfterOai.mode, "mixed");
  const parsedOai = JSON.parse(convAfterOai.participants) as Array<{ kind: string; ref: string; name: string }>;
  assert.equal(parsedOai.some((p) => p.kind === "openai" && p.ref === oaiId && p.name === "GPT-6.2-Sol"), true);

  updateProjectTx.immediate({
    projectId,
    ownerId,
    controllerRecipient: muse1,
    now: new Date().toISOString(),
  });

  const convAfterMuse = db
    .prepare("SELECT mode, participants FROM relay_conversations WHERE id = ?")
    .get(initialMgr.conversation_id) as { mode: string; participants: string };
  assert.equal(convAfterMuse.mode, "muse_group");
  const parsedMuse = JSON.parse(convAfterMuse.participants) as Array<{ kind: string }>;
  assert.equal(parsedMuse.some((p) => p.kind === "openai"), false);
  assert.equal(cinemaManagerInfo(projectId)?.controller_recipient, muse1);
});

test("ensureSchema backfills legacy muse_group conversations that already contain an OpenAI controller", () => {
  const { ownerId, oaiId, muse1 } = seedOwnerProjectAndAgents();
  const chatProjectId = randomUUID();
  const convId = randomUUID();
  db.prepare("INSERT INTO relay_projects (id, owner_id, name, description) VALUES (?, ?, 'P', '')").run(
    chatProjectId,
    ownerId,
  );
  db.prepare(
    `INSERT INTO relay_conversations (id, project_id, owner_id, title, mode, participants)
     VALUES (?, ?, ?, 'Broken Legacy', 'muse_group', ?)`,
  ).run(
    convId,
    chatProjectId,
    ownerId,
    JSON.stringify([
      { kind: "openai", ref: oaiId, name: "GPT-6.2-Sol" },
      { kind: "muse", ref: muse1, name: "Nyx" },
    ]),
  );

  initSchema(db);

  const repaired = db
    .prepare("SELECT mode FROM relay_conversations WHERE id = ?")
    .get(convId) as { mode: string };
  assert.equal(repaired.mode, "mixed");
});

test("composer mention roster, requireMention, and send routing work for LLM controller without waking @all", () => {
  const names = buildComposerMentionNames({
    mode: "mixed",
    openaiParticipants: [{ name: "GPT-6.2-Sol" }],
    museParticipants: [{ name: "Nyx" }, { name: "Koda" }],
  });
  assert.deepEqual(names, ["GPT-6.2-Sol", "Nyx", "Koda"]);

  // Tagging the LLM controller is recognized as a valid mention span and routes to OpenAI only.
  const spans = parseMentionSpans("@GPT-6.2-Sol kiểm tra cảnh 1", names ?? []);
  assert.equal(spans.length, 1);
  assert.equal(spans[0]?.name, "GPT-6.2-Sol");
  assert.equal(spans[0]?.all, false);

  assert.equal(
    shouldRequireMention({ mode: "muse_group", deskGroup: false, openaiParticipantCount: 1 }),
    false,
  );
  assert.equal(
    shouldRequireMention({ mode: "muse_group", deskGroup: false, openaiParticipantCount: 0 }),
    true,
  );

  assert.equal(
    resolveConvSendRoute({
      mode: "muse_group",
      deskGroup: false,
      hasMuseTag: false,
      openaiParticipantCount: 1,
    }),
    "openai",
  );
  assert.equal(
    resolveConvSendRoute({
      mode: "mixed",
      deskGroup: false,
      hasMuseTag: true,
      openaiParticipantCount: 1,
    }),
    "mixed_muse",
  );
  assert.equal(
    resolveConvSendRoute({
      mode: "muse_group",
      deskGroup: false,
      hasMuseTag: false,
      openaiParticipantCount: 0,
    }),
    "group",
  );

  const picked = selectOpenAITargets(
    [{ name: "GPT-6.2-Sol" }, { name: "Claude-Backup" }],
    "@GPT-6.2-Sol hello",
    parseMentionSpans,
  );
  assert.deepEqual(picked, [{ name: "GPT-6.2-Sol" }]);
});
