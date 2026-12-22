import assert from "node:assert/strict";
import test from "node:test";
import sharp from "sharp";
import { setAuthToken, getResourceThumbUrl } from "../../dashboard/src/lib/api.ts";
import { directResourcePath } from "../../dashboard/src/lib/resources.ts";

test("direct WebP preview fetches image bytes with the dashboard session", async () => {
  const webp = await sharp({ create: { width: 3, height: 2, channels: 3, background: "red" } }).webp().toBuffer();
  const originalFetch = globalThis.fetch;
  let requests = 0;
  setAuthToken("webp-test-session");
  globalThis.fetch = async (url, options) => {
    requests++;
    assert.equal(url, "/api/m4a/direct/account-1/assets/asset-1?preview=1");
    assert.equal(new Headers(options?.headers).get("Authorization"), "Bearer webp-test-session");
    return new Response(new Uint8Array(webp), { headers: { "Content-Type": "image/webp" } });
  };
  try {
    const path = directResourcePath("account-1", "asset-1", "result.webp");
    const card = await getResourceThumbUrl(path, "card");
    const preview = await getResourceThumbUrl(path, "preview");
    assert.ok(card?.startsWith("blob:"));
    assert.equal(preview, card);
    assert.equal(requests, 1);
    const response = await originalFetch(card!);
    assert.equal(response.headers.get("Content-Type"), "image/webp");
    const image = await sharp(Buffer.from(await response.arrayBuffer())).metadata();
    assert.equal(image.format, "webp");
    assert.equal(image.width, 3);
    assert.equal(image.height, 2);
  } finally {
    globalThis.fetch = originalFetch;
    setAuthToken(null);
  }
});
