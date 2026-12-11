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

test("Sleeping and Sleep reported_status stay sleeping even after 5 min (not offline)", () => {
  for (const status of ["Sleeping", "sleep"]) {
    const freshMuse = baseMuse({
      reported_status: { status, at: new Date(NOW - 30_000).toISOString() },
    });
    const freshInfo = museConnectionInfo(freshMuse, "vi", NOW);
    assert.equal(freshInfo.state, "sleeping");
    assert.equal(freshInfo.connected, false);
    assert.equal(freshInfo.shortLabel, status);
    assert.equal(freshInfo.chipClass, "pending");

    const longSleepMuse = baseMuse({
      last_claim_at: new Date(NOW - 20 * 60_000).toISOString(),
      reported_status: { status, at: new Date(NOW - 15 * 60_000).toISOString() },
    });
    const longInfo = museConnectionInfo(longSleepMuse, "vi", NOW);
    assert.equal(longInfo.state, "sleeping");
    assert.equal(longInfo.connected, false);
    assert.equal(longInfo.shortLabel, status);
    assert.equal(longInfo.chipClass, "pending");
  }
});

test("Real offline Muses (reported offline or stale claim without sleep) remain offline", () => {
  const reportedOffline = baseMuse({
    reported_status: { status: "Offline", at: new Date(NOW - 10_000).toISOString() },
  });
  const reportedInfo = museConnectionInfo(reportedOffline, "vi", NOW);
  assert.equal(reportedInfo.state, "offline");
  assert.equal(reportedInfo.connected, false);
  assert.equal(reportedInfo.chipClass, "failed");

  const staleClaim = baseMuse({
    last_claim_at: new Date(NOW - 10 * 60_000).toISOString(),
    reported_status: null,
  });
  const staleInfo = museConnectionInfo(staleClaim, "vi", NOW);
  assert.equal(staleInfo.state, "offline");
  assert.equal(staleInfo.connected, false);
  assert.equal(staleInfo.chipClass, "failed");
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
