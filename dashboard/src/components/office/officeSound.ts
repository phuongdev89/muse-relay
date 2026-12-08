// Web Audio API synthesizer for Agent Office 3D sound effects

let audioCtx: AudioContext | null = null;

function getCtx(): AudioContext | null {
  if (typeof window === "undefined") return null;
  if (!audioCtx) {
    const Ctx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (Ctx) audioCtx = new Ctx();
  }
  if (audioCtx && audioCtx.state === "suspended") {
    audioCtx.resume().catch(() => {});
  }
  return audioCtx;
}

function playTone(
  freq: number,
  startTime: number,
  duration: number,
  type: OscillatorType = "sine",
  gainVal = 0.12,
) {
  const ctx = getCtx();
  if (!ctx) return;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, startTime);
  gain.gain.setValueAtTime(0.001, startTime);
  gain.gain.exponentialRampToValueAtTime(gainVal, startTime + 0.02);
  gain.gain.exponentialRampToValueAtTime(0.001, startTime + duration);
  osc.connect(gain);
  gain.connect(ctx.destination);
  osc.start(startTime);
  osc.stop(startTime + duration + 0.02);
}

export function playOfficeSound(kind: "needs_approval" | "approve" | "reject"): void {
  const ctx = getCtx();
  if (!ctx) return;
  const now = ctx.currentTime;

  if (kind === "needs_approval") {
    // Urgent two-note alert chime
    playTone(587.33, now, 0.16, "triangle", 0.14); // D5
    playTone(880.0, now + 0.14, 0.25, "triangle", 0.14); // A5
  } else if (kind === "approve") {
    // Happy ascending triad
    playTone(523.25, now, 0.12, "sine", 0.12); // C5
    playTone(659.25, now + 0.1, 0.12, "sine", 0.12); // E5
    playTone(783.99, now + 0.2, 0.28, "sine", 0.14); // G5
  } else if (kind === "reject") {
    // Descending minor/low tone
    playTone(392.0, now, 0.16, "sawtooth", 0.07); // G4
    playTone(311.13, now + 0.15, 0.28, "sawtooth", 0.07); // Eb4
  }
}
