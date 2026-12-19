export type PortOutDirection = "right" | "bottom";
export type PortInDirection = "left" | "top";

export interface CanvasPoint {
  x: number;
  y: number;
}

export interface DirectionalBezierGeom {
  d: string;
  midX: number;
  midY: number;
}

export function getBottomPortWorldPos(
  pos: CanvasPoint,
  width: number,
  height: number,
): CanvasPoint {
  return {
    x: pos.x + Math.round(width / 2),
    y: pos.y + height,
  };
}

export function getTopPortWorldPos(pos: CanvasPoint, width: number): CanvasPoint {
  return {
    x: pos.x + Math.round(width / 2),
    y: pos.y,
  };
}

/**
 * Computes a smooth cubic Bezier curve and its exact t=0.5 midpoint based on
 * the actual exit/entry port directions, avoiding exaggerated reverse loops
 * when nodes are dragged across sides or zoomed.
 */
export function computeDirectionalBezier(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  outDir: PortOutDirection = "right",
  inDir: PortInDirection = "left",
): DirectionalBezierGeom {
  const dx = x2 - x1;
  const dy = y2 - y1;

  let cx1: number;
  let cy1: number;
  if (outDir === "bottom") {
    const outOffset = dy > 0
      ? Math.max(36, Math.min(160, dy * 0.45))
      : Math.max(32, Math.min(90, Math.abs(dx) * 0.22 + 24));
    cx1 = x1;
    cy1 = y1 + outOffset;
  } else {
    const outOffset = dx > 0
      ? Math.max(36, Math.min(160, dx * 0.45))
      : Math.max(32, Math.min(90, Math.abs(dy) * 0.22 + 24));
    cx1 = x1 + outOffset;
    cy1 = y1;
  }

  let cx2: number;
  let cy2: number;
  if (inDir === "top") {
    const inOffset = dy > 0
      ? Math.max(36, Math.min(160, dy * 0.45))
      : Math.max(32, Math.min(90, Math.abs(dx) * 0.22 + 24));
    cx2 = x2;
    cy2 = y2 - inOffset;
  } else {
    const inOffset = dx > 0
      ? Math.max(36, Math.min(160, dx * 0.45))
      : Math.max(32, Math.min(90, Math.abs(dy) * 0.22 + 24));
    cx2 = x2 - inOffset;
    cy2 = y2;
  }

  const midX = 0.125 * x1 + 0.375 * cx1 + 0.375 * cx2 + 0.125 * x2;
  const midY = 0.125 * y1 + 0.375 * cy1 + 0.375 * cy2 + 0.125 * y2;
  return {
    d: `M ${x1} ${y1} C ${cx1} ${cy1}, ${cx2} ${cy2}, ${x2} ${y2}`,
    midX,
    midY,
  };
}
