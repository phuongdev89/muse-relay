import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import express from "express";
import { reconcileLateOpenAiReply } from "../../dashboard/src/components/studio/openaiChatReconcile.ts";

test("Canvas async generate returns 202 immediately while M4A reference upload is slow, keeping polling unblocked, and GPT chat persists late reply after client disconnect", async () => {
  const temp = mkdtempSync(join(tmpdir(), "relay-gen-chat-upstream-"));
  const ownerId = "11111111-1111-4111-8111-111111111111";
  const nowIso = new Date().toISOString();
  const futureIso = new Date(Date.now() + 3_600_000).toISOString();
  const token = "test-owner-session-gen-chat";
  const tokenHash = createHash("sha256").update(token).digest("hex");

  const refBytes = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
  const outBytes = Buffer.from("89504e470d0a1a0a0000000d494844520001", "hex");

  let releaseRefGate: (() => void) | null = null;
  const refGate = new Promise<void>((resolve) => {
    releaseRefGate = resolve;
  });
  let uploadedBytes: Buffer | null = null;

  let releaseChatGate: (() => void) | null = null;
  const chatGate = new Promise<void>((resolve) => {
    releaseChatGate = resolve;
  });
  let notifyChatStarted: (() => void) | null = null;
  const chatStarted = new Promise<void>((resolve) => {
    notifyChatStarted = resolve;
  });
  let chatCalls = 0;
  let chatFailMode = false;

  const mockM4a = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname === "/v1/status") {
      res.writeHead(200, { "Content-Type": "application/json" }).end(
        JSON.stringify({
          service: "muse4ai",
          version: "4.0.0",
          key: { scope: "staff" },
          capabilities: {
            chat: true,
            image_from_text: true,
            image_edit: true,
            video_from_text: true,
            video_from_image: true,
          },
          accounts: {
            items: [
              {
                alias: "acc1@example.test",
                group: "ready",
                waiting_until: null,
                quota: { weekly_used_percent: 10, stale: false, tier: "ok", additional_remaining_label: null },
                execution: { mode: "http", active_path: "http", http_state: "healthy", running_http: 0, running_ui: 0, max_concurrent: 2, ui_max_concurrent: 1 },
              },
            ],
          },
          limits: {},
        }),
      );
      return;
    }
    if (url.pathname === "/v1/accounts") {
      res.writeHead(200, { "Content-Type": "application/json" }).end(
        JSON.stringify({
          accounts: [
            {
              id: "acc-1",
              alias: "acc1@example.test",
              group: "ready",
              state: "ready",
              employee: null,
              available: true,
              media_rotation: true,
              media_when_staffed: true,
              max_concurrent: 2,
            },
          ],
        }),
      );
      return;
    }
    if (url.pathname === "/v1/references" && req.method === "POST") {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      uploadedBytes = Buffer.concat(chunks);
      await refGate;
      res.writeHead(201, { "Content-Type": "application/json" }).end(JSON.stringify({ reference_id: "ref-large-1" }));
      return;
    }
    if (url.pathname === "/v1/jobs" && req.method === "POST") {
      res.writeHead(202, { "Content-Type": "application/json" }).end(
        JSON.stringify({
          jobs: [
            {
              id: "m4a-img-1",
              kind: "image",
              account: "acc1@example.test",
              status: "succeeded",
              conversation_id: null,
              result: null,
              error: null,
              note: null,
              outputs: [
                {
                  asset_id: "m4a-out-1",
                  available: true,
                  filename: "out.png",
                  mime: "image/png",
                  bytes: outBytes.length,
                  sha256: createHash("sha256").update(outBytes).digest("hex"),
                },
              ],
            },
          ],
        }),
      );
      return;
    }
    if (url.pathname === "/v1/assets/m4a-out-1/content") {
      res.writeHead(200, { "Content-Type": "image/png", "Content-Length": String(outBytes.length) }).end(outBytes);
      return;
    }
    res.writeHead(404).end();
  });

  const mockGpt = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname === "/v1/chat/completions" && req.method === "POST") {
      chatCalls += 1;
      notifyChatStarted?.();
      if (chatFailMode) {
        res.writeHead(500, { "Content-Type": "application/json" }).end(JSON.stringify({ error: { message: "real_upstream_error" } }));
        return;
      }
      await chatGate;
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
      });
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "Late GPT answer" }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
      res.end("data: [DONE]\n\n");
      return;
    }
    res.writeHead(404).end();
  });

  mockM4a.listen(0, "127.0.0.1");
  mockGpt.listen(0, "127.0.0.1");
  await Promise.all([
    new Promise<void>((resolve) => mockM4a.once("listening", resolve)),
    new Promise<void>((resolve) => mockGpt.once("listening", resolve)),
  ]);
  const m4aOrigin = `http://127.0.0.1:${(mockM4a.address() as AddressInfo).port}`;
  const gptOrigin = `http://127.0.0.1:${(mockGpt.address() as AddressInfo).port}`;

  process.env.RELAY_DB_PATH = join(temp, "relay.db");
  process.env.RELAY_SIGNING_SECRET = "gen-chat-upstream-secret";
  process.env.MUSE4AI_BASE_URL = m4aOrigin;
  process.env.MUSE4AI_API_KEY = "m4a-test-key";
  process.env.RELAY_OWNER_ID = ownerId;

  try {
  const { db } = await import("../src/db.ts");
  const { saveGatewayFile } = await import("../src/files.ts");
  const { mountTools } = await import("../src/tools.ts");
  const { mountOwnerApi } = await import("../src/ownerApi.ts");
  const { handleOpenAIChat } = await import("../src/openai.ts");
  const { requireOwnerAuth } = await import("../src/auth.ts");

  db.prepare(
    "INSERT OR IGNORE INTO owner_users (id, email, password_hash, role, created_at, updated_at) VALUES (?, ?, 'hash', 'admin', ?, ?)",
  ).run(ownerId, "owner@test.local", nowIso, nowIso);
  db.prepare(
    "INSERT OR REPLACE INTO owner_sessions (id, user_id, token_hash, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run("sess-1", ownerId, tokenHash, nowIso, futureIso, nowIso);

  const projectId = "33333333-3333-4333-8333-333333333333";
  const convId = "44444444-4444-4444-8444-444444444444";
  const agentId = "55555555-5555-4555-8555-555555555555";
  const otherAgentId = "88888888-8888-4888-8888-888888888888";
  const replyMsgId = "66666666-6666-4666-8666-666666666666";
  const replyFailId = "77777777-7777-4777-8777-777777777777";

  db.prepare(
    `INSERT INTO relay_agents_openai (id, owner_id, name, base_url, model, api_key, wire_api, system_prompt, modality, created_at)
     VALUES (?, ?, 'GPT Test', ?, 'gpt-4o', 'sk-test', 'chat_completions', '', 'chat', ?)`,
  ).run(agentId, ownerId, `${gptOrigin}/v1`, nowIso);
  db.prepare(
    `INSERT INTO relay_agents_openai (id, owner_id, name, base_url, model, api_key, wire_api, system_prompt, modality, created_at)
     VALUES (?, ?, 'GPT Other', ?, 'gpt-4o', 'sk-test', 'chat_completions', '', 'chat', ?)`,
  ).run(otherAgentId, ownerId, `${gptOrigin}/v1`, nowIso);
  db.prepare(
    `INSERT INTO relay_projects (id, owner_id, name, description, created_at)
     VALUES (?, ?, 'Proj', '', ?)`,
  ).run(projectId, ownerId, nowIso);
  db.prepare(
    `INSERT INTO relay_tool_projects (id, owner_id, tool_id, name, openai_agent_id, muse_recipients_json, state_json, created_at, updated_at, state_revision)
     VALUES (?, ?, 'cinemaflow', 'CF', ?, '[]', ?, ?, ?, 1)`,
  ).run(
    projectId,
    ownerId,
    agentId,
    JSON.stringify({
      scenes: [
        {
          id: "scene-0",
          startFrame: { selected: null, candidates: [] },
          endFrame: { selected: null, candidates: [] },
          video: { selected: null, candidates: [] },
        },
      ],
    }),
    nowIso,
    nowIso,
  );

  const savedRef = saveGatewayFile({
    ownerId,
    uploaderKind: "owner",
    filename: "large-ref.png",
    mimeType: "image/png",
    buffer: refBytes,
  });

  db.prepare(
    `INSERT INTO relay_conversations (id, owner_id, project_id, title, mode, participants, created_at)
     VALUES (?, ?, ?, 'GPT Room', 'openai', '[]', ?)`,
  ).run(convId, ownerId, projectId, nowIso);
  db.prepare(
    `INSERT INTO relay_openai_messages (id, owner_id, conversation_id, role, agent_ref, agent_name, content, status, execution_kind, created_at)
     VALUES (?, ?, ?, 'agent', ?, 'GPT Test', '', 'pending', 'chat', ?)`,
  ).run(replyMsgId, ownerId, convId, agentId, nowIso);
  db.prepare(
    `INSERT INTO relay_openai_messages (id, owner_id, conversation_id, role, agent_ref, agent_name, content, status, execution_kind, created_at)
     VALUES (?, ?, ?, 'agent', ?, 'GPT Test', '', 'pending', 'chat', ?)`,
  ).run(replyFailId, ownerId, convId, agentId, nowIso);

  const app = express();
  const jsonParser = express.json({ limit: "2mb" });
  app.post("/api/openai/chat", requireOwnerAuth, jsonParser, handleOpenAIChat);
  mountOwnerApi(app, jsonParser);
  mountTools(app, jsonParser);

  const srv = createServer(app);
  srv.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => srv.once("listening", resolve));
  const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;

  try {
    // 1. Canvas async generate returns 202 immediately even while M4A /v1/references is held
    const startMs = Date.now();
    const genRes = await fetch(`${base}/api/tools/projects/${projectId}/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        async: true,
        kind: "image",
        prompt: "Draw hero",
        count: 1,
        aspect_ratio: "1:1",
        target: { scene_index: 0, node_type: "start" },
        reference_file_paths: [savedRef.gwPath],
      }),
    });
    const elapsedMs = Date.now() - startMs;
    assert.equal(genRes.status, 202);
    assert.ok(elapsedMs < 1500, `Expected fast 202 return while ref upload is held, took ${elapsedMs}ms`);
    const genBody = (await genRes.json()) as { job_id: string; jobs: unknown[] };
    assert.ok(genBody.job_id);
    assert.equal(genBody.jobs.length, 1);

    // Polling endpoint responds immediately while M4A upload is still held
    const pollWhileHeld = await fetch(`${base}/api/tools/projects/${projectId}/jobs?ids=${genBody.job_id}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(pollWhileHeld.status, 200);
    const pollHeldBody = (await pollWhileHeld.json()) as { jobs: Array<{ status: string }> };
    assert.equal(pollHeldBody.jobs[0]?.status, "running");

    // Release M4A ref upload and verify original reference bytes + job completion
    releaseRefGate!();
    let finalStatus = "running";
    for (let i = 0; i < 30 && finalStatus === "running"; i++) {
      await new Promise((r) => setTimeout(r, 50));
      const p = await fetch(`${base}/api/tools/projects/${projectId}/jobs?ids=${genBody.job_id}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const pb = (await p.json()) as { jobs: Array<{ status: string }> };
      finalStatus = pb.jobs[0]?.status ?? "running";
    }
    assert.equal(finalStatus, "done");
    assert.ok(uploadedBytes && uploadedBytes.equals(refBytes), "Reference bytes sent to M4A must match original");

    // 2. GPT chat: client aborts/drops SSE while upstream is still running -> server finishes and persists late reply
    const clientAbort = new AbortController();
    const chatFetch = fetch(`${base}/api/openai/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        agent_id: agentId,
        conversation_id: convId,
        reply_message_id: replyMsgId,
        stream: true,
        messages: [{ role: "user", content: "Hello GPT" }],
      }),
      signal: clientAbort.signal,
    });

    await Promise.race([
      chatStarted,
      chatFetch.then(async (r) => {
        const txt = await r.text();
        throw new Error(`chatFetch ended before chatStarted (${r.status}): ${txt}`);
      }),
    ]);
    clientAbort.abort();
    await chatFetch.catch(() => null);

    // 2a. Wrong agent_id for reply_message_id must be rejected with 400
    const wrongAgentRes = await fetch(`${base}/api/openai/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        agent_id: otherAgentId,
        conversation_id: convId,
        reply_message_id: replyMsgId,
        stream: false,
        messages: [{ role: "user", content: "Hello GPT" }],
      }),
    });
    assert.equal(wrongAgentRes.status, 400);
    const wrongAgentBody = (await wrongAgentRes.json()) as { error?: string };
    assert.equal(wrongAgentBody.error, "invalid_reply_message_id");
    assert.equal(chatCalls, 1, "Wrong agent_id must not invoke upstream");

    // 2b. Single-message lookup reports pending before upstream finishes
    const pendingLookupRes = await fetch(`${base}/api/openai-messages/${replyMsgId}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(pendingLookupRes.status, 200);
    const pendingLookupBody = (await pendingLookupRes.json()) as {
      data?: { id?: string; status?: string; content?: string };
    };
    assert.equal(pendingLookupBody.data?.id, replyMsgId);
    assert.equal(pendingLookupBody.data?.status, "pending");

    // 2c. Coalesced retry with same reply_message_id while in-flight must not call upstream twice
    const inflightRetryFetch = fetch(`${base}/api/openai/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        agent_id: agentId,
        conversation_id: convId,
        reply_message_id: replyMsgId,
        stream: false,
        messages: [{ role: "user", content: "Hello GPT" }],
      }),
    });

    // Release upstream GPT response after client disconnected
    releaseChatGate!();
    const inflightRetryRes = await inflightRetryFetch;
    assert.equal(inflightRetryRes.status, 200);
    const inflightRetryBody = (await inflightRetryRes.json()) as {
      content?: string;
    };
    assert.equal(inflightRetryBody.content, "Late GPT answer");

    // 2d. Single-message lookup returns done with late reply content
    const doneLookupRes = await fetch(`${base}/api/openai-messages/${replyMsgId}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(doneLookupRes.status, 200);
    const doneLookupBody = (await doneLookupRes.json()) as {
      data?: { id?: string; status?: string; content?: string };
    };
    assert.equal(doneLookupBody.data?.id, replyMsgId);
    assert.equal(doneLookupBody.data?.status, "done");
    assert.equal(doneLookupBody.data?.content, "Late GPT answer");

    // 2e. Retry after done returns persisted reply without calling upstream again
    const afterDoneRetryRes = await fetch(`${base}/api/openai/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        agent_id: agentId,
        conversation_id: convId,
        reply_message_id: replyMsgId,
        stream: false,
        messages: [{ role: "user", content: "Hello GPT" }],
      }),
    });
    assert.equal(afterDoneRetryRes.status, 200);
    const afterDoneRetryBody = (await afterDoneRetryRes.json()) as {
      content?: string;
    };
    assert.equal(afterDoneRetryBody.content, "Late GPT answer");

    assert.equal(chatCalls, 1, "Must not send duplicate upstream GPT call");

    // 3. Real upstream failure still marks reply_message_id as failed
    chatFailMode = true;
    const failRes = await fetch(`${base}/api/openai/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        agent_id: agentId,
        conversation_id: convId,
        reply_message_id: replyFailId,
        stream: false,
        messages: [{ role: "user", content: "Fail GPT" }],
      }),
    });
    assert.equal(failRes.status, 502);
    const failRow = db
      .prepare("SELECT status, error FROM relay_openai_messages WHERE id = ?")
      .get(replyFailId) as { status: string; error: string } | undefined;
    assert.equal(failRow?.status, "failed");
    assert.match(failRow?.error ?? "", /real_upstream_error/);
  } catch (err) {
    console.error("TEST_ERR:", err);
    throw err;
  } finally {
    releaseRefGate?.();
    releaseChatGate?.();
    mockM4a.closeAllConnections?.();
    await new Promise<void>((resolve) => mockM4a.close(() => resolve()));
    mockGpt.closeAllConnections?.();
    await new Promise<void>((resolve) => mockGpt.close(() => resolve()));
    srv.closeAllConnections?.();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
    rmSync(temp, { recursive: true, force: true });
  }
  } catch (outerErr) {
    console.error("OUTER_ERR:", outerErr);
    throw outerErr;
  }
});

test("reconcileLateOpenAiReply polls by message ID across multiple pending responses until late done result arrives", async () => {
  const polls: string[] = [];
  const resolved: Array<{ outcome: string; id: string; content: string | null }> = [];
  let attempt = 0;

  const result = await reconcileLateOpenAiReply({
    messageId: "msg-late-1",
    pollIntervalMs: 1,
    timeoutMs: 1000,
    delayFn: async () => {},
    fetchById: async (id) => {
      polls.push(id);
      attempt += 1;
      if (attempt < 3) {
        return {
          error: null,
          status: 200,
          data: {
            id,
            conversation_id: "conv-1",
            role: "agent",
            content: "",
            status: "pending",
          },
        };
      }
      return {
        error: null,
        status: 200,
        data: {
          id,
          conversation_id: "conv-1",
          role: "agent",
          content: "Late reconciled content",
          status: "done",
        },
      };
    },
    onResolved: ({ outcome, message }) => {
      resolved.push({ outcome, id: message.id, content: message.content });
    },
  });

  assert.equal(result.outcome, "done");
  assert.deepEqual(polls, ["msg-late-1", "msg-late-1", "msg-late-1"]);
  assert.deepEqual(resolved, [
    { outcome: "done", id: "msg-late-1", content: "Late reconciled content" },
  ]);
});
