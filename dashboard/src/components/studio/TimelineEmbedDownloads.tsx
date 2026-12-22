import { useEffect, useRef, useState } from "react";
import { buildStoreZip, type StoreZipInput } from "../../lib/releaseZip";
import type { TimelineConnectedVideo } from "../../lib/timelinePreview";
import { DownloadIcon } from "../common/Icons";

export interface TimelineEmbedShot {
  orderNumber: number;
  shotIndex: number;
  filePath: string;
  ext: string;
}

function slugifyProjectName(name: string): string {
  return name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d")
    .replace(/Đ/g, "D")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
}

function resolveProjectSlug(projectName?: string): string {
  const fromName = projectName ? slugifyProjectName(projectName) : "";
  if (fromName) return fromName;
  const fromQuery = new URLSearchParams(window.location.search).get("p")?.trim() ?? "";
  return fromQuery ? slugifyProjectName(fromQuery) : "";
}

function sceneDownloadName(clip: TimelineConnectedVideo, projectSlug: string): string {
  const num = String(clip.orderNumber).padStart(2, "0");
  return `${projectSlug ? `${projectSlug}_` : ""}scene-${num}.mp4`;
}

const VIDEO_EXTENSIONS: Record<string, string> = {
  "video/mp4": ".mp4",
  "video/webm": ".webm",
  "video/quicktime": ".mov",
  "video/x-matroska": ".mkv",
  "video/mpeg": ".mpeg",
  "video/x-msvideo": ".avi",
};

const IMAGE_EXTENSIONS: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
};

export function TimelineEmbedDownloads({
  clips,
  shots = [],
  projectName,
}: {
  clips: TimelineConnectedVideo[];
  shots?: TimelineEmbedShot[];
  projectName?: string;
}) {
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [error, setError] = useState("");
  const request = useRef<AbortController | null>(null);
  const videos = clips.filter((clip) => clip.isReady);
  const projectSlug = resolveProjectSlug(projectName);

  useEffect(() => () => request.current?.abort(), []);

  async function downloadZip() {
    if (request.current || videos.length === 0) return;
    const controller = new AbortController();
    request.current = controller;
    setError("");
    const total = shots.length + videos.length;
    setProgress({ done: 0, total });

    try {
      const entries: StoreZipInput[] = [];

      const orderedShots = [...shots].sort((a, b) => a.orderNumber - b.orderNumber || a.shotIndex - b.shotIndex);
      for (const shot of orderedShots) {
        const response = await fetch(shot.filePath, { signal: controller.signal });
        if (!response.ok) throw new Error(`Không tải được shot cảnh ${shot.orderNumber} (HTTP ${response.status}).`);
        const mime = response.headers.get("content-type")?.split(";")[0]?.trim();
        const ext = IMAGE_EXTENSIONS[mime ?? ""] ?? (shot.ext || ".png");
        const sceneNum = String(shot.orderNumber).padStart(2, "0");
        entries.push({
          filename: `shots/shot-S${sceneNum}-${shot.shotIndex}${ext}`,
          data: new Uint8Array(await response.arrayBuffer()),
        });
        setProgress({ done: entries.length, total });
      }

      const orderedVideos = [...videos].sort((a, b) => a.orderNumber - b.orderNumber);
      for (const clip of orderedVideos) {
        const response = await fetch(clip.filePath, { signal: controller.signal });
        if (!response.ok) throw new Error(`Không tải được cảnh ${clip.orderNumber} (HTTP ${response.status}).`);
        const mime = response.headers.get("content-type")?.split(";")[0]?.trim();
        const ext = VIDEO_EXTENSIONS[mime ?? ""] ?? ".mp4";
        const sceneNum = String(clip.orderNumber).padStart(2, "0");
        entries.push({
          filename: `clips/clip-S${sceneNum}${ext}`,
          data: new Uint8Array(await response.arrayBuffer()),
        });
        setProgress({ done: entries.length, total });
      }

      if (controller.signal.aborted) return;
      const zip = buildStoreZip(entries);
      const url = URL.createObjectURL(new Blob([zip as Uint8Array<ArrayBuffer>], { type: "application/zip" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = `${projectSlug || "timeline-scenes"}.zip`;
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
          {progress === null ? "Tải tất cả (.zip)" : `Đang đóng gói ${progress.done}/${progress.total}…`}
        </button>
      </div>
      {error && <p role="alert">{error}</p>}
      <ul className="embed-scene-downloads">
        {videos.map((clip) => (
          <li key={clip.sceneIndex}>
            <a
              href={clip.filePath}
              download={sceneDownloadName(clip, projectSlug)}
              title={`Tải cảnh ${clip.orderNumber}: ${clip.shortLabel}`}
            >
              <span>Cảnh {clip.orderNumber} · {clip.shortLabel}</span>
              <DownloadIcon size={15} />
            </a>
          </li>
        ))}
      </ul>
    </section>
  );
}
