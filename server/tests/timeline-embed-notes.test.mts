import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";
import type { AddressInfo } from "node:net";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "timeline-embed-notes-"));
const dbPath = path.join(tmpDir, "test.db");
process.env.RELAY_DB_PATH = dbPath;
process.env.RELAY_SIGNING_SECRET = "test-signing-secret-for-embed-notes";

const { db } = await import("../src/db.js");
const { initSchema } = await import("../src/db/schema.js");
const { buildTimelineEmbedNoteToken, verifyTimelineEmbedNoteToken } = await import("../src/files.js");
const { mountTimelineEmbedNotes } = await import("../src/timelineEmbedNotes.js");

initSchema(db);

test.after(() => {
  db.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("buildTimelineEmbedNoteToken and verifyTimelineEmbedNoteToken validate signature and expiry", () => {
  const projectId = "11111111-1111-4111-8111-111111111111";
  const issued = buildTimelineEmbedNoteToken(projectId, 60);
  assert.ok(issued);
  assert.equal(verifyTimelineEmbedNoteToken(issued.token), projectId);

  const tampered = `${issued.token.slice(0, -1)}${issued.token.endsWith("a") ? "b" : "a"}`;
  assert.equal(verifyTimelineEmbedNoteToken(tampered), null);

  const expired = buildTimelineEmbedNoteToken(projectId, -120);
  assert.ok(expired);
  assert.equal(verifyTimelineEmbedNoteToken(expired.token), null);
});

test("GET and PUT /api/timeline-embed/note persist notes to relay_timeline_embed_notes", async () => {
  const ownerId = "owner-embed-test";
  const projectId = "22222222-2222-4222-8222-222222222222";
  const now = new Date().toISOString();
  db.prepare("INSERT OR IGNORE INTO owner_users (id, email, password_hash, created_at) VALUES (?, ?, ?, ?)").run(
    ownerId,
    "embed-test@example.test",
    "hash",
    now,
  );
  db.prepare(
    "INSERT INTO relay_tool_projects (id, owner_id, tool_id, name, openai_agent_id, muse_recipients_json, state_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(projectId, ownerId, "cinemaflow", "Embed Note Project", "agent-1", "[]", "{}", now, now);

  const issued = buildTimelineEmbedNoteToken(projectId, 300);
  assert.ok(issued);

  const app = express();
  mountTimelineEmbedNotes(app);
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  try {
    const port = (server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;

    // Initial GET returns empty note
    const get1 = await fetch(`${base}/api/timeline-embed/note?token=${encodeURIComponent(issued.token)}`);
    assert.equal(get1.status, 200);
    assert.deepEqual(await get1.json(), { note: "", updatedAt: null });

    // Invalid token returns 401
    const badGet = await fetch(`${base}/api/timeline-embed/note?token=invalid`);
    assert.equal(badGet.status, 401);

    // PUT saves note
    const put1 = await fetch(`${base}/api/timeline-embed/note`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: issued.token, note: "Chú thích cảnh 1 và cảnh 2" }),
    });
    assert.equal(put1.status, 200);
    const putBody = (await put1.json()) as { ok: boolean; note: string; updatedAt: string };
    assert.equal(putBody.ok, true);
    assert.equal(putBody.note, "Chú thích cảnh 1 và cảnh 2");
    assert.ok(putBody.updatedAt);

    // Subsequent GET returns persisted note
    const get2 = await fetch(`${base}/api/timeline-embed/note?token=${encodeURIComponent(issued.token)}`);
    assert.equal(get2.status, 200);
    const get2Body = (await get2.json()) as { note: string; updatedAt: string | null };
    assert.equal(get2Body.note, "Chú thích cảnh 1 và cảnh 2");
    assert.equal(get2Body.updatedAt, putBody.updatedAt);

    // Insert a short share and verify /s/:code redirect + /api/timeline-embed/share/:code hydration
    const shareCode = "Ab12Cd34";
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    db.prepare(
      "INSERT INTO relay_timeline_shares (code, project_id, owner_id, project_name, clips_json, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run(
      shareCode,
      projectId,
      ownerId,
      "Cảnh Quay Test 01",
      JSON.stringify([{ orderNumber: 1, shortLabel: "Cảnh 1", duration: 8, filePath: "" }]),
      now,
      expiresAt,
    );

    const redir = await fetch(`${base}/s/${shareCode}`, { redirect: "manual" });
    assert.equal(redir.status, 302);
    assert.equal(redir.headers.get("location"), `/embed/timeline?p=canh-quay-test-01&s=${shareCode}`);

    const shareData = await fetch(`${base}/api/timeline-embed/share/${shareCode}`);
    assert.equal(shareData.status, 200);
    const shareJson = (await shareData.json()) as { projectName: string; clips: unknown[]; noteToken: string | null };
    assert.equal(shareJson.projectName, "Cảnh Quay Test 01");
    assert.equal(shareJson.clips.length, 1);
    assert.ok(shareJson.noteToken);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
