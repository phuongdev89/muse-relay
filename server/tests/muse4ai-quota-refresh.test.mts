import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { createMuse4aiJob, Muse4aiApiError } from "../src/muse4ai/client.js";
import {
  Muse4aiQuotaError,
  refreshMuse4aiQuota,
  resolveDesktopQuotaConfig,
  selectAccountForQuotaRefresh,
} from "../src/muse4ai/quotaRefresh.js";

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

test("resolveDesktopQuotaConfig distinguishes missing config from non-HTTP(S) or malformed URL", async () => {
  const prevUrl = process.env.MUSE4AI_DESKTOP_URL;
  const prevKey = process.env.MUSE4AI_DESKTOP_MIRROR_KEY;
  try {
    delete process.env.MUSE4AI_DESKTOP_URL;
    delete process.env.MUSE4AI_DESKTOP_MIRROR_KEY;
    const missing = resolveDesktopQuotaConfig();
    assert.equal(missing.ok, false);
    if (!missing.ok) assert.equal(missing.code, "muse4ai_quota_desktop_unconfigured");

    process.env.MUSE4AI_DESKTOP_URL = "ftp://127.0.0.1:47821";
    process.env.MUSE4AI_DESKTOP_MIRROR_KEY = "msk_test_dummy";
    const ftpUrl = resolveDesktopQuotaConfig();
    assert.equal(ftpUrl.ok, false);
    if (!ftpUrl.ok) {
      assert.equal(ftpUrl.code, "muse4ai_quota_desktop_invalid_url");
      assert.match(ftpUrl.reason, /http:\/\/ or https:\/\//);
    }
    await assert.rejects(
      () => refreshMuse4aiQuota("acc-1"),
      (err: unknown) =>
        err instanceof Muse4aiQuotaError &&
        err.status === 503 &&
        err.code === "muse4ai_quota_desktop_invalid_url",
    );

    process.env.MUSE4AI_DESKTOP_URL = "http://127.0.0.1:47821";
    const validHttp = resolveDesktopQuotaConfig();
    assert.equal(validHttp.ok, true);
    if (validHttp.ok) assert.equal(validHttp.origin.origin, "http://127.0.0.1:47821");

    process.env.MUSE4AI_DESKTOP_URL = "https://127.0.0.1:47822/extra";
    const withPath = resolveDesktopQuotaConfig();
    assert.equal(withPath.ok, false);
    if (!withPath.ok) assert.equal(withPath.code, "muse4ai_quota_desktop_invalid_url");

    process.env.MUSE4AI_DESKTOP_URL = "https://127.0.0.1:47822";
    const valid = resolveDesktopQuotaConfig();
    assert.equal(valid.ok, true);
    if (valid.ok) assert.equal(valid.origin.origin, "https://127.0.0.1:47822");
  } finally {
    if (prevUrl === undefined) delete process.env.MUSE4AI_DESKTOP_URL;
    else process.env.MUSE4AI_DESKTOP_URL = prevUrl;
    if (prevKey === undefined) delete process.env.MUSE4AI_DESKTOP_MIRROR_KEY;
    else process.env.MUSE4AI_DESKTOP_MIRROR_KEY = prevKey;
  }
});

test("createMuse4aiJob backs off on 429 rate_limited using Retry-After and keeps Idempotency-Key", async () => {
  const seenKeys: string[] = [];
  let mode: "recover" | "exhaust" = "recover";
  const server = createServer((req, res) => {
    if (req.method === "POST" && req.url === "/v1/jobs") {
      seenKeys.push(String(req.headers["idempotency-key"] ?? ""));
      if (mode === "recover" && seenKeys.length === 1) {
        res.writeHead(429, {
          "Content-Type": "application/problem+json",
          "Retry-After": "0",
        });
        res.end(JSON.stringify({ code: "rate_limited", retryAfterS: 0 }));
        return;
      }
      if (mode === "exhaust") {
        res.writeHead(429, {
          "Content-Type": "application/problem+json",
          "Retry-After": "2",
        });
        res.end(JSON.stringify({ code: "rate_limited", retryAfterS: 2 }));
        return;
      }
      res.writeHead(201, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          jobs: [
            {
              id: "m4a-job-1",
              kind: "image",
              status: "queued",
              account: "alpha@example.org",
              conversation_id: null,
              result: null,
              error: null,
              note: null,
              outputs: [],
            },
          ],
        }),
      );
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const port = (server.address() as AddressInfo).port;
    const connection = {
      id: "conn-429-test",
      origin: `http://127.0.0.1:${port}`,
      apiKey: "msk_test_dummy",
    };

    const job = await createMuse4aiJob(
      {
        kind: "image",
        prompt: "test prompt",
        account: "alpha@example.org",
        idempotencyKey: "idem-429-key",
      },
      connection,
    );
    assert.equal(job.id, "m4a-job-1");
    assert.deepEqual(seenKeys, ["idem-429-key", "idem-429-key"]);

    mode = "exhaust";
    seenKeys.length = 0;
    await assert.rejects(
      () =>
        createMuse4aiJob(
          {
            kind: "image",
            prompt: "test prompt",
            account: "alpha@example.org",
            idempotencyKey: "idem-429-exhaust",
          },
          connection,
        ),
      (err: unknown) =>
        err instanceof Muse4aiApiError &&
        err.status === 429 &&
        err.code === "rate_limited" &&
        err.retryAfterMs === 2_000,
    );
    assert.deepEqual(seenKeys, ["idem-429-exhaust", "idem-429-exhaust", "idem-429-exhaust"]);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
