import assert from "node:assert/strict";
import { applyTargetWinner, collectReadyNodes, explainUnreadyNodes } from "../src/cinemaManager.js";

function makeProgress() {
  return {
    epoch: 1,
    nodes: {},
    jobs: {},
    pendingQa: {},
    logs: [],
  } as Parameters<typeof explainUnreadyNodes>[1];
}

// 1. start_end mode: 0:video not ready because startFrame/endFrame are not selected
{
  const state = {
    scenes: [
      {
        id: "scene-1",
        startFrame: { selected: null, candidates: [] },
        endFrame: { selected: null, candidates: [] },
        video: { file_path: null, candidates: [] },
      },
    ],
  };
  const reasons = explainUnreadyNodes(state, makeProgress(), false);
  assert.ok(
    reasons.some((r) => r.includes("0:video: inputs not ready (startSelected=false, hasStartPath=false, endSelected=false, hasEndPath=false)")),
    `Expected 0:video inputs not ready reason, got: ${JSON.stringify(reasons)}`,
  );
}

// 2. ingredients mode: 0:video not ready because startFrame.selectedImages is empty
{
  const state = {
    assets: [
      { id: "hero", selected: { file_path: "gw://hero.png" } },
    ],
    scenes: [
      {
        id: "scene-1",
        startFrame: { selectedImages: [] },
        video: { file_path: null, candidates: [] },
      },
    ],
  };
  const reasons = explainUnreadyNodes(state, makeProgress(), true);
  assert.ok(
    reasons.some((r) => r.includes("0:video: ingredientPaths.length=0 (expected 1..5)")),
    `Expected 0:video ingredientPaths.length=0 reason, got: ${JSON.stringify(reasons)}`,
  );
}

// 3. ingredients mode: startFrame with string[] selectedImages and no startFrame prompt does not block video
{
  const state = {
    mode: "ingredients",
    scenes: [
      {
        id: "scene-1",
        startFrame: { selectedImages: ["gw://hero.png", "gw://prop.png"] },
        video: { customVideoPrompt: "Hero holds prop", file_path: null, candidates: [] },
      },
    ],
  };
  const ready = collectReadyNodes(state, makeProgress(), true);
  assert.equal(ready.length, 1, `Expected 1 ready node, got ${JSON.stringify(ready)}`);
  assert.equal(ready[0]?.targetType, "scene");
  assert.equal((ready[0] as { node?: string }).node, "video");
}

// 4. applyTargetWinner updates scene.video.file_path and candidates
{
  const state: Record<string, unknown> = {
    scenes: [
      {
        id: "scene-1",
        video: { customVideoPrompt: "Hero walks", file_path: null, candidates: [] },
      },
    ],
  };
  const winner = {
    id: "job-1",
    filePath: "gw://owner/scene-01.mp4",
    recipient: "worker-1",
    museName: "Worker 1",
    createdAt: "2026-12-09T00:00:00.000Z",
    approved: true,
    score: 90,
    reason: "approved",
  };
  const ok = applyTargetWinner(state, { targetType: "scene", scene: 0, node: "video" }, winner, [winner], false);
  assert.equal(ok, true);
  const video = (state.scenes as Array<{ video?: { file_path?: string | null; candidates?: unknown[] } }>)[0]?.video;
  assert.equal(video?.file_path, "gw://owner/scene-01.mp4");
  assert.equal(video?.candidates?.length, 1);
}

console.log(JSON.stringify({ ok: true, tests: 4 }));
