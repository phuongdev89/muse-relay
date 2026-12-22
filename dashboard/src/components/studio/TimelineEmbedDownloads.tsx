import { useEffect, useRef, useState } from "react";
import { buildStoreZip, sanitizeReleaseFilenameBase, type StoreZipInput } from "../../lib/releaseZip";
import type { TimelineConnectedVideo } from "../../lib/timelinePreview";
import { DownloadIcon } from "../common/Icons";

function filenameBase(clip: TimelineConnectedVideo) {
  return `scene-${String(clip.orderNumber).padStart(2, "0")}-${sanitizeReleaseFilenameBase(clip.shortLabel).slice(0, 120)}`;
}

const VIDEO_EXTENSIONS: Record<string, string> = {
  "video/mp4": ".mp4",
  "video/webm": ".webm",
  "video/quicktime": ".mov",
  "video/x-matroska": ".mkv",
  "video/mpeg": ".mpeg",
  "video/x-msvideo": ".avi",
};

export function TimelineEmbedDownloads({ clips }: { clips: TimelineConnectedVideo[] }) {
  const [progress, setProgress] = useState<number | null>(null);
  const [error, setError] = useState("");
  const request = useRef<AbortController | null>(null);
  const videos = clips.filter((clip) => clip.isReady);

  useEffect(() => () => request.current?.abort(), []);

  async function downloadZip() {
    if (request.current || videos.length === 0) return;
    const controller = new AbortController();
    request.current = controller;
    setError("");
    setProgress(0);

    try {
      const entries: StoreZipInput[] = [];
      for (const clip of videos) {
        const response = await fetch(clip.filePath, { signal: controller.signal });
        if (!response.ok) throw new Error(`Không tải được cảnh ${clip.orderNumber} (HTTP ${response.status}).`);
        const mime = response.headers.get("content-type")?.split(";")[0]?.trim();
        entries.push({
          filename: filenameBase(clip) + (VIDEO_EXTENSIONS[mime ?? ""] ?? ".mp4"),
          data: new Uint8Array(await response.arrayBuffer()),
        });
        setProgress(entries.length);
      }
      if (controller.signal.aborted) return;
      const zip = buildStoreZip(entries);
      const url = URL.createObjectURL(new Blob([zip as Uint8Array<ArrayBuffer>], { type: "application/zip" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = "timeline-scenes.zip";
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 10000);
    } catch (cause) {
      if (!controller.signal.aborted) {
        setError(cause instanceof Error ? cause.message : "Không tạo được file ZIP.");
      }
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setProgress(null);
    }
  }

  if (videos.length === 0) return null;

  return (
    <section className="embed-downloads" aria-label="Tải video">
      <div className="embed-downloads-header">
        <h2>Tải video</h2>
        <button type="button" className="embed-zip-button" onClick={downloadZip} disabled={progress !== null}>
          <DownloadIcon size={16} />
          {progress === null ? "Tải tất cả (.zip)" : `Đang đóng gói ${progress}/${videos.length}…`}
        </button>
      </div>
      {error && <p role="alert">{error}</p>}
      <ul className="embed-scene-downloads">
        {videos.map((clip) => (
          <li key={clip.sceneIndex}>
            <a href={clip.filePath} download={filenameBase(clip)} title={`Tải cảnh ${clip.orderNumber}: ${clip.shortLabel}`}>
              <span>Cảnh {clip.orderNumber} · {clip.shortLabel}</span>
              <DownloadIcon size={15} />
            </a>
          </li>
        ))}
      </ul>
    </section>
  );
}
