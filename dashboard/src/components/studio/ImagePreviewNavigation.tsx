import { useEffect, type ReactNode } from "react";
import { useLang } from "../../lib/i18n";
import { ChevronLeftIcon, ChevronRightIcon } from "../common/Icons";
import { previewImageGallery, type CanvasPreviewMedia } from "./canvasPreview";

type Gallery = ReturnType<typeof previewImageGallery>;

export function ImagePreviewNavigation({gallery, onNavigate, children}: {
  gallery: Gallery;
  onNavigate: (media: CanvasPreviewMedia) => void;
  children: ReactNode;
}) {
  const {lang} = useLang();
  const {previous, next, imageIndex, imageCount, items} = gallery;
  const isVideo = items[0]?.type === "video";
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.defaultPrevented) return;
      const target = event.target;
      if (target instanceof Element && target.closest("input, textarea, select, video, [contenteditable='true']")) return;
      const media = event.key === "ArrowLeft" ? previous : event.key === "ArrowRight" ? next : undefined;
      if (!media) return;
      event.preventDefault();
      onNavigate(media);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [previous, next, onNavigate]);

  const prevLabel = isVideo
    ? (lang === "vi" ? "Video trước" : "Previous video")
    : (lang === "vi" ? "Ảnh trước" : "Previous image");
  const nextLabel = isVideo
    ? (lang === "vi" ? "Video tiếp" : "Next video")
    : (lang === "vi" ? "Ảnh tiếp" : "Next image");

  return <>
    <div className="cf-preview-navigation">
      {previous && <button type="button" className="btn-ghost" onClick={() => onNavigate(previous)} aria-label={prevLabel} title="←"><ChevronLeftIcon size={18}/></button>}
      {children}
      {next && <button type="button" className="btn-ghost" onClick={() => onNavigate(next)} aria-label={nextLabel} title="→"><ChevronRightIcon size={18}/></button>}
    </div>
    {!!imageCount && <div className="cf-preview-count" aria-live="polite">{imageIndex + 1} / {imageCount}</div>}
  </>;
}

export function ImagePreviewNodeStrip({gallery, onNavigate}: {
  gallery: Gallery;
  onNavigate: (media: CanvasPreviewMedia) => void;
}) {
  const {lang} = useLang();
  const {nodes, activeKey} = gallery;
  if (nodes.length < 2) return null;
  return <div className="cf-preview-nodes" role="group" aria-label={lang === "vi" ? "Chọn node" : "Choose node"}>
      {nodes.map(node => <button
        key={node.key}
        ref={element => {
          if (element && node.key === activeKey) {
            const track = element.parentElement;
            if (track && (element.offsetLeft < track.scrollLeft || element.offsetLeft + element.offsetWidth > track.scrollLeft + track.clientWidth)) {
              track.scrollLeft = element.offsetLeft - (track.clientWidth - element.offsetWidth) / 2;
            }
          }
        }}
        type="button"
        className={node.key === activeKey ? "btn" : "btn-ghost"}
        aria-current={node.key === activeKey ? "true" : undefined}
        onClick={() => onNavigate(node.first)}
      >{node.key === "characters" && lang === "vi" ? "Nhân vật" : node.label}</button>)}
    </div>;
}
