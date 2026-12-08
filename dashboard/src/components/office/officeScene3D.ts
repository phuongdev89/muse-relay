import { officeDeskGrid } from "./officeLayout";
import * as THREE from "three";
import { RoundedBoxGeometry } from "three/addons/geometries/RoundedBoxGeometry.js";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import type { OfficeFleetProject } from "../../types";

export interface OfficeWaypoint {
  x: number;
  z: number;
}

export interface OfficeFacingPoint {
  x: number;
  z: number;
  rot: number;
}

export interface OfficeLoungeGuestSpot {
  projectId: string;
  projectName: string;
  seatX: number;
  seatZ: number;
  seatRot: number;
  serveX: number;
  serveZ: number;
  serveRot: number;
}

export interface OfficePositions {
  bounds: {
    minX: number;
    maxX: number;
    minZ: number;
    maxZ: number;
    width: number;
    depth: number;
    centerX: number;
    centerZ: number;
    maxCameraDist: number;
  };
  workDivX: number;
  dormDivX: number;
  entranceMinZ: number;
  bossDivZ: number;
  doorBossToWork: OfficeWaypoint;
  doorBossToLounge: OfficeWaypoint;
  doorWorkToBoss: OfficeWaypoint;
  doorLoungeToWork: OfficeWaypoint;
  doorWorkToLounge: OfficeWaypoint;
  doorWorkToDorm: OfficeWaypoint;
  doorDormToWork: OfficeWaypoint;
  doorWorkToRestroom: OfficeWaypoint;
  doorRestroomToWork: OfficeWaypoint;
  bossHome: OfficeFacingPoint;
  bossFront: OfficeWaypoint;
  secretaryBossPickup: OfficeWaypoint;
  secretaryHome: {
    deskX: number;
    deskZ: number;
    seatX: number;
    seatZ: number;
    rot: number;
  };
  baristaHome: OfficeFacingPoint;
  baristaPickup: OfficeFacingPoint;
  baristaTeasePoint: OfficeFacingPoint;
  loungeGuests: OfficeLoungeGuestSpot[];
  cafeOrder: OfficeFacingPoint;
  cafeHandoff: OfficeFacingPoint;
  cafeSupplies: Record<"drink" | "coffee" | "snack", OfficeWaypoint>;
  restroom: {
    toilet: OfficeFacingPoint;
    sink: OfficeFacingPoint;
    bounds: { minX: number; maxX: number; minZ: number; maxZ: number };
  };
  guardHome: OfficeFacingPoint;
  sneakPoint: OfficeWaypoint;
  workAisleZ: number;
  workLeftAisleX: number;
  loungeAisleX: number;
  desks: Array<{ x: number; z: number }>;
  deskStacks: THREE.Group[][];
  deskDevices: Array<{
    lid: THREE.Group;
    tablet: THREE.Group;
    screen: THREE.MeshStandardMaterial;
    progress: number;
  }>;
  beds: Array<{ x: number; y: number; z: number; rot: number }>;
  plants: Array<{ x: number; z: number }>;
  windows: Array<{ x: number; z: number; view: THREE.Mesh }>;
}

function seededRand(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

// ---- Shared Geometry, Material & Procedural Canvas Caches ----
const sharedGeoCache = new Map<string, THREE.BufferGeometry>();
const sharedMatCache = new Map<string, THREE.Material>();
const sharedCanvasCache = new Map<string, HTMLCanvasElement>();
const sharedTexCache = new Map<string, THREE.CanvasTexture>();

function markShared<T extends THREE.BufferGeometry | THREE.Material | THREE.Texture>(res: T): T {
  res.userData = { ...res.userData, shared: true };
  return res;
}

function qKey(n: number): string {
  return n.toFixed(4);
}

function getSharedGeo(key: string, create: () => THREE.BufferGeometry): THREE.BufferGeometry {
  let geo = sharedGeoCache.get(key);
  if (!geo) {
    geo = markShared(create());
    sharedGeoCache.set(key, geo);
  }
  return geo;
}

function sBoxGeo(w: number, h: number, d: number): THREE.BufferGeometry {
  return getSharedGeo(`b:${qKey(w)}:${qKey(h)}:${qKey(d)}`, () => new THREE.BoxGeometry(w, h, d));
}

function sRBoxGeo(w: number, h: number, d: number, r: number): THREE.BufferGeometry {
  const safeR = Math.max(0.002, Math.min(r, w * 0.48, h * 0.48, d * 0.48));
  return getSharedGeo(
    `rb:${qKey(w)}:${qKey(h)}:${qKey(d)}:${qKey(safeR)}`,
    () => new RoundedBoxGeometry(w, h, d, 1, safeR)
  );
}

function sCylGeo(rt: number, rb: number, h: number, seg = 12): THREE.BufferGeometry {
  return getSharedGeo(
    `cyl:${qKey(rt)}:${qKey(rb)}:${qKey(h)}:${seg}`,
    () => new THREE.CylinderGeometry(rt, rb, h, seg)
  );
}

function sSphereGeo(
  r: number,
  ws = 10,
  hs = 8,
  phiLen = Math.PI * 2,
  thetaLen = Math.PI
): THREE.BufferGeometry {
  return getSharedGeo(
    `sph:${qKey(r)}:${ws}:${hs}:${qKey(phiLen)}:${qKey(thetaLen)}`,
    () => new THREE.SphereGeometry(r, ws, hs, 0, phiLen, 0, thetaLen)
  );
}

function sTorusGeo(r: number, tube: number, rs = 8, ts = 16, arc = Math.PI * 2): THREE.BufferGeometry {
  return getSharedGeo(
    `tor:${qKey(r)}:${qKey(tube)}:${rs}:${ts}:${qKey(arc)}`,
    () => new THREE.TorusGeometry(r, tube, rs, ts, arc)
  );
}

function sConeGeo(r: number, h: number, seg = 14, openEnded = false): THREE.BufferGeometry {
  return getSharedGeo(
    `cone:${qKey(r)}:${qKey(h)}:${seg}:${openEnded ? 1 : 0}`,
    () => new THREE.ConeGeometry(r, h, seg, 1, openEnded)
  );
}

function sCircleGeo(r: number, seg = 24): THREE.BufferGeometry {
  return getSharedGeo(`cir:${qKey(r)}:${seg}`, () => new THREE.CircleGeometry(r, seg));
}

function sPlaneGeo(w: number, h: number): THREE.BufferGeometry {
  return getSharedGeo(`pl:${qKey(w)}:${qKey(h)}`, () => new THREE.PlaneGeometry(w, h));
}

function sMesh(
  geo: THREE.BufferGeometry,
  mat: THREE.Material,
  x = 0,
  y = 0,
  z = 0,
  castShadow = false,
  receiveShadow = false
): THREE.Mesh {
  const m = new THREE.Mesh(geo, mat);
  m.position.set(x, y, z);
  if (castShadow) m.castShadow = true;
  if (receiveShadow) m.receiveShadow = true;
  return m;
}

function sBox(
  w: number,
  h: number,
  d: number,
  mat: THREE.Material,
  x = 0,
  y = 0,
  z = 0,
  castShadow = false,
  receiveShadow = false
): THREE.Mesh {
  return sMesh(sBoxGeo(w, h, d), mat, x, y, z, castShadow, receiveShadow);
}

function sRoundedBox(
  w: number,
  h: number,
  d: number,
  r: number,
  mat: THREE.Material,
  x = 0,
  y = 0,
  z = 0,
  castShadow = false,
  receiveShadow = false
): THREE.Mesh {
  return sMesh(sRBoxGeo(w, h, d, r), mat, x, y, z, castShadow, receiveShadow);
}

function getSharedStdMat(
  key: string,
  params: THREE.MeshStandardMaterialParameters
): THREE.MeshStandardMaterial {
  let mat = sharedMatCache.get(key) as THREE.MeshStandardMaterial | undefined;
  if (!mat) {
    mat = markShared(new THREE.MeshStandardMaterial(params));
    sharedMatCache.set(key, mat);
  }
  return mat;
}

// ---- Lightweight Procedural Textures (512x512 / 256x256, cached once) ----

function makeScenery(kind: number): THREE.CanvasTexture {
  const cacheKey = `scenery:${kind}`;
  const cached = sharedTexCache.get(cacheKey);
  if (cached) return cached;

  const canvas = document.createElement("canvas");
  canvas.width = 512;
  canvas.height = 192;
  const ctx = canvas.getContext("2d")!;
  ctx.scale(0.5, 0.5);
  const rand = seededRand(101 + kind * 73);

  if (kind === 0) {
    // 0: Sunlit coastal bay with atmospheric horizon haze, headlands & sailboats
    const sky = ctx.createLinearGradient(0, 0, 0, 210);
    sky.addColorStop(0, "#3898d8");
    sky.addColorStop(0.55, "#87cefa");
    sky.addColorStop(1, "#e0f4ff");
    ctx.fillStyle = sky;
    ctx.fillRect(0, 0, 1024, 210);

    const sunGlow = ctx.createRadialGradient(820, 72, 8, 820, 72, 130);
    sunGlow.addColorStop(0, "rgba(255, 252, 220, 0.98)");
    sunGlow.addColorStop(0.3, "rgba(255, 240, 175, 0.45)");
    sunGlow.addColorStop(1, "rgba(255, 240, 175, 0)");
    ctx.fillStyle = sunGlow;
    ctx.fillRect(680, 0, 280, 210);

    for (const [cx, cy, cw, ch] of [
      [140, 66, 110, 26],
      [410, 52, 145, 30],
      [640, 82, 95, 22],
    ]) {
      ctx.fillStyle = "rgba(255,255,255,0.86)";
      ctx.beginPath();
      ctx.ellipse(cx, cy, cw, ch, 0, 0, Math.PI * 2);
      ctx.ellipse(cx - cw * 0.45, cy + 6, cw * 0.6, ch * 0.75, 0, 0, Math.PI * 2);
      ctx.ellipse(cx + cw * 0.45, cy + 8, cw * 0.55, ch * 0.7, 0, 0, Math.PI * 2);
      ctx.fill();
    }

    ctx.fillStyle = "#6fa3bf";
    ctx.beginPath();
    ctx.moveTo(0, 198);
    ctx.quadraticCurveTo(140, 142, 310, 176);
    ctx.quadraticCurveTo(430, 196, 520, 198);
    ctx.closePath();
    ctx.fill();

    const sea = ctx.createLinearGradient(0, 196, 0, 384);
    sea.addColorStop(0, "#0e7490");
    sea.addColorStop(0.45, "#0284c7");
    sea.addColorStop(0.85, "#38bdf8");
    sea.addColorStop(1, "#bae6fd");
    ctx.fillStyle = sea;
    ctx.fillRect(0, 196, 1024, 188);

    for (let y = 202; y < 345; y += 8) {
      const spread = 18 + (y - 200) * 0.45;
      ctx.fillStyle = "rgba(255, 249, 196, 0.32)";
      ctx.fillRect(820 - spread * 0.5 + Math.sin(y * 0.3) * 8, y, spread, 3);
    }

    ctx.strokeStyle = "rgba(224, 242, 254, 0.38)";
    ctx.lineWidth = 2;
    for (let y = 214; y < 350; y += 20) {
      ctx.beginPath();
      for (let x = 0; x <= 1024; x += 24) {
        const wy = y + Math.sin(x / 38 + y * 0.2) * 2.5;
        if (x === 0) ctx.moveTo(x, wy);
        else ctx.lineTo(x, wy);
      }
      ctx.stroke();
    }

    for (const [bx, by, sc] of [
      [280, 228, 1.0],
      [590, 216, 0.78],
      [740, 242, 0.9],
    ]) {
      ctx.fillStyle = "#ffffff";
      ctx.beginPath();
      ctx.moveTo(bx, by - 36 * sc);
      ctx.lineTo(bx + 18 * sc, by);
      ctx.lineTo(bx, by);
      ctx.closePath();
      ctx.fill();
      ctx.fillStyle = "#f1f5f9";
      ctx.beginPath();
      ctx.moveTo(bx - 2 * sc, by - 30 * sc);
      ctx.lineTo(bx - 14 * sc, by);
      ctx.lineTo(bx - 2 * sc, by);
      ctx.closePath();
      ctx.fill();
      ctx.fillStyle = "#334155";
      ctx.beginPath();
      ctx.moveTo(bx - 16 * sc, by + 2);
      ctx.lineTo(bx + 20 * sc, by + 2);
      ctx.lineTo(bx + 14 * sc, by + 8 * sc);
      ctx.lineTo(bx - 12 * sc, by + 8 * sc);
      ctx.closePath();
      ctx.fill();
    }

    ctx.fillStyle = "#f3d7a0";
    ctx.beginPath();
    ctx.moveTo(0, 322);
    ctx.quadraticCurveTo(320, 368, 1024, 332);
    ctx.lineTo(1024, 384);
    ctx.lineTo(0, 384);
    ctx.closePath();
    ctx.fill();
  } else if (kind === 1) {
    // 1: Modern metropolitan skyline with glass towers, atmospheric perspective & boulevard
    const sky = ctx.createLinearGradient(0, 0, 0, 290);
    sky.addColorStop(0, "#4a89c8");
    sky.addColorStop(0.6, "#93c5fd");
    sky.addColorStop(1, "#e2e8f0");
    ctx.fillStyle = sky;
    ctx.fillRect(0, 0, 1024, 384);

    ctx.fillStyle = "#94a3b8";
    for (let i = 0; i < 16; i++) {
      const bw = 46 + ((i * 23) % 36);
      const bh = 90 + ((i * 47) % 120);
      ctx.fillRect(i * 66 + 10, 305 - bh, bw, bh);
    }

    const towerPalettes = [
      ["#334155", "#64748b", "#bae6fd"],
      ["#1e3a5f", "#3b82f6", "#e0f2fe"],
      ["#475569", "#94a3b8", "#f8fafc"],
      ["#3f4f5f", "#7dd3fc", "#f1f5f9"],
    ];
    for (let i = 0; i < 12; i++) {
      const pal = towerPalettes[i % towerPalettes.length]!;
      const x = 18 + i * 84;
      const bw = 64 + (i % 3) * 8;
      const bh = 120 + ((i * 53) % 145);
      const topY = 316 - bh;
      const grad = ctx.createLinearGradient(x, topY, x + bw, 316);
      grad.addColorStop(0, pal[0]!);
      grad.addColorStop(1, pal[1]!);
      ctx.fillStyle = grad;
      ctx.fillRect(x, topY, bw, bh);

      ctx.fillStyle = "#1e293b";
      ctx.fillRect(x + 8, topY - 8, bw - 16, 8);

      ctx.fillStyle = pal[2]!;
      for (let wy = topY + 10; wy < 306; wy += 14) {
        for (let wx = x + 6; wx < x + bw - 10; wx += 12) {
          ctx.globalAlpha = 0.25 + rand() * 0.55;
          ctx.fillRect(wx, wy, 7, 8);
        }
      }
      ctx.globalAlpha = 1;
    }

    ctx.fillStyle = "#334155";
    ctx.fillRect(0, 316, 1024, 68);
    ctx.fillStyle = "#cbd5e1";
    ctx.fillRect(0, 314, 1024, 6);
    ctx.fillStyle = "#f8fafc";
    for (let x = 20; x < 1024; x += 88) {
      ctx.fillRect(x, 348, 44, 4);
    }
    for (let x = 32; x < 1024; x += 68) {
      ctx.fillStyle = "#15803d";
      ctx.beginPath();
      ctx.arc(x, 308, 16 + (x % 5), 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = "#22c55e";
      ctx.beginPath();
      ctx.arc(x - 4, 304, 11, 0, Math.PI * 2);
      ctx.fill();
    }
  } else if (kind === 2) {
    // 2: Layered green hills, cypress trees & warm Mediterranean villa
    const sky = ctx.createLinearGradient(0, 0, 0, 230);
    sky.addColorStop(0, "#60a5fa");
    sky.addColorStop(0.65, "#bae6fd");
    sky.addColorStop(1, "#fef9c3");
    ctx.fillStyle = sky;
    ctx.fillRect(0, 0, 1024, 240);

    ctx.fillStyle = "#6aa69b";
    ctx.beginPath();
    ctx.moveTo(0, 215);
    for (let x = 0; x <= 1024; x += 32) {
      ctx.lineTo(x, 178 - Math.sin(x / 150) * 32 - Math.cos(x / 75) * 12);
    }
    ctx.lineTo(1024, 384);
    ctx.lineTo(0, 384);
    ctx.fill();

    ctx.fillStyle = "#65a34e";
    ctx.beginPath();
    ctx.moveTo(0, 255);
    for (let x = 0; x <= 1024; x += 32) {
      ctx.lineTo(x, 228 - Math.sin(x / 170 + 1.1) * 42);
    }
    ctx.lineTo(1024, 384);
    ctx.lineTo(0, 384);
    ctx.fill();

    const vx = 620;
    const vy = 205;
    ctx.fillStyle = "#fff7ed";
    ctx.fillRect(vx, vy, 108, 62);
    ctx.fillStyle = "#fed7aa";
    ctx.fillRect(vx + 108, vy + 10, 42, 52);
    ctx.fillStyle = "#c2410c";
    ctx.beginPath();
    ctx.moveTo(vx - 12, vy);
    ctx.lineTo(vx + 54, vy - 34);
    ctx.lineTo(vx + 120, vy);
    ctx.closePath();
    ctx.fill();
    ctx.beginPath();
    ctx.moveTo(vx + 104, vy + 10);
    ctx.lineTo(vx + 130, vy - 10);
    ctx.lineTo(vx + 156, vy + 10);
    ctx.closePath();
    ctx.fill();
    ctx.fillStyle = "#475569";
    for (const wx of [vx + 18, vx + 48, vx + 78, vx + 122]) {
      ctx.fillRect(wx, vy + 18, 12, 20);
    }

    for (const [tx, ty, th] of [
      [585, 258, 56],
      [604, 262, 48],
      [782, 266, 60],
      [240, 275, 52],
      [268, 282, 44],
    ]) {
      ctx.fillStyle = "#14532d";
      ctx.beginPath();
      ctx.ellipse(tx, ty - th * 0.5, 9, th * 0.5, 0, 0, Math.PI * 2);
      ctx.fill();
    }

    const meadow = ctx.createLinearGradient(0, 275, 0, 384);
    meadow.addColorStop(0, "#84cc16");
    meadow.addColorStop(1, "#4d7c0f");
    ctx.fillStyle = meadow;
    ctx.beginPath();
    ctx.moveTo(0, 308);
    for (let x = 0; x <= 1024; x += 32) {
      ctx.lineTo(x, 296 - Math.sin(x / 180 + 2.4) * 24);
    }
    ctx.lineTo(1024, 384);
    ctx.lineTo(0, 384);
    ctx.fill();
  } else {
    // 3: Misty alpine mountain range & pine valley with golden sunbeams
    const sky = ctx.createLinearGradient(0, 0, 0, 240);
    sky.addColorStop(0, "#3b82f6");
    sky.addColorStop(0.55, "#93c5fd");
    sky.addColorStop(1, "#fde68a");
    ctx.fillStyle = sky;
    ctx.fillRect(0, 0, 1024, 260);

    const peaks: Array<[number, number]> = [
      [0, 220],
      [140, 118],
      [270, 185],
      [430, 86],
      [590, 174],
      [760, 98],
      [910, 168],
      [1024, 130],
    ];
    ctx.fillStyle = "#475569";
    ctx.beginPath();
    ctx.moveTo(0, 384);
    peaks.forEach(([px, py]) => ctx.lineTo(px, py));
    ctx.lineTo(1024, 384);
    ctx.closePath();
    ctx.fill();

    for (const [px, py] of [
      [140, 118],
      [430, 86],
      [760, 98],
    ]) {
      ctx.fillStyle = "#f8fafc";
      ctx.beginPath();
      ctx.moveTo(px, py);
      ctx.lineTo(px - 44, py + 38);
      ctx.lineTo(px - 12, py + 30);
      ctx.lineTo(px + 8, py + 42);
      ctx.lineTo(px + 46, py + 38);
      ctx.closePath();
      ctx.fill();
    }

    const mist = ctx.createLinearGradient(0, 190, 0, 280);
    mist.addColorStop(0, "rgba(255, 251, 235, 0)");
    mist.addColorStop(0.5, "rgba(241, 245, 249, 0.58)");
    mist.addColorStop(1, "rgba(241, 245, 249, 0)");
    ctx.fillStyle = mist;
    ctx.fillRect(0, 190, 1024, 90);

    ctx.fillStyle = "#1e4d3b";
    ctx.fillRect(0, 265, 1024, 119);
    for (let x = 10; x < 1024; x += 24) {
      const h = 36 + ((x * 19) % 34);
      const base = 310 + ((x * 7) % 45);
      ctx.fillStyle = x % 48 === 0 ? "#0f392b" : "#166534";
      ctx.beginPath();
      ctx.moveTo(x, base - h);
      ctx.lineTo(x - 14, base);
      ctx.lineTo(x + 14, base);
      ctx.closePath();
      ctx.fill();
    }
  }

  const texture = markShared(new THREE.CanvasTexture(canvas));
  texture.colorSpace = THREE.SRGBColorSpace;
  sharedTexCache.set(cacheKey, texture);
  return texture;
}

function makeOakFloorTexture(repeatX: number, repeatY: number): THREE.CanvasTexture {
  let cColor = sharedCanvasCache.get("oakFloor");
  if (!cColor) {
    cColor = document.createElement("canvas");
    cColor.width = 512;
    cColor.height = 512;
    const ctx = cColor.getContext("2d")!;
    ctx.scale(0.5, 0.5);
    const rand = seededRand(88421);

    const tones = [
      "#c99e6e",
      "#be9160",
      "#d3aa7b",
      "#b78856",
      "#cca374",
      "#c29666",
      "#d7b084",
    ];

    const plankH = 64;
    const plankW = 340;

    for (let row = 0; row < 1024 / plankH; row++) {
      const y = row * plankH;
      const stagger = ((row * 137) % plankW) - plankW;
      for (let x = stagger; x < 1024; x += plankW) {
        const baseTone = tones[Math.floor(rand() * tones.length)]!;
        ctx.fillStyle = baseTone;
        ctx.fillRect(x, y, plankW, plankH);

        for (let f = 0; f < 14; f++) {
          const fy = y + 3 + rand() * (plankH - 6);
          const alpha = 0.045 + rand() * 0.085;
          ctx.strokeStyle =
            rand() > 0.35
              ? `rgba(78, 45, 18, ${alpha})`
              : `rgba(245, 222, 190, ${alpha * 0.8})`;
          ctx.lineWidth = 1.0 + rand() * 1.6;
          ctx.beginPath();
          ctx.moveTo(x + 2, fy);
          const wave = (rand() - 0.5) * 6;
          ctx.bezierCurveTo(
            x + plankW * 0.33,
            fy + wave,
            x + plankW * 0.66,
            fy - wave,
            x + plankW - 2,
            fy
          );
          ctx.stroke();
        }

        if (rand() > 0.64) {
          const kx = x + 40 + rand() * (plankW - 80);
          const ky = y + 14 + rand() * (plankH - 28);
          const kr = 4 + rand() * 5;
          const kGrad = ctx.createRadialGradient(kx, ky, 1, kx, ky, kr * 2.2);
          kGrad.addColorStop(0, "rgba(68, 38, 14, 0.48)");
          kGrad.addColorStop(0.5, "rgba(92, 54, 24, 0.2)");
          kGrad.addColorStop(1, "rgba(92, 54, 24, 0)");
          ctx.fillStyle = kGrad;
          ctx.beginPath();
          ctx.ellipse(kx, ky, kr * 2.2, kr * 1.1, 0, 0, Math.PI * 2);
          ctx.fill();
        }

        ctx.fillStyle = "rgba(52, 30, 12, 0.44)";
        ctx.fillRect(x + plankW - 2.5, y, 2.5, plankH);
        ctx.fillStyle = "rgba(255, 235, 205, 0.16)";
        ctx.fillRect(x, y, 1.5, plankH);
      }

      ctx.fillStyle = "rgba(48, 28, 10, 0.48)";
      ctx.fillRect(0, y + plankH - 2.5, 1024, 2.5);
      ctx.fillStyle = "rgba(255, 236, 208, 0.15)";
      ctx.fillRect(0, y, 1024, 1.5);
    }

    sharedCanvasCache.set("oakFloor", cColor);
  }

  const map = new THREE.CanvasTexture(cColor);
  map.colorSpace = THREE.SRGBColorSpace;
  map.wrapS = map.wrapT = THREE.RepeatWrapping;
  map.repeat.set(repeatX, repeatY);
  return map;
}

function makeWovenRugTexture(
  baseHex: string,
  accentHex: string,
  borderHex: string,
  seed: number
): THREE.CanvasTexture {
  const cacheKey = `rug:${baseHex}:${accentHex}:${borderHex}:${seed}`;
  const cached = sharedTexCache.get(cacheKey);
  if (cached) return cached;

  const c = document.createElement("canvas");
  c.width = 256;
  c.height = 256;
  const ctx = c.getContext("2d")!;
  const rand = seededRand(seed);

  ctx.fillStyle = baseHex;
  ctx.fillRect(0, 0, 256, 256);

  // Bouclé / woven warp & weft texture at crisp 256x256
  for (let y = 0; y < 256; y += 4) {
    for (let x = 0; x < 256; x += 6) {
      const shift = (y / 4) % 2 === 0 ? 0 : 3;
      ctx.fillStyle = rand() > 0.5 ? "rgba(255,255,255,0.065)" : "rgba(15,23,42,0.075)";
      ctx.fillRect(x + shift, y, 4, 2.5);
    }
  }

  ctx.strokeStyle = accentHex;
  ctx.globalAlpha = 0.22;
  ctx.lineWidth = 1.5;
  ctx.strokeRect(17, 17, 222, 222);
  ctx.lineWidth = 1;
  ctx.strokeRect(22, 22, 212, 212);
  ctx.globalAlpha = 1;

  ctx.strokeStyle = borderHex;
  ctx.lineWidth = 8;
  ctx.strokeRect(4, 4, 248, 248);

  ctx.strokeStyle = "rgba(255,255,255,0.35)";
  ctx.setLineDash([4, 3]);
  ctx.lineWidth = 1.2;
  ctx.strokeRect(9, 9, 238, 238);
  ctx.setLineDash([]);

  const map = markShared(new THREE.CanvasTexture(c));
  map.colorSpace = THREE.SRGBColorSpace;
  sharedTexCache.set(cacheKey, map);
  return map;
}

function makeCarraraMarbleTexture(repeatX = 1, repeatY = 1): THREE.CanvasTexture {
  const cacheKey = `marble:${repeatX}:${repeatY}`;
  const cached = sharedTexCache.get(cacheKey);
  if (cached) return cached;

  const c = document.createElement("canvas");
  c.width = 256;
  c.height = 256;
  const ctx = c.getContext("2d")!;
  ctx.scale(0.5, 0.5);
  const rand = seededRand(5091);

  const bg = ctx.createLinearGradient(0, 0, 512, 512);
  bg.addColorStop(0, "#f8fafc");
  bg.addColorStop(0.5, "#f1f5f9");
  bg.addColorStop(1, "#f8fafc");
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, 512, 512);

  for (let i = 0; i < 14; i++) {
    const gx = rand() * 512;
    const gy = rand() * 512;
    const gr = 50 + rand() * 90;
    const cloud = ctx.createRadialGradient(gx, gy, 4, gx, gy, gr);
    cloud.addColorStop(0, "rgba(203, 213, 225, 0.22)");
    cloud.addColorStop(1, "rgba(203, 213, 225, 0)");
    ctx.fillStyle = cloud;
    ctx.fillRect(0, 0, 512, 512);
  }

  for (let v = 0; v < 12; v++) {
    ctx.strokeStyle = v % 3 === 0 ? "rgba(148, 163, 184, 0.34)" : "rgba(100, 116, 139, 0.22)";
    ctx.lineWidth = v % 4 === 0 ? 2.4 : 1.2;
    ctx.beginPath();
    let vx = rand() * 512;
    let vy = rand() * 120;
    ctx.moveTo(vx, vy);
    for (let s = 0; s < 8; s++) {
      vx += (rand() - 0.35) * 95;
      vy += 45 + rand() * 35;
      ctx.quadraticCurveTo(vx + (rand() - 0.5) * 35, vy - 20, vx, vy);
    }
    ctx.stroke();
  }

  const tex = markShared(new THREE.CanvasTexture(c));
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(repeatX, repeatY);
  sharedTexCache.set(cacheKey, tex);
  return tex;
}

function makePorcelainTileTexture(repeatX: number, repeatY: number): THREE.CanvasTexture {
  const cacheKey = `tile:${repeatX}:${repeatY}`;
  const cached = sharedTexCache.get(cacheKey);
  if (cached) return cached;

  const c = document.createElement("canvas");
  c.width = 256;
  c.height = 256;
  const ctx = c.getContext("2d")!;
  ctx.scale(0.5, 0.5);
  const rand = seededRand(7721);

  const size = 128;
  for (let y = 0; y < 512; y += size) {
    for (let x = 0; x < 512; x += size) {
      const even = ((x / size) + (y / size)) % 2 === 0;
      ctx.fillStyle = even ? "#f1f5f9" : "#e2e8f0";
      ctx.fillRect(x, y, size, size);

      ctx.strokeStyle = "rgba(148, 163, 184, 0.2)";
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.moveTo(x + 12 + rand() * 30, y + 10);
      ctx.quadraticCurveTo(x + 64, y + 64 + (rand() - 0.5) * 24, x + size - 14, y + size - 12);
      ctx.stroke();

      ctx.strokeStyle = "#cbd5e1";
      ctx.lineWidth = 3.5;
      ctx.strokeRect(x + 1.5, y + 1.5, size - 3, size - 3);
    }
  }

  const map = markShared(new THREE.CanvasTexture(c));
  map.colorSpace = THREE.SRGBColorSpace;
  map.wrapS = map.wrapT = THREE.RepeatWrapping;
  map.repeat.set(repeatX, repeatY);
  sharedTexCache.set(cacheKey, map);
  return map;
}

function makeWoodGrainTexture(
  tones: [string, string, string],
  repeatX = 1,
  repeatY = 1
): THREE.CanvasTexture {
  const cacheKey = `wood:${tones.join(",")}:${repeatX}:${repeatY}`;
  const cached = sharedTexCache.get(cacheKey);
  if (cached) return cached;

  const c = document.createElement("canvas");
  c.width = 256;
  c.height = 256;
  const ctx = c.getContext("2d")!;
  ctx.scale(0.5, 0.5);
  const rand = seededRand(tones[0].charCodeAt(1) * 977 + tones[1].charCodeAt(2) * 31);

  const grad = ctx.createLinearGradient(0, 0, 512, 512);
  grad.addColorStop(0, tones[0]);
  grad.addColorStop(0.5, tones[1]);
  grad.addColorStop(1, tones[2]);
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 512, 512);

  for (let i = 0; i < 64; i++) {
    const y = rand() * 512;
    ctx.strokeStyle = i % 2 === 0 ? "rgba(25, 14, 6, 0.14)" : "rgba(255, 230, 195, 0.06)";
    ctx.lineWidth = 1.0 + rand() * 2.2;
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.bezierCurveTo(170, y + (rand() - 0.5) * 10, 340, y + (rand() - 0.5) * 10, 512, y);
    ctx.stroke();
  }

  const tex = markShared(new THREE.CanvasTexture(c));
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(repeatX, repeatY);
  sharedTexCache.set(cacheKey, tex);
  return tex;
}

/** Draw the 512x512 IDE + Node Graph + CinemaFlow workspace ONCE and reuse across all monitors. */
function getSharedScreenCanvas(): HTMLCanvasElement {
  let c = sharedCanvasCache.get("ideScreen");
  if (c) return c;

  c = document.createElement("canvas");
  c.width = 512;
  c.height = 512;
  const ctx = c.getContext("2d")!;
  const rand = seededRand(3001);

  // Two stacked 512x256 dark-mode Studio workspaces so repeat(1, 0.5) + vertical scroll is rich & seamless
  for (let panel = 0; panel < 2; panel++) {
    const oy = panel * 256;
    ctx.fillStyle = "#0b1120";
    ctx.fillRect(0, oy, 512, 256);

    ctx.fillStyle = "#1e293b";
    ctx.fillRect(0, oy, 512, 20);
    ["#ef4444", "#f59e0b", "#22c55e"].forEach((dot, di) => {
      ctx.fillStyle = dot;
      ctx.beginPath();
      ctx.arc(12 + di * 11, oy + 10, 3.5, 0, Math.PI * 2);
      ctx.fill();
    });
    ctx.fillStyle = "#94a3b8";
    ctx.fillRect(58, oy + 7, 96, 6);

    ctx.fillStyle = "#0f172a";
    ctx.fillRect(0, oy + 20, 82, 236);
    for (let r = 0; r < 11; r++) {
      ctx.fillStyle = r % 3 === 0 ? "#38bdf8" : "#475569";
      ctx.fillRect(10 + (r % 2) * 8, oy + 32 + r * 16, 42 + ((r * 13) % 20), 5);
    }

    ctx.fillStyle = "#111827";
    ctx.fillRect(84, oy + 22, 236, 152);
    const syntaxColors = ["#38bdf8", "#4ade80", "#facc15", "#c084fc", "#f472b6", "#fb923c"];
    for (let ln = 0; ln < 11; ln++) {
      const ly = oy + 30 + ln * 12;
      const indent = (ln % 4) * 10;
      ctx.fillStyle = "#334155";
      ctx.fillRect(90, ly, 8, 5);
      ctx.fillStyle = syntaxColors[(ln + panel) % syntaxColors.length]!;
      ctx.fillRect(106 + indent, ly, 36 + Math.floor(rand() * 68), 5);
      if (rand() > 0.35) {
        ctx.fillStyle = syntaxColors[(ln + 2 + panel) % syntaxColors.length]!;
        ctx.fillRect(186 + indent, ly, 28 + Math.floor(rand() * 52), 5);
      }
    }

    ctx.fillStyle = "#172033";
    ctx.fillRect(324, oy + 22, 182, 92);
    const prevGrad = ctx.createLinearGradient(324, oy + 22, 506, oy + 114);
    prevGrad.addColorStop(0, "#0ea5e9");
    prevGrad.addColorStop(0.55, "#6366f1");
    prevGrad.addColorStop(1, "#ec4899");
    ctx.fillStyle = prevGrad;
    ctx.fillRect(332, oy + 30, 166, 76);
    ctx.strokeStyle = "rgba(255,255,255,0.65)";
    ctx.lineWidth = 1.5;
    ctx.strokeRect(368, oy + 44, 94, 48);

    ctx.fillStyle = "#0f172a";
    ctx.fillRect(324, oy + 118, 182, 56);
    const nodes: Array<[number, number, string]> = [
      [340, oy + 134, "#38bdf8"],
      [402, oy + 126, "#a855f7"],
      [402, oy + 150, "#22c55e"],
      [464, oy + 138, "#f59e0b"],
    ];
    ctx.strokeStyle = "#64748b";
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(366, oy + 140);
    ctx.lineTo(402, oy + 132);
    ctx.moveTo(366, oy + 140);
    ctx.lineTo(402, oy + 156);
    ctx.moveTo(428, oy + 132);
    ctx.lineTo(464, oy + 144);
    ctx.moveTo(428, oy + 156);
    ctx.lineTo(464, oy + 144);
    ctx.stroke();
    nodes.forEach(([nx, ny, nc]) => {
      ctx.fillStyle = nc;
      ctx.fillRect(nx, ny, 26, 12);
    });

    ctx.fillStyle = "#0f172a";
    ctx.fillRect(84, oy + 178, 422, 74);
    const trackColors = ["#06b6d4", "#8b5cf6", "#10b981", "#f59e0b"];
    for (let tr = 0; tr < 4; tr++) {
      const ty = oy + 186 + tr * 15;
      ctx.fillStyle = "#1e293b";
      ctx.fillRect(92, ty, 310, 10);
      ctx.fillStyle = trackColors[tr]!;
      ctx.fillRect(108 + tr * 22, ty + 1, 95 + ((tr * 37) % 90), 8);
    }
    ctx.fillStyle = "#ef4444";
    ctx.fillRect(236, oy + 182, 2, 66);

    ctx.fillStyle = "#22c55e";
    ctx.fillRect(416, oy + 190, 76, 8);
    ctx.fillStyle = "#38bdf8";
    ctx.fillRect(416, oy + 208, 62, 8);
    ctx.fillStyle = "#f59e0b";
    ctx.fillRect(416, oy + 226, 50, 8);
  }

  sharedCanvasCache.set("ideScreen", c);
  return c;
}

/** Wrap the shared IDE canvas into a lightweight per-desk CanvasTexture so offset.y scrolls independently. */
function makeScreenTexture(): THREE.CanvasTexture {
  const tex = new THREE.CanvasTexture(getSharedScreenCanvas());
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(1, 0.5);
  return tex;
}

function makeExecutiveScreenTexture(secondary = false): THREE.CanvasTexture {
  const cacheKey = `execScreen:${secondary ? 1 : 0}`;
  const cached = sharedTexCache.get(cacheKey);
  if (cached) return cached;

  const c = document.createElement("canvas");
  c.width = 256;
  c.height = 144;
  const ctx = c.getContext("2d")!;
  ctx.scale(0.5, 0.5);

  ctx.fillStyle = "#090d16";
  ctx.fillRect(0, 0, 512, 288);
  ctx.fillStyle = "#1e293b";
  ctx.fillRect(0, 0, 512, 24);

  if (!secondary) {
    const kpiColors = ["#38bdf8", "#22c55e", "#a855f7", "#f59e0b"];
    kpiColors.forEach((col, idx) => {
      const kx = 16 + idx * 122;
      ctx.fillStyle = "#111827";
      ctx.fillRect(kx, 36, 112, 62);
      ctx.fillStyle = col;
      ctx.fillRect(kx + 10, 48, 46, 8);
      ctx.fillStyle = "#f8fafc";
      ctx.fillRect(kx + 10, 66, 72, 16);
    });

    ctx.fillStyle = "#111827";
    ctx.fillRect(16, 110, 310, 162);
    ctx.strokeStyle = "#38bdf8";
    ctx.lineWidth = 3;
    ctx.beginPath();
    const pts = [225, 205, 212, 180, 162, 170, 140, 128];
    pts.forEach((py, idx) => {
      const px = 32 + idx * 39;
      if (idx === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    });
    ctx.stroke();

    ctx.fillStyle = "#111827";
    ctx.fillRect(338, 110, 158, 162);
    for (let i = 0; i < 6; i++) {
      ctx.fillStyle = kpiColors[i % kpiColors.length]!;
      ctx.fillRect(350, 126 + i * 23, 85 + (i % 3) * 20, 11);
    }
  } else {
    const grad = ctx.createLinearGradient(16, 36, 496, 220);
    grad.addColorStop(0, "#0f172a");
    grad.addColorStop(0.4, "#1d4ed8");
    grad.addColorStop(0.75, "#f97316");
    grad.addColorStop(1, "#fde047");
    ctx.fillStyle = grad;
    ctx.fillRect(16, 36, 340, 184);

    ["#38bdf8", "#f472b6", "#facc15"].forEach((col, i) => {
      ctx.strokeStyle = col;
      ctx.lineWidth = 5;
      ctx.beginPath();
      ctx.arc(428, 72 + i * 68, 22, 0, Math.PI * 2);
      ctx.stroke();
    });
  }

  const tex = markShared(new THREE.CanvasTexture(c));
  tex.colorSpace = THREE.SRGBColorSpace;
  sharedTexCache.set(cacheKey, tex);
  return tex;
}

function makeCctvScreenTexture(): THREE.CanvasTexture {
  const cached = sharedTexCache.get("cctv");
  if (cached) return cached;

  const c = document.createElement("canvas");
  c.width = 256;
  c.height = 192;
  const ctx = c.getContext("2d")!;
  ctx.fillStyle = "#020617";
  ctx.fillRect(0, 0, 256, 192);
  const cams = ["#1e293b", "#172554", "#1e293b", "#0f172a"];
  cams.forEach((bg, i) => {
    const qx = (i % 2) * 128 + 4;
    const qy = Math.floor(i / 2) * 96 + 4;
    ctx.fillStyle = bg;
    ctx.fillRect(qx, qy, 120, 88);
    ctx.strokeStyle = "#334155";
    ctx.strokeRect(qx, qy, 120, 88);
    ctx.fillStyle = "#22c55e";
    ctx.fillRect(qx + 8, qy + 8, 24, 5);
    ctx.fillStyle = "#ef4444";
    ctx.beginPath();
    ctx.arc(qx + 108, qy + 11, 3.5, 0, Math.PI * 2);
    ctx.fill();
  });
  const tex = markShared(new THREE.CanvasTexture(c));
  tex.colorSpace = THREE.SRGBColorSpace;
  sharedTexCache.set("cctv", tex);
  return tex;
}

function makeKeyboardTexture(): THREE.CanvasTexture {
  const cached = sharedTexCache.get("keyboard");
  if (cached) return cached;

  const c = document.createElement("canvas");
  c.width = 256;
  c.height = 96;
  const ctx = c.getContext("2d")!;
  ctx.fillStyle = "#1e293b";
  ctx.fillRect(0, 0, 256, 96);
  ctx.strokeStyle = "#475569";
  ctx.lineWidth = 3;
  ctx.strokeRect(2, 2, 252, 92);

  for (let r = 0; r < 5; r++) {
    const y = 8 + r * 16;
    for (let k = 0; k < 15; k++) {
      if (r === 4 && k >= 4 && k <= 9) {
        if (k === 4) {
          ctx.fillStyle = "#334155";
          ctx.fillRect(10 + k * 16, y, 92, 13);
        }
        continue;
      }
      ctx.fillStyle =
        r === 0 && k === 0
          ? "#ef4444"
          : r === 2 && k === 14
            ? "#38bdf8"
            : k === 0 || k === 14
              ? "#475569"
              : "#0f172a";
      ctx.fillRect(10 + k * 16, y, 13, 13);
    }
  }

  const tex = markShared(new THREE.CanvasTexture(c));
  tex.colorSpace = THREE.SRGBColorSpace;
  sharedTexCache.set("keyboard", tex);
  return tex;
}

function makeWhiteboardTexture(): THREE.CanvasTexture {
  const cached = sharedTexCache.get("whiteboard");
  if (cached) return cached;

  const c = document.createElement("canvas");
  c.width = 512;
  c.height = 256;
  const ctx = c.getContext("2d")!;
  ctx.scale(0.5, 0.5);

  ctx.fillStyle = "#f8fafc";
  ctx.fillRect(0, 0, 1024, 512);

  ctx.fillStyle = "#cbd5e1";
  for (let y = 24; y < 512; y += 28) {
    for (let x = 24; x < 1024; x += 28) {
      ctx.fillRect(x, y, 2.5, 2.5);
    }
  }

  ctx.fillStyle = "#0f172a";
  ctx.font = "bold 28px sans-serif";
  ctx.fillText("CREATIVE PIPELINE & ARCHITECTURE", 44, 58);
  ctx.fillStyle = "#3b82f6";
  ctx.fillRect(44, 70, 340, 4);

  const stages: Array<[number, number, string, string]> = [
    [56, 130, "#2563eb", "BRIEF & ASSET"],
    [286, 130, "#0d9488", "SCENE GRAPH"],
    [516, 130, "#7c3aed", "RENDER PASS"],
    [746, 130, "#ea580c", "QUALITY GATE"],
  ];
  stages.forEach(([bx, by, col, label], idx) => {
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(bx, by, 176, 92);
    ctx.strokeStyle = col;
    ctx.lineWidth = 4;
    ctx.strokeRect(bx, by, 176, 92);
    ctx.fillStyle = col;
    ctx.fillRect(bx, by, 176, 26);
    ctx.fillStyle = "#ffffff";
    ctx.font = "bold 15px sans-serif";
    ctx.fillText(label, bx + 16, by + 18);
    ctx.fillStyle = "#475569";
    ctx.fillRect(bx + 16, by + 44, 128, 7);
    ctx.fillRect(bx + 16, by + 60, 96, 7);

    if (idx < stages.length - 1) {
      ctx.strokeStyle = "#334155";
      ctx.lineWidth = 3.5;
      ctx.beginPath();
      ctx.moveTo(bx + 180, by + 46);
      ctx.lineTo(bx + 224, by + 46);
      ctx.stroke();
      ctx.fillStyle = "#334155";
      ctx.beginPath();
      ctx.moveTo(bx + 228, by + 46);
      ctx.lineTo(bx + 216, by + 39);
      ctx.lineTo(bx + 216, by + 53);
      ctx.closePath();
      ctx.fill();
    }
  });

  ctx.strokeStyle = "#94a3b8";
  ctx.lineWidth = 2;
  ctx.strokeRect(56, 268, 420, 196);
  ctx.strokeStyle = "#10b981";
  ctx.lineWidth = 4;
  ctx.beginPath();
  [
    [82, 300],
    [150, 325],
    [220, 340],
    [290, 378],
    [360, 405],
    [445, 434],
  ].forEach(([px, py], i) => {
    if (i === 0) ctx.moveTo(px!, py!);
    else ctx.lineTo(px!, py!);
  });
  ctx.stroke();

  const stickies: Array<[number, number, string]> = [
    [530, 276, "#fef08a"],
    [668, 282, "#bbf7d0"],
    [806, 274, "#bae6fd"],
    [595, 382, "#fbcfe8"],
    [742, 386, "#fed7aa"],
  ];
  stickies.forEach(([sx, sy, scol]) => {
    ctx.fillStyle = "rgba(15,23,42,0.12)";
    ctx.fillRect(sx + 4, sy + 5, 108, 86);
    ctx.fillStyle = scol;
    ctx.fillRect(sx, sy, 108, 86);
    ctx.fillStyle = "#334155";
    ctx.fillRect(sx + 12, sy + 18, 76, 5);
    ctx.fillRect(sx + 12, sy + 32, 62, 5);
    ctx.fillRect(sx + 12, sy + 46, 82, 5);
  });

  const tex = markShared(new THREE.CanvasTexture(c));
  tex.colorSpace = THREE.SRGBColorSpace;
  sharedTexCache.set("whiteboard", tex);
  return tex;
}

function makeClockTexture(): THREE.CanvasTexture {
  const cached = sharedTexCache.get("clock");
  if (cached) return cached;

  const c = document.createElement("canvas");
  c.width = 256;
  c.height = 256;
  const ctx = c.getContext("2d")!;
  ctx.fillStyle = "#f8fafc";
  ctx.beginPath();
  ctx.arc(128, 128, 120, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = "#1e293b";
  ctx.lineWidth = 10;
  ctx.stroke();

  for (let h = 0; h < 12; h++) {
    const a = (h / 12) * Math.PI * 2;
    const r1 = h % 3 === 0 ? 90 : 98;
    const r2 = 108;
    ctx.strokeStyle = "#0f172a";
    ctx.lineWidth = h % 3 === 0 ? 5 : 2.5;
    ctx.beginPath();
    ctx.moveTo(128 + Math.sin(a) * r1, 128 - Math.cos(a) * r1);
    ctx.lineTo(128 + Math.sin(a) * r2, 128 - Math.cos(a) * r2);
    ctx.stroke();
  }
  ctx.strokeStyle = "#0f172a";
  ctx.lineCap = "round";
  ctx.lineWidth = 6;
  ctx.beginPath();
  ctx.moveTo(128, 128);
  ctx.lineTo(84, 96);
  ctx.stroke();
  ctx.lineWidth = 4;
  ctx.beginPath();
  ctx.moveTo(128, 128);
  ctx.lineTo(178, 86);
  ctx.stroke();
  ctx.fillStyle = "#dc2626";
  ctx.beginPath();
  ctx.arc(128, 128, 6, 0, Math.PI * 2);
  ctx.fill();

  const tex = markShared(new THREE.CanvasTexture(c));
  tex.colorSpace = THREE.SRGBColorSpace;
  sharedTexCache.set("clock", tex);
  return tex;
}

function makeGalleryArtTexture(variant: number): THREE.CanvasTexture {
  const cacheKey = `art:${variant}`;
  const cached = sharedTexCache.get(cacheKey);
  if (cached) return cached;

  const c = document.createElement("canvas");
  c.width = 256;
  c.height = 320;
  const ctx = c.getContext("2d")!;
  ctx.fillStyle = "#f8fafc";
  ctx.fillRect(0, 0, 256, 320);
  ctx.fillStyle = "#f1f5f9";
  ctx.fillRect(22, 22, 212, 276);

  if (variant === 0) {
    ctx.fillStyle = "#0f172a";
    ctx.beginPath();
    ctx.arc(128, 138, 68, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "#d97706";
    ctx.fillRect(58, 168, 140, 86);
    ctx.strokeStyle = "#f8fafc";
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.arc(128, 198, 44, Math.PI, Math.PI * 2);
    ctx.stroke();
  } else {
    ctx.fillStyle = "#1e3a5f";
    ctx.fillRect(42, 46, 172, 112);
    ctx.fillStyle = "#e2e8f0";
    ctx.beginPath();
    ctx.arc(154, 102, 34, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "#b45309";
    ctx.beginPath();
    ctx.moveTo(42, 274);
    ctx.lineTo(128, 152);
    ctx.lineTo(214, 274);
    ctx.closePath();
    ctx.fill();
  }

  const tex = markShared(new THREE.CanvasTexture(c));
  tex.colorSpace = THREE.SRGBColorSpace;
  sharedTexCache.set(cacheKey, tex);
  return tex;
}

export function box(
  w: number,
  h: number,
  d: number,
  mat: THREE.Material,
  x = 0,
  y = 0,
  z = 0,
  shadow = false,
  receiveShadow = false
): THREE.Mesh {
  const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat);
  m.position.set(x, y, z);
  if (shadow) m.castShadow = true;
  if (receiveShadow) m.receiveShadow = true;
  return m;
}

export function roundedBox(
  w: number,
  h: number,
  d: number,
  r: number,
  mat: THREE.Material,
  x = 0,
  y = 0,
  z = 0,
  shadow = false,
  receiveShadow = false
): THREE.Mesh {
  const safeR = Math.min(r, w * 0.48, h * 0.48, d * 0.48);
  const geo = new RoundedBoxGeometry(w, h, d, 1, Math.max(0.002, safeR));
  const m = new THREE.Mesh(geo, mat);
  m.position.set(x, y, z);
  if (shadow) m.castShadow = true;
  if (receiveShadow) m.receiveShadow = true;
  return m;
}

interface MergePart {
  geo: THREE.BufferGeometry;
  pos?: [number, number, number];
  rot?: [number, number, number];
  scale?: [number, number, number];
  color?: THREE.ColorRepresentation;
}

const _mergeMat4 = new THREE.Matrix4();
const _mergePos = new THREE.Vector3();
const _mergeQuat = new THREE.Quaternion();
const _mergeEuler = new THREE.Euler();
const _mergeScale = new THREE.Vector3();
const _mergeColor = new THREE.Color();

function ensureCompatibleGeo(
  src: THREE.BufferGeometry,
  vertexColor?: THREE.ColorRepresentation
): THREE.BufferGeometry {
  const g = src.clone();
  if (!g.index) {
    const count = g.attributes.position.count;
    const indices = new Uint32Array(count);
    for (let i = 0; i < count; i++) indices[i] = i;
    g.setIndex(new THREE.BufferAttribute(indices, 1));
  }
  const count = g.attributes.position.count;
  if (!g.attributes.normal) {
    g.computeVertexNormals();
  }
  if (!g.attributes.uv) {
    g.setAttribute("uv", new THREE.BufferAttribute(new Float32Array(count * 2), 2));
  }
  for (const key of Object.keys(g.attributes)) {
    if (key !== "position" && key !== "normal" && key !== "uv" && !(vertexColor !== undefined && key === "color")) {
      g.deleteAttribute(key);
    }
  }
  if (vertexColor !== undefined) {
    _mergeColor.set(vertexColor);
    const colors = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) {
      colors[i * 3] = _mergeColor.r;
      colors[i * 3 + 1] = _mergeColor.g;
      colors[i * 3 + 2] = _mergeColor.b;
    }
    g.setAttribute("color", new THREE.BufferAttribute(colors, 3));
  }
  return g;
}

function bakeMergedGeo(parts: MergePart[], cacheKey?: string): THREE.BufferGeometry {
  if (cacheKey) {
    const cached = sharedGeoCache.get(cacheKey);
    if (cached) return cached;
  }

  const prepared = parts.map((p) => {
    const g = ensureCompatibleGeo(p.geo, p.color);
    _mergePos.set(p.pos?.[0] ?? 0, p.pos?.[1] ?? 0, p.pos?.[2] ?? 0);
    _mergeEuler.set(p.rot?.[0] ?? 0, p.rot?.[1] ?? 0, p.rot?.[2] ?? 0);
    _mergeQuat.setFromEuler(_mergeEuler);
    _mergeScale.set(p.scale?.[0] ?? 1, p.scale?.[1] ?? 1, p.scale?.[2] ?? 1);
    _mergeMat4.compose(_mergePos, _mergeQuat, _mergeScale);
    g.applyMatrix4(_mergeMat4);
    return g;
  });

  const merged = mergeGeometries(prepared, false);
  for (let i = 0; i < prepared.length; i++) prepared[i]!.dispose();
  if (cacheKey) {
    markShared(merged);
    sharedGeoCache.set(cacheKey, merged);
  }
  return merged;
}

/** Merge repeated static opaque meshes sharing the same (material, shadow) into single draw calls. */
function batchStaticGroup(root: THREE.Group, skipRoots: Set<THREE.Object3D>): void {
  root.updateMatrixWorld(true);
  interface BatchBucket {
    mat: THREE.Material;
    castShadow: boolean;
    receiveShadow: boolean;
    meshes: THREE.Mesh[];
  }
  const buckets = new Map<string, BatchBucket>();

  const collect = (obj: THREE.Object3D) => {
    if (skipRoots.has(obj)) return;
    if (obj instanceof THREE.InstancedMesh) return;
    if (obj instanceof THREE.Mesh) {
      const mat = obj.material;
      if (!Array.isArray(mat) && mat && !mat.transparent && obj.geometry?.attributes?.position) {
        const key = `${mat.uuid}|${obj.castShadow ? 1 : 0}|${obj.receiveShadow ? 1 : 0}`;
        let bucket = buckets.get(key);
        if (!bucket) {
          bucket = {
            mat,
            castShadow: obj.castShadow,
            receiveShadow: obj.receiveShadow,
            meshes: [],
          };
          buckets.set(key, bucket);
        }
        bucket.meshes.push(obj);
      }
      return;
    }
    const children = obj.children;
    for (let i = 0; i < children.length; i++) {
      collect(children[i]!);
    }
  };
  collect(root);

  buckets.forEach((bucket) => {
    if (bucket.meshes.length < 2) return;
    const prepared: THREE.BufferGeometry[] = [];
    for (let i = 0; i < bucket.meshes.length; i++) {
      const mesh = bucket.meshes[i]!;
      const g = ensureCompatibleGeo(mesh.geometry);
      g.applyMatrix4(mesh.matrixWorld);
      prepared.push(g);
    }
    const merged = mergeGeometries(prepared, false);
    for (let i = 0; i < prepared.length; i++) prepared[i]!.dispose();
    if (!merged) return;

    for (let i = 0; i < bucket.meshes.length; i++) {
      const mesh = bucket.meshes[i]!;
      mesh.parent?.remove(mesh);
      if (mesh.geometry.userData?.shared !== true) {
        mesh.geometry.dispose();
      }
    }
    const batchedMesh = new THREE.Mesh(merged, bucket.mat);
    batchedMesh.castShadow = bucket.castShadow;
    batchedMesh.receiveShadow = bucket.receiveShadow;
    root.add(batchedMesh);
  });
}

/** Dispose non-shared geometries, materials, and PBR/canvas textures inside an Object3D subtree. */
export function disposeObject3D(root: THREE.Object3D): void {
  const geometries = new Set<THREE.BufferGeometry>();
  const textures = new Set<THREE.Texture>();
  const materials = new Set<THREE.Material>();

  root.traverse((obj) => {
    if (obj instanceof THREE.InstancedMesh) {
      obj.dispose();
    }
    const mesh = obj as THREE.Mesh;
    if (mesh.geometry && mesh.geometry.userData?.shared !== true) {
      geometries.add(mesh.geometry);
    }
    const scenery = obj.userData?.scenery as THREE.Texture[] | undefined;
    if (Array.isArray(scenery)) {
      scenery.forEach((tex) => {
        if (tex && tex.userData?.shared !== true) textures.add(tex);
      });
    }
    const matList = Array.isArray(mesh.material)
      ? mesh.material
      : mesh.material
        ? [mesh.material]
        : [];
    matList.forEach((mat) => {
      if (mat.userData?.shared !== true) {
        materials.add(mat);
      }
      const std = mat as THREE.MeshStandardMaterial;
      const texSlots: Array<THREE.Texture | null | undefined> = [
        std.map,
        std.emissiveMap,
        std.bumpMap,
        std.roughnessMap,
        std.metalnessMap,
        std.normalMap,
        std.alphaMap,
        std.aoMap,
        std.lightMap,
        std.envMap,
      ];
      texSlots.forEach((tex) => {
        if (tex && tex.userData?.shared !== true) {
          textures.add(tex);
        }
      });
    });
  });

  geometries.forEach((geo) => geo.dispose());
  textures.forEach((tex) => tex.dispose());
  materials.forEach((mat) => mat.dispose());
}

interface GlassPartitionMaterials {
  glass: THREE.Material;
  frosted: THREE.Material;
  frame: THREE.Material;
  steel: THREE.Material;
}

function addGlassPartitionWithGap(
  group: THREE.Group,
  axis: "x" | "z",
  fixedCoord: number,
  start: number,
  end: number,
  gapCenter: number,
  gapHalf: number,
  mats: GlassPartitionMaterials
): void {
  const wallH = 2.72;
  const doorH = 2.28;
  const gapStart = gapCenter - gapHalf;
  const gapEnd = gapCenter + gapHalf;
  const seg1Len = Math.max(0, gapStart - start);
  const seg2Len = Math.max(0, end - gapEnd);
  const totalLen = Math.max(0.1, end - start);

  const placeSpan = (s0: number, len: number) => {
    if (len <= 0.12) return;
    const mid = s0 + len / 2;
    const mullionCount = Math.max(0, Math.floor(len / 2.35) - 1);

    if (axis === "z") {
      group.add(box(0.09, 0.06, len, mats.frame, fixedCoord, 0.03, mid));
      group.add(box(0.09, 0.07, len, mats.frame, fixedCoord, wallH - 0.035, mid));
      group.add(box(0.04, wallH - 0.12, len, mats.glass, fixedCoord, wallH / 2, mid));
      group.add(box(0.046, 0.22, len - 0.04, mats.frosted, fixedCoord, 1.08, mid));
      group.add(box(0.046, 0.09, len - 0.04, mats.frosted, fixedCoord, 1.42, mid));
      for (let m = 1; m <= mullionCount; m++) {
        const mz = s0 + (len * m) / (mullionCount + 1);
        group.add(sBox(0.085, wallH, 0.055, mats.frame, fixedCoord, wallH / 2, mz));
      }
    } else {
      group.add(box(len, 0.06, 0.09, mats.frame, mid, 0.03, fixedCoord));
      group.add(box(len, 0.07, 0.09, mats.frame, mid, wallH - 0.035, fixedCoord));
      group.add(box(len, wallH - 0.12, 0.04, mats.glass, mid, wallH / 2, fixedCoord));
      group.add(box(len - 0.04, 0.22, 0.046, mats.frosted, mid, 1.08, fixedCoord));
      group.add(box(len - 0.04, 0.09, 0.046, mats.frosted, mid, 1.42, fixedCoord));
      for (let m = 1; m <= mullionCount; m++) {
        const mx = s0 + (len * m) / (mullionCount + 1);
        group.add(sBox(0.055, wallH, 0.085, mats.frame, mx, wallH / 2, fixedCoord));
      }
    }
  };

  placeSpan(start, seg1Len);
  placeSpan(gapEnd, seg2Len);

  const doorLeafW = Math.min(0.95, gapHalf * 0.86);
  const hingeAtStart = seg1Len >= seg2Len;

  if (axis === "z") {
    group.add(sBox(0.095, wallH, 0.07, mats.frame, fixedCoord, wallH / 2, start + 0.035));
    group.add(sBox(0.095, wallH, 0.07, mats.frame, fixedCoord, wallH / 2, end - 0.035));
    if (totalLen > gapHalf * 2 + 0.2) {
      group.add(sBox(0.1, wallH, 0.075, mats.frame, fixedCoord, wallH / 2, gapStart));
      group.add(sBox(0.1, wallH, 0.075, mats.frame, fixedCoord, wallH / 2, gapEnd));
      const transomH = wallH - doorH;
      group.add(sBox(0.09, 0.06, gapHalf * 2, mats.frame, fixedCoord, doorH, gapCenter));
      group.add(sBox(0.09, 0.07, gapHalf * 2, mats.frame, fixedCoord, wallH - 0.035, gapCenter));
      group.add(
        sBox(0.04, transomH - 0.1, gapHalf * 2 - 0.08, mats.glass, fixedCoord, doorH + transomH / 2, gapCenter)
      );

      const leafZ = hingeAtStart ? gapStart - doorLeafW / 2 - 0.05 : gapEnd + doorLeafW / 2 + 0.05;
      const leafX = fixedCoord + 0.14;
      group.add(sBox(0.035, doorH - 0.06, doorLeafW, mats.glass, leafX, doorH / 2, leafZ));
      group.add(sBox(0.042, 0.16, doorLeafW - 0.04, mats.frosted, leafX, 1.08, leafZ));
      const handleZ = hingeAtStart ? leafZ - doorLeafW * 0.36 : leafZ + doorLeafW * 0.36;
      group.add(sBox(0.09, 0.46, 0.025, mats.steel, leafX, 1.05, handleZ));
      group.add(
        sBox(0.06, 0.08, 0.12, mats.steel, leafX - 0.04, doorH - 0.09, hingeAtStart ? gapStart - 0.1 : gapEnd + 0.1)
      );
      group.add(
        sBox(0.06, 0.08, 0.12, mats.steel, leafX - 0.04, 0.09, hingeAtStart ? gapStart - 0.1 : gapEnd + 0.1)
      );
    }
  } else {
    group.add(sBox(0.07, wallH, 0.095, mats.frame, start + 0.035, wallH / 2, fixedCoord));
    group.add(sBox(0.07, wallH, 0.095, mats.frame, end - 0.035, wallH / 2, fixedCoord));
    if (totalLen > gapHalf * 2 + 0.2) {
      group.add(sBox(0.075, wallH, 0.1, mats.frame, gapStart, wallH / 2, fixedCoord));
      group.add(sBox(0.075, wallH, 0.1, mats.frame, gapEnd, wallH / 2, fixedCoord));
      const transomH = wallH - doorH;
      group.add(sBox(gapHalf * 2, 0.06, 0.09, mats.frame, gapCenter, doorH, fixedCoord));
      group.add(sBox(gapHalf * 2, 0.07, 0.09, mats.frame, gapCenter, wallH - 0.035, fixedCoord));
      group.add(
        sBox(gapHalf * 2 - 0.08, transomH - 0.1, 0.04, mats.glass, gapCenter, doorH + transomH / 2, fixedCoord)
      );

      const leafX = hingeAtStart ? gapStart - doorLeafW / 2 - 0.05 : gapEnd + doorLeafW / 2 + 0.05;
      const leafZ = fixedCoord - 0.14;
      group.add(sBox(doorLeafW, doorH - 0.06, 0.035, mats.glass, leafX, doorH / 2, leafZ));
      group.add(sBox(doorLeafW - 0.04, 0.16, 0.042, mats.frosted, leafX, 1.08, leafZ));
      const handleX = hingeAtStart ? leafX - doorLeafW * 0.36 : leafX + doorLeafW * 0.36;
      group.add(sBox(0.025, 0.46, 0.09, mats.steel, handleX, 1.05, leafZ));
    }
  }
}

function addAcousticSlatPanel(
  group: THREE.Group,
  axis: "x" | "z",
  fixedCoord: number,
  centerSpan: number,
  widthSpan: number,
  height: number,
  centerY: number,
  matBacking: THREE.Material,
  matSlat: THREE.Material
): void {
  const slatPitch = 0.11;
  const count = Math.floor((widthSpan - 0.08) / slatPitch);
  const startOffset = -((count - 1) * slatPitch) / 2;

  if (axis === "x") {
    group.add(sBox(widthSpan, height, 0.025, matBacking, centerSpan, centerY, fixedCoord));
    const slatGeo = sBoxGeo(0.055, height - 0.04, 0.035);
    const parts: MergePart[] = [];
    for (let i = 0; i < count; i++) {
      parts.push({ geo: slatGeo, pos: [centerSpan + startOffset + i * slatPitch, centerY, fixedCoord + 0.022] });
    }
    if (parts.length > 0) {
      group.add(new THREE.Mesh(bakeMergedGeo(parts), matSlat));
    }
  } else {
    group.add(sBox(0.025, height, widthSpan, matBacking, fixedCoord, centerY, centerSpan));
    const slatGeo = sBoxGeo(0.035, height - 0.04, 0.055);
    const parts: MergePart[] = [];
    for (let i = 0; i < count; i++) {
      parts.push({ geo: slatGeo, pos: [fixedCoord + 0.022, centerY, centerSpan + startOffset + i * slatPitch] });
    }
    if (parts.length > 0) {
      group.add(new THREE.Mesh(bakeMergedGeo(parts), matSlat));
    }
  }
}

export function buildOfficeEnvironment(
  scene: THREE.Scene,
  layout: { museCount: number; projects: OfficeFleetProject[] }
): { group: THREE.Group; positions: OfficePositions } {
  const group = new THREE.Group();
  const skipStaticBatch = new Set<THREE.Object3D>();
  const museCount = Math.max(0, Math.floor(layout.museCount));
  const projects = layout.projects ?? [];
  const projectCount = projects.length;

  // Size the rooms from their furniture and circulation requirements.
  const loungeCols =
    projectCount <= 1 ? 1 : projectCount <= 4 ? 2 : Math.min(3, Math.ceil(projectCount / 2));
  const loungeRows = projectCount > 0 ? Math.ceil(projectCount / loungeCols) : 0;
  const leftW = Math.max(10.8, 5.0 + loungeCols * 3.35 + 2.0);
  const bossRoomD = 8.8;
  const loungeD = Math.max(9.5, 3.7 + loungeRows * 3.5);

  const deskGrid = officeDeskGrid(museCount);
  const deskRows = deskGrid.rows;
  const deskStepX = deskGrid.stepX;
  const deskStepZ = 3.45;
  const workW = deskGrid.width;
  const workD = Math.max(0, 4.0 + Math.max(0, deskRows - 1) * deskStepZ + 3.75);

  const bedStepX = 1.5;
  const bedStepZ = 2.32;
  const lowerBedCount = museCount <= 12 ? museCount : Math.ceil(museCount / 2);
  const minOfficeDepth = Math.max(bossRoomD + loungeD, workD);
  const entranceDepth = 3.4;
  const bedsPerColumn = Math.max(1, Math.floor((minOfficeDepth + 2 - entranceDepth - 3.45) / bedStepZ) + 1);
  const bedCols = Math.max(1, Math.ceil(lowerBedCount / bedsPerColumn));
  const bedRows = Math.min(lowerBedCount, bedsPerColumn);
  const dormW = Math.max(4.8, 3.65 + Math.max(0, bedCols - 1) * bedStepX);
  const dormD = 3.45 + Math.max(0, bedRows - 1) * bedStepZ;

  const officeW = leftW + workW + dormW;
  const officeD = Math.max(minOfficeDepth, dormD + entranceDepth);
  const minX = -officeW / 2;
  const maxX = officeW / 2;
  const minZ = -officeD / 2;
  const maxZ = officeD / 2;

  const workDivX = minX + leftW;
  const dormDivX = workDivX + workW;
  const bossDivZ = minZ + bossRoomD;
  const actualLoungeDepth = maxZ - bossDivZ;
  const entranceMinZ = maxZ - entranceDepth;

  // ---- Shared Realistic PBR Materials ----
  const oakMap = makeOakFloorTexture(
    Math.max(4, Math.round(officeW / 5.2)),
    Math.max(3, Math.round(officeD / 5.2))
  );
  const matFloor = new THREE.MeshStandardMaterial({
    map: oakMap,
    roughness: 0.58,
    metalness: 0.04,
  });

  const matSlabEdge = getSharedStdMat("slabEdge", { color: "#334155", roughness: 0.7, metalness: 0.15 });
  const matBossCarpet = getSharedStdMat("bossCarpet", {
    map: makeWovenRugTexture("#1e293b", "#64748b", "#0f172a", 101),
    roughness: 0.92,
  });
  const matLoungeCarpet = getSharedStdMat("loungeCarpet", {
    map: makeWovenRugTexture("#dfd7cb", "#a89f91", "#8c7f70", 202),
    roughness: 0.92,
  });
  const matDormCarpet = getSharedStdMat("dormCarpet", {
    map: makeWovenRugTexture("#cbd5e1", "#94a3b8", "#64748b", 303),
    roughness: 0.9,
  });
  const matCanteenRug = getSharedStdMat("canteenRug", {
    map: makeWovenRugTexture("#e7d8c1", "#b45309", "#78350f", 404),
    roughness: 0.9,
  });

  const matWall = getSharedStdMat("wall", { color: "#f4f5f7", roughness: 0.84 });
  const matWallTrim = getSharedStdMat("wallTrim", { color: "#e2e8f0", roughness: 0.65 });
  const matAnodizedBlack = getSharedStdMat("anodizedBlack", { color: "#18181b", roughness: 0.36, metalness: 0.72 });
  const matBrushedSteel = getSharedStdMat("brushedSteel", { color: "#cbd5e1", roughness: 0.24, metalness: 0.86 });
  const matChrome = getSharedStdMat("chrome", { color: "#e2e8f0", roughness: 0.14, metalness: 0.92 });
  const matBrass = getSharedStdMat("brass", { color: "#d4af37", roughness: 0.26, metalness: 0.85 });
  const matDarkMetal = getSharedStdMat("darkMetal", { color: "#27272a", roughness: 0.42, metalness: 0.62 });

  const matDarkWood = getSharedStdMat("darkWood", {
    map: makeWoodGrainTexture(["#5c3a21", "#6f4729", "#4a2e19"], 1, 1),
    roughness: 0.48,
    metalness: 0.05,
  });
  const matWood = getSharedStdMat("warmWood", {
    map: makeWoodGrainTexture(["#9a6b3f", "#b07d4f", "#865931"], 1, 1),
    roughness: 0.52,
    metalness: 0.04,
  });
  const matDeskTop = getSharedStdMat("ashDeskTop", {
    map: makeWoodGrainTexture(["#f1f5f9", "#e7edf4", "#eef2f6"], 1, 1),
    roughness: 0.4,
    metalness: 0.03,
  });
  const matMarble = getSharedStdMat("carraraMarble", {
    map: makeCarraraMarbleTexture(2, 1),
    roughness: 0.2,
    metalness: 0.05,
  });

  const matGlass = getSharedStdMat("partitionGlass", {
    color: "#dcf0fa",
    transparent: true,
    opacity: 0.26,
    roughness: 0.08,
    metalness: 0.15,
  });
  const matFrostedGlass = getSharedStdMat("frostedGlass", {
    color: "#e2e8f0",
    transparent: true,
    opacity: 0.58,
    roughness: 0.55,
  });
  const matClearCrystal = getSharedStdMat("clearCrystal", {
    color: "#dcf0fa",
    transparent: true,
    opacity: 0.48,
    roughness: 0.06,
    metalness: 0.1,
  });
  const matBeanHopper = getSharedStdMat("beanHopper", {
    color: "#451a03",
    transparent: true,
    opacity: 0.8,
    roughness: 0.14,
  });

  const matFeltDark = getSharedStdMat("feltDark", { color: "#1e293b", roughness: 0.94 });
  const matWarmGlow = getSharedStdMat("warmGlow", {
    color: "#fef3c7",
    emissive: "#fbbf24",
    emissiveIntensity: 0.85,
    roughness: 0.25,
  });
  const matCoolLed = getSharedStdMat("coolLed", {
    color: "#f8fafc",
    emissive: "#e0f2fe",
    emissiveIntensity: 0.75,
    roughness: 0.2,
  });

  const matKeyboard = getSharedStdMat("keyboardMat", {
    map: makeKeyboardTexture(),
    roughness: 0.45,
    metalness: 0.2,
  });

  const execScreenMainTex = makeExecutiveScreenTexture(false);
  const matExecScreenMain = getSharedStdMat("execScreenMain", {
    map: execScreenMainTex,
    emissiveMap: execScreenMainTex,
    emissive: "#ffffff",
    emissiveIntensity: 0.62,
    roughness: 0.18,
  });
  const execScreenSecTex = makeExecutiveScreenTexture(true);
  const matExecScreenSec = getSharedStdMat("execScreenSec", {
    map: execScreenSecTex,
    emissiveMap: execScreenSecTex,
    emissive: "#ffffff",
    emissiveIntensity: 0.58,
    roughness: 0.18,
  });

  let sharedSecScreenTex = sharedTexCache.get("secScreen");
  if (!sharedSecScreenTex) {
    sharedSecScreenTex = markShared(makeScreenTexture());
    sharedTexCache.set("secScreen", sharedSecScreenTex);
  }
  const matSecScreen = getSharedStdMat("secScreenMat", {
    map: sharedSecScreenTex,
    emissiveMap: sharedSecScreenTex,
    emissive: "#ffffff",
    emissiveIntensity: 0.48,
    roughness: 0.2,
  });

  const matStackWhite = getSharedStdMat("stackWhite", { color: "#ffffff", roughness: 0.62 });
  const matStackCream = getSharedStdMat("stackCream", { color: "#f1f5f9", roughness: 0.65 });
  const matStickyYellow = getSharedStdMat("stickyYellow", { color: "#fef08a", roughness: 0.68 });

  // ---- Main Floor & Architectural Perimeter Slab (floor receives shadows) ----
  group.add(box(officeW, 0.36, officeD, matFloor, 0, -0.18, 0, false, true));
  group.add(box(officeW + 0.24, 0.12, officeD + 0.24, matSlabEdge, 0, -0.42, 0));
  group.add(box(officeW + 0.1, 0.05, 0.08, matAnodizedBlack, 0, 0.025, maxZ - 0.04));
  group.add(box(0.08, 0.05, officeD + 0.1, matAnodizedBlack, maxX - 0.04, 0.025, 0));

  // ---- Textured Zone Rugs (receive shadows only) ----
  group.add(sBox(6.9, 0.028, 4.9, matBossCarpet, minX + 4.8, 0.014, minZ + 3.45, false, true));
  group.add(
    box(
      leftW - 1.3,
      0.028,
      actualLoungeDepth - 1.5,
      matLoungeCarpet,
      minX + leftW / 2,
      0.014,
      bossDivZ + actualLoungeDepth / 2,
      false,
      true
    )
  );
  group.add(
    box(
      dormW - 1.3,
      0.028,
      entranceMinZ - minZ - 0.65,
      matDormCarpet,
      dormDivX + dormW / 2,
      0.014,
      (minZ + entranceMinZ) / 2,
      false,
      true
    )
  );

  // ---- Back & Left Architectural Walls (major structural shadow casters) ----
  const wallH = 3.25;
  group.add(box(officeW + 0.4, wallH, 0.28, matWall, 0, wallH / 2, minZ - 0.14, true));
  group.add(box(0.28, wallH, maxZ - minZ + 0.28, matWall, minX - 0.14, wallH / 2, (minZ + maxZ) / 2, true));
  // Top coping & recessed walnut baseboard + warm upper LED wall-graze cove
  group.add(box(officeW + 0.42, 0.08, 0.34, matWallTrim, 0, wallH + 0.04, minZ - 0.14));
  group.add(box(0.34, 0.08, maxZ - minZ + 0.3, matWallTrim, minX - 0.14, wallH + 0.04, (minZ + maxZ) / 2));
  group.add(box(officeW, 0.14, 0.04, matDarkWood, 0, 0.07, minZ + 0.02));
  group.add(box(0.04, 0.14, maxZ - minZ, matDarkWood, minX + 0.02, 0.07, (minZ + maxZ) / 2));
  group.add(box(officeW - 0.4, 0.035, 0.05, matWarmGlow, 0, wallH - 0.14, minZ + 0.025));
  group.add(box(0.05, 0.035, maxZ - minZ - 0.4, matWarmGlow, minX + 0.025, wallH - 0.14, (minZ + maxZ) / 2));

  // Acoustic Walnut Wood-Slat Feature Panels (shared slat geometry, zero shadow overhead)
  addAcousticSlatPanel(group, "x", minZ + 0.015, minX + 4.6, 5.2, 2.55, 1.48, matFeltDark, matWood);
  addAcousticSlatPanel(group, "z", minX + 0.015, bossDivZ + 4.2, 4.8, 2.55, 1.48, matFeltDark, matWood);

  // Sleek Linear AC Slot Diffusers & Analog Studio Wall Clock
  for (const acX of [minX + leftW * 0.55, workDivX + workW * 0.5, dormDivX + dormW * 0.5]) {
    const ac = new THREE.Group();
    ac.position.set(acX, 2.94, minZ + 0.06);
    ac.add(sBox(2.1, 0.18, 0.12, matWallTrim));
    ac.add(sBox(1.92, 0.03, 0.13, matAnodizedBlack, 0, -0.02, 0.01));
    ac.add(sBox(1.92, 0.03, 0.13, matAnodizedBlack, 0, 0.03, 0.01));
    group.add(ac);
  }

  const clockGroup = new THREE.Group();
  clockGroup.position.set(workDivX + 1.55, 2.58, minZ + 0.03);
  const clockRim = sMesh(sCylGeo(0.32, 0.32, 0.05, 24), matAnodizedBlack);
  clockRim.rotation.x = Math.PI / 2;
  const clockFace = sMesh(
    sCircleGeo(0.285, 24),
    getSharedStdMat("clockFaceMat", { map: makeClockTexture(), roughness: 0.3 }),
    0,
    0,
    0.028
  );
  clockGroup.add(clockRim, clockFace);
  group.add(clockGroup);

  // Framed Minimalist Architectural Gallery Prints
  const addFramedArt = (axis: "x" | "z", x: number, y: number, z: number, variant: number) => {
    const art = new THREE.Group();
    art.position.set(x, y, z);
    if (axis === "z") art.rotation.y = Math.PI / 2;
    art.add(sBox(0.92, 1.16, 0.045, matAnodizedBlack));
    art.add(
      sMesh(
        sPlaneGeo(0.82, 1.06),
        getSharedStdMat(`artMat:${variant}`, { map: makeGalleryArtTexture(variant), roughness: 0.35 }),
        0,
        0,
        0.026
      )
    );
    group.add(art);
  };
  addFramedArt("x", minX + 8.3, 1.85, minZ + 0.03, 0);
  addFramedArt("z", minX + 0.03, 1.85, bossDivZ + 13.0, 1);

  // ---- Panoramic Windows along Workroom back wall (shared window geometries) ----
  const matWinFrame = getSharedStdMat("winFrame", { color: "#1e242b", roughness: 0.32, metalness: 0.76 });
  const matWinGlass = getSharedStdMat("winGlass", {
    color: "#e0f2fe",
    transparent: true,
    opacity: 0.2,
    roughness: 0.05,
    metalness: 0.1,
  });
  const windows: OfficePositions["windows"] = [];
  const scenery = Array.from({ length: 4 }, (_, i) => makeScenery(i));
  const winCount = Math.max(1, Math.min(5, Math.floor((workW - 4) / 4.8)));
  const winStart = workDivX + 3.2;
  const winEnd = dormDivX - 4.2;
  const winStep = winCount > 1 ? (winEnd - winStart) / (winCount - 1) : 0;
  const geoWinView = sPlaneGeo(4.2, 1.78);

  for (let i = 0; i < winCount; i++) {
    const wx = winCount === 1 ? (winStart + winEnd) / 2 : winStart + i * winStep;
    const wg = new THREE.Group();
    wg.position.set(wx, 1.82, minZ + 0.05);
    wg.add(sBox(4.48, 2.02, 0.16, matWinFrame));

    const view = new THREE.Mesh(
      geoWinView,
      new THREE.MeshBasicMaterial({ map: scenery[i % scenery.length], side: THREE.DoubleSide })
    );
    view.position.z = 0.085;
    view.userData.scenery = scenery;
    skipStaticBatch.add(view);
    wg.add(view);
    windows.push({ x: wx, z: minZ + 1.6, view });

    wg.add(sBox(0.065, 1.82, 0.14, matWinFrame, -1.05, 0, 0.11));
    wg.add(sBox(0.065, 1.82, 0.14, matWinFrame, 1.05, 0, 0.11));
    wg.add(sBox(4.24, 0.055, 0.13, matWinFrame, 0, 0.48, 0.11));
    wg.add(sBox(4.54, 0.13, 0.2, matAnodizedBlack, 0, 1.02, 0.08));
    wg.add(sBox(4.18, 0.12, 0.02, matWallTrim, 0, 0.88, 0.11));
    wg.add(sBox(4.66, 0.07, 0.32, matMarble, 0, -1.01, 0.1));
    wg.add(sBox(4.2, 1.78, 0.025, matWinGlass, 0, 0, 0.11));
    group.add(wg);
  }

  // ---- Doorways & Architectural Glass Partitions ----
  const doorBossWorkZ = minZ + 7.2;
  const doorBossToWork = { x: workDivX - 1.1, z: doorBossWorkZ };
  const doorWorkToBoss = { x: workDivX + 1.1, z: doorBossWorkZ };

  const loungeAisleX = workDivX - 1.6;
  const doorBossToLounge = { x: loungeAisleX, z: bossDivZ + 1.0 };

  const doorLoungeWorkZ = bossDivZ + 5.4;
  const doorLoungeToWork = { x: workDivX - 1.1, z: doorLoungeWorkZ };
  const doorWorkToLounge = { x: workDivX + 1.1, z: doorLoungeWorkZ };

  const restroomZ = maxZ - 2.55;
  const doorDormZ = minZ + 6.45;
  const doorWorkToDorm = { x: dormDivX - 1.1, z: doorDormZ };
  const doorDormToWork = { x: dormDivX + 1.1, z: doorDormZ };

  const doorRestroomZ = maxZ - 0.6;
  const doorWorkToRestroom = { x: workDivX + 0.85, z: doorRestroomZ };
  const doorRestroomToWork = { x: workDivX - 0.65, z: doorRestroomZ };

  const partitionMats: GlassPartitionMaterials = {
    glass: matGlass,
    frosted: matFrostedGlass,
    frame: matAnodizedBlack,
    steel: matBrushedSteel,
  };

  addGlassPartitionWithGap(group, "z", workDivX, minZ, bossDivZ, doorBossWorkZ, 1.2, partitionMats);
  addGlassPartitionWithGap(group, "z", workDivX, bossDivZ, restroomZ, doorLoungeWorkZ, 1.4, partitionMats);
  addGlassPartitionWithGap(group, "x", bossDivZ, minX, workDivX, loungeAisleX, 1.2, partitionMats);
  addGlassPartitionWithGap(group, "z", workDivX, restroomZ, maxZ, doorRestroomZ, 0.95, partitionMats);
  addGlassPartitionWithGap(group, "z", dormDivX, minZ, entranceMinZ, doorDormZ, 1.2, partitionMats);
  group.add(box(dormW, 2.05, 0.12, matFrostedGlass, dormDivX + dormW / 2, 1.025, entranceMinZ));

  // ---- Magnetic Glass Presentation Whiteboard in Waiting Lounge ----
  const wbZ = Math.min(maxZ - 1.85, bossDivZ + 8.0);
  const wbGroup = new THREE.Group();
  wbGroup.position.set(minX + 0.06, 1.78, wbZ);
  wbGroup.add(sBox(0.05, 1.68, 3.48, matAnodizedBlack));
  const wbSurface = sMesh(
    sPlaneGeo(3.36, 1.56),
    getSharedStdMat("wbSurface", { map: makeWhiteboardTexture(), roughness: 0.16, metalness: 0.04 }),
    0.03,
    0,
    0
  );
  wbSurface.rotation.y = Math.PI / 2;
  wbGroup.add(wbSurface);
  wbGroup.add(sBox(0.12, 0.035, 2.4, matBrushedSteel, 0.06, -0.83, 0));
  const markerGeo = sCylGeo(0.014, 0.014, 0.14, 8);
  ["#ef4444", "#2563eb", "#10b981", "#1e293b"].forEach((mc, mi) => {
    const marker = sMesh(
      markerGeo,
      getSharedStdMat(`marker:${mc}`, { color: mc, roughness: 0.35 }),
      0.08,
      -0.8,
      -0.55 + mi * 0.22
    );
    marker.rotation.x = Math.PI / 2;
    wbGroup.add(marker);
  });
  wbGroup.add(sBox(0.06, 0.04, 0.14, matFeltDark, 0.08, -0.79, 0.55));
  group.add(wbGroup);

  // ---- Lush Indoor Architectural Plants (shared geometries, only pot casts shadow) ----
  const matCeramicPlanter = getSharedStdMat("ceramicPlanter", { color: "#f1f5f9", roughness: 0.38 });
  const matTerracotta = getSharedStdMat("terracotta", { color: "#c26d4a", roughness: 0.68 });
  const matSoil = getSharedStdMat("soil", { color: "#2e1d14", roughness: 0.96 });
  const matPebble = getSharedStdMat("pebble", { color: "#94a3b8", roughness: 0.6 });
  const matStem = getSharedStdMat("stem", { color: "#2f5222", roughness: 0.78 });
  const matLeafBright = getSharedStdMat("leafBright", { color: "#22a047", roughness: 0.42, side: THREE.DoubleSide });
  const matLeafMid = getSharedStdMat("leafMid", { color: "#15803d", roughness: 0.48, side: THREE.DoubleSide });
  const matLeafDeep = getSharedStdMat("leafDeep", { color: "#14532d", roughness: 0.52, side: THREE.DoubleSide });
  const leafMats = [matLeafBright, matLeafMid, matLeafDeep];

  const plantSaucerGeo = sCylGeo(0.32, 0.29, 0.045, 16);
  const plantPotGeo = sCylGeo(0.36, 0.26, 0.54, 16);
  const plantRimGeo = sTorusGeo(0.36, 0.032, 8, 18);
  const plantSoilGeo = sCylGeo(0.33, 0.33, 0.04, 14);
  const plantPebbleGeo = sSphereGeo(0.035, 7, 5);
  const plantTrunkGeo = sCylGeo(0.03, 0.045, 0.42, 8);
  const plantBladeGeo = sSphereGeo(0.21, 8, 6);
  const plantStalkGeos = [
    sCylGeo(0.012, 0.018, 0.38, 6),
    sCylGeo(0.012, 0.018, 0.52, 6),
    sCylGeo(0.012, 0.018, 0.66, 6),
  ];
  const plantRibSpecs: Array<[number, THREE.BufferGeometry]> = [0.22, 0.36, 0.5].map((ry) => [
    ry,
    sTorusGeo(0.28 + (ry - 0.15) * 0.2, 0.014, 6, 16),
  ]);

  const plants: OfficePositions["plants"] = [];
  let plantCounter = 0;
  function addPlant(x: number, z: number, scale = 1, interactive = true) {
    if (interactive) plants.push({ x, z });
    const variant = plantCounter++;
    const p = new THREE.Group();
    p.position.set(x, 0, z);
    p.scale.setScalar(scale);

    const potMat = variant % 3 === 1 ? matTerracotta : matCeramicPlanter;
    p.add(sMesh(plantSaucerGeo, potMat, 0, 0.022, 0));
    p.add(sMesh(plantPotGeo, potMat, 0, 0.3, 0, true));

    for (const [ry, ribGeo] of plantRibSpecs) {
      const rib = sMesh(ribGeo, potMat, 0, ry, 0);
      rib.rotation.x = Math.PI / 2;
      p.add(rib);
    }
    const rim = sMesh(plantRimGeo, potMat, 0, 0.57, 0);
    rim.rotation.x = Math.PI / 2;
    p.add(rim);

    p.add(sMesh(plantSoilGeo, matSoil, 0, 0.55, 0));
    for (let pb = 0; pb < 6; pb++) {
      const pa = (pb / 6) * Math.PI * 2 + variant;
      const pebble = sMesh(plantPebbleGeo, matPebble, Math.cos(pa) * 0.18, 0.57, Math.sin(pa) * 0.18);
      pebble.scale.set(1.2, 0.55, 0.9);
      p.add(pebble);
    }

    p.add(sMesh(plantTrunkGeo, matDarkWood, 0, 0.72, 0));

    const frondCount = 13;
    for (let i = 0; i < frondCount; i++) {
      const tier = i % 3;
      const ang = (i / frondCount) * Math.PI * 2 + tier * 0.24 + variant * 0.4;
      const stemGroup = new THREE.Group();
      stemGroup.position.set(0, 0.58 + tier * 0.14, 0);
      stemGroup.rotation.y = ang;

      const stalkLen = 0.38 + tier * 0.14;
      const tilt = 0.52 - tier * 0.14;
      const stalk = sMesh(
        plantStalkGeos[tier]!,
        matStem,
        0,
        Math.cos(tilt) * (stalkLen * 0.5),
        Math.sin(tilt) * (stalkLen * 0.5)
      );
      stalk.rotation.x = tilt;
      stemGroup.add(stalk);

      const blade = sMesh(
        plantBladeGeo,
        leafMats[i % leafMats.length]!,
        0,
        Math.cos(tilt) * stalkLen + 0.04,
        Math.sin(tilt) * stalkLen + 0.14
      );
      blade.scale.set(0.68, 0.08, 1.48);
      blade.rotation.x = tilt + 0.34;
      stemGroup.add(blade);
      p.add(stemGroup);
    }
    group.add(p);
  }

  addPlant(minX + 0.9, minZ + 0.9, 1.12, false);
  addPlant(workDivX - 0.8, minZ + 0.9, 1.02, false);
  addPlant(workDivX + 0.9, minZ + 0.9, 1.12, true);
  addPlant(dormDivX - 0.9, minZ + 0.9, 1.06, true);
  addPlant(dormDivX - 0.85, maxZ - 0.8, 1.12, true);
  addPlant(workDivX - 0.65, bossDivZ + 0.85, 1.06, false);
  addPlant(minX + 0.9, maxZ - 1.0, 1.12, false);

  // ---- Realistic 5-Star Ergonomic Office Chair (shared parts, only seat & back cast shadows) ----
  const matCaster = getSharedStdMat("caster", { color: "#0f172a", roughness: 0.5 });
  const chairHubGeo = sCylGeo(0.065, 0.075, 0.06, 10);
  const chairSpokeGeo = sBoxGeo(0.05, 0.035, 0.34);
  const chairWheelGeo = sCylGeo(0.032, 0.032, 0.036, 8);
  const chairPistonGeo = sCylGeo(0.032, 0.038, 0.32, 10);

  function createChair(x: number, z: number, rotY = 0, color = "#1e293b", executive = false) {
    const g = new THREE.Group();
    g.position.set(x, 0, z);
    g.rotation.y = rotY;

    const upholstery = getSharedStdMat(`chair:${color}:${executive ? 1 : 0}`, {
      color,
      roughness: executive ? 0.42 : 0.68,
      metalness: executive ? 0.08 : 0.02,
    });
    const baseMat = executive ? matChrome : matDarkMetal;

    g.add(sMesh(chairHubGeo, baseMat, 0, 0.09, 0));
    for (let s = 0; s < 5; s++) {
      const sa = (s / 5) * Math.PI * 2;
      const spokeGroup = new THREE.Group();
      spokeGroup.rotation.y = sa;
      const spoke = sMesh(chairSpokeGeo, baseMat, 0, 0.075, 0.16);
      spoke.rotation.x = 0.1;
      const wheel = sMesh(chairWheelGeo, matCaster, 0, 0.032, 0.32);
      wheel.rotation.z = Math.PI / 2;
      spokeGroup.add(spoke, wheel);
      g.add(spokeGroup);
    }

    g.add(sMesh(chairPistonGeo, matChrome, 0, 0.25, 0));
    g.add(sBox(0.24, 0.055, 0.26, matAnodizedBlack, 0, 0.41, -0.02));

    const seatW = executive ? 0.72 : 0.64;
    const seatD = executive ? 0.68 : 0.62;
    g.add(sRoundedBox(seatW, 0.1, seatD, 0.045, upholstery, 0, 0.47, 0.02, true));

    const backH = executive ? 0.88 : 0.64;
    const backY = executive ? 0.92 : 0.82;
    const back = sRoundedBox(seatW - 0.04, backH, 0.1, 0.04, upholstery, 0, backY, -0.28, true);
    back.rotation.x = -0.08;
    g.add(back);

    const spine = sBox(0.09, 0.46, 0.045, matAnodizedBlack, 0, 0.64, -0.33);
    spine.rotation.x = -0.08;
    g.add(spine);
    g.add(sBox(seatW * 0.68, 0.07, 0.04, matAnodizedBlack, 0, 0.72, -0.34));

    if (executive) {
      g.add(sRoundedBox(0.46, 0.18, 0.12, 0.045, upholstery, 0, 1.38, -0.31, true));
      g.add(sBox(seatW - 0.06, 0.02, 0.11, matBrass, 0, 1.18, -0.3));
    }

    for (const side of [-1, 1]) {
      const armX = side * (seatW * 0.5 + 0.03);
      g.add(sBox(0.035, 0.24, 0.045, baseMat, armX, 0.56, -0.04));
      g.add(sBox(0.085, 0.035, 0.32, matAnodizedBlack, armX, 0.68, 0.02));
    }

    group.add(g);
  }

  // ---- Top-Left: Boss & Secretary Executive Suite ----
  const shelf = new THREE.Group();
  shelf.position.set(minX + 0.52, 0, minZ + 3.4);
  shelf.add(sBox(0.48, 2.32, 2.46, matDarkWood, 0, 1.16, 0, true));
  for (const sz of [-1.2, 0, 1.2]) {
    shelf.add(sBox(0.52, 2.34, 0.045, matAnodizedBlack, 0.02, 1.17, sz));
  }
  shelf.add(sBox(0.04, 0.64, 1.12, matWood, 0.24, 0.36, -0.6));
  shelf.add(sBox(0.04, 0.64, 1.12, matWood, 0.24, 0.36, 0.6));
  shelf.add(sBox(0.03, 0.16, 0.02, matBrass, 0.27, 0.42, -0.1));
  shelf.add(sBox(0.03, 0.16, 0.02, matBrass, 0.27, 0.42, 0.1));

  const shelfLevels = [0.72, 1.22, 1.72, 2.28];
  shelfLevels.forEach((sy, li) => {
    shelf.add(sBox(0.5, 0.04, 2.42, matWood, 0.01, sy, 0));
    if (li < 3) {
      shelf.add(sBox(0.03, 0.02, 2.28, matWarmGlow, 0.14, sy + 0.46, 0));
    }
  });

  const bookPalette = [
    "#1e3a8a",
    "#7f1d1d",
    "#14532d",
    "#78350f",
    "#334155",
    "#b45309",
    "#4c1d95",
    "#0f766e",
    "#e2e8f0",
  ];
  const bookMaterials = bookPalette.map((c) => getSharedStdMat(`book:${c}`, { color: c, roughness: 0.62 }));
  let cursorZ = -1.08;
  let bi = 0;
  while (cursorZ < -0.12) {
    const thick = 0.042 + (bi % 3) * 0.016;
    const bh = 0.28 + ((bi * 7) % 5) * 0.026;
    shelf.add(
      sBox(
        0.28,
        bh,
        thick - 0.004,
        bookMaterials[bi % bookMaterials.length]!,
        0.08,
        0.74 + bh / 2,
        cursorZ + thick / 2
      )
    );
    cursorZ += thick + 0.005;
    bi++;
  }
  const leanBook = sBox(0.28, 0.32, 0.05, bookMaterials[2]!, 0.08, 0.9, 0.22);
  leanBook.rotation.x = 0.28;
  shelf.add(leanBook);

  // Brass armillary sphere / sculpture on shelf 1 right
  shelf.add(sMesh(sCylGeo(0.07, 0.09, 0.04, 12), matMarble, 0.1, 0.76, 0.75));
  shelf.add(sMesh(sSphereGeo(0.11, 12, 10), matBrass, 0.1, 0.92, 0.75));
  const globeRing = sMesh(sTorusGeo(0.14, 0.012, 6, 16), matBrass, 0.1, 0.92, 0.75);
  globeRing.rotation.z = 0.4;
  shelf.add(globeRing);

  for (let k = 0; k < 7; k++) {
    const binderMat = bookMaterials[(k + 3) % bookMaterials.length]!;
    shelf.add(sBox(0.3, 0.35, 0.075, binderMat, 0.08, 1.42, 0.18 + k * 0.12));
    shelf.add(sBox(0.01, 0.06, 0.045, matBrushedSteel, 0.232, 1.36, 0.18 + k * 0.12));
  }
  const award = sBox(0.04, 0.28, 0.22, matBrass, 0.1, 1.38, -0.62);
  award.rotation.z = -0.12;
  shelf.add(award);
  for (let k = 0; k < 6; k++) {
    shelf.add(
      sBox(
        0.27,
        0.29 + (k % 2) * 0.04,
        0.055,
        bookMaterials[(k + 5) % bookMaterials.length]!,
        0.08,
        1.89,
        -0.85 + k * 0.11
      )
    );
  }
  group.add(shelf);

  // Boss Executive Desk (desktop casts & receives shadow; pedestals cast shadow)
  const bossDeskX = minX + 4.6;
  const bossDeskZ = minZ + 3.3;
  const dirDeskGroup = new THREE.Group();
  dirDeskGroup.position.set(bossDeskX, 0, bossDeskZ);
  dirDeskGroup.add(sRoundedBox(4.0, 0.09, 1.72, 0.035, matDarkWood, 0, 0.78, 0, true, true));
  dirDeskGroup.add(sBox(3.92, 0.03, 1.64, matBrass, 0, 0.725, 0));
  dirDeskGroup.add(sRoundedBox(0.72, 0.72, 1.44, 0.03, matAnodizedBlack, -1.52, 0.36, 0, true));
  dirDeskGroup.add(sRoundedBox(0.72, 0.72, 1.44, 0.03, matAnodizedBlack, 1.52, 0.36, 0, true));
  dirDeskGroup.add(sBox(2.36, 0.56, 0.05, matDarkWood, 0, 0.44, 0.46));
  for (const dy of [0.22, 0.42, 0.6]) {
    dirDeskGroup.add(sBox(0.22, 0.018, 0.025, matBrass, -1.52, dy, -0.73));
    dirDeskGroup.add(sBox(0.22, 0.018, 0.025, matBrass, 1.52, dy, -0.73));
  }
  dirDeskGroup.add(sBox(1.45, 0.014, 0.78, matFeltDark, 0, 0.832, -0.18));

  const monMain = new THREE.Group();
  monMain.position.set(-0.42, 1.24, 0.22);
  monMain.rotation.y = Math.PI - 0.12;
  monMain.add(sBox(1.28, 0.68, 0.035, matAnodizedBlack));
  monMain.add(sBox(1.22, 0.62, 0.01, matExecScreenMain, 0, 0, 0.02));
  dirDeskGroup.add(monMain);

  const monSec = new THREE.Group();
  monSec.position.set(0.68, 1.2, 0.16);
  monSec.rotation.y = Math.PI + 0.24;
  monSec.add(sBox(0.96, 0.56, 0.035, matAnodizedBlack));
  monSec.add(sBox(0.9, 0.5, 0.01, matExecScreenSec, 0, 0, 0.02));
  dirDeskGroup.add(monSec);

  dirDeskGroup.add(sBox(0.28, 0.02, 0.2, matBrushedSteel, 0.12, 0.835, 0.34));
  dirDeskGroup.add(sBox(0.045, 0.36, 0.045, matBrushedSteel, 0.12, 1.01, 0.34));
  dirDeskGroup.add(sBox(1.1, 0.035, 0.04, matBrushedSteel, 0.12, 1.16, 0.28));

  dirDeskGroup.add(sBox(0.48, 0.022, 0.17, matKeyboard, -0.08, 0.845, -0.26));
  const bossMouse = sMesh(sSphereGeo(0.045, 10, 8), matAnodizedBlack, 0.32, 0.845, -0.26);
  bossMouse.scale.set(0.75, 0.42, 1.25);
  dirDeskGroup.add(bossMouse);

  const lampGroup = new THREE.Group();
  lampGroup.position.set(-1.42, 0.83, 0.28);
  const lampBase = sMesh(sCylGeo(0.12, 0.13, 0.03, 14), matBrass);
  const lampStem = sMesh(sCylGeo(0.016, 0.016, 0.52, 8), matBrass, -0.03, 0.26, 0);
  lampStem.rotation.z = -0.18;
  const lampShade = sMesh(sConeGeo(0.14, 0.18, 14, true), matBrass, 0.1, 0.48, -0.06);
  lampShade.rotation.z = 0.45;
  const lampBulb = sMesh(sSphereGeo(0.045, 8, 6), matWarmGlow, 0.1, 0.43, -0.06);
  lampGroup.add(lampBase, lampStem, lampShade, lampBulb);
  dirDeskGroup.add(lampGroup);

  const nameplate = new THREE.Group();
  nameplate.position.set(-0.85, 0.87, 0.56);
  nameplate.add(sBox(0.42, 0.09, 0.08, matDarkWood));
  nameplate.add(sBox(0.38, 0.065, 0.01, matBrass, 0, 0.005, 0.042));
  dirDeskGroup.add(nameplate);

  dirDeskGroup.add(sMesh(sCylGeo(0.045, 0.075, 0.24, 12), matClearCrystal, 1.38, 0.95, -0.1));
  dirDeskGroup.add(sMesh(sCylGeo(0.04, 0.035, 0.1, 10), matClearCrystal, 1.54, 0.88, 0.04));
  dirDeskGroup.add(sMesh(sCylGeo(0.045, 0.04, 0.11, 10), matAnodizedBlack, -0.86, 0.885, -0.14));
  group.add(dirDeskGroup);

  createChair(bossDeskX, bossDeskZ - 1.25, 0, "#18181b", true);
  const bossHome: OfficeFacingPoint = { x: bossDeskX, z: bossDeskZ - 1.25, rot: 0 };
  const bossFront = { x: bossDeskX, z: bossDeskZ + 1.85 };

  // Secretary's Reception-Style Desk & Ergonomic Chair
  const secDeskX = workDivX - 1.75;
  const secDeskZ = minZ + 3.2;
  const secSeatX = workDivX - 0.72;
  const secSeatZ = secDeskZ;
  const secDesk = new THREE.Group();
  secDesk.position.set(secDeskX, 0, secDeskZ);
  secDesk.rotation.y = -Math.PI / 2;
  secDesk.add(sRoundedBox(2.2, 0.08, 1.05, 0.03, matWood, 0, 0.76, 0, true, true));
  secDesk.add(sBox(0.1, 0.74, 0.98, matAnodizedBlack, -1.02, 0.37, 0, true));
  secDesk.add(sBox(0.1, 0.74, 0.98, matAnodizedBlack, 1.02, 0.37, 0, true));
  secDesk.add(sBox(1.96, 0.62, 0.04, matDarkWood, 0, 0.42, 0.42));
  for (let sx = -0.84; sx <= 0.84; sx += 0.14) {
    secDesk.add(sBox(0.05, 0.58, 0.02, matWood, sx, 0.42, 0.45));
  }
  secDesk.add(sBox(0.86, 0.5, 0.032, matAnodizedBlack, -0.22, 1.12, 0.16));
  secDesk.add(sBox(0.8, 0.44, 0.01, matSecScreen, -0.22, 1.12, 0.14));
  secDesk.add(sBox(0.04, 0.22, 0.04, matBrushedSteel, -0.22, 0.9, 0.2));
  secDesk.add(sBox(0.22, 0.018, 0.16, matBrushedSteel, -0.22, 0.808, 0.2));
  secDesk.add(sBox(0.44, 0.02, 0.15, matKeyboard, -0.22, 0.812, -0.14));

  const ipPhone = new THREE.Group();
  ipPhone.position.set(-0.78, 0.82, -0.05);
  ipPhone.rotation.y = 0.25;
  ipPhone.add(sBox(0.2, 0.05, 0.18, matAnodizedBlack));
  ipPhone.add(sBox(0.055, 0.035, 0.19, matDarkMetal, -0.06, 0.035, 0));
  ipPhone.add(sBox(0.08, 0.01, 0.06, matCoolLed, 0.04, 0.028, -0.02));
  secDesk.add(ipPhone);

  secDesk.add(sBox(0.32, 0.03, 0.38, matAnodizedBlack, 0.58, 0.815, 0.06));
  secDesk.add(sBox(0.28, 0.025, 0.34, matStackWhite, 0.58, 0.835, 0.06));
  secDesk.add(sBox(0.32, 0.03, 0.38, matAnodizedBlack, 0.58, 0.92, 0.08));
  secDesk.add(sBox(0.28, 0.025, 0.34, matStickyYellow, 0.58, 0.94, 0.08));

  const cal = sMesh(sConeGeo(0.09, 0.11, 4), matStackCream, 0.24, 0.855, 0.22);
  cal.rotation.y = Math.PI / 4;
  cal.scale.set(1.5, 1, 0.8);
  secDesk.add(cal);

  secDesk.add(sMesh(sCylGeo(0.055, 0.045, 0.075, 10), matCeramicPlanter, 0.86, 0.84, 0.24));
  secDesk.add(
    sMesh(
      getSharedGeo("dodeca:0.055", () => new THREE.DodecahedronGeometry(0.055, 0)),
      matLeafBright,
      0.86,
      0.9,
      0.24
    )
  );
  group.add(secDesk);

  createChair(secSeatX, secSeatZ, -Math.PI / 2, "#9f1239");

  const secretaryHome = {
    deskX: secDeskX,
    deskZ: secDeskZ,
    seatX: secSeatX,
    seatZ: secSeatZ,
    rot: -Math.PI / 2,
  };
  const secretaryBossPickup = { x: minX + 7.2, z: minZ + 3.6 };

  // ---- Bottom-Left: Waiting Lounge & Fluted Cafe Bar ----
  const barX = minX + 2.55;
  const barZ = bossDivZ + 4.2;
  const barGroup = new THREE.Group();
  barGroup.position.set(barX, 0, barZ);
  group.add(sBox(4.1, 0.028, 6.9, matCanteenRug, minX + 2.2, 0.033, bossDivZ + 4.2, false, true));

  barGroup.add(sBox(0.88, 0.1, 4.12, matAnodizedBlack, -0.02, 0.05, 0));
  barGroup.add(sBox(0.03, 0.025, 4.08, matWarmGlow, 0.44, 0.09, 0));
  barGroup.add(sRoundedBox(0.92, 0.92, 4.18, 0.03, matDarkWood, -0.02, 0.54, 0, true));
  for (let fz = -2.0; fz <= 2.01; fz += 0.11) {
    barGroup.add(sBox(0.035, 0.88, 0.055, matWood, 0.455, 0.54, fz));
  }
  for (let fx = -0.42; fx <= 0.42; fx += 0.11) {
    barGroup.add(sBox(0.055, 0.88, 0.035, matWood, fx, 0.54, -2.1));
    barGroup.add(sBox(0.055, 0.88, 0.035, matWood, fx, 0.54, 2.1));
  }
  barGroup.add(sBox(0.04, 0.025, 4.24, matWarmGlow, 0.5, 0.99, 0));
  barGroup.add(sRoundedBox(1.18, 0.09, 4.44, 0.028, matMarble, 0.06, 1.045, 0));

  const matPorcelain = getSharedStdMat("porcelain", { color: "#f8fafc", roughness: 0.16, metalness: 0.04 });

  // Commercial Dual-Group Stainless Steel Espresso Machine
  const esp = new THREE.Group();
  esp.position.set(-0.04, 1.09, -1.28);
  esp.add(sBox(0.52, 0.44, 0.78, matBrushedSteel, 0, 0.22, 0));
  esp.add(sBox(0.46, 0.36, 0.72, matAnodizedBlack, 0.02, 0.22, 0));
  esp.add(sBox(0.18, 0.035, 0.7, matChrome, -0.26, 0.02, 0));
  for (const gz of [-0.18, 0.18]) {
    esp.add(sMesh(sCylGeo(0.055, 0.05, 0.07, 10), matChrome, -0.24, 0.24, gz));
    const pfHandle = sMesh(sCylGeo(0.016, 0.02, 0.18, 8), matAnodizedBlack, -0.36, 0.22, gz);
    pfHandle.rotation.z = Math.PI / 2 - 0.18;
    esp.add(pfHandle);
  }
  const gauge = sMesh(sCylGeo(0.04, 0.04, 0.02, 12), matBrass, 0.26, 0.32, 0);
  gauge.rotation.z = Math.PI / 2;
  const wand = sMesh(sCylGeo(0.01, 0.01, 0.22, 8), matChrome, -0.25, 0.18, 0.32);
  wand.rotation.z = 0.22;
  esp.add(gauge, wand);
  esp.add(sBox(0.46, 0.03, 0.74, matChrome, 0, 0.455, 0));
  for (let ci = 0; ci < 3; ci++) {
    esp.add(sMesh(sCylGeo(0.042, 0.034, 0.09, 10), matPorcelain, 0.02, 0.5 + (ci % 2) * 0.05, -0.22 + ci * 0.22));
  }
  barGroup.add(esp);

  // Conical Burr Coffee Grinder
  const grinder = new THREE.Group();
  grinder.position.set(-0.04, 1.09, -0.58);
  grinder.add(sMesh(sCylGeo(0.1, 0.11, 0.3, 12), matAnodizedBlack, 0, 0.15, 0));
  grinder.add(sMesh(sCylGeo(0.12, 0.065, 0.22, 12), matBeanHopper, 0, 0.41, 0));
  grinder.add(sMesh(sCylGeo(0.125, 0.125, 0.025, 12), matAnodizedBlack, 0, 0.53, 0));
  barGroup.add(grinder);

  // Wooden Cake Pedestal + Glass Cloche Dome with Golden Croissants & Berry Pastries
  const clocheGroup = new THREE.Group();
  clocheGroup.position.set(0.12, 1.09, 0.15);
  clocheGroup.add(sMesh(sCylGeo(0.06, 0.11, 0.06, 12), matWood, 0, 0.03, 0));
  clocheGroup.add(sMesh(sCylGeo(0.23, 0.22, 0.025, 16), matWood, 0, 0.07, 0));

  const matCroissant = getSharedStdMat("croissant", { color: "#d97706", roughness: 0.55 });
  for (let cr = 0; cr < 2; cr++) {
    const croissant = sMesh(
      sTorusGeo(0.065, 0.028, 6, 12, Math.PI * 1.25),
      matCroissant,
      -0.06 + cr * 0.11,
      0.11,
      -0.05 + cr * 0.08
    );
    croissant.rotation.x = Math.PI / 2;
    croissant.rotation.z = cr * 1.8;
    clocheGroup.add(croissant);
  }
  clocheGroup.add(
    sMesh(sCylGeo(0.055, 0.048, 0.045, 10), getSharedStdMat("tart", { color: "#fde047", roughness: 0.65 }), 0.06, 0.105, -0.07)
  );
  clocheGroup.add(
    sMesh(sSphereGeo(0.032, 8, 6), getSharedStdMat("berry", { color: "#be123c", roughness: 0.35 }), 0.06, 0.14, -0.07)
  );
  clocheGroup.add(
    sMesh(sSphereGeo(0.21, 14, 10, Math.PI * 2, Math.PI * 0.52), matClearCrystal, 0, 0.08, 0)
  );
  clocheGroup.add(sMesh(sSphereGeo(0.028, 8, 6), matGlass, 0, 0.3, 0));
  barGroup.add(clocheGroup);

  // 3 Glass Syrup Bottles + Napkin Caddy + Small Menu A-Frame Chalkboard
  ["#92400e", "#d97706", "#78350f"].forEach((sc, si) => {
    barGroup.add(
      sMesh(
        sCylGeo(0.038, 0.038, 0.19, 10),
        getSharedStdMat(`syrup:${sc}`, { color: sc, transparent: true, opacity: 0.82, roughness: 0.12 }),
        -0.14,
        1.185,
        0.68 + si * 0.12
      )
    );
    barGroup.add(sMesh(sCylGeo(0.01, 0.012, 0.07, 8), matBrass, -0.14, 1.31, 0.68 + si * 0.12));
  });
  barGroup.add(sBox(0.14, 0.11, 0.16, matAnodizedBlack, 0.16, 1.145, 1.18));
  barGroup.add(sBox(0.1, 0.13, 0.12, matStackCream, 0.16, 1.17, 1.18));

  const menuBoard = new THREE.Group();
  menuBoard.position.set(0.16, 1.09, 1.66);
  menuBoard.rotation.y = 0.35;
  const boardA = sBox(0.025, 0.28, 0.2, matWood, -0.04, 0.13, 0);
  boardA.rotation.z = -0.22;
  const boardB = sBox(0.025, 0.28, 0.2, matWood, 0.04, 0.13, 0);
  boardB.rotation.z = 0.22;
  const slateFace = sBox(0.01, 0.22, 0.16, matAnodizedBlack, 0.055, 0.13, 0);
  slateFace.rotation.z = 0.22;
  menuBoard.add(boardA, boardB, slateFace);
  barGroup.add(menuBoard);
  group.add(barGroup);

  // 3 Cognac-Leather Bar Stools (shared stool geometries, only cushion casts shadow)
  const matCognacLeather = getSharedStdMat("cognacLeather", { color: "#9a4a1c", roughness: 0.46, metalness: 0.05 });
  [-1.25, 0, 1.25].forEach((sz) => {
    const stool = new THREE.Group();
    stool.position.set(barX + 0.98, 0, barZ + sz);
    stool.add(sMesh(sCylGeo(0.23, 0.26, 0.03, 16), matChrome, 0, 0.015, 0));
    stool.add(sMesh(sCylGeo(0.032, 0.036, 0.64, 10), matChrome, 0, 0.33, 0));
    const footRing = sMesh(sTorusGeo(0.17, 0.014, 6, 16), matChrome, 0, 0.24, 0);
    footRing.rotation.x = Math.PI / 2;
    stool.add(footRing);
    stool.add(sMesh(sCylGeo(0.23, 0.21, 0.09, 16), matCognacLeather, 0, 0.67, 0, true));
    stool.add(sBox(0.08, 0.14, 0.34, matCognacLeather, 0.18, 0.75, 0));
    group.add(stool);
  });

  const baristaHome: OfficeFacingPoint = { x: barX - 1.05, z: barZ, rot: Math.PI / 2 };
  const baristaPickup: OfficeFacingPoint = { x: barX + 1.85, z: barZ + 2.6, rot: Math.PI / 2 };
  const baristaTeasePoint: OfficeFacingPoint = { x: barX + 1.75, z: barZ, rot: -Math.PI / 2 };

  // ---- Project Guest Sofas & Mid-Century Tea Tables (shared geometries & materials) ----
  const loungeGuests: OfficeLoungeGuestSpot[] = [];
  const sofaColors = ["#1e40af", "#0f766e", "#5b21b6", "#9d174d", "#c2410c", "#0369a1"];
  const pillowAccents = ["#fde68a", "#fed7aa", "#e2e8f0", "#fbcfe8", "#bae6fd", "#fef08a"];
  const matAmberTea = getSharedStdMat("amberTea", { color: "#b45309", roughness: 0.15 });
  const matMagBlue = getSharedStdMat("magBlue", { color: "#0284c7", roughness: 0.55 });
  const matBlossom = getSharedStdMat("blossom", { color: "#fda4af", roughness: 0.5 });

  projects.forEach((proj, idx) => {
    const col = idx % loungeCols;
    const row = Math.floor(idx / loungeCols);
    const sofaX = minX + 6.55 + col * 3.35;
    const sofaZ = bossDivZ + 2.25 + row * 3.5;
    const sofaColor = sofaColors[idx % sofaColors.length]!;
    const pillowColor = pillowAccents[idx % pillowAccents.length]!;
    const sofaMat = getSharedStdMat(`sofa:${sofaColor}`, { color: sofaColor, roughness: 0.82 });
    const pillowMat = getSharedStdMat(`pillow:${pillowColor}`, { color: pillowColor, roughness: 0.85 });

    const sofa = new THREE.Group();
    sofa.position.set(sofaX, 0, sofaZ);
    for (const [lx, lz] of [
      [-0.96, -0.36],
      [0.96, -0.36],
      [-0.96, 0.36],
      [0.96, 0.36],
    ]) {
      sofa.add(sMesh(sCylGeo(0.036, 0.024, 0.16, 8), matWood, lx, 0.08, lz));
      sofa.add(sMesh(sCylGeo(0.026, 0.024, 0.04, 8), matBrass, lx, 0.02, lz));
    }
    sofa.add(sRoundedBox(2.22, 0.14, 0.96, 0.04, sofaMat, 0, 0.21, 0, true));
    sofa.add(sRoundedBox(0.92, 0.16, 0.78, 0.05, sofaMat, -0.47, 0.35, 0.06));
    sofa.add(sRoundedBox(0.92, 0.16, 0.78, 0.05, sofaMat, 0.47, 0.35, 0.06));
    sofa.add(sRoundedBox(2.22, 0.62, 0.18, 0.05, sofaMat, 0, 0.56, -0.39, true));
    sofa.add(sRoundedBox(0.9, 0.44, 0.18, 0.055, sofaMat, -0.47, 0.63, -0.24));
    sofa.add(sRoundedBox(0.9, 0.44, 0.18, 0.055, sofaMat, 0.47, 0.63, -0.24));
    sofa.add(sRoundedBox(0.22, 0.52, 0.96, 0.055, sofaMat, -1.01, 0.48, 0, true));
    sofa.add(sRoundedBox(0.22, 0.52, 0.96, 0.055, sofaMat, 1.01, 0.48, 0, true));

    const pLeft = sRoundedBox(0.34, 0.32, 0.12, 0.045, pillowMat, -0.74, 0.56, -0.1);
    pLeft.rotation.y = 0.35;
    pLeft.rotation.z = -0.18;
    const pRight = sRoundedBox(0.34, 0.32, 0.12, 0.045, pillowMat, 0.74, 0.56, -0.1);
    pRight.rotation.y = -0.35;
    pRight.rotation.z = 0.18;
    sofa.add(pLeft, pRight);
    group.add(sofa);

    const tableZ = sofaZ + 1.25;
    const teaTable = new THREE.Group();
    teaTable.position.set(sofaX, 0, tableZ);
    teaTable.add(sRoundedBox(1.38, 0.055, 0.78, 0.025, matDarkWood, 0, 0.45, 0, true));
    teaTable.add(sBox(1.12, 0.025, 0.56, matWood, 0, 0.2, 0));
    teaTable.add(sBox(0.32, 0.022, 0.24, matStackCream, -0.22, 0.225, 0.04));
    teaTable.add(sBox(0.28, 0.018, 0.22, matMagBlue, 0.2, 0.222, -0.03));
    for (const [lx, lz] of [
      [-0.56, -0.28],
      [0.56, -0.28],
      [-0.56, 0.28],
      [0.56, 0.28],
    ]) {
      teaTable.add(sMesh(sCylGeo(0.032, 0.022, 0.44, 8), matDarkWood, lx, 0.22, lz));
    }

    teaTable.add(sBox(0.56, 0.024, 0.38, matWood, -0.14, 0.49, 0));
    const teapot = sMesh(sSphereGeo(0.115, 12, 10), matPorcelain, -0.22, 0.585, 0);
    teapot.scale.set(1, 0.82, 1);
    const potLid = sMesh(sCylGeo(0.048, 0.058, 0.025, 10), matPorcelain, -0.22, 0.675, 0);
    const potFinial = sMesh(sSphereGeo(0.018, 7, 6), matBrass, -0.22, 0.7, 0);
    const potHandle = sMesh(sTorusGeo(0.065, 0.012, 6, 12, Math.PI * 1.15), matPorcelain, -0.32, 0.59, 0);
    potHandle.rotation.z = Math.PI / 2;
    const potSpout = sMesh(sCylGeo(0.012, 0.024, 0.11, 8), matPorcelain, -0.1, 0.61, 0);
    potSpout.rotation.z = -0.65;
    teaTable.add(teapot, potLid, potFinial, potHandle, potSpout);

    for (const [cx, cz] of [
      [0.04, -0.08],
      [0.26, 0.08],
    ]) {
      teaTable.add(sMesh(sCylGeo(0.068, 0.048, 0.014, 10), matPorcelain, cx, 0.495, cz));
      teaTable.add(sMesh(sCylGeo(0.044, 0.034, 0.065, 10), matPorcelain, cx, 0.532, cz));
      teaTable.add(sMesh(sCylGeo(0.038, 0.038, 0.01, 8), matAmberTea, cx, 0.56, cz));
    }

    teaTable.add(sMesh(sCylGeo(0.028, 0.045, 0.14, 10), matClearCrystal, 0.46, 0.55, -0.14));
    const sprig = sMesh(sCylGeo(0.006, 0.006, 0.18, 6), matStem, 0.47, 0.64, -0.14);
    sprig.rotation.z = 0.22;
    teaTable.add(sprig);
    teaTable.add(sMesh(sSphereGeo(0.028, 7, 6), matBlossom, 0.49, 0.73, -0.14));
    group.add(teaTable);

    const seatX = sofaX;
    const seatZ = sofaZ + 0.12;
    const serveX = sofaX + 1.32;
    const serveZ = sofaZ + 1.15;
    loungeGuests.push({
      projectId: proj.id,
      projectName: proj.name,
      seatX,
      seatZ,
      seatRot: 0,
      serveX,
      serveZ,
      serveRot: Math.atan2(seatX - serveX, seatZ - serveZ),
    });
  });

  // ---- Café equipment along the back of the bar ----
  // 1) Sleek Stainless & White Water Cooler
  const waterX = minX + 0.56;
  const waterZ = bossDivZ + 1.42;
  const cooler = new THREE.Group();
  cooler.position.set(waterX, 0, waterZ);
  cooler.rotation.y = Math.PI / 2;
  cooler.add(
    sRoundedBox(
      0.54,
      1.04,
      0.54,
      0.035,
      getSharedStdMat("coolerBody", { color: "#f8fafc", roughness: 0.3 }),
      0,
      0.52,
      0,
      true
    )
  );
  cooler.add(sBox(0.48, 0.36, 0.02, matBrushedSteel, 0, 0.24, 0.265));
  cooler.add(sBox(0.4, 0.28, 0.12, matAnodizedBlack, 0, 0.76, 0.22));
  cooler.add(sBox(0.38, 0.025, 0.13, matChrome, 0, 0.63, 0.23));
  cooler.add(sBox(0.045, 0.075, 0.06, getSharedStdMat("tapHot", { color: "#ef4444" }), -0.09, 0.83, 0.25));
  cooler.add(sBox(0.045, 0.075, 0.06, getSharedStdMat("tapCold", { color: "#3b82f6" }), 0.09, 0.83, 0.25));
  cooler.add(
    sMesh(
      sCylGeo(0.048, 0.048, 0.42, 10),
      getSharedStdMat("cupTube", { color: "#e2e8f0", transparent: true, opacity: 0.65, roughness: 0.2 }),
      0.31,
      0.78,
      0.08
    )
  );
  cooler.add(sMesh(sCylGeo(0.1, 0.14, 0.09, 12), matBrushedSteel, 0, 1.08, 0));
  const jugMat = getSharedStdMat("waterJug", {
    color: "#7dd3fc",
    transparent: true,
    opacity: 0.48,
    roughness: 0.08,
  });
  cooler.add(sMesh(sCylGeo(0.22, 0.22, 0.54, 14), jugMat, 0, 1.38, 0));
  for (const ry of [1.22, 1.38, 1.54]) {
    const jRib = sMesh(sTorusGeo(0.222, 0.012, 6, 14), jugMat, 0, ry, 0);
    jRib.rotation.x = Math.PI / 2;
    cooler.add(jRib);
  }
  cooler.add(
    sMesh(
      sCylGeo(0.2, 0.2, 0.38, 14),
      getSharedStdMat("waterFill", { color: "#0284c7", transparent: true, opacity: 0.55, roughness: 0.05 }),
      0,
      1.3,
      0
    )
  );
  group.add(cooler);

  // 2) Modern Matte-Charcoal & Crimson Glass-Front Vending Machine
  const vendX = minX + 0.62;
  const vendZ = bossDivZ + 2.88;
  const vend = new THREE.Group();
  vend.position.set(vendX, 0, vendZ);
  vend.rotation.y = Math.PI / 2;
  vend.add(sRoundedBox(1.16, 2.06, 0.82, 0.04, matAnodizedBlack, 0, 1.03, 0, true));
  vend.add(
    sBox(
      0.05,
      1.98,
      0.84,
      getSharedStdMat("vendTrim", { color: "#be123c", roughness: 0.38 }),
      -0.56,
      1.03,
      0
    )
  );
  vend.add(
    sBox(0.74, 1.24, 0.16, getSharedStdMat("vendBack", { color: "#0f172a", roughness: 0.3 }), -0.12, 1.28, 0.34)
  );
  vend.add(sBox(0.025, 1.18, 0.02, matCoolLed, -0.46, 1.28, 0.39));
  vend.add(sBox(0.025, 1.18, 0.02, matCoolLed, 0.22, 1.28, 0.39));

  const itemPalette = ["#ef4444", "#38bdf8", "#22c55e", "#facc15", "#fb923c", "#a855f7"];
  const itemMats = itemPalette.map((c) =>
    getSharedStdMat(`vendItem:${c}`, { color: c, roughness: 0.35, metalness: 0.25 })
  );
  const vendCanGeo = sCylGeo(0.042, 0.042, 0.14, 10);
  const vendSnackGeo = sBoxGeo(0.1, 0.16, 0.06);
  for (let sr = 0; sr < 4; sr++) {
    const shelfY = 1.68 - sr * 0.28;
    vend.add(sBox(0.68, 0.02, 0.14, matBrushedSteel, -0.12, shelfY - 0.09, 0.35));
    for (let sc = 0; sc < 4; sc++) {
      const ix = -0.34 + sc * 0.15;
      const iMat = itemMats[(sr * 4 + sc) % itemMats.length]!;
      vend.add(sMesh(sr < 2 ? vendCanGeo : vendSnackGeo, iMat, ix, shelfY, 0.36));
    }
  }
  vend.add(sBox(0.72, 1.22, 0.025, matGlass, -0.12, 1.28, 0.42));
  vend.add(sBox(0.22, 0.72, 0.04, matDarkMetal, 0.39, 1.32, 0.41));
  vend.add(sBox(0.15, 0.09, 0.015, matCoolLed, 0.39, 1.56, 0.435));
  vend.add(
    sBox(0.12, 0.14, 0.025, getSharedStdMat("nfcPad", { color: "#facc15" }), 0.39, 1.34, 0.432)
  );
  vend.add(sBox(0.74, 0.3, 0.09, matDarkMetal, -0.12, 0.36, 0.39));
  vend.add(sBox(0.66, 0.2, 0.02, matBrushedSteel, -0.12, 0.36, 0.43));
  group.add(vend);

  // 3) Coffee Pantry Counter & Stainless Recycling Bin
  const coffeeX = minX + 0.61;
  const coffeeZ = bossDivZ + 4.72;
  const coffeeStation = new THREE.Group();
  coffeeStation.position.set(coffeeX, 0, coffeeZ);
  coffeeStation.rotation.y = Math.PI / 2;
  coffeeStation.add(sRoundedBox(1.32, 0.88, 0.72, 0.03, matWood, 0, 0.44, 0, true));
  coffeeStation.add(sBox(0.6, 0.74, 0.03, matDarkWood, -0.32, 0.44, 0.36));
  coffeeStation.add(sBox(0.6, 0.74, 0.03, matDarkWood, 0.32, 0.44, 0.36));
  coffeeStation.add(sBox(0.02, 0.18, 0.03, matBrushedSteel, -0.06, 0.56, 0.385));
  coffeeStation.add(sBox(0.02, 0.18, 0.03, matBrushedSteel, 0.06, 0.56, 0.385));
  coffeeStation.add(sRoundedBox(1.4, 0.07, 0.78, 0.025, matMarble, 0, 0.915, 0));
  coffeeStation.add(sBox(1.4, 0.14, 0.04, matMarble, 0, 1.01, -0.37));

  coffeeStation.add(sBox(0.52, 0.48, 0.42, matAnodizedBlack, -0.26, 1.19, -0.04));
  coffeeStation.add(sBox(0.42, 0.14, 0.08, matBrushedSteel, -0.26, 1.18, 0.18));
  coffeeStation.add(sBox(0.14, 0.08, 0.015, matCoolLed, -0.26, 1.32, 0.175));
  coffeeStation.add(sMesh(sCylGeo(0.1, 0.065, 0.18, 12), matBeanHopper, -0.26, 1.52, -0.04));

  coffeeStation.add(sBox(0.24, 0.09, 0.18, matDarkWood, 0.18, 0.995, -0.08));
  coffeeStation.add(sBox(0.08, 0.09, 0.06, matStickyYellow, 0.13, 1.05, -0.08));
  coffeeStation.add(sBox(0.05, 0.14, 0.05, matWood, 0.23, 1.07, -0.08));
  const pantryMugGeo = sCylGeo(0.052, 0.044, 0.11, 10);
  for (const [mx, mz, mc] of [
    [0.44, 0.08, "#f8fafc"],
    [0.56, -0.06, "#ea580c"],
    [0.44, -0.14, "#0284c7"],
  ] as const) {
    coffeeStation.add(
      sMesh(pantryMugGeo, getSharedStdMat(`mug:${mc}`, { color: mc, roughness: 0.28 }), mx, 1.005, mz)
    );
  }
  coffeeStation.add(sMesh(sCylGeo(0.18, 0.16, 0.56, 14), matBrushedSteel, -0.92, 0.28, 0.04, true));
  const trashRim = sMesh(sTorusGeo(0.18, 0.022, 6, 14), matAnodizedBlack, -0.92, 0.56, 0.04);
  trashRim.rotation.x = Math.PI / 2;
  coffeeStation.add(trashRim);
  group.add(coffeeStation);

  const microwave = new THREE.Group();
  microwave.position.set(minX + 0.62, 0, bossDivZ + 6.16);
  microwave.rotation.y = Math.PI / 2;
  microwave.add(sBox(0.95, 0.9, 0.76, matDarkWood, 0, 0.45, 0));
  microwave.add(sRoundedBox(0.78, 0.39, 0.55, 0.03, matBrushedSteel, 0, 1.09, 0));
  microwave.add(sBox(0.55, 0.25, 0.024, matAnodizedBlack, -0.065, 1.09, 0.28));
  microwave.add(sBox(0.1, 0.05, 0.025, matCoolLed, 0.28, 1.18, 0.28));
  microwave.add(sBox(0.025, 0.17, 0.04, matChrome, 0.17, 1.09, 0.3));
  group.add(microwave);

  const cafeOrder: OfficeFacingPoint = { x: barX + 1.55, z: barZ + 1.25, rot: -Math.PI / 2 };
  const cafeHandoff: OfficeFacingPoint = { x: baristaHome.x, z: cafeOrder.z, rot: Math.PI / 2 };
  const cafeSupplies: OfficePositions["cafeSupplies"] = {
    drink: { x: baristaHome.x, z: waterZ },
    coffee: { x: baristaHome.x, z: coffeeZ },
    snack: { x: baristaHome.x, z: vendZ },
  };

  // ---- Staff Workstations (InstancedMesh furniture + 2-mesh toggleable stacks + independent screens) ----
  const desks: OfficePositions["desks"] = [];
  const deskStacks: OfficePositions["deskStacks"] = [];
  const deskDevices: OfficePositions["deskDevices"] = [];

  const matStackClip = getSharedStdMat("stackClip", { color: "#dc2626", metalness: 0.4, roughness: 0.35 });
  const matStackBody = getSharedStdMat("stackBodyVC", {
    color: "#ffffff",
    vertexColors: true,
    roughness: 0.68,
  });
  const matLedDot = getSharedStdMat("ledDot", {
    color: "#22c55e",
    emissive: "#22c55e",
    emissiveIntensity: 0.9,
  });
  const matCoffeeLiquid = getSharedStdMat("coffeeLiquid", { color: "#3b1d0a", roughness: 0.14 });
  const matMugBase = getSharedStdMat("mugInstBase", { color: "#ffffff", roughness: 0.28 });
  const matPenBase = getSharedStdMat("penInstBase", { color: "#ffffff", roughness: 0.4 });
  const mugColors = ["#ea580c", "#0284c7", "#0d9488", "#4f46e5", "#e11d48"];
  const folderHexes = ["#facc15", "#38bdf8", "#fb923c", "#a78bfa", "#34d399", "#f472b6"];
  const penHexes = ["#ef4444", "#38bdf8", "#facc15"];

  const stackOffsets: Array<[number, number, number]> = [
    [-0.95, 0.22, 0.08],
    [-0.95, -0.24, -0.06],
    [-0.62, 0.24, 0.05],
    [0.98, -0.24, -0.07],
    [0.98, 0.22, 0.06],
    [0.64, -0.26, 0.04],
  ];

  if (museCount > 0) {
    const deskTopGeo = sRBoxGeo(2.5, 0.075, 1.24, 0.03);
    const deskBlackGeo = bakeMergedGeo(
      [
        { geo: sBoxGeo(2.46, 0.022, 1.2), pos: [0, 0.72, 0] },
        { geo: sCylGeo(0.038, 0.038, 0.01, 10), pos: [-0.72, 0.806, -0.42] },
        { geo: sBoxGeo(2.06, 0.05, 0.18), pos: [0, 0.66, -0.34] },
        { geo: sBoxGeo(0.22, 0.44, 0.46), pos: [0.84, 0.24, -0.18] },
        { geo: sBoxGeo(0.9, 0.035, 0.51), pos: [0, 0.825, -0.015] },
        { geo: sSphereGeo(0.042, 10, 8), pos: [0.31, 0.822, 0.18], scale: [0.75, 0.42, 1.25] },
        { geo: sCylGeo(0.04, 0.036, 0.1, 8), pos: [-0.44, 0.855, -0.22] },
        { geo: sBoxGeo(0.08, 0.012, 0.15), pos: [-0.44, 0.812, 0.24] },
      ],
      "desk:anodizedBlack"
    );
    const deskDarkMetalGeo = bakeMergedGeo(
      [
        { geo: sBoxGeo(0.065, 0.7, 0.08), pos: [-1.06, 0.37, 0] },
        { geo: sBoxGeo(0.09, 0.045, 0.96), pos: [-1.06, 0.035, 0] },
        { geo: sBoxGeo(0.065, 0.7, 0.08), pos: [1.06, 0.37, 0] },
        { geo: sBoxGeo(0.09, 0.045, 0.96), pos: [1.06, 0.035, 0] },
        { geo: sBoxGeo(0.18, 0.36, 0.01), pos: [0.84, 0.24, 0.052] },
      ],
      "desk:darkMetal"
    );
    const deskChromeGeo = bakeMergedGeo(
      [
        { geo: sBoxGeo(0.08, 0.015, 0.08), pos: [-1.06, 0.008, -0.42] },
        { geo: sBoxGeo(0.08, 0.015, 0.08), pos: [-1.06, 0.008, 0.42] },
        { geo: sBoxGeo(0.08, 0.015, 0.08), pos: [1.06, 0.008, -0.42] },
        { geo: sBoxGeo(0.08, 0.015, 0.08), pos: [1.06, 0.008, 0.42] },
      ],
      "desk:chrome"
    );
    const deskLedGeo = bakeMergedGeo(
      [
        { geo: sBoxGeo(0.035, 0.012, 0.01), pos: [0.84, 0.4, 0.056] },
        { geo: sBoxGeo(0.02, 0.01, 0.01), pos: [0.5, 0.892, -0.24] },
      ],
      "desk:led"
    );
    const deskKeyboardGeo = sBoxGeo(0.46, 0.022, 0.16);
    const deskStickyGeo = sBoxGeo(0.09, 0.014, 0.09);
    const deskCoffeeGeo = sCylGeo(0.045, 0.045, 0.01, 10);
    const deskMugGeo = bakeMergedGeo(
      [
        { geo: sCylGeo(0.052, 0.046, 0.11, 10) },
        { geo: sTorusGeo(0.032, 0.009, 6, 10, Math.PI * 1.15), pos: [0.054, 0, 0], rot: [0, 0, -Math.PI / 2] },
      ],
      "desk:mug"
    );
    const deskPenGeo = sCylGeo(0.006, 0.006, 0.14, 6);

    const stackClipGeo = sBoxGeo(0.075, 0.026, 0.048);
    const stackBodyGeos = folderHexes.map((fHex, si) =>
      bakeMergedGeo(
        [
          { geo: sBoxGeo(0.3, 0.022, 0.4), pos: [0, 0.011, 0], color: fHex },
          { geo: sBoxGeo(0.05, 0.022, 0.14), pos: [0.165, 0.011, -0.08], color: fHex },
          { geo: sBoxGeo(0.27, 0.024, 0.37), pos: [-0.006, 0.034, 0.004], color: "#ffffff" },
          { geo: sBoxGeo(0.27, 0.024, 0.37), pos: [0.008, 0.058, -0.005], color: "#f1f5f9" },
          { geo: sBoxGeo(0.27, 0.024, 0.37), pos: [-0.004, 0.082, 0.006], color: "#ffffff" },
          { geo: sBoxGeo(0.26, 0.024, 0.36), pos: [0.005, 0.106, -0.004], color: "#f1f5f9" },
          { geo: sBoxGeo(0.26, 0.022, 0.36), pos: [0, 0.129, 0], color: "#ffffff" },
          { geo: sBoxGeo(0.18, 0.005, 0.024), pos: [-0.01, 0.143, -0.09], color: "#334155" },
          { geo: sBoxGeo(0.16, 0.005, 0.02), pos: [-0.02, 0.143, -0.02], color: "#334155" },
          { geo: sBoxGeo(0.14, 0.005, 0.02), pos: [-0.03, 0.143, 0.05], color: "#334155" },
        ],
        `deskStackBody:${si}`
      )
    );

    const instDeskTop = new THREE.InstancedMesh(deskTopGeo, matDeskTop, museCount);
    instDeskTop.castShadow = true;
    instDeskTop.receiveShadow = true;
    const instDeskBlack = new THREE.InstancedMesh(deskBlackGeo, matAnodizedBlack, museCount);
    const instDeskDarkMetal = new THREE.InstancedMesh(deskDarkMetalGeo, matDarkMetal, museCount);
    const instDeskChrome = new THREE.InstancedMesh(deskChromeGeo, matChrome, museCount);
    const instDeskLed = new THREE.InstancedMesh(deskLedGeo, matLedDot, museCount);
    const instDeskKeyboard = new THREE.InstancedMesh(deskKeyboardGeo, matKeyboard, museCount);
    const instDeskSticky = new THREE.InstancedMesh(deskStickyGeo, matStickyYellow, museCount);
    const instDeskCoffee = new THREE.InstancedMesh(deskCoffeeGeo, matCoffeeLiquid, museCount);
    const instDeskMug = new THREE.InstancedMesh(deskMugGeo, matMugBase, museCount);
    const instDeskPens = new THREE.InstancedMesh(deskPenGeo, matPenBase, museCount * penHexes.length);

    // Pre-baked standard staff chair geometries (instanced across all museCount workstations)
    const staffChairMat = getSharedStdMat("chair:#2563eb:0", {
      color: "#2563eb",
      roughness: 0.68,
      metalness: 0.02,
    });
    const chairDarkMetalParts: MergePart[] = [{ geo: chairHubGeo, pos: [0, 0.09, 0] }];
    const chairCasterParts: MergePart[] = [];
    for (let s = 0; s < 5; s++) {
      const sa = (s / 5) * Math.PI * 2;
      const sinA = Math.sin(sa);
      const cosA = Math.cos(sa);
      chairDarkMetalParts.push({
        geo: chairSpokeGeo,
        pos: [sinA * 0.16, 0.075, cosA * 0.16],
        rot: [0.1, sa, 0],
      });
      chairCasterParts.push({
        geo: chairWheelGeo,
        pos: [sinA * 0.32, 0.032, cosA * 0.32],
        rot: [0, sa, Math.PI / 2],
      });
    }
    chairDarkMetalParts.push(
      { geo: sBoxGeo(0.035, 0.24, 0.045), pos: [-0.35, 0.56, -0.04] },
      { geo: sBoxGeo(0.035, 0.24, 0.045), pos: [0.35, 0.56, -0.04] }
    );
    const staffChairDarkMetalGeo = bakeMergedGeo(chairDarkMetalParts, "staffChair:darkMetal");
    const staffChairCasterGeo = bakeMergedGeo(chairCasterParts, "staffChair:caster");
    const staffChairChromeGeo = bakeMergedGeo(
      [{ geo: chairPistonGeo, pos: [0, 0.25, 0] }],
      "staffChair:chrome"
    );
    const staffChairBlackGeo = bakeMergedGeo(
      [
        { geo: sBoxGeo(0.24, 0.055, 0.26), pos: [0, 0.41, -0.02] },
        { geo: sBoxGeo(0.09, 0.46, 0.045), pos: [0, 0.64, -0.33], rot: [-0.08, 0, 0] },
        { geo: sBoxGeo(0.64 * 0.68, 0.07, 0.04), pos: [0, 0.72, -0.34] },
        { geo: sBoxGeo(0.085, 0.035, 0.32), pos: [-0.35, 0.68, 0.02] },
        { geo: sBoxGeo(0.085, 0.035, 0.32), pos: [0.35, 0.68, 0.02] },
      ],
      "staffChair:black"
    );
    const staffChairUpholsteryGeo = bakeMergedGeo(
      [
        { geo: sRBoxGeo(0.64, 0.1, 0.62, 0.045), pos: [0, 0.47, 0.02] },
        { geo: sRBoxGeo(0.6, 0.64, 0.1, 0.04), pos: [0, 0.82, -0.28], rot: [-0.08, 0, 0] },
      ],
      "staffChair:upholstery"
    );

    const instChairDarkMetal = new THREE.InstancedMesh(staffChairDarkMetalGeo, matDarkMetal, museCount);
    const instChairCaster = new THREE.InstancedMesh(staffChairCasterGeo, matCaster, museCount);
    const instChairChrome = new THREE.InstancedMesh(staffChairChromeGeo, matChrome, museCount);
    const instChairBlack = new THREE.InstancedMesh(staffChairBlackGeo, matAnodizedBlack, museCount);
    const instChairUpholstery = new THREE.InstancedMesh(staffChairUpholsteryGeo, staffChairMat, museCount);
    instChairUpholstery.castShadow = true;

    const dummy = new THREE.Object3D();
    const tmpColor = new THREE.Color();

    for (let i = 0; i < museCount; i++) {
      const { column: col, row } = deskGrid.slot(i);
      const dx = workDivX + 2.8 + col * deskStepX;
      const dz = minZ + 4.0 + row * deskStepZ;

      dummy.rotation.set(0, 0, 0);
      dummy.scale.set(1, 1, 1);

      dummy.position.set(dx, 0.765, dz);
      dummy.updateMatrix();
      instDeskTop.setMatrixAt(i, dummy.matrix);

      dummy.position.set(dx, 0, dz);
      dummy.updateMatrix();
      instDeskBlack.setMatrixAt(i, dummy.matrix);
      instDeskDarkMetal.setMatrixAt(i, dummy.matrix);
      instDeskChrome.setMatrixAt(i, dummy.matrix);
      instDeskLed.setMatrixAt(i, dummy.matrix);

      dummy.position.set(dx, 0.849, dz - 0.055);
      dummy.updateMatrix();
      instDeskKeyboard.setMatrixAt(i, dummy.matrix);

      dummy.position.set(dx + 0.42, 0.812, dz - 0.18);
      dummy.updateMatrix();
      instDeskSticky.setMatrixAt(i, dummy.matrix);

      dummy.position.set(dx + 0.52, 0.908, dz + 0.26);
      dummy.updateMatrix();
      instDeskCoffee.setMatrixAt(i, dummy.matrix);

      dummy.position.set(dx + 0.52, 0.86, dz + 0.26);
      dummy.updateMatrix();
      instDeskMug.setMatrixAt(i, dummy.matrix);
      instDeskMug.setColorAt(i, tmpColor.set(mugColors[i % mugColors.length]!));

      for (let pi = 0; pi < penHexes.length; pi++) {
        const penIdx = i * penHexes.length + pi;
        dummy.position.set(dx - 0.45 + pi * 0.012, 0.89, dz - 0.22);
        dummy.rotation.set(0, 0, (pi - 1) * 0.14);
        dummy.updateMatrix();
        instDeskPens.setMatrixAt(penIdx, dummy.matrix);
        instDeskPens.setColorAt(penIdx, tmpColor.set(penHexes[pi]!));
      }

      // Per-desk CanvasTexture wrapping the single shared 512x512 IDE canvas (0 canvas redraws!)
      const deskTex = makeScreenTexture();
      const deskScreenMat = new THREE.MeshStandardMaterial({
        map: deskTex,
        emissiveMap: deskTex,
        emissive: "#ffffff",
        emissiveIntensity: 0.25,
        roughness: 0.18,
      });
      const lid = new THREE.Group();
      lid.position.set(dx, 0.857, dz - 0.265);
      lid.add(sBox(0.9, 0.51, 0.028, matAnodizedBlack, 0, 0.255, 0));
      lid.add(sBox(0.84, 0.45, 0.006, deskScreenMat, 0, 0.255, 0.017));
      group.add(lid);
      skipStaticBatch.add(lid);

      const tablet = new THREE.Group();
      tablet.position.set(dx, 0.89, dz + 0.22);
      tablet.visible = false;
      tablet.add(sRoundedBox(0.68, 0.04, 0.43, 0.024, matAnodizedBlack));
      const paper = getSharedStdMat("tabletDisplay", { color: "#f9eddc", roughness: 0.75 });
      tablet.add(sBox(0.59, 0.004, 0.35, paper, 0, 0.022, 0));
      for (const [stroke, color] of ["#df746f", "#5d94b0", "#e6aa57"].entries()) {
        const paint = getSharedStdMat(`tabletPaint:${color}`, { color, roughness: 0.8 });
        const mark = sBox(0.15, 0.004, 0.055, paint, -0.17 + stroke * 0.15, 0.025, -0.06 + stroke * 0.035);
        mark.rotation.y = 0.35;
        tablet.add(mark);
      }
      group.add(tablet);
      skipStaticBatch.add(tablet);
      deskDevices.push({ lid, tablet, screen: deskScreenMat, progress: 0 });

      // 6 toggleable A4 document stacks per desk (2 meshes per stack instead of 11)
      const museStacks: THREE.Group[] = stackOffsets.map(([sx, sz, rotY], si) => {
        const stack = new THREE.Group();
        stack.position.set(dx + sx, 0.805, dz + sz);
        stack.rotation.y = rotY;
        stack.add(new THREE.Mesh(stackBodyGeos[si % stackBodyGeos.length]!, matStackBody));
        stack.add(sMesh(stackClipGeo, matStackClip, 0.08, 0.148, -0.15));
        stack.visible = false;
        skipStaticBatch.add(stack);
        group.add(stack);
        return stack;
      });
      deskStacks.push(museStacks);

      // Staff ergonomic chair instance
      dummy.position.set(dx, 0, dz + 0.92);
      dummy.rotation.set(0, Math.PI, 0);
      dummy.updateMatrix();
      instChairDarkMetal.setMatrixAt(i, dummy.matrix);
      instChairCaster.setMatrixAt(i, dummy.matrix);
      instChairChrome.setMatrixAt(i, dummy.matrix);
      instChairBlack.setMatrixAt(i, dummy.matrix);
      instChairUpholstery.setMatrixAt(i, dummy.matrix);

      desks.push({ x: dx, z: dz + 0.92 });
    }

    const deskInstMeshes: THREE.InstancedMesh[] = [
      instDeskTop,
      instDeskBlack,
      instDeskDarkMetal,
      instDeskChrome,
      instDeskLed,
      instDeskKeyboard,
      instDeskSticky,
      instDeskCoffee,
      instDeskMug,
      instDeskPens,
      instChairDarkMetal,
      instChairCaster,
      instChairChrome,
      instChairBlack,
      instChairUpholstery,
    ];
    for (let k = 0; k < deskInstMeshes.length; k++) {
      const inst = deskInstMeshes[k]!;
      inst.instanceMatrix.needsUpdate = true;
      if (inst.instanceColor) inst.instanceColor.needsUpdate = true;
      inst.computeBoundingSphere();
      group.add(inst);
    }
  }

  // ---- Right Side: Compact Dormitory Single Beds (InstancedMesh) + Restroom ----
  const beds: OfficePositions["beds"] = [];
  const matMattress = getSharedStdMat("mattress", { color: "#f8fafc", roughness: 0.88 });
  const matSheetCollar = getSharedStdMat("sheetCollar", { color: "#ffffff", roughness: 0.82 });
  const matPillow = getSharedStdMat("bedPillow", { color: "#ffffff", roughness: 0.8 });
  const matSlipper = getSharedStdMat("slipper", { color: "#64748b", roughness: 0.85 });
  const matBlanketBase = getSharedStdMat("blanketInstBase", { color: "#ffffff", roughness: 0.86 });
  const blanketColors = ["#3b82f6", "#10b981", "#8b5cf6", "#ec4899", "#f59e0b"];

  if (museCount > 0) {
    const bedLegGeo = sCylGeo(0.04, 0.03, 0.2, 8);
    const slipperGeo = sSphereGeo(0.055, 8, 6);
    const bedLegsGeo = bakeMergedGeo(
      [
        { geo: bedLegGeo, pos: [-0.5, 0.1, -0.96] },
        { geo: bedLegGeo, pos: [0.5, 0.1, -0.96] },
        { geo: bedLegGeo, pos: [-0.5, 0.1, 0.96] },
        { geo: bedLegGeo, pos: [0.5, 0.1, 0.96] },
      ],
      "bed:legs"
    );
    const bedWoodGeo = bakeMergedGeo(
      [
        { geo: sBoxGeo(1.14, 0.16, 2.04), pos: [0, 0.26, 0] },
        { geo: sBoxGeo(1.18, 0.86, 0.09), pos: [0, 0.56, -0.99] },
        { geo: sBoxGeo(1.16, 0.36, 0.07), pos: [0, 0.34, 1.0] },
      ],
      "bed:wood"
    );
    const bedPadGeo = sBoxGeo(1.02, 0.42, 0.05);
    const bedMattressGeo = sRBoxGeo(1.04, 0.18, 1.9, 0.045);
    const bedPillowGeo = sRBoxGeo(0.7, 0.14, 0.4, 0.055);
    const bedBlanketGeo = sRBoxGeo(1.08, 0.13, 1.18, 0.045);
    const bedCollarGeo = sBoxGeo(1.09, 0.045, 0.22);
    const bedRugGeo = sBoxGeo(0.24, 0.016, 0.54);
    const bedSlippersGeo = bakeMergedGeo(
      [
        { geo: slipperGeo, pos: [-0.59, 0.038, -0.16], scale: [1.3, 0.42, 0.78] },
        { geo: slipperGeo, pos: [-0.59, 0.038, -0.02], scale: [1.3, 0.42, 0.78] },
      ],
      "bed:slippers"
    );

    const instBedLegs = new THREE.InstancedMesh(bedLegsGeo, matDarkWood, museCount);
    const instBedWood = new THREE.InstancedMesh(bedWoodGeo, matWood, museCount);
    instBedWood.castShadow = true;
    const instBedPad = new THREE.InstancedMesh(bedPadGeo, matFeltDark, museCount);
    const instBedMattress = new THREE.InstancedMesh(bedMattressGeo, matMattress, museCount);
    const instBedPillow = new THREE.InstancedMesh(bedPillowGeo, matPillow, museCount);
    const instBedBlanket = new THREE.InstancedMesh(bedBlanketGeo, matBlanketBase, museCount);
    const instBedCollar = new THREE.InstancedMesh(bedCollarGeo, matSheetCollar, museCount);
    const instBedRug = new THREE.InstancedMesh(bedRugGeo, matLoungeCarpet, museCount);
    const instBedSlippers = new THREE.InstancedMesh(bedSlippersGeo, matSlipper, museCount);

    const dummy = new THREE.Object3D();
    const tmpColor = new THREE.Color();

    for (let i = 0; i < museCount; i++) {
      const upper = i >= lowerBedCount;
      const bunkIndex = i % lowerBedCount;
      const col = Math.floor(bunkIndex / bedRows);
      const row = bunkIndex % bedRows;
      const level = upper ? 1.12 : 0;
      const bx = dormDivX + 2.25 + col * bedStepX;
      const bz = minZ + 1.6 + row * bedStepZ;

      dummy.rotation.set(0, 0, 0);
      dummy.scale.set(1, 1, 1);

      dummy.position.set(bx, level, bz);
      dummy.updateMatrix();
      instBedLegs.setMatrixAt(i, dummy.matrix);
      instBedWood.setMatrixAt(i, dummy.matrix);
      if (upper) {
        dummy.scale.setScalar(0);
        dummy.updateMatrix();
      }
      instBedSlippers.setMatrixAt(i, dummy.matrix);
      dummy.scale.setScalar(1);

      dummy.position.set(bx, level + 0.68, bz - 0.96);
      dummy.updateMatrix();
      instBedPad.setMatrixAt(i, dummy.matrix);

      dummy.position.set(bx, level + 0.42, bz);
      dummy.updateMatrix();
      instBedMattress.setMatrixAt(i, dummy.matrix);

      dummy.position.set(bx, level + 0.56, bz - 0.68);
      dummy.rotation.set(0.1, 0, 0);
      dummy.updateMatrix();
      instBedPillow.setMatrixAt(i, dummy.matrix);
      dummy.rotation.set(0, 0, 0);

      dummy.position.set(bx, level + 0.495, bz + 0.34);
      dummy.updateMatrix();
      instBedBlanket.setMatrixAt(i, dummy.matrix);
      instBedBlanket.setColorAt(i, tmpColor.set(blanketColors[i % blanketColors.length]!));

      dummy.position.set(bx, level + 0.555, bz - 0.16);
      dummy.updateMatrix();
      instBedCollar.setMatrixAt(i, dummy.matrix);

      dummy.position.set(bx - 0.57, level + 0.022, bz - 0.1);
      dummy.updateMatrix();
      if (upper) {
        dummy.scale.setScalar(0);
        dummy.updateMatrix();
      }
      instBedRug.setMatrixAt(i, dummy.matrix);
      if (upper) {
        for (const x of [bx - 0.51, bx + 0.51]) {
          for (const z of [bz - 0.95, bz + 0.95]) {
            group.add(sBox(0.075, 1.65, 0.075, matDarkWood, x, 0.825, z));
          }
        }
        group.add(sBox(0.075, 0.12, 1.75, matWood, bx + 0.51, 1.77, bz));
        for (let rung = 1; rung <= 4; rung++) {
          group.add(sBox(0.42, 0.055, 0.07, matWood, bx + 0.26, rung * 0.28, bz + 0.98));
        }
      }

      // ~1.72m chibi rotated -Math.PI/2 lies right on top of the y=0.51 mattress with head centered on pillow (bz - 0.72)
      beds.push({ x: bx, y: level + 0.52, z: bz + 0.52, rot: 0 });
    }

    const bedInstMeshes: THREE.InstancedMesh[] = [
      instBedLegs,
      instBedWood,
      instBedPad,
      instBedMattress,
      instBedPillow,
      instBedBlanket,
      instBedCollar,
      instBedRug,
      instBedSlippers,
    ];
    for (let k = 0; k < bedInstMeshes.length; k++) {
      const inst = bedInstMeshes[k]!;
      inst.instanceMatrix.needsUpdate = true;
      if (inst.instanceColor) inst.instanceColor.needsUpdate = true;
      inst.computeBoundingSphere();
      group.add(inst);
    }
  }

  // ---- Compact Architectural Restroom ("phòng vệ sinh") ----
  const restroomW = 2.85;
  const restroomMaxX = workDivX;
  const restroomMinX = restroomMaxX - restroomW;
  const restroomDepth = maxZ - restroomZ;
  const matRestroomTile = getSharedStdMat("restroomTile", {
    map: makePorcelainTileTexture(3, 2),
    roughness: 0.26,
    metalness: 0.04,
  });
  group.add(
    box(restroomW - 0.2, 0.036, restroomDepth - 0.12, matRestroomTile, restroomMinX + restroomW / 2, 0.022, restroomZ + restroomDepth / 2, false, true)
  );

  const matRestroomWall = getSharedStdMat("restroomWall", { color: "#f1f5f9", roughness: 0.52 });
  group.add(box(restroomW, 2.38, 0.12, matRestroomWall, restroomMinX + restroomW / 2, 1.19, restroomZ, true));
  group.add(box(0.12, 2.38, restroomDepth, matRestroomWall, restroomMinX, 1.19, restroomZ + restroomDepth / 2, true));
  group.add(box(restroomW - 0.06, 1.12, 0.14, matRestroomTile, restroomMinX + restroomW / 2, 0.56, restroomZ + 0.01));
  group.add(box(0.14, 1.12, restroomDepth - 0.06, matRestroomTile, restroomMinX + 0.01, 0.56, restroomZ + restroomDepth / 2));

  const matCeramic = getSharedStdMat("ceramic", { color: "#ffffff", roughness: 0.14, metalness: 0.05 });

  // Sleek One-Piece Porcelain Toilet
  const toiletX = restroomMaxX - 0.85;
  const toiletZ = restroomZ + 0.72;
  const toilet = new THREE.Group();
  toilet.position.set(toiletX, 0, toiletZ);
  const toiletBase = sMesh(sCylGeo(0.21, 0.25, 0.36, 14), matCeramic, 0, 0.18, 0.06, true);
  toiletBase.scale.set(0.92, 1, 1.18);
  const toiletBowl = sMesh(sCylGeo(0.26, 0.21, 0.18, 16), matCeramic, 0, 0.4, 0.08);
  toiletBowl.scale.set(0.94, 1, 1.16);
  const toiletRim = sMesh(sTorusGeo(0.21, 0.042, 8, 16), matCeramic, 0, 0.5, 0.09);
  toiletRim.rotation.x = Math.PI / 2;
  toiletRim.scale.set(0.95, 1.16, 1);
  const toiletLid = sMesh(sCylGeo(0.24, 0.24, 0.026, 16), matCeramic, 0, 0.7, -0.08);
  toiletLid.scale.set(0.95, 1, 1.15);
  toiletLid.rotation.x = -1.25;
  const toiletTank = sRoundedBox(0.48, 0.48, 0.22, 0.04, matCeramic, 0, 0.64, -0.22);
  const flushPlate = sMesh(sCylGeo(0.042, 0.042, 0.02, 10), matChrome, 0, 0.89, -0.22);
  toilet.add(toiletBase, toiletBowl, toiletRim, toiletLid, toiletTank, flushPlate);
  toilet.add(sBox(0.08, 0.025, 0.14, matChrome, 0.74, 0.68, 0.14));
  const tpRoll = sMesh(sCylGeo(0.058, 0.058, 0.12, 12), matStackWhite, 0.71, 0.64, 0.14);
  tpRoll.rotation.x = Math.PI / 2;
  toilet.add(tpRoll);
  group.add(toilet);

  // Floating Walnut & Carrara Marble Vanity + Backlit Halo LED Mirror
  const sinkX = restroomMinX + 0.72;
  const sinkZ = restroomZ + 0.62;
  const vanity = new THREE.Group();
  vanity.position.set(sinkX, 0, sinkZ);
  vanity.add(sRoundedBox(1.06, 0.52, 0.56, 0.03, matWood, 0, 0.52, 0, true));
  vanity.add(sBox(0.98, 0.2, 0.025, matDarkWood, 0, 0.62, 0.28));
  vanity.add(sBox(0.98, 0.2, 0.025, matDarkWood, 0, 0.39, 0.28));
  vanity.add(sBox(0.28, 0.018, 0.025, matChrome, 0, 0.66, 0.3));
  vanity.add(sBox(0.28, 0.018, 0.025, matChrome, 0, 0.43, 0.3));
  vanity.add(sRoundedBox(1.12, 0.07, 0.6, 0.02, matMarble, 0, 0.81, 0));

  const basinRim = sMesh(sTorusGeo(0.2, 0.032, 8, 16), matCeramic, 0, 0.85, 0.03);
  basinRim.rotation.x = Math.PI / 2;
  basinRim.scale.set(1.22, 0.88, 1);
  const basinWell = sMesh(
    sCylGeo(0.19, 0.14, 0.06, 16),
    getSharedStdMat("basinWell", { color: "#e2e8f0", roughness: 0.14 }),
    0,
    0.83,
    0.03
  );
  basinWell.scale.set(1.2, 1, 0.86);
  const faucetPost = sMesh(sCylGeo(0.022, 0.026, 0.19, 10), matChrome, 0, 0.93, -0.18);
  const faucetSpout = sBox(0.03, 0.024, 0.14, matChrome, 0, 1.0, -0.12);
  const faucetLever = sBox(0.022, 0.014, 0.08, matChrome, 0, 1.035, -0.16);
  faucetLever.rotation.x = -0.2;
  const soapBottle = sMesh(
    sCylGeo(0.038, 0.042, 0.13, 10),
    getSharedStdMat("soapBottle", { color: "#b45309", transparent: true, opacity: 0.8, roughness: 0.12 }),
    -0.36,
    0.91,
    -0.12
  );
  const soapPump = sMesh(sCylGeo(0.01, 0.012, 0.045, 8), matChrome, -0.36, 0.99, -0.12);
  vanity.add(basinRim, basinWell, faucetPost, faucetSpout, faucetLever, soapBottle, soapPump);

  vanity.add(sBox(0.03, 0.03, 0.34, matChrome, -0.62, 0.72, 0.02));
  vanity.add(
    sBox(
      0.05,
      0.28,
      0.24,
      getSharedStdMat("handTowel", { color: "#f8fafc", roughness: 0.9 }),
      -0.62,
      0.59,
      0.02
    )
  );

  const haloGlow = sMesh(sCircleGeo(0.46, 24), matWarmGlow, 0, 1.58, -0.535);
  const mirrorFrame = sMesh(sCylGeo(0.42, 0.42, 0.035, 24), matAnodizedBlack, 0, 1.58, -0.51);
  mirrorFrame.rotation.x = Math.PI / 2;
  const mirrorGlass = sMesh(
    sCircleGeo(0.395, 24),
    getSharedStdMat("mirrorGlass", { color: "#e0f2fe", metalness: 0.92, roughness: 0.04 }),
    0,
    1.58,
    -0.49
  );
  vanity.add(haloGlow, mirrorFrame, mirrorGlass);
  group.add(vanity);

  group.add(
    sBox(
      0.92,
      0.024,
      0.5,
      getSharedStdMat("bathMat", { color: "#cbd5e1", roughness: 0.95 }),
      sinkX,
      0.042,
      restroomZ + 1.35,
      false,
      true
    )
  );

  const restroom: OfficePositions["restroom"] = {
    toilet: { x: toiletX, z: restroomZ + 1.38, rot: 0 },
    sink: { x: sinkX, z: restroomZ + 1.42, rot: Math.PI },
    bounds: { minX: restroomMinX, maxX: restroomMaxX, minZ: restroomZ, maxZ: maxZ },
  };

  // ---- Front-right entrance and security desk ----
  const entranceX = maxX - 1.55;
  const entranceZ = maxZ - 0.15;
  const entrancePortal = new THREE.Group();
  entrancePortal.position.set(entranceX, 0, entranceZ);
  entrancePortal.add(sBox(0.11, 2.76, 0.16, matAnodizedBlack, -1.32, 1.38, 0));
  entrancePortal.add(sBox(0.11, 2.76, 0.16, matAnodizedBlack, 1.32, 1.38, 0));
  entrancePortal.add(sBox(2.75, 0.1, 0.18, matAnodizedBlack, 0, 2.73, 0));
  entrancePortal.add(sBox(1.24, 2.66, 0.05, matGlass, -0.64, 1.33, 0));
  entrancePortal.add(sBox(1.24, 2.66, 0.05, matGlass, 0.64, 1.33, 0));
  entrancePortal.add(sBox(1.2, 0.18, 0.056, matFrostedGlass, -0.64, 1.08, 0));
  entrancePortal.add(sBox(1.2, 0.18, 0.056, matFrostedGlass, 0.64, 1.08, 0));
  entrancePortal.add(sBox(0.03, 0.52, 0.11, matBrushedSteel, -0.1, 1.08, 0));
  entrancePortal.add(sBox(0.03, 0.52, 0.11, matBrushedSteel, 0.1, 1.08, 0));
  entrancePortal.add(sBox(0.52, 0.2, 0.07, matAnodizedBlack, 0, 2.88, -0.02));
  entrancePortal.add(
    sBox(
      0.44,
      0.14,
      0.02,
      getSharedStdMat("exitGlow", { color: "#22c55e", emissive: "#16a34a", emissiveIntensity: 0.95 }),
      0,
      2.88,
      -0.052
    )
  );
  entrancePortal.add(sBox(0.09, 0.16, 0.04, matAnodizedBlack, 1.32, 1.18, -0.1));
  entrancePortal.add(sBox(0.05, 0.015, 0.01, matLedDot, 1.32, 1.23, -0.122));
  entrancePortal.add(
    sBox(
      2.4,
      0.022,
      1.05,
      getSharedStdMat("welcomeMat", {
        map: makeWovenRugTexture("#1f2937", "#374151", "#111827", 909),
        roughness: 0.96,
      }),
      0,
      0.012,
      -0.62,
      false,
      true
    )
  );
  group.add(entrancePortal);

  // Security Guard Chair + Compact Guard Desk/Podium
  const guardHome: OfficeFacingPoint = { x: entranceX - 1.9, z: maxZ - 1.55, rot: Math.PI / 4 };
  createChair(guardHome.x, guardHome.z, guardHome.rot, "#1e3a8a");

  const guardDesk = new THREE.Group();
  guardDesk.position.set(guardHome.x - 0.82, 0, guardHome.z + 0.56);
  guardDesk.rotation.y = Math.PI / 4;
  guardDesk.add(sRoundedBox(0.92, 0.76, 0.54, 0.025, matAnodizedBlack, 0, 0.38, 0, true));
  guardDesk.add(sRoundedBox(0.98, 0.06, 0.6, 0.02, matDarkWood, 0, 0.78, 0, true, true));
  const cctvTex = makeCctvScreenTexture();
  const matCctv = getSharedStdMat("cctvMat", {
    map: cctvTex,
    emissiveMap: cctvTex,
    emissive: "#ffffff",
    emissiveIntensity: 0.6,
    roughness: 0.2,
  });
  guardDesk.add(sBox(0.46, 0.32, 0.03, matAnodizedBlack, -0.18, 0.99, 0.08));
  guardDesk.add(sBox(0.42, 0.28, 0.01, matCctv, -0.18, 0.99, 0.06));
  guardDesk.add(sBox(0.04, 0.1, 0.04, matBrushedSteel, -0.18, 0.84, 0.09));
  guardDesk.add(
    sBox(0.24, 0.026, 0.3, getSharedStdMat("logbook", { color: "#1e3a8a", roughness: 0.7 }), 0.22, 0.825, -0.04)
  );
  guardDesk.add(sBox(0.21, 0.022, 0.27, matStackWhite, 0.22, 0.84, -0.04));
  const flashlight = sMesh(sCylGeo(0.022, 0.018, 0.16, 8), matAnodizedBlack, 0.26, 0.83, 0.16);
  flashlight.rotation.z = Math.PI / 2;
  flashlight.rotation.y = 0.3;
  guardDesk.add(flashlight);
  group.add(guardDesk);

  const sneakPoint = { x: entranceX, z: maxZ - 1.2 };

  // Merge all remaining repeated static opaque meshes (slats, plants, glass frames, lounge, etc.)
  batchStaticGroup(group, skipStaticBatch);

  scene.add(group);

  return {
    group,
    positions: {
      bounds: {
        minX,
        maxX,
        minZ,
        maxZ,
        width: officeW,
        depth: officeD,
        centerX: 0,
        centerZ: 0,
        maxCameraDist: Math.max(48, Math.hypot(officeW, officeD) * 1.15),
      },
      workDivX,
      dormDivX,
      entranceMinZ,
      bossDivZ,
      doorBossToWork,
      doorBossToLounge,
      doorWorkToBoss,
      doorLoungeToWork,
      doorWorkToLounge,
      doorWorkToDorm,
      doorDormToWork,
      doorWorkToRestroom,
      doorRestroomToWork,
      bossHome,
      bossFront,
      secretaryBossPickup,
      secretaryHome,
      baristaHome,
      baristaPickup,
      baristaTeasePoint,
      loungeGuests,
      cafeOrder,
      cafeHandoff,
      cafeSupplies,
      restroom,
      guardHome,
      sneakPoint,
      workAisleZ: minZ + 6.45,
      workLeftAisleX: workDivX + 1.25,
      loungeAisleX,
      desks,
      deskStacks,
      deskDevices,
      beds,
      plants,
      windows,
    },
  };
}
