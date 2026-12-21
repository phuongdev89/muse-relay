import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import http from "node:http";
import express from "express";
import sharp from "sharp";

const tempDir = mkdtempSync(path.join(tmpdir(), "muse-relay-refs-chat-edges-"));
process.env.RELAY_ENABLE_LEGACY_HELPER = "true";
process.env.RELAY_DB_PATH = path.join(tempDir, "test.db");
process.env.RELAY_FILES_DIR = path.join(tempDir, "files");
process.env.RELAY_OWNER_ID = "";

const { db } = await import("../src/db.js");
const { relayEvents } = await import("../src/events.js");
const sha256Hex = (val: string) => createHash("sha256").update(val).digest("hex");
const { insertMuseJobSync } = await import("../src/gateway.js");
const { saveGatewayFile, getGatewayFileForOwner, resolveSafeDiskPath } = await import("../src/files.js");
const { prepareMuseImageReferences } = await import("../src/referenceContactSheet.js");
const { validateParams, parseReferenceFilePathsByRecipient } = await import("../src/relay/validation.js");
const { ensureCinemaManagerConversation, logGroupedProjectDispatch } = await import("../src/cinemaManager.js");
const { mountTools, enqueueDeskStudioJob, startDeskStudioJobs } = await import("../src/tools.js");
const {
  isRenderableImageEdge,
  isRenderableVideoEdge,
  remapAssetKeysAfterDelete,
} = await import("../../dashboard/src/components/studio/canvasAssets.ts");

test.after(async () => {
  await new Promise((r) => setTimeout(r, 150));
  try {
    db.close();
  } catch {
    // ignore
  }
  rmSync(tempDir, { recursive: true, force: true });
});

async function createSampleImageGwPath(ownerId: string, index: number): Promise<string> {
  const buf = await sharp({
    create: {
      width: 64,
      height: 64,
      channels: 3,
      background: { r: (index * 23) % 255, g: (index * 47) % 255, b: (index * 71) % 255 },
    },
  })
    .png()
    .toBuffer();

  const saved = saveGatewayFile({
    ownerId,
    uploaderKind: "owner",
    filename: `ref-${index}.png`,
    mimeType: "image/png",
    buffer: buf,
  });
  return saved.gwPath;
}

function seedLiveImageMuseAndProject(assetPaths: string[]) {
  const ownerId = randomUUID();
  const museRec = randomUUID();
  const projectId = randomUUID();
  const now = new Date().toISOString();
  const sessionToken = randomBytes(24).toString("base64url");

  db.prepare(
    "INSERT INTO owner_users (id, email, password_hash, role, created_at, updated_at) VALUES (?, ?, 'unused', 'admin', ?, ?)",
  ).run(ownerId, `${ownerId}@test.invalid`, now, now);
  db.prepare(
    "INSERT INTO owner_sessions (id, user_id, token_hash, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(
    randomUUID(),
    ownerId,
    sha256Hex(sessionToken),
    now,
    new Date(Date.now() + 3600_000).toISOString(),
    now,
  );

  db.prepare(
    `INSERT INTO relay_muses (id, owner_id, name, recipient, token_hash, cap_chat, cap_image, cap_video, last_claim_at, email_owner)
     VALUES (?, ?, 'LiveImgMuse', ?, NULL, 1, 1, 1, ?, 'worker@monteam.net')`,
  ).run(randomUUID(), ownerId, museRec, now);

  const usageJob = insertMuseJobSync({
    ownerId,
    recipient: museRec,
    action: "command",
    params: { command: "usage", prompt: "/usage" },
    notify: false,
  })!;
  db.prepare("UPDATE relay_messages SET status = 'done', completed_at = ? WHERE id = ?").run(now, usageJob.id);
  db.prepare(
    `INSERT INTO relay_results (id, message_id, owner_id, status, output, created_at)
     VALUES (?, ?, ?, 'done', ?, ?)`,
  ).run(
    randomUUID(),
    usageJob.id,
    ownerId,
    JSON.stringify({ notes: { weekly_remaining_percent: 95, additional_tokens_remaining: "1B" }, text: "ok" }),
    now,
  );

  const assets = assetPaths.map((fp, i) => ({
    id: `asset-${i}`,
    nameVi: `Asset ${i}`,
    kind: "prop",
    prompt: `Asset ${i}`,
    candidates: [{ file_path: fp, muse_name: "LiveImgMuse" }],
    selected: { file_path: fp, muse_name: "LiveImgMuse" },
  }));
  const state = {
    aspectRatio: "9:16",
    assets,
    scenes: [
      {
        plan: { id: "S01", title: "Scene 1", startPrompt: "Start S01", endPrompt: "End S01", videoPrompt: "Vid S01", durationSeconds: 5 },
        startFrame: { candidates: [], selected: null },
        endFrame: { candidates: [], selected: null },
        video: { candidates: [], selected: null },
      },
    ],
  };
  db.prepare(
    `INSERT INTO relay_tool_projects (id, owner_id, tool_id, name, description, openai_agent_id, muse_recipients_json, state_json, orchestrator, created_at, updated_at)
     VALUES (?, ?, 'cinemaflow', 'R2 Test Project', '', '', ?, ?, 'cinema_manager', ?, ?)`,
  ).run(projectId, ownerId, JSON.stringify([museRec]), JSON.stringify(state), now, now);

  return { ownerId, sessionToken, museRec, projectId };
}

function autoCompleteNextImageRelayMessage(
  ownerId: string,
  threadId: string,
  outGwPath: string,
  signal?: AbortSignal,
  timeoutMs = 4000,
) {
  return new Promise<{ id: string; params: Record<string, unknown> }>((resolve, reject) => {
    const start = Date.now();
    const timer = setInterval(() => {
      if (signal?.aborted) {
        clearInterval(timer);
        reject(new Error("aborted"));
        return;
      }
      const row = db
        .prepare(
          `SELECT id, recipient, params FROM relay_messages
           WHERE owner_id = ? AND action = 'image' AND json_extract(params, '$.thread_id') = ? AND status = 'pending'
           ORDER BY rowid DESC LIMIT 1`,
        )
        .get(ownerId, threadId) as { id: string; recipient: string; params: string } | undefined;
      if (row) {
        clearInterval(timer);
        const now = new Date().toISOString();
        db.prepare("UPDATE relay_messages SET status = 'done', completed_at = ? WHERE id = ?").run(now, row.id);
        db.prepare(
          `INSERT INTO relay_results (id, message_id, owner_id, status, output, created_at)
           VALUES (?, ?, ?, 'done', ?, ?)`,
        ).run(randomUUID(), row.id, ownerId, JSON.stringify({ file_paths: [outGwPath], text: "done" }), now);
        relayEvents.emitMessageResult(row.id);
        resolve({ id: row.id, params: JSON.parse(row.params) as Record<string, unknown> });
        return;
      }
      if (Date.now() - start > timeoutMs) {
        clearInterval(timer);
        reject(new Error("timed out waiting for relay_messages image row"));
      }
    }, 20);
  });
}

test("prepareMuseImageReferences handles 0/1/8 directly and composites >8 images into labeled contact sheet(s)", async () => {
  const ownerId = randomUUID();
  const refs12: string[] = [];
  for (let i = 1; i <= 12; i++) {
    refs12.push(await createSampleImageGwPath(ownerId, i));
  }

  const res0 = await prepareMuseImageReferences({ ownerId, refs: [], prompt: "Base prompt" });
  assert.equal(res0.refs.length, 0);
  assert.equal(res0.contactSheetsCreated, 0);

  const res1 = await prepareMuseImageReferences({ ownerId, refs: refs12.slice(0, 1), prompt: "Base prompt" });
  assert.equal(res1.refs.length, 1);
  assert.equal(res1.contactSheetsCreated, 0);

  const res8 = await prepareMuseImageReferences({ ownerId, refs: refs12.slice(0, 8), prompt: "Base prompt" });
  assert.equal(res8.refs.length, 8);
  assert.equal(res8.contactSheetsCreated, 0);
  const validated8 = validateParams("image", { prompt: res8.prompt, reference_file_paths: res8.refs });
  assert.equal((validated8.params.reference_file_paths as string[]).length, 8);

  const res9 = await prepareMuseImageReferences({ ownerId, refs: refs12.slice(0, 9), prompt: "Draw scene" });
  assert.equal(res9.contactSheetsCreated, 1);
  assert.equal(res9.refs.length, 1);
  for (let i = 1; i <= 9; i++) {
    assert.ok(res9.prompt.includes(`#${i}=ref-${i}.png`));
  }
  const sheetRec = getGatewayFileForOwner(res9.refs[0]!, ownerId);
  assert.ok(sheetRec);
  const sheetMeta = await sharp(resolveSafeDiskPath(sheetRec.disk_path)!).metadata();
  assert.ok((sheetMeta.width ?? 0) > 400 && (sheetMeta.height ?? 0) > 400);

  const res12 = await prepareMuseImageReferences({ ownerId, refs: refs12, prompt: "Draw 12 refs" });
  assert.equal(res12.contactSheetsCreated, 2);
  assert.equal(res12.refs.length, 2);
  for (let i = 1; i <= 12; i++) {
    assert.ok(res12.prompt.includes(`#${i}=ref-${i}.png`));
  }
  const validated12 = validateParams("image", { prompt: res12.prompt, reference_file_paths: res12.refs });
  assert.equal((validated12.params.reference_file_paths as string[]).length, 2);

  await assert.rejects(
    () =>
      prepareMuseImageReferences({
        ownerId,
        refs: [...refs12.slice(0, 8), `gw://${randomUUID()}/missing.png`],
        prompt: "Should fail",
      }),
    /contact_sheet_source_missing/,
  );

  assert.throws(
    () => validateParams("video", { prompt: "v", video_mode: "frames", reference_file_paths: refs12.slice(0, 3) }),
    /at most 2 paths/,
  );
  assert.throws(
    () => validateParams("video", { prompt: "v", video_mode: "ingredients", reference_file_paths: refs12.slice(0, 6) }),
    /at most 5 paths/,
  );

  const recKey = randomUUID();
  const map8 = parseReferenceFilePathsByRecipient({ [recKey]: refs12.slice(0, 8) });
  assert.equal(map8?.[recKey]?.length, 8);
});

test("handleProjectGenerate and scheduleDeskStudioJob accept 5/8/9/12 image refs end-to-end without old cap of 4", async () => {
  const { ownerId, sessionToken, projectId } = seedLiveImageMuseAndProject([]);
  const refs12: string[] = [];
  for (let i = 1; i <= 12; i++) {
    refs12.push(await createSampleImageGwPath(ownerId, i));
  }
  const outGw = await createSampleImageGwPath(ownerId, 99);
  const projRow = db.prepare("SELECT state_json FROM relay_tool_projects WHERE id = ?").get(projectId) as { state_json: string };
  const projState = JSON.parse(projRow.state_json) as { assets: unknown[] };
  const deskAssetIds: string[] = [];
  const nowIso = new Date().toISOString();
  for (const fp of refs12) {
    const fileRec = getGatewayFileForOwner(fp, ownerId)!;
    const assetId = randomUUID();
    db.prepare(
      "INSERT INTO relay_desk_assets (id, project_id, file_id, scene_id, kind, created_at) VALUES (?, ?, ?, NULL, 'reference', ?)",
    ).run(assetId, projectId, fileRec.id, nowIso);
    deskAssetIds.push(assetId);
  }
  projState.assets = refs12.map((fp, i) => ({
    id: deskAssetIds[i],
    nameVi: `Asset ${i}`,
    kind: "prop",
    prompt: `Asset ${i}`,
    candidates: [{ file_path: fp, muse_name: "LiveImgMuse" }],
    selected: { file_path: fp, muse_name: "LiveImgMuse" },
  }));
  db.prepare("UPDATE relay_tool_projects SET state_json = ? WHERE id = ?").run(JSON.stringify(projState), projectId);

  const mgr = ensureCinemaManagerConversation(projectId, ownerId, false);

  const app = express();
  app.use(express.json());
  mountTools(app);

  const srv = http.createServer(app);
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const port = (srv.address() as { port: number }).port;

  async function invokeGenerateRoute(body: Record<string, unknown>) {
    const r = await fetch(`http://127.0.0.1:${port}/api/tools/projects/${projectId}/generate`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: `mr_session=${sessionToken}`,
        origin: `http://127.0.0.1:${port}`,
      },
      body: JSON.stringify(body),
    });
    const json = (await r.json().catch(() => ({}))) as Record<string, unknown>;
    return { status: r.status, body: json };
  }

  try {
    // Test 5, 8, 9, 12 image refs through handleProjectGenerate
    for (const count of [5, 8, 9, 12]) {
      const ac = new AbortController();
      const waiter = autoCompleteNextImageRelayMessage(ownerId, mgr.conversation_id, outGw, ac.signal);
      const resp = await invokeGenerateRoute({
        kind: "image",
        prompt: `Manual generate with ${count} refs`,
        count: 1,
        reference_file_paths: refs12.slice(0, count),
      });
      if (resp.status !== 200) {
        ac.abort();
        waiter.catch(() => {});
      }
      assert.equal(resp.status, 200, `count=${count} response=${JSON.stringify(resp.body)}`);
      const msg = await waiter;
      const dispatchedRefs = msg.params.reference_file_paths as string[];
      if (count <= 8) {
        assert.equal(dispatchedRefs.length, count);
      } else {
        assert.equal(dispatchedRefs.length, count === 9 ? 1 : 2);
        for (let i = 1; i <= count; i++) {
          assert.ok(String(msg.params.prompt).includes(`#${i}=ref-${i}.png`));
        }
      }
    }

    // Video > 5 refs on handleProjectGenerate still rejects with 400 too_many_references
    const vidFail = await invokeGenerateRoute({
      kind: "video",
      prompt: "Too many video refs",
      count: 1,
      duration_seconds: 5,
      reference_file_paths: refs12.slice(0, 6),
    });
    assert.equal(vidFail.status, 400);
    assert.equal(vidFail.body.error, "too_many_references");

    // Desk queue: enqueueDeskStudioJob + scheduleDeskStudioJob with 9 image refs
    db.prepare("UPDATE relay_tool_projects SET orchestrator = 'desk' WHERE id = ?").run(projectId);
    const deskAc = new AbortController();
    const deskWaiter = autoCompleteNextImageRelayMessage(ownerId, mgr.conversation_id, outGw, deskAc.signal);
    try {
      const queued = enqueueDeskStudioJob(projectId, ownerId, {
        scene_id: "S01",
        kind: "image",
        node_type: "start",
        count: 1,
        reference_asset_ids: deskAssetIds.slice(0, 9),
      });
      assert.ok(queued.jobId);
      startDeskStudioJobs();
      const deskMsg = await deskWaiter;
      assert.equal((deskMsg.params.reference_file_paths as string[]).length, 1);
      for (let i = 1; i <= 9; i++) {
        assert.ok(String(deskMsg.params.prompt).includes(`#${i}=ref-${i}.png`));
      }
    } catch (err) {
      deskAc.abort();
      deskWaiter.catch(() => {});
      throw err;
    }
  } finally {
    srv.closeAllConnections?.();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});

test("logGroupedProjectDispatch shows per-candidate varyShot prompts in 1 grouped message without duplicating rows", () => {
  const ownerId = randomUUID();
  const projectId = randomUUID();
  const muse1 = randomUUID();
  const muse2 = randomUUID();
  const now = new Date().toISOString();

  db.prepare(
    "INSERT INTO relay_muses (id, owner_id, name, recipient, token_hash, cap_chat, cap_image, cap_video) VALUES (?, ?, ?, ?, NULL, 1, 1, 1)",
  ).run(randomUUID(), ownerId, "AgentOne", muse1);
  db.prepare(
    "INSERT INTO relay_muses (id, owner_id, name, recipient, token_hash, cap_chat, cap_image, cap_video) VALUES (?, ?, ?, ?, NULL, 1, 1, 1)",
  ).run(randomUUID(), ownerId, "AgentTwo", muse2);
  db.prepare(
    `INSERT INTO relay_tool_projects (id, owner_id, tool_id, name, description, openai_agent_id, muse_recipients_json, state_json, orchestrator, created_at, updated_at)
     VALUES (?, ?, 'cinemaflow', 'VaryShot Chat Test', '', '', ?, '{"scenes":[]}', 'cinema_manager', ?, ?)`,
  ).run(projectId, ownerId, JSON.stringify([muse1, muse2]), now, now);

  const mgr = ensureCinemaManagerConversation(projectId, ownerId, false);
  const basePrompt = "Close-up portrait";
  const prompt1 = `${basePrompt} (shot angle variation 1)`;
  const prompt2 = `${basePrompt} (shot angle variation 2)`;

  logGroupedProjectDispatch({
    projectId,
    ownerId,
    manager: mgr,
    role: "owner",
    recipient: muse1,
    assigneeName: "AgentOne",
    assigneePrompt: prompt1,
    jobId: "job-1",
    context: {
      scope: "studio_dispatch",
      batchToken: "batch-vary",
      kind: "image",
      imageModel: false,
      targetLabel: "S01/startFrame",
      prompt: basePrompt,
      aspectRatio: "9:16",
      durationSeconds: null,
      videoMode: null,
      refs: [],
    },
  });

  logGroupedProjectDispatch({
    projectId,
    ownerId,
    manager: mgr,
    role: "owner",
    recipient: muse2,
    assigneeName: "AgentTwo",
    assigneePrompt: prompt2,
    jobId: "job-2",
    context: {
      scope: "studio_dispatch",
      batchToken: "batch-vary",
      kind: "image",
      imageModel: false,
      targetLabel: "S01/startFrame",
      prompt: basePrompt,
      aspectRatio: "9:16",
      durationSeconds: null,
      videoMode: null,
      refs: [],
    },
  });

  const rows = db
    .prepare("SELECT content FROM relay_openai_messages WHERE conversation_id = ? AND content LIKE 'Giao việc %'")
    .all(mgr.conversation_id) as Array<{ content: string }>;
  assert.equal(rows.length, 1);
  assert.ok(rows[0]!.content.startsWith("Giao việc S01/startFrame → @AgentOne, @AgentTwo"));
  assert.ok(rows[0]!.content.includes(`- @AgentOne: ${prompt1}`));
  assert.ok(rows[0]!.content.includes(`- @AgentTwo: ${prompt2}`));
});

test("asset edge projection renders asset->frame and asset->video edges and remaps cleanly on delete", () => {
  const assetToFrame = { id: "e1", from: "asset_0", to: "0:startFrame" };
  const assetToVideo = { id: "e2", from: "asset_0", to: "video_0" };
  const asset1ToFrame = { id: "e3", from: "asset_1", to: "0:startFrame" };

  assert.equal(isRenderableImageEdge(assetToFrame, { assetCount: 2, sceneCount: 1 }), true);
  assert.equal(isRenderableImageEdge(assetToFrame, { assetCount: 2, sceneCount: 1, isIngredients: true }), true);
  assert.equal(isRenderableImageEdge({ from: "asset_5", to: "0:startFrame" }, { assetCount: 2, sceneCount: 1 }), false);

  assert.equal(isRenderableVideoEdge(assetToVideo, { assetCount: 2, sceneCount: 1 }), true);
  assert.equal(isRenderableVideoEdge({ from: "asset_5", to: "video_0" }, { assetCount: 2, sceneCount: 1 }), false);

  const remapped = remapAssetKeysAfterDelete(0, [assetToFrame, asset1ToFrame], {
    asset_0: { x: 10, y: 20 },
    asset_1: { x: 30, y: 40 },
  });
  assert.deepEqual(remapped.edges, [{ id: "e3", from: "asset_0", to: "0:startFrame" }]);
  assert.deepEqual(remapped.nodePositions, { asset_0: { x: 30, y: 40 } });
});
