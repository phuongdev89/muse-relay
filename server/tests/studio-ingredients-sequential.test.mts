import assert from "node:assert/strict";
import test from "node:test";
import {
  resolveNextSequentialStep,
  shouldResumeSequentialOnSelect,
  shouldRunScheduledSequentialResume,
  shouldSkipSequentialFrame,
} from "../../dashboard/src/components/studio/canvasAssets.ts";

interface SimFrame {
  candidates: Array<{ id: string; file_path: string }>;
  selected: { id: string; file_path: string } | null;
  selectedImages: Array<{ id: string; file_path: string }>;
  isGenerating: boolean;
}

function emptyFrame(): SimFrame {
  return { candidates: [], selected: null, selectedImages: [], isGenerating: false };
}

test("Ingredients sequential pipeline runs 3 nodes x4 in order without waiting for selection and keeps candidates", async () => {
  const frames: SimFrame[] = [emptyFrame(), emptyFrame(), emptyFrame()];
  const generatedNodes: Array<{ idx: number; count: number }> = [];
  let isSequentialRunning = false;
  let activeFrameKey: string | null = null;
  let cancelAuto = false;
  let runId = 0;
  let midRunSelectTriggeredDuplicate = false;

  const runLoop = async (startIdx: number) => {
    const myRunId = ++runId;
    isSequentialRunning = true;
    cancelAuto = false;
    let currentIdx = startIdx;
    let currentType: "start" | "end" = "start";
    try {
      while (currentIdx < frames.length && !cancelAuto && runId === myRunId) {
        const frame = frames[currentIdx]!;
        if (shouldSkipSequentialFrame(frame, true)) {
          currentIdx += 1;
          continue;
        }
        activeFrameKey = `${currentIdx}_${currentType}`;
        frame.isGenerating = true;
        // Simulate x4 generation
        generatedNodes.push({ idx: currentIdx, count: 4 });
        const cands = [1, 2, 3, 4].map((n) => ({
          id: `c-${currentIdx}-${n}`,
          file_path: `gw://node-${currentIdx}/cand-${n}.webp`,
        }));
        frame.candidates = cands;
        frame.isGenerating = false;

        // Mid-sequence: while node 1 finished or node 2 is about to run, user selects a candidate on node 0
        if (currentIdx === 1) {
          const shouldResume = shouldResumeSequentialOnSelect({
            autoSequential: true,
            isIngredients: true,
            frameType: "start",
            sceneIdx: 0,
            totalScenes: frames.length,
            isSequentialRunning,
            activeFrameKey,
            wasGeneratingTarget: false,
          });
          if (shouldResume) {
            midRunSelectTriggeredDuplicate = true;
          }
          // Approve 1 candidate on node 0 while keeping remaining 3 candidates for later review
          const chosen = frames[0]!.candidates[0]!;
          frames[0]!.selectedImages = [chosen];
          frames[0]!.selected = chosen;
          frames[0]!.candidates = frames[0]!.candidates.slice(1);
        }

        if (activeFrameKey === `${currentIdx}_${currentType}`) {
          activeFrameKey = null;
        }
        const step = resolveNextSequentialStep({
          currentIdx,
          currentType,
          isIngredients: true,
          candidateCount: cands.length,
        });
        if (step.done) break;
        currentIdx = step.nextIdx;
        currentType = step.nextType;
      }
    } finally {
      if (runId === myRunId) {
        isSequentialRunning = false;
        activeFrameKey = null;
      }
    }
  };

  await runLoop(0);

  assert.deepEqual(generatedNodes, [
    { idx: 0, count: 4 },
    { idx: 1, count: 4 },
    { idx: 2, count: 4 },
  ]);
  assert.equal(midRunSelectTriggeredDuplicate, false);
  // Node 0 approved 1 and still keeps 3 candidates; Node 1 and 2 keep all 4 unapproved candidates
  assert.equal(frames[0]!.selected?.id, "c-0-1");
  assert.equal(frames[0]!.candidates.length, 3);
  assert.equal(frames[1]!.selected, null);
  assert.equal(frames[1]!.candidates.length, 4);
  assert.equal(frames[2]!.selected, null);
  assert.equal(frames[2]!.candidates.length, 4);
});

test("Stop cancels sequential run and autoSequential=false does not resume on select", () => {
  // Off mode never resumes
  assert.equal(
    shouldResumeSequentialOnSelect({
      autoSequential: false,
      isIngredients: true,
      frameType: "start",
      sceneIdx: 0,
      totalScenes: 3,
      isSequentialRunning: false,
      activeFrameKey: null,
      wasGeneratingTarget: false,
    }),
    false,
  );

  // Early approve on the actively generating node resumes from next node
  assert.equal(
    shouldResumeSequentialOnSelect({
      autoSequential: true,
      isIngredients: true,
      frameType: "start",
      sceneIdx: 0,
      totalScenes: 3,
      isSequentialRunning: true,
      activeFrameKey: "0_start",
      wasGeneratingTarget: true,
    }),
    true,
  );

  // Approving an earlier node while node 1 is running does NOT interrupt or spawn duplicate run
  assert.equal(
    shouldResumeSequentialOnSelect({
      autoSequential: true,
      isIngredients: true,
      frameType: "start",
      sceneIdx: 0,
      totalScenes: 3,
      isSequentialRunning: true,
      activeFrameKey: "1_start",
      wasGeneratingTarget: false,
    }),
    false,
  );
});

test("Start-End Frames preserves pause on multi-candidate (x4) and advances on single-candidate (x1)", () => {
  // x4 pauses at current node for milestone selection
  assert.deepEqual(
    resolveNextSequentialStep({
      currentIdx: 0,
      currentType: "start",
      isIngredients: false,
      candidateCount: 4,
    }),
    { done: true, nextIdx: 0, nextType: "start" },
  );

  // x1 advances start -> end -> next start
  assert.deepEqual(
    resolveNextSequentialStep({
      currentIdx: 0,
      currentType: "start",
      isIngredients: false,
      candidateCount: 1,
    }),
    { done: false, nextIdx: 0, nextType: "end" },
  );
  assert.deepEqual(
    resolveNextSequentialStep({
      currentIdx: 0,
      currentType: "end",
      isIngredients: false,
      candidateCount: 1,
    }),
    { done: false, nextIdx: 1, nextType: "start" },
  );

  // Selecting in Start-End Frames resumes to end (from start) or next scene (from end)
  assert.equal(
    shouldResumeSequentialOnSelect({
      autoSequential: true,
      isIngredients: false,
      frameType: "start",
      sceneIdx: 0,
      totalScenes: 3,
      isSequentialRunning: false,
      activeFrameKey: null,
      wasGeneratingTarget: false,
    }),
    true,
  );
});

test("Early approve -> Stop or Auto-Sequential off -> delayed callback expires -> does not start next node or interrupt new run", async () => {
  const scheduledQueue: Array<() => void> = [];
  const startedNodes: number[] = [];
  let autoSequential = true;
  let runId = 1;
  let isSequentialRunning = false;

  // 1. Early approve on node 0 schedules a 120ms callback
  const scheduledRunId1 = runId;
  scheduledQueue.push(() => {
    if (
      shouldRunScheduledSequentialResume({
        autoSequential,
        scheduledRunId: scheduledRunId1,
        currentRunId: runId,
        isSequentialRunning,
      })
    ) {
      startedNodes.push(1);
    }
  });

  // User clicks Stop before 120ms expires (increments runId)
  runId += 1;
  isSequentialRunning = false;
  scheduledQueue.shift()!();
  assert.deepEqual(startedNodes, []);

  // 2. Early approve -> user toggles Auto Sequential off before 120ms expires
  const scheduledRunId2 = runId;
  scheduledQueue.push(() => {
    if (
      shouldRunScheduledSequentialResume({
        autoSequential,
        scheduledRunId: scheduledRunId2,
        currentRunId: runId,
        isSequentialRunning,
      })
    ) {
      startedNodes.push(1);
    }
  });
  autoSequential = false;
  scheduledQueue.shift()!();
  assert.deepEqual(startedNodes, []);

  // 3. Early approve -> user starts a new run before 120ms expires -> stale callback must not interrupt or start duplicate
  autoSequential = true;
  const scheduledRunId3 = runId;
  scheduledQueue.push(() => {
    if (
      shouldRunScheduledSequentialResume({
        autoSequential,
        scheduledRunId: scheduledRunId3,
        currentRunId: runId,
        isSequentialRunning,
      })
    ) {
      startedNodes.push(1);
    }
  });
  // New run starts
  runId += 1;
  isSequentialRunning = true;
  scheduledQueue.shift()!();
  assert.deepEqual(startedNodes, []);
});
