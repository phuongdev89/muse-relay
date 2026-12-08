import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { IncomingMessage, ServerResponse } from "node:http";
import { Duplex } from "node:stream";

const dir = await mkdtemp(path.join(os.tmpdir(), "relay-progress-"));
const owner = randomUUID();
process.env.RELAY_DB_PATH = path.join(dir, "test.db");
process.env.RELAY_OWNER_ID = owner;
process.env.RELAY_SIGNING_SECRET = "progress-test-signing-secret";
process.env.FREEZE_SUBMIT = "false";
const { db, initSchema } = await import("../server/src/db.js");
const { sha256Hex, signMessage } = await import("../server/src/relay/crypto.js");
const { claimMessage, submitResult, sweepExpiredLeases, resolveMuse } =
  await import("../server/src/relay/queue.js");
const { mountRelayRoutes } = await import("../server/src/relay/routes.js");
const { mountOwnerApi } = await import("../server/src/ownerApi.js");
const { latestRunnerProgress } = await import("../server/src/relay/progress.js");
const { museConnectionInfo } = await import("../dashboard/src/lib/format.js");
const require = createRequire(path.resolve(import.meta.dirname, "../server/package.json"));
const app = require("express")();
mountRelayRoutes(app);
mountOwnerApi(app);
// Exercise the real Express middleware with Node HTTP streams without binding
// a network socket, so this suite also works inside restricted sandboxes.
const base = "http://progress.test";
const fetch = async (url: string, options: {
  method?: string; headers?: Record<string, string>; body?: string;
} = {}) => {
  const chunks: Buffer[] = [];
  const socket = new Duplex({
    read() {},
    write(chunk, _encoding, callback) { chunks.push(Buffer.from(chunk)); callback(); },
  });
  const req = new IncomingMessage(socket as any);
  req.method = options.method ?? "GET";
  req.url = new URL(url).pathname;
  req.headers = { host: "progress.test" };
  for (const [key, value] of Object.entries(options.headers ?? {})) {
    req.headers[key.toLowerCase()] = value;
  }
  if (options.body !== undefined) req.headers["content-length"] = String(Buffer.byteLength(options.body));
  const res = new ServerResponse(req);
  res.assignSocket(socket as any);
  await new Promise<void>((resolve, reject) => {
    res.once("finish", resolve);
    res.once("error", reject);
    app.handle(req, res);
    if (options.body !== undefined) req.push(options.body);
    req.push(null);
  });
  const raw = Buffer.concat(chunks).toString("utf8");
  socket.destroy();
  const body = raw.slice(raw.indexOf("\r\n\r\n") + 4);
  return { status: res.statusCode, json: async () => JSON.parse(body) };
};
const token = randomUUID();
const recipient = randomUUID();
const headers = { relayVersion: "2.0.3", patchSeq: 7 };
const jsonHeaders = {
  "content-type": "application/json", "x-relay-token": token,
  "X-Relay-Version": "2.0.3", "X-Patch-Seq": "7",
};
const report = async (body: unknown, status = 200) => {
  const res = await fetch(`${base}/functions/v1/report_progress`, {
    method: "POST", headers: jsonHeaders, body: JSON.stringify(body),
  });
  assert.equal(res.status, status, JSON.stringify(body));
  return await res.json() as Record<string, any>;
};
const seed = (action = "chat", params: Record<string, unknown> = { prompt: "progress isolated test" }) => {
  const id = randomUUID();
  const nonce = randomUUID();
  const expiresAtUnix = Math.floor(Date.now() / 1000) + 1800;
  const signature = signMessage({
    id, owner_id: owner, recipient, action, params, nonce, expires_at_unix: expiresAtUnix,
  });
  db.prepare(`INSERT INTO relay_messages
    (id, owner_id, recipient, action, params, nonce, expires_at, expires_at_unix, signature)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, owner, recipient, action, JSON.stringify(params), nonce,
      new Date(expiresAtUnix * 1000).toISOString(), expiresAtUnix, signature);
  return id;
};
const row = (id: string) => db.prepare("SELECT * FROM relay_messages WHERE id=?").get(id) as any;
const submit = (claim: any) => submitResult(muse, {
  message_id: claim.id, claim_id: claim.claim_id, status: "done",
  output: { text: "recovered", file_paths: [], notes: null }, error: null,
});
let muse: NonNullable<ReturnType<typeof resolveMuse>>;

try {
  // Startup migration is additive and repeatable.
  initSchema(db);
  db.prepare("INSERT INTO relay_muses (id, owner_id, recipient, name, token_hash) VALUES (?, ?, ?, 'Progress test', ?)")
    .run(randomUUID(), owner, recipient, sha256Hex(token));
  muse = resolveMuse(token)!;
  assert.ok(muse);
  const noToken = await fetch(`${base}/functions/v1/report_progress`, {
    method: "POST", headers: { "content-type": "application/json" }, body: "{}",
  });
  assert.equal(noToken.status, 401);
  assert.equal((await fetch(`${base}/functions/v1/report_progress`)).status, 405);
  assert.equal((await fetch(`${base}/functions/v1/report_progress`, { method: "OPTIONS" })).status, 204);
  assert.equal(db.prepare("SELECT count(*) AS n FROM relay_runner_progress").get().n, 0);
  const malformed = await fetch(`${base}/functions/v1/report_progress`, {
    method: "POST", headers: jsonHeaders, body: "{",
  });
  assert.equal(malformed.status, 400);
  for (const body of [
    {}, [], { runner_id: "r", stage: "bogus" }, { runner_id: "", stage: "idle" },
    { runner_id: "r", stage: "processing" },
    { runner_id: null, stage: "idle" },
    { runner_id: null, stage: "sleeping", message_id: randomUUID(), claim_id: randomUUID() },
    { runner_id: "r", stage: "idle", note: "a".repeat(201) },
    { runner_id: "r", stage: "idle", note: 42 },
    { runner_id: "r", stage: "idle", message_id: randomUUID() },
    { runner_id: "r", stage: "stuck", message_ids: ["bad"] },
    { runner_id: "r", stage: "idle", message_ids: [] },
  ]) await report(body, 400);
  for (const stage of ["booting", "idle", "done", "stuck", "sleeping"]) {
    const result = await report({ runner_id: "runner", stage, note: "👋".repeat(200) });
    assert.equal(result.ok, true);
    assert.equal(result.stage, stage);
    assert.ok(Number.isFinite(Date.parse(result.at)));
    await report({ runner_id: "runner", stage });
  }
  assert.equal(db.prepare("SELECT count(*) AS n FROM relay_runner_progress").get().n, 1);
  assert.equal((db.prepare("SELECT relay_version, patch_seq FROM relay_muses").get() as any).relay_version, "2.0.3");
  assert.equal((db.prepare("SELECT patch_seq FROM relay_muses").get() as any).patch_seq, 7);
  console.log("PASS HTTP auth, methods, input validation, all unbound stages, replay, version 2.0.3/7");

  const firstId = seed();
  const claim = claimMessage(muse, headers).message as any;
  assert.equal(claim.id, firstId);
  assert.ok(Math.abs(Date.parse(claim.claim_expires_at) - Date.now() - 600_000) < 2000);
  const binding = { runner_id: "runner", message_id: claim.id, claim_id: claim.claim_id };
  await report({ ...binding, claim_id: randomUUID(), stage: "processing" }, 409);
  // Same recipient under a different owner must never stamp the claim.
  const otherToken = randomUUID();
  db.prepare("INSERT INTO relay_muses (id, owner_id, recipient, name, token_hash) VALUES (?, ?, ?, 'Other', ?)")
    .run(randomUUID(), randomUUID(), randomUUID(), sha256Hex(otherToken));
  const foreign = await fetch(`${base}/functions/v1/report_progress`, {
    method: "POST", headers: { ...jsonHeaders, "x-relay-token": otherToken },
    body: JSON.stringify({ ...binding, stage: "processing" }),
  });
  assert.equal(foreign.status, 409);
  db.prepare("UPDATE relay_messages SET claim_expires_at=? WHERE id=?")
    .run(new Date(Date.now() + 1000).toISOString(), firstId);
  await report({ ...binding, stage: "processing", note: "working" });
  assert.ok(Date.parse(row(firstId).claim_expires_at) - Date.now() > 599_000);
  await report({ ...binding, stage: "processing" });
  await report({ ...binding, stage: "stuck" });
  sweepExpiredLeases();
  assert.equal(row(firstId).claim_id, claim.claim_id);
  assert.equal(row(firstId).status, "processing");
  assert.equal((await submit(claim)).status, 200);
  await report({ ...binding, stage: "done" });
  await report({ ...binding, stage: "done" });
  console.log("PASS 10-minute chat lease, renewal, claim isolation, stuck recovery with original claim, completed replay");

  const telemetry = db.prepare("SELECT last_claim_at, last_result_at FROM relay_muses WHERE id=?");
  const chatResultAt = telemetry.get(muse.id).last_result_at;
  assert.ok(chatResultAt);
  const staleHeartbeat = "2000-01-01T00:00:00.000Z";
  for (const command of ["version", "usage"]) {
    const id = seed("command", { command });
    const commandClaim = claimMessage(muse, headers).message as any;
    assert.equal(commandClaim.id, id);
    db.prepare("UPDATE relay_muses SET last_claim_at=? WHERE id=?").run(staleHeartbeat, muse.id);
    assert.equal((await submit(commandClaim)).status, 200);
    const after = telemetry.get(muse.id);
    assert.ok(after.last_claim_at > staleHeartbeat);
    assert.equal(after.last_result_at, chatResultAt);
  }
  console.log("PASS version and usage refresh connection without replacing the last result");

  const secondId = seed();
  const second = claimMessage(muse, headers).message as any;
  await report({ runner_id: "runner", stage: "processing", message_id: secondId, claim_id: second.claim_id });
  await report({ runner_id: "runner", stage: "stuck", message_ids: [secondId] });
  assert.equal(latestRunnerProgress(owner, recipient)!.stage, "stuck");
  sweepExpiredLeases();
  assert.equal(row(secondId).status, "processing");
  // Exactly five minutes is retained; strictly more than five is recovered.
  const originalNow = Date.now;
  const clock = originalNow();
  Date.now = () => clock;
  try {
    db.prepare("UPDATE relay_claim_progress SET at=? WHERE message_id=?")
      .run(new Date(clock - 300_000).toISOString(), secondId);
    sweepExpiredLeases();
    assert.equal(row(secondId).status, "processing");
    db.prepare("UPDATE relay_claim_progress SET at=? WHERE message_id=?")
      .run(new Date(clock - 300_001).toISOString(), secondId);
    // Also verify a job outliving its original queue envelope is reclaimable.
    db.prepare("UPDATE relay_messages SET expires_at_unix=? WHERE id=?")
      .run(Math.floor(clock / 1000) - 1, secondId);
    sweepExpiredLeases();
  } finally {
    Date.now = originalNow;
  }
  assert.equal(row(secondId).status, "pending");
  assert.equal(row(secondId).claim_id, null);
  assert.equal(db.prepare("SELECT 1 FROM relay_results WHERE message_id=?").get(secondId), undefined);
  await report({ runner_id: "runner", stage: "processing", message_id: secondId, claim_id: second.claim_id }, 409);
  const retry = claimMessage(muse, headers).message as any;
  assert.equal(retry.id, secondId);
  assert.notEqual(retry.claim_id, second.claim_id);
  assert.equal((await submit(second)).status, 409);
  assert.equal((await submit(retry)).status, 200);
  console.log("PASS watcher message_ids heartbeat, five-minute boundary, requeue without failure, re-sign and reclaim, stale claim rejection");

  const legacyId = seed("image");
  const legacy = claimMessage(muse, headers).message as any;
  assert.ok(Math.abs(Date.parse(legacy.claim_expires_at) - Date.now() - 1800_000) < 2000);
  db.prepare("UPDATE relay_messages SET claimed_at=? WHERE id=?")
    .run(new Date(Date.now() - 600_000).toISOString(), legacyId);
  sweepExpiredLeases();
  assert.equal(row(legacyId).status, "processing", "legacy client has no progress timeout");
  db.prepare("UPDATE relay_messages SET claim_expires_at=? WHERE id=?")
    .run(new Date(Date.now() - 1).toISOString(), legacyId);
  sweepExpiredLeases();
  assert.equal(row(legacyId).status, "failed");
  console.log("PASS legacy no-report behavior and unchanged non-chat lease/expiry");

  const ownerToken = randomUUID();
  db.prepare("INSERT INTO owner_users (id,email,password_hash) VALUES (?, 'progress@test.local', 'hash')").run(owner);
  db.prepare("INSERT INTO owner_sessions (id,user_id,token_hash,expires_at) VALUES (?,?,?,?)")
    .run(randomUUID(), owner, sha256Hex(ownerToken), new Date(Date.now() + 3600_000).toISOString());
  await report({ runner_id: null, stage: "sleeping", note: "watcher" });
  const fleet = await fetch(`${base}/api/muses`, { headers: { Authorization: `Bearer ${ownerToken}` } });
  assert.equal(fleet.status, 200);
  const data = (await fleet.json()).data;
  assert.equal(data.length, 1);
  assert.equal(data[0].runner_progress.stage, "sleeping");
  assert.equal(data[0].runner_progress.runner_id, null);
  const now = Date.now();
  for (const stage of ["booting", "idle", "processing", "done", "stuck", "sleeping"]) {
    const muse = { ...data[0], runner_progress: { ...data[0].runner_progress, stage } };
    for (const [age, state] of [[0, "live"], [5, "live"], [5 + 1 / 60_000, "offline"]] as const) {
      const info = museConnectionInfo({
        ...muse, last_claim_at: new Date(now - age * 60_000).toISOString(),
      }, "vi", now);
      assert.equal(info.state, state, `wake report ${stage} must not override heartbeat`);
    }
  }
  await report({ relay_version: "2.0.3", patch_seq: 7, status: "Live" });
  await report({ runner_id: "runner", stage: "idle" });
  const refreshed = await fetch(`${base}/api/muses`, { headers: { Authorization: `Bearer ${ownerToken}` } });
  const [reported] = (await refreshed.json()).data;
  const reportedAt = Date.parse(reported.reported_status.at);
  assert.equal(museConnectionInfo(reported, "vi", reportedAt + 300_000).shortLabel, "Live");
  assert.equal(museConnectionInfo(reported, "vi", reportedAt + 300_001).shortLabel, "Error");
  console.log("PASS owner-scoped wake reports and heartbeat-only connection status");
} finally {
  db.close();
  await rm(dir, { recursive: true, force: true });
}
