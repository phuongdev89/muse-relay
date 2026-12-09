import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, generateKeyPairSync } from "node:crypto";
import express from "express";
import { db, initSchema } from "../src/db.js";
import { mountPatches } from "../src/patches.js";
import { claimPatch } from "../src/relay/patches.js";
import { sha256Hex } from "../src/relay/crypto.js";

initSchema(db);

if (!process.env.PATCH_PRIVATE_KEY || !process.env.PATCH_PUBLIC_KEY) {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  process.env.PATCH_PRIVATE_KEY = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  process.env.PATCH_PUBLIC_KEY = publicKey.export({ type: "spki", format: "pem" }).toString();
}

function createTestApp(ownerId: string) {
  const app = express();
  mountPatches(app);
  return { app, ownerId };
}

function seedAdminSession(ownerId: string): string {
  const sessionToken = `sess-${randomUUID()}`;
  const nowIso = new Date().toISOString();
  const expIso = new Date(Date.now() + 3600_000).toISOString();
  db.prepare(
    `INSERT OR IGNORE INTO owner_users (id, email, password_hash, role, created_at)
     VALUES (?, ?, 'x', 'admin', ?)`,
  ).run(ownerId, `${ownerId}@test.local`, nowIso);
  db.prepare(
    `INSERT INTO owner_sessions (id, user_id, token_hash, created_at, expires_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(randomUUID(), ownerId, sha256Hex(sessionToken), nowIso, expIso, nowIso);
  return sessionToken;
}

async function callJson(
  app: express.Express,
  method: string,
  path: string,
  token: string,
  body?: unknown,
): Promise<{ status: number; data: Record<string, unknown> }> {
  const server = app.listen(0);
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  try {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const data = (await res.json()) as Record<string, unknown>;
    return { status: res.status, data };
  } finally {
    server.close();
  }
}

function seedMuse(ownerId: string, recipient: string, token: string) {
  db.prepare(
    `INSERT INTO relay_muses (id, owner_id, recipient, name, setup_done, token_hash)
     VALUES (?, ?, ?, ?, 1, ?)`,
  ).run(randomUUID(), ownerId, recipient, `Muse-${recipient.slice(0, 6)}`, sha256Hex(token));
}

function cleanupOwner(ownerId: string) {
  db.prepare("DELETE FROM relay_patch_results WHERE owner_id = ?").run(ownerId);
  db.prepare("DELETE FROM relay_patches WHERE owner_id = ?").run(ownerId);
  db.prepare("DELETE FROM relay_migrations WHERE owner_id = ?").run(ownerId);
  db.prepare("DELETE FROM relay_muses WHERE owner_id = ?").run(ownerId);
  db.prepare("DELETE FROM owner_sessions WHERE user_id = ?").run(ownerId);
}

test("default 30m claim TTL, custom claim TTL, and retry after expired claim", async () => {
  const ownerId = process.env.RELAY_OWNER_ID?.trim() || `test-owner-${randomUUID()}`;
  const recipient = randomUUID();
  const token = `tok-${randomUUID()}`;
  const { app } = createTestApp(ownerId);
  const adminToken = seedAdminSession(ownerId);

  try {
    seedMuse(ownerId, recipient, token);

    // 1. Default claim_ttl_minutes = 30
    const resDefault = await callJson(app, "POST", "/api/patches/migrations", adminToken, {
      semver: "1.0.1",
      direction: "upgrade",
      prompt: "Apply default TTL patch",
    });
    assert.equal(resDefault.status, 201, JSON.stringify(resDefault.data));
    const mig1 = resDefault.data.migration as { id: string; claim_ttl_minutes: number };
    assert.equal(mig1.claim_ttl_minutes, 30);

    const claim1 = claimPatch({ relayToken: token });
    assert.equal(claim1.status, 200);
    const patch1 = claim1.body.patch as { id: string; claim_expires_at: string };
    assert.ok(patch1, JSON.stringify({ sync: resDefault.data.sync, claim1: claim1.body, rows: db.prepare("SELECT status, claim_expires_at FROM relay_patches WHERE owner_id = ?").all(ownerId) }));
    const ttl1Min = (Date.parse(patch1.claim_expires_at) - Date.now()) / 60_000;
    assert.ok(ttl1Min > 28 && ttl1Min <= 30.5, `expected ~30m TTL, got ${ttl1Min}`);

    // 2. Simulate expired claim while still in 'processing' status, then retry
    const pastIso = new Date(Date.now() - 60_000).toISOString();
    db.prepare(
      `UPDATE relay_patches SET claim_expires_at = ? WHERE id = ? AND owner_id = ?`,
    ).run(pastIso, patch1.id, ownerId);

    const retryRes = await callJson(app, "POST", "/api/patches/retry", adminToken, {
      migration_id: mig1.id,
      recipient,
    });
    assert.equal(retryRes.status, 200);
    assert.equal(retryRes.data.queued, 1);

    // Muse should be able to claim the retried patch again
    const claimRetry = claimPatch({ relayToken: token });
    assert.equal(claimRetry.status, 200);
    const patchRetry = claimRetry.body.patch as { id: string } | null;
    assert.ok(patchRetry, "expected retried patch to be claimable");
    assert.equal(patchRetry.id, patch1.id);

    // Mark first patch applied so sequence can advance
    db.prepare(
      `UPDATE relay_patches SET status = 'applied', completed_at = ? WHERE id = ?`,
    ).run(new Date().toISOString(), patch1.id);

    // 3. Custom claim_ttl_minutes = 5
    const resCustom = await callJson(app, "POST", "/api/patches/migrations", adminToken, {
      semver: "1.0.2",
      direction: "upgrade",
      prompt: "Apply custom 5m TTL patch",
      claim_ttl_minutes: 5,
    });
    assert.equal(resCustom.status, 201);
    const mig2 = resCustom.data.migration as { id: string; claim_ttl_minutes: number };
    assert.equal(mig2.claim_ttl_minutes, 5);

    const claim2 = claimPatch({ relayToken: token });
    assert.equal(claim2.status, 200);
    const patch2 = claim2.body.patch as { id: string; claim_expires_at: string };
    assert.ok(patch2, "expected second patch to be claimed");
    const ttl2Min = (Date.parse(patch2.claim_expires_at) - Date.now()) / 60_000;
    assert.ok(ttl2Min > 3.5 && ttl2Min <= 5.5, `expected ~5m TTL, got ${ttl2Min}`);
  } finally {
    cleanupOwner(ownerId);
  }
});
