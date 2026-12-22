import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import sharp from "sharp";

test("direct channel submits chat, image and video to the selected M4A account and streams its files", async () => {
  const temp = mkdtempSync(join(tmpdir(), "relay-direct-"));
  const submissions: Array<{
    kind: string; account: string; conversation_id?: string; attachments?: string[]; reference_ids?: string[];
  }> = [];
  const webp = await sharp({ create: { width: 3, height: 2, channels: 3, background: "red" } }).webp().toBuffer();
  const upstream = createServer(async (req, res) => {
    assert.equal(req.headers.authorization, "Bearer m4a-test-key");
    if (req.url === "/v1/assets/asset-webp/content") {
      res.setHeader("Content-Type", "image/webp");
      res.end(webp);
      return;
    }
    if (req.url === "/v1/assets/asset-1/content") {
      if (req.headers.range === "bytes=0-5") {
        res.writeHead(206, { "Content-Range": "bytes 0-5/13", "Accept-Ranges": "bytes", "Content-Length": 6 });
        res.end("stored");
        return;
      }
      res.end("stored in M4A");
      return;
    }
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/v1/status") {
      res.end(JSON.stringify({
        service: "muse4ai", version: "test", key: { scope: "staff" }, accounts: { items: [] },
        capabilities: { chat: true, image_from_text: true, image_edit: true, video_from_text: true },
      }));
    } else if (req.url === "/v1/accounts") {
      res.end(JSON.stringify({ accounts: [{ id: "acc-test", alias: "Test M4A" }] }));
    } else if (req.url === "/v1/references") {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      assert.equal(req.method, "POST");
      assert.equal(req.headers["x-file-name"], "reference.txt");
      assert.equal(Buffer.concat(chunks).toString(), "test");
      res.end(JSON.stringify({ reference_id: "ref-1" }));
    } else if (req.url === "/v1/jobs") {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      submissions.push(JSON.parse(Buffer.concat(chunks).toString()));
      const submission = submissions.at(-1)!;
      const job = {
        id: `job-${submissions.length}`, kind: submission.kind, status: "succeeded",
        conversation_id: submission.kind === "chat" ? "conv-1" : "media-conversation",
        account: "Test M4A", result: { text: "response" },
        outputs: [
          { asset_id: "asset-1", available: true, filename: "result.txt", mime: "text/plain" },
          { asset_id: "asset-webp", available: true, filename: "result.webp", mime: "application/octet-stream" },
        ],
      };
      res.end(JSON.stringify({ jobs: [job] }));
    } else {
      res.statusCode = 404;
      res.end("{}");
    }
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const upstreamAddress = upstream.address();
  assert.ok(upstreamAddress && typeof upstreamAddress !== "string");
  process.env.RELAY_DB_PATH = join(temp, "relay.db");
  process.env.RELAY_SIGNING_SECRET = "isolated-test-signing-key";
  process.env.MUSE4AI_BASE_URL = `http://127.0.0.1:${upstreamAddress.port}`;
  process.env.MUSE4AI_API_KEY = "m4a-test-key";
  process.env.OWNER_EMAIL = "direct@example.test";
  process.env.OWNER_PASSWORD = "isolated-test-password";
  process.env.FREEZE_SUBMIT = "false";
  const { createRequire } = await import("node:module");
  const require = createRequire(new URL("../package.json", import.meta.url));
  const express = require("express") as typeof import("express");
  const { bootstrapOwnerUser, mountAuth } = await import("../src/auth.js");
  const { mountMuse4aiDirect, processMuse4aiDirectTick } = await import("../src/muse4ai/direct.js");
  const { db, closeDb } = await import("../src/db.js");
  const { migrateMuse4aiDirect } = await import("../src/db/muse4aiDirect.js");
  await bootstrapOwnerUser();
  const app = express();
  mountAuth(app);
  mountMuse4aiDirect(app, express.json());
  const relay = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => relay.once("listening", resolve));
  const relayAddress = relay.address();
  assert.ok(relayAddress && typeof relayAddress !== "string");
  const origin = `http://127.0.0.1:${relayAddress.port}`;
  const direct = origin + "/api/m4a/direct/acc-test";
  try {
    const login = await fetch(origin + "/api/auth/login", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: process.env.OWNER_EMAIL, password: process.env.OWNER_PASSWORD }),
    });
    assert.equal(login.status, 200);
    const { token } = await login.json() as { token: string };
    const headers = { Authorization: `Bearer ${token}` };
    const localFilesBeforeUpload = readdirSync(temp);
    const form = new FormData();
    form.set("file", new Blob(["test"], { type: "text/plain" }), "reference.txt");
    const upload = await fetch(direct + "/references", { method: "POST", headers, body: form });
    assert.equal(upload.status, 201);
    assert.equal((await upload.json() as { id: string }).id, "ref-1");
    const send = (id: string, attachments: string[], kind?: string) => fetch(direct, {
      method: "POST", headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ request_id: id, prompt: id, attachments, kind }),
    });
    assert.equal((await send("unknown-file", ["foreign-ref"])).status, 400);
    const first = await send("request-1", ["ref-1"]);
    assert.equal(first.status, 201);
    const body = await first.json();
    assert.deepEqual(await (await send("request-1", ["ref-1"])).json(), body);
    assert.equal((await send("request-1", ["ref-1"], "image")).status, 409);
    db.exec("CREATE UNIQUE INDEX relay_m4a_direct_active ON relay_m4a_direct_turns(owner_id, agent_id) WHERE state = 'pending'");
    migrateMuse4aiDirect(db);
    assert.equal((await send("also-pending", [])).status, 201);
    assert.equal(submissions.length, 0);
    await processMuse4aiDirectTick();
    assert.equal(submissions.length, 1);
    await processMuse4aiDirectTick();
    // An existing installation has chat history but no kind column.
    db.exec("ALTER TABLE relay_m4a_direct_turns DROP COLUMN kind");
    migrateMuse4aiDirect(db);
    migrateMuse4aiDirect(db);
    assert.equal(db.prepare("SELECT kind FROM relay_m4a_direct_turns WHERE request_id = ?").pluck().get("request-1"), "chat");

    assert.equal((await send("image-request", ["ref-1"], "image")).status, 201);
    await processMuse4aiDirectTick();
    assert.equal((await send("video-request", [], "video")).status, 201);
    await processMuse4aiDirectTick();
    assert.equal((await send("request-2", [])).status, 201);
    await processMuse4aiDirectTick();
    assert.deepEqual(submissions, [
      { kind: "chat", prompt: "request-1", account: "Test M4A", attachments: ["ref-1"] },
      { kind: "chat", prompt: "also-pending", account: "Test M4A", conversation_id: "conv-1", attachments: [] },
      { kind: "image", prompt: "image-request", account: "Test M4A", reference_ids: ["ref-1"] },
      { kind: "video", prompt: "video-request", account: "Test M4A" },
      { kind: "chat", prompt: "request-2", account: "Test M4A", conversation_id: "conv-1", attachments: [] },
    ]);
    db.prepare(`
      INSERT INTO relay_muse4ai_account_modes (owner_id, origin, account_id, chat, image, video)
      SELECT owner_id, ?, agent_id, 1, 0, 1 FROM relay_m4a_direct_channels
    `).run(process.env.MUSE4AI_BASE_URL);
    assert.equal((await send("disabled-image", [], "image")).status, 403);
    assert.equal((await send("image-request", ["ref-1"], "image")).status, 201);
    const { items } = await (await fetch(direct, { headers })).json() as {
      items: Array<{ kind: string; status: string }>;
    };
    assert.deepEqual(items.map(({ kind, status }) => [kind, status]),
      [["chat", "done"], ["chat", "done"], ["image", "done"], ["video", "done"], ["chat", "done"]]);
    const output = direct + "/assets/asset-1";
    assert.equal((await fetch(output)).status, 401);
    assert.equal((await fetch(direct + "/assets/foreign-asset", { headers })).status, 404);
    assert.equal(await (await fetch(output, { headers })).text(), "stored in M4A");
    assert.equal((await fetch(output + "?preview=1")).status, 401);
    assert.equal((await fetch(direct + "/assets/foreign-asset?preview=1", { headers })).status, 404);
    const preview = await fetch(output + "?preview=1", { headers });
    assert.match(preview.headers.get("content-disposition") ?? "", /^attachment/);
    assert.equal(await preview.text(), "stored in M4A");
    const partial = await fetch(output + "?preview=1", { headers: { ...headers, Range: "bytes=0-5" } });
    assert.equal(partial.status, 206);
    assert.equal(partial.headers.get("content-range"), "bytes 0-5/13");
    assert.equal(await partial.text(), "stored");
    const webpPreview = await fetch(direct + "/assets/asset-webp?preview=1", { headers });
    assert.equal(webpPreview.status, 200);
    assert.equal(webpPreview.headers.get("content-type"), "image/webp");
    assert.equal(webpPreview.headers.get("content-disposition"), null);
    assert.deepEqual(Buffer.from(await webpPreview.arrayBuffer()), webp);
    assert.equal(db.prepare("SELECT COUNT(*) FROM relay_files").pluck().get(), 0);
    assert.deepEqual(readdirSync(temp), localFilesBeforeUpload);
  } finally {
    await new Promise<void>((resolve) => relay.close(() => resolve()));
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    closeDb();
    rmSync(temp, { recursive: true, force: true });
  }
});
