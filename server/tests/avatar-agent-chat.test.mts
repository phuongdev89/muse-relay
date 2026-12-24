import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import React from "../../dashboard/node_modules/react/index.js";
import { renderToStaticMarkup } from "../../dashboard/node_modules/react-dom/server.js";
import { Muse4aiAvatar, resolveM4aAvatarUrl } from "../../dashboard/src/components/common/Muse4aiAvatar.tsx";
import { MessageBubble } from "../../dashboard/src/components/chat/MessageBubble.tsx";

const root = join(import.meta.dirname, "../..");
const PNG_MAGIC = Buffer.from("89504e470d0a1a0a", "hex");

test("Muse4aiAvatar and MessageBubble render M4A PNGs including avatar 0 and fallback cleanly", () => {
  (globalThis as { React?: unknown }).React = React;

  assert.equal(resolveM4aAvatarUrl(0), "/m4a-avatars/a0.png");
  assert.equal(resolveM4aAvatarUrl(7), "/m4a-avatars/a7.png");
  assert.equal(resolveM4aAvatarUrl(8), "/m4a-avatars/a0.png");
  assert.equal(resolveM4aAvatarUrl(undefined), null);
  assert.equal(resolveM4aAvatarUrl(null), null);
  assert.equal(resolveM4aAvatarUrl(-1), null);
  assert.equal(resolveM4aAvatarUrl(Number.NaN), null);

  const avatarZeroHtml = renderToStaticMarkup(
    React.createElement(Muse4aiAvatar, { alias: "Agent Zero", avatar: 0, size: 32 }),
  );
  assert.match(avatarZeroHtml, /src="\/m4a-avatars\/a0\.png"/);

  const avatarFallbackHtml = renderToStaticMarkup(
    React.createElement(Muse4aiAvatar, { alias: "Agent Missing", avatar: undefined }),
  );
  assert.doesNotMatch(avatarFallbackHtml, /<img /);
  assert.match(avatarFallbackHtml, />AM</);

  const bubbleZeroHtml = renderToStaticMarkup(
    React.createElement(MessageBubble, {
      side: "muse",
      who: "Agent Zero",
      avatar: 0,
      children: React.createElement("div", null, "Hello"),
    }),
  );
  assert.match(bubbleZeroHtml, /src="\/m4a-avatars\/a0\.png"/);
  assert.doesNotMatch(bubbleZeroHtml, /who-dot/);

  const bubbleFallbackHtml = renderToStaticMarkup(
    React.createElement(MessageBubble, {
      side: "muse",
      who: "Agent Plain",
      avatar: undefined,
      children: React.createElement("div", null, "Hello"),
    }),
  );
  assert.match(bubbleFallbackHtml, /who-dot/);
});

test("All 8 Muse4AI avatar PNG assets exist and are valid PNGs", () => {
  for (let i = 0; i < 8; i++) {
    const pubBytes = readFileSync(join(root, `dashboard/public/m4a-avatars/a${i}.png`));
    assert.ok(pubBytes.subarray(0, 8).equals(PNG_MAGIC), `public a${i}.png must be valid PNG`);
  }
});
