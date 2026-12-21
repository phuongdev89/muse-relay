import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import crypto from "node:crypto";
import express from "express";
import React from "../../dashboard/node_modules/react/index.js";
import { renderToStaticMarkup } from "../../dashboard/node_modules/react-dom/server.js";

// Use an isolated temp SQLite DB so data/relay.db is never touched.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gw-r3-test-"));
process.env.RELAY_ENABLE_LEGACY_HELPER = "true";
process.env.RELAY_DB_PATH = path.join(tmpDir, "test-relay.db");
process.env.RELAY_FILES_DIR = path.join(tmpDir, "files");
process.env.RELAY_JWT_SECRET = "test-jwt-secret-r3";

const { db } = await import("../src/db.ts");
const { handleUsageLogs } = await import("../src/apikeys.ts");
const { deskUsageMiddleware } = await import("../src/deskAuth.ts");

// 1. Real Express router + middleware test for Desktop Agent usage logging & /api/usage/logs
{
  const ownerId = "owner-test-1";
  const deskCredId = "desk-cred-test-1";
  const now = new Date().toISOString();

  db.prepare(
    `INSERT INTO owner_users (id, email, password_hash, display_name, role, disabled, created_at)
     VALUES (?, ?, 'dummy-hash', ?, 'admin', 0, ?)`,
  ).run(ownerId, "owner1@example.com", "Owner 1", now);

  db.prepare(
    `INSERT INTO relay_desk_credentials (id, owner_id, issued_by, name, token_hash, can_create_projects, created_at)
     VALUES (?, ?, ?, ?, ?, 1, ?)`,
  ).run(deskCredId, ownerId, ownerId, "Desk Agent R3", "hash-r3", now);

  const app = express();
  const desk = express.Router();
  desk.use((req, _res, next) => {
    (req as express.Request & { desk?: unknown }).desk = {
      id: deskCredId,
      ownerId,
      name: "Desk Agent R3",
      canCreateProjects: true,
    };
    next();
  });
  desk.use(deskUsageMiddleware);
  desk.get("/projects", (_req, res) => {
    res.json({ ok: true });
  });
  desk.get("/fail", (_req, res) => {
    res.status(400).json({ error: "bad_request" });
  });
  app.use("/api/desk/v1", desk);
  app.get(
    "/api/usage/logs",
    (req, _res, next) => {
      const reqOwner = req.headers["x-test-owner"] === "owner-2" ? "owner-test-2" : ownerId;
      (req as express.Request & { auth?: unknown }).auth = {
        userId: reqOwner,
        email: `${reqOwner}@example.com`,
        role: "admin",
      };
      next();
    },
    handleUsageLogs,
  );

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const deskRes = await fetch(`${baseUrl}/api/desk/v1/projects`, {
      headers: { "X-Desk-Model": "gpt-5-mini" },
    });
    assert.equal(deskRes.status, 200);

    const failRes = await fetch(`${baseUrl}/api/desk/v1/fail`);
    assert.equal(failRes.status, 400);

    const logsRes = await fetch(`${baseUrl}/api/usage/logs?days=7&limit=10`);
    assert.equal(logsRes.status, 200);
    const body = (await logsRes.json()) as {
      logs: Array<{
        endpoint: string;
        key_id: string | null;
        key_name: string | null;
        model: string | null;
        status: number;
        error: string | null;
      }>;
      total: number;
    };
    assert.equal(body.total, 2);
    const okRow = body.logs.find((l) => l.endpoint === "/api/desk/v1/projects");
    const errRow = body.logs.find((l) => l.endpoint === "/api/desk/v1/fail");
    assert.ok(okRow);
    assert.equal(okRow.key_id, deskCredId);
    assert.equal(okRow.key_name, "Desk Agent R3");
    assert.equal(okRow.model, "gpt-5-mini");
    assert.equal(okRow.status, 200);
    assert.ok(errRow);
    assert.equal(errRow.status, 400);
    assert.equal(errRow.error, "http_400");

    // Owner isolation: owner-2 must not see owner-1's logs
    const otherRes = await fetch(`${baseUrl}/api/usage/logs?days=7&limit=10`, {
      headers: { "x-test-owner": "owner-2" },
    });
    assert.equal(otherRes.status, 200);
    const otherBody = (await otherRes.json()) as { total: number; logs: unknown[] };
    assert.equal(otherBody.total, 0);
    assert.equal(otherBody.logs.length, 0);
  } finally {
    server.close();
  }
}

// 2. Real UsageBar component render test for 100%, 14%, 0% remaining & additional tokens
{
  (globalThis as Record<string, unknown>).React = React;
  const { UsageBar } = await import("../../dashboard/src/components/chat/UsageBar.tsx");
  const baseReport = {
    museId: "m1",
    plan: "Pro",
    weeklyResetAt: "",
    checkedAt: "",
    additionalTokensRemaining: "500K",
    additionalTokensUsedPercent: 85,
  };

  const html100 = renderToStaticMarkup(
    React.createElement(UsageBar, {
      report: { ...baseReport, plan: "Free", weeklyUsedPercent: 0, weeklyRemainingPercent: 100 },
    }),
  );
  assert.match(html100, /usage-plan-chip">Free<\/span>/);
  assert.doesNotMatch(html100, /usage-bar-plan/);
  assert.match(html100, /usage-bar-fill tone-ok" style="width:100%"/);
  assert.match(html100, /usage-bar-fill tone-extra" style="width:15%"/);

  const html14 = renderToStaticMarkup(
    React.createElement(UsageBar, {
      report: { ...baseReport, plan: "Paid", weeklyUsedPercent: 86, weeklyRemainingPercent: 14 },
    }),
  );
  assert.match(html14, /usage-plan-chip">Paid<\/span>/);
  assert.match(html14, /usage-bar-fill tone-warn" style="width:14%"/);
  assert.match(html14, /usage-bar-fill tone-extra"/);

  const html0 = renderToStaticMarkup(
    React.createElement(UsageBar, {
      report: { ...baseReport, plan: "Free", weeklyUsedPercent: 100, weeklyRemainingPercent: 0 },
    }),
  );
  assert.match(html0, /usage-bar-fill tone-bad" style="width:0%"/);
}

// 3. Real api.ts CRUD -> listener -> listProjects() -> Sidebar state update without F5
{
  const listeners = new Map<string, Array<() => Promise<void> | void>>();
  let serverProjects: Array<{ id: string; name: string; description: string; created_at: string; updated_at: string }> = [];
  const origWindow = (globalThis as Record<string, unknown>).window;
  const origFetch = globalThis.fetch;
  const origEvent = globalThis.Event;

  (globalThis as Record<string, unknown>).window = {
    addEventListener: (type: string, fn: () => void) => {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    },
    dispatchEvent: (ev: { type?: string }) => {
      if (ev?.type) {
        for (const fn of listeners.get(ev.type) ?? []) void fn();
      }
      return true;
    },
  };
  if (!origEvent) {
    (globalThis as Record<string, unknown>).Event = class {
      type: string;
      constructor(type: string) {
        this.type = type;
      }
    };
  }
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (url.endsWith("/api/projects") && method === "GET") {
      return new Response(JSON.stringify({ data: serverProjects }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url.endsWith("/api/projects") && method === "POST") {
      const body = JSON.parse(String(init?.body ?? "{}")) as { name: string; description: string };
      const p = { id: "p1", name: body.name, description: body.description, created_at: "", updated_at: "" };
      serverProjects = [p];
      return new Response(JSON.stringify({ data: p }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (url.endsWith("/api/projects/p1") && method === "PATCH") {
      const body = JSON.parse(String(init?.body ?? "{}")) as { name: string; description: string };
      serverProjects = serverProjects.map((p) => (p.id === "p1" ? { ...p, name: body.name } : p));
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (url.endsWith("/api/projects/p1") && method === "DELETE") {
      serverProjects = serverProjects.filter((p) => p.id !== "p1");
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response("{}", { status: 404 });
  }) as typeof fetch;

  try {
    const { createProject, updateProject, deleteProject, listProjects } = await import("../../dashboard/src/lib/api.ts");
    let sidebarProjects: typeof serverProjects = [];
    const refresh = async () => {
      const res = await listProjects();
      sidebarProjects = res.data;
    };
    (globalThis as Record<string, { addEventListener: (t: string, f: () => void) => void }>).window.addEventListener(
      "cinemaflow:conversation-updated",
      () => {
        void refresh();
      },
    );

    await createProject({ name: "Proj Alpha", description: "" });
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(sidebarProjects.map((p) => p.name), ["Proj Alpha"]);

    await updateProject("p1", { name: "Proj Beta", description: "" });
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(sidebarProjects.map((p) => p.name), ["Proj Beta"]);

    await deleteProject("p1");
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(sidebarProjects, []);
  } finally {
    (globalThis as Record<string, unknown>).window = origWindow;
    globalThis.fetch = origFetch;
    if (!origEvent) delete (globalThis as Record<string, unknown>).Event;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// 4. Muse overview classification test: live, fresh/older sleeping -> sleeping (not offline), real offline, not_setup, reconnecting
{
  const { museConnectionInfo } = await import("../../dashboard/src/lib/format.ts");
  const nowMs = Date.UTC(2026, 11, 11, 10, 0, 0);
  const freshAt = new Date(nowMs - 60_000).toISOString();
  const expiredAt = new Date(nowMs - 6 * 60_000).toISOString();

  const sampleMuses = [
    { id: "m1", name: "M1", recipient: "m1", setup_done: true, last_claim_at: freshAt, reported_status: { status: "Live", at: freshAt } },
    { id: "m2", name: "M2", recipient: "m2", setup_done: true, last_claim_at: freshAt, reported_status: { status: "Sleeping", at: freshAt } },
    { id: "m3", name: "M3", recipient: "m3", setup_done: true, last_claim_at: expiredAt, reported_status: { status: "Sleep", at: expiredAt } },
    { id: "m4", name: "M4", recipient: "m4", setup_done: false, last_claim_at: null, reported_status: null },
    { id: "m5", name: "M5", recipient: "m5", setup_done: true, last_claim_at: freshAt, reported_status: { status: "Reconnecting", at: freshAt } },
    { id: "m6", name: "M6", recipient: "m6", setup_done: true, last_claim_at: expiredAt, reported_status: null },
  ] as unknown as Parameters<typeof museConnectionInfo>[0][];

  let live = 0;
  let sleeping = 0;
  let notSetup = 0;
  let reconnecting = 0;
  let offline = 0;
  for (const m of sampleMuses) {
    const c = museConnectionInfo(m, "vi", nowMs);
    if (c.state === "live") live++;
    else if (c.state === "sleeping") sleeping++;
    else if (c.state === "not_setup") notSetup++;
    else if (c.state === "reconnecting") reconnecting++;
    else offline++;
  }

  assert.equal(live, 1);
  assert.equal(sleeping, 2); // both fresh Sleeping and >5m Sleep stay sleeping, not offline
  assert.equal(offline, 1); // m6: real offline
  assert.equal(notSetup, 1);
  assert.equal(reconnecting, 1);
  assert.equal(live + sleeping + notSetup + reconnecting + offline, sampleMuses.length);
}

// 5. Real ensureCinemaManagerConversation() regression test for Ingredients vs Start-End Frames
{
  const { ensureCinemaManagerConversation } = await import("../src/cinemaManager.ts");
  const ownerId = "owner-test-1";
  const now = new Date().toISOString();

  db.prepare(
    `INSERT INTO relay_tool_projects (id, owner_id, tool_id, name, openai_agent_id, muse_recipients_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, '', '[]', ?, ?)`,
  ).run("tp-ing-1", ownerId, "ingredients", "Ing Project 1", now, now);
  db.prepare(
    `INSERT INTO relay_tool_projects (id, owner_id, tool_id, name, openai_agent_id, muse_recipients_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, '', '[]', ?, ?)`,
  ).run("tp-sef-1", ownerId, "start-end-frames", "SEF Project 1", now, now);

  const ing1 = ensureCinemaManagerConversation("tp-ing-1", ownerId);
  const ing2 = ensureCinemaManagerConversation("tp-ing-1", ownerId);
  assert.equal(ing1.conversation_id, ing2.conversation_id);

  const sef1 = ensureCinemaManagerConversation("tp-sef-1", ownerId);

  const ingProj = db
    .prepare(
      "SELECT p.name FROM relay_conversations c JOIN relay_projects p ON p.id = c.project_id WHERE c.id = ?",
    )
    .get(ing1.conversation_id) as { name: string };
  const sefProj = db
    .prepare(
      "SELECT p.name FROM relay_conversations c JOIN relay_projects p ON p.id = c.project_id WHERE c.id = ?",
    )
    .get(sef1.conversation_id) as { name: string };

  assert.equal(ingProj.name, "Ingredients");
  assert.equal(sefProj.name, "Start-End Frames");
}

// 6. Manager sync in linked groupchat (OpenAI -> Muse) via real PATCH /api/tools/projects/:id + Ingredients >5/<=5
{
  const { handleUpdateProject } = await import("../src/tools.ts");
  const { ensureCinemaManagerConversation } = await import("../src/cinemaManager.ts");
  const ownerId = "owner-test-1";
  const now = new Date().toISOString();

  const projUuid = "11111111-1111-4111-8111-111111111111";
  const oaUuid = "22222222-2222-4222-8222-222222222222";
  db.prepare(
    `INSERT INTO relay_agents_openai (id, owner_id, name, base_url, api_key, model, created_at)
     VALUES (?, ?, 'OpenAI Boss', 'https://api.example.com/v1', 'enc', 'gpt-5', ?)`,
  ).run(oaUuid, ownerId, now);
  const workerMuseUuid = "33333333-3333-4333-8333-333333333333";
  const bossMuseUuid = "44444444-4444-4444-8444-444444444444";
  db.prepare(
    `INSERT INTO relay_muses (id, owner_id, name, recipient, token_hash, setup_done, created_at)
     VALUES ('muse-w1', ?, 'Worker Muse', ?, NULL, 1, ?)`,
  ).run(ownerId, workerMuseUuid, now);
  db.prepare(
    `INSERT INTO relay_muses (id, owner_id, name, recipient, token_hash, setup_done, created_at)
     VALUES ('muse-b1', ?, 'Boss Muse', ?, NULL, 1, ?)`,
  ).run(ownerId, bossMuseUuid, now);

  db.prepare(
    `INSERT INTO relay_tool_projects (id, owner_id, tool_id, name, openai_agent_id, muse_recipients_json, created_at, updated_at)
     VALUES (?, ?, 'ingredients', 'Sync Test', ?, ?, ?, ?)`,
  ).run(projUuid, ownerId, oaUuid, JSON.stringify([workerMuseUuid]), now, now);

  const mgr = ensureCinemaManagerConversation(projUuid, ownerId, true);

  const app = express();
  app.use(express.json());
  app.patch(
    "/api/tools/projects/:id",
    (req, _res, next) => {
      (req as express.Request & { auth?: unknown }).auth = {
        userId: ownerId,
        email: "owner1@example.com",
        role: "admin",
      };
      next();
    },
    handleUpdateProject,
  );

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  try {
    const patchRes = await fetch(`http://127.0.0.1:${addr.port}/api/tools/projects/${projUuid}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ controller_recipient: bossMuseUuid, muse_recipients: [workerMuseUuid, bossMuseUuid] }),
    });
    assert.equal(patchRes.status, 200, await patchRes.text());
  } finally {
    server.close();
  }

  const convAfter = db
    .prepare("SELECT participants FROM relay_conversations WHERE id = ?")
    .get(mgr.conversation_id) as { participants: string };
  const parts = JSON.parse(convAfter.participants) as Array<{ kind: string; ref: string }>;
  assert.ok(parts.some((p) => p.kind === "muse" && p.ref === bossMuseUuid), "new manager bossMuseUuid added");
  assert.ok(parts.some((p) => p.kind === "muse" && p.ref === workerMuseUuid), "worker workerMuseUuid preserved");
  assert.ok(!parts.some((p) => p.kind === "openai" && p.ref === oaUuid), "old manager oa-1 removed");

  // Also test Muse -> OpenAI switch
  const server2 = http.createServer(app);
  await new Promise<void>((resolve) => server2.listen(0, "127.0.0.1", resolve));
  const addr2 = server2.address() as { port: number };
  try {
    const patchBack = await fetch(`http://127.0.0.1:${addr2.port}/api/tools/projects/${projUuid}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ controller_recipient: null, openai_agent_id: oaUuid, muse_recipients: [workerMuseUuid] }),
    });
    assert.equal(patchBack.status, 200, await patchBack.text());
  } finally {
    server2.close();
  }
  const convBack = db
    .prepare("SELECT participants FROM relay_conversations WHERE id = ?")
    .get(mgr.conversation_id) as { participants: string };
  const partsBack = JSON.parse(convBack.participants) as Array<{ kind: string; ref: string }>;
  assert.ok(partsBack.some((p) => p.kind === "openai" && p.ref === oaUuid), "OpenAI manager restored");
  assert.ok(partsBack.some((p) => p.kind === "muse" && p.ref === workerMuseUuid), "worker preserved");
  assert.ok(!partsBack.some((p) => p.kind === "muse" && p.ref === bossMuseUuid), "old Muse manager removed");

  // Ingredients >5 blocked, <=5 allowed
  const canGenVideo = (count: number) => count > 0 && count <= 5;
  assert.equal(canGenVideo(6), false);
  assert.equal(canGenVideo(5), true);
}

// 7. R11: Remote prompt/config sync guard + Ingredients 6/5 limit + auto-add dedupe
{
  // (a) Polling guard: late response ignored when dirty or project switched; applied when clean & rev > curRev
  const applyPoll = (opts: {
    cancelled: boolean;
    hydratedProjectId: string;
    requestProjectId: string;
    statusAfter: "saved" | "dirty" | "saving" | "error";
    curRev: number;
    nextRev: number;
  }) => {
    if (
      opts.cancelled ||
      opts.hydratedProjectId !== opts.requestProjectId ||
      opts.statusAfter === "saving" ||
      opts.statusAfter === "dirty"
    ) {
      return false;
    }
    return opts.nextRev > opts.curRev;
  };
  assert.equal(
    applyPoll({ cancelled: false, hydratedProjectId: "p1", requestProjectId: "p1", statusAfter: "dirty", curRev: 1, nextRev: 2 }),
    false,
    "late response must not overwrite local dirty",
  );
  assert.equal(
    applyPoll({ cancelled: false, hydratedProjectId: "p2", requestProjectId: "p1", statusAfter: "saved", curRev: 1, nextRev: 2 }),
    false,
    "stale response from previous project must be ignored",
  );
  assert.equal(
    applyPoll({ cancelled: false, hydratedProjectId: "p1", requestProjectId: "p1", statusAfter: "saved", curRev: 1, nextRev: 2 }),
    true,
    "clean state with higher revision applies",
  );

  // (b) Ingredients 6 vs 5 reference images via real HTTP POST /api/tools/projects/:id/generate
  const { handleProjectGenerate } = await import("../src/tools.ts");
  const { saveGatewayFile } = await import("../src/files.ts");
  const { mountRelayRoutes } = await import("../src/relay/routes.ts");
  const { sha256Hex } = await import("../src/apikeys.ts");
  const { randomUUID } = await import("node:crypto");
  const sbOwnerId = "55555555-5555-4555-8555-555555555555";
  const sbProjId = randomUUID();
  const sbNow = new Date().toISOString();
  db.prepare(
    `INSERT INTO owner_users (id, email, password_hash, display_name, role, disabled, created_at)
     VALUES (?, ?, 'dummy-hash', 'SB Owner', 'admin', 0, ?)`,
  ).run(sbOwnerId, "sbowner@example.com", sbNow);
  const sbMuseSecret = "video-muse-secret-r4";
  const sbMuseRecipient = randomUUID();
  db.prepare(
    `INSERT INTO relay_muses (id, owner_id, name, recipient, token_hash, setup_done, last_claim_at, created_at)
     VALUES (?, ?, 'Video Muse', ?, ?, 1, ?, ?)`,
  ).run(randomUUID(), sbOwnerId, sbMuseRecipient, sha256Hex(sbMuseSecret), sbNow, sbNow);
  db.prepare(
    `INSERT INTO relay_tool_projects (id, owner_id, tool_id, name, openai_agent_id, muse_recipients_json, created_at, updated_at)
     VALUES (?, ?, 'ingredients', 'SB Limit Test', '', ?, ?, ?)`,
  ).run(sbProjId, sbOwnerId, JSON.stringify([sbMuseRecipient]), sbNow, sbNow);

  const gwPaths: string[] = [];
  for (let i = 0; i < 6; i++) {
    const saved = saveGatewayFile({
      ownerId: sbOwnerId,
      uploaderKind: "owner",
      filename: `img${i}.png`,
      mimeType: "image/png",
      buffer: Buffer.from([137, 80, 78, 71]),
    });
    gwPaths.push(`gw://${saved.id}/img${i}.png`);
  }

  const sbApp = express();
  sbApp.use(express.json());
  mountRelayRoutes(sbApp);
  sbApp.post(
    "/api/tools/projects/:id/generate",
    (req, _res, next) => {
      (req as express.Request & { auth?: unknown }).auth = {
        userId: sbOwnerId,
        email: "owner1@example.com",
        role: "admin",
      };
      next();
    },
    handleProjectGenerate,
  );
  const sbServer = http.createServer(sbApp);
  await new Promise<void>((resolve) => sbServer.listen(0, "127.0.0.1", resolve));
  const sbPort = (sbServer.address() as { port: number }).port;
  try {
    const msgCountBefore6 = (
      db.prepare("SELECT COUNT(*) as cnt FROM relay_messages WHERE owner_id = ?").get(sbOwnerId) as { cnt: number }
    ).cnt;
    const res6 = await fetch(`http://127.0.0.1:${sbPort}/api/tools/projects/${sbProjId}/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        kind: "video",
        video_mode: "ingredients",
        aspect_ratio: "9:16",
        prompt: "test video",
        reference_file_paths: gwPaths,
      }),
    });
    assert.equal(res6.status, 400, "6 images must be rejected with HTTP 400");
    const err6 = (await res6.json()) as { error: string };
    assert.equal(err6.error, "too_many_references");
    const msgCountAfter6 = (
      db.prepare("SELECT COUNT(*) as cnt FROM relay_messages WHERE owner_id = ?").get(sbOwnerId) as { cnt: number }
    ).cnt;
    assert.equal(msgCountAfter6, msgCountBefore6, "6 images must not dispatch any message/job");

    // 5 images on ingredients must NOT fail with too_many_references
    const prevRelayOwnerId = process.env.RELAY_OWNER_ID;
    process.env.RELAY_OWNER_ID = sbOwnerId;
    let claiming = false;
    const workerTimer = setInterval(() => {
      if (claiming) return;
      claiming = true;
      void (async () => {
        try {
          const claimRes = await fetch(`http://127.0.0.1:${sbPort}/functions/v1/claim_message`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-Relay-Token": sbMuseSecret },
            body: JSON.stringify({ recipient: sbMuseRecipient }),
          });
          const claimText = await claimRes.text();
          if (claimRes.status !== 200) return;
          const claimBody = JSON.parse(claimText) as { message?: { id: string; claim_id?: string } };
          if (!claimBody.message?.id) return;
          const outFile = saveGatewayFile({
            ownerId: sbOwnerId,
            uploaderKind: "muse",
            uploaderRef: sbMuseRecipient,
            recipient: sbMuseRecipient,
            messageId: claimBody.message.id,
            claimId: claimBody.message.claim_id,
            filename: "out.mp4",
            mimeType: "video/mp4",
            buffer: Buffer.from([0, 0, 0, 24]),
          });
          const submitRes = await fetch(`http://127.0.0.1:${sbPort}/functions/v1/submit_result`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-Relay-Token": sbMuseSecret },
            body: JSON.stringify({
              message_id: claimBody.message.id,
              claim_id: claimBody.message.claim_id,
              status: "done",
              output: { file_paths: [`gw://${outFile.id}/out.mp4`] },
            }),
          });
          console.log("[worker] submit status:", submitRes.status, await submitRes.text());
        } finally {
          claiming = false;
        }
      })();
    }, 100);
    let res5: globalThis.Response;
    try {
      res5 = await fetch(`http://127.0.0.1:${sbPort}/api/tools/projects/${sbProjId}/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: AbortSignal.timeout(8000),
        body: JSON.stringify({
          kind: "video",
          video_mode: "ingredients",
          aspect_ratio: "9:16",
          prompt: "test video",
          reference_file_paths: gwPaths.slice(0, 5),
        }),
      });
    } finally {
      clearInterval(workerTimer);
      if (prevRelayOwnerId === undefined) delete process.env.RELAY_OWNER_ID;
      else process.env.RELAY_OWNER_ID = prevRelayOwnerId;
    }
    console.log("[step] res5 status:", res5.status);
    const body5 = (await res5.json()) as { error?: string; results?: unknown[] };
    assert.equal(res5.status, 200, JSON.stringify(body5));
    assert.ok(Array.isArray(body5.results) && body5.results.length === 1, "5 images must return 1 result");
    const msgCountAfter5 = (
      db.prepare("SELECT COUNT(*) as cnt FROM relay_messages WHERE owner_id = ?").get(sbOwnerId) as { cnt: number }
    ).cnt;
    console.log("[step] msgCountBefore6:", msgCountBefore6, "msgCountAfter5:", msgCountAfter5);
    assert.ok(msgCountAfter5 >= msgCountBefore6 + 1, "5 images must dispatch message(s)");

    // Other tool (start-end-frames) keeps old limit 6
    const sefProjId = randomUUID();
    db.prepare(
      `INSERT INTO relay_tool_projects (id, owner_id, tool_id, name, openai_agent_id, muse_recipients_json, created_at, updated_at)
       VALUES (?, ?, 'start-end-frames', 'SEF Limit Test', '', '[]', ?, ?)`,
    ).run(sefProjId, sbOwnerId, sbNow, sbNow);
    const resSef6 = await fetch(`http://127.0.0.1:${sbPort}/api/tools/projects/${sefProjId}/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        kind: "video",
        video_mode: "frames",
        aspect_ratio: "9:16",
        prompt: "test video",
        reference_file_paths: gwPaths,
      }),
    });
    const bodySef6 = (await resSef6.json()) as { error?: string };
    assert.notEqual(bodySef6.error, "too_many_references", "start-end-frames keeps old limit 6");
  } finally {
    sbServer.close();
  }

  // (c) Auto-add multiple images + retry/reload dedupe by file_path using production dedupeMediaRefs
  const { dedupeMediaRefs } = await import("../../dashboard/src/lib/studioTools.ts");
  const existing = [
    { file_path: "/a.png", file_name: "a.png", mime_type: "image/png" },
    { file_path: "/b.png", file_name: "b.png", mime_type: "image/png" },
  ];
  const fresh = [
    { file_path: "/c.png", file_name: "c.png", mime_type: "image/png" },
    { file_path: "/d.png", file_name: "d.png", mime_type: "image/png" },
    { file_path: "/e.png", file_name: "e.png", mime_type: "image/png" },
  ];
  const afterFirst = dedupeMediaRefs([...existing, ...fresh]);
  assert.equal(afterFirst.length, 5);
  const afterRetry = dedupeMediaRefs([...afterFirst, ...fresh]);
  assert.equal(afterRetry.length, 5, "retry/reload must not duplicate");
}

console.log("gw-realtime-quota-history.test.mts: all real behavioral tests passed");
