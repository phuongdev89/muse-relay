import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { pathToRoom, roomToPath } from "../../dashboard/src/lib/routes.ts";

const DASHBOARD_SRC = path.resolve(import.meta.dirname, "../../dashboard/src");

test("Studio deep-link route round-trips for F5 reload on canvas", () => {
  const pathUrl = "/studio/cinemaflow/proj-123";
  const room = pathToRoom(pathUrl);
  assert.deepEqual(room, {
    kind: "studio",
    toolId: "cinemaflow",
    projectId: "proj-123",
  });
  assert.equal(roomToPath(room), pathUrl);
});

test("StudioView calls all React hooks before any early return", () => {
  const src = fs.readFileSync(
    path.join(DASHBOARD_SRC, "components/views/StudioView.tsx"),
    "utf8",
  );
  const exportIdx = src.indexOf("export function StudioView");
  assert.notEqual(exportIdx, -1, "Expected StudioView component");
  const body = src.slice(exportIdx);
  const firstReturnIdx = body.search(/\n {2}if \(/);
  assert.notEqual(firstReturnIdx, -1, "Expected top-level conditional return in StudioView");
  const afterFirstReturn = body.slice(firstReturnIdx);
  assert.equal(
    /\buse(?:Effect|LayoutEffect|State|Memo|Callback|Ref)\s*\(/.test(afterFirstReturn),
    false,
    "Found React hook call after early return in StudioView",
  );
});

test("Composer marks compact mode with is-compact and CSS enables horizontal scroll", () => {
  const composerSrc = fs.readFileSync(
    path.join(DASHBOARD_SRC, "components/chat/Composer.tsx"),
    "utf8",
  );
  assert.match(composerSrc, /composer-block\$\{props\.compact \? " is-compact" : ""\}/);

  const css = fs.readFileSync(path.join(DASHBOARD_SRC, "styles/app.css"), "utf8");
  assert.match(css, /\.room-pane\.is-embedded\s+\.conv-pane-head\s+\.members-chips-inline[\s\S]*?overflow-x:\s*auto/);
  assert.match(css, /\.room-pane\.is-embedded\s+\.conv-pane-head\s+\.members-chips-inline[\s\S]*?flex-wrap:\s*nowrap/);
  assert.match(css, /\.composer-block\.is-compact\s+\.composer-mention-inline[\s\S]*?overflow-x:\s*auto/);
  assert.match(css, /\.composer-block\.is-compact\s+\.composer-mention-inline[\s\S]*?flex-wrap:\s*nowrap/);
  assert.match(css, /\.members-chips-inline\s+\.member-chip\s*\{[^}]*flex:\s*none/);
});
