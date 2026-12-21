import assert from "node:assert/strict";
import test from "node:test";
import { normalizeMuseCookiesInput } from "../src/muse4ai/cookies.js";

test("normalizeMuseCookiesInput strips extra fields, off-domain/expired cookies, and normalizes sameSite", () => {
  const now = 1_700_000_000;
  const exportList: Array<Record<string, unknown>> = [
    // 260 off-domain cookies that would exceed M4A's 250-cookie cap if not filtered
    ...Array.from({ length: 260 }, (_, idx) => ({
      name: `other_${idx}`,
      value: "val",
      domain: ".google.com",
      sameSite: null,
    })),
    // Expired muse.ai cookie
    {
      name: "expired_ck",
      value: "old",
      domain: ".muse.ai",
      expirationDate: now - 10,
      sameSite: "Lax",
    },
    // Valid muse.ai cookie with extra browser-export fields and null sameSite
    {
      name: "session_id",
      value: "abc123",
      domain: ".muse.ai",
      path: "/",
      secure: true,
      httpOnly: true,
      hostOnly: false,
      expirationDate: now + 3600,
      sameSite: null,
      storeId: "0",
      session: false,
      partitionKey: { topLevelSite: "https://muse.ai" },
    },
    // Valid muse.ai cookie with TitleCase sameSite
    {
      name: "csrf",
      value: "xyz",
      domain: "muse.ai",
      sameSite: "Lax",
    },
  ];

  const normalized = normalizeMuseCookiesInput(JSON.stringify(exportList, null, 2), now);
  const parsed = JSON.parse(normalized) as Array<Record<string, unknown>>;
  assert.equal(parsed.length, 2);
  assert.deepEqual(parsed[0], {
    name: "session_id",
    value: "abc123",
    domain: ".muse.ai",
    path: "/",
    secure: true,
    httpOnly: true,
    hostOnly: false,
    expirationDate: now + 3600,
  });
  assert.deepEqual(parsed[1], {
    name: "csrf",
    value: "xyz",
    domain: "muse.ai",
    sameSite: "lax",
  });
});

test("normalizeMuseCookiesInput normalizes Cookie header strings and rejects invalid input", () => {
  assert.equal(
    normalizeMuseCookiesInput("  Cookie:  a=1 ; b=2 ;  "),
    "a=1; b=2",
  );
  assert.throws(() => normalizeMuseCookiesInput("[{bad json"), { code: "invalid_cookie" });
  assert.throws(
    () => normalizeMuseCookiesInput(JSON.stringify([{ name: "x", value: "1", domain: ".example.com" }])),
    { code: "invalid_cookie" },
  );
  assert.throws(
    () => normalizeMuseCookiesInput(JSON.stringify([{ name: "x", value: "1", domain: "muse.ai", expirationDate: 100 }], null, 2), 200),
    { code: "invalid_cookie" },
  );
});
