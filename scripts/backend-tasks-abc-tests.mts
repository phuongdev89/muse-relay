/**
 * Isolated integration tests for Tasks A (Sharp thumbnails + disk cache + GC),
 * B (10MB rotating JSONL logs + no verbose DB tables/triggers), and
 * C (POST /api/tools/projects/:id/nodes/generate-llm-image).
 *
 * Run after `npm --prefix server run build`:
 *   node --experimental-strip-types scripts/backend-tasks-abc-tests.mts
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID, randomBytes, scryptSync } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const root = path.resolve(import.meta.dirname, "..");
const requireServer = createRequire(path.join(root, "server/package.json"));
const Database = requireServer("better-sqlite3");
const sharp = requireServer("sharp");

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-relay-abc-"));
const databasePath = path.join(tmpDir, "relay.db");
const ownerId = randomUUID();
const email = "owner@abc-test.invalid";
const password = "Owner-ABC-Password-2026";

const hashPassword = (value: string) => {
  const salt = randomBytes(16).toString("hex");
  return `scrypt$${salt}$${scryptSync(value, salt, 64).toString("hex")}`;
};

// Seed legacy verbose tables/triggers to confirm startup drops them cleanly.
{
  const seedDb = new Database(databasePath);
  seedDb.exec(`
    CREATE TABLE owner_users (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      display_name TEXT NOT NULL DEFAULT 'Owner',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE relay_verbose_details (
      id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, conversation_id TEXT NOT NULL,
      message_id TEXT, exchange_id TEXT, kind TEXT NOT NULL, payload TEXT NOT NULL
    );
    CREATE TABLE relay_production_verbose (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id TEXT NOT NULL,
      record TEXT NOT NULL,
      exported INTEGER NOT NULL DEFAULT 0
    );
  `);
  const now = new Date().toISOString();
  seedDb
    .prepare("INSERT INTO owner_users VALUES (?, ?, ?, ?, ?, ?)")
    .run(ownerId, email, hashPassword(password), "ABC Owner", now, now);
  seedDb.close();
}

const port = await new Promise<number>((resolve, reject) => {
  const listener = net.createServer();
  listener.on("error", reject);
  listener.listen(0, "127.0.0.1", () => {
    const address = listener.address() as net.AddressInfo;
    listener.close(() => resolve(address.port));
  });
});

const base = `http://127.0.0.1:${port}`;
let logs = "";
const child = spawn(process.execPath, [path.join(root, "server/dist/index.js")], {
  cwd: root,
  env: {
    ...process.env,
    PORT: String(port),
    RELAY_DB_PATH: databasePath,
    RELAY_OWNER_ID: ownerId,
    OWNER_EMAIL: email,
    OWNER_PASSWORD: password,
    OWNER_PASSWORD_HASH: "",
    OWNER_DISPLAY_NAME: "ABC Owner",
    PUBLIC_BASE_URL: "",
    RELAY_SIGNING_SECRET: "isolated-abc-signing-secret",
    FREEZE_SUBMIT: "false",
    PATCH_PRIVATE_KEY: "",
    PATCH_PUBLIC_KEY: "",
    PATCH_PRIVATE_KEY_PATH: path.join(tmpDir, "no-key.pem"),
    SHUTDOWN_GRACE_MS: "0",
  },
  stdio: ["ignore", "pipe", "pipe", "ipc"],
});
child.stdout!.on("data", (chunk) => {
  logs += String(chunk);
});
child.stderr!.on("data", (chunk) => {
  logs += String(chunk);
});
const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));

const upstreamCalls: Array<{ url: string; contentType: string; bodyText: string }> = [];
const genOutPng = await sharp({
  create: { width: 64, height: 64, channels: 3, background: { r: 20, g: 120, b: 220 } },
})
  .png()
  .toBuffer();

const upstream = http.createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  const rawBody = Buffer.concat(chunks);
  upstreamCalls.push({
    url: req.url ?? "",
    contentType: String(req.headers["content-type"] ?? ""),
    bodyText: rawBody.toString("utf8"),
  });
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify({ data: [{ b64_json: genOutPng.toString("base64") }] }));
});
await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
const upstreamPort = (upstream.address() as net.AddressInfo).port;

async function jsonReq(
  url: string,
  token: string | undefined,
  method = "GET",
  body?: unknown,
  expected = 200,
) {
  const res = await fetch(base + url, {
    method,
    signal: AbortSignal.timeout(15_000),
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      "Content-Type": "application/json",
      "X-Requested-With": "fetch",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  assert.equal(res.status, expected, `${method} ${url}: ${text}`);
  return JSON.parse(text);
}

async function uploadFile(
  token: string,
  filename: string,
  mimeType: string,
  bytes: Buffer,
  threadId?: string,
) {
  const res = await fetch(`${base}/api/resources/upload`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/octet-stream",
      "X-Recipient": "owner",
      "X-File-Name": encodeURIComponent(filename),
      "X-Mime-Type": mimeType,
      ...(threadId ? { "X-Thread-Id": threadId } : {}),
      "X-Requested-With": "fetch",
    },
    body: new Uint8Array(bytes),
  });
  const text = await res.text();
  assert.equal(res.status, 200, `upload ${filename}: ${text}`);
  return JSON.parse(text) as { file_path: string; sha256: string; size: number };
}

let passed = 0;
async function test(name: string, fn: () => Promise<void>) {
  await fn();
  passed++;
  console.log(`PASS ${name}`);
}

try {
  let ready = false;
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) throw new Error(`Server exited early: ${logs}`);
    try {
      ready = (await fetch(`${base}/api/health`)).ok;
    } catch {
      // wait
    }
    if (ready) break;
    await delay(100);
  }
  assert.ok(ready, `Server failed to start: ${logs}`);

  const { token } = await jsonReq("/api/auth/login", undefined, "POST", {
    email,
    password,
  });

  // ---- Task A tests ----
  await test("Task A: sharp WebP card/preview thumbs, disk cache, EXIF rotate, concurrent dedup, fallback, raw download, GC", async () => {
    const bigPng = await sharp({
      create: { width: 2000, height: 1000, channels: 3, background: { r: 210, g: 50, b: 80 } },
    })
      .png()
      .toBuffer();
    const uploaded = await uploadFile(token, "hero.png", "image/png", bigPng);
    const fileId = uploaded.file_path.slice("gw://".length).split("/")[0]!;

    // Concurrent in-flight deduplication for card variant
    const cardResponses = await Promise.all(
      Array.from({ length: 5 }, () =>
        fetch(`${base}/api/resources/thumb`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
            "X-Requested-With": "fetch",
          },
          body: JSON.stringify({ path: uploaded.file_path }),
        }),
      ),
    );
    const cardBufs: Buffer[] = [];
    for (const r of cardResponses) {
      assert.equal(r.status, 200);
      assert.equal(r.headers.get("content-type"), "image/webp");
      cardBufs.push(Buffer.from(await r.arrayBuffer()));
    }
    for (const b of cardBufs) {
      assert.ok(b.equals(cardBufs[0]!), "concurrent thumb responses match");
    }
    const cardMeta = await sharp(cardBufs[0]!).metadata();
    assert.equal(cardMeta.format, "webp");
    assert.equal(cardMeta.width, 480);
    assert.equal(cardMeta.height, 240);

    const cardCachePath = path.join(tmpDir, "thumb-cache", `${fileId}_${uploaded.sha256}_card.webp`);
    assert.ok(fs.existsSync(cardCachePath), "card thumb cached on disk");

    // Preview variant (1400x1400 inside)
    const prevRes = await fetch(`${base}/api/resources/thumb`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "X-Requested-With": "fetch",
      },
      body: JSON.stringify({ path: uploaded.file_path, variant: "preview" }),
    });
    assert.equal(prevRes.status, 200);
    assert.equal(prevRes.headers.get("content-type"), "image/webp");
    const prevMeta = await sharp(Buffer.from(await prevRes.arrayBuffer())).metadata();
    assert.equal(prevMeta.format, "webp");
    assert.equal(prevMeta.width, 1400);
    assert.equal(prevMeta.height, 700);
    const previewCachePath = path.join(tmpDir, "thumb-cache", `${fileId}_${uploaded.sha256}_preview.webp`);
    assert.ok(fs.existsSync(previewCachePath), "preview thumb cached on disk");

    // Invalid variant rejected cleanly
    await jsonReq(
      "/api/resources/thumb",
      token,
      "POST",
      { path: uploaded.file_path, variant: "huge" },
      400,
    );

    // EXIF orientation preserved via .rotate()
    const orientedJpg = await sharp({
      create: { width: 600, height: 300, channels: 3, background: { r: 30, g: 200, b: 90 } },
    })
      .withMetadata({ orientation: 6 })
      .jpeg()
      .toBuffer();
    const exifUpload = await uploadFile(token, "rotated.jpg", "image/jpeg", orientedJpg);
    const exifRes = await fetch(`${base}/api/resources/thumb`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "X-Requested-With": "fetch",
      },
      body: JSON.stringify({ path: exifUpload.file_path, variant: "card" }),
    });
    assert.equal(exifRes.status, 200);
    const exifMeta = await sharp(Buffer.from(await exifRes.arrayBuffer())).metadata();
    assert.equal(exifMeta.width, 240);
    assert.equal(exifMeta.height, 480);

    // SVG and corrupt image fallback cleanly without crashing
    const svgBuf = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><rect width="100" height="100" fill="red"/></svg>');
    const svgUpload = await uploadFile(token, "icon.svg", "image/svg+xml", svgBuf);
    const svgRes = await fetch(`${base}/api/resources/thumb`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "X-Requested-With": "fetch",
      },
      body: JSON.stringify({ path: svgUpload.file_path }),
    });
    assert.equal(svgRes.status, 200);

    const corruptUpload = await uploadFile(token, "corrupt.png", "image/png", Buffer.from("not-a-real-png"));
    const corruptRes = await fetch(`${base}/api/resources/thumb`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "X-Requested-With": "fetch",
      },
      body: JSON.stringify({ path: corruptUpload.file_path }),
    });
    assert.equal(corruptRes.status, 200);
    assert.ok(Buffer.from(await corruptRes.arrayBuffer()).equals(Buffer.from("not-a-real-png")));

    // Raw download via temp-link + GET /api/files/:id preserves original PNG bytes
    const tempLink = await jsonReq("/api/resources/temp-link", token, "POST", {
      path: uploaded.file_path,
    });
    const rawRes = await fetch(`${base}${tempLink.link}`);
    assert.equal(rawRes.status, 200);
    const rawBuf = Buffer.from(await rawRes.arrayBuffer());
    assert.ok(rawBuf.equals(bigPng), "temp-link /api/files/:id returns exact original bytes");

    // GC cleanup deletes cached thumbs when conversation + gateway file are deleted
    const { data: proj } = await jsonReq("/api/projects", token, "POST", { name: "Thumb GC" }, 201);
    const { data: conv } = await jsonReq(
      "/api/conversations",
      token,
      "POST",
      { project_id: proj.id, title: "GC Conv", mode: "openai", participants: [] },
      201,
    );
    const gcUpload = await uploadFile(token, "gc-img.png", "image/png", genOutPng, conv.id);
    const gcFileId = gcUpload.file_path.slice("gw://".length).split("/")[0]!;
    const gcThumbRes = await fetch(`${base}/api/resources/thumb`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "X-Requested-With": "fetch",
      },
      body: JSON.stringify({ path: gcUpload.file_path }),
    });
    assert.equal(gcThumbRes.status, 200);
    const gcThumbPath = path.join(tmpDir, "thumb-cache", `${gcFileId}_${gcUpload.sha256}_card.webp`);
    assert.ok(fs.existsSync(gcThumbPath));

    await jsonReq(`/api/conversations/${conv.id}`, token, "DELETE");
    assert.equal(fs.existsSync(gcThumbPath), false, "GC removes cached thumbnails on gateway file delete");
  });

  // ---- Task B tests ----
  await test("Task B: legacy verbose DB tables/triggers absent, 10MB JSONL rotation works, file-backed verbose endpoints work", async () => {
    const checkDb = new Database(databasePath, { readonly: true });
    assert.equal(
      checkDb.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'relay_verbose_details'").get(),
      undefined,
    );
    assert.equal(
      checkDb.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'relay_production_verbose'").get(),
      undefined,
    );
    const verboseTriggers = checkDb
      .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'verbose\\_%' ESCAPE '\\'")
      .all();
    assert.equal(verboseTriggers.length, 0);
    checkDb.close();

    // Test 10MB rotation via productionVerbose module directly against tmpDir DB
    process.env.RELAY_DB_PATH = databasePath;
    const {
      appendProductionVerbose,
      MAX_VERBOSE_FILE_BYTES,
    } = await import("../server/dist/productionVerbose.js");

    const rotProjId = randomUUID();
    const insertProjDb = new Database(databasePath);
    const now = new Date().toISOString();
    insertProjDb
      .prepare(
        `INSERT INTO relay_tool_projects
         (id, owner_id, tool_id, name, description, openai_agent_id, muse_recipients_json, state_json, state_revision, status, rr_cursors_json, created_at, updated_at)
         VALUES (?, ?, 'cinemaflow', 'RotateTest', '', '', '[]', '{}', 0, 'active', '{"image":0,"video":0,"chat":0}', ?, ?)`,
      )
      .run(rotProjId, ownerId, now, now);
    insertProjDb.close();

    // Write ~10.5 MB in 1MB chunks to trigger rotation
    const bigPad = "x".repeat(1024 * 1024);
    for (let i = 0; i < 11; i++) {
      appendProductionVerbose(rotProjId, { ts: now, type: "rot_test", seq: i, pad: bigPad });
    }
    const projDir = path.join(tmpDir, "studio-projects", rotProjId);
    const activePath = path.join(projDir, "verbose.jsonl");
    const rotated1Path = path.join(projDir, "verbose.1.jsonl");
    assert.ok(fs.existsSync(activePath), "active verbose.jsonl exists");
    assert.ok(fs.existsSync(rotated1Path), "rotated verbose.1.jsonl exists");
    assert.ok(fs.statSync(activePath).size <= MAX_VERBOSE_FILE_BYTES, "active file <= 10MB");
    assert.ok(fs.statSync(rotated1Path).size <= MAX_VERBOSE_FILE_BYTES, "rotated file <= 10MB");

    // Verify GET /api/conversations/:id/messages/:messageId/verbose scans rotated files
    const convId = randomUUID();
    const grpId = randomUUID();
    const msgId = randomUUID();
    const exchId = randomUUID();
    const { data: proj2 } = await jsonReq("/api/projects", token, "POST", { name: "VerboseScan" }, 201);
    const linkDb = new Database(databasePath);
    linkDb.prepare("INSERT INTO relay_groups (id, owner_id, name) VALUES (?, ?, 'VGrp')").run(grpId, ownerId);
    linkDb
      .prepare(
        "INSERT INTO relay_conversations (id, project_id, owner_id, title, mode, group_id, participants) VALUES (?, ?, ?, 'VConv', 'mixed', ?, '[]')",
      )
      .run(convId, proj2.id, ownerId, grpId);
    linkDb
      .prepare(
        "INSERT INTO relay_cinema_managers (project_id, owner_id, conversation_id, group_id, enabled, status, progress_json, updated_at) VALUES (?, ?, ?, ?, 0, 'idle', '{}', ?)",
      )
      .run(rotProjId, ownerId, convId, grpId, now);
    linkDb
      .prepare(
        "INSERT INTO relay_openai_messages (id, conversation_id, owner_id, role, agent_ref, agent_name, content, status, created_at) VALUES (?, ?, ?, 'agent', NULL, 'Director', 'QA note', 'done', ?)",
      )
      .run(msgId, convId, ownerId, now);
    linkDb.close();

    appendProductionVerbose(rotProjId, {
      ts: now,
      type: "manager_exchange",
      conversationId: convId,
      exchangeId: exchId,
      request: { prompt: "check" },
      response: { score: 90 },
    });
    appendProductionVerbose(rotProjId, {
      ts: now,
      type: "message_link",
      conversationId: convId,
      messageId: msgId,
      exchangeId: exchId,
    });

    const msgVerboseRes = await jsonReq(
      `/api/conversations/${convId}/messages/${msgId}/verbose`,
      token,
    );
    const parsedMsgVerbose = JSON.parse(msgVerboseRes.content);
    assert.equal(parsedMsgVerbose.exchanges.length, 2);
    assert.ok(parsedMsgVerbose.exchanges.some((e: { type: string }) => e.type === "manager_exchange"));

    const convVerboseRes = await jsonReq(`/api/conversations/${convId}/verbose`, token);
    assert.ok(convVerboseRes.content.includes(exchId));
  });

  // ---- Task C tests ----
  await test("Task C: POST /api/tools/projects/:id/nodes/generate-llm-image validates, generates/edits, and appends candidate", async () => {
    const imgUrl = `http://127.0.0.1:${upstreamPort}/v1`;
    const { data: imgAgent } = await jsonReq(
      "/api/openai-agents",
      token,
      "POST",
      {
        name: "NanoImage",
        modality: "image",
        base_url: imgUrl,
        model: "gpt-image-1",
        api_key: "test-key",
        image_config: {
          output_url_allowlist: [{ hostname: "127.0.0.1", allow_private: true }],
        },
      },
      201,
    );

    // Confirm GET /api/openai-agents returns modality=image cleanly
    const agentsList = await jsonReq("/api/openai-agents", token);
    const listedImg = agentsList.data.find((a: { id: string }) => a.id === imgAgent.id);
    assert.equal(listedImg?.modality, "image");

    const refUpload = await uploadFile(token, "char.png", "image/png", genOutPng);
    const approvedUpload = await uploadFile(token, "approved.png", "image/png", genOutPng);
    const initialCand = {
      id: randomUUID(),
      file_path: approvedUpload.file_path,
      muse_recipient: "muse-1",
      muse_name: "Muse One",
      created_at: new Date().toISOString(),
    };

    const { data: chatAgent } = await jsonReq(
      "/api/openai-agents",
      token,
      "POST",
      {
        name: "DirectorChat",
        modality: "chat",
        base_url: imgUrl,
        model: "gpt-4o",
        api_key: "test-key",
      },
      201,
    );

    const museRecipient = randomUUID();
    {
      const mDb = new Database(databasePath);
      mDb.prepare(
        "INSERT INTO relay_muses (id, owner_id, recipient, name, cap_image, cap_video, setup_done, last_claim_at) VALUES (?, ?, ?, 'Staff', 1, 1, 1, ?)",
      ).run(randomUUID(), ownerId, museRecipient, new Date().toISOString());
      mDb.close();
    }

    const { project } = await jsonReq(
      "/api/tools/projects",
      token,
      "POST",
      {
        tool_id: "cinemaflow",
        name: "LLM Node Gen Test",
        openai_agent_id: chatAgent.id,
        muse_recipients: [museRecipient],
        controller_recipient: null,
      },
      201,
    );

    await jsonReq(
      `/api/tools/projects/${project.id}`,
      token,
      "PATCH",
      {
        state: {
          aspectRatio: "9:16",
          characterImages: [refUpload.file_path, "gw://00000000-0000-4000-8000-000000000000/missing.png"],
          assets: [
            {
              id: "asset_0",
              nameVi: "Hero Prop",
              kind: "prop",
              prompt: "A glowing crystal lantern",
              usesCharacterRef: false,
              selected: null,
              candidates: [initialCand],
            },
          ],
          scenes: [
            {
              plan: { id: "S01" },
              startFrame: {
                prompt: "Hero standing under neon rain",
                selected: null,
                candidates: [],
              },
              endFrame: {
                prompt: "Already approved frame",
                selected: { id: randomUUID(), file_path: approvedUpload.file_path },
                candidates: [],
              },
            },
          ],
          imageEdges: [{ id: "e1", from: "start_0", to: "end_0" }],
        },
      },
    );

    // Approved node returns 400 node_already_approved
    const approvedErr = await jsonReq(
      `/api/tools/projects/${project.id}/nodes/generate-llm-image`,
      token,
      "POST",
      { node_key: "end_0" },
      400,
    );
    assert.equal(approvedErr.error, "node_already_approved");

    // Invalid node_key -> 400
    await jsonReq(
      `/api/tools/projects/${project.id}/nodes/generate-llm-image`,
      token,
      "POST",
      { node_key: "video_0" },
      400,
    );

    // asset_0 has no refs -> calls /v1/images/generations with size 1024x1536, appends to END of candidates
    upstreamCalls.length = 0;
    const assetGenRes = await jsonReq(
      `/api/tools/projects/${project.id}/nodes/generate-llm-image`,
      token,
      "POST",
      { node_key: "asset_0", prompt: "Override crystal lantern prompt" },
    );
    assert.equal(assetGenRes.ok, true);
    assert.equal(assetGenRes.candidates.length, 2);
    assert.equal(assetGenRes.candidates[0].id, initialCand.id, "existing candidate stays first");
    assert.equal(assetGenRes.candidates[1].id, assetGenRes.candidate.id, "new candidate appended to END");
    assert.equal(assetGenRes.candidate.muse_recipient, imgAgent.id);
    assert.equal(assetGenRes.candidate.muse_name, imgAgent.name);
    assert.match(assetGenRes.candidate.file_path, /^gw:\/\//);
    assert.equal(upstreamCalls[0]?.url, "/v1/images/generations");
    const genPayload = JSON.parse(upstreamCalls[0]!.bodyText);
    assert.equal(genPayload.size, "1024x1536");
    assert.equal(genPayload.prompt, "Override crystal lantern prompt");

    // start_0 has 1 valid char ref + 1 missing ref -> ignores missing ref, calls /v1/images/edits
    upstreamCalls.length = 0;
    const startGenRes = await jsonReq(
      `/api/tools/projects/${project.id}/nodes/generate-llm-image`,
      token,
      "POST",
      { node_key: "start_0" },
    );
    assert.equal(startGenRes.ok, true);
    assert.equal(upstreamCalls[0]?.url, "/v1/images/edits");
    assert.ok(upstreamCalls[0]!.contentType.includes("multipart/form-data"));

    // Confirm node.selected was NOT touched
    const reloaded = await jsonReq(`/api/tools/projects/${project.id}`, token);
    assert.equal(reloaded.project.state.assets[0].selected, null);
    assert.equal(reloaded.project.state.scenes[0].startFrame.selected, null);
    assert.equal(reloaded.project.state.scenes[0].startFrame.candidates.length, 1);

    // Delete image agent -> missing_image_agent (400)
    await jsonReq(`/api/agents/openai/${imgAgent.id}`, token, "DELETE");
    const missingAgentErr = await jsonReq(
      `/api/tools/projects/${project.id}/nodes/generate-llm-image`,
      token,
      "POST",
      { node_key: "start_0" },
      400,
    );
    assert.equal(missingAgentErr.error, "missing_image_agent");
  });

  console.log(`ALL PASSED (${passed})`);
} finally {
  upstream.close();
  if (child.exitCode === null) child.send("SIGTERM");
  await exited;
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
