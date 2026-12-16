/** Isolated acceptance tests verifying media-objective LLM and Muse turns appear in the project chat. */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const root = path.resolve(import.meta.dirname, "..");
const Database = createRequire(path.join(root, "server/package.json"))("better-sqlite3");
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "relay-media-obj-chat-"));

async function freePort(): Promise<number> {
  const srv = net.createServer();
  await new Promise<void>((resolve, reject) => {
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", resolve);
  });
  const port = (srv.address() as net.AddressInfo).port;
  await new Promise<void>((resolve, reject) => srv.close((err) => err ? reject(err) : resolve()));
  return port;
}

const port = await freePort();
const llmPort = await freePort();
const base = `http://127.0.0.1:${port}`;
const owner = {
  id: randomUUID(),
  email: "owner@media-obj.invalid",
  password: "Media-Objective-Password",
};
let child: ChildProcess | undefined;
let logs = "";

const mockLlm = http.createServer((_req, res) => {
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({
    choices: [{
      message: {
        content: JSON.stringify({
          description: "<p>Cảnh <mark>cô gái</mark> đứng bên cửa sổ.</p><ul><li>Ánh nắng nhẹ</li></ul>",
        }),
      },
    }],
  }));
});
await new Promise<void>((resolve) => mockLlm.listen(llmPort, "127.0.0.1", resolve));

async function start() {
  child = spawn(process.execPath, [path.join(root, "server/dist/index.js")], {
    cwd: root,
    env: {
      ...process.env,
      PORT: String(port),
      RELAY_DB_PATH: path.join(temp, "relay.db"),
      RELAY_OWNER_ID: owner.id,
      OWNER_EMAIL: owner.email,
      OWNER_PASSWORD: owner.password,
      OWNER_PASSWORD_HASH: "",
      RELAY_SIGNING_SECRET: "media-obj-test-signing-secret",
      PATCH_PRIVATE_KEY: "",
      PATCH_PUBLIC_KEY: "",
      PATCH_PRIVATE_KEY_PATH: path.join(temp, "unused.pem"),
      FREEZE_SUBMIT: "false",
      SHUTDOWN_GRACE_MS: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout?.on("data", (chunk) => { logs += String(chunk); });
  child.stderr?.on("data", (chunk) => { logs += String(chunk); });
  for (let attempt = 0; attempt < 200 && child.exitCode === null; attempt++) {
    if (await fetch(base + "/api/health").then((response) => response.ok, () => false)) return;
    await delay(100);
  }
  throw new Error(`Test server failed to start\n${logs}`);
}

async function stop() {
  await new Promise<void>((resolve) => mockLlm.close(() => resolve()));
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const terminated = new Promise<void>((resolve) => child?.once("exit", () => resolve()));
  child.kill("SIGTERM");
  await terminated;
}

async function request(method: string, url: string, token?: string, expected = 200, body?: unknown) {
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(base + url, {
    method,
    headers,
    signal: AbortSignal.timeout(10_000),
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  assert.equal(response.status, expected, `${method} ${url}: ${text}`);
  return JSON.parse(text);
}

try {
  await start();
  const login = await request("POST", "/api/auth/login", undefined, 200, {
    email: owner.email,
    password: owner.password,
  });
  const token = login.token as string;
  const db = new Database(path.join(temp, "relay.db"));

  const museRecipient = randomUUID();
  const museToken = randomUUID();
  db.prepare(`
    INSERT INTO relay_muses (id, owner_id, recipient, name, token_hash, setup_done, cap_chat, last_claim_at)
    VALUES (?, ?, ?, 'Muse Helper', ?, 1, 1, ?)
  `).run(randomUUID(), owner.id, museRecipient, createHash("sha256").update(museToken).digest("hex"), new Date().toISOString());

  // 1. LLM path logs owner question + agent answer to companion conversation
  const agentId = randomUUID();
  db.prepare(`
    INSERT INTO relay_agents_openai (id, owner_id, name, base_url, model, api_key, modality, wire_api)
    VALUES (?, ?, 'Director LLM', ?, 'gpt-mock', 'mock-key', 'chat', 'chat_completions')
  `).run(agentId, owner.id, `http://127.0.0.1:${llmPort}/v1`);

  const llmProj = await request("POST", "/api/tools/projects", token, 201, {
    tool_id: "cinemaflow",
    name: "LLM Objective Chat Test",
    openai_agent_id: agentId,
    muse_recipients: [museRecipient],
  });
  const llmConvId = llmProj.project.manager.conversation_id as string;
  assert.ok(llmConvId);

  const llmRes = await request("POST", `/api/tools/projects/${llmProj.project.id}/media-objective`, token, 200, {
    media_key: "scene_0:startFrame:1",
    prompt: "A girl standing by a sunny window",
    kind: "image",
    language: "vi",
  });
  assert.ok(llmRes.description.includes("cô gái"));

  const llmMsgs = await request("GET", `/api/conversations/${llmConvId}/openai-messages`, token);
  assert.equal(llmMsgs.data.length, 2);
  assert.equal(llmMsgs.data[0].role, "owner");
  assert.ok(llmMsgs.data[0].content.includes("Hỏi mục tiêu ảnh (scene_0:startFrame:1) → Director LLM"));
  assert.ok(llmMsgs.data[0].content.includes("A girl standing by a sunny window"));
  assert.equal(llmMsgs.data[1].role, "agent");
  assert.equal(llmMsgs.data[1].agent_name, "Director LLM");
  assert.ok(llmMsgs.data[1].content.includes("Cảnh **cô gái** đứng bên cửa sổ."));
  assert.ok(llmMsgs.data[1].content.includes("- Ánh nắng nhẹ"));
  console.log("PASS 1. LLM media-objective logs both owner question and agent answer to chat");

  // 2. Muse fallback path (no openai_agent_id) logs owner question + Muse answer to chat

  const museProj = await request("POST", "/api/tools/projects", token, 201, {
    tool_id: "cinemaflow",
    name: "Muse Objective Chat Test",
    openai_agent_id: agentId,
    muse_recipients: [museRecipient],
  });
  db.prepare("UPDATE relay_tool_projects SET openai_agent_id = '' WHERE id = ?").run(museProj.project.id);
  const museConvId = museProj.project.manager.conversation_id as string;
  assert.ok(museConvId);

  const workerPromise = (async () => {
    for (let i = 0; i < 40; i++) {
      const claimRes = await fetch(base + "/functions/v1/claim_message", {
        method: "POST",
        headers: { "X-Relay-Token": museToken, "Content-Type": "application/json" },
        body: JSON.stringify({ wait_seconds: 1 }),
      });
      const claimed = (await claimRes.json()).message;
      if (!claimed) continue;
      if (claimed.action === "command" && claimed.params?.command === "usage") continue;
      const submitRes = await fetch(base + "/functions/v1/submit_result", {
        method: "POST",
        headers: { "X-Relay-Token": museToken, "Content-Type": "application/json" },
        body: JSON.stringify({
          message_id: claimed.id,
          claim_id: claimed.claim_id,
          status: "done",
          output: { text: JSON.stringify({ description: "<p>Cảnh <mark>chàng trai</mark> đi dạo.</p>" }) },
        }),
      });
      assert.equal(submitRes.status, 200);
      return;
    }
    throw new Error("Muse worker did not receive objective job");
  })();

  const [museRes] = await Promise.all([
    request("POST", `/api/tools/projects/${museProj.project.id}/media-objective`, token, 200, {
      media_key: "scene_1:startFrame:1",
      prompt: "A young man walking in the park",
      kind: "image",
      language: "vi",
    }),
    workerPromise,
  ]);
  assert.ok(museRes.description.includes("chàng trai"));

  const museMsgs = await request("GET", `/api/conversations/${museConvId}/openai-messages`, token);
  assert.equal(museMsgs.data.length, 2);
  assert.equal(museMsgs.data[0].role, "owner");
  assert.ok(museMsgs.data[0].content.includes("Hỏi mục tiêu ảnh (scene_1:startFrame:1) → Muse Helper"));
  assert.equal(museMsgs.data[1].role, "agent");
  assert.equal(museMsgs.data[1].agent_name, "Muse Helper");
  assert.ok(museMsgs.data[1].content.includes("Cảnh **chàng trai** đi dạo."));
  console.log("PASS 2. Muse fallback media-objective logs both owner question and Muse answer to chat");

  db.close();
} finally {
  await stop();
  fs.rmSync(temp, { recursive: true, force: true });
}
