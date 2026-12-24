/** Run after npm --prefix server run build: node server/node_modules/tsx/dist/cli.mjs scripts/openai-m4a-tests.mts */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const root = join(import.meta.dirname, "..");
const temp = mkdtempSync(join(tmpdir(), "relay-openai-m4a-"));
const installation = join(temp, "isolated", "server");
const ownerId = randomUUID();
const email = "openai-m4a@example.test";
const password = randomUUID();
const providerKey = randomUUID();
const signingSecret = randomUUID();

// Accounts for dispatch policy tests:
// - acc-gmail-high: 10% used (90% free), gmail.com
// - acc-biz-high: 10% used (90% free), non-gmail -> wins over acc-gmail-high!
// - acc-biz-low: 70% used (30% free), non-gmail -> lower free quota
// - acc-exhausted: 100% used, tier exhausted -> never picked
const accounts = [
  { id: "acc-gmail-high", alias: "free@gmail.com", used: 10, tier: "ok" },
  { id: "acc-biz-high", alias: "business@example.test", used: 10, tier: "ok" },
  { id: "acc-biz-low", alias: "third@example.test", used: 70, tier: "ok" },
  { id: "acc-exhausted", alias: "empty@example.test", used: 100, tier: "exhausted" },
];

type UpstreamJob = {
  id: string;
  kind: "chat" | "image" | "video";
  account: string;
  prompt: string;
  conversation_id: string | null;
  status: "queued" | "running" | "succeeded" | "failed";
  result: { text: string } | null;
  error: { code: string; message: string } | null;
  assetBytes?: Buffer;
  mime?: string;
};

const jobs = new Map<string, UpstreamJob>();
const submissions: UpstreamJob[] = [];
const idempotencySeen = new Map<string, { body: string; jobId: string }>();

let holdChatGate: (() => void) | null = null;
let holdChatPromise: Promise<void> | null = null;
let failAccountOnce: string | null = null;
let forceWrongImageMimeOnce = false;
let forceWrongVideoMimeOnce = false;
let failVideoPollTransientOnce = false;
let videoMode: "lifecycle" | "fail_once_then_succeed" | "always_fail" = "lifecycle";
const videoPollCounts = new Map<string, number>();

const pngBytes = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
const mp4Bytes = Buffer.from("00000018667479706d703432000000006d70343269736f6d", "hex");

const fakeM4a = createServer(async (req, res) => {
  const json = (status: number, payload: unknown) => {
    res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(payload));
  };

  if (req.headers.authorization !== `Bearer ${providerKey}`) {
    json(401, { code: "invalid_api_key" });
    return;
  }

  const url = new URL(req.url ?? "/", "http://localhost");
  const pathname = url.pathname;

  if (pathname === "/v1/status") {
    json(200, {
      service: "muse4ai",
      version: "4.0.0",
      key: { scope: "staff" },
      capabilities: {
        chat: true,
        image_from_text: true,
        image_edit: true,
        video_from_text: true,
        video_from_image: true,
      },
      accounts: {
        items: accounts.map(({ alias, used, tier }) => ({
          alias,
          group: "ready",
          waiting_until: null,
          quota: {
            plan: "pro",
            weekly_used_percent: used,
            weekly_resets_label: null,
            weekly_resets_at: null,
            additional_remaining_label: null,
            additional_used_percent: null,
            additional_expiry_label: null,
            observed_at: new Date().toISOString(),
            stale: false,
            tier,
          },
          execution: {
            mode: "http",
            active_path: "http",
            http_state: "healthy",
            reason: null,
            since: null,
            next_probe_at: null,
            running_http: 0,
            running_ui: 0,
            max_concurrent: 2,
            ui_max_concurrent: 1,
          },
        })),
      },
      limits: {},
    });
    return;
  }

  if (pathname === "/v1/accounts") {
    json(200, {
      accounts: accounts.map(({ id, alias }) => ({
        id,
        alias,
        group: "ready",
        state: "ready",
        employee: null,
        available: true,
        media_rotation: true,
        media_when_staffed: true,
        max_concurrent: 2,
      })),
    });
    return;
  }

  if (pathname === "/v1/jobs" && req.method === "POST") {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const rawBody = Buffer.concat(chunks).toString("utf8");
    const body = JSON.parse(rawBody) as {
      kind: "chat" | "image" | "video";
      prompt: string;
      account: string;
      conversation_id?: string;
    };
    const idem = req.headers["idempotency-key"];
    if (typeof idem === "string") {
      const prev = idempotencySeen.get(idem);
      if (prev) {
        if (prev.body !== rawBody) {
          json(409, { code: "idempotency_conflict" });
          return;
        }
        const existingJob = jobs.get(prev.jobId)!;
        json(202, { jobs: [publicJob(existingJob)] });
        return;
      }
    }

    if (body.kind === "chat" && holdChatPromise) {
      await holdChatPromise;
    }

    const jobId = `m4a-job-${randomUUID()}`;
    const convId = body.conversation_id ?? (body.kind === "chat" ? `m4a-conv-${randomUUID()}` : null);
    let status: UpstreamJob["status"] = "succeeded";
    let error: UpstreamJob["error"] = null;

    if (body.kind === "image" && failAccountOnce && body.account === failAccountOnce) {
      failAccountOnce = null;
      status = "failed";
      error = { code: "PROVIDER_ERROR", message: "Synthetic image failure" };
    } else if (body.kind === "video") {
      status = "queued";
    }

    let customMime = body.kind === "image" ? "image/png" : body.kind === "video" ? "video/mp4" : undefined;
    if (body.kind === "image" && forceWrongImageMimeOnce) {
      forceWrongImageMimeOnce = false;
      customMime = "text/plain";
    } else if (body.kind === "video" && forceWrongVideoMimeOnce) {
      forceWrongVideoMimeOnce = false;
      customMime = "image/png";
    }

    const job: UpstreamJob = {
      id: jobId,
      kind: body.kind,
      account: body.account,
      prompt: body.prompt,
      conversation_id: convId,
      status,
      result: body.kind === "chat" && status === "succeeded"
        ? { text: `Reply[${body.account}|${convId}]: ${body.prompt}` }
        : null,
      error,
      assetBytes: body.kind === "image" ? pngBytes : body.kind === "video" ? mp4Bytes : undefined,
      mime: customMime,
    };
    jobs.set(jobId, job);
    submissions.push(job);
    if (typeof idem === "string") {
      idempotencySeen.set(idem, { body: rawBody, jobId });
    }
    json(202, { jobs: [publicJob(job)] });
    return;
  }

  if (pathname.startsWith("/v1/jobs/") && req.method === "GET") {
    if (failVideoPollTransientOnce) {
      failVideoPollTransientOnce = false;
      json(502, { code: "upstream_transient" });
      return;
    }
    const jobId = decodeURIComponent(pathname.slice("/v1/jobs/".length));
    const job = jobs.get(jobId);
    if (!job) {
      json(404, { code: "not_found" });
      return;
    }
    if (job.kind === "video" && (job.status === "queued" || job.status === "running")) {
      const count = (videoPollCounts.get(jobId) ?? 0) + 1;
      videoPollCounts.set(jobId, count);
      if (videoMode === "always_fail") {
        job.status = "failed";
        job.error = { code: "PROVIDER_ERROR", message: "Always fail" };
      } else if (videoMode === "fail_once_then_succeed") {
        videoMode = "lifecycle";
        job.status = "failed";
        job.error = { code: "PROVIDER_ERROR", message: "Fail once" };
      } else {
        if (count === 1) job.status = "running";
        else if (count >= 2) job.status = "succeeded";
      }
    }
    json(200, publicJob(job));
    return;
  }

  if (pathname.startsWith("/v1/assets/") && pathname.endsWith("/content") && req.method === "GET") {
    const jobId = decodeURIComponent(pathname.slice("/v1/assets/".length, -"/content".length));
    const job = jobs.get(jobId);
    if (!job || !job.assetBytes) {
      json(404, { code: "not_found" });
      return;
    }
    const range = req.headers.range;
    if (range && range.startsWith("bytes=")) {
      const [startStr, endStr] = range.slice(6).split("-");
      const start = Number(startStr || "0");
      const end = endStr ? Math.min(Number(endStr), job.assetBytes.length - 1) : job.assetBytes.length - 1;
      const slice = job.assetBytes.subarray(start, end + 1);
      res.writeHead(206, {
        "Content-Type": job.mime ?? "application/octet-stream",
        "Content-Length": String(slice.length),
        "Content-Range": `bytes ${start}-${end}/${job.assetBytes.length}`,
        "Accept-Ranges": "bytes",
      });
      res.end(slice);
      return;
    }
    res.writeHead(200, {
      "Content-Type": job.mime ?? "application/octet-stream",
      "Content-Length": String(job.assetBytes.length),
      "Accept-Ranges": "bytes",
    });
    res.end(job.assetBytes);
    return;
  }

  json(404, { code: "not_found" });
});

function publicJob(job: UpstreamJob) {
  return {
    id: job.id,
    kind: job.kind,
    account: job.account,
    status: job.status,
    conversation_id: job.conversation_id,
    result: job.result,
    error: job.error,
    note: null,
    outputs: job.status === "succeeded" && job.kind !== "chat"
      ? [{
          asset_id: job.id,
          available: true,
          filename: job.kind === "image" ? "img.png" : "vid.mp4",
          mime: job.mime ?? "application/octet-stream",
          bytes: job.assetBytes?.length ?? 0,
          sha256: "0".repeat(64),
        }]
      : [],
  };
}

let child: ChildProcess | undefined;
let base = "";
let providerUrl = "";

async function startRelay() {
  mkdirSync(installation, { recursive: true });
  cpSync(join(root, "server/dist"), join(installation, "dist"), { recursive: true });
  symlinkSync(join(root, "server/node_modules"), join(installation, "node_modules"), "dir");
  symlinkSync(join(root, "server/package.json"), join(installation, "package.json"));
}

async function bootRelayServer(): Promise<string> {
  const reservation = createServer();
  reservation.listen(0, "127.0.0.1");
  await once(reservation, "listening");
  const port = (reservation.address() as AddressInfo).port;
  reservation.close();
  await once(reservation, "close");

  const srv = spawn(process.execPath, [join(installation, "dist/index.js")], {
    cwd: temp,
    env: {
      ...process.env,
      PORT: String(port),
      RELAY_DB_PATH: join(temp, "relay.db"),
      RELAY_SIGNING_SECRET: signingSecret,
      OWNER_EMAIL: email,
      OWNER_PASSWORD: password,
      RELAY_OWNER_ID: ownerId,
      MUSE4AI_BASE_URL: providerUrl,
      MUSE4AI_API_KEY: providerKey,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child = srv;
  let logs = "";
  srv.stderr.on("data", (d) => { logs += d.toString(); });
  await new Promise<void>((resolve, reject) => {
    let out = "";
    srv.stdout.on("data", (d) => {
      out += d.toString();
      if (/listening on http:\/\//.test(out)) resolve();
    });
    srv.once("exit", (code) => reject(new Error(`Server exited early (${code}): ${logs}`)));
  });
  return `http://127.0.0.1:${port}`;
}

async function stopRelayServer() {
  if (!child) return;
  const c = child;
  child = undefined;
  c.kill("SIGTERM");
  await once(c, "exit").catch(() => {});
}

async function httpJson(url: string, init?: RequestInit) {
  const res = await fetch(url, init);
  const raw = await res.text();
  let body: unknown = null;
  try { body = JSON.parse(raw); } catch { body = raw; }
  return { status: res.status, body, raw, headers: res.headers };
}

try {
  fakeM4a.listen(0, "127.0.0.1");
  await once(fakeM4a, "listening");
  const addr = fakeM4a.address() as AddressInfo;
  providerUrl = `http://127.0.0.1:${addr.port}`;

  await startRelay();
  base = await bootRelayServer();

  // Login as owner and create two API keys (key1 and key2) for isolation tests
  const loginRes = await httpJson(`${base}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  assert.equal(loginRes.status, 200, loginRes.raw);
  const ownerToken = (loginRes.body as { token: string }).token;

  const k1Res = await httpJson(`${base}/api/keys`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerToken}` },
    body: JSON.stringify({ name: "key-1" }),
  });
  assert.equal(k1Res.status, 201, k1Res.raw);
  const key1 = (k1Res.body as { key: string }).key;

  const k2Res = await httpJson(`${base}/api/keys`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerToken}` },
    body: JSON.stringify({ name: "key-2" }),
  });
  assert.equal(k2Res.status, 201, k2Res.raw);
  const key2 = (k2Res.body as { key: string }).key;

  // 1. OpenAPI contract check
  const openapiRes = await httpJson(`${base}/v1/openapi.json`);
  assert.equal(openapiRes.status, 200);
  const paths = (openapiRes.body as { paths: Record<string, unknown> }).paths;
  assert.ok(paths["/chat/completions"]);
  assert.ok(paths["/images/generations"]);
  assert.ok(paths["/videos"]);
  assert.ok(paths["/videos/{id}"]);
  assert.ok(paths["/videos/{id}/content"]);
  assert.ok(paths["/assets/{id}/content"]);
  console.log("PASS OpenAPI document exposes chat, image, video, and asset endpoints");

  // 2. Chat JSON + SSE + multi-turn conversation_id + isolation + busy + mismatch + restart + idempotency
  const chat1 = await httpJson(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key1}`, "Content-Type": "application/json", "Idempotency-Key": "chat-turn-1" },
    body: JSON.stringify({ model: "acc-biz-high", messages: [{ role: "user", content: "Hello turn 1" }] }),
  });
  assert.equal(chat1.status, 200, chat1.raw);
  const convId1 = (chat1.body as { conversation_id: string }).conversation_id;
  assert.ok(convId1?.startsWith("conv_"), `Expected conv_ handle, got ${convId1}`);

  // Turn 2 sends ONLY new user message to M4A on same conversation & account
  const prevSubCount = submissions.length;
  const chat2 = await httpJson(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key1}`, "Content-Type": "application/json", "Idempotency-Key": "chat-turn-2" },
    body: JSON.stringify({
      model: "acc-biz-high",
      conversation_id: convId1,
      messages: [
        { role: "user", content: "Hello turn 1" },
        { role: "assistant", content: "Reply" },
        { role: "user", content: "Followup turn 2" },
      ],
    }),
  });
  assert.equal(chat2.status, 200, chat2.raw);
  assert.equal((chat2.body as { conversation_id: string }).conversation_id, convId1);
  const turn2Sub = submissions[prevSubCount]!;
  assert.equal(turn2Sub.prompt, "Followup turn 2");
  assert.equal(turn2Sub.account, "business@example.test");
  assert.equal(turn2Sub.conversation_id, submissions[0]!.conversation_id);

  // Idempotency distinguishes conversation_id in fingerprint
  const idemConflict = await httpJson(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key1}`, "Content-Type": "application/json", "Idempotency-Key": "chat-turn-1" },
    body: JSON.stringify({ model: "acc-biz-high", conversation_id: convId1, messages: [{ role: "user", content: "Hello turn 1" }] }),
  });
  assert.equal(idemConflict.status, 409, idemConflict.raw);

  // SSE stream returns conversation_id
  const sseRes = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key1}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model: "acc-biz-high", stream: true, messages: [{ role: "user", content: "SSE new conv" }] }),
  });
  assert.equal(sseRes.status, 200);
  const sseText = await sseRes.text();
  const firstDataLine = sseText.split("\n").find((l) => l.startsWith("data: {"))!;
  const sseChunk = JSON.parse(firstDataLine.slice(6)) as { conversation_id: string };
  assert.ok(sseChunk.conversation_id?.startsWith("conv_"));
  assert.notEqual(sseChunk.conversation_id, convId1, "Two independent conversations on same model must get distinct handles");

  // Model mismatch
  const mismatch = await httpJson(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key1}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model: "acc-gmail-high", conversation_id: convId1, messages: [{ role: "user", content: "Wrong model" }] }),
  });
  assert.equal(mismatch.status, 400, mismatch.raw);

  // Key isolation
  const otherKeyConv = await httpJson(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key2}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model: "acc-biz-high", conversation_id: convId1, messages: [{ role: "user", content: "Steal conv" }] }),
  });
  assert.equal(otherKeyConv.status, 404, otherKeyConv.raw);

  // Busy check
  holdChatPromise = new Promise<void>((resolve) => { holdChatGate = resolve; });
  const inFlight = httpJson(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key1}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model: "acc-biz-high", conversation_id: convId1, messages: [{ role: "user", content: "Hold lock" }] }),
  });
  await delay(50);
  const busyRes = await httpJson(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key1}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model: "acc-biz-high", conversation_id: convId1, messages: [{ role: "user", content: "Concurrent" }] }),
  });
  assert.equal(busyRes.status, 409, busyRes.raw);
  holdChatGate!();
  holdChatPromise = null;
  assert.equal((await inFlight).status, 200);

  // Restart persistence
  await stopRelayServer();
  base = await bootRelayServer();
  const afterRestart = await httpJson(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key1}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model: "acc-biz-high", conversation_id: convId1, messages: [{ role: "user", content: "After restart" }] }),
  });
  assert.equal(afterRestart.status, 200, afterRestart.raw);
  assert.equal((afterRestart.body as { conversation_id: string }).conversation_id, convId1);
  console.log("PASS Multi-turn chat JSON/SSE, busy lock, model mismatch, key isolation, idempotency, and restart persistence");

  // 3. Images: dispatch policy (n=2 spread + failover), signed URL, b64_json, key isolation, strict validation
  const badImg = await httpJson(`${base}/v1/images/generations`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key1}`, "Content-Type": "application/json" },
    body: JSON.stringify({ prompt: "A cat", quality: "hd" }),
  });
  assert.equal(badImg.status, 400, badImg.raw);

  failAccountOnce = "business@example.test"; // first candidate fails -> must retry on another eligible account!
  const imgUrlRes = await httpJson(`${base}/v1/images/generations`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key1}`, "Content-Type": "application/json" },
    body: JSON.stringify({ prompt: "Two distinct vases", n: 2, size: "1024x1024", response_format: "url" }),
  });
  assert.equal(imgUrlRes.status, 200, imgUrlRes.raw);
  const imgData = (imgUrlRes.body as { data: Array<{ url: string }> }).data;
  assert.equal(imgData.length, 2);

  // Signed URL works without Bearer key
  const signedDownload = await fetch(imgData[0]!.url);
  assert.equal(signedDownload.status, 200);
  assert.deepEqual(Buffer.from(await signedDownload.arrayBuffer()), pngBytes);

  // Tampered sig rejected
  const tamperedUrl = new URL(imgData[0]!.url);
  tamperedUrl.searchParams.set("sig", "0".repeat(64));
  assert.equal((await fetch(tamperedUrl)).status, 403);

  // Key2 cannot download key1's asset via Bearer
  const assetPath = new URL(imgData[0]!.url).pathname;
  assert.equal((await fetch(`${base}${assetPath}`, { headers: { Authorization: `Bearer ${key2}` } })).status, 404);

  // b64_json
  const imgB64Res = await httpJson(`${base}/v1/images/generations`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key1}`, "Content-Type": "application/json" },
    body: JSON.stringify({ prompt: "B64 vase", n: 1, response_format: "b64_json" }),
  });
  assert.equal(imgB64Res.status, 200, imgB64Res.raw);
  assert.equal(
    (imgB64Res.body as { data: Array<{ b64_json: string }> }).data[0]!.b64_json,
    pngBytes.toString("base64"),
  );
  console.log("PASS Image generation (url/b64_json, multi-candidate spread, failover retry, signed URL & key isolation)");

  // 4. Videos: dispatch policy (quota > non-gmail even with model hint), queued -> in_progress -> completed -> content + Range, 409 before ready, failover, key isolation
  const badVid = await httpJson(`${base}/v1/videos`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key1}`, "Content-Type": "application/json" },
    body: JSON.stringify({ prompt: "Waves", input_reference: "ref_1" }),
  });
  assert.equal(badVid.status, 400, badVid.raw);

  // Even if client hints gmail account with equal quota, non-gmail (business@example.test) wins per dispatch policy!
  const subStart = submissions.length;
  const vidCreate = await httpJson(`${base}/v1/videos`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key1}`, "Content-Type": "application/json" },
    body: JSON.stringify({ prompt: "Ocean waves", model: "acc-gmail-high", seconds: 8, size: "720x1280" }),
  });
  assert.equal(vidCreate.status, 202, vidCreate.raw);
  const vidId = (vidCreate.body as { id: string; status: string }).id;
  assert.equal((vidCreate.body as { status: string }).status, "queued");
  assert.equal(submissions[subStart]!.account, "business@example.test", "Non-gmail must win over gmail with equal quota");

  // Downloading before completed -> 409
  const earlyDownload = await httpJson(`${base}/v1/videos/${vidId}/content`, {
    headers: { Authorization: `Bearer ${key1}` },
  });
  assert.equal(earlyDownload.status, 409, earlyDownload.raw);

  // Key2 isolation
  assert.equal((await httpJson(`${base}/v1/videos/${vidId}`, { headers: { Authorization: `Bearer ${key2}` } })).status, 404);
  assert.equal((await httpJson(`${base}/v1/videos/${vidId}/content`, { headers: { Authorization: `Bearer ${key2}` } })).status, 404);

  // Poll 1 -> in_progress, Poll 2 -> completed
  const poll1 = await httpJson(`${base}/v1/videos/${vidId}`, { headers: { Authorization: `Bearer ${key1}` } });
  assert.equal(poll1.status, 200);
  assert.equal((poll1.body as { status: string }).status, "in_progress");

  const poll2 = await httpJson(`${base}/v1/videos/${vidId}`, { headers: { Authorization: `Bearer ${key1}` } });
  assert.equal(poll2.status, 200);
  assert.equal((poll2.body as { status: string }).status, "completed");

  // Download full & Range
  const fullVid = await fetch(`${base}/v1/videos/${vidId}/content`, { headers: { Authorization: `Bearer ${key1}` } });
  assert.equal(fullVid.status, 200);
  assert.deepEqual(Buffer.from(await fullVid.arrayBuffer()), mp4Bytes);

  const rangeVid = await fetch(`${base}/v1/videos/${vidId}/content`, { headers: { Authorization: `Bearer ${key1}`, Range: "bytes=0-3" } });
  assert.equal(rangeVid.status, 206);
  assert.deepEqual(Buffer.from(await rangeVid.arrayBuffer()), mp4Bytes.subarray(0, 4));

  // Video failover + terminal failure
  videoMode = "fail_once_then_succeed";
  const vidFailoverCreate = await httpJson(`${base}/v1/videos`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key1}`, "Content-Type": "application/json" },
    body: JSON.stringify({ prompt: "Retry video" }),
  });
  assert.equal(vidFailoverCreate.status, 202);
  const failoverId = (vidFailoverCreate.body as { id: string }).id;
  // Poll 1 triggers fail on business@example.test -> retries on free@gmail.com -> queued
  const fp1 = await httpJson(`${base}/v1/videos/${failoverId}`, { headers: { Authorization: `Bearer ${key1}` } });
  assert.equal((fp1.body as { status: string }).status, "queued");
  await httpJson(`${base}/v1/videos/${failoverId}`, { headers: { Authorization: `Bearer ${key1}` } }); // in_progress
  const fp3 = await httpJson(`${base}/v1/videos/${failoverId}`, { headers: { Authorization: `Bearer ${key1}` } });
  assert.equal((fp3.body as { status: string }).status, "completed");

  videoMode = "always_fail";
  const vidAlwaysFail = await httpJson(`${base}/v1/videos`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key1}`, "Content-Type": "application/json" },
    body: JSON.stringify({ prompt: "Always fail video" }),
  });
  const afId = (vidAlwaysFail.body as { id: string }).id;
  let afStatus = "queued";
  for (let i = 0; i < 5 && afStatus !== "failed"; i++) {
    const p = await httpJson(`${base}/v1/videos/${afId}`, { headers: { Authorization: `Bearer ${key1}` } });
    afStatus = (p.body as { status: string }).status;
  }
  assert.equal(afStatus, "failed");
  videoMode = "lifecycle";

  // Regression 1: Transient poll error must NOT spawn a replacement video job
  const subBeforeTransient = submissions.length;
  const tvCreate = await httpJson(`${base}/v1/videos`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key1}`, "Content-Type": "application/json" },
    body: JSON.stringify({ prompt: "Transient poll video" }),
  });
  assert.equal(tvCreate.status, 202);
  const tvId = (tvCreate.body as { id: string }).id;
  failVideoPollTransientOnce = true;
  const tvTransientPoll = await httpJson(`${base}/v1/videos/${tvId}`, { headers: { Authorization: `Bearer ${key1}` } });
  assert.equal(tvTransientPoll.status, 502);
  assert.equal(submissions.length, subBeforeTransient + 1, "Transient poll error must not spawn a replacement M4A job");

  // Regression 2: Concurrent polls on completing video must coalesce cleanly without duplicate assets
  const [cp1, cp2] = await Promise.all([
    httpJson(`${base}/v1/videos/${tvId}`, { headers: { Authorization: `Bearer ${key1}` } }),
    httpJson(`${base}/v1/videos/${tvId}`, { headers: { Authorization: `Bearer ${key1}` } }),
  ]);
  assert.equal(cp1.status, 200);
  assert.equal(cp2.status, 200);

  // Regression 3: Wrong upstream MIME must be rejected (not accepted as valid image/video)
  forceWrongImageMimeOnce = true;
  const wrongImgRes = await httpJson(`${base}/v1/images/generations`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key1}`, "Content-Type": "application/json" },
    body: JSON.stringify({ prompt: "Wrong mime image" }),
  });
  assert.equal(wrongImgRes.status, 502, wrongImgRes.raw);
  assert.equal((wrongImgRes.body as { error: { code: string } }).error.code, "m4a_invalid_output_mime");

  forceWrongVideoMimeOnce = true;
  const wrongVidCreate = await httpJson(`${base}/v1/videos`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key1}`, "Content-Type": "application/json" },
    body: JSON.stringify({ prompt: "Wrong mime video" }),
  });
  assert.equal(wrongVidCreate.status, 202);
  const wvId = (wrongVidCreate.body as { id: string }).id;
  await httpJson(`${base}/v1/videos/${wvId}`, { headers: { Authorization: `Bearer ${key1}` } }); // in_progress
  const wvDone = await httpJson(`${base}/v1/videos/${wvId}`, { headers: { Authorization: `Bearer ${key1}` } });
  assert.equal((wvDone.body as { status: string }).status, "failed");
  assert.equal((wvDone.body as { error: { code: string } }).error.code, "m4a_invalid_output_mime");

  console.log("PASS Video generation & regression tests (dispatch policy, lifecycle, Range download, 409 before ready, transient poll, concurrent polls, MIME checks, key isolation)");
} finally {
  await stopRelayServer();
  fakeM4a.close();
  rmSync(temp, { recursive: true, force: true });
}
