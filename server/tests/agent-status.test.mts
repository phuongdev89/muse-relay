import assert from "node:assert/strict";
import test from "node:test";
import { isAwaitingTokenClaim, museConnectionInfo } from "../../dashboard/src/lib/format.ts";
import type { Muse } from "../../dashboard/src/types.ts";

const NOW = Date.parse("2026-12-11T01:00:00.000Z");

function baseMuse(overrides: Partial<Muse> = {}): Muse {
  return {
    recipient: "muse-1",
    name: "Nyx",
    owner_email: "owner@example.com",
    dropbox_root: "/nyx",
    capabilities: ["chat"],
    setup_done: true,
    last_claim_at: new Date(NOW - 30_000).toISOString(),
    token_rotated_at: null,
    ...overrides,
  } as Muse;
}

test("Waiting with fresh heartbeat is live and not awaiting token", () => {
  const muse = baseMuse({
    reported_status: { status: "Waiting", at: new Date(NOW - 20_000).toISOString() },
  });
  const info = museConnectionInfo(muse, "vi", NOW);
  assert.equal(info.state, "live");
  assert.equal(info.connected, true);
  assert.equal(info.shortLabel, "Waiting");
  assert.equal(isAwaitingTokenClaim(muse), false);
});

test("Live reported_status is live and not awaiting token", () => {
  const muse = baseMuse({
    reported_status: { status: "Live", at: new Date(NOW - 10_000).toISOString() },
  });
  const info = museConnectionInfo(muse, "vi", NOW);
  assert.equal(info.state, "live");
  assert.equal(info.connected, true);
  assert.equal(isAwaitingTokenClaim(muse), false);
});

test("Stale reported_status (> 5 min) falls back to offline/Error", () => {
  const muse = baseMuse({
    reported_status: { status: "Waiting", at: new Date(NOW - 6 * 60_000).toISOString() },
  });
  const info = museConnectionInfo(muse, "vi", NOW);
  assert.equal(info.state, "offline");
  assert.equal(info.connected, false);
  assert.equal(info.shortLabel, "Error");
  assert.equal(isAwaitingTokenClaim(muse), false);
});

test("Rotated token not yet claimed shows reconnecting and awaiting token", () => {
  const muse = baseMuse({
    last_claim_at: new Date(NOW - 120_000).toISOString(),
    token_rotated_at: new Date(NOW - 30_000).toISOString(),
  });
  const info = museConnectionInfo(muse, "vi", NOW);
  assert.equal(info.state, "reconnecting");
  assert.equal(info.connected, false);
  assert.equal(isAwaitingTokenClaim(muse), true);
});

test("Rotated token already claimed is live and not awaiting token", () => {
  const muse = baseMuse({
    token_rotated_at: new Date(NOW - 120_000).toISOString(),
    last_claim_at: new Date(NOW - 15_000).toISOString(),
  });
  const info = museConnectionInfo(muse, "vi", NOW);
  assert.equal(info.state, "live");
  assert.equal(info.connected, true);
  assert.equal(isAwaitingTokenClaim(muse), false);
});
