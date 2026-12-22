import { useEffect, useRef, useState } from "react";
import { formatTimelineTimecode } from "../../lib/timelinePreview";
import type { TimelineTrackDetails } from "./TimelinePreviewNodeCard";

const PEAK_COUNT = 192;

async function readAudioPeaks(url: string, signal: AbortSignal) {
  const response = await fetch(url, { signal });
  const bytes = await response.arrayBuffer();
  if (signal.aborted) return null;
  // Decode at a low sample rate. The track only needs an amplitude envelope.
  const context = new OfflineAudioContext(1, 1, 12_000);
  const audio = await context.decodeAudioData(bytes);
  const peaks = new Float32Array(PEAK_COUNT);
  for (let channel = 0; channel < audio.numberOfChannels; channel += 1) {
    const samples = audio.getChannelData(channel);
    for (let index = 0; index < samples.length; index += 1) {
      const bin = Math.floor(index * PEAK_COUNT / samples.length);
      peaks[bin] = Math.max(peaks[bin]!, Math.abs(samples[index]!));
    }
  }
  return peaks.some((peak) => peak > 0.001) ? peaks : null;
}

function Waveform({ peaks }: { peaks: Float32Array }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const context = canvas.current?.getContext("2d");
    if (!context) return;
    context.clearRect(0, 0, PEAK_COUNT * 2, 52);
    context.fillStyle = "#6ee7cc";
    const maxPeak = Math.max(...peaks, 0.05);
    peaks.forEach((peak, index) => {
      const barHeight = Math.max(1, peak / maxPeak * 44);
      context.fillRect(index * 2, (52 - barHeight) / 2, 1.4, barHeight);
    });
  }, [peaks]);
  return <canvas ref={canvas} width={PEAK_COUNT * 2} height={52} aria-hidden="true" />;
}

export function TimelineEmbedTrack({
  segments, totalDurationSec, activeSegmentIndex, blobUrlByPath,
}: TimelineTrackDetails) {
  const rulerRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(320);
  const [peaksByPath, setPeaksByPath] = useState<Record<string, Float32Array | null>>({});
  const nextPath = Object.keys(blobUrlByPath).find((path) => !(path in peaksByPath));
  const nextUrl = nextPath ? blobUrlByPath[nextPath] : undefined;

  useEffect(() => {
    const ruler = rulerRef.current;
    if (!ruler) return;
    const observer = new ResizeObserver(([entry]) => setWidth(entry!.contentRect.width));
    observer.observe(ruler);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!nextPath || !nextUrl) return;
    const controller = new AbortController();
    // Process one already-buffered clip at a time, without fetching it from Relay again.
    void readAudioPeaks(nextUrl, controller.signal)
      .catch(() => null)
      .then((peaks) => {
        if (!controller.signal.aborted) {
          setPeaksByPath((current) => ({ ...current, [nextPath]: peaks }));
        }
      });
    return () => controller.abort();
  }, [nextPath, nextUrl]);

  const minimumStep = totalDurationSec / Math.max(2, Math.floor(width / 92));
  const scale = 10 ** Math.floor(Math.log10(Math.max(0.1, minimumStep)));
  const tickStep = ([1, 2, 5, 10].find((step) => step * scale >= minimumStep) ?? 10) * scale;
  const tickCount = Math.ceil(totalDurationSec / tickStep);
  const percent = (time: number) => time * 100 / totalDurationSec;

  return (
    <div className="embed-track-details" aria-hidden="true">
      <div className="embed-time-ruler" ref={rulerRef} style={{ backgroundSize: `${percent(tickStep) / 5}% 4px` }}>
        {Array.from({ length: tickCount }, (_, index) => (
          <span className="embed-time-tick" key={index} style={{ left: `${percent(index * tickStep)}%` }}>
            {formatTimelineTimecode(index * tickStep)}
          </span>
        ))}
      </div>
      <div className="embed-track-scenes">
        {segments.map((scene, index) => {
          const peaks = peaksByPath[scene.filePath];
          return (
            <div
              key={scene.sceneIndex}
              className={`embed-track-scene${index === activeSegmentIndex ? " active" : ""}${scene.isGap ? " gap" : ""}`}
              style={{ width: `${percent(scene.durationSec)}%` }}
              title={`Cảnh ${scene.orderNumber} · ${scene.shortLabel} · ${formatTimelineTimecode(scene.durationSec)}`}
            >
              <div className="embed-track-scene-label">
                <strong>{scene.orderNumber}. {scene.shortLabel}</strong>
                <span>{formatTimelineTimecode(scene.durationSec)}</span>
              </div>
              <div className="embed-track-wave">
                {peaks ? <Waveform peaks={peaks} /> : <span />}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
