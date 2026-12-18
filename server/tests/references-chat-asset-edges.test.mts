import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import sharp from "sharp";

const tempDir = mkdtempSync(path.join(tmpdir(), "muse-relay-refs-chat-edges-"));
process.env.RELAY_DB_PATH = path.join(tempDir, "test.db");
process.env.RELAY_FILES_DIR = path.join(tempDir, "files");

const { db } = await import("../src/db.js");
const { saveGatewayFile, getGatewayFileForOwner, resolveSafeDiskPath } = await import("../src/files.js");
const { prepareMuseImageReferences } = await import("../src/referenceContactSheet.js");
const { validateParams, parseReferenceFilePathsByRecipient } = await import("../src/relay/validation.js");
const { ensureCinemaManagerConversation, logGroupedProjectDispatch } = await import("../src/cinemaManager.js");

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

test("prepareMuseImageReferences handles 0/1/8 directly and composites >8 images into labeled contact sheet(s)", async () => {
  const ownerId = randomUUID();
  const refs12: string[] = [];
  for (let i = 1; i <= 12; i++) {
    refs12.push(await createSampleImageGwPath(ownerId, i));
  }

  // 0 images
  const res0 = await prepareMuseImageReferences({ ownerId, refs: [], prompt: "Base prompt" });
  assert.equal(res0.refs.length, 0);
  assert.equal(res0.contactSheetsCreated, 0);
  assert.equal(res0.prompt, "Base prompt");

  // 1 image
  const res1 = await prepareMuseImageReferences({ ownerId, refs: refs12.slice(0, 1), prompt: "Base prompt" });
  assert.equal(res1.refs.length, 1);
  assert.equal(res1.contactSheetsCreated, 0);

  // 8 images (passes directly and passes relay validation)
  const res8 = await prepareMuseImageReferences({ ownerId, refs: refs12.slice(0, 8), prompt: "Base prompt" });
  assert.equal(res8.refs.length, 8);
  assert.equal(res8.contactSheetsCreated, 0);
  const validated8 = validateParams("image", { prompt: res8.prompt, reference_file_paths: res8.refs });
  assert.equal((validated8.params.reference_file_paths as string[]).length, 8);

  // 9 images -> 1 contact sheet (3x3), all 9 mapped in prompt
  const res9 = await prepareMuseImageReferences({ ownerId, refs: refs12.slice(0, 9), prompt: "Draw scene" });
  assert.equal(res9.contactSheetsCreated, 1);
  assert.equal(res9.refs.length, 1);
  for (let i = 1; i <= 9; i++) {
    assert.ok(res9.prompt.includes(`#${i}=ref-${i}.png`), `mapping must include #${i}`);
  }
  const sheetRec = getGatewayFileForOwner(res9.refs[0]!, ownerId);
  assert.ok(sheetRec);
  const sheetMeta = await sharp(resolveSafeDiskPath(sheetRec.disk_path)!).metadata();
  assert.ok((sheetMeta.width ?? 0) > 400 && (sheetMeta.height ?? 0) > 400);

  // 12 images -> 2 contact sheets (9 + 3), all 12 mapped in order, accepted by relay validator
  const res12 = await prepareMuseImageReferences({ ownerId, refs: refs12, prompt: "Draw 12 refs" });
  assert.equal(res12.contactSheetsCreated, 2);
  assert.equal(res12.refs.length, 2);
  for (let i = 1; i <= 12; i++) {
    assert.ok(res12.prompt.includes(`#${i}=ref-${i}.png`), `mapping must include #${i}`);
  }
  const validated12 = validateParams("image", { prompt: res12.prompt, reference_file_paths: res12.refs });
  assert.equal((validated12.params.reference_file_paths as string[]).length, 2);

  // Missing source image fails closed instead of silently dropping
  await assert.rejects(
    () =>
      prepareMuseImageReferences({
        ownerId,
        refs: [...refs12.slice(0, 8), `gw://${randomUUID()}/missing.png`],
        prompt: "Should fail",
      }),
    /contact_sheet_source_missing/,
  );

  // Video validation limits remain unchanged (frames <= 2, ingredients <= 5)
  assert.throws(
    () => validateParams("video", { prompt: "v", video_mode: "frames", reference_file_paths: refs12.slice(0, 3) }),
    /at most 2 paths/,
  );
  assert.throws(
    () => validateParams("video", { prompt: "v", video_mode: "ingredients", reference_file_paths: refs12.slice(0, 6) }),
    /at most 5 paths/,
  );

  // Per-recipient chat attachment map supports up to 8 paths
  const recKey = randomUUID();
  const map8 = parseReferenceFilePathsByRecipient({ [recKey]: refs12.slice(0, 8) });
  assert.equal(map8?.[recKey]?.length, 8);
});

test("logGroupedProjectDispatch includes actual dispatched prompt in project chat without duplicating rows", () => {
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
     VALUES (?, ?, 'cinemaflow', 'Prompt Chat Test', '', '', ?, '{"scenes":[]}', 'cinema_manager', ?, ?)`,
  ).run(projectId, ownerId, JSON.stringify([muse1, muse2]), now, now);

  const mgr = ensureCinemaManagerConversation(projectId, ownerId, false);
  const actualPrompt = "Close-up cinematic portrait in warm tungsten studio lighting";

  logGroupedProjectDispatch({
    projectId,
    ownerId,
    manager: mgr,
    role: "owner",
    recipient: muse1,
    assigneeName: "AgentOne",
    jobId: "job-1",
    context: {
      scope: "studio_dispatch",
      batchToken: "batch-1",
      kind: "image",
      imageModel: false,
      targetLabel: "S01/startFrame",
      prompt: actualPrompt,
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
    jobId: "job-2",
    context: {
      scope: "studio_dispatch",
      batchToken: "batch-1",
      kind: "image",
      imageModel: false,
      targetLabel: "S01/startFrame",
      prompt: actualPrompt,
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
  assert.ok(rows[0]!.content.includes(`Prompt: ${actualPrompt}`));
});
