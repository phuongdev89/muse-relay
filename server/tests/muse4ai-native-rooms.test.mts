import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import express from "express";

test("native M4A room membership, owner-only dispatch, attachment upload, and legacy single-thread history", async () => {
  const root = mkdtempSync(join(tmpdir(), "native-m4a-room-"));
  const ownerId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const projectId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const legacyConvId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const legacyRecipient = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
  const legacyMessageId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
  const requestId = "ffffffff-ffff-4fff-8fff-ffffffffffff";
  const key = "native-room-test";
  const accounts = [
    { id: "acct-A", alias: "Agent A" },
    { id: "acct-B", alias: "Agent B" },
    { id: "acct-C", alias: "Agent C" },
  ];
  const sent: { account: string; prompt: string; attachments?: string[] }[] = [];
  let uploadedFiles = 0;
  const upstream = createServer(async (req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.headers.authorization !== `Bearer ${key}`) {
      res.writeHead(401).end("{}");
      return;
    }
    if (req.url === "/v1/status") {
      res.end(JSON.stringify({ service: "muse4ai", version: "4.0.0", key: { scope: "staff" }, accounts: { items: [] } }));
    } else if (req.url === "/v1/accounts") {
      res.end(JSON.stringify({ accounts }));
    } else if (req.url === "/v1/references" && req.method === "POST") {
      for await (const chunk of req) assert.ok(chunk.length);
      uploadedFiles++;
      res.end(JSON.stringify({ reference_id: "uploaded-reference" }));
    } else if (req.url === "/v1/jobs" && req.method === "POST") {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString()) as (typeof sent)[number];
      sent.push(body);
      res.end(JSON.stringify({ jobs: [{
        id: `job-${sent.length}`, kind: "chat", status: "succeeded", account: body.account,
        conversation_id: `private-${body.account}`, outputs: [], result: { text: "Reply with @Agent B" },
      }] }));
    } else {
      res.writeHead(404).end('{"code":"not_found"}');
    }
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const upstreamAddress = upstream.address();
  assert.ok(upstreamAddress && typeof upstreamAddress !== "string");
  Object.assign(process.env, {
    RELAY_DB_PATH: join(root, "relay.db"),
    RELAY_SIGNING_SECRET: "native-room-test-signing-secret",
    RELAY_OWNER_ID: ownerId,
    RELAY_ENABLE_LEGACY_HELPER: "false",
    MUSE4AI_ROOMS_ENABLED: "1",
    MUSE4AI_BASE_URL: `http://127.0.0.1:${upstreamAddress.port}`,
    MUSE4AI_API_KEY: key,
    FREEZE_SUBMIT: "false",
    OWNER_EMAIL: "native-test@example.test",
    OWNER_PASSWORD: "test-password",
    OWNER_PASSWORD_HASH: "",
  });

  const { db, closeDb } = await import("../src/db.js");
  const { bootstrapOwnerUser, mountAuth } = await import("../src/auth.js");
  const { mountOwnerApi } = await import("../src/ownerApi.js");
  const { mountNativeM4aRoomMessages } = await import("../src/muse4ai/nativeRooms.js");
  const { processMuse4aiRoomDelivery } = await import("../src/muse4ai/rooms.js");
  const { saveGatewayFile } = await import("../src/files.js");

  await bootstrapOwnerUser();
  db.prepare("INSERT INTO relay_projects (id, owner_id, name, description) VALUES (?, ?, 'Chat', '')").run(projectId, ownerId);
  db.prepare("INSERT INTO relay_m4a_project_rosters (project_id, account_ids_json) VALUES (?, ?)").run(
    projectId, JSON.stringify(["acct-A", "acct-B"]),
  );
  db.prepare(`
    INSERT INTO relay_conversations (id, owner_id, project_id, title, mode, participants)
    VALUES (?, ?, ?, 'Old chat', 'muse_single', ?)
  `).run(legacyConvId, ownerId, projectId, JSON.stringify([{ kind: "muse", ref: legacyRecipient, name: "Agent A" }]));
  db.prepare(`
    INSERT INTO relay_messages (id, owner_id, recipient, action, status, params, nonce, expires_at, expires_at_unix, signature)
    VALUES (?, ?, ?, 'chat', 'done', ?, 'old-nonce', '2026-12-20T01:00:00Z', 1797728400, 'fixture')
  `).run(legacyMessageId, ownerId, legacyRecipient, JSON.stringify({ thread_id: legacyConvId, prompt: "Old message" }));

  const app = express();
  mountAuth(app);
  mountOwnerApi(app);
  mountNativeM4aRoomMessages(app, express.json());
  const relay = app.listen(0, "127.0.0.1");
  try {
    await new Promise<void>((resolve) => relay.once("listening", resolve));
    const address = relay.address();
    assert.ok(address && typeof address !== "string");
    const base = `http://127.0.0.1:${address.port}`;
    const login = await fetch(base + "/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: process.env.OWNER_EMAIL, password: process.env.OWNER_PASSWORD }),
    });
    assert.equal(login.status, 200);
    const { token } = await login.json() as { token: string };
    const request = (path: string, method = "GET", body?: object) => fetch(base + path, {
      method,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: body && JSON.stringify(body),
    });
    const room = { project_id: projectId, title: "Group", mode: "muse_group", participants: [] };
    const rejected = await request("/api/conversations", "POST", { ...room, m4a_account_ids: ["acct-C"] });
    assert.equal(rejected.status, 400);
    const created = await request("/api/conversations", "POST", { ...room, m4a_account_ids: ["acct-A", "acct-B"] });
    assert.equal(created.status, 201, await created.clone().text());
    const data = (await created.json()).data;
    assert.equal(data.m4a_group, true);
    assert.deepEqual(data.participants.map(({ ref }: { ref: string }) => ref), ["acct-A", "acct-B"]);
    const endpoint = `/api/m4a/groups/${data.group_id}/messages`;

    const input = saveGatewayFile({
      ownerId, uploaderKind: "owner", threadId: data.group_id,
      filename: "sample.txt", mimeType: "text/plain", buffer: Buffer.from("attachment"),
    });
    const untagged = await request(endpoint, "POST", { prompt: "Stored context" });
    assert.equal(untagged.status, 201);
    await processMuse4aiRoomDelivery();
    assert.equal(sent.length, 0);

    process.env.FREEZE_SUBMIT = "true";
    assert.equal((await request(endpoint, "POST", { prompt: "@Agent A frozen" })).status, 503);
    process.env.FREEZE_SUBMIT = "false";
    const submitted = await request(endpoint, "POST", {
      request_id: requestId, prompt: "(@Agent A) read this file", reference_file_paths: [input.gwPath],
    });
    assert.equal(submitted.status, 201, await submitted.clone().text());
    const duplicate = await request(endpoint, "POST", { request_id: requestId, prompt: "@Agent A duplicate" });
    assert.equal(duplicate.status, 409);
    await processMuse4aiRoomDelivery();
    await processMuse4aiRoomDelivery();
    assert.equal(uploadedFiles, 1);
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0]?.attachments, ["uploaded-reference"]);
    assert.equal(sent[0]?.account, "Agent A");
    assert.ok(!sent[0]?.prompt.includes("@Agent A"));

    const thread = await request(`/api/groups/${data.group_id}/thread`);
    assert.equal(thread.status, 200, await thread.clone().text());
    assert.match(await thread.text(), /Reply with @Agent B/);
    const conversion = await request(`/api/conversations/${legacyConvId}/m4a-members`, "PATCH", { auto: true });
    assert.equal(conversion.status, 200, await conversion.clone().text());
    const converted = (await conversion.json()).data;
    assert.equal(converted.mode, "muse_group");
    assert.equal(converted.participants[0]?.ref, "acct-A");
    const convertedThread = await request(`/api/groups/${converted.group_id}/thread`);
    assert.match(await convertedThread.text(), /Old message/);
    const newMessage = await request(`/api/m4a/groups/${converted.group_id}/messages`, "POST", { prompt: "New message" });
    assert.equal(newMessage.status, 201);
    await processMuse4aiRoomDelivery();
    assert.equal(sent[1]?.prompt, "New message");

    const { message_ids: [replyId] } = await submitted.json() as { message_ids: string[] };
    const replyTo = { message_id: replyId, sender: "Display name only", excerpt: "Earlier response" };

    const replyOnly = await request(endpoint, "POST", { prompt: "Tell me more", reply_to: replyTo });
    assert.equal(replyOnly.status, 201);
    assert.equal((await replyOnly.json()).message_ids.length, 1);
    await processMuse4aiRoomDelivery();
    assert.equal(sent[2]?.account, "Agent A");
    assert.match(sent[2]?.prompt ?? "", /Earlier response/);

    const replyAndTag = await request(endpoint, "POST", { prompt: "@Agent A @Agent B compare notes", reply_to: replyTo });
    assert.equal(replyAndTag.status, 201);
    assert.equal((await replyAndTag.json()).message_ids.length, 2);
    await processMuse4aiRoomDelivery();
    await processMuse4aiRoomDelivery();
    assert.deepEqual(sent.slice(3, 5).map(({ account }) => account).sort(), ["Agent A", "Agent B"]);

    const foreignReply = await request(`/api/m4a/groups/${converted.group_id}/messages`, "POST", {
      prompt: "This reply targets a different room", reply_to: replyTo,
    });
    assert.equal(foreignReply.status, 201);
    await processMuse4aiRoomDelivery();
    assert.equal(sent.length, 5);

    const eventsPath = `/api/m4a/groups/${data.group_id}/events`;
    assert.equal((await fetch(base + eventsPath)).status, 401);
    assert.equal((await request(`/api/m4a/groups/${legacyConvId}/events`)).status, 404);
    const live = new AbortController();
    try {
      const stream = await fetch(base + eventsPath, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.any([live.signal, AbortSignal.timeout(5_000)]),
      });
      assert.equal(stream.status, 200);
      assert.match(stream.headers.get("content-type") ?? "", /text\/event-stream/);
      const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
      let buffered = "";
      const nextUpdate = async () => {
        while (!buffered.includes("\n\n")) {
          const chunk = await reader.read();
          assert.equal(chunk.done, false);
          buffered += chunk.value;
        }
        const end = buffered.indexOf("\n\n");
        assert.match(buffered.slice(0, end), /^event: update\n/);
        buffered = buffered.slice(end + 2);
      };
      await nextUpdate(); // Initial synchronization.
      const batch = await request(endpoint, "POST", { prompt: "@all Reply separately" });
      assert.equal(batch.status, 201);
      const { message_ids: ids } = await batch.json() as { message_ids: string[] };
      assert.equal(ids.length, 2);

      for (const count of [1, 2]) {
        await processMuse4aiRoomDelivery();
        await nextUpdate();
        const partial = await request(`/api/groups/${data.group_id}/thread`);
        const { results } = await partial.json() as { results: { message_id: string }[] };
        assert.equal(results.filter(({ message_id }) => ids.includes(message_id)).length, count);
      }
    } finally {
      live.abort();
    }
  } finally {
    await Promise.all([
      new Promise<void>((resolve) => relay.close(() => resolve())),
      new Promise<void>((resolve) => upstream.close(() => resolve())),
    ]);
    closeDb();
    rmSync(root, { recursive: true });
  }
});
