import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import express from "express";
import sharp from "sharp";
import { previewKindOf } from "../../dashboard/src/components/chat/previewKind.ts";
import { resourceKind, resourceLabel } from "../../dashboard/src/lib/resources.ts";

test("extensionless resource paths resolve kind, label, and previewKind from mimeType", () => {
  const legacyPath = "gw://3686622d-04a2-4917-9a83-a7112e9fc2a1/99c43d0b-6fb0-4229-b600-007c829a567b";
  assert.equal(resourceKind(legacyPath), "other");
  assert.equal(previewKindOf(legacyPath), "binary");

  assert.equal(resourceKind(legacyPath, "image/webp"), "image");
  assert.equal(resourceLabel(legacyPath, "vi", "image/webp"), "Ảnh");
  assert.equal(previewKindOf(legacyPath, "image/webp"), "image");

  assert.equal(resourceKind(legacyPath, "video/mp4"), "video");
  assert.equal(previewKindOf(legacyPath, "video/mp4"), "video");

  assert.equal(resourceKind(legacyPath, "application/pdf"), "document");
  assert.equal(previewKindOf(legacyPath, "application/pdf"), "pdf");
});

test("Studio S05 video dispatch uploads all 4 refs (2 extensionless node images + 2 char PNGs) and temp-link returns mime_type", async () => {
  const temp = mkdtempSync(join(tmpdir(), "m4a-s05-ref-"));
  const ownerId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const upstreamKey = "test-m4a-s05-key";
  const uploadedFileNames: string[] = [];
  const jobSubmissions: Array<{ kind: string; account: string; prompt: string; reference_ids?: string[] }> = [];
  const webpBytes = await sharp({ create: { width: 4, height: 4, channels: 3, background: "blue" } }).webp().toBuffer();
  const pngBytes = await sharp({ create: { width: 4, height: 4, channels: 3, background: "green" } }).png().toBuffer();
  const mp4Bytes = Buffer.from("ftypmp42test");

  const upstream = createServer(async (req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.headers.authorization !== `Bearer ${upstreamKey}`) {
      res.writeHead(401).end("{}");
      return;
    }
    if (req.url === "/v1/status") {
      res.end(JSON.stringify({
        service: "muse4ai", version: "4.0.0", key: { scope: "staff" },
        capabilities: { image_from_text: true, image_edit: true, video_from_text: true, video_from_image: true, chat: true },
        accounts: { items: [{ alias: "worker@example.test", group: "ready", quota: { weekly_used_percent: 10, stale: false, tier: "ok" } }] },
      }));
      return;
    }
    if (req.url === "/v1/accounts") {
      res.end(JSON.stringify({
        accounts: [{ id: "m4a-worker", alias: "worker@example.test", group: "ready", media_rotation: true, max_concurrent: 3 }],
      }));
      return;
    }
    if (req.url === "/v1/references" && req.method === "POST") {
      for await (const _chunk of req) { /* drain */ }
      const rawName = typeof req.headers["x-file-name"] === "string" ? decodeURIComponent(req.headers["x-file-name"]) : "";
      uploadedFileNames.push(rawName);
      res.end(JSON.stringify({ reference_id: `ref-${uploadedFileNames.length}` }));
      return;
    }
    if (req.url === "/v1/jobs" && req.method === "POST") {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const input = JSON.parse(Buffer.concat(chunks).toString()) as (typeof jobSubmissions)[number];
      jobSubmissions.push(input);
      res.end(JSON.stringify({
        jobs: [{
          id: "job-s05-video", kind: input.kind, account: input.account, status: "succeeded",
          conversation_id: "chat-s05",
          outputs: [{
            asset_id: "eefb3186-8c77-49bf-9619-4f3eaccd7667",
            available: true,
            filename: null,
            bytes: mp4Bytes.length,
            mime: "video/mp4",
          }],
          result: { text: "ok" },
        }],
      }));
      return;
    }
    if (req.url === "/v1/assets/eefb3186-8c77-49bf-9619-4f3eaccd7667/content") {
      res.setHeader("Content-Type", "video/mp4");
      res.end(mp4Bytes);
      return;
    }
    res.writeHead(404).end("{}");
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const upstreamAddress = upstream.address();
  assert.ok(upstreamAddress && typeof upstreamAddress !== "string");

  Object.assign(process.env, {
    RELAY_DB_PATH: join(temp, "relay.db"),
    RELAY_FILES_DIR: join(temp, "files"),
    RELAY_SIGNING_SECRET: "isolated-m4a-s05-test-secret",
    RELAY_OWNER_ID: ownerId,
    RELAY_ENABLE_LEGACY_HELPER: "false",
    OWNER_EMAIL: "s05@example.test",
    OWNER_PASSWORD: "test-password",
    OWNER_PASSWORD_HASH: "",
    MUSE4AI_API_KEY: upstreamKey,
    MUSE4AI_BASE_URL: `http://127.0.0.1:${upstreamAddress.port}`,
  });

  const { closeDb } = await import("../src/db.js");
  const { bootstrapOwnerUser, mountAuth, requireOwnerAuth } = await import("../src/auth.js");
  const { mountFiles, saveGatewayFile } = await import("../src/files.js");
  const { mountMuse4aiSettings } = await import("../src/muse4ai/settings.js");
  const { mountOwnerApi } = await import("../src/ownerApi.js");
  const { handleResourceTempLink } = await import("../src/resources.js");
  const { mountTools } = await import("../src/tools.js");

  await bootstrapOwnerUser();

  const nodeImg1 = saveGatewayFile({
    ownerId, uploaderKind: "api", filename: "99c43d0b-6fb0-4229-b600-007c829a567b", mimeType: "image/webp", buffer: webpBytes,
  });
  const nodeImg2 = saveGatewayFile({
    ownerId, uploaderKind: "api", filename: "627ef6bd-fe0e-41e3-a6d6-b06df22be0c9", mimeType: "image/webp", buffer: webpBytes.subarray(0),
  });
  // Ensure distinct sha256 for nodeImg2
  const webpBytes2 = await sharp({ create: { width: 5, height: 4, channels: 3, background: "red" } }).webp().toBuffer();
  const nodeImg2Distinct = saveGatewayFile({
    ownerId, uploaderKind: "api", filename: "627ef6bd-fe0e-41e3-a6d6-b06df22be0c9", mimeType: "image/webp", buffer: webpBytes2,
  });
  void nodeImg2;
  const charImg1 = saveGatewayFile({
    ownerId, uploaderKind: "owner", filename: "01_master_3q.png", mimeType: "image/png", buffer: pngBytes,
  });
  const pngBytes2 = await sharp({ create: { width: 5, height: 5, channels: 3, background: "yellow" } }).png().toBuffer();
  const charImg2 = saveGatewayFile({
    ownerId, uploaderKind: "owner", filename: "01_pose_a_dung_thang.png", mimeType: "image/png", buffer: pngBytes2,
  });

  const app = express();
  app.use(express.json());
  mountAuth(app);
  mountMuse4aiSettings(app);
  mountOwnerApi(app);
  mountFiles(app);
  app.post("/api/resources/temp-link", requireOwnerAuth, handleResourceTempLink);
  mountTools(app);

  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    const login = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "s05@example.test", password: "test-password" }),
    });
    assert.equal(login.status, 200);
    const { token } = await login.json() as { token: string };
    const authHeaders = { "Content-Type": "application/json", Authorization: `Bearer ${token}` };

    const created = await fetch(`${baseUrl}/api/tools/projects`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        tool_id: "ingredients",
        name: "S05 Test Project",
      }),
    });
    assert.equal(created.status, 201);
    const { project } = await created.json() as { project: { id: string } };

    const savedState = await fetch(`${baseUrl}/api/tools/projects/${project.id}`, {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({
        state: {
          version: 1,
          characters: [{
            id: "character_0",
            nameVi: "Eli",
            prompt: "Eli",
            images: [{ id: "c1", file_path: charImg1.gwPath }, { id: "c2", file_path: charImg2.gwPath }],
          }],
          characterEdges: [{ id: "ce-1", from: "character_0", to: "root" }],
          scenes: [{
            plan: { id: "S05" },
            startFrame: {
              selected: { file_path: nodeImg1.gwPath },
              selectedImages: [{ file_path: nodeImg1.gwPath }, { file_path: nodeImg2Distinct.gwPath }],
            },
            endFrame: { selected: null },
            video: {},
          }],
        },
      }),
    });
    assert.equal(savedState.status, 200);

    const gen = await fetch(`${baseUrl}/api/tools/projects/${project.id}/generate`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        kind: "video",
        prompt: "Eli inspects the bulb",
        count: 1,
        aspect_ratio: "9:16",
        duration_seconds: 4,
        reference_file_paths: [nodeImg1.gwPath, nodeImg2Distinct.gwPath],
        target: { scene_index: 0, node_type: "video" },
      }),
    });
    assert.equal(gen.status, 200);
    const genBody = await gen.json() as { results: Array<{ file_paths: string[] }> };
    assert.equal(genBody.results[0]?.file_paths[0]?.endsWith("/eefb3186-8c77-49bf-9619-4f3eaccd7667.mp4"), true);

    assert.deepEqual(uploadedFileNames, [
      "99c43d0b-6fb0-4229-b600-007c829a567b.webp",
      "627ef6bd-fe0e-41e3-a6d6-b06df22be0c9.webp",
      "01_master_3q.png",
      "01_pose_a_dung_thang.png",
    ]);
    assert.deepEqual(jobSubmissions[0]?.reference_ids, ["ref-1", "ref-2", "ref-3", "ref-4"]);

    const tempLink = await fetch(`${baseUrl}/api/resources/temp-link`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ path: nodeImg1.gwPath }),
    });
    assert.equal(tempLink.status, 200);
    const tempBody = await tempLink.json() as { link: string; mime_type: string; name: string };
    assert.equal(tempBody.mime_type, "image/webp");
    assert.equal(tempBody.name, "99c43d0b-6fb0-4229-b600-007c829a567b");

    const fileRes = await fetch(`${baseUrl}${tempBody.link}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(fileRes.status, 200, `Unexpected status ${fileRes.status} for ${tempBody.link}: ${await fileRes.clone().text()}`);
    assert.equal(fileRes.headers.get("content-type"), "image/webp");
    assert.deepEqual(Buffer.from(await fileRes.arrayBuffer()), webpBytes);

    const unauth = await fetch(`${baseUrl}/api/resources/temp-link`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: nodeImg1.gwPath }),
    });
    assert.equal(unauth.status, 401);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    closeDb();
    rmSync(temp, { recursive: true, force: true });
  }
});
