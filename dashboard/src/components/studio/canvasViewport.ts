import {
  useEffect,
  useRef,
  type Dispatch,
  type MutableRefObject,
  type RefObject,
  type SetStateAction,
  type TouchEvent as ReactTouchEvent,
} from "react";
import type { CinemaFlowNodePosition } from "../../types";

export interface RootViewportOptions {
  cardWidth: number;
  rootWidth: number;
  rootHeight: number;
}

/**
 * Computes an initial viewport transform centered horizontally on the family
 * tree root (`character` + `root` + `config`/`config_video`) and aligned near
 * the top of the canvas container at a readable zoom level.
 */
export function computeRootViewportTransform(
  positions: Record<string, CinemaFlowNodePosition>,
  fallbackPositions: Record<string, CinemaFlowNodePosition>,
  container: HTMLDivElement,
  dims: RootViewportOptions,
): { x: number; y: number; zoom: number } | null {
  const containerWidth = container.clientWidth;
  const containerHeight = container.clientHeight;
  if (containerWidth <= 0 || containerHeight <= 0) return null;

  const rootPos = positions.root ?? fallbackPositions.root;
  const charPos =
    positions.character_0 ??
    positions.character ??
    fallbackPositions.character_0 ??
    fallbackPositions.character;
  const configPos = positions.config ?? fallbackPositions.config;
  const configVidPos = positions.config_video ?? fallbackPositions.config_video;
  if (!rootPos || !charPos) return null;

  const leftX = configPos ? Math.min(configPos.x, charPos.x, rootPos.x) : Math.min(charPos.x, rootPos.x);
  const rightX = Math.max(
    configVidPos ? configVidPos.x + dims.cardWidth : 0,
    rootPos.x + dims.rootWidth,
    charPos.x + dims.cardWidth,
  );
  const topY = Math.min(
    charPos.y,
    rootPos.y,
    configPos?.y ?? rootPos.y,
    configVidPos?.y ?? rootPos.y,
  );
  const bottomY = Math.max(
    charPos.y + dims.rootHeight,
    rootPos.y + dims.rootHeight,
    (configPos?.y ?? rootPos.y) + dims.rootHeight,
    (configVidPos?.y ?? rootPos.y) + dims.rootHeight,
  );

  const padX = 48;
  const padY = 28;
  const boxWidth = Math.max(dims.rootWidth, rightX - leftX);
  const boxHeight = Math.max(dims.rootHeight, bottomY - topY);
  const scaleX = (containerWidth - padX * 2) / boxWidth;
  const scaleY = (containerHeight - padY * 2) / boxHeight;
  const zoom = Math.min(0.82, Math.max(0.32, Math.min(scaleX, scaleY)));

  const rootCenterX = rootPos.x + dims.rootWidth / 2;
  const x = Math.round(containerWidth / 2 - rootCenterX * zoom);
  const y = Math.round(padY - topY * zoom);
  return { x, y, zoom: +zoom.toFixed(3) };
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  if (target.closest("input, textarea, select, [contenteditable='true']")) return true;
  return target instanceof HTMLElement && target.isContentEditable;
}

function isInteractiveElement(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return Boolean(target.closest("button, a, video, summary, [role='button']"));
}

/**
 * Registers `Delete` (delete option) and `Enter` (approve option) shortcuts
 * while the candidate preview modal is open, guarding against IME composition,
 * modifier keys, editable fields, and focused interactive controls.
 */
export function useCandidateModalShortcuts(options: {
  open: boolean;
  canApprove: boolean;
  canDelete: boolean;
  onApprove: () => void;
  onDelete: () => void;
}): void {
  const latestRef = useRef(options);
  latestRef.current = options;

  useEffect(() => {
    if (!options.open) return;

    const onKeyDown = (event: KeyboardEvent) => {
      const cur = latestRef.current;
      if (!cur.open) return;
      if (event.isComposing || event.repeat || event.defaultPrevented) return;
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      if (isEditableElement(event.target) || isEditableElement(document.activeElement)) return;

      if (event.key === "Delete") {
        if (!cur.canDelete) return;
        event.preventDefault();
        cur.onDelete();
        return;
      }

      if (event.key === "Enter") {
        if (isInteractiveElement(event.target) || isInteractiveElement(document.activeElement)) return;
        if (!cur.canApprove) return;
        event.preventDefault();
        cur.onApprove();
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [options.open]);
}

export interface CanvasViewportTransform {
  x: number;
  y: number;
  zoom: number;
}

export interface TouchPointLike {
  clientX: number;
  clientY: number;
}

export function getTouchDistance(t1: TouchPointLike, t2: TouchPointLike): number {
  return Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY);
}

export function getTouchMidpoint(t1: TouchPointLike, t2: TouchPointLike): TouchPointLike {
  return {
    clientX: (t1.clientX + t2.clientX) / 2,
    clientY: (t1.clientY + t2.clientY) / 2,
  };
}

/**
 * Computes the next viewport transform during a two-finger pinch/pan gesture,
 * keeping the initial world-space midpoint anchored under the current fingers.
 */
export function computePinchTransform(params: {
  rectLeft: number;
  rectTop: number;
  midX: number;
  midY: number;
  dist: number;
  startDist: number;
  startZoom: number;
  worldCenterX: number;
  worldCenterY: number;
  minZoom?: number;
  maxZoom?: number;
}): CanvasViewportTransform | null {
  const {
    rectLeft,
    rectTop,
    midX,
    midY,
    dist,
    startDist,
    startZoom,
    worldCenterX,
    worldCenterY,
    minZoom = 0.2,
    maxZoom = 1.8,
  } = params;
  if (startDist <= 0 || dist <= 0) return null;
  const nextZoom = Math.min(
    maxZoom,
    Math.max(minZoom, +(startZoom * (dist / startDist)).toFixed(3)),
  );
  const localX = midX - rectLeft;
  const localY = midY - rectTop;
  return {
    x: localX - worldCenterX * nextZoom,
    y: localY - worldCenterY * nextZoom,
    zoom: nextZoom,
  };
}

/** Returns true when a touch target belongs to an interactive control or port. */
export function isCanvasTouchBlockedTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return Boolean(
    target.closest(
      ".nodrag, button, a, textarea, input, select, [data-port-out], [data-port-in]",
    ),
  );
}

export interface UseCanvasTouchGesturesOptions {
  containerRef: RefObject<HTMLDivElement | null>;
  transform: CanvasViewportTransform;
  setTransform: Dispatch<SetStateAction<CanvasViewportTransform>>;
  getNodePos: (nodeKey: string) => CinemaFlowNodePosition;
  setNodePositions: Dispatch<SetStateAction<Record<string, CinemaFlowNodePosition>>>;
  activeDragNodeRef: MutableRefObject<{
    nodeKey: string;
    startClientX: number;
    startClientY: number;
    startNodeX: number;
    startNodeY: number;
  } | null>;
  isPanningRef: MutableRefObject<boolean>;
  panStartRef: MutableRefObject<{
    clientX: number;
    clientY: number;
    startX: number;
    startY: number;
  }>;
  canDragNodes?: boolean;
  roundNodePos?: boolean;
  onClearPendingConnect?: () => void;
}

/**
 * Shared touch gesture handlers for CinemaFlow canvases:
 * - 1-finger drag on `[data-drag-node]` moves the node
 * - 1-finger drag on empty canvas or non-interactive card surface pans the viewport
 * - 2-finger pinch/pan zooms around the midpoint and pans simultaneously
 */
export function useCanvasTouchGestures(options: UseCanvasTouchGesturesOptions) {
  const {
    containerRef,
    transform,
    setTransform,
    getNodePos,
    setNodePositions,
    activeDragNodeRef,
    isPanningRef,
    panStartRef,
    canDragNodes = true,
    roundNodePos = false,
    onClearPendingConnect,
  } = options;

  const transformRef = useRef(transform);
  transformRef.current = transform;

  const pinchStateRef = useRef<{
    startDist: number;
    startZoom: number;
    worldCenterX: number;
    worldCenterY: number;
  } | null>(null);

  const handleTouchStartCanvas = (e: ReactTouchEvent<HTMLDivElement>) => {
    if (e.touches.length === 2) {
      activeDragNodeRef.current = null;
      isPanningRef.current = false;
      const t0 = e.touches[0]!;
      const t1 = e.touches[1]!;
      const dist = getTouchDistance(t0, t1);
      if (dist > 0 && containerRef.current) {
        const rect = containerRef.current.getBoundingClientRect();
        const mid = getTouchMidpoint(t0, t1);
        const cur = transformRef.current;
        pinchStateRef.current = {
          startDist: dist,
          startZoom: cur.zoom,
          worldCenterX: (mid.clientX - rect.left - cur.x) / cur.zoom,
          worldCenterY: (mid.clientY - rect.top - cur.y) / cur.zoom,
        };
      }
      return;
    }

    if (e.touches.length !== 1) return;
    pinchStateRef.current = null;
    onClearPendingConnect?.();

    const t0 = e.touches[0]!;
    const target = e.target as HTMLElement | null;
    if (isCanvasTouchBlockedTarget(target)) {
      return;
    }

    const dragHandle = target?.closest("[data-drag-node]") as HTMLElement | null;
    if (dragHandle && canDragNodes) {
      const nodeKey = dragHandle.getAttribute("data-drag-node");
      if (nodeKey) {
        const cur = getNodePos(nodeKey);
        activeDragNodeRef.current = {
          nodeKey,
          startClientX: t0.clientX,
          startClientY: t0.clientY,
          startNodeX: cur.x,
          startNodeY: cur.y,
        };
      }
      return;
    }

    isPanningRef.current = true;
    panStartRef.current = {
      clientX: t0.clientX,
      clientY: t0.clientY,
      startX: transformRef.current.x,
      startY: transformRef.current.y,
    };
  };

  const handleTouchMoveCanvas = (e: ReactTouchEvent<HTMLDivElement>) => {
    if (e.touches.length === 2 && pinchStateRef.current && containerRef.current) {
      const t0 = e.touches[0]!;
      const t1 = e.touches[1]!;
      const dist = getTouchDistance(t0, t1);
      const mid = getTouchMidpoint(t0, t1);
      const rect = containerRef.current.getBoundingClientRect();
      const next = computePinchTransform({
        rectLeft: rect.left,
        rectTop: rect.top,
        midX: mid.clientX,
        midY: mid.clientY,
        dist,
        startDist: pinchStateRef.current.startDist,
        startZoom: pinchStateRef.current.startZoom,
        worldCenterX: pinchStateRef.current.worldCenterX,
        worldCenterY: pinchStateRef.current.worldCenterY,
      });
      if (next) {
        setTransform(next);
      }
      return;
    }

    if (e.touches.length !== 1) return;
    const t0 = e.touches[0]!;
    if (activeDragNodeRef.current) {
      const { nodeKey, startClientX, startClientY, startNodeX, startNodeY } =
        activeDragNodeRef.current;
      const zoom = transformRef.current.zoom;
      const dx = (t0.clientX - startClientX) / zoom;
      const dy = (t0.clientY - startClientY) / zoom;
      setNodePositions((prev) => ({
        ...prev,
        [nodeKey]: {
          x: roundNodePos ? Math.round(startNodeX + dx) : startNodeX + dx,
          y: roundNodePos ? Math.round(startNodeY + dy) : startNodeY + dy,
        },
      }));
      return;
    }

    if (!isPanningRef.current) return;
    const dx = t0.clientX - panStartRef.current.clientX;
    const dy = t0.clientY - panStartRef.current.clientY;
    setTransform((prev) => ({
      ...prev,
      x: panStartRef.current.startX + dx,
      y: panStartRef.current.startY + dy,
    }));
  };

  const handleTouchEndCanvas = (e?: ReactTouchEvent<HTMLDivElement>) => {
    if (!e || e.touches.length === 0) {
      activeDragNodeRef.current = null;
      isPanningRef.current = false;
      pinchStateRef.current = null;
      return;
    }
    if (e.touches.length < 2 && pinchStateRef.current) {
      pinchStateRef.current = null;
      isPanningRef.current = false;
    }
  };

  return {
    handleTouchStartCanvas,
    handleTouchMoveCanvas,
    handleTouchEndCanvas,
  };
}
