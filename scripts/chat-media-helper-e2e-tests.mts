import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import http, { IncomingMessage, ServerResponse } from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { Duplex } from "node:stream";
import test from "node:test";

const require = createRequire(path.resolve(import.meta.dirname, "../server/package.json"));
const express = require("express") as typeof import("express");

// Cross-repo E2E suite requiring the muse-relay-helper repo (`relay.py`).
// Fails explicitly when missing (never silently skipped).
const helperRoot = process.env.MUSE_RELAY_HELPER_DIR?.trim()
  ? path.resolve(process.env.MUSE_RELAY_HELPER_DIR.trim())
  : path.resolve(import.meta.dirname, "../../muse-relay-helper");
const helperRelayPy = path.join(helperRoot, "relay.py");
const helperStateJson = path.join(helperRoot, "config", "state.json");

assert.ok(
  fs.existsSync(helperRelayPy) && fs.existsSync(helperStateJson),
  `Cross-repo E2E requires muse-relay-helper (relay.py + config/state.json). Not found at: ${helperRoot}. ` +
    `Set MUSE_RELAY_HELPER_DIR=/path/to/muse-relay-helper and retry.`,
);

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-chat-helper-e2e-"));
process.env.RELAY_DB_PATH = path.join(tmpDir, "test-relay.db");
process.env.RELAY_SIGNING_SECRET = "chat-helper-e2e-test-secret";
process.env.RELAY_OWNER_ID = "";
process.env.FREEZE_SUBMIT = "false";

const { db, initSchema } = await import("../server/src/db.js");
const { sha256Hex } = await import("../server/src/relay/crypto.js");
const { mountRelayRoutes } = await import("../server/src/relay/routes.js");
const { mountOwnerApi } = await import("../server/src/ownerApi.js");
const { mountGateway } = await import("../server/src/gateway.js");
const {
  claimMessage,
  submitRelayMessageSync,
  sweepExpiredLeases,
} = await import("../server/src/relay/queue.js");
import type { ResolvedMuse } from "../server/src/relay/queue.js";

initSchema(db);

const app = express();
mountGateway(app);
mountRelayRoutes(app);
mountOwnerApi(app);

async function dispatchHttp(
  urlPath: string,
  options: {
    method?: string;
    headers?: Record<string, string>;
    body?: string | Buffer;
  } = {},
): Promise<{ status: number; rawBody: string }> {
  const chunks: Buffer[] = [];
  const reqSocket = new Duplex({ read() {}, write(_c, _e, cb) { cb(); } });
  const resSocket = new Duplex({
    read() {},
    write(chunk, _encoding, callback) {
      chunks.push(Buffer.from(chunk));
      callback();
    },
  });
  const req = new IncomingMessage(reqSocket as any);
  req.method = options.method ?? "GET";
  req.url = urlPath;
  req.headers = { host: "helper-test.local" };
  for (const [k, v] of Object.entries(options.headers ?? {})) {
    req.headers[k.toLowerCase()] = v;
  }
  const bodyBuf =
    options.body === undefined
      ? undefined
      : Buffer.isBuffer(options.body)
        ? options.body
        : Buffer.from(options.body, "utf8");
  if (bodyBuf !== undefined) {
    req.headers["content-length"] = String(bodyBuf.length);
  }
  const res = new ServerResponse(req);
  res.assignSocket(resSocket as any);
  await new Promise<void>((resolve, reject) => {
    res.once("finish", resolve);
    res.once("error", reject);
    app.handle(req, res);
    setImmediate(() => {
      if (bodyBuf !== undefined) req.push(bodyBuf);
      req.push(null);
    });
  });
  const raw = Buffer.concat(chunks).toString("utf8");
  reqSocket.destroy();
  resSocket.destroy();
  const sepIdx = raw.indexOf("\r\n\r\n");
  return {
    status: res.statusCode,
    rawBody: sepIdx >= 0 ? raw.slice(sepIdx + 4) : "",
  };
}

test.after(() => {
  try {
    db.close();
  } catch {
    // ignore
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function createUser() {
  const userId = randomUUID();
  const now = new Date().toISOString();
  db.prepare(
    "INSERT INTO owner_users (id, email, password_hash, role, created_at) VALUES (?, ?, 'hash', 'admin', ?)",
  ).run(userId, `${userId}@test.local`, now);
  return userId;
}

function createMuse(ownerId: string, name: string): { muse: ResolvedMuse; token: string } {
  const id = randomUUID();
  const recipient = randomUUID();
  const token = `tok-${randomBytes(16).toString("hex")}`;
  db.prepare(
    `INSERT INTO relay_muses
       (id, owner_id, recipient, name, token_hash, cap_chat, cap_image, cap_video, setup_done)
     VALUES (?, ?, ?, ?, ?, 1, 1, 1, 1)`,
  ).run(id, ownerId, recipient, name, sha256Hex(token));
  return {
    token,
    muse: {
      id,
      ownerId,
      recipient,
      name,
      setupDone: true,
      lastClaimAt: new Date().toISOString(),
      relayVersion: null,
      patchSeq: null,
    },
  };
}

function getMuseCounters(recipient: string) {
  return db
    .prepare(
      `SELECT gen_image_count, gen_video_count, gen_counter_epoch
       FROM relay_muses WHERE LOWER(recipient) = ?`,
    )
    .get(recipient.toLowerCase()) as {
    gen_image_count: number;
    gen_video_count: number;
    gen_counter_epoch: number;
  };
}

function getAttempts(messageId: string, claimId?: string) {
  if (claimId) {
    return db
      .prepare(
        `SELECT message_id, claim_id, media_type, counter_epoch, counted, outcome
         FROM relay_agent_generation_attempts
         WHERE message_id = ? AND claim_id = ?
         ORDER BY media_type ASC`,
      )
      .all(messageId, claimId) as Array<Record<string, any>>;
  }
  return db
    .prepare(
      `SELECT message_id, claim_id, media_type, counter_epoch, counted, outcome
       FROM relay_agent_generation_attempts
       WHERE message_id = ?
       ORDER BY media_type ASC`,
    )
    .all(messageId) as Array<Record<string, any>>;
}

test("Cross-repo E2E: real relay.py -> report_progress -> generation -> upload/submit, timeout, preview.webp, and retry claim isolation", async () => {
  const userId = createUser();
  const { muse, token } = createMuse(userId, "RealHelperE2EMuse");

  // Pre-seed initial /usage as done so helper claim-save picks owner work cleanly
  db.prepare(
    `INSERT INTO relay_messages (id, owner_id, recipient, action, params, status, completed_at, nonce, expires_at, expires_at_unix, signature)
     VALUES (?, ?, ?, 'command', '{"command":"usage","prompt":"/usage"}', 'done', ?, ?, ?, ?, 'sig')`,
  ).run(randomUUID(), userId, muse.recipient, new Date().toISOString(), randomUUID(), new Date().toISOString(), Math.floor(Date.now() / 1000) + 60);

  let liveServer: http.Server | null = null;
  let livePort = 0;
  try {
    liveServer = http.createServer(app);
    await new Promise<void>((resolve, reject) => {
      liveServer!.once("error", reject);
      liveServer!.listen(0, "127.0.0.1", resolve);
    });
    livePort = (liveServer.address() as { port: number }).port;
  } catch (err: any) {
    liveServer = null;
    if (err?.code !== "EPERM" && err?.code !== "EACCES") throw err;
  }

  const helperTmp = fs.mkdtempSync(path.join(tmpDir, "helper-e2e-"));
  const credDir = path.join(helperTmp, "cred");
  const shimDir = path.join(helperTmp, "shim");
  const relayDir = path.join(helperTmp, "relay");
  fs.mkdirSync(credDir, { recursive: true });
  fs.mkdirSync(shimDir, { recursive: true });
  fs.mkdirSync(path.join(relayDir, "config"), { recursive: true });
  fs.copyFileSync(helperStateJson, path.join(relayDir, "config", "state.json"));

  fs.writeFileSync(
    path.join(credDir, "dynamic_credentials.py"),
    `import json, os\n` +
      `def add_surrogate_to_request(req, cid, allowed_hosts=None):\n` +
      `    req.add_header("x-relay-token", os.environ["TEST_RELAY_TOKEN"])\n` +
      `    return req\n` +
      `def read_json_response(resp):\n` +
      `    return json.loads(resp.read().decode("utf-8"))\n`,
  );

  fs.writeFileSync(
    path.join(shimDir, "sitecustomize.py"),
    `import base64, io, json, os, urllib.error, urllib.request\n` +
      `_orig_open = urllib.request.OpenerDirector.open\n` +
      `class _PipeResp:\n` +
      `    def __init__(self, status, body_bytes):\n` +
      `        self.status = status\n` +
      `        self._buf = io.BytesIO(body_bytes)\n` +
      `    def read(self, n=-1):\n` +
      `        return self._buf.read(n)\n` +
      `    def __enter__(self):\n` +
      `        return self\n` +
      `    def __exit__(self, *args):\n` +
      `        return False\n` +
      `def _patched_open(self, fullurl, data=None, timeout=None):\n` +
      `    url = fullurl.full_url if hasattr(fullurl, "full_url") else str(fullurl)\n` +
      `    if url.startswith("https://helper-test.local"):\n` +
      `        port = os.environ.get("TEST_LIVE_PORT")\n` +
      `        req = fullurl if hasattr(fullurl, "full_url") else urllib.request.Request(fullurl, data=data)\n` +
      `        if port:\n` +
      `            new_url = url.replace("https://helper-test.local", f"http://127.0.0.1:{port}", 1)\n` +
      `            new_req = urllib.request.Request(new_url, data=req.data if req.data is not None else data, headers=dict(req.header_items()), method=req.get_method())\n` +
      `            return _orig_open(self, new_req, timeout=timeout)\n` +
      `        path_part = url[len("https://helper-test.local"):] or "/"\n` +
      `        headers = {k.lower(): v for k, v in req.header_items()}\n` +
      `        raw_data = req.data if req.data is not None else data\n` +
      `        body_b64 = base64.b64encode(raw_data).decode("ascii") if raw_data is not None else None\n` +
      `        frame = json.dumps({"method": req.get_method(), "url": path_part, "headers": headers, "body_b64": body_b64}) + "\\n"\n` +
      `        os.write(3, frame.encode("utf-8"))\n` +
      `        chunks = []\n` +
      `        while True:\n` +
      `            ch = os.read(4, 1)\n` +
      `            if not ch or ch == b"\\n":\n` +
      `                break\n` +
      `            chunks.append(ch)\n` +
      `        resp = json.loads(b"".join(chunks).decode("utf-8"))\n` +
      `        st = int(resp["status"])\n` +
      `        raw = resp.get("body", "").encode("utf-8")\n` +
      `        if st >= 400:\n` +
      `            raise urllib.error.HTTPError(url, st, "ERR", {}, io.BytesIO(raw))\n` +
      `        return _PipeResp(st, raw)\n` +
      `    return _orig_open(self, fullurl, data=data, timeout=timeout)\n` +
      `urllib.request.OpenerDirector.open = _patched_open\n`,
  );

  const runHelper = async (args: string[]): Promise<{ code: number; stdout: string; stderr: string }> => {
    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: helperTmp,
      PYTHONPATH: shimDir,
      RELAY_CREDENTIALS_BIN_DIR: credDir,
      RELAY_DIR: relayDir,
      RELAY_HOST: "helper-test.local",
      RELAY_RECIPIENT_ID: muse.recipient,
      RELAY_WORKER_CHAT_ID: "wc-helper-e2e",
      TEST_RELAY_TOKEN: token,
      ...(livePort > 0 ? { TEST_LIVE_PORT: String(livePort) } : {}),
    };
    return await new Promise((resolve, reject) => {
      const stdio: any = livePort > 0 ? ["ignore", "pipe", "pipe"] : ["ignore", "pipe", "pipe", "pipe", "pipe"];
      const child = spawn("python3", [helperRelayPy, ...args], { env: childEnv, stdio });
      let out = "";
      let err = "";
      child.stdout?.on("data", (d) => { out += d.toString(); });
      child.stderr?.on("data", (d) => { err += d.toString(); });
      if (livePort === 0) {
        const reqPipe = child.stdio[3] as NodeJS.ReadableStream;
        const resPipe = child.stdio[4] as NodeJS.WritableStream;
        let buf = "";
        reqPipe.on("data", async (chunk: Buffer) => {
          buf += chunk.toString("utf8");
          let idx: number;
          while ((idx = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, idx);
            buf = buf.slice(idx + 1);
            if (!line.trim()) continue;
            const reqObj = JSON.parse(line) as { method: string; url: string; headers: Record<string, string>; body_b64: string | null };
            const bodyBuf = reqObj.body_b64 ? Buffer.from(reqObj.body_b64, "base64") : undefined;
            const resp = await dispatchHttp(reqObj.url, { method: reqObj.method, headers: reqObj.headers, body: bodyBuf });
            resPipe.write(JSON.stringify({ status: resp.status, body: resp.rawBody }) + "\n");
          }
        });
      }
      child.once("error", reject);
      child.once("close", (code) => resolve({ code: code ?? 1, stdout: out, stderr: err }));
    });
  };

  try {
    const runnerId = randomUUID();
    assert.equal((await runHelper(["runner-status", "--action", "create", "--runner-id", runnerId])).code, 0);

    // 1. Chat image generation -> upload -> submit done => +1 image
    const msgImgId = submitRelayMessageSync(userId, {
      recipient: muse.recipient,
      action: "chat",
      params: { prompt: "Tao poster qua chat" },
    }).body.message_id as string;
    assert.equal((await runHelper(["claim-save"])).code, 0);
    assert.equal((await runHelper(["collect", "--runner-id", runnerId])).code, 0);
    const rProd = await runHelper(["production-update", "--message-id", msgImgId, "--stage", "generating", "--media-types", "image"]);
    assert.equal(rProd.code, 0, rProd.stderr);
    assert.equal(JSON.parse(rProd.stdout).progress_report?.ok, true);

    const pngPath = path.join(helperTmp, "poster.png");
    fs.writeFileSync(pngPath, Buffer.from(`real-helper-png-${randomUUID()}`));
    const metaImg = JSON.parse(fs.readFileSync(path.join(relayDir, "inbox", "2_processing", `${msgImgId}.meta.json`), "utf8"));
    const rUp = await runHelper(["upload-file", "--file", pngPath, "--message-id", msgImgId, "--claim-id", metaImg.claim_id, "--mime-type", "image/png"]);
    assert.equal(rUp.code, 0, rUp.stderr);
    const gwPath = JSON.parse(rUp.stdout).gw_path as string;
    assert.equal(
      (await runHelper(["submit-result", "--message-id", msgImgId, "--claim-id", metaImg.claim_id, "--status", "done", "--text", "Done!", "--file-path", gwPath, "--runner-id", runnerId])).code,
      0,
    );
    assert.equal(getMuseCounters(muse.recipient).gen_image_count, 1);

    // 2. Preview .webp without --media-types => 0 extra images
    const msgPrevId = submitRelayMessageSync(userId, {
      recipient: muse.recipient,
      action: "chat",
      params: { prompt: "Chi dung preview webp" },
    }).body.message_id as string;
    assert.equal((await runHelper(["claim-save"])).code, 0);
    assert.equal((await runHelper(["collect", "--runner-id", runnerId])).code, 0);
    assert.equal((await runHelper(["production-update", "--message-id", msgPrevId, "--stage", "generating"])).code, 0);
    const webpPath = path.join(helperTmp, "preview.webp");
    fs.writeFileSync(webpPath, Buffer.from(`webp-${randomUUID()}`));
    const metaPrev = JSON.parse(fs.readFileSync(path.join(relayDir, "inbox", "2_processing", `${msgPrevId}.meta.json`), "utf8"));
    const gwPrev = JSON.parse(
      (await runHelper(["upload-file", "--file", webpPath, "--message-id", msgPrevId, "--claim-id", metaPrev.claim_id, "--mime-type", "image/webp"])).stdout,
    ).gw_path as string;
    assert.equal(
      (await runHelper(["submit-result", "--message-id", msgPrevId, "--claim-id", metaPrev.claim_id, "--status", "done", "--text", "Preview", "--file-path", gwPrev, "--runner-id", runnerId])).code,
      0,
    );
    assert.equal(getMuseCounters(muse.recipient).gen_image_count, 1);
    assert.equal(getMuseCounters(muse.recipient).gen_video_count, 0);

    // 3. Dual media_types=image,video + pre-upload timeout => +1 image, +1 video (now 2 img, 1 vid)
    // Followed by 4. Retry on new claim_2: watcher-tick MUST NOT leak claim_1's old media_types!
    const msgRetryId = submitRelayMessageSync(userId, {
      recipient: muse.recipient,
      action: "chat",
      params: { prompt: "Claim 1 image+video timeout, claim 2 chi tao video" },
    }).body.message_id as string;
    assert.equal((await runHelper(["claim-save"])).code, 0);
    assert.equal((await runHelper(["collect", "--runner-id", runnerId])).code, 0);
    const meta1Path = path.join(relayDir, "inbox", "2_processing", `${msgRetryId}.meta.json`);
    const claim1Id = JSON.parse(fs.readFileSync(meta1Path, "utf8")).claim_id as string;
    const rDual = await runHelper(["production-update", "--message-id", msgRetryId, "--stage", "generating", "--media-types", "image,video"]);
    assert.equal(rDual.code, 0, rDual.stderr);
    assert.equal(JSON.parse(rDual.stdout).progress_report?.ok, true);

    db.prepare("UPDATE relay_claim_progress SET at = ? WHERE message_id = ?").run(
      new Date(Date.now() - 400_000).toISOString(),
      msgRetryId,
    );
    sweepExpiredLeases();
    assert.equal(getMuseCounters(muse.recipient).gen_image_count, 2);
    assert.equal(getMuseCounters(muse.recipient).gen_video_count, 1);

    // Reclaim on server -> gets a brand new claim_2; simulate sidecar updated to claim_2 with old production still on disk
    const reclaim2 = claimMessage(muse, { relayVersion: "2.0.5", patchSeq: 9 }).message as any;
    assert.equal(reclaim2.id, msgRetryId);
    assert.notEqual(reclaim2.claim_id, claim1Id);

    const oldMeta = JSON.parse(fs.readFileSync(meta1Path, "utf8"));
    oldMeta.claim_id = reclaim2.claim_id;
    fs.writeFileSync(meta1Path, JSON.stringify(oldMeta, null, 2));

    // Watcher tick BEFORE claim_2 starts generation: MUST NOT carry claim_1's stale image+video media_types!
    assert.equal((await runHelper(["runner-status", "--action", "set", "--runner-id", runnerId, "--state", "processing", "--processing", msgRetryId])).code, 0);
    const rTick = await runHelper(["watcher-tick"]);
    assert.equal(rTick.code, 0, rTick.stderr);
    const tickJson = JSON.parse(rTick.stdout);
    assert.equal(tickJson.reported?.[0]?.media_types ?? null, null);
    assert.deepEqual(getAttempts(msgRetryId, reclaim2.claim_id), []);

    // Now claim_2 genuinely starts ONLY video generation -> records ONLY video for claim_2
    const rRetryVid = await runHelper(["production-update", "--message-id", msgRetryId, "--stage", "generating", "--media-types", "video"]);
    assert.equal(rRetryVid.code, 0, rRetryVid.stderr);
    const retryVidJson = JSON.parse(rRetryVid.stdout);
    assert.deepEqual(retryVidJson.production.media_types, ["video"]);
    assert.equal(retryVidJson.production.media_types_claim_id, reclaim2.claim_id);

    const retryMp4 = path.join(helperTmp, "retry.mp4");
    fs.writeFileSync(retryMp4, Buffer.from(`mp4-${randomUUID()}`));
    const gwRetry = JSON.parse(
      (await runHelper(["upload-file", "--file", retryMp4, "--message-id", msgRetryId, "--claim-id", reclaim2.claim_id, "--mime-type", "video/mp4"])).stdout,
    ).gw_path as string;
    assert.equal(
      (await runHelper(["submit-result", "--message-id", msgRetryId, "--claim-id", reclaim2.claim_id, "--status", "done", "--text", "Retry video done", "--file-path", gwRetry, "--runner-id", runnerId])).code,
      0,
    );

    assert.equal(getMuseCounters(muse.recipient).gen_image_count, 2);
    assert.equal(getMuseCounters(muse.recipient).gen_video_count, 2);
  } finally {
    if (liveServer) {
      await new Promise<void>((resolve) => liveServer!.close(() => resolve()));
    }
  }
});
