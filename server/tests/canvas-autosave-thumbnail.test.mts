import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import express from "express";
import sharp from "sharp";
import {
  CANVAS_AUTOSAVE_INTERVAL_MS,
  createCanvasAutosaveScheduler,
} from "../../dashboard/src/components/studio/canvasAutosave.ts";

test("Canvas autosave scheduler: 60s cadence, no-op when clean, non-overlapping slow save, error recovery, and dispose", async () => {
  assert.equal(CANVAS_AUTOSAVE_INTERVAL_MS, 60_000);

  let intervalCb: (() => void) | null = null;
  let cleared = false;
  let dirty = false;
  let saveCalls = 0;
  let resolveSlowSave: (() => void) | null = null;
  let nextSaveMode: "ok" | "slow" | "fail" = "ok";

  const scheduler = createCanvasAutosaveScheduler({
    isDirty: () => dirty,
    onSave: async () => {
      saveCalls += 1;
      if (nextSaveMode === "slow") {
        await new Promise<void>((resolve) => {
          resolveSlowSave = resolve;
        });
        dirty = false;
        return;
      }
      if (nextSaveMode === "fail") {
        throw new Error("network_error");
      }
      dirty = false;
    },
    setIntervalFn: (cb, ms) => {
      assert.equal(ms, 60_000);
      intervalCb = cb;
      return 1 as unknown as ReturnType<typeof setInterval>;
    },
    clearIntervalFn: () => {
      cleared = true;
    },
  });

  scheduler.start();
  assert.ok(intervalCb, "interval must be registered");

  // 1. Clean tick at 60s -> 0 saves
  await scheduler.tick();
  assert.equal(saveCalls, 0);

  // 2. Continuous edits -> still 1 save at 60s
  dirty = true;
  dirty = true;
  await scheduler.tick();
  assert.equal(saveCalls, 1);
  assert.equal(dirty, false);

  // 3. No edits before next 60s -> 0 saves
  await scheduler.tick();
  assert.equal(saveCalls, 1);

  // 4. Slow save still in-flight at next 60s tick -> skipped, no overlap
  dirty = true;
  nextSaveMode = "slow";
  const slowPromise = scheduler.tick();
  assert.equal(scheduler.isInFlight(), true);
  await scheduler.tick();
  assert.equal(saveCalls, 2);
  resolveSlowSave!();
  await slowPromise;
  assert.equal(scheduler.isInFlight(), false);

  // 5. Failed save resets inFlight and keeps dirty for next tick
  dirty = true;
  nextSaveMode = "fail";
  await scheduler.tick();
  assert.equal(saveCalls, 3);
  assert.equal(scheduler.isInFlight(), false);
  assert.equal(dirty, true);

  nextSaveMode = "ok";
  await scheduler.tick();
  assert.equal(saveCalls, 4);
  assert.equal(dirty, false);

  // 6. Dispose (e.g. project switch) stops future ticks
  scheduler.dispose();
  assert.equal(cleared, true);
  dirty = true;
  await scheduler.tick();
  assert.equal(saveCalls, 4);
});

test("POST /api/resources/thumb and /api/m4a/direct/...?thumb=card return compressed <=480px WebP with owner isolation, while original reference bytes stay intact", async () => {
  const temp = mkdtempSync(join(tmpdir(), "relay-thumb-test-"));
  const ownerA = "11111111-1111-4111-8111-111111111111";
  const ownerB = "22222222-2222-4222-8222-222222222222";

  const originalPng = await sharp({
    create: {
      width: 1200,
      height: 800,
      channels: 3,
      background: { r: 24, g: 120, b: 200 },
    },
  })
    .png()
    .toBuffer();

  let uploadedRefBytes: Buffer | null = null;
  const mockM4a = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname === "/v1/references" && req.method === "POST") {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      uploadedRefBytes = Buffer.concat(chunks);
      res.writeHead(201, { "Content-Type": "application/json" }).end(JSON.stringify({ reference_id: "ref-1" }));
      return;
    }
    if (url.pathname === "/v1/assets/m4a-asset-1/content" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "image/png", "Content-Length": String(originalPng.length) }).end(originalPng);
      return;
    }
    res.writeHead(404).end();
  });
  mockM4a.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => mockM4a.once("listening", resolve));
  const m4aOrigin = `http://127.0.0.1:${(mockM4a.address() as AddressInfo).port}`;

  process.env.RELAY_DB_PATH = join(temp, "relay.db");
  process.env.RELAY_SIGNING_SECRET = "thumb-test-secret";
  process.env.MUSE4AI_BASE_URL = m4aOrigin;
  process.env.MUSE4AI_API_KEY = "m4a-test-key";
  process.env.RELAY_OWNER_ID = ownerA;

  try {
  const { db } = await import("../src/db.ts");
  const { saveGatewayFile, readGatewayFileBuffer } = await import("../src/files.ts");
  const { handleResourceThumb } = await import("../src/resources.ts");
  const { getMuse4aiConnection } = await import("../src/muse4ai/settingsStore.ts");
  const { mountMuse4aiDirect } = await import("../src/muse4ai/direct.ts");
  const { uploadMuse4aiReference } = await import("../src/muse4ai/client.ts");

  const nowIso = new Date().toISOString();
  const futureIso = new Date(Date.now() + 3_600_000).toISOString();
  const tokenA = "test-owner-a-session-token";
  const tokenAHash = createHash("sha256").update(tokenA).digest("hex");
  db.prepare(
    "INSERT OR IGNORE INTO owner_users (id, email, password_hash, role, created_at, updated_at) VALUES (?, ?, 'hash', 'admin', ?, ?)",
  ).run(ownerA, "a@thumb.test", nowIso, nowIso);
  db.prepare(
    "INSERT OR IGNORE INTO owner_users (id, email, password_hash, role, created_at, updated_at) VALUES (?, ?, 'hash', 'admin', ?, ?)",
  ).run(ownerB, "b@thumb.test", nowIso, nowIso);
  db.prepare(
    "INSERT OR REPLACE INTO owner_sessions (id, user_id, token_hash, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run("sess-a", ownerA, tokenAHash, nowIso, futureIso, nowIso);

  const saved = saveGatewayFile({
    ownerId: ownerA,
    uploaderKind: "owner",
    filename: "hero.png",
    mimeType: "image/png",
    buffer: originalPng,
  });
  const gwPath = `gw://${saved.id}/${saved.filename}`;

  let currentOwner = ownerA;
  const app = express();
  app.use(express.json());
  app.post("/api/resources/thumb", (req, res, next) => {
    (req as unknown as { auth?: { userId: string; role: string } }).auth = {
      userId: currentOwner,
      role: "owner",
    };
    void handleResourceThumb(req, res).catch(next);
  });
  mountMuse4aiDirect(app, express.json());

  const srv = createServer(app);
  srv.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => srv.once("listening", resolve));
  const baseUrl = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;

  try {
    // Owner A gets compressed <=480px WebP thumbnail
    const thumbRes = await fetch(`${baseUrl}/api/resources/thumb`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: gwPath, variant: "card" }),
    });
    assert.equal(thumbRes.status, 200);
    assert.equal(thumbRes.headers.get("content-type"), "image/webp");
    assert.match(thumbRes.headers.get("cache-control") ?? "", /max-age=604800/);
    assert.ok(thumbRes.headers.get("etag"));

    const thumbBuf = Buffer.from(await thumbRes.arrayBuffer());
    const meta = await sharp(thumbBuf).metadata();
    assert.equal(meta.format, "webp");
    assert.ok((meta.width ?? 0) <= 480 && (meta.height ?? 0) <= 480);
    assert.equal(meta.width, 480);
    assert.equal(meta.height, 320);

    // Owner B is denied (404)
    currentOwner = ownerB;
    const forbiddenRes = await fetch(`${baseUrl}/api/resources/thumb`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: gwPath, variant: "card" }),
    });
    assert.equal(forbiddenRes.status, 404);

    // Missing file returns 404
    currentOwner = ownerA;
    const missingRes = await fetch(`${baseUrl}/api/resources/thumb`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: "gw://00000000-0000-0000-0000-000000000000/missing.png", variant: "card" }),
    });
    assert.equal(missingRes.status, 404);

    // Original reference file bytes remain 100% intact for reference dispatch
    const refFile = readGatewayFileBuffer(gwPath);
    assert.ok(refFile.buffer.equals(originalPng));

    // Also verify newly generated image preview returns <=480px WebP
    const generatedPng = await sharp({
      create: { width: 1024, height: 1024, channels: 3, background: { r: 200, g: 80, b: 40 } },
    })
      .png()
      .toBuffer();
    const savedNew = saveGatewayFile({
      ownerId: ownerA,
      uploaderKind: "muse",
      filename: "generated.png",
      mimeType: "image/png",
      buffer: generatedPng,
    });
    const newGwPath = `gw://${savedNew.id}/${savedNew.filename}`;
    const newThumbRes = await fetch(`${baseUrl}/api/resources/thumb`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: newGwPath, variant: "card" }),
    });
    assert.equal(newThumbRes.status, 200);
    const newMeta = await sharp(Buffer.from(await newThumbRes.arrayBuffer())).metadata();
    assert.equal(newMeta.format, "webp");
    assert.equal(newMeta.width, 480);
    assert.equal(newMeta.height, 480);

    // Direct M4A asset (?preview=1&thumb=card) returns compressed <=480px WebP, while without thumb returns original PNG
    const conn = getMuse4aiConnection(ownerA);
    assert.ok(conn, "M4A connection must be configured");
    db.prepare("INSERT OR REPLACE INTO relay_m4a_direct_channels (owner_id, agent_id, connection_id, conversation_id) VALUES (?, ?, ?, NULL)")
      .run(ownerA, "agent-1", conn.id);
    db.prepare(
      "INSERT OR REPLACE INTO relay_m4a_direct_turns (id, owner_id, agent_id, request_id, prompt, kind, attachments, account, state, result, created_at) VALUES (?, ?, ?, ?, 'p', 'image', '[]', 'acc1', 'done', ?, ?)",
    ).run(
      "turn-1",
      ownerA,
      "agent-1",
      "req-1",
      JSON.stringify({ files: [{ id: "m4a-asset-1", name: "m4a.png", mime: "image/png" }] }),
      nowIso,
    );

    const directThumbRes = await fetch(`${baseUrl}/api/m4a/direct/agent-1/assets/m4a-asset-1?preview=1&thumb=card`, {
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    assert.equal(directThumbRes.status, 200);
    assert.equal(directThumbRes.headers.get("content-type"), "image/webp");
    const directMeta = await sharp(Buffer.from(await directThumbRes.arrayBuffer())).metadata();
    assert.equal(directMeta.format, "webp");
    assert.equal(directMeta.width, 480);

    const directOrigRes = await fetch(`${baseUrl}/api/m4a/direct/agent-1/assets/m4a-asset-1?preview=1`, {
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    assert.equal(directOrigRes.status, 200);
    assert.equal(directOrigRes.headers.get("content-type"), "image/png");
    assert.ok(Buffer.from(await directOrigRes.arrayBuffer()).equals(originalPng));

    // Reference upload sends original PNG bytes (not compressed thumb)
    const refId = await uploadMuse4aiReference(readGatewayFileBuffer(gwPath).buffer, "hero.png", conn);
    assert.equal(refId, "ref-1");
    assert.ok(uploadedRefBytes && uploadedRefBytes.equals(originalPng));
  } catch (err) {
    console.error("TEST_ERR:", err);
    throw err;
  } finally {
    mockM4a.closeAllConnections?.();
    await new Promise<void>((resolve) => mockM4a.close(() => resolve()));
    srv.closeAllConnections?.();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
    rmSync(temp, { recursive: true, force: true });
  }
  } catch (outerErr) {
    mockM4a.closeAllConnections?.();
    mockM4a.close();
    console.error("OUTER_ERR:", outerErr);
    throw outerErr;
  }
});
