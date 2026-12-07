import { useEffect, useState } from "react";
import { getResourceTempLink, getResourceThumbUrl } from "../../lib/api";
import { tNow } from "../../lib/i18n";
import { fileName } from "../../lib/resources";
import { ImageIcon } from "../common/Icons";
import { toast } from "../common/ui";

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
}) {
  const { path, alt, className, fullRes = false } = props;
  const [url, setUrl] = useState<string | null>(null);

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

  if (!url) {
    return (
      <div className="cf-media-placeholder">
        <ImageIcon size={20} />
        <span>{fileName(path)}</span>
      </div>
    );
  }
  return <img src={url} alt={alt} className={className} loading="lazy" />;
}
