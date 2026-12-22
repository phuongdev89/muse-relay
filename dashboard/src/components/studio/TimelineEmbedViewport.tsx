import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";

const ZOOM_LEVELS = [1, 2, 4, 8, 16];
const BASE_PIXELS_PER_SCENE = 120;

export function TimelineEmbedViewport({
  children, fullscreenTarget, progressPercent, sceneCount,
}: {
  children: ReactNode;
  fullscreenTarget: RefObject<HTMLElement>;
  progressPercent: number;
  sceneCount: number;
}) {
  const viewport = useRef<HTMLDivElement>(null);
  const zoomAnchor = useRef<{ ratio: number; offset: number } | null>(null);
  const [zoomIndex, setZoomIndex] = useState(0);
  const [pan, setPan] = useState(0);
  const [hasOverflow, setHasOverflow] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const zoom = ZOOM_LEVELS[zoomIndex]!;

  function changeZoom(index: number) {
    const element = viewport.current;
    if (!element || index === zoomIndex) return;
    const position = progressPercent / 100;
    const playheadOffset = position * element.scrollWidth - element.scrollLeft;
    const playheadIsVisible = playheadOffset >= 0 && playheadOffset <= element.clientWidth;
    const offset = playheadIsVisible ? playheadOffset : element.clientWidth / 2;
    const ratio = (element.scrollLeft + offset) / element.scrollWidth;
    zoomAnchor.current = { ratio, offset };
    setZoomIndex(index);
  }

  useLayoutEffect(() => {
    const element = viewport.current;
    const anchor = zoomAnchor.current;
    if (!element || !anchor) return;
    element.scrollLeft = anchor.ratio * element.scrollWidth - anchor.offset;
    zoomAnchor.current = null;
  }, [zoom]);

  useEffect(() => {
    const element = viewport.current;
    if (!element) return;

    const syncPan = () => {
      const max = element.scrollWidth - element.clientWidth;
      setHasOverflow(max > 1);
      setPan(max > 1 ? element.scrollLeft / max : 0);
    };
    const wheel = (event: WheelEvent) => {
      // Let the browser handle trackpad horizontal and Shift-wheel normally.
      if (event.ctrlKey || event.shiftKey || Math.abs(event.deltaX) >= Math.abs(event.deltaY)) return;
      const max = element.scrollWidth - element.clientWidth;
      if (max <= 0) return;
      const scale = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16
        : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? element.clientWidth : 1;
      const next = Math.max(0, Math.min(max, element.scrollLeft + event.deltaY * scale));
      if (next === element.scrollLeft) return;
      event.preventDefault();
      element.scrollLeft = next;
    };

    const observer = new ResizeObserver(syncPan);
    observer.observe(element);
    if (element.firstElementChild) observer.observe(element.firstElementChild);
    element.addEventListener("scroll", syncPan, { passive: true });
    element.addEventListener("wheel", wheel, { passive: false });
    syncPan();
    return () => {
      observer.disconnect();
      element.removeEventListener("scroll", syncPan);
      element.removeEventListener("wheel", wheel);
    };
  }, [zoom]);

  useEffect(() => {
    const target = fullscreenTarget.current;
    const update = () => setFullscreen(document.fullscreenElement === target);
    document.addEventListener("fullscreenchange", update);
    return () => document.removeEventListener("fullscreenchange", update);
  }, [fullscreenTarget]);

  useEffect(() => {
    if (!expanded) return;
    const target = fullscreenTarget.current;
    const close = (event: KeyboardEvent) => {
      if (event.key === "Escape") setExpanded(false);
    };
    target?.classList.add("embed-expanded");
    document.addEventListener("keydown", close);
    return () => {
      target?.classList.remove("embed-expanded");
      document.removeEventListener("keydown", close);
    };
  }, [expanded, fullscreenTarget]);

  async function toggleFullscreen() {
    if (expanded) {
      setExpanded(false);
      return;
    }
    if (fullscreen) {
      await document.exitFullscreen();
      return;
    }
    const target = fullscreenTarget.current;
    const track = viewport.current?.querySelector<HTMLElement>("[role=slider]");
    if (target?.requestFullscreen && document.fullscreenEnabled) {
      try {
        await target.requestFullscreen();
        track?.focus({ preventScroll: true });
        return;
      } catch {
        // Some hosts block native fullscreen for embedded frames.
      }
    }
    setExpanded(true);
    track?.focus({ preventScroll: true });
  }

  return (
    <div className="embed-timeline-editor">
      <div className="embed-timeline-tools">
        <div className="embed-zoom-controls" role="group" aria-label="Zoom timeline">
          <button type="button" aria-label="Thu nhỏ timeline" onClick={() => changeZoom(zoomIndex - 1)} disabled={zoomIndex === 0}>−</button>
          <button type="button" title="Đặt lại zoom" aria-label={`Đặt lại zoom timeline, hiện tại ${zoom}×`} onClick={() => changeZoom(0)}>{zoom}×</button>
          <button type="button" aria-label="Phóng to timeline" onClick={() => changeZoom(zoomIndex + 1)} disabled={zoomIndex === ZOOM_LEVELS.length - 1}>+</button>
        </div>
        <button type="button" aria-pressed={fullscreen || expanded} onClick={toggleFullscreen}>
          {fullscreen || expanded ? "Thoát toàn màn hình" : "Toàn màn hình"}
        </button>
      </div>
      <div className="embed-track-viewport" ref={viewport}>
        <div
          className="embed-track-width"
          style={{ width: `max(${zoom * 100}%, ${sceneCount * BASE_PIXELS_PER_SCENE * zoom}px)` }}
        >
          {children}
        </div>
      </div>
      {hasOverflow && (
        <input
          type="range"
          className="embed-track-pan"
          aria-label="Cuộn ngang timeline"
          min={0}
          max={1000}
          value={Math.round(pan * 1000)}
          onChange={(event) => {
            const element = viewport.current;
            if (!element) return;
            const next = Number(event.currentTarget.value) / 1000;
            element.scrollLeft = next * (element.scrollWidth - element.clientWidth);
            setPan(next);
          }}
        />
      )}
    </div>
  );
}
