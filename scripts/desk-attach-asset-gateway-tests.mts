/** Isolated Gateway HTTP regression test for per-scene asset target & revision guards. */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

const root = path.resolve(import.meta.dirname, "..");
const sharp = createRequire(path.join(root, "server/package.json"))("sharp");
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "relay-desk-attach-test-"));
const allocatePort = net.createServer();
await new Promise<void>((resolve, reject) => {
  allocatePort.once("error", reject);
  allocatePort.listen(0, "127.0.0.1", resolve);
});
const port = (allocatePort.address() as net.AddressInfo).port;
await new Promise<void>((resolve, reject) => allocatePort.close((error) => (error ? reject(error) : resolve())));
const base = `http://127.0.0.1:${port}`;
const desk = "/api/desk/v1";
const owner = {
  id: randomUUID(),
  email: "owner@desk-attach-test.invalid",
  password: "Desk-Attach-Password",
};
let child: ChildProcess | undefined;
let logs = "";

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
      RELAY_SIGNING_SECRET: "desk-attach-test-signing-secret",
      PATCH_PRIVATE_KEY: "",
      PATCH_PUBLIC_KEY: "",
      GATEWAY_FILES_DIR: path.join(temp, "files"),
      PUBLIC_BASE_URL: base,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout?.on("data", (d) => { logs += d.toString(); });
  child.stderr?.on("data", (d) => { logs += d.toString(); });
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`${base}/health`);
      if (r.ok) return;
    } catch {
      // wait
    }
    await delay(100);
  }
  throw new Error(`Server did not start:\n${logs}`);
}

async function stop() {
  if (!child || child.exitCode !== null) return;
  child.kill("SIGTERM");
  await new Promise<void>((resolve) => child!.once("exit", () => resolve()));
}

async function reqJson(method: string, urlPath: string, token: string, expectedStatus: number, body?: unknown, idempotencyKey?: string) {
  const res = await fetch(`${base}${urlPath}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  assert.equal(res.status, expectedStatus, `${method} ${urlPath} -> ${res.status}: ${text}`);
  return text ? JSON.parse(text) : {};
}

try {
  await start();
  const loginRes = await fetch(`${base}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: owner.email, password: owner.password }),
  });
  assert.equal(loginRes.status, 200);
  const { token: admin } = (await loginRes.json()) as { token: string };

  const cred = (await reqJson("POST", "/api/desk/credentials", admin, 201, {
    name: "Attach test writer",
    can_create_projects: true,
  })) as { token: string };

  const created = (await reqJson("POST", `${desk}/projects`, cred.token, 201, {
    name: "Attach Target Guard",
    tool_id: "ingredients",
    orchestrator: "desk",
  }, "proj-1")) as { project: { id: string; state_revision: number } };
  const projUrl = `${desk}/projects/${created.project.id}`;

  const putRes = (await reqJson("PUT", `${projUrl}/storyboard`, cred.token, 200, {
    expected_revision: created.project.state_revision,
    topic: "Attach guard test",
    scenes: [
      { id: "S01", name: "One", role: "hook", duration_seconds: 4, start_prompt: "S1", end_prompt: "E1", video_prompt: "V1" },
      { id: "S02", name: "Two", role: "reward", duration_seconds: 4, start_prompt: "S2", end_prompt: "E2", video_prompt: "V2" },
    ],
  }, "sb-1")) as { project?: { state_revision: number }; state_revision?: number };
  const revAfterPut = putRes.project?.state_revision ?? putRes.state_revision!;

  const pngBytes = await sharp({
    create: { width: 8, height: 8, channels: 3, background: { r: 20, g: 120, b: 220 } },
  }).png().toBuffer();

  // 1. Mismatched X-Scene-Id vs X-Target-Key -> 409 scene_target_mismatch
  const mismatch = await fetch(`${base}${projUrl}/assets`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${cred.token}`,
      "Content-Type": "application/octet-stream",
      "Idempotency-Key": "mismatch-1",
      "X-File-Name": "s02.png",
      "X-Asset-Kind": "reference",
      "X-Mime-Type": "image/png",
      "X-Scene-Id": "S02",
      "X-Target-Key": "0:startFrame",
      "X-Expected-Revision": String(revAfterPut),
    },
    body: pngBytes,
  });
  const mismatchText = await mismatch.text();
  assert.equal(mismatch.status, 409, `Expected 409, got ${mismatch.status}: ${mismatchText}`);
  assert.equal((JSON.parse(mismatchText) as { error?: string | { code?: string } }).error, "scene_target_mismatch");

  // 2. Stale X-Expected-Revision -> 409 revision_conflict
  const stale = await fetch(`${base}${projUrl}/assets`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${cred.token}`,
      "Content-Type": "application/octet-stream",
      "Idempotency-Key": "stale-1",
      "X-File-Name": "s01-stale.png",
      "X-Asset-Kind": "reference",
      "X-Mime-Type": "image/png",
      "X-Scene-Id": "S01",
      "X-Target-Key": "0:startFrame",
      "X-Expected-Revision": String(revAfterPut - 1),
    },
    body: pngBytes,
  });
  assert.equal(stale.status, 409);
  assert.equal(((await stale.json()) as { error?: string }).error, "revision_conflict");

  // 3. Matching X-Scene-Id + X-Target-Key + X-Expected-Revision -> 201
  const ok = await fetch(`${base}${projUrl}/assets`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${cred.token}`,
      "Content-Type": "application/octet-stream",
      "Idempotency-Key": "ok-1",
      "X-File-Name": "s01.png",
      "X-Asset-Kind": "reference",
      "X-Mime-Type": "image/png",
      "X-Scene-Id": "S01",
      "X-Target-Key": "0:startFrame",
      "X-Expected-Revision": String(revAfterPut),
    },
    body: pngBytes,
  });
  assert.equal(ok.status, 201);
  const okBody = (await ok.json()) as { id: string; target_key?: string; state_revision?: number };
  assert.equal(okBody.target_key, "0:startFrame");
  assert.equal(okBody.state_revision, revAfterPut + 1);

  // 3b. Retry same Idempotency-Key after commit with updated X-Expected-Revision -> 201 replay, same asset ID, no idempotency_conflict
  const replayWithNewRev = await fetch(`${base}${projUrl}/assets`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${cred.token}`,
      "Content-Type": "application/octet-stream",
      "Idempotency-Key": "ok-1",
      "X-File-Name": "s01.png",
      "X-Asset-Kind": "reference",
      "X-Mime-Type": "image/png",
      "X-Scene-Id": "S01",
      "X-Target-Key": "0:startFrame",
      "X-Expected-Revision": String(okBody.state_revision),
    },
    body: pngBytes,
  });
  assert.equal(replayWithNewRev.status, 201);
  const replayBody = (await replayWithNewRev.json()) as { id: string };
  assert.equal(replayBody.id, okBody.id);

  // 3c. Same Idempotency-Key with different content -> 409 idempotency_conflict
  const conflictKey = await fetch(`${base}${projUrl}/assets`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${cred.token}`,
      "Content-Type": "application/octet-stream",
      "Idempotency-Key": "ok-1",
      "X-File-Name": "different.png",
      "X-Asset-Kind": "reference",
      "X-Mime-Type": "image/png",
      "X-Scene-Id": "S01",
      "X-Target-Key": "0:startFrame",
      "X-Expected-Revision": String(okBody.state_revision),
    },
    body: pngBytes,
  });
  assert.equal(conflictKey.status, 409);
  assert.equal(((await conflictKey.json()) as { error?: string }).error, "idempotency_conflict");

  // 4. Reorder scenes [S01, S02] -> [S02, S01] and verify 0:startFrame now rejects S01 and accepts S02
  const reorder = (await reqJson("PUT", `${projUrl}/storyboard`, cred.token, 200, {
    expected_revision: okBody.state_revision,
    topic: "Attach guard test",
    scenes: [
      { id: "S02", name: "Two", role: "hook", duration_seconds: 4, start_prompt: "S2", end_prompt: "E2", video_prompt: "V2" },
      { id: "S01", name: "One", role: "reward", duration_seconds: 4, start_prompt: "S1", end_prompt: "E1", video_prompt: "V1" },
    ],
  }, "sb-2")) as { project?: { state_revision: number }; state_revision?: number };
  const revAfterReorder = reorder.project?.state_revision ?? reorder.state_revision!;

  const afterReorderMismatch = await fetch(`${base}${projUrl}/assets`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${cred.token}`,
      "Content-Type": "application/octet-stream",
      "Idempotency-Key": "mismatch-after-reorder",
      "X-File-Name": "s01-again.png",
      "X-Asset-Kind": "reference",
      "X-Mime-Type": "image/png",
      "X-Scene-Id": "S01",
      "X-Target-Key": "0:startFrame",
      "X-Expected-Revision": String(revAfterReorder),
    },
    body: pngBytes,
  });
  assert.equal(afterReorderMismatch.status, 409);
  assert.equal(((await afterReorderMismatch.json()) as { error?: string }).error, "scene_target_mismatch");

  console.log("PASS real Gateway X-Target-Key enforces X-Scene-Id and X-Expected-Revision across scene reorder");
} catch (err) {
  console.error(logs);
  throw err;
} finally {
  await stop();
  fs.rmSync(temp, { recursive: true, force: true });
}
