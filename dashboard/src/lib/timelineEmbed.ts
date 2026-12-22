import type { TimelineConnectedVideo } from "./timelinePreview";

export const TIMELINE_EMBED_PATH = "/embed/timeline";

function readVideoUrl(value: string) {
  const url = new URL(value, window.location.origin);
  const expiresAt = Number(url.searchParams.get("exp")) * 1000;
  if (
    url.origin !== window.location.origin ||
    !/^\/api\/files\/[0-9a-f-]+$/.test(url.pathname) ||
    !/^[0-9a-f]{64}$/.test(url.searchParams.get("sig") ?? "") ||
    !Number.isFinite(expiresAt) ||
    expiresAt <= Date.now()
  ) {
    throw new Error("Link video không hợp lệ hoặc đã hết hạn.");
  }
  return { path: url.pathname + url.search, expiresAt };
}

export function createTimelineEmbed(
  videos: TimelineConnectedVideo[],
  urls: Record<string, string>,
) {
  let expiresAt = Infinity;
  const clips = videos.map((video) => {
    let path = "";
    if (video.isReady) {
      const resource = readVideoUrl(urls[video.filePath] ?? "");
      path = resource.path;
      expiresAt = Math.min(expiresAt, resource.expiresAt);
    }
    return [video.orderNumber, video.shortLabel, video.fallbackDurationSec, path];
  });
  const url = new URL(TIMELINE_EMBED_PATH, window.location.origin);
  url.hash = encodeURIComponent(JSON.stringify(clips));
  return { url: url.href, expiresAt };
}

export function readTimelineEmbed(hash: string): TimelineConnectedVideo[] {
  const clips: unknown = JSON.parse(decodeURIComponent(hash.slice(1)));
  if (!Array.isArray(clips) || clips.length === 0) throw new Error("Timeline trống.");

  let lastOrder = 0;
  return clips.map((clip) => {
    if (!Array.isArray(clip) || clip.length !== 4) throw new Error("Clip không hợp lệ.");
    const [orderNumber, shortLabel, duration, path] = clip;
    if (
      !Number.isSafeInteger(orderNumber) || orderNumber <= lastOrder ||
      typeof shortLabel !== "string" ||
      typeof duration !== "number" || !Number.isFinite(duration) || duration <= 0 ||
      typeof path !== "string"
    ) throw new Error("Clip không hợp lệ.");

    lastOrder = orderNumber;
    return {
      sceneIndex: orderNumber - 1,
      orderNumber,
      shortLabel,
      nodeName: `${shortLabel}_VIDEO`,
      filePath: path ? readVideoUrl(path).path : "",
      fallbackDurationSec: duration,
      isReady: Boolean(path),
      isRendering: false,
      error: null,
    };
  });
}
