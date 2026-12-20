import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

test("room jobs preserve timeline order, retry bodies and per-agent cursors", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "relay-v3-rooms-"));
  const ownerId = randomUUID();
  const alpha = randomUUID();
  const beta = randomUUID();
  const posts: Array<{ body: { account: string; prompt: string; conversation_id?: string }; key: string }> = [];
  const jobs = new Map<string, Record<string, unknown>>();
  let failOnce = true;
  const mock = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    res.setHeader("Content-Type", "application/json");
    if (req.method === "POST" && req.url === "/v1/jobs") {
      const body = JSON.parse(Buffer.concat(chunks).toString());
      const key = String(req.headers["idempotency-key"]);
      posts.push({ body, key });
      const id = key;
      const job = {
        id, account: body.account, kind: "chat", status: "succeeded", conversation_id: `conversation-${body.account}`,
        result: { text: "Tôi đã nhận tin." }, error: null,
        outputs: body.prompt.includes("second request") && body.account === "alpha"
          ? [{ asset_id: "deleted-file", filename: "missing.txt", mime: "text/plain", bytes: 128, available: true }]
          : [],
      };
      if (!jobs.has(id)) jobs.set(id, job);
      if (failOnce) {
        failOnce = false;
        res.statusCode = 503;
        res.end(JSON.stringify({ error: { code: "offline" } }));
        return;
      }
      res.end(JSON.stringify({ jobs: [jobs.get(id)] }));
      return;
    }
    if (req.method === "GET" && req.url?.startsWith("/v1/jobs/")) {
      res.end(JSON.stringify(jobs.get(req.url.slice("/v1/jobs/".length))));
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  });
  await new Promise<void>((resolve) => mock.listen(0, "127.0.0.1", resolve));
  const address = mock.address();
  assert.ok(address && typeof address !== "string");
  process.env.RELAY_DB_PATH = path.join(tmp, "relay.db");
  process.env.RELAY_SIGNING_SECRET = "isolated-room-test-key";
  process.env.RELAY_OWNER_ID = ownerId;
  process.env.FREEZE_SUBMIT = "false";
  process.env.MUSE4AI_BASE_URL = `http://127.0.0.1:${address.port}`;
  process.env.MUSE4AI_API_KEY = "isolated-room-api-key";
  process.env.MUSE4AI_ACCOUNT_MAP = JSON.stringify({ [alpha]: "alpha", [beta]: "beta" });
  process.env.RELAY_ENABLE_LEGACY_HELPER = "true";
  process.env.MUSE4AI_ROOMS_ENABLED = "1";
  const { closeDb, db } = await import("../src/db.js");
  try {
    const { processMuse4aiRoomDelivery } = await import("../src/muse4ai/rooms.js");
    const { submitRelayMessageSync } = await import("../src/relay/queue.js");
    const groupId = randomUUID();
    db.prepare("INSERT INTO relay_groups (id, owner_id, name) VALUES (?, ?, 'Test room')").run(groupId, ownerId);
    const addMember = db.prepare("INSERT INTO relay_group_members (group_id, muse_recipient, name) VALUES (?, ?, ?)");
    addMember.run(groupId, alpha, "Alpha");
    addMember.run(groupId, beta, "Beta");
    function send(content: string) {
      const result = submitRelayMessageSync(ownerId, { group_id: groupId, action: "chat", params: { prompt: content } });
      assert.equal(result.status, 201, JSON.stringify(result.body));
    }
    const resumeDueWaits = () => db.prepare("UPDATE relay_v3_room_deliveries SET next_at = 0").run();
    process.env.MUSE4AI_ROOMS_ENABLED = "0";
    send("Unread message from the v2 timeline");
    db.prepare("UPDATE relay_group_posts SET created_at = '2025-01-01T00:00:00.000Z' WHERE group_id = ?")
      .run(groupId);
    process.env.MUSE4AI_ROOMS_ENABLED = "1";
    for (let i = 1; i <= 35; i++) send(`History line ${String(i).padStart(2, "0")}`);
    await processMuse4aiRoomDelivery();
    assert.equal(posts.length, 0);
    send("@Alpha please respond");
    send("@Alpha second request");
    send("@Beta separate request");
    await processMuse4aiRoomDelivery();
    assert.match(posts[0].body.prompt, /Unread message from the v2 timeline/);
    assert.match(posts[0].body.prompt, /History line 01/);
    assert.match(posts[0].body.prompt, /History line 35/);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM relay_v3_room_pair_state").get()!.n, 0);

    resumeDueWaits();
    await processMuse4aiRoomDelivery();
    assert.deepEqual(posts[1], posts[0]);
    await processMuse4aiRoomDelivery();
    assert.equal(posts[2].body.conversation_id, "conversation-alpha");
    assert.doesNotMatch(posts[2].body.prompt, /History line 01/);
    assert.match(String(db.prepare(`
      SELECT output FROM relay_room_timeline_results WHERE output LIKE '%Không tải được%' LIMIT 1
    `).get()?.output), /Tôi đã nhận tin/);

    await processMuse4aiRoomDelivery();
    assert.equal(posts[3].body.account, "beta");
    assert.equal(posts[3].body.conversation_id, undefined);
    assert.match(posts[3].body.prompt, /History line 01/);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM relay_messages").get()!.n, 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM relay_room_timeline_results WHERE status = 'done'").get()!.n, 3);

    for (let i = 0; i < 12; i++) send("x".repeat(3300));
    send("@Alpha overflow");
    await processMuse4aiRoomDelivery();
    assert.equal(posts.length, 4);
    const overflow = db.prepare("SELECT status, error FROM relay_v3_room_deliveries ORDER BY post_seq DESC LIMIT 1").get();
    assert.deepEqual(overflow, { status: "blocked", error: "muse4ai_room_history_exceeds_32000_chars" });
    assert.equal(db.prepare("SELECT delivered_through FROM relay_v3_room_pair_state WHERE recipient = ?")
      .get(alpha)!.delivered_through, 37);

    addMember.run(groupId, randomUUID(), "Unmapped");
    const changed = submitRelayMessageSync(ownerId, {
      group_id: groupId, action: "chat", params: { prompt: "Attempt after room membership changes" },
    });
    assert.equal(changed.status, 409);
    assert.equal(changed.body.error, "muse4ai_room_roster_changed");

    process.env.MUSE4AI_ROOMS_ENABLED = "0";
    const disabled = submitRelayMessageSync(ownerId, {
      group_id: groupId, action: "chat", params: { prompt: "Attempt after disable" },
    });
    assert.equal(disabled.status, 503);
    assert.equal(disabled.body.error, "muse4ai_room_disabled");
  } finally {
    closeDb();
    await new Promise<void>((resolve, reject) => mock.close((err) => err ? reject(err) : resolve()));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
