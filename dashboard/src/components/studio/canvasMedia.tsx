import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { getResourceTempLink, getResourceThumbUrl } from "../../lib/api";
import { tNow, useLang } from "../../lib/i18n";
import { fileName } from "../../lib/resources";
import { ImageIcon, RefreshIcon, VideoIcon } from "../common/Icons";
import { toast } from "../common/ui";
import type { MediaDimensions } from "./canvasPreview";

/** Fetch a signed temp link and trigger a raw file download. Never used for <img> display. */
export async function downloadGatewayFile(path: string, filename: string): Promise<void> {
  const res = await getResourceTempLink(path);
  if (!res.link) {
    toast(res.error || tNow("api.failed"));
    return;
  }
  try {
    const response = await fetch(res.link);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const blob = await response.blob();
    const objectUrl = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = objectUrl;
    a.download = filename || fileName(path);
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(objectUrl), 10000);
  } catch {
    window.open(res.link, "_blank", "noopener,noreferrer");
  }
}

/** Displays a cached thumbnail (`card` for canvas tiles/cards, `preview` when `fullRes` is true). */
export function ResourceThumbImage(props: {
  path: string;
  alt: string;
  className?: string;
  fullRes?: boolean;
  placeholder?: React.ReactNode;
  onDimensions?: (dims: MediaDimensions) => void;
}) {
  const { path, alt, className, fullRes = false, placeholder, onDimensions } = props;
  const [url, setUrl] = useState<string | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const onDimensionsRef = useRef(onDimensions);
  onDimensionsRef.current = onDimensions;

  useEffect(() => {
    let cancelled = false;
    setUrl(null);
    const variant = fullRes ? "preview" : "card";
    void getResourceThumbUrl(path, variant).then((thumb) => {
      if (!cancelled) setUrl(thumb);
    });
    return () => {
      cancelled = true;
    };
  }, [path, fullRes]);

  useLayoutEffect(() => {
    const img = imgRef.current;
    if (img && img.complete && img.naturalWidth > 0 && img.naturalHeight > 0) {
      onDimensionsRef.current?.({ width: img.naturalWidth, height: img.naturalHeight });
    }
  }, [url]);

  if (!url) {
    if (placeholder !== undefined) return <>{placeholder}</>;
    return (
      <div className="cf-media-placeholder">
        <ImageIcon size={20} />
        <span>{fileName(path)}</span>
      </div>
    );
  }
  return (
    <img
      ref={imgRef}
      src={url}
      alt={alt}
      className={className}
      loading={fullRes ? "eager" : "lazy"}
      onLoad={(e) => {
        const { naturalWidth, naturalHeight } = e.currentTarget;
        if (naturalWidth > 0 && naturalHeight > 0) {
          onDimensionsRef.current?.({ width: naturalWidth, height: naturalHeight });
        }
      }}
    />
  );
}

/** Streams a gateway video via signed temp link and optionally reports natural video dimensions. */
export function ResourceVideoPlayer(props: {
  path: string;
  autoPlay?: boolean;
  preview?: boolean;
  onDimensions?: (dims: MediaDimensions) => void;
}) {
  const { path, autoPlay = false, preview = false, onDimensions } = props;
  const { t } = useLang();
  const [url, setUrl] = useState<string | null>(null);
  const [err, setErr] = useState("");
  const [tick, setTick] = useState(0);
  const onDimensionsRef = useRef(onDimensions);
  onDimensionsRef.current = onDimensions;

  useEffect(() => {
    let cancelled = false;
    setUrl(null);
    setErr("");
    void getResourceTempLink(path).then((res) => {
      if (cancelled) return;
      if (res.link) setUrl(res.link);
      else setErr(res.error || tNow("api.failed"));
    });
    return () => {
      cancelled = true;
    };
  }, [path, tick]);

  if (err) {
    if (preview) {
      return (
        <div className="cf-media-placeholder">
          <VideoIcon size={18} />
          <span>{fileName(path)}</span>
        </div>
      );
    }
    return (
      <div className="cf-media-placeholder">
        <span>{err}</span>
        <button
          type="button"
          className="btn-ghost btn-sm"
          onClick={() => setTick((n) => n + 1)}
        >
          <RefreshIcon size={12} />
          <span>{t("common.retry")}</span>
        </button>
      </div>
    );
  }
  if (!url) {
    return (
      <div className="cf-media-placeholder">
        <span className="cf-spinner" aria-hidden="true" />
      </div>
    );
  }
  if (preview) {
    return <video src={url} muted playsInline preload="metadata" className="cf-video-el" />;
  }
  return (
    <video
      src={url}
      controls
      autoPlay={autoPlay}
      playsInline
      className="cf-video-el"
      onLoadedMetadata={(e) => {
        const { videoWidth, videoHeight } = e.currentTarget;
        if (videoWidth > 0 && videoHeight > 0) {
          onDimensionsRef.current?.({ width: videoWidth, height: videoHeight });
        }
      }}
    />
  );
}
