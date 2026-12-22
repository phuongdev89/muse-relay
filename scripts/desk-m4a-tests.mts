/** Run after npm --prefix server run build: node server/node_modules/tsx/dist/cli.mjs scripts/desk-m4a-tests.mts */
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const root = join(import.meta.dirname, "..");
const temp = mkdtempSync(join(tmpdir(), "relay-desk-m4a-"));
const installation = join(temp, "isolated", "server");
const ownerId = randomUUID();
const email = "desk-m4a@example.test";
const password = randomUUID();
const providerKey = randomUUID();
const signingSecret = randomUUID();
const desk = "/api/desk/v1";
const accounts = [
  { id: "a", alias: "free@gmail.com", used: 10 },
  { id: "b", alias: "business@example.test", used: 10 },
  { id: "c", alias: "third@example.test", used: 70 },
];

type Submission = {
  kind: "image" | "video" | "chat";
  account: string;
  prompt: string;
  reference_ids?: string[];
};

type UpstreamJob = Submission & { id: string; status: "running" | "succeeded" | "failed" | "cancelled" };
const submissions: UpstreamJob[] = [];
const accepted = new Map<string, { input: Submission; job: UpstreamJob }>();
const referenceUploads: Buffer[] = [];
const cancellations: string[] = [];
const polled = new Set<string>();
let holdVideo = false;
let holdVideoResponse = false;
let failNextVideo = false;
let child: ChildProcess | undefined;
let base: string;
let providerUrl: string;
const frames = new Map<string, Buffer>();
let mp4: Buffer;

const fake = createServer(async (req, res) => {
  const json = (status: number, payload: unknown) => {
    res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(payload));
  };
  const publicJob = (job: UpstreamJob) => ({
    id: job.id,
    kind: job.kind,
    account: job.account,
    status: job.status,
    ...(job.status === "failed" ? { error: { code: "PROVIDER_ERROR", message: "Synthetic provider failure" } } : {}),
    ...(job.kind === "chat" ? { result: { text: "Fixture reply" }, conversation_id: `fixture-chat-${job.account}` } : {}),
    outputs: job.status === "succeeded" && job.kind !== "chat" ? [{
      asset_id: job.id,
      available: true,
      filename: job.kind === "image" ? "frame.png" : "clip.mp4",
      mime: job.kind === "image" ? "image/png" : "video/mp4",
      bytes: (job.kind === "image" ? frames.get(job.account)! : mp4).length,
    }] : [],
  });

  if (req.headers.authorization !== `Bearer ${providerKey}`) {
    json(401, { code: "invalid_api_key" });
    return;
  }
  const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
  if (pathname === "/v1/status") {
    json(200, {
      service: "muse4ai", version: "4.0.0", key: { scope: "staff" },
      capabilities: { image_from_text: true, image_edit: true, video_from_text: true, video_from_image: true, chat: true },
      accounts: { items: accounts.map(({ alias, used }) => ({
        alias, group: "ready", quota: { weekly_used_percent: used, stale: false, tier: "ok" },
      })) },
    });
    return;
  }
  if (pathname === "/v1/accounts") {
    json(200, { accounts: accounts.map(({ id, alias }) => ({
      id, alias, group: "ready", media_rotation: true, available: true, max_concurrent: 1,
    })) });
    return;
  }
  if (pathname === "/v1/jobs" && req.method === "POST") {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const input: Submission = JSON.parse(Buffer.concat(chunks).toString());
    const key = req.headers["idempotency-key"];
    if (typeof key !== "string" || key.length === 0 || key.length > 100 || !accounts.some(({ alias }) => alias === input.account)) {
      json(400, { code: "invalid_request" });
      return;
    }
    const previous = accepted.get(key);
    if (previous) {
      if (JSON.stringify(input) !== JSON.stringify(previous.input)) {
        json(422, { code: "idempotency_conflict" });
        return;
      }
      json(202, { jobs: [publicJob(previous.job)] });
      return;
    }
    const status = input.kind === "video" && failNextVideo ? "failed"
      : input.kind === "video" && holdVideo ? "running" : "succeeded";
    if (input.kind === "video") failNextVideo = false;
    const job: UpstreamJob = {
      ...input,
      id: `fake-${submissions.length + 1}`,
      status,
    };
    submissions.push(job);
    accepted.set(key, { input, job });
    if (holdVideoResponse && input.kind === "video") return;
    json(202, { jobs: [publicJob(job)] });
    return;
  }
  if (pathname === "/v1/references" && req.method === "POST") {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    referenceUploads.push(Buffer.concat(chunks));
    json(201, { reference_id: `fake-ref-${referenceUploads.length}` });
    return;
  }
  const jobMatch = /^\/v1\/jobs\/([^/]+)(\/cancel)?$/.exec(pathname);
  if (jobMatch) {
    const job = submissions.find(({ id }) => id === jobMatch[1]);
    if (!job) {
      json(404, { code: "not_found" });
      return;
    }
    if (jobMatch[2] && req.method === "POST") {
      cancellations.push(job.id);
      job.status = "cancelled";
    } else {
      polled.add(job.id);
    }
    json(200, publicJob(job));
    return;
  }
  const assetMatch = /^\/v1\/assets\/([^/]+)\/content$/.exec(pathname);
  if (assetMatch) {
    const job = submissions.find(({ id, status }) => id === assetMatch[1] && status === "succeeded");
    if (!job) {
      json(404, { code: "not_found" });
      return;
    }
    const image = job.kind === "image";
    res.writeHead(200, { "Content-Type": image ? "image/png" : "video/mp4" })
      .end(image ? frames.get(job.account)! : mp4);
    return;
  }
  json(404, { code: "not_found" });
});

async function waitFor<T>(label: string, read: () => T | undefined | Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + 15_000;
  do {
    const result = await read();
    if (result !== undefined) return result;
    await delay(100);
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for ${label}`);
}

async function startRelay(port: number) {
  let logs = "";
  child = spawn(process.execPath, [join(installation, "dist/index.js")], {
    cwd: installation,
    env: {
      PATH: process.env.PATH,
      PORT: String(port),
      RELAY_DB_PATH: join(temp, "relay.db"),
      RELAY_OWNER_ID: ownerId,
      OWNER_EMAIL: email,
      OWNER_PASSWORD: password,
      RELAY_SIGNING_SECRET: signingSecret,
      MUSE4AI_API_KEY: providerKey,
      MUSE4AI_BASE_URL: providerUrl,
      SHUTDOWN_GRACE_MS: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout?.on("data", (chunk) => { logs += String(chunk); });
  child.stderr?.on("data", (chunk) => { logs += String(chunk); });
  await waitFor("Relay startup", async () => {
    assert.equal(child?.exitCode, null, logs);
    const ready = await fetch(base + "/api/health", { signal: AbortSignal.timeout(500) })
      .then((response) => response.ok, () => false);
    return ready ? true : undefined;
  });
}

async function stopRelay(signal: NodeJS.Signals) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill(signal);
  await exited;
  child = undefined;
}

async function request(method: string, route: string, token: string | undefined, status: number, body?: object, key?: string, extraHeaders?: HeadersInit) {
  const headers = new Headers(extraHeaders);
  if (token) headers.set("Authorization", `Bearer ${token}`);
  if (body !== undefined) headers.set("Content-Type", "application/json");
  if (key) headers.set("Idempotency-Key", key);
  const response = await fetch(base + route, {
    method, headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  const payload = await response.text();
  assert.equal(response.status, status, `${method} ${route}: ${response.status === 200 || response.status === 201 ? "unexpected success" : payload}`);
  return JSON.parse(payload);
}

async function download(route: string, token: string) {
  const response = await fetch(base + route, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(5_000),
  });
  assert.equal(response.status, 200);
  return Buffer.from(await response.arrayBuffer());
}

try {
  // Copy the build so dotenv cannot discover secrets in the real checkout.
  mkdirSync(installation, { recursive: true });
  cpSync(join(root, "server/dist"), join(installation, "dist"), { recursive: true });
  symlinkSync(join(root, "server/node_modules"), join(installation, "node_modules"), "junction");
  writeFileSync(join(installation, "package.json"), '{"type":"module"}');
  writeFileSync(join(installation, ".env"), "");
  const clip = join(temp, "fixture.mp4");
  for (const [index, color] of ["red", "green", "blue"].entries()) {
    const frame = join(temp, `${color}.png`);
    execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", `color=c=${color}:size=32x32`, "-frames:v", "1", "-threads", "1", frame]);
    frames.set(accounts[index].alias, readFileSync(frame));
  }
  execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=blue:size=32x32:rate=10", "-t", "1", "-c:v", "mpeg4", "-threads", "1", clip]);
  mp4 = readFileSync(clip);

  fake.listen(0, "127.0.0.1");
  await once(fake, "listening");
  providerUrl = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;
  const reservation = createServer();
  reservation.listen(0, "127.0.0.1");
  await once(reservation, "listening");
  const port = (reservation.address() as AddressInfo).port;
  reservation.close();
  await once(reservation, "close");
  base = `http://127.0.0.1:${port}`;
  await startRelay(port);

  const { token: admin } = await request("POST", "/api/auth/login", undefined, 200, { email, password });
  const { token: writer } = await request("POST", "/api/desk/credentials", admin, 201, { name: "Desk Writer", can_create_projects: true });
  const reader = await request("POST", "/api/desk/credentials", admin, 201, { name: "Desk Reader" });
  await request("GET", desk + "/capabilities", admin, 401);
  const capability = await request("GET", desk + "/capabilities", writer, 200);
  assert.ok(capability.orchestrators.includes("desk"));
  assert.equal(capability.image.enabled, true);
  assert.equal(capability.video.enabled, true);
  assert.equal(capability.video.supports_start_end_frames, false);

  const draft = { name: "M4A Desk acceptance", topic: "A moving blue square", orchestrator: "desk", tool_id: "ingredients" };
  await request("POST", desk + "/projects", reader.token, 403, draft, "reader-denied");
  const created = await request("POST", desk + "/projects", writer, 201, draft, "m4a-project");
  const other = await request("POST", desk + "/projects", writer, 201, { ...draft, name: "Other project" }, "other-project");
  const project = `${desk}/projects/${created.project.id}`;
  const otherProject = `${desk}/projects/${other.project.id}`;
  await request("GET", project, reader.token, 404);
  const grant = `/api/desk/credentials/${reader.id}/projects/${created.project.id}`;
  await request("PUT", grant, admin, 200, { scope: "read" });
  await request("GET", project, reader.token, 200);
  await request("PATCH", project, reader.token, 403, { name: "Read grant cannot update" });

  const scene = { id: "fixture-scene", nameVi: "Blue square", role: "hook", durationSeconds: 5, startPrompt: "Blue square", videoPrompt: "A blue square moves" };
  const saveBoard = (route: string, revision: number) => request("PUT", route + "/storyboard", writer, 200, {
    expected_revision: revision, topic: draft.topic, total_duration_seconds: 5, scenes: [scene],
  });
  await saveBoard(project, created.project.state_revision);
  await saveBoard(otherProject, other.project.state_revision);
  await request("PUT", project + "/storyboard", writer, 409, {
    expected_revision: created.project.state_revision, topic: draft.topic, total_duration_seconds: 5, scenes: [scene],
  });

  const submit = async (kind: "image" | "video", key: string, options: object = {}) => {
    const result = await request("POST", project + "/jobs", writer, 202, {
      scene_id: scene.id, kind, job_type: kind, node_type: kind === "image" ? "start" : "video",
      prompt: kind === "image" ? scene.startPrompt : scene.videoPrompt, ...options,
    }, key);
    return String(result.job_id);
  };
  const poll = (id: string) => request("GET", project + "/jobs/" + id, writer, 200).then(({ job }) => job);
  const finish = (id: string) => waitFor(`terminal Desk job ${id}`, async () => {
    const job = await poll(id);
    return ["queued", "running"].includes(job.status) ? undefined : job;
  });

  const firstId = await submit("image", "image-fixture", { count: 3 });
  assert.equal(await submit("image", "image-fixture", { count: 3 }), firstId);
  const images = await finish(firstId);
  assert.equal(images.status, "succeeded", JSON.stringify(images));
  assert.equal(images.asset_ids.length, 3);
  assert.deepEqual(new Set(submissions.map(({ account }) => account)), new Set(accounts.map(({ alias }) => alias)));
  await request("GET", otherProject + "/jobs/" + firstId, writer, 404);
  await request("GET", otherProject + "/assets/" + images.asset_ids[0] + "/content", writer, 404);
  const reference = await download(project + "/assets/" + images.asset_ids[0] + "/content", reader.token);
  assert.ok([...frames.values()].some(frame => frame.equals(reference)));
  await request("POST", otherProject + "/jobs", writer, 404, {
    scene_id: scene.id, kind: "video", reference_asset_ids: [images.asset_ids[0]],
  }, "foreign-reference");
  await request("POST", `/api/desk/credentials/${reader.id}/revoke`, admin, 200);
  await request("GET", project, reader.token, 401);
  console.log("PASS Desk activates by default, enforces grants, deduplicates jobs, and spreads image candidates");

  const videoId = await submit("video", "video-fixture", { count: 1, reference_asset_ids: [images.asset_ids[0]] });
  const video = await finish(videoId);
  assert.equal(video.status, "succeeded", JSON.stringify(video));
  assert.equal(video.asset_ids.length, 1);
  const videoRequest = submissions.find(({ kind }) => kind === "video");
  assert.equal(videoRequest?.account, accounts[1].alias, "Non-Gmail wins when the free quota is tied");
  assert.deepEqual(videoRequest?.reference_ids, ["fake-ref-1"]);
  assert.match(videoRequest?.prompt ?? "", /5 seconds/);
  assert.deepEqual(referenceUploads[0], reference);
  const downloaded = await download(project + "/assets/" + video.asset_ids[0], writer);
  assert.deepEqual(downloaded, mp4);
  const exported = join(temp, "downloaded.mp4");
  writeFileSync(exported, downloaded);
  const format = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_format", "-of", "json", exported], { encoding: "utf8" })).format;
  assert.ok(format.format_name.includes("mp4") && Number(format.duration) > 0);
  console.log("PASS Desk forwards authorized video references and downloads a valid MP4");

  holdVideo = true;
  const pendingId = await submit("video", "video-restart-fixture", { count: 1 });
  const upstream = await waitFor("upstream video acceptance", () => submissions.find(({ status }) => status === "running"));
  await waitFor("Relay to poll the accepted job", () => polled.has(upstream.id) ? true : undefined);
  await stopRelay("SIGKILL");
  const beforeRestart = submissions.length;
  upstream.status = "succeeded";
  await startRelay(port);
  const recovered = await finish(pendingId);
  assert.equal(recovered.status, "succeeded", JSON.stringify(recovered));
  assert.equal(recovered.asset_ids.length, 1);
  assert.equal(submissions.length, beforeRestart, "Restart must not create another provider job");

  holdVideoResponse = true;
  const lostResponseId = await submit("video", "video-lost-response", { count: 1 });
  const acceptedWithoutResponse = await waitFor("provider to accept a job without replying", () =>
    submissions.find(({ status }) => status === "running"));
  await stopRelay("SIGKILL");
  acceptedWithoutResponse.status = "succeeded";
  holdVideoResponse = false;
  const beforeReplay = submissions.length;
  await startRelay(port);
  const replayed = await finish(lostResponseId);
  assert.equal(replayed.status, "succeeded", JSON.stringify(replayed));
  assert.equal(replayed.asset_ids.length, 1);
  assert.equal(submissions.length, beforeReplay, "An accepted job with a lost response must be replayed by its original key");

  const cancelId = await submit("video", "video-cancel-fixture", { count: 1 });
  const cancellable = await waitFor("cancellable upstream video", () => submissions.find(({ status }) => status === "running"));
  await request("POST", project + "/jobs/" + cancelId + "/cancel", writer, 200);
  const cancelled = await finish(cancelId);
  assert.equal(cancelled.status, "cancelled", JSON.stringify(cancelled));
  await waitFor("upstream cancellation", () => cancellations.includes(cancellable.id) ? true : undefined);
  console.log("PASS Desk resumes jobs across restart, replays a lost response, and cancels on the original connection");

  holdVideo = false;
  failNextVideo = true;
  const beforeFailover = submissions.length;
  const failoverId = await submit("video", "video-failover-fixture", { count: 1 });
  const reassigned = await finish(failoverId);
  assert.equal(reassigned.status, "succeeded", JSON.stringify(reassigned));
  assert.deepEqual(submissions.slice(beforeFailover).map(({ account, status }) => ({ account, status })), [
    { account: accounts[1].alias, status: "failed" },
    { account: accounts[0].alias, status: "succeeded" },
  ]);
  console.log("PASS Desk failover excludes the failed account and preserves quota ranking");

  assert.equal(capability.groups_enabled, true);
  const group = await request("POST", project + "/groups", writer, 201, {
    name: "Fixture room", members: [{ muse_recipient: accounts[0].id, name: "FixtureWorker" }],
  }, "fixture-group");
  const groupPath = project + "/groups/" + group.id;
  await request("GET", otherProject + "/groups/" + group.id, writer, 404);
  const mention = { text: "@FixtureWorker Run a short QA check" };
  const sent = await request("POST", groupPath + "/messages", writer, 201, mention, "fixture-group-message");
  const repeated = await request("POST", groupPath + "/messages", writer, 201, mention, "fixture-group-message");
  assert.deepEqual(sent.message_ids, repeated.message_ids);
  await waitFor("native group delivery", () => submissions.find(({ kind }) => kind === "chat"));
  assert.deepEqual(submissions.filter(({ kind }) => kind === "chat").map(({ account }) => account), [accounts[0].alias]);

  const session = await request("POST", project + "/production/start", writer, 200, {
    launch_id: randomUUID(), group_id: group.id,
  });
  const { id: messageId } = await request("POST", `/api/m4a/groups/${group.id}/messages`, admin, 201, { prompt: "Check the approved frame" });
  const heartbeat = await request("POST", project + "/production/heartbeat", writer, 200, {
    session_id: session.session_id, challenge: session.challenge,
  });
  assert.ok(heartbeat.messages.some(({ id }: { id: string }) => id === messageId));
  const sessionHeaders = { "X-Desk-Session": session.session_id };
  const messagePath = project + "/production/messages/" + messageId;
  await request("POST", messagePath + "/claim", writer, 200, undefined, undefined, sessionHeaders);
  await request("POST", messagePath + "/complete", writer, 200, { text: "Frame checked" }, undefined, sessionHeaders);
  const history = await request("GET", groupPath + "/messages", writer, 200);
  assert.ok(history.items.some(({ text }: { text: string }) => text === "Frame checked"));
  console.log("PASS Desk uses a native M4A group, claims a verified owner message, and records its reply");
} finally {
  await stopRelay("SIGKILL");
  if (fake.listening) {
    fake.close();
    fake.closeAllConnections();
    await once(fake, "close");
  }
  rmSync(temp, { recursive: true, force: true });
}
