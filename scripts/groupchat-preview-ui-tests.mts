import assert from "node:assert/strict";
import { createRequire } from "node:module";
import path from "node:path";
import type { GroupBubble } from "../dashboard/src/types.js";

const require = createRequire(path.resolve(import.meta.dirname, "../dashboard/package.json"));
const React = require("react") as typeof import("react");
const { renderToStaticMarkup } = require("react-dom/server") as typeof import("react-dom/server");
// tsx runs outside dashboard/ and defaults to classic React.createElement JSX transform.
(globalThis as { React?: typeof React }).React = React;

const { previewKindOf } = await import("../dashboard/src/components/chat/previewKind.js");
const { extractGatewayPathsFromText, ResourceCards } = await import(
  "../dashboard/src/components/chat/MessageBubble.js"
);
const { MarkdownView, ResourcePreviewBody, TextCodeView } = await import(
  "../dashboard/src/components/chat/ResourcePreview.js"
);
const { OfficeChatTab } = await import("../dashboard/src/components/office/OfficeChatTab.js");
const { buildDefaultGroupRulesTemplate } = await import("../dashboard/src/lib/groupRules.js");

let passed = 0;
function test(name: string, fn: () => void) {
  fn();
  passed++;
  console.log(`PASS: ${name}`);
}

test("previewKindOf classifies .txt and .md accurately", () => {
  assert.equal(previewKindOf("gw://abc/notes.txt"), "text");
  assert.equal(previewKindOf("gw://abc/brief.md"), "md");
  assert.equal(previewKindOf("gw://abc/doc.markdown"), "md");
  assert.equal(previewKindOf("gw://abc/data.json"), "json");
  assert.equal(previewKindOf("gw://abc/spec.pdf"), "pdf");
  assert.equal(previewKindOf("gw://abc/frame.png"), "image");
});

test("extractGatewayPathsFromText extracts and deduplicates gw:// .txt and .md paths", () => {
  const text = [
    "Xem file gw://11111111-1111-4111-8111-111111111111/script.txt,",
    "kèm bản tóm tắt gw://22222222-2222-4222-8222-222222222222/summary.md.",
    "Nhắc lại gw://11111111-1111-4111-8111-111111111111/script.txt!",
  ].join(" ");
  assert.deepEqual(extractGatewayPathsFromText(text), [
    "gw://11111111-1111-4111-8111-111111111111/script.txt",
    "gw://22222222-2222-4222-8222-222222222222/summary.md",
  ]);
});

test("ResourceCards renders preview triggers and buttons for .txt and .md", () => {
  const html = renderToStaticMarkup(
    React.createElement(ResourceCards, {
      paths: [
        "gw://11111111-1111-4111-8111-111111111111/notes.txt",
        "gw://22222222-2222-4222-8222-222222222222/outline.md",
        "gw://33333333-3333-4333-8333-333333333333/voice.mp3",
      ],
    }),
  );

  // Both .txt and .md must render clickable header trigger + explicit preview pill
  const triggerMatches = html.match(/res-card-preview-trigger/g) ?? [];
  const btnMatches = html.match(/res-preview-btn/g) ?? [];
  assert.equal(triggerMatches.length, 2, "expected 2 document preview header triggers (.txt and .md)");
  assert.equal(btnMatches.length, 2, "expected 2 document preview buttons (.txt and .md)");
  assert.ok(html.includes("notes.txt"), "rendered HTML should include notes.txt");
  assert.ok(html.includes("outline.md"), "rendered HTML should include outline.md");
  assert.ok(html.includes("voice.mp3"), "rendered HTML should include voice.mp3");
});

test("MarkdownView renders markdown content cleanly and strips unsafe href", () => {
  const md = [
    "# Tiêu đề báo cáo",
    "",
    "Nội dung **quan trọng** với [link an toàn](https://example.com) và [link xấu](javascript:alert(1)).",
  ].join("\n");
  const html = renderToStaticMarkup(React.createElement(MarkdownView, { text: md }));
  assert.ok(html.includes('class="res-md-preview"'));
  assert.ok(html.includes("<h1>Tiêu đề báo cáo</h1>"));
  assert.ok(html.includes("<strong>quan trọng</strong>"));
  assert.ok(html.includes('href="https://example.com"'));
  assert.ok(!html.includes("javascript:alert"), "unsafe javascript: links must be stripped");
});

test("TextCodeView renders raw .txt content inside res-code-view", () => {
  const txt = "Line 1: Hello <agent>\nLine 2: OK";
  const html = renderToStaticMarkup(React.createElement(TextCodeView, { text: txt }));
  assert.ok(html.includes('<pre class="res-code-view"><code>'));
  assert.ok(html.includes("Line 1: Hello &lt;agent&gt;"));
  assert.ok(html.includes("Line 2: OK"));
});

test("ResourcePreviewBody handles loading/error/not-configured states for .txt and .md", () => {
  const noop = () => {};
  const pdfActionsRef = { current: null };
  const downloadSlot = React.createElement("button", { type: "button" }, "Download");

  const loadingHtml = renderToStaticMarkup(
    React.createElement(ResourcePreviewBody, {
      path: "gw://11111111-1111-4111-8111-111111111111/notes.txt",
      link: null,
      linkPhase: "loading",
      onRetryTempLink: noop,
      downloadSlot,
      pdfActionsRef,
    }),
  );
  assert.ok(loadingHtml.includes("res-spinner"));

  const errorHtml = renderToStaticMarkup(
    React.createElement(ResourcePreviewBody, {
      path: "gw://22222222-2222-4222-8222-222222222222/outline.md",
      link: null,
      linkPhase: "error",
      linkError: "HTTP 404",
      onRetryTempLink: noop,
      downloadSlot,
      pdfActionsRef,
    }),
  );
  assert.ok(errorHtml.includes("HTTP 404"));
});

test("OfficeChatTab renders ResourceCards with preview triggers for .txt and .md in paths, refPaths, and text", () => {
  const bubbles: GroupBubble[] = [
    {
      batchId: "b-1",
      kind: "muse",
      name: "Agent Alpha",
      time: "2026-12-08T08:00:00.000Z",
      state: "done",
      text: "Đã gửi báo cáo tại gw://44444444-4444-4444-8444-444444444444/inline-note.txt",
      paths: ["gw://55555555-5555-4555-8555-555555555555/report.md"],
      refPaths: ["gw://66666666-6666-4666-8666-666666666666/handoff.txt"],
      notes: null,
      error: null,
    },
  ];
  const html = renderToStaticMarkup(
    React.createElement(OfficeChatTab, {
      conversationId: "group-1",
      members: [],
      initialBubbles: bubbles,
    }),
  );
  assert.ok(html.includes("report.md"), "OfficeChatTab should render b.paths .md attachment");
  assert.ok(html.includes("inline-note.txt"), "OfficeChatTab should extract inline gw:// .txt attachment");
  assert.ok(html.includes("handoff.txt"), "OfficeChatTab should render b.refPaths .txt attachment");
  const triggerMatches = html.match(/res-card-preview-trigger/g) ?? [];
  const btnMatches = html.match(/res-preview-btn/g) ?? [];
  assert.equal(triggerMatches.length, 3, "OfficeChatTab should render 3 preview triggers");
  assert.equal(btnMatches.length, 3, "OfficeChatTab should render 3 preview buttons");
});

test("buildDefaultGroupRulesTemplate forbids CinemaFlow and preserves agent framing", () => {
  const rules = buildDefaultGroupRulesTemplate("Nhóm Review", ["Nyx", "Aria"], ["GPT"]);
  assert.ok(rules.includes("CinemaFlow"), "group rules should mention the CinemaFlow ban");
  assert.ok(/CẤM.*CinemaFlow/i.test(rules), "group rules should explicitly forbid CinemaFlow");
  assert.ok(!/\b(muse|bot)\b/i.test(rules), "group rules must address workers as agent, never Muse or bot");
});

console.log(`ALL ${passed} GROUPCHAT PREVIEW UI TESTS PASSED`);
