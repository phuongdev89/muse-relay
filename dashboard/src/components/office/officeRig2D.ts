// Articulated 11-point 2D Chibi/Character Rig ported from h2-2d-studio/engine/rig.js
// Rig units: head radius 26, total height ~205. Origin (0, 0) = ground contact between feet, negative y = up.

export type Pt2D = [number, number];

export interface Pose {
  hip: Pt2D;
  neck: Pt2D;
  head: Pt2D;
  eN: Pt2D;
  hN: Pt2D;
  eF: Pt2D;
  hF: Pt2D;
  kN: Pt2D;
  fN: Pt2D;
  kF: Pt2D;
  fF: Pt2D;
}

export type PoseName =
  | "stand"
  | "relaxed"
  | "explain"
  | "cheer"
  | "sad"
  | "sit"
  | "sitBack"
  | "lie";

export const POSES: Record<PoseName, Pose> = {
  stand: {
    hip: [0, -92],
    neck: [0, -150],
    head: [2, -180],
    eN: [7, -121],
    hN: [9, -93],
    eF: [-5, -121],
    hF: [-7, -94],
    kN: [5, -46],
    fN: [5, 0],
    kF: [-5, -46],
    fF: [-7, 0],
  },
  relaxed: {
    hip: [0, -92],
    neck: [-1, -150],
    head: [1, -180],
    eN: [10, -122],
    hN: [5, -95],
    eF: [-9, -121],
    hF: [-6, -95],
    kN: [8, -46],
    fN: [12, 0],
    kF: [-8, -46],
    fF: [-14, 0],
  },
  explain: {
    hip: [0, -92],
    neck: [1, -150],
    head: [4, -180],
    eN: [20, -122],
    hN: [44, -136],
    eF: [-14, -122],
    hF: [-26, -128],
    kN: [7, -46],
    fN: [10, 0],
    kF: [-7, -46],
    fF: [-12, 0],
  },
  cheer: {
    hip: [0, -94],
    neck: [0, -152],
    head: [2, -183],
    eN: [18, -172],
    hN: [26, -208],
    eF: [-18, -172],
    hF: [-24, -208],
    kN: [8, -47],
    fN: [12, 0],
    kF: [-8, -47],
    fF: [-12, 0],
  },
  sad: {
    hip: [0, -90],
    neck: [4, -144],
    head: [10, -170],
    eN: [9, -116],
    hN: [10, -88],
    eF: [-2, -116],
    hF: [-2, -88],
    kN: [5, -45],
    fN: [5, 0],
    kF: [-5, -45],
    fF: [-7, 0],
  },
  sit: {
    hip: [0, -72],
    neck: [2, -130],
    head: [5, -160],
    eN: [12, -100],
    hN: [30, -84],
    eF: [-2, -100],
    hF: [16, -80],
    kN: [40, -74],
    fN: [40, 0],
    kF: [34, -72],
    fF: [30, 0],
  },
  sitBack: {
    hip: [-4, -72],
    neck: [-14, -128],
    head: [-12, -158],
    eN: [-2, -100],
    hN: [18, -84],
    eF: [-20, -100],
    hF: [-8, -80],
    kN: [36, -76],
    fN: [44, 0],
    kF: [30, -74],
    fF: [34, 0],
  },
  lie: {
    hip: [0, -14],
    neck: [-58, -16],
    head: [-88, -20],
    eN: [-36, -6],
    hN: [-14, -4],
    eF: [-40, -24],
    hF: [-22, -30],
    kN: [44, -14],
    fN: [88, -10],
    kF: [44, -22],
    fF: [86, -20],
  },
};

export type ExpressionName =
  | "neutral"
  | "smile"
  | "happy"
  | "joy"
  | "determined"
  | "sad"
  | "cry"
  | "sleepy"
  | "thinking"
  | "calm";

export type HeadwearType =
  | "none"
  | "cap"
  | "capBack"
  | "beanie"
  | "headband"
  | "bun"
  | "ponytail"
  | "hood";

export type EyewearType = "none" | "glasses" | "sunglasses";

export type OutfitTopType = "none" | "hoodie" | "tshirt" | "dress" | "suit" | "tracksuit";

export interface OutfitConfig {
  top?: OutfitTopType;
  color?: string;
  color2?: string;
  legs?: string;
  head?: HeadwearType;
  headColor?: string;
  face?: EyewearType;
  faceColor?: string;
}

export interface RimLightConfig {
  color: string;
  dir?: Pt2D;
  w?: number;
}

export interface DrawFigureOptions {
  x: number;
  y: number;
  s?: number;
  facing?: 1 | -1;
  pose?: PoseName | Pose;
  outfit?: OutfitConfig;
  expr?: ExpressionName;
  talk?: number;
  blink?: boolean;
  look?: Pt2D;
  front?: boolean;
  rim?: RimLightConfig | null;
  alpha?: number;
  shadow?: boolean;
  dim?: boolean;
  noFace?: boolean;
}

const INK = "#181d2c";
const INK_FAR = "#0f1320";

function clamp(v: number, lo = 0, hi = 1): number {
  return Math.max(lo, Math.min(hi, v));
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function lerp2(a: Pt2D, b: Pt2D, t: number): Pt2D {
  return [lerp(a[0], b[0], t), lerp(a[1], b[1], t)];
}

function shade(hexColor: string, amt: number): string {
  const clean = hexColor.replace("#", "");
  if (clean.length !== 6) return hexColor;
  const num = parseInt(clean, 16);
  const r = clamp(Math.round(((num >> 16) & 255) + 255 * amt), 0, 255);
  const g = clamp(Math.round(((num >> 8) & 255) + 255 * amt), 0, 255);
  const b = clamp(Math.round((num & 255) + 255 * amt), 0, 255);
  return `#${((1 << 24) | (r << 16) | (g << 8) | b).toString(16).slice(1)}`;
}

function circle(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  r: number,
  fill: string,
) {
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.fillStyle = fill;
  ctx.fill();
}

function seg(
  ctx: CanvasRenderingContext2D,
  pts: Pt2D[],
  w: number,
  stroke: string,
) {
  if (pts.length < 2) return;
  ctx.beginPath();
  ctx.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < pts.length; i++) {
    ctx.lineTo(pts[i][0], pts[i][1]);
  }
  ctx.lineWidth = w;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.strokeStyle = stroke;
  ctx.stroke();
}

function poly(ctx: CanvasRenderingContext2D, pts: Pt2D[], fill: string) {
  if (pts.length < 3) return;
  ctx.beginPath();
  ctx.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < pts.length; i++) {
    ctx.lineTo(pts[i][0], pts[i][1]);
  }
  ctx.closePath();
  ctx.fillStyle = fill;
  ctx.fill();
}

function asPose(p?: PoseName | Pose): Pose {
  if (!p) return POSES.stand;
  return typeof p === "string" ? POSES[p] : p;
}

export function breathe(
  pose: PoseName | Pose,
  t: number,
  amt = 1,
  seed = 1,
): Pose {
  const base = asPose(pose);
  const b = Math.sin(t * 2.2 + seed) * 1.6 * amt;
  const sway = Math.sin(t * 0.9 + seed * 1.7) * 1.3 * amt;
  return {
    ...base,
    neck: [base.neck[0] + sway, base.neck[1] + b],
    head: [base.head[0] + sway, base.head[1] + b * 1.2],
    eN: [base.eN[0] + sway, base.eN[1] + b],
    hN: [base.hN[0] + sway, base.hN[1] + b],
    eF: [base.eF[0] + sway, base.eF[1] + b],
    hF: [base.hF[0] + sway, base.hF[1] + b],
  };
}

export function walkPose(phase: number, run = false): Pose {
  const s = Math.sin(phase);
  const c = Math.cos(phase);
  const A = run ? 1.7 : 1;
  const lean = run ? 12 : 3;
  const hipY = -92 + Math.abs(c) * (run ? 6 : 3) - (run ? 6 : 0);

  const leg = (sg: number) => {
    const sw = s * sg;
    const fx = sw * 26 * A;
    const lift =
      Math.max(0, -Math.cos(phase + (sg > 0 ? 0 : Math.PI))) * 18 * A;
    return {
      k: [
        fx * 0.6 + 6 * A * (lift > 4 ? 1 : 0.3),
        -46 - lift * 0.4,
      ] as Pt2D,
      f: [fx, -lift * 0.6] as Pt2D,
    };
  };

  const n = leg(1);
  const f = leg(-1);

  const arm = (sg: number) => {
    const sw = -s * sg;
    return {
      e: [lean * 0.6 + sw * 12 * A, -122] as Pt2D,
      h: [
        lean * 0.6 + sw * 24 * A + (run ? 10 : 0),
        run ? -112 - Math.abs(sw) * 8 : -96,
      ] as Pt2D,
    };
  };

  const an = arm(1);
  const af = arm(-1);

  return {
    hip: [0, hipY],
    neck: [lean, hipY - 58],
    head: [lean + 3, hipY - 88],
    eN: an.e,
    hN: an.h,
    eF: af.e,
    hF: af.h,
    kN: n.k,
    fN: n.f,
    kF: f.k,
    fF: f.f,
  };
}

interface ExprSpec {
  eyes: "dot" | "happy" | "closed" | "sleepy" | "angry" | "sad";
  mouth: "smile" | "grin" | "flat" | "frown";
  m: number;
  brows?: "angry" | "worried";
  look?: Pt2D;
  tears?: boolean;
}

const EXPR: Record<ExpressionName, ExprSpec> = {
  neutral: { eyes: "dot", mouth: "smile", m: 0.25 },
  smile: { eyes: "dot", mouth: "smile", m: 0.6 },
  happy: { eyes: "happy", mouth: "smile", m: 0.8 },
  joy: { eyes: "happy", mouth: "grin", m: 1 },
  determined: { eyes: "angry", mouth: "flat", m: 0.5, brows: "angry" },
  sad: { eyes: "sad", mouth: "frown", m: 0.7, brows: "worried" },
  cry: {
    eyes: "closed",
    mouth: "frown",
    m: 1,
    brows: "worried",
    tears: true,
  },
  sleepy: { eyes: "sleepy", mouth: "flat", m: 0.3 },
  thinking: { eyes: "dot", mouth: "flat", m: 0.4, look: [0.5, -0.6] },
  calm: { eyes: "closed", mouth: "smile", m: 0.4 },
};

export function face(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  r: number,
  o: {
    expr?: ExpressionName;
    dir?: number;
    look?: Pt2D;
    color?: string;
    blink?: boolean;
    talk?: number;
  } = {},
) {
  const ex = EXPR[o.expr || "neutral"] || EXPR.neutral;
  const dir = o.dir ?? 0;
  const look = o.look || ex.look || [0, 0];
  const white = o.color || "#fbf6ee";
  const ox = cx + dir * r * 0.32 + look[0] * r * 0.08;
  const oy = cy + r * 0.02 + look[1] * r * 0.06;
  const sp = r * (dir ? 0.3 : 0.36);
  const ey = oy - r * 0.12;
  const er = r * 0.13;
  const eyesX = [ox - sp + dir * r * 0.04, ox + sp + dir * r * 0.04];

  ctx.save();
  eyesX.forEach((x, i) => {
    const far = dir !== 0 && ((dir > 0 && i === 0) || (dir < 0 && i === 1));
    const sx = far ? 0.78 : 1;
    if (o.blink || ex.eyes === "closed") {
      seg(
        ctx,
        [
          [x - er * sx, ey + er * 0.2],
          [x + er * sx, ey + er * 0.2],
        ],
        r * 0.07,
        white,
      );
      return;
    }
    switch (ex.eyes) {
      case "happy":
        ctx.beginPath();
        ctx.arc(x, ey + er * 0.4, er * sx, Math.PI * 1.1, Math.PI * 1.9);
        ctx.lineWidth = r * 0.075;
        ctx.lineCap = "round";
        ctx.strokeStyle = white;
        ctx.stroke();
        break;
      case "sleepy":
        ctx.beginPath();
        ctx.ellipse(x, ey + er * 0.25, er * 1.05 * sx, er * 0.55, 0, 0, Math.PI);
        ctx.fillStyle = white;
        ctx.fill();
        seg(
          ctx,
          [
            [x - er * 1.15 * sx, ey + er * 0.2],
            [x + er * 1.15 * sx, ey + er * 0.2],
          ],
          r * 0.05,
          white,
        );
        break;
      case "angry":
        ctx.beginPath();
        ctx.ellipse(x, ey + er * 0.2, er * sx, er * 0.8, 0, 0, Math.PI * 2);
        ctx.fillStyle = white;
        ctx.fill();
        break;
      case "sad":
        ctx.beginPath();
        ctx.ellipse(x, ey + er * 0.25, er * 0.9 * sx, er * 0.9, 0, 0, Math.PI * 2);
        ctx.fillStyle = white;
        ctx.fill();
        break;
      default:
        ctx.beginPath();
        ctx.ellipse(x, ey, er * 0.95 * sx, er * 1.15, 0, 0, Math.PI * 2);
        ctx.fillStyle = white;
        ctx.fill();
    }
  });

  if (ex.brows) {
    const bw = r * 0.06;
    const by = ey - er * 1.9;
    eyesX.forEach((x, i) => {
      const s = i === 0 ? -1 : 1;
      let a: Pt2D = [x - er * 1.1, by];
      let b: Pt2D = [x + er * 1.1, by];
      if (ex.brows === "angry") {
        a = [x - er * 1.1, by - s * er * 0.45];
        b = [x + er * 1.1, by + s * er * 0.45];
      } else if (ex.brows === "worried") {
        a = [x - er * 1.1, by + s * er * 0.4];
        b = [x + er * 1.1, by - s * er * 0.4];
      }
      seg(ctx, [a, b], bw, white);
    });
  }

  const mx = ox + dir * r * 0.05;
  const my = oy + r * 0.3;
  const mw = r * 0.3 * (dir ? 0.85 : 1);
  const lw = r * 0.07;
  const talk = clamp(o.talk || 0);
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.strokeStyle = white;
  ctx.fillStyle = white;
  ctx.lineWidth = lw;

  if (talk > 0.05) {
    ctx.beginPath();
    ctx.ellipse(
      mx,
      my,
      mw * (0.5 + 0.2 * talk),
      r * (0.04 + 0.13 * talk),
      0,
      0,
      Math.PI * 2,
    );
    ctx.fill();
  } else {
    const m = ex.m;
    switch (ex.mouth) {
      case "smile":
        ctx.beginPath();
        ctx.moveTo(mx - mw, my - r * 0.02);
        ctx.quadraticCurveTo(mx, my + r * 0.2 * m, mx + mw, my - r * 0.02);
        ctx.stroke();
        break;
      case "grin":
        ctx.beginPath();
        ctx.moveTo(mx - mw * 1.1, my - r * 0.04);
        ctx.quadraticCurveTo(mx, my + r * 0.34, mx + mw * 1.1, my - r * 0.04);
        ctx.closePath();
        ctx.fill();
        break;
      case "flat":
        ctx.beginPath();
        ctx.moveTo(mx - mw * 0.75, my);
        ctx.lineTo(mx + mw * 0.75, my);
        ctx.stroke();
        break;
      case "frown":
        ctx.beginPath();
        ctx.moveTo(mx - mw * 0.8, my + r * 0.06);
        ctx.quadraticCurveTo(
          mx,
          my - r * 0.12 * m,
          mx + mw * 0.8,
          my + r * 0.06,
        );
        ctx.stroke();
        break;
    }
  }

  if (ex.tears) {
    ctx.fillStyle = "rgba(159, 208, 255, 0.9)";
    eyesX.forEach((x) => {
      ctx.beginPath();
      ctx.ellipse(x, ey + er * 2.2, er * 0.35, er * 0.7, 0, 0, Math.PI * 2);
      ctx.fill();
    });
  }
  ctx.restore();
}

function headwear(
  ctx: CanvasRenderingContext2D,
  hx: number,
  hy: number,
  R: number,
  o: OutfitConfig,
  f: number,
  ink: string,
) {
  const c = o.headColor || o.color || "#d64a33";
  switch (o.head) {
    case "cap":
    case "capBack": {
      const back = o.head === "capBack" ? -1 : 1;
      ctx.beginPath();
      ctx.arc(hx, hy - R * 0.36, R * 1.0, Math.PI * 1.0, Math.PI * 2.0);
      ctx.closePath();
      ctx.fillStyle = c;
      ctx.fill();
      ctx.beginPath();
      ctx.ellipse(
        hx + f * back * R * 0.95,
        hy - R * 0.42,
        R * 0.78,
        R * 0.15,
        0,
        0,
        Math.PI * 2,
      );
      ctx.fillStyle = shade(c, -0.15);
      ctx.fill();
      break;
    }
    case "beanie": {
      ctx.beginPath();
      ctx.arc(hx, hy - R * 0.42, R * 1.02, Math.PI * 1.0, Math.PI * 2.0);
      ctx.lineTo(hx + R * 1.02, hy - R * 0.42);
      ctx.closePath();
      ctx.fillStyle = c;
      ctx.fill();
      ctx.beginPath();
      ctx.roundRect(
        hx - R * 1.08,
        hy - R * 0.62,
        R * 2.16,
        R * 0.32,
        R * 0.12,
      );
      ctx.fillStyle = shade(c, -0.18);
      ctx.fill();
      circle(ctx, hx - f * R * 0.15, hy - R * 1.42, R * 0.14, shade(c, 0.1));
      break;
    }
    case "headband":
      ctx.beginPath();
      ctx.roundRect(
        hx - R * 1.02,
        hy - R * 0.62,
        R * 2.04,
        R * 0.3,
        R * 0.1,
      );
      ctx.fillStyle = c;
      ctx.fill();
      break;
    case "bun":
      circle(ctx, hx - f * R * 0.55, hy - R * 0.95, R * 0.42, ink);
      break;
    case "ponytail":
      seg(
        ctx,
        [
          [hx - f * R * 0.9, hy - R * 0.4],
          [hx - f * R * 1.5, hy + R * 0.2],
          [hx - f * R * 1.3, hy + R * 0.7],
        ],
        R * 0.36,
        ink,
      );
      break;
  }
}

function eyewear(
  ctx: CanvasRenderingContext2D,
  hx: number,
  hy: number,
  R: number,
  o: OutfitConfig,
  dir: number,
) {
  if (!o.face || o.face === "none") return;
  const ox = hx + dir * R * 0.32;
  const ey = hy - R * 0.1;
  const sp = R * (dir ? 0.3 : 0.36);
  const fc = o.faceColor || "#e8e2d6";
  if (o.face === "glasses") {
    ctx.lineWidth = R * 0.07;
    ctx.strokeStyle = fc;
    [ox - sp, ox + sp].forEach((x) => {
      ctx.beginPath();
      ctx.arc(x + dir * R * 0.04, ey, R * 0.24, 0, Math.PI * 2);
      ctx.stroke();
    });
    seg(
      ctx,
      [
        [ox - sp + R * 0.24, ey],
        [ox + sp - R * 0.2, ey],
      ],
      R * 0.05,
      fc,
    );
  } else if (o.face === "sunglasses") {
    ctx.fillStyle = "#05050a";
    [ox - sp, ox + sp].forEach((x) => {
      ctx.beginPath();
      ctx.roundRect(
        x - R * 0.26 + dir * R * 0.04,
        ey - R * 0.14,
        R * 0.52,
        R * 0.3,
        R * 0.1,
      );
      ctx.fill();
    });
    seg(
      ctx,
      [
        [ox - sp, ey - R * 0.05],
        [ox + sp, ey - R * 0.05],
      ],
      R * 0.06,
      "#05050a",
    );
  }
}

function body(
  ctx: CanvasRenderingContext2D,
  p: Pose,
  o: DrawFigureOptions,
  mono: string | null,
  monoFar: string | null,
  isRim: boolean,
) {
  const out = o.outfit || {};
  const ink = mono || (o.dim ? "#1a1520" : INK);
  const far = monoFar || INK_FAR;
  const col = (c: string) => mono || c;
  const R = 26;
  const LW = 12;
  const TW = 15;
  const top = out.top || "none";
  const tc = out.color || "#6366f1";

  // Far leg & arm
  seg(ctx, [p.hip, p.kF, p.fF], LW, far);
  seg(ctx, [p.fF, [p.fF[0] + 9, p.fF[1]]], LW, far);
  seg(ctx, [p.neck, p.eF, p.hF], LW - 1, far);
  if (top === "hoodie" || top === "tracksuit" || top === "suit") {
    const sleeveC = top === "suit" ? out.color || "#2b2a33" : tc;
    seg(
      ctx,
      [lerp2(p.neck, p.eF, 0.2), p.eF, lerp2(p.eF, p.hF, 0.85)],
      LW + 5,
      col(shade(sleeveC, -0.35)),
    );
  }

  // Dress skirt
  if (top === "dress") {
    poly(
      ctx,
      [
        [p.neck[0] - 10, p.neck[1] + 6],
        [p.neck[0] + 10, p.neck[1] + 6],
        [p.hip[0] + 30, p.hip[1] + 40],
        [p.hip[0] - 30, p.hip[1] + 40],
      ],
      col(tc),
    );
  }

  // Near leg
  const legC = out.legs ? col(out.legs) : ink;
  seg(ctx, [p.hip, p.kN, p.fN], LW, legC);
  seg(ctx, [p.fN, [p.fN[0] + 10, p.fN[1]]], LW, ink);

  // Torso
  seg(ctx, [p.hip, p.neck], TW, ink);
  if (
    top === "hoodie" ||
    top === "tracksuit" ||
    top === "tshirt" ||
    top === "suit"
  ) {
    const c = top === "suit" ? out.color || "#2b2a33" : tc;
    const len = top === "tshirt" ? 0.9 : 1.08;
    const hb = lerp2(p.neck, p.hip, len);
    poly(
      ctx,
      [
        [p.neck[0] - 13, p.neck[1] + 2],
        [p.neck[0] + 13, p.neck[1] + 2],
        [hb[0] + 16, hb[1]],
        [hb[0] - 16, hb[1]],
      ],
      col(c),
    );
    ctx.beginPath();
    ctx.ellipse(p.neck[0], p.neck[1] + 4, 14, 7, 0, 0, Math.PI * 2);
    ctx.fillStyle = col(c);
    ctx.fill();
    if (!isRim) {
      if (top === "hoodie") {
        seg(
          ctx,
          [
            [p.neck[0] + 4, p.neck[1] + 8],
            [p.neck[0] + 5, p.neck[1] + 34],
          ],
          2.6,
          "#f4efe6",
        );
        seg(
          ctx,
          [
            [p.neck[0] + 10, p.neck[1] + 8],
            [p.neck[0] + 11, p.neck[1] + 30],
          ],
          2.6,
          "#f4efe6",
        );
      }
      if (top === "suit") {
        poly(
          ctx,
          [
            [p.neck[0] + 4, p.neck[1] + 4],
            [p.neck[0] + 9, p.neck[1] + 4],
            [p.neck[0] + 7, p.neck[1] + 34],
          ],
          out.color2 || "#7a1f2b",
        );
      }
    }
  }

  // Near arm
  seg(ctx, [p.neck, p.eN, p.hN], LW - 1, ink);
  if (top === "hoodie" || top === "tracksuit" || top === "suit") {
    const c = top === "suit" ? out.color || "#2b2a33" : tc;
    seg(
      ctx,
      [lerp2(p.neck, p.eN, 0.15), p.eN, lerp2(p.eN, p.hN, 0.85)],
      LW + 6,
      col(c),
    );
  }
  if (top === "tshirt") {
    seg(
      ctx,
      [lerp2(p.neck, p.eN, 0.1), lerp2(p.neck, p.eN, 0.6)],
      LW + 6,
      col(tc),
    );
  }

  // Head
  const hx = p.head[0];
  const hy = p.head[1];
  if (top === "hoodie" && out.head === "hood") {
    circle(ctx, hx - 3, hy + 2, R * 1.2, col(tc));
  } else if (top === "hoodie") {
    ctx.beginPath();
    ctx.ellipse(p.neck[0] - 9, p.neck[1] - 2, 13, 11, -0.5, 0, Math.PI * 2);
    ctx.fillStyle = col(shade(tc, -0.12));
    ctx.fill();
  }
  seg(ctx, [p.neck, [hx * 0.6, hy + R * 0.9]], TW - 2, ink);
  circle(ctx, hx, hy, R, ink);
  if (top === "hoodie" && out.head === "hood" && !isRim) {
    ctx.beginPath();
    ctx.arc(hx - 3, hy + 2, R * 1.2, Math.PI * 0.75, Math.PI * 1.65);
    ctx.lineWidth = 6;
    ctx.strokeStyle = shade(tc, -0.2);
    ctx.stroke();
  }
  if (!isRim && !o.noFace) {
    ctx.save();
    ctx.translate(hx, hy);
    const dir = o.front ? 0 : 1;
    face(ctx, 0, 0, R, {
      expr: o.expr,
      talk: o.talk,
      blink: o.blink,
      look: o.look,
      dir,
    });
    eyewear(ctx, 0, 0, R, out, dir);
    ctx.restore();
  }
  headwear(ctx, hx, hy, R, out, 1, mono || ink);
}

export function drawFigure(ctx: CanvasRenderingContext2D, o: DrawFigureOptions) {
  const pose = asPose(o.pose || "stand");
  const s = o.s ?? 1;
  const f = o.facing ?? 1;

  ctx.save();
  ctx.globalAlpha *= o.alpha ?? 1;

  if (o.shadow !== false) {
    ctx.fillStyle = "rgba(0, 0, 0, 0.38)";
    ctx.beginPath();
    ctx.ellipse(o.x, o.y + 2 * s, 44 * s, 8 * s, 0, 0, Math.PI * 2);
    ctx.fill();
  }

  ctx.translate(o.x, o.y);
  ctx.scale(s * f, s);

  if (o.rim) {
    const w = (o.rim.w ?? 4.5) / s;
    const d = o.rim.dir || [0, -1];
    const L = Math.hypot(d[0], d[1]) || 1;
    ctx.save();
    ctx.translate((d[0] / L) * w * f, (d[1] / L) * w);
    body(ctx, pose, o, o.rim.color, o.rim.color, true);
    ctx.restore();
  }

  body(ctx, pose, o, null, null, false);
  ctx.restore();
}

export function hashString(str: string): number {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}
