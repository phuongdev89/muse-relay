import * as THREE from "three";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";

export type ChibiState =
  | "idle"
  | "work"
  | "sit"
  | "sleep"
  | "present"
  | "cheer"
  | "sad"
  | "stand"
  | "assign"
  | "thinking"
  | "receive";

export type ChibiAccessoryKind = "tray" | "teacup" | "coffee" | "snack" | "waterCup";

export interface ChibiConfig {
  id: string;
  name: string;
  x: number;
  z: number;
  rot?: number;
  color?: string;
  hair?: string;
  head?: "short" | "ponytail" | "cap";
  female?: boolean;
  glasses?: boolean;
  doc?: boolean;
  quota?: number;
  state?: ChibiState;
  accessories?: ChibiAccessoryKind[];
}

export interface ChibiActor {
  id: string;
  name: string;
  root: THREE.Group;
  bodyGroup: THREE.Group;
  headGroup: THREE.Group;
  torsoGroup: THREE.Group;
  armL: THREE.Group;
  armR: THREE.Group;
  forearmL: THREE.Group;
  forearmR: THREE.Group;
  legL: THREE.Group;
  legR: THREE.Group;
  shinL: THREE.Group;
  shinR: THREE.Group;
  docMesh: THREE.Mesh;
  accessories: Partial<Record<ChibiAccessoryKind, THREE.Object3D>>;
  tag: HTMLDivElement;
  zzzEl: HTMLElement;
  bubbleEl: HTMLDivElement;
  nameEl: HTMLDivElement;
  fillEl?: HTMLDivElement;
  tx: number;
  ty: number;
  tz: number;
  tRot: number;
  state: ChibiState;
}

type CharacterRole = "director" | "secretary" | "guard" | "barista" | "guest" | "staff";

const SKIN_PALETTE = ["#fce0cc", "#f8d4bc", "#fde6d5", "#f3c6a8", "#fae0ce", "#ecc0a1"];
const IRIS_PALETTE = ["#3b82f6", "#b45309", "#10b981", "#7c3aed", "#db2777", "#6d4c3d"];
const SLACKS_PALETTE = ["#1e293b", "#334155", "#27272a", "#3f3f46", "#44403c", "#1f2937"];

// Chibi head ellipsoid radii: SphereGeometry(0.39) scaled (1.06, 0.97, 0.98) centered at (0, 0.38, 0)
const HEAD_CENTER_Y = 0.38;
const HEAD_RX = 0.39 * 1.06;
const HEAD_RY = 0.39 * 0.97;
const HEAD_RZ = 0.39 * 0.98;

const noopDispose = (): void => {};

function markSharedGeo<T extends THREE.BufferGeometry>(geo: T): T {
  geo.userData.shared = true;
  geo.userData.sharedGeo = true;
  geo.dispose = noopDispose;
  return geo;
}

function markSharedMat<T extends THREE.Material>(mat: T): T {
  mat.userData.shared = true;
  mat.userData.sharedMat = true;
  mat.dispose = noopDispose;
  return mat;
}

function markSharedTex<T extends THREE.Texture>(tex: T): T {
  tex.userData.shared = true;
  tex.dispose = noopDispose;
  return tex;
}

function hashString(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function detectRole(id: string): CharacterRole {
  if (id === "__director__") return "director";
  if (id === "__secretary__") return "secretary";
  if (id === "__guard__") return "guard";
  if (id === "__barista__") return "barista";
  if (id.startsWith("__guest__")) return "guest";
  return "staff";
}

function tailorColor(hex: string, mixHex: string, mixRatio: number): string {
  const base = new THREE.Color(hex);
  const target = new THREE.Color(mixHex);
  base.lerp(target, mixRatio);
  return `#${base.getHexString()}`;
}

interface GeoPart {
  geo: THREE.BufferGeometry;
  pos?: [number, number, number];
  rot?: [number, number, number];
  scale?: [number, number, number];
}

function ensureCompatibleGeo(src: THREE.BufferGeometry): THREE.BufferGeometry {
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
  // Strip extra attributes (like tangent or color) so mergeGeometries never mismatches
  for (const key of Object.keys(g.attributes)) {
    if (key !== "position" && key !== "normal" && key !== "uv") {
      g.deleteAttribute(key);
    }
  }
  return g;
}

function bakeMergedGeo(parts: GeoPart[], disposeInputs = true): THREE.BufferGeometry {
  const mat4 = new THREE.Matrix4();
  const posV = new THREE.Vector3();
  const quat = new THREE.Quaternion();
  const euler = new THREE.Euler();
  const sclV = new THREE.Vector3();

  const prepared = parts.map((p) => {
    const g = ensureCompatibleGeo(p.geo);
    posV.set(p.pos?.[0] ?? 0, p.pos?.[1] ?? 0, p.pos?.[2] ?? 0);
    euler.set(p.rot?.[0] ?? 0, p.rot?.[1] ?? 0, p.rot?.[2] ?? 0);
    quat.setFromEuler(euler);
    sclV.set(p.scale?.[0] ?? 1, p.scale?.[1] ?? 1, p.scale?.[2] ?? 1);
    mat4.compose(posV, quat, sclV);
    g.applyMatrix4(mat4);
    if (disposeInputs && !p.geo.userData?.shared) {
      p.geo.dispose();
    }
    return g;
  });

  const merged = mergeGeometries(prepared, false);
  prepared.forEach((g) => g.dispose());
  return markSharedGeo(merged);
}

function makeSplineLathe(
  controlPts: Array<[number, number]>,
  curveSamples = 18,
  radialSegments = 24,
  scaleX = 1,
  scaleZ = 1,
): THREE.BufferGeometry {
  // Points MUST proceed from bottom (min Y) to top (max Y) for outward FrontSide normals
  const vecs = controlPts.map(([r, y]) => new THREE.Vector2(r, y));
  const curve = new THREE.SplineCurve(vecs);
  const sampled = curve.getPoints(curveSamples).map((pt) => new THREE.Vector2(Math.max(0, pt.x), pt.y));
  const first = controlPts[0]!;
  const last = controlPts[controlPts.length - 1]!;
  if (first[0] === 0) sampled[0] = new THREE.Vector2(0, first[1]);
  if (last[0] === 0) sampled[sampled.length - 1] = new THREE.Vector2(0, last[1]);

  const geo = new THREE.LatheGeometry(sampled, radialSegments);
  if (scaleX !== 1 || scaleZ !== 1) {
    const m = new THREE.Matrix4().makeScale(scaleX, 1, scaleZ);
    geo.applyMatrix4(m);
  }
  geo.computeVertexNormals();
  return geo;
}

/**
 * Projects a flat XY 2D geometry (centered near origin) seamlessly onto the front surface
 * of the plush Chibi Head ellipsoid, preserving smooth outward normals and original UVs.
 */
function projectOntoHeadEllipsoid(
  flatGeo: THREE.BufferGeometry,
  cx: number,
  cy: number,
  sx: number,
  sy: number,
  radialOffset: number,
  tiltZ = 0,
): THREE.BufferGeometry {
  const g = ensureCompatibleGeo(flatGeo);
  flatGeo.dispose();

  const pos = g.attributes.position;
  const norm = g.attributes.normal;
  const cosT = Math.cos(tiltZ);
  const sinT = Math.sin(tiltZ);

  for (let i = 0; i < pos.count; i++) {
    const lx = pos.getX(i) * sx;
    const ly = pos.getY(i) * sy;
    const rx = lx * cosT - ly * sinT + cx;
    const ry = lx * sinT + ly * cosT + cy;

    const u = rx / HEAD_RX;
    const v = (ry - HEAD_CENTER_Y) / HEAD_RY;
    const wSq = Math.max(0.04, 1 - u * u - v * v);
    const rz = HEAD_RZ * Math.sqrt(wSq);

    let nx = rx / (HEAD_RX * HEAD_RX);
    let ny = (ry - HEAD_CENTER_Y) / (HEAD_RY * HEAD_RY);
    let nz = rz / (HEAD_RZ * HEAD_RZ);
    const nLen = Math.hypot(nx, ny, nz) || 1;
    nx /= nLen;
    ny /= nLen;
    nz /= nLen;

    pos.setXYZ(i, rx + nx * radialOffset, ry + ny * radialOffset, rz + nz * radialOffset);
    norm.setXYZ(i, nx, ny, nz);
  }

  pos.needsUpdate = true;
  norm.needsUpdate = true;
  return g;
}

function makeHeadOvalPatch(
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  radialOffset: number,
  tiltZ = 0,
  segments = 22,
): THREE.BufferGeometry {
  return projectOntoHeadEllipsoid(
    new THREE.CircleGeometry(1, segments),
    cx,
    cy,
    rx,
    ry,
    radialOffset,
    tiltZ,
  );
}

function makeHeadArcRibbon(
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  thickness: number,
  thetaStart: number,
  thetaLength: number,
  radialOffset: number,
  tiltZ = 0,
  segments = 16,
): THREE.BufferGeometry {
  const innerR = Math.max(0.15, 1 - thickness);
  const ring = new THREE.RingGeometry(innerR, 1, segments, 1, thetaStart, thetaLength);
  return projectOntoHeadEllipsoid(ring, cx, cy, rx, ry, radialOffset, tiltZ);
}

function makeRoundedBoardGeo(w: number, d: number, thickness: number, radius: number): THREE.BufferGeometry {
  const hw = w / 2;
  const hd = d / 2;
  const r = Math.min(radius, hw * 0.48, hd * 0.48);
  const shape = new THREE.Shape();
  shape.moveTo(-hw + r, -hd);
  shape.lineTo(hw - r, -hd);
  shape.quadraticCurveTo(hw, -hd, hw, -hd + r);
  shape.lineTo(hw, hd - r);
  shape.quadraticCurveTo(hw, hd, hw - r, hd);
  shape.lineTo(-hw + r, hd);
  shape.quadraticCurveTo(-hw, hd, -hw, hd - r);
  shape.lineTo(-hw, -hd + r);
  shape.quadraticCurveTo(-hw, -hd, -hw + r, -hd);

  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: thickness,
    bevelEnabled: true,
    bevelThickness: 0.004,
    bevelSize: 0.004,
    bevelSegments: 3,
    curveSegments: 8,
  });
  geo.center();
  geo.rotateX(-Math.PI / 2);
  geo.computeVertexNormals();
  return markSharedGeo(geo);
}

// ============================================================================
// Module-Level Shared Procedural Textures (Created Once Globally)
// ============================================================================

interface SharedTextures {
  contactShadow: THREE.CanvasTexture;
  cheekBlush: THREE.CanvasTexture;
  docSheet: THREE.CanvasTexture;
  coffeeCup: THREE.CanvasTexture;
  snackBag: THREE.CanvasTexture;
}

let cachedTextures: SharedTextures | null = null;

function getSharedTextures(): SharedTextures {
  if (cachedTextures) return cachedTextures;

  // 1. Soft radial contact shadow under feet
  const cShadow = document.createElement("canvas");
  cShadow.width = 64;
  cShadow.height = 64;
  const sCtx = cShadow.getContext("2d")!;
  const sGrad = sCtx.createRadialGradient(32, 32, 3, 32, 32, 30);
  sGrad.addColorStop(0, "rgba(10, 15, 30, 0.52)");
  sGrad.addColorStop(0.5, "rgba(10, 15, 30, 0.24)");
  sGrad.addColorStop(0.82, "rgba(10, 15, 30, 0.06)");
  sGrad.addColorStop(1, "rgba(10, 15, 30, 0)");
  sCtx.fillStyle = sGrad;
  sCtx.fillRect(0, 0, 64, 64);
  const contactShadow = markSharedTex(new THREE.CanvasTexture(cShadow));
  contactShadow.colorSpace = THREE.SRGBColorSpace;

  // 2. Soft airbrushed rosy cheek glow (radial alpha -> zero hard edge)
  const cBlush = document.createElement("canvas");
  cBlush.width = 64;
  cBlush.height = 64;
  const bCtx = cBlush.getContext("2d")!;
  const bGrad = bCtx.createRadialGradient(32, 32, 2, 32, 32, 29);
  bGrad.addColorStop(0, "rgba(255, 118, 148, 0.72)");
  bGrad.addColorStop(0.45, "rgba(255, 132, 160, 0.38)");
  bGrad.addColorStop(0.78, "rgba(255, 148, 172, 0.10)");
  bGrad.addColorStop(1, "rgba(255, 148, 172, 0)");
  bCtx.fillStyle = bGrad;
  bCtx.fillRect(0, 0, 64, 64);
  const cheekBlush = markSharedTex(new THREE.CanvasTexture(cBlush));
  cheekBlush.colorSpace = THREE.SRGBColorSpace;

  // 3. Cute chibi printed report page
  const cDoc = document.createElement("canvas");
  cDoc.width = 96;
  cDoc.height = 128;
  const dCtx = cDoc.getContext("2d")!;
  dCtx.fillStyle = "#ffffff";
  dCtx.fillRect(0, 0, 96, 128);
  dCtx.fillStyle = "#3b82f6";
  dCtx.fillRect(10, 10, 76, 9);
  dCtx.fillStyle = "#94a3b8";
  for (let y = 28; y <= 76; y += 10) {
    dCtx.fillRect(10, y, y % 20 === 0 ? 64 : 74, 4);
  }
  dCtx.fillStyle = "#22c55e";
  dCtx.fillRect(12, 92, 12, 22);
  dCtx.fillStyle = "#f59e0b";
  dCtx.fillRect(28, 86, 12, 28);
  dCtx.fillStyle = "#6366f1";
  dCtx.fillRect(44, 96, 12, 18);
  dCtx.strokeStyle = "#ef4444";
  dCtx.lineWidth = 3;
  dCtx.beginPath();
  dCtx.arc(73, 102, 10, 0, Math.PI * 2);
  dCtx.stroke();
  const docSheet = markSharedTex(new THREE.CanvasTexture(cDoc));
  docSheet.colorSpace = THREE.SRGBColorSpace;

  // 4. Craft cafe cup with warm kraft sleeve & green emblem
  const cCup = document.createElement("canvas");
  cCup.width = 64;
  cCup.height = 64;
  const cCtx = cCup.getContext("2d")!;
  cCtx.fillStyle = "#faf6f0";
  cCtx.fillRect(0, 0, 64, 64);
  cCtx.fillStyle = "#b4732a";
  cCtx.fillRect(0, 18, 64, 28);
  cCtx.fillStyle = "#925618";
  for (let x = 0; x < 64; x += 4) cCtx.fillRect(x, 18, 1.5, 28);
  cCtx.fillStyle = "#15803d";
  cCtx.beginPath();
  cCtx.arc(32, 32, 9, 0, Math.PI * 2);
  cCtx.fill();
  cCtx.fillStyle = "#faf6f0";
  cCtx.beginPath();
  cCtx.arc(32, 32, 4, 0, Math.PI * 2);
  cCtx.fill();
  const coffeeCup = markSharedTex(new THREE.CanvasTexture(cCup));
  coffeeCup.colorSpace = THREE.SRGBColorSpace;

  // 5. Cute crisp snack pouch
  const cSnack = document.createElement("canvas");
  cSnack.width = 64;
  cSnack.height = 96;
  const kCtx = cSnack.getContext("2d")!;
  kCtx.fillStyle = "#ef4444";
  kCtx.fillRect(0, 0, 64, 96);
  kCtx.fillStyle = "#facc15";
  kCtx.fillRect(0, 22, 64, 20);
  kCtx.fillStyle = "#fde047";
  kCtx.beginPath();
  kCtx.ellipse(32, 64, 15, 11, -0.2, 0, Math.PI * 2);
  kCtx.fill();
  const snackBag = markSharedTex(new THREE.CanvasTexture(cSnack));
  snackBag.colorSpace = THREE.SRGBColorSpace;

  cachedTextures = { contactShadow, cheekBlush, docSheet, coffeeCup, snackBag };
  return cachedTextures;
}

// ============================================================================
// Module-Level Shared Materials Cache
// ============================================================================

const stdMatCache = new Map<string, THREE.MeshStandardMaterial>();

function getStdMat(
  hex: string,
  roughness = 0.62,
  metalness = 0.03,
  emissiveHex?: string,
  emissiveIntensity = 0,
): THREE.MeshStandardMaterial {
  const normHex = `#${new THREE.Color(hex).getHexString()}`;
  const key = `${normHex}|${roughness.toFixed(2)}|${metalness.toFixed(2)}|${emissiveHex ?? ""}|${emissiveIntensity.toFixed(2)}`;
  let mat = stdMatCache.get(key);
  if (!mat) {
    mat = markSharedMat(
      new THREE.MeshStandardMaterial({
        color: normHex,
        roughness,
        metalness,
        ...(emissiveHex
          ? { emissive: new THREE.Color(emissiveHex), emissiveIntensity }
          : {}),
      }),
    );
    stdMatCache.set(key, mat);
  }
  return mat;
}

interface StaticMats {
  eyeDark: THREE.MeshStandardMaterial;
  eyeGlint: THREE.MeshBasicMaterial;
  cheekBlush: THREE.MeshBasicMaterial;
  gold: THREE.MeshStandardMaterial;
  silver: THREE.MeshStandardMaterial;
  darkLeather: THREE.MeshStandardMaterial;
  whiteShirt: THREE.MeshStandardMaterial;
  creamBlouse: THREE.MeshStandardMaterial;
  silkTie: THREE.MeshStandardMaterial;
  porcelain: THREE.MeshStandardMaterial;
  teaAmber: THREE.MeshStandardMaterial;
  walnut: THREE.MeshStandardMaterial;
  cakeSponge: THREE.MeshStandardMaterial;
  berryRed: THREE.MeshStandardMaterial;
  coffeeCup: THREE.MeshStandardMaterial;
  coffeeLid: THREE.MeshStandardMaterial;
  snackBag: THREE.MeshStandardMaterial;
  waterLiquid: THREE.MeshStandardMaterial;
  clearTumbler: THREE.MeshStandardMaterial;
  docSheet: THREE.MeshStandardMaterial;
  glassesLens: THREE.MeshStandardMaterial;
}

let cachedStaticMats: StaticMats | null = null;

function getStaticMats(): StaticMats {
  if (cachedStaticMats) return cachedStaticMats;
  const tex = getSharedTextures();

  cachedStaticMats = {
    eyeDark: markSharedMat(
      new THREE.MeshStandardMaterial({
        color: "#121521",
        roughness: 0.12,
        metalness: 0.04,
        polygonOffset: true,
        polygonOffsetFactor: -1,
        polygonOffsetUnits: -1,
      }),
    ),
    eyeGlint: markSharedMat(
      new THREE.MeshBasicMaterial({
        color: "#ffffff",
        polygonOffset: true,
        polygonOffsetFactor: -2,
        polygonOffsetUnits: -2,
      }),
    ),
    cheekBlush: markSharedMat(
      new THREE.MeshBasicMaterial({
        map: tex.cheekBlush,
        transparent: true,
        opacity: 0.62,
        depthWrite: false,
        polygonOffset: true,
        polygonOffsetFactor: -1,
        polygonOffsetUnits: -1,
      }),
    ),
    gold: getStdMat("#eab308", 0.24, 0.82),
    silver: getStdMat("#cbd5e1", 0.22, 0.84),
    darkLeather: getStdMat("#18181b", 0.34, 0.08),
    whiteShirt: getStdMat("#f8fafc", 0.52, 0.02),
    creamBlouse: getStdMat("#fffbeb", 0.48, 0.02),
    silkTie: getStdMat("#be123c", 0.32, 0.06),
    porcelain: getStdMat("#f8fafc", 0.18, 0.04),
    teaAmber: getStdMat("#b45309", 0.12, 0.05),
    walnut: getStdMat("#6b3e20", 0.42, 0.04),
    cakeSponge: getStdMat("#fde68a", 0.62, 0.02),
    berryRed: getStdMat("#e11d48", 0.26, 0.04),
    coffeeCup: markSharedMat(
      new THREE.MeshStandardMaterial({ map: tex.coffeeCup, roughness: 0.62, metalness: 0.02 }),
    ),
    coffeeLid: getStdMat("#18181b", 0.32, 0.08),
    snackBag: markSharedMat(
      new THREE.MeshStandardMaterial({ map: tex.snackBag, roughness: 0.34, metalness: 0.14 }),
    ),
    waterLiquid: markSharedMat(
      new THREE.MeshStandardMaterial({
        color: "#7dd3fc",
        transparent: true,
        opacity: 0.68,
        roughness: 0.08,
      }),
    ),
    clearTumbler: markSharedMat(
      new THREE.MeshStandardMaterial({
        color: "#e0f2fe",
        transparent: true,
        opacity: 0.36,
        roughness: 0.08,
        metalness: 0.05,
        depthWrite: false,
      }),
    ),
    docSheet: markSharedMat(
      new THREE.MeshStandardMaterial({ map: tex.docSheet, roughness: 0.58, metalness: 0.01 }),
    ),
    glassesLens: markSharedMat(
      new THREE.MeshStandardMaterial({
        color: "#e0f2fe",
        transparent: true,
        opacity: 0.24,
        roughness: 0.08,
        metalness: 0.12,
        depthWrite: false,
      }),
    ),
  };
  return cachedStaticMats;
}

// ============================================================================
// Module-Level Sculpted Chibi Geometries Singleton
// ============================================================================

interface SharedGeos {
  shadowPlane: THREE.BufferGeometry;
  upperLeg: THREE.BufferGeometry;
  lowerLeg: THREE.BufferGeometry;
  shoeUpper: THREE.BufferGeometry;
  shoeUpperStrap: THREE.BufferGeometry;
  shoeSole: THREE.BufferGeometry;
  hipBowl: THREE.BufferGeometry;
  flaredSkirt: THREE.BufferGeometry;
  torso: THREE.BufferGeometry;
  upperArmL: THREE.BufferGeometry;
  upperArmR: THREE.BufferGeometry;
  lowerArm: THREE.BufferGeometry;
  handL: THREE.BufferGeometry;
  handR: THREE.BufferGeometry;
  // Outfit accents
  directorShirt: THREE.BufferGeometry;
  directorTie: THREE.BufferGeometry;
  directorLapels: THREE.BufferGeometry;
  secretaryBlouse: THREE.BufferGeometry;
  secretaryGold: THREE.BufferGeometry;
  guardBelt: THREE.BufferGeometry;
  guardGold: THREE.BufferGeometry;
  baristaApron: THREE.BufferGeometry;
  baristaCollarPin: THREE.BufferGeometry;
  guestShirt: THREE.BufferGeometry;
  guestButtons: THREE.BufferGeometry;
  staffCollar: THREE.BufferGeometry;
  staffLanyard: THREE.BufferGeometry;
  staffBadge: THREE.BufferGeometry;
  // Head, face & sculpted hair
  head: THREE.BufferGeometry;
  earsNeckNose: THREE.BufferGeometry;
  earrings: THREE.BufferGeometry;
  eyeBase: THREE.BufferGeometry;
  eyeIris: THREE.BufferGeometry;
  eyeCatchlights: THREE.BufferGeometry;
  lashBrowMale: THREE.BufferGeometry;
  lashBrowFemale: THREE.BufferGeometry;
  cheekBlush: THREE.BufferGeometry;
  glassesFrame: THREE.BufferGeometry;
  glassesLens: THREE.BufferGeometry;
  hairExec: THREE.BufferGeometry;
  hairFluffy: THREE.BufferGeometry;
  hairBob: THREE.BufferGeometry;
  hairParted: THREE.BufferGeometry;
  hairPonytailHigh: THREE.BufferGeometry;
  hairPonytailMid: THREE.BufferGeometry;
  scrunchyHigh: THREE.BufferGeometry;
  scrunchyMid: THREE.BufferGeometry;
  hairUnderCap: THREE.BufferGeometry;
  capCrown: THREE.BufferGeometry;
  capVisor: THREE.BufferGeometry;
  capGold: THREE.BufferGeometry;
  // Chibi props
  docFolder: THREE.BufferGeometry;
  docSheet: THREE.BufferGeometry;
  docClip: THREE.BufferGeometry;
  trayWood: THREE.BufferGeometry;
  trayPorcelain: THREE.BufferGeometry;
  trayCake: THREE.BufferGeometry;
  trayAccents: THREE.BufferGeometry;
  teacupPorcelain: THREE.BufferGeometry;
  teacupLiquid: THREE.BufferGeometry;
  coffeeCup: THREE.BufferGeometry;
  coffeeLid: THREE.BufferGeometry;
  snackPouch: THREE.BufferGeometry;
  snackFoil: THREE.BufferGeometry;
  waterLiquid: THREE.BufferGeometry;
  waterTumbler: THREE.BufferGeometry;
}

let cachedGeos: SharedGeos | null = null;

function buildBaseHairShellParts(): GeoPart[] {
  return [
    // Plush rounded outer hair dome enveloping top, temples, and back of head
    {
      geo: new THREE.SphereGeometry(0.412, 26, 20, 0, Math.PI * 2, 0, Math.PI * 0.68),
      pos: [0, 0.398, -0.018],
      scale: [1.075, 0.995, 1.02],
    },
    // Soft rounded nape cushion at back of skull
    {
      geo: new THREE.SphereGeometry(0.35, 20, 14),
      pos: [0, 0.285, -0.095],
      scale: [1.04, 0.86, 0.95],
    },
  ];
}

function getGeos(): SharedGeos {
  if (cachedGeos) return cachedGeos;

  const shadowPlane = markSharedGeo(new THREE.PlaneGeometry(0.68, 0.68));

  // ---- Limbs & Plump Vinyl Shoes ----
  // legL/R at (±0.135, 0.38, 0) -> shin at (0, -0.20, 0) -> sole bottom at y = -0.180 => exact 0.000 floor!
  const upperLeg = bakeMergedGeo([
    { geo: new THREE.CapsuleGeometry(0.068, 0.085, 6, 14), pos: [0, -0.1, 0] },
  ]);
  const lowerLeg = bakeMergedGeo([
    { geo: new THREE.CapsuleGeometry(0.058, 0.065, 6, 14), pos: [0, -0.062, 0] },
  ]);

  // Adorable rounded Nendoroid / Animal Crossing chibi shoe
  const shoeUpper = bakeMergedGeo([
    {
      geo: new THREE.SphereGeometry(0.074, 16, 12),
      pos: [0, -0.122, 0.026],
      scale: [1.02, 0.72, 1.38],
    },
    {
      geo: new THREE.CylinderGeometry(0.058, 0.066, 0.036, 14),
      pos: [0, -0.102, 0.004],
    },
  ]);
  const shoeUpperStrap = bakeMergedGeo([
    {
      geo: new THREE.SphereGeometry(0.072, 16, 12),
      pos: [0, -0.124, 0.026],
      scale: [0.98, 0.68, 1.38],
    },
    {
      geo: new THREE.TorusGeometry(0.054, 0.009, 8, 14, Math.PI),
      pos: [0, -0.108, 0.018],
      rot: [0.25, 0, 0],
    },
  ]);
  // Sole height = 0.022 centered at y = -0.169 => bottom at -0.169 - 0.011 = -0.180 (exact floor!)
  const shoeSole = bakeMergedGeo([
    {
      geo: new THREE.CylinderGeometry(0.076, 0.078, 0.022, 16),
      pos: [0, -0.169, 0.026],
      scale: [1.02, 1.0, 1.38],
    },
  ]);

  // ---- Plump Chibi Torso & Skirt (`torsoGroup` pivoted at y = 0.38) ----
  const hipBowl = markSharedGeo(
    makeSplineLathe(
      [
        [0.0, -0.072],
        [0.16, -0.068],
        [0.245, -0.032],
        [0.264, 0.04],
        [0.258, 0.11],
        [0.0, 0.115],
      ],
      10,
      20,
      1.06,
      0.84,
    ),
  );

  // Flared A-line bell skirt around y_body = 0.33..0.54 (y_local = -0.05..0.165)
  const flaredSkirt = markSharedGeo(
    makeSplineLathe(
      [
        [0.0, -0.045],
        [0.315, -0.045],
        [0.338, -0.022],
        [0.312, 0.045],
        [0.278, 0.115],
        [0.255, 0.165],
        [0.0, 0.168],
      ],
      12,
      20,
      1.06,
      0.95,
    ),
  );

  // Plump pear/bean chibi upper garment from y_local = 0.08 to 0.525 (y_body = 0.46..0.905)
  const torso = markSharedGeo(
    makeSplineLathe(
      [
        [0.0, 0.078],
        [0.268, 0.082],
        [0.28, 0.125],
        [0.278, 0.22],
        [0.27, 0.34],
        [0.256, 0.44],
        [0.205, 0.495],
        [0.12, 0.522],
        [0.0, 0.525],
      ],
      14,
      20,
      1.08,
      0.86,
    ),
  );

  // ---- Arms & Cute Chibi Mitten-Hands (`armL/R` at (±0.30, 0.46, 0)) ----
  const upperArmL = bakeMergedGeo([
    {
      geo: new THREE.CapsuleGeometry(0.068, 0.082, 6, 12),
      pos: [0.016, -0.074, 0],
      rot: [0, 0, -0.08],
    },
  ]);
  const upperArmR = bakeMergedGeo([
    {
      geo: new THREE.CapsuleGeometry(0.068, 0.082, 6, 12),
      pos: [-0.016, -0.074, 0],
      rot: [0, 0, 0.08],
    },
  ]);
  const lowerArm = bakeMergedGeo([
    { geo: new THREE.CapsuleGeometry(0.058, 0.064, 6, 12), pos: [0, -0.06, 0] },
  ]);

  // Smooth spherical chibi hand + cute inward-forward thumb nub at (0, -0.15, 0.015)
  const handL = bakeMergedGeo([
    {
      geo: new THREE.SphereGeometry(0.056, 14, 10),
      pos: [0, -0.148, 0.014],
      scale: [0.94, 1.04, 0.96],
    },
    {
      geo: new THREE.SphereGeometry(0.024, 8, 8),
      pos: [0.038, -0.134, 0.042],
      rot: [0.35, 0, -0.35],
      scale: [0.88, 1.28, 0.9],
    },
  ]);
  const handR = bakeMergedGeo([
    {
      geo: new THREE.SphereGeometry(0.056, 14, 10),
      pos: [0, -0.148, 0.014],
      scale: [0.94, 1.04, 0.96],
    },
    {
      geo: new THREE.SphereGeometry(0.024, 8, 8),
      pos: [-0.038, -0.134, 0.042],
      rot: [0.35, 0, 0.35],
      scale: [0.88, 1.28, 0.9],
    },
  ]);

  // ---- Smooth Curved Role Outfit Accents (Zero Boxy Edges!) ----
  const directorShirt = bakeMergedGeo([
    // Crisp white V-shirt chest insert
    {
      geo: new THREE.SphereGeometry(0.11, 14, 10),
      pos: [0, 0.41, 0.145],
      scale: [0.82, 1.15, 0.68],
    },
    // Left & right rounded spread collar petals
    {
      geo: new THREE.SphereGeometry(0.048, 10, 8),
      pos: [-0.052, 0.495, 0.142],
      rot: [0.25, -0.2, -0.45],
      scale: [1.15, 0.55, 0.55],
    },
    {
      geo: new THREE.SphereGeometry(0.048, 10, 8),
      pos: [0.052, 0.495, 0.142],
      rot: [0.25, 0.2, 0.45],
      scale: [1.15, 0.55, 0.55],
    },
    // Cute white pocket square puff on left chest
    {
      geo: new THREE.SphereGeometry(0.024, 10, 8),
      pos: [0.112, 0.375, 0.214],
      rot: [0, 0, -0.2],
      scale: [1.1, 0.85, 0.45],
    },
  ]);

  const directorTie = bakeMergedGeo([
    // Plump silk knot
    {
      geo: new THREE.SphereGeometry(0.026, 10, 8),
      pos: [0, 0.462, 0.192],
      scale: [1.05, 0.95, 0.72],
    },
    // Smooth rounded teardrop tie blade hugging chibi chest
    {
      geo: new THREE.CapsuleGeometry(0.024, 0.16, 6, 10),
      pos: [0, 0.34, 0.228],
      rot: [0.11, 0, 0],
      scale: [1.08, 1.0, 0.42],
    },
  ]);

  const directorLapels = bakeMergedGeo([
    {
      geo: new THREE.CapsuleGeometry(0.024, 0.2, 6, 10),
      pos: [-0.072, 0.365, 0.208],
      rot: [0.16, -0.15, 0.28],
      scale: [1.15, 1.0, 0.45],
    },
    {
      geo: new THREE.CapsuleGeometry(0.024, 0.2, 6, 10),
      pos: [0.072, 0.365, 0.208],
      rot: [0.16, 0.15, -0.28],
      scale: [1.15, 1.0, 0.45],
    },
  ]);

  const secretaryBlouse = bakeMergedGeo([
    // Cream silk blouse front insert
    {
      geo: new THREE.SphereGeometry(0.115, 14, 10),
      pos: [0, 0.395, 0.148],
      scale: [0.84, 1.18, 0.7],
    },
    // Cute Peter Pan rounded collar petals
    {
      geo: new THREE.SphereGeometry(0.054, 10, 8),
      pos: [-0.056, 0.492, 0.138],
      rot: [0.28, -0.22, -0.35],
      scale: [1.18, 0.52, 0.62],
    },
    {
      geo: new THREE.SphereGeometry(0.054, 10, 8),
      pos: [0.056, 0.492, 0.138],
      rot: [0.28, 0.22, 0.35],
      scale: [1.18, 0.52, 0.62],
    },
  ]);

  const secretaryGold = bakeMergedGeo([
    // Cute plump gold bow/ribbon + pendant at throat + 2 blazer buttons
    {
      geo: new THREE.SphereGeometry(0.018, 8, 8),
      pos: [0, 0.456, 0.195],
      scale: [1.0, 0.9, 0.7],
    },
    {
      geo: new THREE.SphereGeometry(0.028, 8, 8),
      pos: [-0.032, 0.458, 0.19],
      rot: [0, 0.2, 0.25],
      scale: [1.15, 0.72, 0.5],
    },
    {
      geo: new THREE.SphereGeometry(0.028, 8, 8),
      pos: [0.032, 0.458, 0.19],
      rot: [0, -0.2, -0.25],
      scale: [1.15, 0.72, 0.5],
    },
    {
      geo: new THREE.SphereGeometry(0.013, 8, 8),
      pos: [0, 0.25, 0.24],
      scale: [1.0, 1.0, 0.55],
    },
    {
      geo: new THREE.SphereGeometry(0.013, 8, 8),
      pos: [0, 0.17, 0.242],
      scale: [1.0, 1.0, 0.55],
    },
  ]);

  const guardBelt = bakeMergedGeo([
    {
      geo: new THREE.TorusGeometry(0.266, 0.022, 8, 20),
      pos: [0, 0.115, 0],
      rot: [Math.PI / 2, 0, 0],
      scale: [1.08, 0.87, 1.0],
    },
  ]);

  const guardGold = bakeMergedGeo([
    // Gold officer hexagonal shield badge on chest
    {
      geo: new THREE.CylinderGeometry(0.034, 0.026, 0.012, 6),
      pos: [0.096, 0.375, 0.218],
      rot: [Math.PI / 2 - 0.12, 0.26, 0],
    },
    // Rounded brass belt buckle
    {
      geo: new THREE.SphereGeometry(0.032, 10, 8),
      pos: [0, 0.115, 0.244],
      scale: [1.25, 0.92, 0.42],
    },
    // 3 shiny gold uniform buttons + shoulder epaulet studs
    { geo: new THREE.SphereGeometry(0.012, 8, 8), pos: [0, 0.41, 0.228], scale: [1, 1, 0.6] },
    { geo: new THREE.SphereGeometry(0.012, 8, 8), pos: [0, 0.32, 0.238], scale: [1, 1, 0.6] },
    { geo: new THREE.SphereGeometry(0.012, 8, 8), pos: [0, 0.23, 0.242], scale: [1, 1, 0.6] },
    { geo: new THREE.SphereGeometry(0.014, 8, 8), pos: [-0.21, 0.485, 0], scale: [1, 0.65, 1] },
    { geo: new THREE.SphereGeometry(0.014, 8, 8), pos: [0.21, 0.485, 0], scale: [1, 0.65, 1] },
  ]);

  // Barista smooth wrap-around cafe apron (CylinderGeometry arc + rounded bib + front pocket + neck loop)
  const baristaApron = bakeMergedGeo([
    {
      geo: new THREE.CylinderGeometry(0.278, 0.292, 0.23, 20, 1, false, -Math.PI * 0.62, Math.PI * 1.24),
      pos: [0, 0.145, 0.004],
      scale: [1.08, 1.0, 0.88],
    },
    {
      geo: new THREE.CylinderGeometry(0.258, 0.276, 0.17, 16, 1, false, -Math.PI * 0.26, Math.PI * 0.52),
      pos: [0, 0.335, 0.006],
      scale: [1.08, 1.0, 0.88],
    },
    {
      geo: new THREE.CylinderGeometry(0.288, 0.294, 0.1, 14, 1, false, -Math.PI * 0.22, Math.PI * 0.44),
      pos: [0, 0.165, 0.01],
      scale: [1.08, 1.0, 0.89],
    },
    {
      geo: new THREE.TorusGeometry(0.135, 0.012, 8, 16, Math.PI * 1.15),
      pos: [0, 0.465, 0.06],
      rot: [0.95, 0, Math.PI * 0.92],
    },
  ]);

  const baristaCollarPin = bakeMergedGeo([
    {
      geo: new THREE.SphereGeometry(0.022, 8, 8),
      pos: [0.068, 0.37, 0.236],
      rot: [0, 0.2, 0.3],
      scale: [0.85, 1.15, 0.45],
    },
  ]);

  const guestShirt = bakeMergedGeo([
    {
      geo: new THREE.SphereGeometry(0.11, 12, 10),
      pos: [0, 0.405, 0.146],
      scale: [0.82, 1.16, 0.68],
    },
    {
      geo: new THREE.TorusGeometry(0.125, 0.022, 8, 16, Math.PI * 1.1),
      pos: [0, 0.5, 0.02],
      rot: [Math.PI / 2 + 0.22, 0, Math.PI * 0.95],
      scale: [1.05, 0.9, 1.0],
    },
  ]);

  const guestButtons = bakeMergedGeo([
    { geo: new THREE.SphereGeometry(0.014, 8, 8), pos: [0, 0.26, 0.24], scale: [1, 1, 0.55] },
    { geo: new THREE.SphereGeometry(0.014, 8, 8), pos: [0, 0.17, 0.242], scale: [1, 1, 0.55] },
  ]);

  // Staff cozy crewneck white collar ring + hoodie strings + crisp white pill ID card
  const staffCollar = bakeMergedGeo([
    {
      geo: new THREE.TorusGeometry(0.132, 0.024, 8, 18),
      pos: [0, 0.502, 0.008],
      rot: [Math.PI / 2 + 0.16, 0, 0],
      scale: [1.06, 0.88, 1.0],
    },
    {
      geo: new THREE.CapsuleGeometry(0.009, 0.075, 4, 8),
      pos: [-0.048, 0.425, 0.212],
      rot: [0.22, 0, 0.08],
    },
    {
      geo: new THREE.CapsuleGeometry(0.009, 0.075, 4, 8),
      pos: [0.048, 0.425, 0.212],
      rot: [0.22, 0, -0.08],
    },
    {
      geo: new THREE.CapsuleGeometry(0.032, 0.028, 8, 12),
      pos: [0, 0.295, 0.238],
      rot: [0.08, 0, 0],
      scale: [1.05, 1.0, 0.28],
    },
  ]);

  // Lanyard V-straps + badge clip dot
  const staffLanyard = bakeMergedGeo([
    {
      geo: new THREE.CapsuleGeometry(0.0075, 0.17, 4, 8),
      pos: [-0.042, 0.405, 0.205],
      rot: [0.28, 0, 0.3],
    },
    {
      geo: new THREE.CapsuleGeometry(0.0075, 0.17, 4, 8),
      pos: [0.042, 0.405, 0.205],
      rot: [0.28, 0, -0.3],
    },
    {
      geo: new THREE.SphereGeometry(0.015, 8, 8),
      pos: [0, 0.335, 0.242],
      scale: [1.2, 0.75, 0.45],
    },
  ]);

  const staffBadge = staffCollar;

  // ---- Plush Chibi Head (with seamless neck, cute rounded ears & tiny button nose) ----
  const head = bakeMergedGeo([
    {
      geo: new THREE.SphereGeometry(0.39, 24, 18),
      pos: [0, HEAD_CENTER_Y, 0],
      scale: [1.06, 0.97, 0.98],
    },
    // Smooth soft neck
    {
      geo: new THREE.CylinderGeometry(0.082, 0.102, 0.14, 12),
      pos: [0, 0.01, -0.008],
    },
    // Left & right cute rounded chibi ears
    {
      geo: new THREE.SphereGeometry(0.074, 12, 10),
      pos: [-0.405, 0.335, -0.012],
      rot: [0, 0.2, 0.08],
      scale: [0.46, 0.94, 0.72],
    },
    {
      geo: new THREE.SphereGeometry(0.074, 12, 10),
      pos: [0.405, 0.335, -0.012],
      rot: [0, -0.2, -0.08],
      scale: [0.46, 0.94, 0.72],
    },
    // Tiny smooth button nose
    {
      geo: new THREE.SphereGeometry(0.022, 10, 8),
      pos: [0, 0.286, HEAD_RZ * 0.972],
      scale: [1.15, 0.85, 0.82],
    },
  ]);

  const earsNeckNose = head;

  const earrings = bakeMergedGeo([
    { geo: new THREE.SphereGeometry(0.018, 8, 8), pos: [-0.415, 0.282, 0.006] },
    { geo: new THREE.SphereGeometry(0.018, 8, 8), pos: [0.415, 0.282, 0.006] },
  ]);

  // Expressive Chibi Eyes projected onto the exact front ellipsoid!
  const eyeX = 0.144;
  const eyeY = 0.332;

  // Layer 1 (0.004m) + Layer 3 (0.0086m): Glossy dark eye ovals + central dark pupils + dainty smile!
  const eyeBase = bakeMergedGeo(
    [
      { geo: makeHeadOvalPatch(-eyeX, eyeY, 0.068, 0.078, 0.004, 0.05, 24) },
      { geo: makeHeadOvalPatch(eyeX, eyeY, 0.068, 0.078, 0.004, -0.05, 24) },
      // Central dark pupils in front of colored iris oval -> creates glowing U-crescent iris!
      { geo: makeHeadOvalPatch(-eyeX, eyeY + 0.006, 0.031, 0.036, 0.0086, 0, 18) },
      { geo: makeHeadOvalPatch(eyeX, eyeY + 0.006, 0.031, 0.036, 0.0086, 0, 18) },
      // Adorable tiny curved chibi smile
      {
        geo: makeHeadArcRibbon(
          0,
          0.238,
          0.038,
          0.024,
          0.32,
          Math.PI * 1.18,
          Math.PI * 0.64,
          0.0042,
          0,
          14,
        ),
      },
    ],
    false,
  );

  // Layer 2 (0.0064m): Warm colored lower iris crescent ovals
  const eyeIris = bakeMergedGeo(
    [
      { geo: makeHeadOvalPatch(-eyeX, eyeY - 0.014, 0.053, 0.052, 0.0064, 0.04, 22) },
      { geo: makeHeadOvalPatch(eyeX, eyeY - 0.014, 0.053, 0.052, 0.0064, -0.04, 22) },
    ],
    false,
  );

  // Layer 4 (0.0108m): 2 crisp white specular catchlights per eye (large upper-left + tiny lower-right)
  const eyeCatchlights = bakeMergedGeo(
    [
      { geo: makeHeadOvalPatch(-eyeX - 0.022, eyeY + 0.026, 0.019, 0.021, 0.0108, 0.15, 14) },
      { geo: makeHeadOvalPatch(-eyeX + 0.022, eyeY - 0.024, 0.0095, 0.0095, 0.0108, 0, 12) },
      { geo: makeHeadOvalPatch(eyeX - 0.022, eyeY + 0.026, 0.019, 0.021, 0.0108, 0.15, 14) },
      { geo: makeHeadOvalPatch(eyeX + 0.022, eyeY - 0.024, 0.0095, 0.0095, 0.0108, 0, 12) },
    ],
    false,
  );

  // Curved upper eyelash arches + expressive curved eyebrows
  const lashBrowMale = bakeMergedGeo(
    [
      // Upper lash arches
      {
        geo: makeHeadArcRibbon(
          -eyeX,
          eyeY + 0.004,
          0.074,
          0.082,
          0.18,
          Math.PI * 0.14,
          Math.PI * 0.72,
          0.0092,
          0.05,
          16,
        ),
      },
      {
        geo: makeHeadArcRibbon(
          eyeX,
          eyeY + 0.004,
          0.074,
          0.082,
          0.18,
          Math.PI * 0.14,
          Math.PI * 0.72,
          0.0092,
          -0.05,
          16,
        ),
      },
      // Expressive arched eyebrows
      {
        geo: makeHeadArcRibbon(
          -eyeX - 0.004,
          eyeY + 0.092,
          0.064,
          0.036,
          0.26,
          Math.PI * 0.2,
          Math.PI * 0.6,
          0.006,
          0.08,
          14,
        ),
      },
      {
        geo: makeHeadArcRibbon(
          eyeX + 0.004,
          eyeY + 0.092,
          0.064,
          0.036,
          0.26,
          Math.PI * 0.2,
          Math.PI * 0.6,
          0.006,
          -0.08,
          14,
        ),
      },
    ],
    false,
  );

  const lashBrowFemale = bakeMergedGeo(
    [
      // Thicker curved upper lash arches + cute outer wing flicks
      {
        geo: makeHeadArcRibbon(
          -eyeX,
          eyeY + 0.005,
          0.077,
          0.084,
          0.22,
          Math.PI * 0.1,
          Math.PI * 0.78,
          0.0094,
          0.06,
          18,
        ),
      },
      {
        geo: makeHeadArcRibbon(
          eyeX,
          eyeY + 0.005,
          0.077,
          0.084,
          0.22,
          Math.PI * 0.12,
          Math.PI * 0.78,
          0.0094,
          -0.06,
          18,
        ),
      },
      // Cute outer wing flick ovals
      { geo: makeHeadOvalPatch(-eyeX - 0.066, eyeY + 0.036, 0.018, 0.008, 0.0094, -0.45, 10) },
      { geo: makeHeadOvalPatch(eyeX + 0.066, eyeY + 0.036, 0.018, 0.008, 0.0094, 0.45, 10) },
      // Gentle arched eyebrows
      {
        geo: makeHeadArcRibbon(
          -eyeX - 0.004,
          eyeY + 0.096,
          0.062,
          0.036,
          0.22,
          Math.PI * 0.18,
          Math.PI * 0.64,
          0.006,
          0.1,
          14,
        ),
      },
      {
        geo: makeHeadArcRibbon(
          eyeX + 0.004,
          eyeY + 0.096,
          0.062,
          0.036,
          0.22,
          Math.PI * 0.18,
          Math.PI * 0.64,
          0.006,
          -0.1,
          14,
        ),
      },
    ],
    false,
  );

  // Soft rosy baby-cheek ovals (preserves CircleGeometry 0..1 radial UVs for soft alpha fade!)
  const cheekBlush = bakeMergedGeo(
    [
      { geo: makeHeadOvalPatch(-0.225, 0.258, 0.074, 0.044, 0.0032, 0.08, 20) },
      { geo: makeHeadOvalPatch(0.225, 0.258, 0.074, 0.044, 0.0032, -0.08, 20) },
    ],
    false,
  );

  // Sleek round Nendoroid glasses (merged left/right rims + nose bridge + ear temples)
  const glassesFrame = bakeMergedGeo([
    {
      geo: new THREE.TorusGeometry(0.086, 0.009, 8, 24),
      pos: [-0.144, 0.336, 0.366],
      rot: [-0.06, -0.24, 0],
      scale: [1.08, 0.96, 1.0],
    },
    {
      geo: new THREE.TorusGeometry(0.086, 0.009, 8, 24),
      pos: [0.144, 0.336, 0.366],
      rot: [-0.06, 0.24, 0],
      scale: [1.08, 0.96, 1.0],
    },
    // Curved nose bridge
    {
      geo: new THREE.TorusGeometry(0.055, 0.0075, 6, 12, Math.PI * 0.8),
      pos: [0, 0.34, 0.378],
      rot: [0, 0, Math.PI * 0.1],
    },
    // Temples sweeping back to ears
    {
      geo: new THREE.CapsuleGeometry(0.0065, 0.28, 4, 8),
      pos: [-0.315, 0.352, 0.205],
      rot: [Math.PI / 2 - 0.05, 0, -0.46],
    },
    {
      geo: new THREE.CapsuleGeometry(0.0065, 0.28, 4, 8),
      pos: [0.315, 0.352, 0.205],
      rot: [Math.PI / 2 - 0.05, 0, 0.46],
    },
  ]);

  const glassesLens = bakeMergedGeo([
    {
      geo: new THREE.CircleGeometry(0.082, 20),
      pos: [-0.144, 0.336, 0.367],
      rot: [-0.06, -0.24, 0],
      scale: [1.08, 0.96, 1.0],
    },
    {
      geo: new THREE.CircleGeometry(0.082, 20),
      pos: [0.144, 0.336, 0.367],
      rot: [-0.06, 0.24, 0],
      scale: [1.08, 0.96, 1.0],
    },
  ]);

  // ---- Smooth Sculpted Nendoroid / Pop Mart Chibi Hairstyles (1 Merged Mesh Each!) ----

  // 1. Sleek Executive Side-Swept Chibi Hair (Director & smart male guests)
  const hairExec = bakeMergedGeo([
    ...buildBaseHairShellParts(),
    // Lush swept wave across forehead
    {
      geo: new THREE.SphereGeometry(0.22, 18, 14),
      pos: [0.065, 0.625, 0.245],
      rot: [0.28, 0.12, -0.28],
      scale: [1.38, 0.56, 0.78],
    },
    {
      geo: new THREE.SphereGeometry(0.165, 16, 12),
      pos: [-0.145, 0.595, 0.255],
      rot: [0.32, -0.22, 0.36],
      scale: [1.18, 0.52, 0.72],
    },
    // Neat curved temple side-locks
    {
      geo: new THREE.CapsuleGeometry(0.038, 0.12, 6, 10),
      pos: [-0.372, 0.405, 0.135],
      rot: [0.22, 0, 0.18],
      scale: [0.7, 1.0, 1.15],
    },
    {
      geo: new THREE.CapsuleGeometry(0.038, 0.12, 6, 10),
      pos: [0.372, 0.405, 0.135],
      rot: [0.22, 0, -0.18],
      scale: [0.7, 1.0, 1.15],
    },
  ]);

  // 2. Fluffy Feathered Chibi Bangs + Cute Ahoge Sprout Tuft (Staff / Agents)
  const hairFluffy = bakeMergedGeo([
    ...buildBaseHairShellParts(),
    // Center & side soft curved chibi bangs
    {
      geo: new THREE.CapsuleGeometry(0.068, 0.14, 8, 12),
      pos: [-0.015, 0.575, 0.312],
      rot: [0.48, 0, 0.12],
      scale: [1.05, 1.0, 0.58],
    },
    {
      geo: new THREE.CapsuleGeometry(0.066, 0.145, 8, 12),
      pos: [-0.145, 0.565, 0.285],
      rot: [0.44, -0.24, 0.32],
      scale: [1.02, 1.0, 0.58],
    },
    {
      geo: new THREE.CapsuleGeometry(0.066, 0.145, 8, 12),
      pos: [0.135, 0.57, 0.288],
      rot: [0.44, 0.24, -0.28],
      scale: [1.02, 1.0, 0.58],
    },
    // Soft cheek-framing side tufts
    {
      geo: new THREE.CapsuleGeometry(0.048, 0.16, 6, 10),
      pos: [-0.355, 0.39, 0.165],
      rot: [0.25, -0.15, 0.22],
      scale: [0.72, 1.0, 1.1],
    },
    {
      geo: new THREE.CapsuleGeometry(0.048, 0.16, 6, 10),
      pos: [0.355, 0.39, 0.165],
      rot: [0.25, 0.15, -0.22],
      scale: [0.72, 1.0, 1.1],
    },
    // Iconic cute curved ahoge top tuft!
    {
      geo: new THREE.CapsuleGeometry(0.032, 0.11, 6, 10),
      pos: [0.035, 0.815, 0.02],
      rot: [-0.15, 0, -0.52],
      scale: [0.75, 1.0, 1.15],
    },
  ]);

  // 3. Cute Plush Rounded Chibi Bob with Parted Curtain Bangs (Female short/bob)
  const hairBob = bakeMergedGeo([
    ...buildBaseHairShellParts(),
    // Parted curtain bangs
    {
      geo: new THREE.SphereGeometry(0.185, 16, 12),
      pos: [-0.135, 0.585, 0.268],
      rot: [0.32, -0.22, 0.42],
      scale: [1.18, 0.56, 0.72],
    },
    {
      geo: new THREE.SphereGeometry(0.185, 16, 12),
      pos: [0.135, 0.585, 0.268],
      rot: [0.32, 0.22, -0.42],
      scale: [1.18, 0.56, 0.72],
    },
    // Plump cheek-hugging rounded bob sides
    {
      geo: new THREE.CapsuleGeometry(0.095, 0.24, 8, 14),
      pos: [-0.365, 0.32, 0.045],
      rot: [0.12, 0.08, -0.14],
      scale: [0.72, 1.0, 1.32],
    },
    {
      geo: new THREE.CapsuleGeometry(0.095, 0.24, 8, 14),
      pos: [0.365, 0.32, 0.045],
      rot: [0.12, -0.08, 0.14],
      scale: [0.72, 1.0, 1.32],
    },
  ]);

  // 4. Modern Asymmetrical Parted Chibi Crop
  const hairParted = bakeMergedGeo([
    ...buildBaseHairShellParts(),
    {
      geo: new THREE.SphereGeometry(0.21, 16, 12),
      pos: [-0.085, 0.605, 0.258],
      rot: [0.34, -0.14, 0.32],
      scale: [1.32, 0.56, 0.76],
    },
    {
      geo: new THREE.CapsuleGeometry(0.062, 0.14, 8, 12),
      pos: [0.165, 0.565, 0.268],
      rot: [0.4, 0.26, -0.36],
      scale: [1.0, 1.0, 0.62],
    },
    {
      geo: new THREE.CapsuleGeometry(0.044, 0.14, 6, 10),
      pos: [-0.365, 0.395, 0.145],
      rot: [0.22, 0, 0.2],
      scale: [0.72, 1.0, 1.12],
    },
    {
      geo: new THREE.CapsuleGeometry(0.044, 0.14, 6, 10),
      pos: [0.365, 0.395, 0.145],
      rot: [0.22, 0, -0.2],
      scale: [0.72, 1.0, 1.12],
    },
  ]);

  // 5 & 6. Bouncy S-Curve Chibi Ponytail Styles (High Ponytail & Mid Ponytail)
  const buildPonytailHair = (high: boolean): THREE.BufferGeometry => {
    const ay = high ? 0.52 : 0.36;
    const az = high ? -0.37 : -0.39;
    return bakeMergedGeo([
      ...buildBaseHairShellParts(),
      // Swept sweet chibi bangs
      {
        geo: new THREE.SphereGeometry(0.215, 18, 14),
        pos: [0.055, 0.6, 0.262],
        rot: [0.34, 0.12, -0.26],
        scale: [1.36, 0.56, 0.76],
      },
      {
        geo: new THREE.CapsuleGeometry(0.062, 0.14, 8, 12),
        pos: [-0.165, 0.565, 0.268],
        rot: [0.42, -0.24, 0.38],
        scale: [1.02, 1.0, 0.6],
      },
      // Cute face-framing cheek wisps
      {
        geo: new THREE.CapsuleGeometry(0.044, 0.22, 6, 12),
        pos: [-0.365, 0.335, 0.165],
        rot: [0.24, -0.12, 0.14],
        scale: [0.68, 1.0, 1.12],
      },
      {
        geo: new THREE.CapsuleGeometry(0.044, 0.22, 6, 12),
        pos: [0.365, 0.335, 0.165],
        rot: [0.24, 0.12, -0.14],
        scale: [0.68, 1.0, 1.12],
      },
      // Multi-sphere smooth S-sweep ponytail
      {
        geo: new THREE.SphereGeometry(0.125, 16, 12),
        pos: [0, ay - 0.01, az - 0.09],
        rot: [-0.55, 0, 0],
        scale: [0.92, 1.28, 0.98],
      },
      {
        geo: new THREE.SphereGeometry(0.112, 16, 12),
        pos: [0, ay - 0.15, az - 0.16],
        rot: [-0.18, 0, 0],
        scale: [0.88, 1.45, 0.92],
      },
      {
        geo: new THREE.ConeGeometry(0.088, 0.22, 14),
        pos: [0, ay - 0.31, az - 0.15],
        rot: [Math.PI + 0.22, 0, 0],
      },
    ]);
  };

  const hairPonytailHigh = buildPonytailHair(true);
  const hairPonytailMid = buildPonytailHair(false);

  const scrunchyHigh = bakeMergedGeo([
    {
      geo: new THREE.TorusGeometry(0.072, 0.026, 10, 18),
      pos: [0, 0.52, -0.375],
      rot: [0.55, 0, 0],
    },
  ]);
  const scrunchyMid = bakeMergedGeo([
    {
      geo: new THREE.TorusGeometry(0.072, 0.026, 10, 18),
      pos: [0, 0.36, -0.395],
      rot: [0.45, 0, 0],
    },
  ]);

  // 7. Guard Neat Chibi Crop + Rounded Officer Peaked Cap
  const hairUnderCap = bakeMergedGeo([
    {
      geo: new THREE.SphereGeometry(0.405, 22, 16, 0, Math.PI * 2, 0.28, Math.PI * 0.5),
      pos: [0, 0.39, -0.015],
      scale: [1.06, 0.98, 1.0],
    },
  ]);

  const capCrown = bakeMergedGeo([
    // Headband + plump flared officer cap dome
    {
      geo: new THREE.CylinderGeometry(0.395, 0.385, 0.09, 24),
      pos: [0, 0.61, -0.005],
      rot: [-0.08, 0, 0],
      scale: [1.06, 1.0, 1.0],
    },
    {
      geo: new THREE.SphereGeometry(0.435, 24, 16),
      pos: [0, 0.695, 0.018],
      rot: [-0.04, 0, 0],
      scale: [1.05, 0.34, 1.06],
    },
  ]);

  const capVisor = bakeMergedGeo([
    {
      geo: new THREE.CylinderGeometry(0.415, 0.425, 0.024, 22, 1, false, -Math.PI * 0.34, Math.PI * 0.68),
      pos: [0, 0.568, 0.115],
      rot: [0.22, 0, 0],
      scale: [0.98, 1.0, 1.15],
    },
  ]);

  const capGold = bakeMergedGeo([
    // Gold officer emblem on front of crown + gold chin strap cord
    {
      geo: new THREE.CylinderGeometry(0.052, 0.04, 0.018, 6),
      pos: [0, 0.695, 0.445],
      rot: [Math.PI / 2 - 0.06, 0, 0],
    },
    {
      geo: new THREE.TorusGeometry(0.392, 0.012, 8, 20, Math.PI * 0.76),
      pos: [0, 0.585, 0.01],
      rot: [Math.PI / 2 + 0.08, 0, -Math.PI * 0.88],
      scale: [1.06, 1.0, 1.0],
    },
  ]);

  // ---- Crisp, Smooth Chibi-Scale Props ----
  const docFolder = makeRoundedBoardGeo(0.25, 0.31, 0.012, 0.032);
  const docSheet = bakeMergedGeo([
    {
      geo: new THREE.PlaneGeometry(0.2, 0.255),
      pos: [0, 0.0115, 0.008],
      rot: [-Math.PI / 2, 0, 0],
    },
  ]);
  const docClip = bakeMergedGeo([
    {
      geo: new THREE.CapsuleGeometry(0.011, 0.062, 6, 10),
      pos: [0, 0.014, -0.132],
      rot: [0, 0, Math.PI / 2],
    },
  ]);

  // Serving Tray (`buildServingTray`)
  const trayWood = markSharedGeo(
    makeSplineLathe(
      [
        [0.0, 0.0],
        [0.195, 0.0],
        [0.215, 0.01],
        [0.22, 0.028],
        [0.205, 0.032],
        [0.192, 0.014],
        [0.0, 0.014],
      ],
      12,
      24,
    ),
  );

  const teacupBowlGeo = makeSplineLathe(
    [
      [0.0, 0.0],
      [0.028, 0.0],
      [0.044, 0.022],
      [0.048, 0.056],
      [0.042, 0.056],
      [0.034, 0.014],
      [0.0, 0.014],
    ],
    10,
    18,
  );

  const trayPorcelain = bakeMergedGeo([
    // Saucer + teacup + handle on left side of tray
    { geo: new THREE.CylinderGeometry(0.066, 0.044, 0.01, 18), pos: [-0.075, 0.019, 0.02] },
    { geo: teacupBowlGeo.clone(), pos: [-0.075, 0.022, 0.02] },
    {
      geo: new THREE.TorusGeometry(0.018, 0.005, 6, 12, Math.PI * 1.15),
      pos: [-0.118, 0.05, 0.02],
      rot: [0, 0, Math.PI / 2],
    },
    // Dessert plate + cream dollop on right side
    { geo: new THREE.CylinderGeometry(0.07, 0.05, 0.01, 18), pos: [0.068, 0.019, -0.025] },
    { geo: new THREE.SphereGeometry(0.016, 10, 8), pos: [0.068, 0.066, -0.025], scale: [1, 0.72, 1] },
    // Small sugar/mint pack on front-right
    {
      geo: new THREE.CapsuleGeometry(0.018, 0.032, 6, 10),
      pos: [0.082, 0.024, 0.082],
      rot: [Math.PI / 2, 0, 0.4],
      scale: [1.0, 1.0, 0.5],
    },
  ]);

  const trayCake = bakeMergedGeo([
    // Cute triangular patisserie sponge cake wedge
    { geo: new THREE.CylinderGeometry(0.046, 0.046, 0.038, 3), pos: [0.068, 0.043, -0.025], rot: [0, 0.45, 0] },
  ]);

  const trayAccents = bakeMergedGeo([
    // Plump red strawberry on cake + amber tea disc (berry red / warm glaze)
    { geo: new THREE.SphereGeometry(0.013, 10, 8), pos: [0.068, 0.08, -0.025], scale: [0.95, 1.15, 0.95] },
    { geo: new THREE.CylinderGeometry(0.041, 0.04, 0.006, 16), pos: [-0.075, 0.068, 0.02] },
  ]);

  // Held Teacup (`buildTeacupProp`)
  const teacupPorcelain = bakeMergedGeo([
    { geo: new THREE.CylinderGeometry(0.072, 0.046, 0.012, 18), pos: [0, -0.026, 0] },
    { geo: teacupBowlGeo, pos: [0, -0.022, 0] },
    {
      geo: new THREE.TorusGeometry(0.019, 0.005, 8, 14, Math.PI * 1.18),
      pos: [0, 0.008, -0.044],
      rot: [0, Math.PI / 2, Math.PI / 2],
    },
  ]);
  const teacupLiquid = bakeMergedGeo([
    { geo: new THREE.CylinderGeometry(0.043, 0.041, 0.006, 16), pos: [0, 0.026, 0] },
  ]);

  // Held Craft Coffee Cup (`buildCoffeeCupProp`)
  const coffeeCup = bakeMergedGeo([
    { geo: new THREE.CylinderGeometry(0.046, 0.032, 0.118, 20), pos: [0, 0, 0] },
  ]);
  const coffeeLid = bakeMergedGeo([
    { geo: new THREE.CylinderGeometry(0.049, 0.048, 0.014, 20), pos: [0, 0.064, 0] },
    { geo: new THREE.CylinderGeometry(0.043, 0.047, 0.012, 20), pos: [0, 0.075, 0] },
    { geo: new THREE.SphereGeometry(0.01, 8, 8), pos: [0, 0.082, -0.032], scale: [1.2, 0.7, 1.0] },
  ]);

  // Held Snack Pouch (`buildSnackProp`)
  const snackPouch = bakeMergedGeo([
    { geo: new THREE.SphereGeometry(0.068, 18, 14), pos: [0, 0, 0], scale: [0.88, 1.22, 0.44] },
  ]);
  const snackFoil = bakeMergedGeo([
    {
      geo: new THREE.CapsuleGeometry(0.007, 0.095, 4, 8),
      pos: [0, 0.082, 0],
      rot: [0, 0, Math.PI / 2],
    },
    {
      geo: new THREE.CapsuleGeometry(0.007, 0.095, 4, 8),
      pos: [0, -0.082, 0],
      rot: [0, 0, Math.PI / 2],
    },
  ]);

  // Held Clear Water Cup (`buildWaterCupProp`)
  const waterLiquid = bakeMergedGeo([
    { geo: new THREE.CylinderGeometry(0.038, 0.028, 0.082, 16), pos: [0, -0.008, 0] },
  ]);
  const waterTumbler = bakeMergedGeo([
    { geo: new THREE.CylinderGeometry(0.043, 0.031, 0.114, 18), pos: [0, 0, 0] },
    {
      geo: new THREE.TorusGeometry(0.043, 0.003, 6, 18),
      pos: [0, 0.057, 0],
      rot: [Math.PI / 2, 0, 0],
    },
  ]);

  cachedGeos = {
    shadowPlane,
    upperLeg,
    lowerLeg,
    shoeUpper,
    shoeUpperStrap,
    shoeSole,
    hipBowl,
    flaredSkirt,
    torso,
    upperArmL,
    upperArmR,
    lowerArm,
    handL,
    handR,
    directorShirt,
    directorTie,
    directorLapels,
    secretaryBlouse,
    secretaryGold,
    guardBelt,
    guardGold,
    baristaApron,
    baristaCollarPin,
    guestShirt,
    guestButtons,
    staffCollar,
    staffLanyard,
    staffBadge,
    head,
    earsNeckNose,
    earrings,
    eyeBase,
    eyeIris,
    eyeCatchlights,
    lashBrowMale,
    lashBrowFemale,
    cheekBlush,
    glassesFrame,
    glassesLens,
    hairExec,
    hairFluffy,
    hairBob,
    hairParted,
    hairPonytailHigh,
    hairPonytailMid,
    scrunchyHigh,
    scrunchyMid,
    hairUnderCap,
    capCrown,
    capVisor,
    capGold,
    docFolder,
    docSheet,
    docClip,
    trayWood,
    trayPorcelain,
    trayCake,
    trayAccents,
    teacupPorcelain,
    teacupLiquid,
    coffeeCup,
    coffeeLid,
    snackPouch,
    snackFoil,
    waterLiquid,
    waterTumbler,
  };
  return cachedGeos;
}

function makeMesh(
  geo: THREE.BufferGeometry,
  mat: THREE.Material,
  castShadow = false,
): THREE.Mesh {
  const m = new THREE.Mesh(geo, mat);
  m.userData.sharedGeo = true;
  m.castShadow = castShadow;
  m.receiveShadow = false;
  return m;
}

// ============================================================================
// Chibi Prop Builders (2–4 Smooth Meshes Each, Zero Shadows)
// ============================================================================

function buildServingTray(): THREE.Group {
  const geos = getGeos();
  const mats = getStaticMats();
  const g = new THREE.Group();
  g.position.set(0, 0.78, 0.44);

  g.add(
    makeMesh(geos.trayWood, mats.walnut, false),
    makeMesh(geos.trayPorcelain, mats.porcelain, false),
    makeMesh(geos.trayCake, mats.cakeSponge, false),
    makeMesh(geos.trayAccents, mats.berryRed, false),
  );
  g.visible = false;
  return g;
}

function buildTeacupProp(): THREE.Group {
  const geos = getGeos();
  const mats = getStaticMats();
  const g = new THREE.Group();
  g.position.set(0, -0.16, 0.08);
  g.rotation.x = 1.25;

  g.add(
    makeMesh(geos.teacupPorcelain, mats.porcelain, false),
    makeMesh(geos.teacupLiquid, mats.teaAmber, false),
  );
  g.visible = false;
  return g;
}

function buildCoffeeCupProp(): THREE.Group {
  const geos = getGeos();
  const mats = getStaticMats();
  const g = new THREE.Group();
  g.position.set(0, -0.16, 0.08);
  g.rotation.x = 1.25;

  g.add(
    makeMesh(geos.coffeeCup, mats.coffeeCup, false),
    makeMesh(geos.coffeeLid, mats.coffeeLid, false),
  );
  g.visible = false;
  return g;
}

function buildSnackProp(): THREE.Group {
  const geos = getGeos();
  const mats = getStaticMats();
  const g = new THREE.Group();
  g.position.set(0, -0.16, 0.08);
  g.rotation.set(1.25, 0, -0.06);

  g.add(
    makeMesh(geos.snackPouch, mats.snackBag, false),
    makeMesh(geos.snackFoil, mats.silver, false),
  );
  g.visible = false;
  return g;
}

function buildWaterCupProp(): THREE.Group {
  const geos = getGeos();
  const mats = getStaticMats();
  const g = new THREE.Group();
  g.position.set(0, -0.16, 0.08);
  g.rotation.x = 1.25;

  g.add(
    makeMesh(geos.waterLiquid, mats.waterLiquid, false),
    makeMesh(geos.waterTumbler, mats.clearTumbler, false),
  );
  g.visible = false;
  return g;
}

export function buildPortfolioDocMesh(accentHex: string): THREE.Mesh {
  const geos = getGeos();
  const mats = getStaticMats();
  const folderHex = tailorColor(accentHex, "#1e293b", 0.55);
  const docMesh = makeMesh(geos.docFolder, getStdMat(folderHex, 0.46, 0.05), false);
  docMesh.position.set(0, 0.78, 0.38);
  docMesh.rotation.x = 0.2;

  docMesh.add(
    makeMesh(geos.docSheet, mats.docSheet, false),
    makeMesh(geos.docClip, mats.silver, false),
  );
  return docMesh;
}

// ============================================================================
// Chibi Head, Expressive Eyes & Plush Hair Builder
// ============================================================================

function populateChibiHead(
  headGroup: THREE.Group,
  role: CharacterRole,
  cfg: ChibiConfig,
  isFemale: boolean,
  hash: number,
  matSkin: THREE.Material,
  hairHex: string,
  accentHex: string,
): void {
  const geos = getGeos();
  const mats = getStaticMats();

  // 1. Main silhouette Chibi Head (1 of 3 shadow-casting meshes!)
  headGroup.add(makeMesh(geos.head, matSkin, true));

  // 2. Merged soft neck + cute rounded ears + tiny button nose
  headGroup.add(makeMesh(geos.earsNeckNose, matSkin, false));

  if (role === "secretary" || (isFemale && hash % 2 === 0)) {
    headGroup.add(makeMesh(geos.earrings, mats.gold, false));
  }

  // 3. Expressive High-Detail Chibi Eyes + Rosy Airbrushed Cheeks
  const irisHex = IRIS_PALETTE[hash % IRIS_PALETTE.length]!;
  const matIris = getStdMat(irisHex, 0.16, 0.04, irisHex, 0.24);
  const browHex = tailorColor(hairHex, "#0f172a", 0.35);
  const matLashBrow = getStdMat(browHex, 0.45, 0.02);

  headGroup.add(
    makeMesh(geos.cheekBlush, mats.cheekBlush, false),
    makeMesh(geos.eyeBase, mats.eyeDark, false),
    makeMesh(geos.eyeIris, matIris, false),
    makeMesh(geos.eyeCatchlights, mats.eyeGlint, false),
    makeMesh(isFemale ? geos.lashBrowFemale : geos.lashBrowMale, matLashBrow, false),
  );

  // 4. Optional Sleek Round Chibi Glasses
  if (cfg.glasses || role === "director") {
    const isMetallic = role === "director" || hash % 2 === 0;
    const matFrame = isMetallic ? getStdMat("#475569", 0.24, 0.78) : mats.darkLeather;
    headGroup.add(
      makeMesh(geos.glassesFrame, matFrame, false),
      makeMesh(geos.glassesLens, mats.glassesLens, false),
    );
  }

  // 5. Smooth Sculpted Chibi Hair (1 of 3 shadow-casting silhouette meshes!)
  const matHair = getStdMat(hairHex, 0.48, 0.05);

  if (cfg.head === "cap" || role === "guard") {
    headGroup.add(
      makeMesh(geos.hairUnderCap, matHair, false),
      makeMesh(geos.capCrown, getStdMat("#172554", 0.56, 0.04), true),
      makeMesh(geos.capVisor, mats.darkLeather, false),
      makeMesh(geos.capGold, mats.gold, false),
    );
    return;
  }

  if (cfg.head === "ponytail" || role === "secretary" || role === "barista") {
    const isHigh = role === "secretary" || role === "barista" || hash % 2 === 0;
    const matScrunchy =
      role === "secretary"
        ? mats.gold
        : getStdMat(tailorColor(accentHex, "#f43f5e", 0.25), 0.42, 0.06);
    headGroup.add(
      makeMesh(isHigh ? geos.hairPonytailHigh : geos.hairPonytailMid, matHair, true),
      makeMesh(isHigh ? geos.scrunchyHigh : geos.scrunchyMid, matScrunchy, false),
    );
    return;
  }

  const hairGeo =
    role === "director"
      ? geos.hairExec
      : isFemale
        ? geos.hairBob
        : hash % 3 === 0
          ? geos.hairFluffy
          : hash % 3 === 1
            ? geos.hairParted
            : geos.hairExec;
  headGroup.add(makeMesh(hairGeo, matHair, true));
}

// ============================================================================
// Main Chibi Actor Factory (`createChibi3D`)
// ============================================================================

export function createChibi3D(
  scene: THREE.Scene,
  labelsEl: HTMLElement,
  cfg: ChibiConfig,
): ChibiActor {
  const geos = getGeos();
  const mats = getStaticMats();
  const tex = getSharedTextures();

  const role = detectRole(cfg.id);
  const hash = hashString(cfg.id || cfg.name);
  const isFemale =
    role === "secretary" ||
    role === "barista" ||
    cfg.head === "ponytail" ||
    Boolean(cfg.female);

  const root = new THREE.Group();
  root.position.set(cfg.x, 0, cfg.z);
  root.rotation.y = cfg.rot || 0;

  // 1. Per-actor contact shadow material (opacity toggles per actor when elevated on bunk bed)
  const shadowMat = new THREE.MeshBasicMaterial({
    map: tex.contactShadow,
    transparent: true,
    opacity: 0.44,
    depthWrite: false,
  });
  const shadowPlane = makeMesh(geos.shadowPlane, shadowMat, false);
  shadowPlane.rotation.x = -Math.PI / 2;
  shadowPlane.position.y = 0.015;
  shadowPlane.onBeforeRender = () => {
    shadowMat.opacity = root.position.y > 0.1 ? 0 : 0.44;
  };
  root.add(shadowPlane);

  const bodyGroup = new THREE.Group();
  root.add(bodyGroup);

  // Harmonized vinyl-toy color palette per role
  const skinHex = SKIN_PALETTE[hash % SKIN_PALETTE.length]!;
  const hairHex = cfg.hair || "#1e293b";
  const rawOutfitHex = cfg.color || "#3b82f6";

  const primaryHex =
    role === "director"
      ? "#1e293b"
      : role === "secretary"
        ? tailorColor(cfg.color || "#e11d48", "#9f1239", 0.22)
        : role === "guard"
          ? "#1e3a8a"
          : role === "barista"
            ? "#3b2114"
            : role === "guest"
              ? tailorColor(rawOutfitHex, "#334155", 0.26)
              : tailorColor(rawOutfitHex, "#1e293b", 0.1);

  const wearingSkirt = role === "secretary" || (role === "staff" && isFemale && hash % 2 === 1);

  const bottomHex =
    role === "director"
      ? "#1e293b"
      : role === "secretary"
        ? "#27272a"
        : role === "guard"
          ? "#0f172a"
          : role === "barista"
            ? "#292524"
            : role === "guest"
              ? hash % 2 === 0
                ? "#d6d3d1"
                : "#334155"
              : wearingSkirt
                ? tailorColor(rawOutfitHex, "#1e293b", 0.58)
                : SLACKS_PALETTE[hash % SLACKS_PALETTE.length]!;

  const isSneakers = role === "staff" && !wearingSkirt && hash % 3 !== 0;
  const shoeUpperHex =
    role === "secretary"
      ? "#18181b"
      : isSneakers
        ? tailorColor(rawOutfitHex, "#1e293b", 0.52)
        : hash % 2 === 0
          ? "#1c1917"
          : "#3b2114";
  const shoeSoleHex = isSneakers ? "#f8fafc" : "#0f172a";

  const matSkin = getStdMat(skinHex, 0.62, 0.01);
  const matPrimary = getStdMat(primaryHex, 0.64, 0.03);
  const matBottom = getStdMat(bottomHex, 0.68, 0.03);
  const matLeg = wearingSkirt ? matSkin : matBottom;
  const matShoeUpper = getStdMat(shoeUpperHex, role === "secretary" ? 0.24 : 0.48, 0.05);
  const matShoeSole = getStdMat(shoeSoleHex, 0.65, 0.02);

  // ---- Articulated Chibi Legs (`legL/R` at (±0.135, 0.38, 0), `shinL/R` at (0, -0.20, 0)) ----
  const buildLegRig = (side: "L" | "R") => {
    const sign = side === "L" ? -1 : 1;
    const leg = new THREE.Group();
    leg.position.set(sign * 0.135, 0.38, 0);
    leg.add(makeMesh(geos.upperLeg, matLeg, false));

    const shin = new THREE.Group();
    shin.position.set(0, -0.2, 0);
    shin.add(
      makeMesh(geos.lowerLeg, matLeg, false),
      makeMesh(wearingSkirt ? geos.shoeUpperStrap : geos.shoeUpper, matShoeUpper, false),
      makeMesh(geos.shoeSole, matShoeSole, false),
    );
    leg.add(shin);
    return { leg, shin };
  };

  const leftLeg = buildLegRig("L");
  const rightLeg = buildLegRig("R");
  const legL = leftLeg.leg;
  const legR = rightLeg.leg;
  const shinL = leftLeg.shin;
  const shinR = rightLeg.shin;
  bodyGroup.add(legL, legR);

  // ---- Plump Chibi Torso & Role Outfit (`torsoGroup` pivoted at (0, 0.38, 0)) ----
  const torsoGroup = new THREE.Group();
  torsoGroup.position.set(0, 0.38, 0);
  bodyGroup.add(torsoGroup);

  // Lower skirt or smooth chibi hip bridge + main shadow-casting chibi torso
  torsoGroup.add(
    makeMesh(wearingSkirt ? geos.flaredSkirt : geos.hipBowl, matBottom, false),
    makeMesh(geos.torso, matPrimary, true),
  );

  if (role === "director") {
    torsoGroup.add(
      makeMesh(geos.directorShirt, mats.whiteShirt, false),
      makeMesh(geos.directorTie, mats.silkTie, false),
      makeMesh(geos.directorLapels, getStdMat("#0f172a", 0.52, 0.04), false),
    );
  } else if (role === "secretary") {
    torsoGroup.add(
      makeMesh(geos.secretaryBlouse, mats.creamBlouse, false),
      makeMesh(geos.secretaryGold, mats.gold, false),
    );
  } else if (role === "guard") {
    torsoGroup.add(
      makeMesh(geos.guardBelt, mats.darkLeather, false),
      makeMesh(geos.guardGold, mats.gold, false),
    );
  } else if (role === "barista") {
    const apronHex = tailorColor(cfg.color || "#b45309", "#f5ebe0", 0.52);
    torsoGroup.add(
      makeMesh(geos.baristaApron, getStdMat(apronHex, 0.72, 0.02), false),
      makeMesh(geos.baristaCollarPin, mats.gold, false),
    );
  } else if (role === "guest") {
    torsoGroup.add(
      makeMesh(geos.guestShirt, mats.whiteShirt, false),
      makeMesh(geos.guestButtons, mats.darkLeather, false),
    );
  } else {
    const badgeMat = getStdMat(tailorColor(rawOutfitHex, "#ffffff", 0.65), 0.35, 0.04);
    torsoGroup.add(
      makeMesh(geos.staffCollar, mats.whiteShirt, false),
      makeMesh(geos.staffLanyard, mats.darkLeather, false),
      makeMesh(geos.staffBadge, badgeMat, false),
    );
  }

  // ---- Articulated Chibi Arms (`armL/R` at (±0.30, 0.46, 0), `forearmL/R` at (0, -0.15, 0)) ----
  const buildArmRig = (side: "L" | "R") => {
    const sign = side === "L" ? -1 : 1;
    const arm = new THREE.Group();
    arm.position.set(sign * 0.3, 0.46, 0);
    arm.add(makeMesh(side === "L" ? geos.upperArmL : geos.upperArmR, matPrimary, false));

    const forearm = new THREE.Group();
    forearm.position.set(0, -0.15, 0);
    forearm.add(
      makeMesh(geos.lowerArm, role === "barista" ? matSkin : matPrimary, false),
      makeMesh(side === "L" ? geos.handL : geos.handR, matSkin, false),
    );
    arm.add(forearm);
    return { arm, forearm };
  };

  const leftArm = buildArmRig("L");
  const rightArm = buildArmRig("R");
  const armL = leftArm.arm;
  const armR = rightArm.arm;
  const forearmL = leftArm.forearm;
  const forearmR = rightArm.forearm;
  torsoGroup.add(armL, armR);

  // ---- Plush Chibi Head (`headGroup` pivoted at (0, 0.55, 0) inside `torsoGroup`) ----
  const headGroup = new THREE.Group();
  headGroup.position.set(0, 0.55, 0);
  populateChibiHead(headGroup, role, cfg, isFemale, hash, matSkin, hairHex, rawOutfitHex);
  torsoGroup.add(headGroup);

  // ---- Chibi Portfolio Folder (`docMesh` on `bodyGroup` at (0, 0.78, 0.38)) ----
  const docMesh = buildPortfolioDocMesh(rawOutfitHex);
  docMesh.visible = Boolean(cfg.doc);
  bodyGroup.add(docMesh);

  // ---- Chibi-Scale Held Props & Serving Tray ----
  const accessories: ChibiActor["accessories"] = {};
  const accSet = new Set(cfg.accessories ?? []);
  if (accSet.has("tray")) {
    const tray = buildServingTray();
    bodyGroup.add(tray);
    accessories.tray = tray;
  }
  if (accSet.has("teacup")) {
    const teacup = buildTeacupProp();
    forearmR.add(teacup);
    accessories.teacup = teacup;
  }
  if (accSet.has("coffee")) {
    const coffee = buildCoffeeCupProp();
    forearmR.add(coffee);
    accessories.coffee = coffee;
  }
  if (accSet.has("snack")) {
    const snack = buildSnackProp();
    forearmR.add(snack);
    accessories.snack = snack;
  }
  if (accSet.has("waterCup")) {
    const waterCup = buildWaterCupProp();
    forearmR.add(waterCup);
    accessories.waterCup = waterCup;
  }

  // ---- Status Overlay DOM Tag & Marquee Bubble ----
  const tag = document.createElement("div");
  tag.className = "office-3d-tag";

  const bubbleDiv = document.createElement("div");
  bubbleDiv.className = "office-3d-bubble";
  bubbleDiv.style.display = "none";
  tag.appendChild(bubbleDiv);

  const zzzDiv = document.createElement("div");
  zzzDiv.className = "office-3d-zzz";
  zzzDiv.style.display = "none";
  zzzDiv.textContent = "Zzz";
  tag.appendChild(zzzDiv);

  let fillDiv: HTMLDivElement | undefined;
  if (cfg.quota !== undefined) {
    const safeQuota = Number.isFinite(cfg.quota) ? Math.max(0, Math.min(100, cfg.quota)) : 0;
    const barDiv = document.createElement("div");
    barDiv.className = "office-3d-bar";
    fillDiv = document.createElement("div");
    fillDiv.className = "office-3d-fill";
    fillDiv.style.width = `${safeQuota}%`;
    fillDiv.style.background =
      safeQuota > 60 ? "#22c55e" : safeQuota > 30 ? "#f59e0b" : "#ef4444";
    barDiv.appendChild(fillDiv);
    tag.appendChild(barDiv);
    tag.dataset.quota = String(safeQuota);
  }

  const nameDiv = document.createElement("div");
  nameDiv.className = "office-3d-name";
  nameDiv.textContent = cfg.name;
  tag.appendChild(nameDiv);

  labelsEl.appendChild(tag);
  scene.add(root);

  return {
    id: cfg.id,
    name: cfg.name,
    root,
    bodyGroup,
    headGroup,
    torsoGroup,
    armL,
    armR,
    forearmL,
    forearmR,
    legL,
    legR,
    shinL,
    shinR,
    docMesh,
    accessories,
    tag,
    zzzEl: zzzDiv,
    bubbleEl: bubbleDiv,
    nameEl: nameDiv,
    fillEl: fillDiv,
    tx: cfg.x,
    ty: 0,
    tz: cfg.z,
    tRot: cfg.rot || 0,
    state: cfg.state || "idle",
  };
}

const bubbleOverflowCache = new Map<string, number>();
const pendingBubbleMeasurements = new Set<HTMLElement>();
let bubbleMeasureRafId = 0;

function applyBubbleOverflow(
  bubble: HTMLElement,
  kind: string | null | undefined,
  overflow: number,
): void {
  const isScrolling = overflow > 2;
  const className = `office-3d-bubble${kind ? ` kind-${kind}` : ""}${isScrolling ? " is-scrolling" : ""}`;
  if (bubble.className !== className) bubble.className = className;
  if (isScrolling) {
    bubble.style.setProperty("--bubble-shift", `-${overflow}px`);
    bubble.style.setProperty("--bubble-duration", `${Math.max(4, overflow / 32 + 2)}s`);
  } else {
    bubble.style.removeProperty("--bubble-shift");
    bubble.style.removeProperty("--bubble-duration");
  }
}

function flushBubbleMeasurements(): void {
  bubbleMeasureRafId = 0;
  if (pendingBubbleMeasurements.size === 0) return;

  // Read phase: measure all queued bubbles together before any DOM writes
  const measured: Array<{ bubble: HTMLElement; text: string; overflow: number }> = [];
  pendingBubbleMeasurements.forEach((bubble) => {
    if (!bubble.isConnected || bubble.style.display === "none") return;
    const inner = bubble.firstElementChild as HTMLElement | null;
    const text = bubble.dataset.text;
    if (!inner || !text) return;
    const overflow = Math.max(0, inner.scrollWidth - (bubble.clientWidth - 16));
    measured.push({ bubble, text, overflow });
  });
  pendingBubbleMeasurements.clear();

  // Write phase: apply classes & CSS variables after all layout reads
  for (let i = 0; i < measured.length; i++) {
    const item = measured[i]!;
    if (bubbleOverflowCache.size >= 500) bubbleOverflowCache.clear();
    bubbleOverflowCache.set(item.text, item.overflow);
    if (item.bubble.dataset.text !== item.text || item.bubble.style.display === "none") continue;
    applyBubbleOverflow(item.bubble, item.bubble.dataset.kind || null, item.overflow);
  }
}

export function setActorBubble(
  actor: ChibiActor,
  text: string | null | undefined,
  kind?: "assign" | "receive" | "work" | "present" | "error" | "chat" | null,
): void {
  let clean = typeof text === "string" ? text.trim() : "";
  if (kind === "error") {
    if (/lease_expired/i.test(clean)) clean = "lease_expired: ôi mất mạng";
    else if (/safety/i.test(clean)) clean = "safety: bị chặn nội dung rồi";
    else if (/timeout|timed[_ -]?out/i.test(clean)) clean = "timeout: máy đơ rồi";
  }
  const hasBubble = Boolean(clean);
  if (actor.tag.classList.contains("has-bubble") !== hasBubble) {
    actor.tag.classList.toggle("has-bubble", hasBubble);
  }
  const bubble = actor.bubbleEl;
  if (!clean) {
    pendingBubbleMeasurements.delete(bubble);
    if (bubble.style.display !== "none") bubble.style.display = "none";
    if (bubble.textContent) bubble.textContent = "";
    if (bubble.className !== "office-3d-bubble") bubble.className = "office-3d-bubble";
    delete bubble.dataset.text;
    delete bubble.dataset.kind;
    return;
  }
  if (bubble.style.display !== "block") bubble.style.display = "block";
  bubble.dataset.kind = kind ?? "";
  if (bubble.dataset.text !== clean) {
    bubble.dataset.text = clean;
    bubble.title = clean;
    bubble.setAttribute("aria-label", clean);
    const inner = document.createElement("span");
    inner.className = "office-3d-bubble-text";
    inner.textContent = clean;
    bubble.replaceChildren(inner);
  }

  const cachedOverflow = bubbleOverflowCache.get(clean);
  if (cachedOverflow !== undefined) {
    pendingBubbleMeasurements.delete(bubble);
    applyBubbleOverflow(bubble, kind, cachedOverflow);
    return;
  }

  // Apply non-scrolling class immediately, then measure asynchronously on next frame
  applyBubbleOverflow(bubble, kind, 0);
  pendingBubbleMeasurements.add(bubble);
  if (!bubbleMeasureRafId && typeof requestAnimationFrame === "function") {
    bubbleMeasureRafId = requestAnimationFrame(flushBubbleMeasurements);
  }
}
