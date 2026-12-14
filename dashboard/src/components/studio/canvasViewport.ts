import { useEffect, useRef } from "react";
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
