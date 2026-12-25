export const CANVAS_AUTOSAVE_INTERVAL_MS = 60_000;

export interface CanvasAutosaveSchedulerOptions {
  intervalMs?: number;
  isPaused?: () => boolean;
  isDirty: () => boolean;
  onSave: () => Promise<unknown>;
  setIntervalFn?: (cb: () => void, ms: number) => ReturnType<typeof setInterval>;
  clearIntervalFn?: (id: ReturnType<typeof setInterval>) => void;
}

/**
 * Periodic 60-second autosave scheduler for CinemaFlowCanvas.
 * - Never triggers a save when there are no unsaved changes.
 * - Skips a tick if the previous autosave request is still in-flight.
 * - Does not reset the 60s cadence on continuous edits.
 */
export function createCanvasAutosaveScheduler(options: CanvasAutosaveSchedulerOptions) {
  const intervalMs = options.intervalMs ?? CANVAS_AUTOSAVE_INTERVAL_MS;
  const setIntervalFn = options.setIntervalFn ?? ((cb, ms) => window.setInterval(cb, ms) as unknown as ReturnType<typeof setInterval>);
  const clearIntervalFn = options.clearIntervalFn ?? ((id) => window.clearInterval(id as unknown as number));

  let timerId: ReturnType<typeof setInterval> | null = null;
  let inFlight = false;
  let disposed = false;

  const tick = async () => {
    if (disposed || inFlight) return;
    if (options.isPaused?.()) return;
    if (!options.isDirty()) return;
    inFlight = true;
    try {
      await options.onSave();
    } catch {
      // Save errors are surfaced via saveSnapshotNow's saveStatus ("error").
    } finally {
      inFlight = false;
    }
  };

  return {
    start() {
      if (disposed || timerId !== null) return;
      timerId = setIntervalFn(() => {
        void tick();
      }, intervalMs);
    },
    tick,
    dispose() {
      disposed = true;
      if (timerId !== null) {
        clearIntervalFn(timerId);
        timerId = null;
      }
    },
    isInFlight: () => inFlight,
  };
}
