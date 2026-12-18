import type { ReactNode } from "react";

export interface FlowGradientEdgeProps {
  /** Unique identifier used for the SVG linearGradient `id` (sanitized internally). */
  id: string;
  /** SVG path `d` attribute. */
  d: string;
  /** Source point X in SVG userSpaceOnUse coordinates. */
  x1: number;
  /** Source point Y in SVG userSpaceOnUse coordinates. */
  y1: number;
  /** Target point X in SVG userSpaceOnUse coordinates. */
  x2: number;
  /** Target point Y in SVG userSpaceOnUse coordinates. */
  y2: number;
  /** Stroke and gradient color (supports CSS variables). */
  color: string;
  strokeWidth?: number;
  strokeDasharray?: string;
  markerEnd?: string;
  /** Radius of the origin dot rendered at (x1, y1). Omit or 0 to hide. */
  startDotRadius?: number;
  /** Renders a softer gradient for inactive/unmet dependency edges. */
  muted?: boolean;
  /** Optional SVG `<title>` tooltip text. */
  title?: string;
  children?: ReactNode;
}

/**
 * Static directional SVG edge that communicates flow direction via a
 * source-to-target opacity gradient (faint at origin, vivid at destination),
 * avoiding continuous CSS/RAF dash animations on low-end devices.
 */
export function FlowGradientEdge({
  id,
  d,
  x1,
  y1,
  x2,
  y2,
  color,
  strokeWidth = 2.4,
  strokeDasharray,
  markerEnd,
  startDotRadius = 0,
  muted = false,
  title,
}: FlowGradientEdgeProps) {
  const gradId = `cf-edge-grad-${id.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
  const startOpacity = muted ? 0.18 : 0.24;
  const endOpacity = muted ? 0.58 : 0.95;

  return (
    <g>
      <defs>
        <linearGradient
          id={gradId}
          gradientUnits="userSpaceOnUse"
          x1={x1}
          y1={y1}
          x2={x2}
          y2={y2}
        >
          <stop offset="0%" stopColor={color} stopOpacity={startOpacity} />
          <stop offset="100%" stopColor={color} stopOpacity={endOpacity} />
        </linearGradient>
      </defs>
      <path
        d={d}
        fill="none"
        stroke={`url(#${gradId})`}
        strokeWidth={strokeWidth}
        strokeDasharray={strokeDasharray}
        markerEnd={markerEnd}
      >
        {title ? <title>{title}</title> : null}
      </path>
      {startDotRadius > 0 ? (
        <circle
          cx={x1}
          cy={y1}
          r={startDotRadius}
          fill={color}
          fillOpacity={muted ? 0.4 : 0.55}
        />
      ) : null}
    </g>
  );
}
