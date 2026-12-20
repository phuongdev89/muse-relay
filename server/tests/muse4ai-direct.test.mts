import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("direct channel keeps its conversation across turns and streams M4A-owned files", async () => {
  const temp = mkdtempSync(join(tmpdir(), "relay-direct-"));
  const submissions: Array<{ conversation_id?: string; attachments: string[] }> = [];
  const upstream = createServer(async (req, res) => {
    assert.equal(req.headers.authorization, "Bearer m4a-test-key");
    if (req.url === "/v1/assets/asset-1/content") {
      res.end("stored in M4A");
      return;
    }
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/v1/status") {
      res.end(JSON.stringify({ service: "muse4ai", version: "test", key: { scope: "staff" }, accounts: { items: [] } }));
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
      const job = {
        id: `job-${submissions.length}`, kind: "chat", status: "succeeded", conversation_id: "conv-1",
        account: "Test M4A", result: { text: "response" },
        outputs: [{ asset_id: "asset-1", available: true, filename: "result.txt", mime: "text/plain" }],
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
    const send = (id: string, attachments: string[]) => fetch(direct, {
      method: "POST", headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ request_id: id, prompt: id, attachments }),
    });
    assert.equal((await send("unknown-file", ["foreign-ref"])).status, 400);
    const first = await send("request-1", ["ref-1"]);
    assert.equal(first.status, 201);
    const body = await first.json();
    assert.deepEqual(await (await send("request-1", ["ref-1"])).json(), body);
    assert.equal((await send("also-pending", [])).status, 409);
    await processMuse4aiDirectTick();
    assert.equal((await send("request-2", [])).status, 201);
    await processMuse4aiDirectTick();
    assert.equal(submissions.length, 2);
    assert.equal(submissions[0].conversation_id, undefined);
    assert.deepEqual(submissions[0].attachments, ["ref-1"]);
    assert.equal(submissions[1].conversation_id, "conv-1");
    const { items } = await (await fetch(direct, { headers })).json() as { items: Array<{ status: string }> };
    assert.deepEqual(items.map((item) => item.status), ["done", "done"]);
    const output = direct + "/assets/asset-1";
    assert.equal((await fetch(output)).status, 401);
    assert.equal((await fetch(direct + "/assets/foreign-asset", { headers })).status, 404);
    assert.equal(await (await fetch(output, { headers })).text(), "stored in M4A");
    assert.equal(db.prepare("SELECT COUNT(*) FROM relay_files").pluck().get(), 0);
    assert.deepEqual(readdirSync(temp), localFilesBeforeUpload);
  } finally {
    await new Promise<void>((resolve) => relay.close(() => resolve()));
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    closeDb();
    rmSync(temp, { recursive: true, force: true });
  }
});
