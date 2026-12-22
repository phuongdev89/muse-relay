import assert from "node:assert/strict";
import test from "node:test";
import { selectAccountForQuotaRefresh } from "../src/muse4ai/quotaRefresh.js";

test("quota refresh waits an hour from activity or quota read and picks one oldest idle account", () => {
  const hour = 3_600_000;
  const now = 12 * hour;
  const accounts = [
    { id: "recently-connected", state: "ready", lastActiveAt: now - hour + 1 },
    { id: "recently-read", state: "ready", quota: { readAt: now - hour + 1 } },
    { id: "recently-failed", state: "ready", quota: { checkedAt: now - hour + 1 } },
    { id: "busy", state: "busy", lastActiveAt: 0 },
    { id: "in-flight", state: "ready", quotaReading: true },
    { id: "working", state: "ready", currentJobId: "job" },
    { id: "loading", state: "ready", profileLoading: true },
    { id: "failed-request", state: "ready", lastActiveAt: 0 },
    { id: "eligible", state: "ready", lastActiveAt: now - hour },
    { id: "oldest", state: "ready", lastActiveAt: now - 2 * hour },
  ];
  const attempts = new Map([["failed-request", now - 1]]);
  assert.equal(selectAccountForQuotaRefresh(accounts, now, attempts)?.id, "oldest");
  attempts.set("oldest", now);
  assert.equal(selectAccountForQuotaRefresh(accounts, now + 60_000, attempts)?.id, "eligible");
  attempts.set("eligible", now + 60_000);
  assert.equal(selectAccountForQuotaRefresh(accounts, now, attempts), undefined);
});
