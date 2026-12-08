import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const dir = await mkdtemp(path.join(os.tmpdir(), "group-test-02-"));
process.env.RELAY_DB_PATH = path.join(dir, "test.db");
process.env.RELAY_SIGNING_SECRET = "group-test-02-secret";
process.env.OWNER_DISPLAY_NAME = "Anh Phương";
const ownerId = randomUUID();
const otherOwnerId = randomUUID();
process.env.RELAY_OWNER_ID = ownerId;

const { db } = await import("../server/src/db.js");
const { initSchema } = await import("../server/src/db/schema.js");
const express = createRequire(import.meta.url)("../server/node_modules/express");
const { saveGatewayFile } = await import("../server/src/files.js");
const { mountOwnerApi } = await import("../server/src/ownerApi.js");
const { mountRelayRoutes } = await import("../server/src/relay/routes.js");
const { buildGroupRules, GROUP_TURN_LIMIT } = await import("../server/src/relay/groups.js");
const {
  buildRosterNote,
  buildWireHeaders,
  buildWireRequestBody,
  handleOpenAIChat,
  normalizeOpenAIFilesUrl,
} = await import("../server/src/openai.js");
const { requireOwnerAuth } = await import("../server/src/auth.js");

const capturedUploads: Array<{
  url: string;
  contentType: string;
  auth: string;
  bodyText: string;
}> = [];
let finishMockStream: (() => void) | undefined;
const capturedCompletions: Array<{
  url: string;
  headers: http.IncomingHttpHeaders;
  body: Record<string, unknown>;
}> = [];

const mockProvider = http.createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const buf = Buffer.concat(chunks);
  const url = req.url ?? "";

  if (req.method === "POST" && url.endsWith("/files")) {
    capturedUploads.push({
      url,
      contentType: String(req.headers["content-type"] ?? ""),
      auth: String(req.headers["authorization"] ?? ""),
      bodyText: buf.toString("latin1"),
    });
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        id: `file-mock-${capturedUploads.length}`,
        object: "file",
        bytes: buf.length,
        purpose: "user_data",
      }),
    );
    return;
  }

  if (req.method === "POST" && url.endsWith("/chat/completions")) {
    const parsed = JSON.parse(buf.toString("utf8")) as Record<string, unknown>;
    capturedCompletions.push({ url, headers: req.headers, body: parsed });
    const messages = parsed.messages as Array<{ content: unknown }>;
    const lastMsgContent = messages.at(-1)?.content;
    const prompt =
      typeof lastMsgContent === "string"
        ? lastMsgContent
        : Array.isArray(lastMsgContent)
          ? String(
              (lastMsgContent.find((p: any) => p?.type === "text") as { text?: string } | undefined)
                ?.text ?? "",
            )
          : "";
    if (prompt === "stream fixture" || prompt === "interrupted stream fixture" || prompt === "invalid json sse fixture") {
      assert.equal(parsed.stream, true);
      assert.deepEqual(parsed.response_format, { type: "json_object" });
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const send = (content: string) => res.write(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`);
      if (prompt === "invalid json sse fixture") {
        send("not valid json");
        res.end("data: [DONE]\n\n");
        return;
      }
      send('{"chat_type":"single",');
      if (prompt === "interrupted stream fixture") {
        res.end();
      } else {
        finishMockStream = () => {
          send('"messages":[{"recipient":"Nyx","content":"đã xong."}]}');
          res.end("data: [DONE]\n\n");
        };
      }
      return;
    }

    const fixtureReplies: Record<string, string> = {
      "multi fixture": JSON.stringify({
        chat_type: "multiple",
        messages: [
          { recipient: "Nyx", content: "Vẽ cảnh 1 giúp anh" },
          { recipient: "GPT-6.3-Helper", content: "Kiểm tra script giúp anh" },
          { recipient: null, content: "Đã phân công xong cho nhóm." },
        ],
      }),
      "owner only fixture": JSON.stringify({
        chat_type: "single",
        messages: [{ recipient: null, content: "  Hoàn tất cho Owner.  " }],
      }),
      "bad syntax": '```json\n{"chat_type":"single","messages":[{"recipient":"Nyx","content":"hi"}]}\n```',
      "missing chat_type": JSON.stringify({ messages: [{ recipient: "Nyx", content: "hi" }] }),
      "single two items": JSON.stringify({
        chat_type: "single",
        messages: [
          { recipient: "Nyx", content: "a" },
          { recipient: "Phu", content: "b" },
        ],
      }),
      "unknown recipient": JSON.stringify({
        chat_type: "single",
        messages: [{ recipient: "Ghost", content: "hi" }],
      }),
      "archived recipient": JSON.stringify({
        chat_type: "single",
        messages: [{ recipient: "GPT-Archived", content: "hi" }],
      }),
      "self recipient": JSON.stringify({
        chat_type: "single",
        messages: [{ recipient: "GPT-6.2-Sol", content: "hi" }],
      }),
      "all recipient": JSON.stringify({
        chat_type: "single",
        messages: [{ recipient: "@all", content: "hi" }],
      }),
      "owner recipient": JSON.stringify({
        chat_type: "single",
        messages: [{ recipient: "Anh Phương", content: "hi" }],
      }),
      "cinemaflow mention": JSON.stringify({
        chat_type: "single",
        messages: [{ recipient: "Nyx", content: "Chuẩn bị cho CinemaFlow nhé" }],
      }),
    };

    const replyText =
      fixtureReplies[prompt] ??
      JSON.stringify({
        chat_type: "single",
        messages: [{ recipient: "Nyx", content: "Sol đã xem video MP4 qua file_id thành công." }],
      });
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        id: "cmpl-mock-1",
        object: "chat.completion",
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: replyText,
            },
            finish_reason: "stop",
          },
        ],
      }),
    );
    return;
  }

  res.writeHead(404, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: "not_found" }));
});

await new Promise<void>((resolve) => mockProvider.listen(0, "127.0.0.1", resolve));
const mockAddr = mockProvider.address() as { port: number };
const mockBaseUrl = `http://127.0.0.1:${mockAddr.port}/v1`;

const app = express();
app.use(express.json({ limit: "2mb" }));
mountRelayRoutes(app);
mountOwnerApi(app);
app.post("/api/openai/chat", requireOwnerAuth, handleOpenAIChat);

const server = app.listen(0, "127.0.0.1");
await new Promise<void>((resolve) => server.once("listening", resolve));
const address = server.address() as { port: number };
const apiBase = `http://127.0.0.1:${address.port}`;

const token = randomUUID();
const now = new Date().toISOString();

try {
  // Seed owners & session
  db.prepare(
    "INSERT INTO owner_users (id, email, password_hash, display_name) VALUES (?, 'test@local', 'hash', 'Anh Phương')",
  ).run(ownerId);
  db.prepare(
    "INSERT INTO owner_users (id, email, password_hash, display_name) VALUES (?, 'other@local', 'hash', 'Other Owner')",
  ).run(otherOwnerId);
  db.prepare(
    "INSERT INTO owner_sessions (id, user_id, token_hash, expires_at) VALUES (?, ?, ?, ?)",
  ).run(
    randomUUID(),
    ownerId,
    createHash("sha256").update(token).digest("hex"),
    new Date(Date.now() + 3600_000).toISOString(),
  );

  const solId = randomUUID();
  const otherOaiId = randomUUID();
  const helperOaiId = randomUUID();
  const archivedOaiId = randomUUID();
  const nyxId = randomUUID();
  const nyxToken = randomUUID();
  const phuId = randomUUID();
  const phuToken = randomUUID();
  const groupId = randomUUID();
  const convId = randomUUID();
  const projId = randomUUID();

  db.prepare(
    `INSERT INTO relay_agents_openai
      (id, owner_id, name, base_url, model, api_key, wire_api, modality, system_prompt)
     VALUES (?, ?, 'GPT-6.2-Sol', ?, 'gpt-6.2-sol', 'mock-key-sol', 'chat_completions', 'chat', 'Em là GPT 6.2 Sol.')`,
  ).run(solId, ownerId, mockBaseUrl);
  db.prepare(
    `INSERT INTO relay_agents_openai
      (id, owner_id, name, base_url, model, api_key, wire_api, modality, system_prompt)
     VALUES (?, ?, 'GPT-6.1-Sol', ?, 'gpt-6.1-sol', 'mock-key-other', 'responses', 'chat', 'Helper')`,
  ).run(otherOaiId, ownerId, mockBaseUrl);
  db.prepare(
    `INSERT INTO relay_agents_openai
      (id, owner_id, name, base_url, model, api_key, wire_api, modality, system_prompt)
     VALUES (?, ?, 'GPT-6.3-Helper', ?, 'gpt-6.3-helper', 'mock-key-helper', 'chat_completions', 'chat', 'Helper 6.3')`,
  ).run(helperOaiId, ownerId, mockBaseUrl);
  db.prepare(
    `INSERT INTO relay_agents_openai
      (id, owner_id, name, base_url, model, api_key, wire_api, modality, system_prompt, archived_at)
     VALUES (?, ?, 'GPT-Archived', ?, 'gpt-archived', 'mock-key-arch', 'chat_completions', 'chat', 'Archived', ?)`,
  ).run(archivedOaiId, ownerId, mockBaseUrl, now);

  db.prepare(
    `INSERT INTO relay_muses
      (id, owner_id, recipient, name, token_hash, setup_done, last_claim_at, cap_chat, cap_image, cap_video)
     VALUES (?, ?, ?, 'Nyx', ?, 1, ?, 1, 1, 1)`,
  ).run(
    randomUUID(),
    ownerId,
    nyxId,
    createHash("sha256").update(nyxToken).digest("hex"),
    now,
  );
  db.prepare(
    `INSERT INTO relay_muses
      (id, owner_id, recipient, name, token_hash, setup_done, last_claim_at, cap_chat, cap_image, cap_video)
     VALUES (?, ?, ?, 'Phu', ?, 1, ?, 1, 0, 0)`,
  ).run(
    randomUUID(),
    ownerId,
    phuId,
    createHash("sha256").update(phuToken).digest("hex"),
    now,
  );

  const rules = buildGroupRules(
    "test",
    [
      { muse_recipient: phuId, name: "Phu" },
      { muse_recipient: nyxId, name: "Nyx" },
    ],
    [{ name: "GPT-6.2-Sol" }, { name: "GPT-6.3-Helper" }],
  );
  db.prepare(
    "INSERT INTO relay_groups (id, owner_id, name, rules, created_at) VALUES (?, ?, 'test', ?, ?)",
  ).run(groupId, ownerId, rules, now);
  db.prepare(
    "INSERT INTO relay_group_members (group_id, muse_recipient, name, joined_at) VALUES (?, ?, ?, ?)",
  ).run(groupId, phuId, "Phu", now);
  db.prepare(
    "INSERT INTO relay_group_members (group_id, muse_recipient, name, joined_at) VALUES (?, ?, ?, ?)",
  ).run(groupId, nyxId, "Nyx", now);

  const participants = [
    { kind: "muse", ref: phuId, name: "Phu" },
    { kind: "muse", ref: nyxId, name: "Nyx" },
    { kind: "openai", ref: solId, name: "GPT-6.2-Sol" },
    { kind: "openai", ref: helperOaiId, name: "GPT-6.3-Helper" },
    { kind: "openai", ref: archivedOaiId, name: "GPT-Archived" },
  ];
  db.prepare(
    `INSERT INTO relay_projects (id, owner_id, name, created_at) VALUES (?, ?, 'Default', ?)`,
  ).run(projId, ownerId, now);
  db.prepare(
    `INSERT INTO relay_conversations (id, project_id, owner_id, title, mode, group_id, participants, created_at)
     VALUES (?, ?, ?, 'test', 'mixed', ?, ?, ?)`,
  ).run(convId, projId, ownerId, groupId, JSON.stringify(participants), now);

  // 1. Assert buildGroupRules + buildRosterNote enforce exact roster names & non-contradictory tagging
  assert.ok(
    rules.includes("BẮT BUỘC dùng đúng tên đầy đủ @Tên trong roster"),
    "buildGroupRules must mandate exact full @Name from roster",
  );
  assert.ok(
    rules.includes("khớp DUY NHẤT một thành viên"),
    "buildGroupRules must require unique match when resolving owner abbreviations",
  );
  assert.equal(/\bmuse\b|\bbot\b/i.test(rules), false, "buildGroupRules must not expose Muse/bot wording");

  const rosterNote = buildRosterNote(
    { id: convId, title: "test", mode: "mixed", group_id: groupId, participants },
    { name: "test", rules },
    { id: solId, name: "GPT-6.2-Sol" },
  );
  assert.ok(rosterNote, "buildRosterNote must return prompt text");
  assert.equal(
    /do not[^.\n]*rely on "@name"|do not[^.\n]*trigger/i.test(rosterNote),
    false,
    "buildRosterNote must not tell OpenAI model not to rely on @Name tags",
  );
  assert.ok(rosterNote.includes("@Phu"), "roster note must include @Phu");
  assert.ok(rosterNote.includes("@Nyx"), "roster note must include @Nyx");
  assert.ok(rosterNote.includes("@GPT-6.2-Sol"), "roster note must include @GPT-6.2-Sol");
  assert.ok(
    rosterNote.includes("MANDATORY TAG FORMAT") && rosterNote.includes("ABBREVIATION RULE"),
    "roster note must enforce full roster name and unique abbreviation inference",
  );
  assert.equal(/\bmuse\b|\bbot\b/i.test(rosterNote), false, "roster note must avoid Muse/bot terminology");
  assert.ok(rules.includes('CẤM nhắc từ "CinemaFlow"'), "buildGroupRules must forbid CinemaFlow");
  assert.ok(rosterNote.includes('Never mention "CinemaFlow"'), "buildRosterNote must forbid CinemaFlow");

  const structuredRosterNote = buildRosterNote(
    { id: convId, title: "test", mode: "mixed", group_id: groupId, participants },
    { name: "test", rules },
    { id: solId, name: "GPT-6.2-Sol" },
    { structuredGroupJson: true },
  );
  assert.ok(structuredRosterNote?.includes("STRICT JSON OUTPUT ONLY"));
  assert.ok(structuredRosterNote?.includes('"chat_type"'));
  assert.ok(structuredRosterNote?.includes('Never mention "CinemaFlow"'));
  assert.equal(/\bmuse\b|\bbot\b/i.test(structuredRosterNote ?? ""), false);

  // 2. Nyx sends a video handover to @Sol (unique abbreviation) -> relay_openai_messages receives file_paths
  const videoBytes = Buffer.from("FAKE_MP4_HEADER_BYTES_1234567890_VIDEO_STREAM");
  const otherOwnerVideo = saveGatewayFile({
    ownerId: otherOwnerId,
    uploaderKind: "owner",
    filename: "forbidden-other-owner.mp4",
    mimeType: "video/mp4",
    buffer: Buffer.from("OTHER_OWNER_SECRET_VIDEO"),
  });

  // Seed owner message + fanout to Nyx, then Nyx claims and submits result tagging @Sol with gw:// video
  const initSubmit = await fetch(`${apiBase}/api/messages/submit`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      group_id: groupId,
      action: "chat",
      owner_name: "Anh Phương",
      params: { prompt: "@Nyx dựng video rồi bàn giao cho Sol kiểm tra" },
    }),
  });
  assert.equal(initSubmit.status, 201);

  const nyxClaimRes = await fetch(`${apiBase}/functions/v1/claim_message`, {
    method: "POST",
    headers: { "x-relay-token": nyxToken, "Content-Type": "application/json" },
    body: "{}",
  });
  assert.equal(nyxClaimRes.status, 200);
  const nyxClaim = (await nyxClaimRes.json()) as {
    message: { id: string; claim_id: string };
    group?: { system_prompt?: string | null };
  };
  assert.ok(nyxClaim.group?.system_prompt?.includes("BẮT BUỘC dùng đúng tên đầy đủ"));

  const savedVideo = saveGatewayFile({
    ownerId,
    recipient: nyxId,
    messageId: nyxClaim.message.id,
    claimId: nyxClaim.message.claim_id,
    uploaderKind: "muse",
    filename: "2026-12-08_bandit-reel-v3.mp4",
    mimeType: "video/mp4",
    buffer: videoBytes,
  });

  const nyxSubmitRes = await fetch(`${apiBase}/functions/v1/submit_result`, {
    method: "POST",
    headers: { "x-relay-token": nyxToken, "Content-Type": "application/json" },
    body: JSON.stringify({
      message_id: nyxClaim.message.id,
      claim_id: nyxClaim.message.claim_id,
      status: "done",
      output: {
        file_paths: [savedVideo.gwPath],
        text: "@Sol Nhờ kiểm tra giúp bản dựng MP4 đính kèm.",
        notes: null,
      },
    }),
  });
  assert.equal(nyxSubmitRes.status, 200);

  const pendingSol = db
    .prepare(
      `SELECT id, status, turn, file_paths, content
       FROM relay_openai_messages
       WHERE conversation_id = ? AND agent_ref = ? AND status = 'pending'
       ORDER BY created_at DESC LIMIT 1`,
    )
    .get(convId, solId) as
    | { id: string; status: string; turn: number; file_paths: string; content: string }
    | undefined;
  assert.ok(pendingSol, "Nyx -> @Sol must queue pending relay_openai_messages row");
  assert.equal(pendingSol.turn, 2);
  assert.deepEqual(JSON.parse(pendingSol.file_paths), [savedVideo.gwPath]);

  // 3. Call POST /api/openai/chat (claim -> chat completion -> verify multipart /files + file_id in chat_completions)
  const claimRes = await fetch(`${apiBase}/api/openai-messages/${pendingSol.id}/claim`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(claimRes.status, 200);
  assert.equal(((await claimRes.json()) as { claimed: boolean }).claimed, true);

  const chatRes = await fetch(`${apiBase}/api/openai/chat`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      agent_id: solId,
      conversation_id: convId,
      message_id: pendingSol.id,
      attachment_file_paths: JSON.parse(pendingSol.file_paths),
      messages: [{ role: "user", content: `[Nyx]: ${pendingSol.content}` }],
    }),
  });
  assert.equal(chatRes.status, 200);
  const chatBody = (await chatRes.json()) as { content: string; error: string | null };
  assert.equal(chatBody.error, null);
  assert.equal(chatBody.content, "@Nyx Sol đã xem video MP4 qua file_id thành công.");

  // Assert mock provider received multipart upload FIRST, then chat/completions with { type: "file", file: { file_id } }
  assert.equal(capturedUploads.length, 1, "expected 1 multipart upload to mock /v1/files");
  assert.ok(
    capturedUploads[0]!.contentType.toLowerCase().includes("multipart/form-data"),
    `expected multipart/form-data header, got ${capturedUploads[0]!.contentType}`,
  );
  assert.ok(
    capturedUploads[0]!.bodyText.includes('name="purpose"') &&
      capturedUploads[0]!.bodyText.includes("user_data") &&
      capturedUploads[0]!.bodyText.includes('filename="2026-12-08_bandit-reel-v3.mp4"') &&
      capturedUploads[0]!.bodyText.includes("FAKE_MP4_HEADER_BYTES_1234567890_VIDEO_STREAM"),
    "multipart form body must include purpose=user_data, filename, and exact MP4 bytes",
  );

  assert.equal(capturedCompletions.length, 1, "expected 1 chat/completions request");
  const sentMsgs = capturedCompletions[0]!.body.messages as Array<{
    role: string;
    content: unknown;
  }>;
  const sysMsg = sentMsgs.find((m) => m.role === "system");
  assert.ok(
    typeof sysMsg?.content === "string" && sysMsg.content.includes("MANDATORY TAG FORMAT"),
    "system message sent to Sol must carry strict roster prompt",
  );
  const lastUserMsg = sentMsgs.filter((m) => m.role === "user").pop();
  assert.ok(Array.isArray(lastUserMsg?.content), "last user message content must be multipart array");
  const filePart = (lastUserMsg!.content as Array<Record<string, unknown>>).find(
    (p) => p.type === "file",
  ) as { type: string; file?: { file_id?: string } } | undefined;
  assert.deepEqual(filePart, { type: "file", file: { file_id: "file-mock-1" } });

  // Verify unauthorized gw:// path owned by another user is NEVER uploaded to mock provider
  const uploadsBeforeUnauth = capturedUploads.length;
  const unauthChatRes = await fetch(`${apiBase}/api/openai/chat`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      agent_id: solId,
      conversation_id: convId,
      attachment_file_paths: [otherOwnerVideo.gwPath],
      messages: [{ role: "user", content: "Check unauthorized file" }],
    }),
  });
  assert.equal(unauthChatRes.status, 200);
  assert.equal(capturedUploads.length, uploadsBeforeUnauth, "other-owner gw:// file must NOT be uploaded");
  const unauthLastUser = (
    capturedCompletions[1]!.body.messages as Array<{ role: string; content: unknown }>
  )
    .filter((m) => m.role === "user")
    .pop();
  assert.equal(typeof unauthLastUser?.content, "string");
  assert.ok(
    String(unauthLastUser?.content).includes("temporary link unavailable"),
    "unauthorized gw:// must fall back without signed URL or file_id",
  );

  // 4. Verify wire payload builders for responses and anthropic file IDs + files URL normalization
  assert.equal(normalizeOpenAIFilesUrl("https://api.example.com/v1", "chat_completions"), "https://api.example.com/v1/files");
  assert.equal(normalizeOpenAIFilesUrl("https://api.example.com/v1/chat/completions", "chat_completions"), "https://api.example.com/v1/files");
  assert.equal(normalizeOpenAIFilesUrl("https://api.anthropic.com", "anthropic"), "https://api.anthropic.com/v1/files");

  const fileMsgs = [
    {
      role: "user" as const,
      content: [
        { type: "text" as const, text: "Inspect attached file" },
        { type: "file" as const, file: { file_id: "file-mock-99" } },
      ],
    },
  ];
  const respBody = buildWireRequestBody({
    wireApi: "responses",
    model: "gpt-6.1-sol",
    messages: fileMsgs,
    stream: true,
  });
  assert.deepEqual((respBody.input as any[])[0].content[1], {
    type: "input_file",
    file_id: "file-mock-99",
  });
  const anthBody = buildWireRequestBody({
    wireApi: "anthropic",
    model: "claude-sonnet",
    messages: fileMsgs,
    stream: true,
  });
  assert.deepEqual((anthBody.messages as any[])[0].content[1], {
    type: "document",
    source: { type: "file", file_id: "file-mock-99" },
  });
  const anthHeaders = buildWireHeaders("k", "anthropic", true, { enableAnthropicFilesBeta: true });
  assert.equal(anthHeaders["anthropic-beta"], "files-api-2025-04-14");

  const jsonChatBody = buildWireRequestBody({
    wireApi: "chat_completions",
    model: "gpt-6.2-sol",
    messages: [{ role: "user", content: "hi" }],
    stream: true,
    responseFormatJson: true,
  });
  assert.deepEqual(jsonChatBody.response_format, { type: "json_object" });
  const jsonRespBody = buildWireRequestBody({
    wireApi: "responses",
    model: "gpt-6.1-sol",
    messages: [{ role: "user", content: "hi" }],
    stream: true,
    responseFormatJson: true,
  });
  assert.deepEqual(jsonRespBody.text, { format: { type: "json_object" } });

  // 5. Reproduce ConversationRoom.tsx exact order: PATCH status='done' FIRST, THEN fan-out submit to @Nyx!
  const markDoneRes = await fetch(`${apiBase}/api/openai-messages/${pendingSol.id}`, {
    method: "PATCH",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      status: "done",
      content: chatBody.content,
      error: null,
    }),
  });
  assert.equal(markDoneRes.status, 200);

  // Wrong speaker ref must fail 403
  const wrongSpeakerRes = await fetch(`${apiBase}/api/messages/submit`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      group_id: groupId,
      action: "chat",
      owner_name: "GPT-6.1-Sol",
      speaker: { kind: "openai", ref: otherOaiId, name: "GPT-6.1-Sol", pending_message_id: pendingSol.id },
      params: { prompt: "@Nyx spoofed speaker" },
    }),
  });
  assert.equal(wrongSpeakerRes.status, 403, "mismatched speaker ref must still return 403");

  // Valid Sol speaker AFTER status='done' MUST succeed with 201 and queue Nyx at turn 3!
  const fanoutAfterDoneRes = await fetch(`${apiBase}/api/messages/submit`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      group_id: groupId,
      action: "chat",
      owner_name: "GPT-6.2-Sol",
      speaker: { kind: "openai", ref: solId, name: "GPT-6.2-Sol", pending_message_id: pendingSol.id },
      params: { prompt: chatBody.content },
    }),
  });
  assert.equal(fanoutAfterDoneRes.status, 201, "fan-out after status='done' must succeed (not 403)");
  const fanoutBody = (await fanoutAfterDoneRes.json()) as { message_ids: string[] };
  assert.equal(fanoutBody.message_ids.length, 1, "must queue 1 relay_messages row for Nyx");

  // Duplicate fan-out with the same pending_message_id MUST be blocked (409 duplicate_fanout)
  const dupFanoutRes = await fetch(`${apiBase}/api/messages/submit`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      group_id: groupId,
      action: "chat",
      owner_name: "GPT-6.2-Sol",
      speaker: { kind: "openai", ref: solId, name: "GPT-6.2-Sol", pending_message_id: pendingSol.id },
      params: { prompt: chatBody.content },
    }),
  });
  assert.equal(dupFanoutRes.status, 409, "duplicate pending_message_id fan-out must be rejected with 409");

  // Nyx claims the queued message and receives GPT-6.2-Sol's tag message
  const nyxNextClaimRes = await fetch(`${apiBase}/functions/v1/claim_message`, {
    method: "POST",
    headers: { "x-relay-token": nyxToken, "Content-Type": "application/json" },
    body: "{}",
  });
  assert.equal(nyxNextClaimRes.status, 200);
  const nyxNext = (await nyxNextClaimRes.json()) as {
    message: { id: string; params: { prompt: string } };
  };
  assert.equal(
    nyxNext.message.params.prompt,
    `[GPT-6.2-Sol]: ${chatBody.content}`,
    "Nyx must receive GPT-6.2-Sol's tagged message",
  );

  // Turn limit enforcement on pending_message_id (turn = GROUP_TURN_LIMIT stops chain cleanly & fails closed for failed rows)
  const failedRowId = randomUUID();
  db.prepare(
    `INSERT INTO relay_openai_messages (id, conversation_id, owner_id, role, agent_ref, agent_name, content, status, turn)
     VALUES (?, ?, ?, 'agent', ?, 'GPT-6.2-Sol', 'failed', 'failed', 2)`,
  ).run(failedRowId, convId, ownerId, solId);
  const failedFanoutRes = await fetch(`${apiBase}/api/messages/submit`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      group_id: groupId,
      action: "chat",
      owner_name: "GPT-6.2-Sol",
      speaker: { kind: "openai", ref: solId, name: "GPT-6.2-Sol", pending_message_id: failedRowId },
      params: { prompt: "@Nyx should fail" },
    }),
  });
  assert.equal(failedFanoutRes.status, 403, "failed row must be rejected 403");

  const limitRowId = randomUUID();
  db.prepare(
    `INSERT INTO relay_openai_messages (id, conversation_id, owner_id, role, agent_ref, agent_name, content, status, turn)
     VALUES (?, ?, ?, 'agent', ?, 'GPT-6.2-Sol', 'limit reached', 'done', ?)`,
  ).run(limitRowId, convId, ownerId, solId, GROUP_TURN_LIMIT);
  const limitFanoutRes = await fetch(`${apiBase}/api/messages/submit`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      group_id: groupId,
      action: "chat",
      owner_name: "GPT-6.2-Sol",
      speaker: { kind: "openai", ref: solId, name: "GPT-6.2-Sol", pending_message_id: limitRowId },
      params: { prompt: "@Nyx over limit" },
    }),
  });
  assert.equal(limitFanoutRes.status, 201);
  assert.deepEqual(((await limitFanoutRes.json()) as { message_ids: string[] }).message_ids, []);

  // 6. Verify inline gw:// path inside user message text also uploads multipart & attaches file_id
  const uploadsBeforeInline = capturedUploads.length;
  const inlineRes = await fetch(`${apiBase}/api/openai/chat`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      agent_id: solId,
      conversation_id: convId,
      messages: [{ role: "user", content: `Kiểm tra giúp anh video ${savedVideo.gwPath}` }],
    }),
  });
  assert.equal(inlineRes.status, 200);
  assert.equal(capturedUploads.length, uploadsBeforeInline + 1, "inline gw:// path must trigger multipart upload");
  const inlineMsgs = capturedCompletions[capturedCompletions.length - 1]!.body.messages as Array<{
    role: string;
    content: unknown;
  }>;
  const inlineUser = inlineMsgs.filter((m) => m.role === "user").pop();
  assert.ok(Array.isArray(inlineUser?.content));
  assert.ok(
    (inlineUser!.content as Array<{ type?: string; file?: { file_id?: string } }>).some(
      (p) => p.type === "file" && p.file?.file_id === `file-mock-${capturedUploads.length}`,
    ),
    "inline gw:// completion request must attach uploaded file_id",
  );

  // 7. Verify ensureSchema idempotently migrates existing legacy "test" group rules
  const legacyGroupId = randomUUID();
  const legacyRules =
    'QUY CHẾ NHÓM "test". Bạn là một agent thành viên của nhóm này, cùng Owner (người điều phối) và các agent thành viên khác: @Phu, @Nyx.\n' +
    "- Trả lời ngắn gọn, đúng nhiệm vụ hiện tại của Owner.\n" +
    "- Muốn agent khác tiếp nối, phải tag chính xác @Tên agent đó trong output.text. Mỗi câu trả lời chỉ được tag TỐI ĐA MỘT agent.";
  db.prepare(
    "INSERT INTO relay_groups (id, owner_id, name, rules, created_at) VALUES (?, ?, 'test', ?, ?)",
  ).run(legacyGroupId, ownerId, legacyRules, now);
  initSchema(db);
  const migratedRow = db
    .prepare("SELECT rules FROM relay_groups WHERE id = ?")
    .get(legacyGroupId) as { rules: string };
  assert.ok(
    migratedRow.rules.includes("BẮT BUỘC dùng đúng tên đầy đủ @Tên trong roster"),
    "ensureSchema must upgrade legacy 'test' group rules",
  );

  const requestStream = (content: string) => fetch(`${apiBase}/api/openai/chat`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      agent_id: solId, conversation_id: convId, stream: true,
      messages: [{ role: "user", content }],
    }),
    signal: AbortSignal.timeout(5000),
  });

  // 8. Stream buffering: no raw JSON delta emitted while streaming; delta + done emitted only after full validation
  const streamed = await requestStream("stream fixture");
  assert.match(streamed.headers.get("content-type") ?? "", /text\/event-stream/);
  const reader = streamed.body!.getReader();
  const first = new TextDecoder().decode((await reader.read()).value);
  assert.match(first, /event: progress/);
  assert.doesNotMatch(first, /event: delta/, "must NEVER emit unvalidated JSON delta while streaming");
  assert.doesNotMatch(first, /event: done/);
  finishMockStream!();
  let tail = "";
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    tail += new TextDecoder().decode(chunk.value);
  }
  assert.match(tail, /event: delta[\s\S]*"text":"@Nyx đã xong\."/);
  assert.match(tail, /event: done[\s\S]*"chat_type":"single"[\s\S]*"content":"@Nyx đã xong\."/);

  const interrupted = await (await requestStream("interrupted stream fixture")).text();
  assert.doesNotMatch(interrupted, /event: delta/, "interrupted stream must emit NO delta");
  assert.match(interrupted, /event: done[\s\S]*"content":null[\s\S]*"error":"OpenAI stream ended before completion"/);

  const invalidJsonSse = await (await requestStream("invalid json sse fixture")).text();
  assert.doesNotMatch(invalidJsonSse, /event: delta/, "invalid JSON SSE stream must emit NO delta");
  assert.match(invalidJsonSse, /event: done[\s\S]*"content":null[\s\S]*"error":"invalid_structured_json"/);
  console.log("PASS groupchat SSE: buffered until valid JSON, no raw delta leaks, interrupted & invalid streams fail closed");

  // 9. Structured JSON multi-recipient & Owner-only + strict validation rejections (non-SSE 502)
  const multiChatRes = await fetch(`${apiBase}/api/openai/chat`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      agent_id: solId,
      conversation_id: convId,
      messages: [{ role: "user", content: "multi fixture" }],
    }),
  });
  assert.equal(multiChatRes.status, 200);
  const multiChatBody = (await multiChatRes.json()) as {
    content: string;
    chat_type: string;
    messages: Array<{ recipient: string | null; recipient_kind: string | null; recipient_ref: string | null; content: string }>;
    error: string | null;
  };
  assert.equal(multiChatBody.error, null);
  assert.equal(multiChatBody.chat_type, "multiple");
  assert.equal(multiChatBody.messages.length, 3);
  assert.deepEqual(multiChatBody.messages[0], {
    recipient: "Nyx",
    recipient_kind: "muse",
    recipient_ref: nyxId,
    content: "@Nyx Vẽ cảnh 1 giúp anh",
  });
  assert.deepEqual(multiChatBody.messages[1], {
    recipient: "GPT-6.3-Helper",
    recipient_kind: "openai",
    recipient_ref: helperOaiId,
    content: "@GPT-6.3-Helper Kiểm tra script giúp anh",
  });
  assert.deepEqual(multiChatBody.messages[2], {
    recipient: null,
    recipient_kind: null,
    recipient_ref: null,
    content: "Đã phân công xong cho nhóm.",
  });
  assert.equal(
    multiChatBody.content,
    "@Nyx Vẽ cảnh 1 giúp anh\n\n@GPT-6.3-Helper Kiểm tra script giúp anh\n\nĐã phân công xong cho nhóm.",
  );

  const ownerOnlyChatRes = await fetch(`${apiBase}/api/openai/chat`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      agent_id: solId,
      conversation_id: convId,
      messages: [{ role: "user", content: "owner only fixture" }],
    }),
  });
  assert.equal(ownerOnlyChatRes.status, 200);
  const ownerOnlyBody = (await ownerOnlyChatRes.json()) as {
    content: string;
    chat_type: string;
    messages: Array<{ recipient: string | null; recipient_kind: string | null; recipient_ref: string | null; content: string }>;
  };
  assert.equal(ownerOnlyBody.chat_type, "single");
  assert.equal(ownerOnlyBody.content, "Hoàn tất cho Owner.");
  assert.deepEqual(ownerOnlyBody.messages, [
    { recipient: null, recipient_kind: null, recipient_ref: null, content: "Hoàn tất cho Owner." },
  ]);

  const invalidCases: Array<[string, string]> = [
    ["bad syntax", "invalid_structured_json"],
    ["missing chat_type", "invalid_chat_type"],
    ["single two items", "single_chat_type_requires_one_message"],
    ["unknown recipient", "unknown_recipient"],
    ["archived recipient", "unknown_recipient"],
    ["self recipient", "forbidden_recipient_self"],
    ["all recipient", "forbidden_recipient_all"],
    ["owner recipient", "forbidden_recipient_owner"],
    ["cinemaflow mention", "cinemaflow_forbidden_in_group"],
  ];
  for (const [fixture, expectedError] of invalidCases) {
    const badRes = await fetch(`${apiBase}/api/openai/chat`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        agent_id: solId,
        conversation_id: convId,
        messages: [{ role: "user", content: fixture }],
      }),
    });
    assert.equal(badRes.status, 502, `expected 502 for ${fixture}`);
    const badJson = (await badRes.json()) as { content: unknown; error: string };
    assert.equal(badJson.content, null);
    assert.equal(badJson.error, expectedError, `expected ${expectedError} for ${fixture}`);
  }
  console.log("PASS structured JSON chat_type validation + rejection of invalid/self/@all/owner/archived/CinemaFlow");

  // 10. Backend splitting via submitRelayMessage (structured_messages & JSON params.prompt), dispatch_key idempotency, TURN_LIMIT
  const msgsBeforeInvalid = (db.prepare("SELECT count(*) AS n FROM relay_messages WHERE owner_id = ?").get(ownerId) as { n: number }).n;
  const badSubmitRes = await fetch(`${apiBase}/api/messages/submit`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      group_id: groupId,
      action: "chat",
      owner_name: "GPT-6.2-Sol",
      speaker: { kind: "openai", ref: solId, name: "GPT-6.2-Sol", dispatch_key: "bad-should-not-consume" },
      params: { prompt: "{ invalid json" },
    }),
  });
  assert.equal(badSubmitRes.status, 400);
  const badStructuredSubmitRes = await fetch(`${apiBase}/api/messages/submit`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      group_id: groupId,
      action: "chat",
      owner_name: "GPT-6.2-Sol",
      speaker: { kind: "openai", ref: solId, name: "GPT-6.2-Sol", dispatch_key: "bad-should-not-consume" },
      structured_messages: {
        chat_type: "single",
        messages: [{ recipient: "GPT-Archived", content: "Cannot target archived" }],
      },
      params: { prompt: "fallback" },
    }),
  });
  assert.equal(badStructuredSubmitRes.status, 400);
  assert.equal(
    (db.prepare("SELECT count(*) AS n FROM relay_messages WHERE owner_id = ?").get(ownerId) as { n: number }).n,
    msgsBeforeInvalid,
    "invalid structured submit must write zero messages",
  );
  assert.equal(
    db.prepare("SELECT 1 FROM relay_group_dispatch_keys WHERE dispatch_key = ?").get("bad-should-not-consume"),
    undefined,
    "invalid structured submit must not consume dispatch_key",
  );

  // Split multi-recipient dispatch with dispatch_key (no pending_message_id!)
  const splitDispatchKey = randomUUID();
  const splitSubmitRes = await fetch(`${apiBase}/api/messages/submit`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      group_id: groupId,
      action: "chat",
      owner_name: "GPT-6.2-Sol",
      speaker: { kind: "openai", ref: solId, name: "GPT-6.2-Sol", dispatch_key: splitDispatchKey },
      structured_messages: {
        chat_type: "multiple",
        messages: [
          { recipient: "Nyx", content: "Split task for Nyx" },
          { recipient: "Phu", content: "Split task for Phu" },
          { recipient: "GPT-6.3-Helper", content: "Split task for Helper" },
          { recipient: null, content: "Owner summary only" },
        ],
      },
      params: { prompt: "unused when structured_messages given" },
    }),
  });
  assert.equal(splitSubmitRes.status, 201, await splitSubmitRes.clone().text());
  const splitSubmitJson = (await splitSubmitRes.json()) as {
    message_ids: string[];
    openai_message_ids?: string[];
    status: string;
  };
  assert.equal(splitSubmitJson.status, "pending");
  assert.equal(splitSubmitJson.message_ids.length, 2, "must create 2 separate relay_messages (Nyx & Phu)");
  assert.equal(splitSubmitJson.openai_message_ids?.length, 1, "must create 1 pending relay_openai_messages (GPT-6.3-Helper)");

  const nyxSplitClaim = await fetch(`${apiBase}/functions/v1/claim_message`, {
    method: "POST",
    headers: { "x-relay-token": nyxToken, "Content-Type": "application/json" },
    body: "{}",
  });
  assert.equal(nyxSplitClaim.status, 200);
  const nyxSplitData = (await nyxSplitClaim.json()) as { message: { params: { prompt: string } } };
  assert.equal(nyxSplitData.message.params.prompt, "[GPT-6.2-Sol]: @Nyx Split task for Nyx");

  const phuSplitClaim = await fetch(`${apiBase}/functions/v1/claim_message`, {
    method: "POST",
    headers: { "x-relay-token": phuToken, "Content-Type": "application/json" },
    body: "{}",
  });
  assert.equal(phuSplitClaim.status, 200);
  const phuSplitData = (await phuSplitClaim.json()) as { message: { params: { prompt: string } } };
  assert.equal(phuSplitData.message.params.prompt, "[GPT-6.2-Sol]: @Phu Split task for Phu");

  const helperPending = db
    .prepare(
      "SELECT content, turn, status FROM relay_openai_messages WHERE id = ?",
    )
    .get(splitSubmitJson.openai_message_ids![0]!) as { content: string; turn: number; status: string };
  assert.equal(helperPending.status, "pending");
  assert.equal(helperPending.turn, 2);
  assert.equal(helperPending.content, "@GPT-6.3-Helper Split task for Helper");

  // Retry with same dispatch_key -> 409 duplicate_fanout
  const dupDispatchRes = await fetch(`${apiBase}/api/messages/submit`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      group_id: groupId,
      action: "chat",
      owner_name: "GPT-6.2-Sol",
      speaker: { kind: "openai", ref: solId, name: "GPT-6.2-Sol", dispatch_key: splitDispatchKey },
      structured_messages: {
        chat_type: "single",
        messages: [{ recipient: "Nyx", content: "Retry should be blocked" }],
      },
    }),
  });
  assert.equal(dupDispatchRes.status, 409);
  assert.equal(((await dupDispatchRes.json()) as { error: string }).error, "duplicate_fanout");

  // JSON directly in params.prompt + turn limit + dispatch_key idempotency
  const limitRow2Id = randomUUID();
  const limitDispatchKey = randomUUID();
  db.prepare(
    `INSERT INTO relay_openai_messages (id, conversation_id, owner_id, role, agent_ref, agent_name, content, status, turn)
     VALUES (?, ?, ?, 'agent', ?, 'GPT-6.2-Sol', 'at limit', 'done', ?)`,
  ).run(limitRow2Id, convId, ownerId, solId, GROUP_TURN_LIMIT);
  const limitJsonRes = await fetch(`${apiBase}/api/messages/submit`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      group_id: groupId,
      action: "chat",
      owner_name: "GPT-6.2-Sol",
      speaker: {
        kind: "openai",
        ref: solId,
        name: "GPT-6.2-Sol",
        pending_message_id: limitRow2Id,
        dispatch_key: limitDispatchKey,
      },
      params: {
        prompt: JSON.stringify({
          chat_type: "single",
          messages: [{ recipient: "Nyx", content: "Should be dropped at turn limit" }],
        }),
      },
    }),
  });
  assert.equal(limitJsonRes.status, 201);
  assert.deepEqual(await limitJsonRes.json(), {
    group_id: groupId,
    message_ids: [],
    status: "recorded",
  });
  const limitRetryRes = await fetch(`${apiBase}/api/messages/submit`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      group_id: groupId,
      action: "chat",
      owner_name: "GPT-6.2-Sol",
      speaker: { kind: "openai", ref: solId, name: "GPT-6.2-Sol", dispatch_key: limitDispatchKey },
      params: { prompt: JSON.stringify({ chat_type: "single", messages: [{ recipient: "Nyx", content: "retry" }] }) },
    }),
  });
  assert.equal(limitRetryRes.status, 409);

  // CinemaFlow ban in group endpoints (submitRelayMessage, POST openai-messages, PATCH openai-messages)
  const cfSubmitBan = await fetch(`${apiBase}/api/messages/submit`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      group_id: groupId,
      action: "chat",
      owner_name: "Anh Phương",
      params: { prompt: "@Nyx tạo video cho CinemaFlow" },
    }),
  });
  assert.equal(cfSubmitBan.status, 400);
  assert.equal(((await cfSubmitBan.json()) as { error: string }).error, "cinemaflow_forbidden_in_group");

  const cfPostOaiBan = await fetch(`${apiBase}/api/conversations/${convId}/openai-messages`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      role: "agent",
      agent_ref: solId,
      agent_name: "GPT-6.2-Sol",
      content: "Xin chào CinemaFlow",
      status: "done",
    }),
  });
  assert.equal(cfPostOaiBan.status, 400);
  assert.equal(((await cfPostOaiBan.json()) as { error: string }).error, "cinemaflow_forbidden_in_group");

  const cfPatchOaiBan = await fetch(`${apiBase}/api/openai-messages/${pendingSol.id}`, {
    method: "PATCH",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ content: "Update with cinemaflow" }),
  });
  assert.equal(cfPatchOaiBan.status, 400);
  assert.equal(((await cfPatchOaiBan.json()) as { error: string }).error, "cinemaflow_forbidden_in_group");

  console.log("PASS group-test-02: strict roster JSON, stream buffering, multi-recipient split, dispatch_key & turn limit, CinemaFlow ban, gw:// multipart upload, schema migration");
} finally {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await new Promise<void>((resolve) => mockProvider.close(() => resolve()));
  db.close();
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
}
