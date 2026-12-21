import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import express from "express";

const tempDir = mkdtempSync(path.join(tmpdir(), "muse-relay-ing-single-"));
process.env.RELAY_ENABLE_LEGACY_HELPER = "true";
process.env.RELAY_DB_PATH = path.join(tempDir, "test.db");
process.env.RELAY_OWNER_ID = "";

const { db } = await import("../src/db.js");
const { mountTools } = await import("../src/tools.js");
const { buildCinemaManagerGroupRules } = await import("../src/cinemaManager.js");

test.after(() => {
  try {
    db.close();
  } catch {
    // ignore
  }
  rmSync(tempDir, { recursive: true, force: true });
});

function createOwnerAndSession() {
  const ownerId = randomUUID();
  const now = new Date().toISOString();
  const sessionToken = randomBytes(24).toString("base64url");
  const tokenHash = createHash("sha256").update(sessionToken).digest("hex");
  db.prepare(
    "INSERT INTO owner_users (id, email, password_hash, role, created_at, updated_at) VALUES (?, ?, 'unused', 'admin', ?, ?)",
  ).run(ownerId, `owner-${ownerId}@test.local`, now, now);
  db.prepare(
    "INSERT INTO owner_sessions (id, user_id, token_hash, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(
    randomUUID(),
    ownerId,
    tokenHash,
    now,
    new Date(Date.now() + 3600_000).toISOString(),
    now,
  );
  return { ownerId, sessionToken };
}

function seedFourLiveImageMuses(ownerId: string): string[] {
  const now = new Date().toISOString();
  const recipients: string[] = [];
  for (let i = 1; i <= 4; i++) {
    const rec = randomUUID();
    const tokenHash = createHash("sha256").update(`tok-${rec}`).digest("hex");
    db.prepare(
      `INSERT INTO relay_muses (id, owner_id, name, recipient, token_hash, cap_chat, cap_image, cap_video, last_claim_at, created_at)
       VALUES (?, ?, ?, ?, ?, 1, 1, 1, ?, ?)`,
    ).run(randomUUID(), ownerId, `Muse${i}`, rec, tokenHash, now, now);
    recipients.push(rec);
  }
  return recipients;
}

function seedProject(ownerId: string, toolId: "ingredients" | "cinemaflow", recipients: string[]): string {
  const projectId = randomUUID();
  const now = new Date().toISOString();
  const state = {
    aspectRatio: "9:16",
    genCountPerNode: 4,
    scenes: [
      {
        plan: {
          id: "S01",
          nameVi: "Cảnh 1",
          role: "hook",
          durationSeconds: 5,
          startPrompt: "A warm sunlit bakery window",
          endPrompt: toolId === "ingredients" ? "" : "A warm sunlit bakery window end",
          videoPrompt: "Slow pan",
        },
        startFrame: { prompt: "A warm sunlit bakery window", candidates: [], selected: null, ...(toolId === "ingredients" ? { selectedImages: [] } : {}) },
        endFrame: { prompt: toolId === "ingredients" ? "" : "A warm sunlit bakery window end", candidates: [], selected: null },
        video: { candidates: [], file_path: null },
      },
    ],
  };
  db.prepare(
    `INSERT INTO relay_tool_projects (id, owner_id, tool_id, name, description, openai_agent_id, muse_recipients_json, state_json, orchestrator, created_at, updated_at)
     VALUES (?, ?, ?, ?, '', '', ?, ?, 'cinema_manager', ?, ?)`,
  ).run(projectId, ownerId, toolId, `${toolId}-test`, JSON.stringify(recipients), JSON.stringify(state), now, now);
  return projectId;
}

async function autoCompletePendingImageJobs(
  ownerId: string,
  expectedCount: number,
  signal: AbortSignal,
) {
  const seen = new Set<string>();
  const dispatched: Array<{ id: string; params: Record<string, unknown> }> = [];
  while (!signal.aborted && dispatched.length < expectedCount) {
    const rows = db
      .prepare(
        "SELECT id, params FROM relay_messages WHERE owner_id = ? AND action = 'image' AND status = 'pending' ORDER BY created_at ASC",
      )
      .all(ownerId) as Array<{ id: string; params: string }>;
    for (const row of rows) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      const params = JSON.parse(row.params) as Record<string, unknown>;
      dispatched.push({ id: row.id, params });
      const now = new Date().toISOString();
      // Intentionally simulate a Muse returning TWO file_paths (start + end pair)
      const output = {
        file_paths: [
          `gw://${randomUUID()}/start.webp`,
          `gw://${randomUUID()}/end.webp`,
        ],
        notes: null,
        text: "pair output",
      };
      db.prepare("UPDATE relay_messages SET status = 'done', completed_at = ? WHERE id = ?").run(now, row.id);
      db.prepare(
        "INSERT INTO relay_results (id, message_id, owner_id, status, output, error, created_at) VALUES (?, ?, ?, 'done', ?, NULL, ?)",
      ).run(randomUUID(), row.id, ownerId, JSON.stringify(output), now);
    }
    if (dispatched.length < expectedCount) {
      await new Promise((r) => setTimeout(r, 25));
    }
  }
  return dispatched;
}

test("buildCinemaManagerGroupRules omits startFrame/endFrame pair wording in ingredients mode", () => {
  const ingRules = buildCinemaManagerGroupRules({
    projectName: "Ing",
    projectDescription: "",
    groupName: "Ing Room",
    museMembers: [],
    openaiAgentName: "LLM",
    isIngredients: true,
  });
  assert.ok(!ingRules.includes("startFrame, endFrame"), "ingredients rules should not mention startFrame, endFrame");

  const framesRules = buildCinemaManagerGroupRules({
    projectName: "Frames",
    projectDescription: "",
    groupName: "Frames Room",
    museMembers: [],
    openaiAgentName: "LLM",
    isIngredients: false,
  });
  assert.ok(framesRules.includes("startFrame, endFrame"), "start/end frames rules keep startFrame, endFrame");
});

test("handleProjectGenerate: Ingredients x1 and x4 each dispatch count=1 jobs and store 1 image per job; Start-End keeps pair behavior", async () => {
  const { ownerId, sessionToken } = createOwnerAndSession();
  const recipients = seedFourLiveImageMuses(ownerId);
  const ingProjectId = seedProject(ownerId, "ingredients", recipients);
  const framesProjectId = seedProject(ownerId, "cinemaflow", recipients);

  const app = express();
  app.use(express.json());
  mountTools(app);
  const srv = http.createServer(app);
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const port = (srv.address() as { port: number }).port;

  async function callGenerate(projectId: string, count: number) {
    const r = await fetch(`http://127.0.0.1:${port}/api/tools/projects/${projectId}/generate`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: `mr_session=${sessionToken}`,
        origin: `http://127.0.0.1:${port}`,
      },
      body: JSON.stringify({
        kind: "image",
        prompt: "9:16 vertical, warm sunlit bakery window",
        aspect_ratio: "9:16",
        count,
        target: { scene_index: 0, node_type: "start" },
      }),
    });
    const body = (await r.json()) as { results?: Array<{ file_paths: string[] }> };
    return { status: r.status, body };
  }

  try {
    // 1. Ingredients x1 -> 1 job (count=1), 1 image returned/saved
    const ac1 = new AbortController();
    const w1 = autoCompletePendingImageJobs(ownerId, 1, ac1.signal);
    const res1 = await callGenerate(ingProjectId, 1);
    ac1.abort();
    const msgs1 = await w1;
    assert.equal(res1.status, 200, `res1=${JSON.stringify(res1.body)}`);
    assert.equal(msgs1.length, 1);
    assert.equal(msgs1[0]!.params.count, 1);
    assert.equal(res1.body.results?.length, 1);
    assert.equal(res1.body.results?.[0]?.file_paths.length, 1, "Ingredients x1 saves 1 image even if Muse returned 2");

    // 2. Ingredients x4 -> 4 jobs (each count=1), 4 images total (1 per job)
    const ac4 = new AbortController();
    const w4 = autoCompletePendingImageJobs(ownerId, 4, ac4.signal);
    const res4 = await callGenerate(ingProjectId, 4);
    ac4.abort();
    const msgs4 = await w4;
    assert.equal(res4.status, 200);
    assert.equal(msgs4.length, 4);
    for (const m of msgs4) assert.equal(m.params.count, 1);
    const totalIng4 = (res4.body.results ?? []).reduce((sum, r) => sum + r.file_paths.length, 0);
    assert.equal(totalIng4, 4, "Ingredients x4 saves 4 images (1 per job)");

    // 3. Start-End Frames x1 -> keeps existing multi-path return behavior
    const acF = new AbortController();
    const wF = autoCompletePendingImageJobs(ownerId, 1, acF.signal);
    const resF = await callGenerate(framesProjectId, 1);
    acF.abort();
    await wF;
    assert.equal(resF.status, 200);
    assert.equal(resF.body.results?.[0]?.file_paths.length, 2, "Start-End Frames preserves existing output paths");
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});
