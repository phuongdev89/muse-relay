import { useEffect, useRef, useState } from "react";

// CVD-safe categorical palette (Tableau10 subset) — pairs survive deuteranopia
// / protanopia and stay readable on both dark and light themes.
export const CHART_COLORS = [
  "#4E79A7",
  "#F28E2B",
  "#59A14F",
  "#E15759",
  "#B07AA1",
  "#76B7B2",
] as const;

export interface ChartSeries {
  /** key into each datum's `values` record */
  key: string;
  /** human label (already localized by the caller) */
  label: string;
  color: string;
}

export interface ChartDatum {
  /** x-axis / row label (already localized & compacted by the caller) */
  label: string;
  /** one number per series key */
  values: Record<string, number>;
}

// ---- measured width (SVG in CSS pixels keeps text crisp at any size) --------

function useChartWidth(minWidth = 240) {
  const svgRef = useRef<SVGSVGElement | null>(null);
  const [width, setWidth] = useState(560);
  useEffect(() => {
    const svg = svgRef.current;
    const parent = svg?.parentElement;
    if (!parent) return;
    const update = () => {
      const w = parent.clientWidth;
      if (w > 0) setWidth(Math.max(minWidth, w));
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(parent);
    return () => ro.disconnect();
  }, [minWidth]);
  return { svgRef, width };
}

// ---- honest scales -----------------------------------------------------------

/** Rounds a raw max up to 1 / 2 / 2.5 / 5 / 10 × 10^n so gridlines read clean. */
function niceCeil(value: number): number {
  if (value <= 0) return 1;
  const exp = Math.floor(Math.log10(value));
  const base = 10 ** exp;
  const f = value / base;
  const nice = f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10;
  return nice * base;
}

function formatTick(v: number): string {
  if (Math.abs(v) >= 10000) return `${(v / 1000).toFixed(0)}k`;
  return String(Math.round(v * 100) / 100);
}

function truncateLabel(label: string, maxChars: number): string {
  return label.length <= maxChars ? label : `${label.slice(0, maxChars - 1)}…`;
}

function Legend({ series }: { series: ChartSeries[] }) {
  if (series.length <= 1) return null;
  return (
    <div className="chart-legend" aria-hidden="true">
      {series.map((s) => (
        <span key={s.key} className="chart-legend-item">
          <span className="chart-legend-swatch" style={{ background: s.color }} />
          <span>{s.label}</span>
        </span>
      ))}
    </div>
  );
}

const MARGIN = { top: 10, right: 12, bottom: 24, left: 40 };
const GRID_FRACTIONS = [0, 0.25, 0.5, 0.75, 1];

/** Vertical bars — stacked up to 3 series. The value axis ALWAYS starts at 0:
 * bars encode value by length, so a truncated baseline would be a visual lie. */
export function BarChart(props: {
  data: ChartDatum[];
  series: ChartSeries[];
  height?: number;
  ariaLabel: string;
}) {
  const { data, series, height = 190, ariaLabel } = props;
  const { svgRef, width } = useChartWidth();
  const plotW = Math.max(60, width - MARGIN.left - MARGIN.right);
  const plotH = Math.max(40, height - MARGIN.top - MARGIN.bottom);

  const totals = data.map((d) => series.reduce((s, ser) => s + Math.max(0, d.values[ser.key] ?? 0), 0));
  const max = niceCeil(Math.max(1, ...totals));
  const y = (v: number) => plotH - (v / max) * plotH;

  const band = plotW / Math.max(1, data.length);
  const barW = Math.min(band * 0.62, 42);
  const labelStep = Math.max(1, Math.ceil(data.length / 7));

  return (
    <div className="chart-wrap">
      <Legend series={series} />
      <svg
        ref={svgRef}
        width="100%"
        height={height}
        role="img"
        aria-label={ariaLabel}
      >
        <title>{ariaLabel}</title>
        {/* gridlines (width resolves below via a line from x1..x2) */}
        {GRID_FRACTIONS.map((f) => {
          const gy = y(max * f);
          return (
            <line
              key={`grid-${f}`}
              x1={MARGIN.left}
              x2={MARGIN.left + plotW}
              y1={gy}
              y2={gy}
              className={f === 0 ? "chart-grid chart-grid-zero" : "chart-grid"}
            />
          );
        })}
        {GRID_FRACTIONS.map((f) => (
          <text
            key={`tick-${f}`}
            x={MARGIN.left - 6}
            y={y(max * f) + 3.5}
            textAnchor="end"
            className="chart-tick"
          >
            {formatTick(max * f)}
          </text>
        ))}

        {data.map((d, i) => {
          let cum = 0;
          const cx = MARGIN.left + i * band + (band - barW) / 2;
          return (
            <g key={d.label + i}>
              {series.map((ser) => {
                const v = Math.max(0, d.values[ser.key] ?? 0);
                const y0 = y(cum + v);
                const h = (v / max) * plotH;
                cum += v;
                if (h <= 0) return null;
                return (
                  <rect
                    key={ser.key}
                    className="chart-bar"
                    x={cx}
                    y={y0}
                    width={barW}
                    height={Math.max(1, h)}
                    fill={ser.color}
                    rx={1.5}
                  >
                    <title>{`${d.label} · ${ser.label}: ${v}`}</title>
                  </rect>
                );
              })}
              {i % labelStep === 0 && (
                <text
                  x={MARGIN.left + i * band + band / 2}
                  y={height - 6}
                  textAnchor="middle"
                  className="chart-tick"
                >
                  {truncateLabel(d.label, 8)}
                </text>
              )}
            </g>
          );
        })}
      </svg>
    </div>
  );
}

/** Line chart (1–2 series) with optional light area fill. Baseline stays 0 —
 * these are counts, and a zero-start keeps the daily shape honest. */
export function LineChart(props: {
  data: ChartDatum[];
  series: ChartSeries[];
  height?: number;
  ariaLabel: string;
  area?: boolean;
}) {
  const { data, series, height = 190, ariaLabel, area = false } = props;
  const { svgRef, width } = useChartWidth();
  const plotW = Math.max(60, width - MARGIN.left - MARGIN.right);
  const plotH = Math.max(40, height - MARGIN.top - MARGIN.bottom);

  const allVals = data.flatMap((d) => series.map((s) => Math.max(0, d.values[s.key] ?? 0)));
  const max = niceCeil(Math.max(1, ...allVals));
  const y = (v: number) => plotH - (v / max) * plotH;

  const x = (i: number) =>
    data.length <= 1
      ? MARGIN.left + plotW / 2
      : MARGIN.left + (i / (data.length - 1)) * plotW;

  const labelStep = Math.max(1, Math.ceil(data.length / 7));

  return (
    <div className="chart-wrap">
      <Legend series={series} />
      <svg
        ref={svgRef}
        width="100%"
        height={height}
        role="img"
        aria-label={ariaLabel}
      >
        <title>{ariaLabel}</title>
        {GRID_FRACTIONS.map((f) => {
          const gy = y(max * f);
          return (
            <line
              key={`grid-${f}`}
              x1={MARGIN.left}
              x2={MARGIN.left + plotW}
              y1={gy}
              y2={gy}
              className={f === 0 ? "chart-grid chart-grid-zero" : "chart-grid"}
            />
          );
        })}
        {GRID_FRACTIONS.map((f) => (
          <text
            key={`tick-${f}`}
            x={MARGIN.left - 6}
            y={y(max * f) + 3.5}
            textAnchor="end"
            className="chart-tick"
          >
            {formatTick(max * f)}
          </text>
        ))}

        {series.map((ser) => {
          const points = data.map((d, i) => ({ x: x(i), v: Math.max(0, d.values[ser.key] ?? 0) }));
          const line = points.map((p) => `${p.x},${y(p.v)}`).join(" ");
          return (
            <g key={ser.key}>
              {area && points.length > 1 && (
                <polygon
                  className="chart-area"
                  fill={ser.color}
                  points={`${x(0)},${y(0)} ${line} ${x(points.length - 1)},${y(0)}`}
                />
              )}
              {points.length > 1 && (
                <polyline className="chart-line" stroke={ser.color} points={line} />
              )}
              {points.map((p, i) => (
                <circle
                  key={i}
                  className="chart-point"
                  cx={p.x}
                  cy={y(p.v)}
                  r={2.6}
                  fill={ser.color}
                >
                  <title>{`${data[i]?.label ?? ""} · ${ser.label}: ${p.v}`}</title>
                </circle>
              ))}
            </g>
          );
        })}

        {data.map((d, i) =>
          i % labelStep === 0 ? (
            <text
              key={`xl-${d.label}-${i}`}
              x={x(i)}
              y={height - 6}
              textAnchor="middle"
              className="chart-tick"
            >
              {truncateLabel(d.label, 8)}
            </text>
          ) : null,
        )}
      </svg>
    </div>
  );
}

/** Horizontal bars, sorted descending — the right encoding for ranking many
 * categories (by-model). One series, value labeled at the bar end. */
export function HBarChart(props: {
  data: { label: string; value: number }[];
  height?: number;
  ariaLabel: string;
  color?: string;
}) {
  const { data, ariaLabel, color = CHART_COLORS[0] } = props;
  const { svgRef, width } = useChartWidth(220);

  const rows = [...data].sort((a, b) => b.value - a.value);
  const n = Math.max(1, rows.length);
  const rowH = 24;
  const height = Math.max(props.height ?? 0, n * rowH + MARGIN.top + MARGIN.bottom);

  const maxLabelChars = Math.max(...rows.map((r) => r.label.length), 4);
  const labelW = Math.min(150, Math.max(56, maxLabelChars * 6.6 + 12));
  const margin = { ...MARGIN, left: labelW + 6, right: 52 };
  const plotW = Math.max(60, width - margin.left - margin.right);
  const plotH = height - margin.top - margin.bottom;

  const max = niceCeil(Math.max(1, ...rows.map((r) => r.value)));
  const barW = (v: number) => (Math.max(0, v) / max) * plotW;
  const rowY = (i: number) => margin.top + i * rowH + (rowH - 14) / 2;

  return (
    <div className="chart-wrap">
      <svg
        ref={svgRef}
        width="100%"
        height={height}
        role="img"
        aria-label={ariaLabel}
      >
        <title>{ariaLabel}</title>
        {GRID_FRACTIONS.map((f) => {
          const gx = margin.left + barW(max) * f;
          return (
            <line
              key={`grid-${f}`}
              x1={gx}
              x2={gx}
              y1={margin.top}
              y2={margin.top + plotH}
              className={f === 0 ? "chart-grid chart-grid-zero" : "chart-grid"}
            />
          );
        })}
        {rows.map((r, i) => (
          <g key={r.label + i}>
            <rect
              className="chart-bar"
              x={margin.left}
              y={rowY(i)}
              width={Math.max(1, barW(r.value))}
              height={14}
              fill={color}
              rx={2}
            >
              <title>{`${r.label}: ${r.value}`}</title>
            </rect>
            <text
              x={margin.left + barW(r.value) + 5}
              y={rowY(i) + 11}
              className="chart-value"
            >
              {r.value}
            </text>
            <text
              x={margin.left - 6}
              y={rowY(i) + 11}
              textAnchor="end"
              className="chart-hbar-label"
            >
              {truncateLabel(r.label, Math.floor(labelW / 6.6))}
            </text>
          </g>
        ))}
      </svg>
    </div>
  );
}
