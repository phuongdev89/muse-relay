import { npcRestroomDelay, officeRoute, officeZone } from "./officeLayout";
import { useEffect, useMemo, useRef } from "react";
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";
import type { UsageReport } from "../../lib/api";
import type { OfficeApprovalEvent, OfficeFleetGuest, OfficeFleetProject } from "../../types";
import {
  buildOfficeEnvironment,
  disposeObject3D,
  type OfficeFacingPoint,
  type OfficePositions,
  type OfficeWaypoint,
} from "./officeScene3D";
import {
  buildPortfolioDocMesh,
  createChibi3D,
  setActorBubble as rawSetActorBubble,
  type ChibiActor,
} from "./officeChibi3D";
import {
  BARISTA_REACTIONS,
  BARISTA_SERVE_LINES,
  GUEST_APPROVAL_OK_REPLIES,
  GUEST_SOCIAL_COPY,
  GUEST_THANKS_LINES,
  HOST_REPLIES,
  LEISURE_LABELS,
  NPC_RESTROOM_LINES,
  type GuestSocialKind,
  type LeisureKind,
} from "./officeLeisure";
import {
  canManagerDepartForBoss,
  completeManagerBossDelivery,
  createManagerBatchState,
  nextGuestSocialDelay,
  pickDueGuestSocialAction,
  requeueManagerInTransit,
  stepStaffHandover,
  tryStartManagerBossDelivery,
  type ManagerBatchState,
  type ManagerPresenceSnapshot,
} from "./officeHandover";

export type OfficeCameraPreset = "overview" | "workroom" | "executive" | "canteen";

function lerpAngle(current: number, target: number, alpha: number): number {
  let diff = (target - current) % (Math.PI * 2);
  if (diff > Math.PI) diff -= Math.PI * 2;
  if (diff < -Math.PI) diff += Math.PI * 2;
  return current + diff * alpha;
}

function setActorBubble(
  actor: ChibiActor,
  text: string | null | undefined,
  kind?: "assign" | "receive" | "work" | "present" | "error" | "chat" | null,
): void {
  const trimmed = typeof text === "string" ? text.trim() : "";
  if (!trimmed) {
    if (!actor.tag.classList.contains("has-bubble") && actor.bubbleEl.style.display === "none") {
      return;
    }
    delete actor.bubbleEl.dataset.syncKey;
    rawSetActorBubble(actor, null);
    return;
  }
  const syncKey = `${kind ?? ""}::${trimmed}`;
  if (actor.bubbleEl.dataset.syncKey === syncKey && actor.tag.classList.contains("has-bubble")) {
    return;
  }
  actor.bubbleEl.dataset.syncKey = syncKey;
  rawSetActorBubble(actor, trimmed, kind);
}

function computePresetCamera(
  preset: OfficeCameraPreset,
  pos: OfficePositions,
): { position: THREE.Vector3; target: THREE.Vector3 } {
  const { bounds } = pos;
  if (preset === "workroom") {
    const wx = (bounds.minX + pos.floorPlan.splitX) * 0.5;
    const wz =
      pos.desks.length > 0
        ? pos.desks.reduce((sum, d) => sum + d.z, 0) / pos.desks.length - 0.35
        : bounds.centerZ;
    const spanW = Math.max(12, pos.floorPlan.workW);
    return {
      target: new THREE.Vector3(wx, 0.45, wz),
      position: new THREE.Vector3(
        wx,
        Math.max(13.5, spanW * 0.84),
        wz + Math.max(15.5, spanW * 0.96),
      ),
    };
  }
  if (preset === "executive") {
    const ex = (bounds.maxX + pos.floorPlan.splitX) * 0.5;
    const ez = (bounds.minZ + pos.floorPlan.bossEndZ) * 0.5;
    const spanE = Math.max(12, bounds.depth * 0.72);
    return {
      target: new THREE.Vector3(ex, 0.45, ez),
      position: new THREE.Vector3(
        ex + 1.6,
        Math.max(14, spanE * 0.88),
        ez + Math.max(16.5, spanE * 1.02),
      ),
    };
  }
  if (preset === "canteen") {
    const cx = (pos.cafeOrder.x + bounds.maxX) * 0.5;
    const cz = pos.baristaHome.z;
    const spanC = Math.max(8, bounds.maxX - pos.cafeOrder.x + 3);
    return {
      target: new THREE.Vector3(cx, 0.45, cz),
      position: new THREE.Vector3(
        cx - 1.5,
        Math.max(13.5, spanC * 0.9),
        cz + Math.max(15.5, spanC * 1.06),
      ),
    };
  }
  return {
    target: new THREE.Vector3(bounds.centerX, 0, bounds.centerZ),
    position: new THREE.Vector3(
      bounds.centerX,
      Math.max(26, bounds.depth * 1.1),
      bounds.centerZ + Math.max(28, bounds.width * 0.62),
    ),
  };
}

export interface OfficeCanvas3DMember {
  id: string;
  member_kind?: "muse" | "openai" | "human";
  member_ref?: string;
  muse_id?: string | null;
  display_name: string;
  activity_state?: string;
  live_status?: string;
  bubble_text?: string | null;
  bubble_kind?: "assign" | "receive" | "work" | "present" | "error" | "chat" | null;
  event_id?: string | null;
  muse_online?: boolean;
  desk_slot?: number;
  bunk_slot?: number;
  avatar_color?: string;
  active_jobs_count?: number;
  active_action?: string | null;
}

export interface OfficeCanvas3DProps {
  director: {
    display_name?: string;
    live_status?: string;
    bubble_text?: string | null;
    bubble_kind?: "assign" | "receive" | "work" | "present" | "error" | "chat" | null;
    event_id?: string | null;
  } | null;
  bossDisplayName?: string;
  secretaryDisplayName?: string;
  members: OfficeCanvas3DMember[];
  tasks: Array<{
    task_type?: string;
    assignee_member_id: string | null;
    status: string;
  }>;
  briefingActive?: boolean;
  approvedDocsCount: number;
  projects?: OfficeFleetProject[];
  guests?: OfficeFleetGuest[];
  recentApprovals?: OfficeApprovalEvent[];
  usageReports?: Map<string, UsageReport>;
  selectedMemberId: string | null;
  onSelectMember: (id: string | null) => void;
  cameraPreset?: OfficeCameraPreset | null;
  cameraPresetSeq?: number;
  onManualCameraControl?: () => void;
}

interface SecretaryWaypoint {
  x: number;
  z: number;
  rot?: number;
}

interface SecretaryQueuedTask {
  kind: "muse_task" | "approval_report";
  targetX: number;
  targetZ: number;
  targetRot: number;
  rowAisleZ?: number;
  bubbleText: string;
  memberId?: string;
  deskSlot?: number;
  targetStackIndex?: number;
  guestActorId?: string;
  guestReplyText?: string;
}

interface SecretaryDeliveryState {
  kind: "muse_task" | "approval_report";
  waypoints: SecretaryWaypoint[];
  wpIndex: number;
  phase: "to_pickup" | "to_desk" | "handing_over" | "returning";
  holdTimer: number;
  holdDuration: number;
  bubbleText: string;
  currentStop?: SecretaryQueuedTask;
  lastRowAisleZ?: number;
  dropSpawned?: boolean;
  guestActorId?: string;
  guestReplyText?: string;
}

interface DeskDropEffect {
  group: THREE.Group;
  folder: THREE.Mesh;
  ring: THREE.Mesh;
  ringMat: THREE.MeshBasicMaterial;
  sparks: THREE.Mesh[];
  sparkMat: THREE.MeshBasicMaterial;
  startPos: THREE.Vector3;
  endPos: THREE.Vector3;
  startRotY: number;
  endRotY: number;
  elapsed: number;
  duration: number;
  landed: boolean;
  deskSlot: number;
  targetStackIndex: number;
}

interface BaristaServiceState {
  route: OfficeWaypoint[];
  returnRoute: OfficeWaypoint[];
  wpIndex: number;
  phase: "outbound" | "serve" | "return";
  until: number;
  guestId: string;
  serveX: number;
  serveZ: number;
  serveRot: number;
  line: string;
  thanked?: boolean;
  isHost?: boolean;
  isCounterOrder?: boolean;
}

type OfficeResponder = "__manager__" | "__guard__";

function incidentResponder(kind: LeisureKind, actor: ChibiActor, positions: OfficePositions): OfficeResponder {
  const zone = officeZone(actor.root.position, positions.floorPlan);
  return (kind === "fight" || kind === "leaves") && zone === "work" ? "__manager__" : "__guard__";
}

interface LeisurePlan {
  kind: LeisureKind;
  route: OfficeWaypoint[];
  waypoint: number;
  phase: "outbound" | "rest" | "return";
  until: number;
  home: OfficeWaypoint;
  facing: number;
  labelUntil: number;
  peerId?: string;
  cafeServed?: boolean;
  label?: string;
  replied?: boolean;
  fightUntil?: number;
}

interface ResultDelivery {
  route: SecretaryWaypoint[];
  waypoint: number;
  phase: "outbound" | "waiting" | "handover" | "return";
  holdUntil: number;
  home: OfficeWaypoint;
  handoverKey: string;
  label: string;
  handedOver?: boolean;
}

interface ManagerDeliveryState {
  phase: "to_boss" | "handover" | "returning";
  route: OfficeWaypoint[];
  wpIndex: number;
  holdUntil: number;
  batchCount: number;
}

interface GuestSocialVisit {
  startedAt: number;
  kind: GuestSocialKind;
  phase: "outbound" | "interact" | "return";
  route: OfficeWaypoint[];
  returnRoute: OfficeWaypoint[];
  wpIndex: number;
  until: number;
  targetRot: number;
  homePos: OfficeWaypoint;
  homeRot: number;
  askLine: string;
  replyLine: string;
  busyLine: string;
  hostAvailable?: boolean;
  served?: boolean;
}

interface SleepTransition {
  until: number;
  bed: { x: number; y: number; z: number; rot: number };
  route: OfficeWaypoint[];
  wpIndex: number;
}

const COLORS = [
  "#3b82f6",
  "#10b981",
  "#f59e0b",
  "#8b5cf6",
  "#ec4899",
  "#06b6d4",
  "#f97316",
  "#6366f1",
  "#14b8a6",
  "#ef4444",
  "#84cc16",
  "#a855f7",
];
const HAIRS = ["#1e293b", "#451a03", "#78350f", "#b45309", "#334155", "#7c2d12"];

interface NpcRestroomVisit {
  startedAt: number;
  kind: "restroom" | "washFace";
  phase: "outbound" | "rest" | "return";
  route: OfficeWaypoint[];
  returnRoute: OfficeWaypoint[];
  wpIndex: number;
  until: number;
  targetRot: number;
  homePos: OfficeWaypoint;
  homeRot: number;
  line: string;
}

const CAFE_ORDERS = {
  drink: { ask: "Cho mình một ly nước nhé.", serve: "Nước của bạn đây." },
  coffee: { ask: "Cho mình một ly cà phê nhé.", serve: "Cà phê của bạn đây." },
  snack: { ask: "Cho mình một phần đồ ăn vặt nhé.", serve: "Đồ ăn của bạn đây." },
} as const;

function isCafeOrder(kind: LeisureKind): kind is keyof typeof CAFE_ORDERS {
  return kind === "drink" || kind === "coffee" || kind === "snack";
}

function buildSecretaryPath(
  fromX: number,
  fromZ: number,
  target: SecretaryWaypoint,
  pos: OfficePositions,
  fromRowAisleZ?: number,
  toRowAisleZ?: number,
): SecretaryWaypoint[] {
  const from = { x: fromX, z: fromZ };
  const route = officeRoute(pos.floorPlan, from, target, fromRowAisleZ, toRowAisleZ);
  // Always keep the final stop's facing, including zero-distance trips.
  return [...route.slice(0, -1), target];
}

function buildGuestPath(
  home: OfficeWaypoint,
  target: OfficeWaypoint,
  pos: OfficePositions,
): { outbound: OfficeWaypoint[]; returnRoute: OfficeWaypoint[] } {
  const guestFront = { x: home.x - 0.46, z: home.z };
  const guestExit = { x: guestFront.x, z: home.z + 1.7 };
  const guestAisle = { x: home.x - 1.75, z: guestExit.z };
  const outbound = [guestFront, guestExit, guestAisle, ...officeRoute(pos.floorPlan, guestAisle, target)];
  return { outbound, returnRoute: [...outbound].reverse().slice(1).concat(home) };
}

function buildNpcRestroomRoute(
  role: "director" | "secretary" | "manager" | "barista" | "guard" | "guest",
  home: OfficeWaypoint,
  target: OfficeFacingPoint,
  pos: OfficePositions,
): { outbound: OfficeWaypoint[]; returnRoute: OfficeWaypoint[] } {
  if (role === "guest") return buildGuestPath(home, target, pos);
  if (role === "barista") {
    const outbound = [pos.baristaPickup, ...officeRoute(pos.floorPlan, pos.baristaPickup, target)];
    return { outbound, returnRoute: [...outbound].reverse().slice(1).concat(home) };
  }
  const outbound = officeRoute(pos.floorPlan, home, target);
  return { outbound, returnRoute: [...outbound].reverse().slice(1).concat(home) };
}

export function OfficeCanvas3D({
  director,
  bossDisplayName,
  secretaryDisplayName,
  members,
  tasks,
  projects = [],
  guests,
  recentApprovals = [],
  usageReports,
  selectedMemberId,
  onSelectMember,
  cameraPreset,
  cameraPresetSeq = 0,
  onManualCameraControl,
}: OfficeCanvas3DProps) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const labelsRef = useRef<HTMLDivElement>(null);
  const actorsRef = useRef<Map<string, ChibiActor>>(new Map());
  const positionsRef = useRef<OfficePositions | null>(null);
  const envGroupRef = useRef<THREE.Group | null>(null);
  const envSigRef = useRef<string>("");
  const sceneRef = useRef<THREE.Scene | null>(null);
  const controlsRef = useRef<OrbitControls | null>(null);
  const cameraRef = useRef<THREE.PerspectiveCamera | null>(null);
  const dirLightRef = useRef<THREE.DirectionalLight | null>(null);

  const secretaryQueueRef = useRef<SecretaryQueuedTask[]>([]);
  const secretaryDeliveryRef = useRef<SecretaryDeliveryState | null>(null);
  const deskDropEffectsRef = useRef<DeskDropEffect[]>([]);
  const pendingDeskDropsRef = useRef(
    new Map<number, { minVisibleCap: number; expiresAt: number }>(),
  );
  const deskStackBounceRef = useRef(new Map<string, number>());
  const baristaServiceRef = useRef<BaristaServiceState | null>(null);
  const nextBaristaServeRef = useRef<number>(0);
  const bossApprovalAnnounceRef = useRef<{ text: string; until: number } | null>(null);
  const directorStateRef = useRef<{
    displayName: string;
    liveStatus?: string;
    bubbleText?: string | null;
    bubbleKind?: "assign" | "receive" | "work" | "present" | "error" | "chat" | null;
  }>({ displayName: "Sếp LLM" });

  const seenEventIdsRef = useRef<Set<string>>(new Set());
  const seededInitialEventsRef = useRef(false);
  const seenApprovalIdsRef = useRef<Set<string>>(new Set());
  const seededInitialApprovalsRef = useRef(false);

  const onSelectMemberRef = useRef(onSelectMember);
  const onManualCameraControlRef = useRef(onManualCameraControl);
  const selectedMemberIdRef = useRef(selectedMemberId);
  const cameraGlideRef = useRef<{
    fromPos: THREE.Vector3;
    toPos: THREE.Vector3;
    fromTarget: THREE.Vector3;
    toTarget: THREE.Vector3;
    startTime: number;
    duration: number;
  } | null>(null);
  const tagTransformCacheRef = useRef(
    new Map<string, { sx: number; sy: number; z: number; hidden: boolean }>(),
  );

  const idleHomesRef = useRef(new Map<string, OfficeWaypoint>());
  const leisurePlansRef = useRef(new Map<string, LeisurePlan>());
  const nextLeisureRef = useRef(new Map<string, number>());
  const resultDeliveriesRef = useRef(new Map<string, ResultDelivery>());
  const sleepTransitionsRef = useRef(new Map<string, SleepTransition>());
  const deskReturnsRef = useRef(new Map<string, {
    route: OfficeWaypoint[];
    wpIndex: number;
    state: ChibiActor["state"];
  }>());
  const presentedEventsRef = useRef(new Map<string, string>());
  const jobBubbleTimersRef = useRef(new Map<string, { key: string; expiresAt: number }>());
  const npcRestroomVisitsRef = useRef(new Map<string, NpcRestroomVisit>());
  const nextNpcRestroomRef = useRef(new Map<string, number>());
  const guestSocialVisitsRef = useRef(new Map<string, GuestSocialVisit>());
  const nextGuestSocialRef = useRef(new Map<string, number>());
  const managerBatchRef = useRef<ManagerBatchState>(createManagerBatchState());
  const managerDeliveryRef = useRef<ManagerDeliveryState | null>(null);
  const handoverSeqRef = useRef(0);
  const workingDeskIndicesRef = useRef(new Set<number>());
  const paintingDeskIndicesRef = useRef(new Set<number>());
  const shadowDirtyRef = useRef(true);
  const staffDeskMapRef = useRef(new Map<string, OfficeWaypoint>());
  const guestRepliesRef = useRef(
    new Map<string, { text: string; until: number; isApprovalOk?: boolean }>(),
  );
  onSelectMemberRef.current = onSelectMember;
  onManualCameraControlRef.current = onManualCameraControl;
  selectedMemberIdRef.current = selectedMemberId;

  const staffMembers = useMemo(
    () => members.filter((m) => m.member_kind !== "openai"),
    [members],
  );
  const museCount = staffMembers.length;
  const activeGuests: OfficeFleetGuest[] = useMemo(
    () => guests ?? projects,
    [guests, projects],
  );
  const guestsLayoutSig = activeGuests.map((g) => g.id).join("|");
  const guestsSig = activeGuests
    .map((g) => `${g.id}:${g.name}:${g.project_id ?? ""}`)
    .join("|");

  // Initialize Three.js Scene once
  useEffect(() => {
    const wrap = wrapRef.current;
    const labelsEl = labelsRef.current;
    if (!wrap || !labelsEl) return;

    const scene = new THREE.Scene();
    scene.background = new THREE.Color("#111827");
    sceneRef.current = scene;

    let viewW = wrap.clientWidth || 800;
    let viewH = wrap.clientHeight || 600;
    const camera = new THREE.PerspectiveCamera(38, viewW / viewH, 0.1, 260);
    cameraRef.current = camera;
    const fitCamera = (width: number, height: number) => {
      camera.aspect = width / height;
      camera.fov = THREE.MathUtils.radToDeg(
        2 * Math.atan(Math.tan(THREE.MathUtils.degToRad(38 / 2)) * Math.max(1, (1.65 * height) / width)),
      );
      camera.updateProjectionMatrix();
    };
    fitCamera(viewW, viewH);

    const renderer = new THREE.WebGLRenderer({
      antialias: true,
      powerPreference: "high-performance",
    });
    renderer.setSize(viewW, viewH);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.5));
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.06;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFShadowMap;
    renderer.shadowMap.autoUpdate = false;
    renderer.shadowMap.needsUpdate = true;
    wrap.prepend(renderer.domElement);

    const pmrem = new THREE.PMREMGenerator(renderer);
    const roomEnv = new RoomEnvironment();
    const envRT = pmrem.fromScene(roomEnv, 0.04);
    scene.environment = envRT.texture;
    scene.environmentIntensity = 0.42;
    roomEnv.dispose();
    pmrem.dispose();

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.06;
    controls.maxPolarAngle = Math.PI / 2.25;
    controls.minPolarAngle = 0.35;
    controls.minDistance = 9;
    controlsRef.current = controls;

    const handleControlStart = () => {
      if (cameraGlideRef.current) {
        cameraGlideRef.current = null;
      }
      onManualCameraControlRef.current?.();
    };
    controls.addEventListener("start", handleControlStart);

    // Click-only 3D raycasting for staff chibi selection (ZERO per-frame raycasting)
    const raycaster = new THREE.Raycaster();
    const pointerNdc = new THREE.Vector2();
    let pointerDownX = 0;
    let pointerDownY = 0;
    let pointerDownActive = false;

    const handlePointerDown = (ev: PointerEvent) => {
      if (ev.button !== 0) return;
      pointerDownX = ev.clientX;
      pointerDownY = ev.clientY;
      pointerDownActive = true;
    };

    const handlePointerUp = (ev: PointerEvent) => {
      if (!pointerDownActive || ev.button !== 0) return;
      pointerDownActive = false;
      if (Math.hypot(ev.clientX - pointerDownX, ev.clientY - pointerDownY) >= 5) return;

      const rect = renderer.domElement.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      pointerNdc.x = ((ev.clientX - rect.left) / rect.width) * 2 - 1;
      pointerNdc.y = -((ev.clientY - rect.top) / rect.height) * 2 + 1;

      const staffRoots: THREE.Object3D[] = [];
      const rootToId = new Map<THREE.Object3D, string>();
      actorsRef.current.forEach((actor, id) => {
        if (!id.startsWith("__")) {
          staffRoots.push(actor.root);
          rootToId.set(actor.root, id);
        }
      });
      if (staffRoots.length === 0) return;

      raycaster.setFromCamera(pointerNdc, camera);
      const hits = raycaster.intersectObjects(staffRoots, true);
      if (hits.length > 0) {
        let cur: THREE.Object3D | null = hits[0]!.object;
        while (cur) {
          const hitId = rootToId.get(cur);
          if (hitId) {
            onSelectMemberRef.current(hitId);
            return;
          }
          cur = cur.parent;
        }
      } else if (selectedMemberIdRef.current !== null) {
        onSelectMemberRef.current(null);
      }
    };

    renderer.domElement.addEventListener("pointerdown", handlePointerDown);
    renderer.domElement.addEventListener("pointerup", handlePointerUp);

    const hemi = new THREE.HemisphereLight("#fff7ed", "#334155", 1.15);
    scene.add(hemi);

    const dirLight = new THREE.DirectionalLight("#fffbeb", 1.55);
    dirLight.position.set(16, 30, 18);
    dirLight.castShadow = true;
    dirLight.shadow.mapSize.set(1024, 1024);
    dirLight.shadow.bias = -0.0004;
    dirLight.shadow.normalBias = 0.02;
    scene.add(dirLight);
    dirLightRef.current = dirLight;

    const initialEnv = buildOfficeEnvironment(scene, { museCount, guests: activeGuests });
    envGroupRef.current = initialEnv.group;
    positionsRef.current = initialEnv.positions;
    envSigRef.current = `${museCount}::${guestsLayoutSig}`;

    const { bounds } = initialEnv.positions;
    controls.maxDistance = bounds.maxCameraDist;
    controls.target.set(bounds.centerX, 0, bounds.centerZ);
    camera.position.set(
      bounds.centerX,
      Math.max(26, bounds.depth * 1.1),
      bounds.centerZ + Math.max(28, bounds.width * 0.62),
    );
    dirLight.shadow.camera.left = bounds.minX - 6;
    dirLight.shadow.camera.right = bounds.maxX + 6;
    dirLight.shadow.camera.top = bounds.maxZ + 6;
    dirLight.shadow.camera.bottom = bounds.minZ - 6;
    dirLight.shadow.camera.updateProjectionMatrix();

    // Static NPCs: Director, Secretary, Guard, Barista
    const pos = initialEnv.positions;
    const dirActor = createChibi3D(scene, labelsEl, {
      id: "__director__",
      name: bossDisplayName || director?.display_name || "Sếp LLM",
      x: pos.bossHome.x,
      z: pos.bossHome.z,
      rot: pos.bossHome.rot,
      color: "#1e293b",
      glasses: true,
      state: "sit",
    });
    const secActor = createChibi3D(scene, labelsEl, {
      id: "__secretary__",
      name: secretaryDisplayName || "Thư ký",
      x: pos.secretaryHome.seatX,
      z: pos.secretaryHome.seatZ,
      rot: pos.secretaryHome.rot,
      color: "#e11d48",
      head: "ponytail",
      hair: "#3b2f2f",
      female: true,
      state: "sit",
    });
    const managerActor = createChibi3D(scene, labelsEl, {
      id: "__manager__",
      name: "Trưởng phòng",
      x: pos.managerHome.x,
      z: pos.managerHome.z,
      rot: pos.managerHome.rot,
      color: "#0f766e",
      glasses: true,
      state: "sit",
    });
    const guardActor = createChibi3D(scene, labelsEl, {
      id: "__guard__",
      name: "Bảo vệ",
      x: pos.guardHome.x,
      z: pos.guardHome.z,
      rot: pos.guardHome.rot,
      color: "#1e3a8a",
      head: "cap",
      state: "sleep",
    });
    const baristaActor = createChibi3D(scene, labelsEl, {
      id: "__barista__",
      name: "Lễ tân",
      x: pos.baristaHome.x,
      z: pos.baristaHome.z,
      rot: pos.baristaHome.rot,
      color: "#7c2d12",
      head: "ponytail",
      hair: "#451a03",
      female: true,
      accessories: ["tray"],
      state: pos.loungeGuests.length === 0 ? "sleep" : "idle",
    });

    actorsRef.current.set("__director__", dirActor);
    actorsRef.current.set("__secretary__", secActor);
    actorsRef.current.set("__guard__", guardActor);
    actorsRef.current.set("__manager__", managerActor);
    actorsRef.current.set("__barista__", baristaActor);
    nextBaristaServeRef.current = performance.now() / 1000 + 18 + Math.random() * 14;

    const projVec = new THREE.Vector3();
    let lastPerfMs = performance.now();
    let elapsedTime = 0;
    let rafId = 0;
    let disposed = false;
    let shadowFrameCounter = 0;
    const scoldUntil: Record<OfficeResponder, number> = { __guard__: 0, __manager__: 0 };
    const managerRoutine = { phase: "desk" as "desk" | "patrol" | "return", until: 0, nextStop: 0 };
    let managerPlan = pos.floorPlan;
    const hostReplies = new Map<string, { text: string; until: number }>();
    const fightClouds = new Map<string, THREE.Group>();
    const activeWalkers: Array<[string, LeisurePlan, ChibiActor]> = [];
    const activeClouds = new Set<string>();
    const responderRoutes = new Map<string, {
      plan: OfficePositions["floorPlan"];
      destination: OfficeWaypoint;
      route: OfficeWaypoint[];
      stop: number;
    }>();
    const stepResponderToward = (actor: ChibiActor, destination: OfficeWaypoint, pos: OfficePositions) => {
      const from = actor.root.position;
      let progress = responderRoutes.get(actor.id);
      if (!progress || progress.plan !== pos.floorPlan ||
          Math.hypot(destination.x - progress.destination.x, destination.z - progress.destination.z) > 0.6) {
        progress = { plan: pos.floorPlan, destination, route: officeRoute(pos.floorPlan, from, destination), stop: 0 };
        responderRoutes.set(actor.id, progress);
      }
      let target = progress.route[progress.stop];
      if (target && Math.hypot(target.x - from.x, target.z - from.z) < 0.18) {
        target = progress.route[++progress.stop];
      }
      actor.tx = (target ?? destination).x;
      actor.tz = (target ?? destination).z;
    };
    const getManagerPresenceSnapshot = (now: number, pos: OfficePositions): ManagerPresenceSnapshot => {
      const manager = actorsRef.current.get("__manager__");
      let activeHandovers = 0;
      for (const d of resultDeliveriesRef.current.values()) {
        if (d.phase === "handover") activeHandovers += 1;
      }
      return {
        atDesk: Boolean(
          manager &&
            Math.hypot(
              pos.managerHome.x - manager.root.position.x,
              pos.managerHome.z - manager.root.position.z,
            ) <= 0.35,
        ),
        inRestroom: npcRestroomVisitsRef.current.has("__manager__"),
        deliveringToBoss: Boolean(managerDeliveryRef.current),
        handlingIncident:
          Boolean(manager?.tag.dataset.intervention) || now < scoldUntil.__manager__,
        activeHandovers,
      };
    };
    const hasPendingStaffHandover = (): boolean => {
      for (const d of resultDeliveriesRef.current.values()) {
        if (d.phase === "outbound" || d.phase === "waiting" || d.phase === "handover") return true;
      }
      return false;
    };
    const advanceManagerRoutine = (manager: ChibiActor, now: number, pos: OfficePositions) => {
      const home = pos.managerHome;
      const atDesk = Math.hypot(home.x - manager.root.position.x, home.z - manager.root.position.z) < 0.25;
      const holdingBatch = managerBatchRef.current.holding.length > 0;
      const expectingStaff = hasPendingStaffHandover();
      const receivingNow = [...resultDeliveriesRef.current.values()].some((d) => d.phase === "handover");
      if (managerPlan !== pos.floorPlan) {
        managerPlan = pos.floorPlan;
        managerRoutine.phase = "return";
        managerRoutine.nextStop = 0;
      }
      if ((holdingBatch || expectingStaff) && managerRoutine.phase === "patrol") {
        managerRoutine.phase = "return";
      }
      if (managerRoutine.phase === "return" && atDesk) {
        managerRoutine.phase = "desk";
        managerRoutine.until = now + 16;
      }
      if (managerRoutine.phase === "desk" && !managerRoutine.until) managerRoutine.until = now + 16;
      if (
        !holdingBatch &&
        !expectingStaff &&
        managerRoutine.phase === "desk" &&
        atDesk &&
        now >= managerRoutine.until &&
        pos.managerPatrol.length > 0
      ) {
        managerRoutine.phase = "patrol";
        managerRoutine.until = now + Math.max(28, pos.managerPatrol.length * 1.4);
      }
      if (managerRoutine.phase === "patrol" && now >= managerRoutine.until) managerRoutine.phase = "return";
      if (managerRoutine.phase === "patrol") {
        let target = pos.managerPatrol[managerRoutine.nextStop % pos.managerPatrol.length]!;
        if (Math.hypot(target.x - manager.root.position.x, target.z - manager.root.position.z) < 0.25) {
          managerRoutine.nextStop += 1;
          target = pos.managerPatrol[managerRoutine.nextStop % pos.managerPatrol.length]!;
        }
        stepResponderToward(manager, target, pos);
        manager.state = "idle";
      } else {
        stepResponderToward(manager, home, pos);
        manager.tRot = home.rot;
        manager.state = atDesk ? (receivingNow ? "receive" : "sit") : "idle";
      }
      manager.docMesh.visible = holdingBatch && atDesk;
    };
    const restroomReserved = (positions: OfficePositions): boolean => {
      if (npcRestroomVisitsRef.current.size > 0) return true;
      for (const p of leisurePlansRef.current.values()) {
        if (p.kind === "restroom" || p.kind === "washFace") return true;
      }
      // A visit can be interrupted by a sleep or task update while the actor is still inside.
      for (const actor of actorsRef.current.values()) {
        if (officeZone(actor.root.position, positions.floorPlan) === "restroom") return true;
      }
      return false;
    };
    const dustGeometry = new THREE.SphereGeometry(0.55, 8, 6);
    const dustMaterial = new THREE.MeshStandardMaterial({ color: "#d6d3cf", roughness: 1 });
    const sparkGeometry = new THREE.OctahedronGeometry(0.22);
    const sparkMaterial = new THREE.MeshBasicMaterial({ color: "#ffcf33" });
    const dropRingGeometry = new THREE.RingGeometry(0.14, 0.25, 24);
    const dropSparkGeometry = new THREE.OctahedronGeometry(0.055);
    const touchingPairs = new Map<string, [string, string]>();

    const spawnDeskDropEffect = (
      stop: SecretaryQueuedTask,
      secActor: ChibiActor,
      curPos: OfficePositions,
    ) => {
      if (stop.deskSlot === undefined) return;
      const stacks = curPos.deskStacks[stop.deskSlot];
      const chairPos = curPos.desks[stop.deskSlot];
      if (!stacks || stacks.length === 0 || !chairPos) return;
      const stackIdx = Math.max(0, Math.min(stacks.length - 1, stop.targetStackIndex ?? 0));
      const targetStack = stacks[stackIdx]!;
      const endPos = new THREE.Vector3();
      targetStack.updateWorldMatrix(true, false);
      targetStack.getWorldPosition(endPos);
      if (endPos.lengthSq() < 0.01) {
        endPos.set(chairPos.x - 0.95, 0.805, chairPos.z - 0.92 + 0.22);
      }

      const secRot = secActor.root.rotation.y;
      const startPos = new THREE.Vector3(
        secActor.root.position.x + Math.sin(secRot) * 0.42,
        0.94,
        secActor.root.position.z + Math.cos(secRot) * 0.42,
      );

      const group = new THREE.Group();
      const folder = buildPortfolioDocMesh("#f59e0b");
      folder.position.copy(startPos);
      folder.rotation.set(0.35, secRot, 0);
      group.add(folder);

      const ringMat = new THREE.MeshBasicMaterial({
        color: "#fbbf24",
        transparent: true,
        opacity: 0.85,
        side: THREE.DoubleSide,
        depthWrite: false,
      });
      const ring = new THREE.Mesh(dropRingGeometry, ringMat);
      ring.rotation.x = -Math.PI / 2;
      ring.position.set(endPos.x, endPos.y + 0.015, endPos.z);
      ring.visible = false;
      group.add(ring);

      const sparkMat = new THREE.MeshBasicMaterial({
        color: "#fde68a",
        transparent: true,
        opacity: 0.95,
      });
      const sparks: THREE.Mesh[] = [];
      for (let si = 0; si < 3; si++) {
        const sp = new THREE.Mesh(dropSparkGeometry, sparkMat);
        sp.position.set(endPos.x, endPos.y + 0.06, endPos.z);
        sp.visible = false;
        sparks.push(sp);
        group.add(sp);
      }

      scene.add(group);
      deskDropEffectsRef.current.push({
        group,
        folder,
        ring,
        ringMat,
        sparks,
        sparkMat,
        startPos,
        endPos,
        startRotY: secRot,
        endRotY: targetStack.rotation.y,
        elapsed: 0,
        duration: 0.88,
        landed: false,
        deskSlot: stop.deskSlot,
        targetStackIndex: stackIdx,
      });
    };

    const advanceSecretaryDelivery = (dt: number, now: number) => {
      const secretary = actorsRef.current.get("__secretary__");
      const curPos = positionsRef.current;
      if (!secretary || !curPos) return;

      const popNextMuseTaskStop = (): SecretaryQueuedTask | undefined => {
        let bestIdx = -1;
        for (let i = 0; i < secretaryQueueRef.current.length; i++) {
          const item = secretaryQueueRef.current[i]!;
          if (item.kind !== "muse_task") continue;
          if (bestIdx === -1) {
            bestIdx = i;
            continue;
          }
          const curBest = secretaryQueueRef.current[bestIdx]!;
          const rowA = Math.round((item.rowAisleZ ?? item.targetZ) * 10);
          const rowB = Math.round((curBest.rowAisleZ ?? curBest.targetZ) * 10);
          if (rowA < rowB || (rowA === rowB && item.targetX < curBest.targetX)) {
            bestIdx = i;
          }
        }
        if (bestIdx === -1) return undefined;
        return secretaryQueueRef.current.splice(bestIdx, 1)[0];
      };

      const startNextWave = (fromRowAisleZ?: number) => {
        if (secretaryQueueRef.current.length === 0) return false;
        const hasMuseTask = secretaryQueueRef.current.some((q) => q.kind === "muse_task");
        npcRestroomVisitsRef.current.delete("__secretary__");

        if (hasMuseTask) {
          const pickupWaypoints = buildSecretaryPath(
            secretary.root.position.x,
            secretary.root.position.z,
                        curPos.secretaryBossPickup,
            curPos,
            fromRowAisleZ,
          );
          secretaryDeliveryRef.current = {
            kind: "muse_task",
            waypoints: pickupWaypoints,
            wpIndex: 0,
            phase: "to_pickup",
            holdTimer: 0,
            holdDuration: 0.78,
            bubbleText: "📋 Đi giao việc",
          };
          secretary.docMesh.visible = false;
          secretary.state = "idle";
          setActorBubble(secretary, "📋 Đi giao việc", "assign");
          return true;
        }

        const nextReport = secretaryQueueRef.current.shift();
        if (!nextReport) return false;
        const pickupWaypoints = buildSecretaryPath(
          secretary.root.position.x,
          secretary.root.position.z,
                    curPos.secretaryBossPickup,
          curPos,
          fromRowAisleZ,
        );
        secretaryDeliveryRef.current = {
          kind: "approval_report",
          waypoints: pickupWaypoints,
          wpIndex: 0,
          phase: "to_pickup",
          holdTimer: 0,
          holdDuration: 2.4,
          bubbleText: nextReport.bubbleText,
          currentStop: nextReport,
          guestActorId: nextReport.guestActorId,
          guestReplyText: nextReport.guestReplyText,
        };
        secretary.docMesh.visible = false;
        secretary.state = "idle";
        setActorBubble(secretary, nextReport.bubbleText, "assign");
        return true;
      };

      if (!secretaryDeliveryRef.current) {
        if (!startNextWave()) {
          if (npcRestroomVisitsRef.current.has("__secretary__")) {
            return;
          }
          // Sit at Secretary's desk when idle
          secretary.tx = curPos.secretaryHome.seatX;
          secretary.tz = curPos.secretaryHome.seatZ;
          secretary.tRot = curPos.secretaryHome.rot;
          secretary.state = "sit";
          secretary.docMesh.visible = false;
          return;
        }
      }

      const deliv = secretaryDeliveryRef.current;
      if (!deliv) return;

      const beginHandover = () => {
        deliv.phase = "handing_over";
        deliv.holdDuration = deliv.kind === "approval_report" ? 2.4 : 0.78;
        deliv.holdTimer = deliv.holdDuration;
        secretary.state = "present";
        if (deliv.kind === "muse_task" && deliv.currentStop) {
          if (!deliv.dropSpawned) {
            deliv.dropSpawned = true;
            spawnDeskDropEffect(deliv.currentStop, secretary, curPos);
          }
          const hasMore = secretaryQueueRef.current.some((q) => q.kind === "muse_task");
          secretary.docMesh.visible = hasMore;
        } else {
          secretary.docMesh.visible = true;
          if (deliv.kind === "approval_report" && deliv.guestActorId && deliv.guestReplyText) {
            guestRepliesRef.current.set(deliv.guestActorId, {
              text: deliv.guestReplyText,
              until: now + 3.4,
              isApprovalOk: true,
            });
          }
        }
      };

      if (deliv.phase === "to_pickup") {
        const beginOutboundAfterPickup = () => {
          if (deliv.kind === "muse_task") {
            const firstStop = popNextMuseTaskStop();
            if (!firstStop) {
              secretaryDeliveryRef.current = null;
              return;
            }
            deliv.currentStop = firstStop;
            deliv.phase = "to_desk";
            deliv.waypoints = buildSecretaryPath(
              curPos.secretaryBossPickup.x,
              curPos.secretaryBossPickup.z,
                            { x: firstStop.targetX, z: firstStop.targetZ, rot: firstStop.targetRot },
              curPos,
              undefined,
              firstStop.rowAisleZ,
            );
            deliv.wpIndex = 0;
            deliv.dropSpawned = false;
            secretary.docMesh.visible = true;
            secretary.state = "present";
            setActorBubble(secretary, "📋 Đi giao việc", "assign");
          } else if (deliv.currentStop) {
            const stop = deliv.currentStop;
            deliv.phase = "to_desk";
            deliv.waypoints = buildSecretaryPath(
              curPos.secretaryBossPickup.x,
              curPos.secretaryBossPickup.z,
                            { x: stop.targetX, z: stop.targetZ, rot: stop.targetRot },
              curPos,
              undefined,
              stop.rowAisleZ,
            );
            deliv.wpIndex = 0;
            secretary.docMesh.visible = true;
            secretary.state = "present";
            setActorBubble(secretary, deliv.bubbleText, "assign");
          } else {
            secretaryDeliveryRef.current = null;
          }
        };

        const wp = deliv.waypoints[deliv.wpIndex];
        if (!wp) {
          beginOutboundAfterPickup();
          return;
        }
        secretary.tx = wp.x;
        secretary.tz = wp.z;
        if (wp.rot !== undefined) secretary.tRot = wp.rot;
        const dist = Math.hypot(
          wp.x - secretary.root.position.x,
          wp.z - secretary.root.position.z,
        );
        if (dist <= 0.16) {
          deliv.wpIndex += 1;
          if (deliv.wpIndex >= deliv.waypoints.length) {
            beginOutboundAfterPickup();
          }
        }
      } else if (deliv.phase === "to_desk") {
        const wp = deliv.waypoints[deliv.wpIndex];
        if (!wp) {
          beginHandover();
          return;
        }
        secretary.tx = wp.x;
        secretary.tz = wp.z;
        if (wp.rot !== undefined) secretary.tRot = wp.rot;
        const dist = Math.hypot(
          wp.x - secretary.root.position.x,
          wp.z - secretary.root.position.z,
        );
        if (dist <= 0.16) {
          deliv.wpIndex += 1;
          if (deliv.wpIndex >= deliv.waypoints.length) {
            beginHandover();
          }
        }
      } else if (deliv.phase === "handing_over") {
        deliv.holdTimer -= dt;
        if (deliv.holdTimer <= 0) {
          const finishedRowAisleZ = deliv.currentStop?.rowAisleZ;
          if (deliv.kind === "muse_task") {
            const nextStop = popNextMuseTaskStop();
            if (nextStop) {
              deliv.lastRowAisleZ = finishedRowAisleZ;
              deliv.currentStop = nextStop;
              deliv.phase = "to_desk";
              deliv.waypoints = buildSecretaryPath(
                secretary.root.position.x,
                secretary.root.position.z,
                                { x: nextStop.targetX, z: nextStop.targetZ, rot: nextStop.targetRot },
                curPos,
                finishedRowAisleZ,
                nextStop.rowAisleZ,
              );
              deliv.wpIndex = 0;
              deliv.dropSpawned = false;
              secretary.docMesh.visible = true;
              secretary.state = "present";
              setActorBubble(secretary, "📋 Đi giao việc", "assign");
              return;
            }
          }

          secretaryDeliveryRef.current = null;
          if (!startNextWave(finishedRowAisleZ)) {
            const returnWaypoints = buildSecretaryPath(
              secretary.root.position.x,
              secretary.root.position.z,
                            {
                x: curPos.secretaryHome.seatX,
                z: curPos.secretaryHome.seatZ,
                rot: curPos.secretaryHome.rot,
              },
              curPos,
              finishedRowAisleZ,
            );
            secretaryDeliveryRef.current = {
              kind: deliv.kind,
              waypoints: returnWaypoints,
              wpIndex: 0,
              phase: "returning",
              holdTimer: 0,
              holdDuration: 0,
              bubbleText: "",
            };
            secretary.docMesh.visible = false;
            secretary.state = "stand";
            setActorBubble(secretary, null);
          }
        }
      } else if (deliv.phase === "returning") {
        if (secretaryQueueRef.current.length > 0) {
          secretaryDeliveryRef.current = null;
          startNextWave();
          return;
        }
        const wp = deliv.waypoints[deliv.wpIndex];
        if (!wp) {
          secretaryDeliveryRef.current = null;
          secretary.tx = curPos.secretaryHome.seatX;
          secretary.tz = curPos.secretaryHome.seatZ;
          secretary.tRot = curPos.secretaryHome.rot;
          secretary.state = "sit";
          return;
        }
        secretary.tx = wp.x;
        secretary.tz = wp.z;
        const dist = Math.hypot(
          wp.x - secretary.root.position.x,
          wp.z - secretary.root.position.z,
        );
        if (dist <= 0.16) {
          deliv.wpIndex += 1;
          if (deliv.wpIndex >= deliv.waypoints.length) {
            secretaryDeliveryRef.current = null;
            secretary.tx = curPos.secretaryHome.seatX;
            secretary.tz = curPos.secretaryHome.seatZ;
            secretary.tRot = curPos.secretaryHome.rot;
            secretary.state = "sit";
            secretary.docMesh.visible = false;
          }
        }
      }
    };

    const advanceStaffResultDeliveries = (now: number, curPos: OfficePositions) => {
      resultDeliveriesRef.current.forEach((delivery, id) => {
        const actor = actorsRef.current.get(id);
        if (!actor) return;
        actor.tag.dataset.delivery = delivery.phase;
        actor.ty = 0;
        actor.docMesh.visible = delivery.phase !== "return";

        const runHandoverStep = (phase: "waiting" | "handover") => {
          actor.tx = curPos.managerFront.x;
          actor.tz = curPos.managerFront.z;
          actor.tRot = -Math.PI / 2;
          const presence = getManagerPresenceSnapshot(now, curPos);
          const step = stepStaffHandover(
            phase,
            delivery.holdUntil,
            now,
            presence,
            managerBatchRef.current,
            { key: delivery.handoverKey, memberId: id, label: delivery.label },
          );
          if (step.phase === "waiting") {
            delivery.phase = "waiting";
            actor.tag.dataset.delivery = "waiting";
            actor.state = "idle";
            setActorBubble(actor, "Đợi trưởng phòng về bàn", "chat");
          } else if (step.phase === "handover") {
            delivery.phase = "handover";
            delivery.holdUntil = step.holdUntil;
            actor.tag.dataset.delivery = "handover";
            actor.state = "present";
            setActorBubble(actor, "Bàn giao cho trưởng phòng", "present");
          } else {
            delivery.handedOver = true;
            actor.docMesh.visible = false;
            delivery.phase = "return";
            actor.tag.dataset.delivery = "return";
            delivery.route = officeRoute(curPos.floorPlan, curPos.managerFront, delivery.home);
            delivery.waypoint = 0;
            actor.state = "present";
            setActorBubble(actor, null);
          }
        };

        if (delivery.phase === "waiting" || delivery.phase === "handover") {
          runHandoverStep(delivery.phase);
          return;
        }

        actor.state = "present";
        const target = delivery.route[delivery.waypoint];
        if (target) {
          actor.tx = target.x;
          actor.tz = target.z;
          if (Math.hypot(actor.root.position.x - target.x, actor.root.position.z - target.z) < 0.18) {
            delivery.waypoint++;
          }
        } else if (delivery.phase === "outbound") {
          runHandoverStep("waiting");
        } else {
          resultDeliveriesRef.current.delete(id);
          delete actor.tag.dataset.delivery;
          actor.tx = delivery.home.x;
          actor.tz = delivery.home.z;
          actor.tRot = Math.PI;
          actor.state = "idle";
          actor.docMesh.visible = false;
          setActorBubble(actor, null);
        }
      });
    };

    const advanceManagerBossDelivery = (now: number) => {
      const manager = actorsRef.current.get("__manager__");
      const curPos = positionsRef.current;
      if (!manager || !curPos) return;

      let deliv = managerDeliveryRef.current;
      if (!deliv) {
        const managerCanLeave = canManagerDepartForBoss(getManagerPresenceSnapshot(now, curPos));
        const batch = tryStartManagerBossDelivery(managerBatchRef.current, now, managerCanLeave);
        if (!batch) return;
        deliv = {
          phase: "to_boss",
          route: officeRoute(curPos.floorPlan, manager.root.position, curPos.bossFront),
          wpIndex: 0,
          holdUntil: 0,
          batchCount: batch.length,
        };
        managerDeliveryRef.current = deliv;
        managerRoutine.phase = "desk";
        responderRoutes.delete("__manager__");
        manager.docMesh.visible = true;
        manager.state = "present";
        setActorBubble(manager, `Gom ${batch.length} tài nguyên mang sang sếp`, "present");
      }

      if (deliv.phase === "to_boss") {
        manager.docMesh.visible = true;
        manager.state = "present";
        const wp = deliv.route[deliv.wpIndex];
        if (!wp) {
          deliv.phase = "handover";
          deliv.holdUntil = now + 2.2;
          manager.tRot = Math.PI / 2;
          setActorBubble(manager, `Bàn giao ${deliv.batchCount} tài nguyên cho sếp`, "present");
          return;
        }
        manager.tx = wp.x;
        manager.tz = wp.z;
        if (Math.hypot(wp.x - manager.root.position.x, wp.z - manager.root.position.z) <= 0.18) {
          deliv.wpIndex += 1;
          if (deliv.wpIndex >= deliv.route.length) {
            deliv.phase = "handover";
            deliv.holdUntil = now + 2.2;
            manager.tRot = Math.PI / 2;
            setActorBubble(manager, `Bàn giao ${deliv.batchCount} tài nguyên cho sếp`, "present");
          }
        }
      } else if (deliv.phase === "handover") {
        manager.docMesh.visible = true;
        manager.state = "present";
        manager.tRot = Math.PI / 2;
        if (now >= deliv.holdUntil) {
          completeManagerBossDelivery(managerBatchRef.current);
          deliv.phase = "returning";
          deliv.route = officeRoute(curPos.floorPlan, curPos.bossFront, curPos.managerHome);
          deliv.wpIndex = 0;
          manager.docMesh.visible = managerBatchRef.current.holding.length > 0;
          manager.state = "idle";
          setActorBubble(manager, null);
        }
      } else {
        manager.state = "idle";
        manager.docMesh.visible = managerBatchRef.current.holding.length > 0;
        const wp = deliv.route[deliv.wpIndex];
        if (!wp) {
          managerDeliveryRef.current = null;
          manager.tx = curPos.managerHome.x;
          manager.tz = curPos.managerHome.z;
          manager.tRot = curPos.managerHome.rot;
          manager.state = "sit";
          managerRoutine.phase = "desk";
          managerRoutine.until = now + 16;
          responderRoutes.delete("__manager__");
          return;
        }
        manager.tx = wp.x;
        manager.tz = wp.z;
        if (Math.hypot(wp.x - manager.root.position.x, wp.z - manager.root.position.z) <= 0.18) {
          deliv.wpIndex += 1;
          if (deliv.wpIndex >= deliv.route.length) {
            managerDeliveryRef.current = null;
            manager.tx = curPos.managerHome.x;
            manager.tz = curPos.managerHome.z;
            manager.tRot = curPos.managerHome.rot;
            manager.state = "sit";
            managerRoutine.phase = "desk";
            managerRoutine.until = now + 16;
            responderRoutes.delete("__manager__");
          }
        }
      }
    };

    const advanceBarista = (now: number) => {
      const barista = actorsRef.current.get("__barista__");
      const curPos = positionsRef.current;
      if (!barista || !curPos) return;
      if (npcRestroomVisitsRef.current.has("__barista__")) return;

      const guests = curPos.loungeGuests;
      const tray = barista.accessories.tray;
      const isReacting = hostReplies.has("__barista__");
      const servingGuestCounter = [...guestSocialVisitsRef.current.values()].some(
        (v) => v.kind === "askBarista" && v.phase === "interact" && v.hostAvailable,
      );

      let service = baristaServiceRef.current;
      if (!service) {
        barista.tx = curPos.baristaHome.x;
        barista.tz = curPos.baristaHome.z;
        if (isReacting) {
          barista.state = "receive";
        } else {
          barista.tRot = curPos.baristaHome.rot;
          barista.state = "idle";
          setActorBubble(barista, null);
        }
        if (tray) tray.visible = false;
        if (servingGuestCounter) return;

        const order = [...leisurePlansRef.current].find(([, plan]) =>
          plan.phase === "rest" && !plan.cafeServed && isCafeOrder(plan.kind),
        );
        const orderKind = order?.[1].kind;
        if (order && orderKind && isCafeOrder(orderKind)) {
          const [id] = order;
          const handoff = curPos.cafeHandoff;
          service = {
            phase: "outbound",
            wpIndex: 0,
            until: 0,
            guestId: id,
            serveX: handoff.x,
            serveZ: handoff.z,
            serveRot: handoff.rot,
            line: CAFE_ORDERS[orderKind].serve,
            route: [curPos.cafeSupplies[orderKind], handoff],
            returnRoute: [curPos.baristaHome],
            isCounterOrder: true,
          };
          baristaServiceRef.current = service;
        } else if (!isReacting && guests.length > 0 && now >= nextBaristaServeRef.current) {
          const line = BARISTA_SERVE_LINES[Math.floor(Math.random() * BARISTA_SERVE_LINES.length)]!;
          type ServeCandidate = {
            id: string;
            serveX: number;
            serveZ: number;
            serveRot: number;
            isHost: boolean;
            route: OfficeWaypoint[];
          };
          const serviceExit = [
            { x: curPos.baristaHome.x, z: curPos.baristaPickup.z },
            curPos.baristaPickup,
          ];
          const serviceRoute = (x: number, z: number): OfficeWaypoint[] => [
            ...serviceExit,
            ...officeRoute(curPos.floorPlan, curPos.baristaPickup, { x, z }),
          ];
          const candidates: ServeCandidate[] = guests
            .filter((guestSpot) => {
              const gid = `__guest__${guestSpot.guestId}`;
              return !npcRestroomVisitsRef.current.has(gid) && !guestSocialVisitsRef.current.has(gid);
            })
            .map((guestSpot) => ({
              id: `__guest__${guestSpot.guestId}`,
              serveX: guestSpot.serveX,
              serveZ: guestSpot.serveZ,
              serveRot: guestSpot.serveRot,
              isHost: false,
              route: serviceRoute(guestSpot.serveX, guestSpot.serveZ),
            }));

          if (!bossApprovalAnnounceRef.current && !npcRestroomVisitsRef.current.has("__director__")) {
            const sx = curPos.bossFront.x;
            const sz = curPos.bossFront.z + 0.7;
            candidates.push({
              id: "__director__",
              serveX: sx,
              serveZ: sz,
              serveRot: Math.atan2(curPos.bossHome.x - sx, curPos.bossHome.z - sz),
              isHost: true,
              route: serviceRoute(sx, sz),
            });
          }
          if (!secretaryDeliveryRef.current && !npcRestroomVisitsRef.current.has("__secretary__")) {
            const sx = curPos.secretaryHome.deskX - 1.15;
            const sz = curPos.secretaryHome.deskZ;
            candidates.push({
              id: "__secretary__",
              serveX: sx,
              serveZ: sz,
              serveRot: Math.PI / 2,
              isHost: true,
              route: serviceRoute(sx, sz),
            });
          }
          if (candidates.length === 0) return;

          const picked = candidates[Math.floor(Math.random() * candidates.length)]!;
          const returnRoute = [...picked.route]
            .reverse()
            .slice(1)
            .concat({ x: curPos.baristaHome.x, z: curPos.baristaHome.z });

          service = {
            phase: "outbound",
            wpIndex: 0,
            until: 0,
            guestId: picked.id,
            serveX: picked.serveX,
            serveZ: picked.serveZ,
            serveRot: picked.serveRot,
            line,
            route: picked.route,
            returnRoute,
            isHost: picked.isHost,
          };
          baristaServiceRef.current = service;
        } else {
          return;
        }
      }

      if (service.phase === "outbound") {
        if (tray) tray.visible = true;
        barista.state = "present";
        setActorBubble(barista, service.isCounterOrder ? "Mình lấy đồ ngay." : service.line, "chat");
        const wp = service.route[service.wpIndex];
        if (!wp) {
          service.phase = "serve";
          service.until = now + 2.6;
          return;
        }
        barista.tx = wp.x;
        barista.tz = wp.z;
        if (Math.hypot(wp.x - barista.root.position.x, wp.z - barista.root.position.z) <= 0.16) {
          service.wpIndex += 1;
          if (service.wpIndex >= service.route.length) {
            service.phase = "serve";
            service.until = now + 2.6;
          }
        }
      } else if (service.phase === "serve") {
        if (tray) tray.visible = true;
        barista.tRot = service.serveRot;
        barista.state = "present";
        setActorBubble(barista, service.line, "chat");
        if (!service.thanked) {
          service.thanked = true;
          const thanks = GUEST_THANKS_LINES[Math.floor(Math.random() * GUEST_THANKS_LINES.length)]!;
          if (service.isCounterOrder) {
            const plan = leisurePlansRef.current.get(service.guestId);
            if (plan?.phase === "rest" && isCafeOrder(plan.kind)) {
              plan.cafeServed = true;
              plan.until = now + 6;
              plan.label = thanks;
              plan.labelUntil = now + 2.8;
            }
          } else if (service.isHost) {
            const busy =
              (service.guestId === "__director__" && bossApprovalAnnounceRef.current) ||
              (service.guestId === "__secretary__" && secretaryDeliveryRef.current);
            if (!busy) {
              hostReplies.set(service.guestId, { text: thanks, until: now + 2.8 });
            }
          } else {
            const existingReply = guestRepliesRef.current.get(service.guestId);
            if (!existingReply || (!existingReply.isApprovalOk && now >= existingReply.until)) {
              guestRepliesRef.current.set(service.guestId, { text: thanks, until: now + 2.8 });
            }
          }
        }
        if (now >= service.until) {
          service.phase = "return";
          service.wpIndex = 0;
          service.route = service.returnRoute;
          if (tray) tray.visible = false;
          setActorBubble(barista, null);
        }
      } else {
        if (tray) tray.visible = false;
        barista.state = "idle";
        setActorBubble(barista, null);
        const wp = service.route[service.wpIndex];
        if (!wp) {
          baristaServiceRef.current = null;
          nextBaristaServeRef.current = now + 38 + Math.random() * 27;
          barista.tx = curPos.baristaHome.x;
          barista.tz = curPos.baristaHome.z;
          barista.tRot = curPos.baristaHome.rot;
          return;
        }
        barista.tx = wp.x;
        barista.tz = wp.z;
        if (Math.hypot(wp.x - barista.root.position.x, wp.z - barista.root.position.z) <= 0.16) {
          service.wpIndex += 1;
          if (service.wpIndex >= service.route.length) {
            baristaServiceRef.current = null;
            nextBaristaServeRef.current = now + 38 + Math.random() * 27;
            barista.tx = curPos.baristaHome.x;
            barista.tz = curPos.baristaHome.z;
            barista.tRot = curPos.baristaHome.rot;
          }
        }
      }
    };

    const advanceNpcRestroomVisits = (now: number) => {
      const curPos = positionsRef.current;
      if (!curPos) return;

      // Advance active restroom visits
      npcRestroomVisitsRef.current.forEach((visit, id) => {
        const actor = actorsRef.current.get(id);
        if (!actor) {
          npcRestroomVisitsRef.current.delete(id);
          return;
        }
        if (visit.phase === "outbound") {
          actor.state = "idle";
          setActorBubble(actor, visit.line, "chat");
          const wp = visit.route[visit.wpIndex];
          if (!wp) {
            visit.phase = "rest";
            visit.until = now + 5 + Math.random() * 2.5;
            return;
          }
          actor.tx = wp.x;
          actor.tz = wp.z;
          if (Math.hypot(wp.x - actor.root.position.x, wp.z - actor.root.position.z) <= 0.18) {
            visit.wpIndex += 1;
            if (visit.wpIndex >= visit.route.length) {
              visit.phase = "rest";
              visit.until = now + 5 + Math.random() * 2.5;
            }
          }
        } else if (visit.phase === "rest") {
          actor.tRot = visit.targetRot;
          actor.state = visit.kind === "restroom" ? "sit" : "idle";
          setActorBubble(actor, visit.until - now > 2.2 ? visit.line : null, "chat");
          if (now >= visit.until) {
            visit.phase = "return";
            visit.wpIndex = 0;
            setActorBubble(actor, null);
          }
        } else {
          actor.state = "idle";
          setActorBubble(actor, null);
          const finishReturn = () => {
            npcRestroomVisitsRef.current.delete(id);
            actor.tx = visit.homePos.x;
            actor.tz = visit.homePos.z;
            actor.tRot = visit.homeRot;
            actor.state = id === "__barista__"
              ? (curPos.loungeGuests.length === 0 ? "sleep" : "idle")
              : id === "__guard__"
                ? "sleep"
                : "sit";
            if (id === "__manager__") {
              managerRoutine.phase = "desk";
              managerRoutine.until = now + 16;
              responderRoutes.delete("__manager__");
            } else if (id === "__guard__") {
              responderRoutes.delete("__guard__");
            }
            nextNpcRestroomRef.current.set(id, now + npcRestroomDelay(id === "__director__" ? 160 : 95, 60, now - visit.startedAt));
          };
          const wp = visit.returnRoute[visit.wpIndex];
          if (!wp) {
            finishReturn();
            return;
          }
          actor.tx = wp.x;
          actor.tz = wp.z;
          if (Math.hypot(wp.x - actor.root.position.x, wp.z - actor.root.position.z) <= 0.18) {
            visit.wpIndex += 1;
            if (visit.wpIndex >= visit.returnRoute.length) {
              finishReturn();
            }
          }
        }
      });

      // Keep restroom occupancy low (1 NPC or Muse inside at a time)
      if (restroomReserved(curPos)) return;

      const tryStartVisit = (
        id: string,
        role: "director" | "secretary" | "manager" | "barista" | "guard" | "guest",
        homePos: OfficeWaypoint,
        homeRot: number,
        canLeave: boolean,
        staggerOffset: number,
      ) => {
        if (!nextNpcRestroomRef.current.has(id)) {
          nextNpcRestroomRef.current.set(id, now + npcRestroomDelay(staggerOffset + (role === "director" ? 120 : 65), 40));
        }
        if (!canLeave || now < nextNpcRestroomRef.current.get(id)!) return false;
        const kind: "restroom" | "washFace" = Math.random() < 0.65 ? "restroom" : "washFace";
        const target = kind === "restroom" ? curPos.restroom.toilet : curPos.restroom.sink;
        const lines = NPC_RESTROOM_LINES[kind];
        const line = lines[Math.floor(Math.random() * lines.length)]!;
        const { outbound, returnRoute } = buildNpcRestroomRoute(role, homePos, target, curPos);
        npcRestroomVisitsRef.current.set(id, {
          startedAt: now,
          kind,
          phase: "outbound",
          route: outbound,
          returnRoute,
          wpIndex: 0,
          until: 0,
          targetRot: target.rot,
          homePos,
          homeRot,
          line,
        });
        return true;
      };

      const directorBusy =
        Boolean(bossApprovalAnnounceRef.current) ||
        directorStateRef.current.liveStatus === "thinking" ||
        directorStateRef.current.liveStatus === "assigning" ||
        baristaServiceRef.current?.guestId === "__director__";
      if (
        tryStartVisit(
          "__director__",
          "director",
          { x: curPos.bossHome.x, z: curPos.bossHome.z },
          curPos.bossHome.rot,
          !directorBusy,
          16,
        )
      ) {
        return;
      }

      const secretaryActiveWithGuest = [...guestSocialVisitsRef.current.values()].some(
        (v) => v.kind === "askSecretary",
      );
      const secretaryBusy =
        Boolean(secretaryDeliveryRef.current) ||
        secretaryQueueRef.current.length > 0 ||
        baristaServiceRef.current?.guestId === "__secretary__" ||
        secretaryActiveWithGuest;
      if (
        tryStartVisit(
          "__secretary__",
          "secretary",
          { x: curPos.secretaryHome.seatX, z: curPos.secretaryHome.seatZ },
          curPos.secretaryHome.rot,
          !secretaryBusy,
          24,
        )
      ) {
        return;
      }

      const managerActor = actorsRef.current.get("__manager__");
      const managerBusy =
        Boolean(managerDeliveryRef.current) ||
        managerBatchRef.current.holding.length > 0 ||
        hasPendingStaffHandover() ||
        Boolean(managerActor?.tag.dataset.intervention) ||
        now < scoldUntil.__manager__;
      if (
        tryStartVisit(
          "__manager__",
          "manager",
          { x: curPos.managerHome.x, z: curPos.managerHome.z },
          curPos.managerHome.rot,
          !managerBusy,
          34,
        )
      ) {
        return;
      }

      const baristaBusy =
        Boolean(baristaServiceRef.current) ||
        hostReplies.has("__barista__") ||
        [...leisurePlansRef.current.values()].some((p) => p.kind === "teaseBarista" || isCafeOrder(p.kind)) ||
        [...guestSocialVisitsRef.current.values()].some((v) => v.kind === "askBarista");
      if (
        tryStartVisit(
          "__barista__",
          "barista",
          { x: curPos.baristaHome.x, z: curPos.baristaHome.z },
          curPos.baristaHome.rot,
          !baristaBusy,
          44,
        )
      ) {
        return;
      }

      const guardActor = actorsRef.current.get("__guard__");
      const guardBusy =
        Boolean(guardActor?.tag.dataset.intervention) ||
        now < scoldUntil.__guard__ ||
        hostReplies.has("__guard__") ||
        [...guestSocialVisitsRef.current.values()].some((v) => v.kind === "greetGuard");
      if (
        tryStartVisit(
          "__guard__",
          "guard",
          { x: curPos.guardHome.x, z: curPos.guardHome.z },
          curPos.guardHome.rot,
          !guardBusy,
          54,
        )
      ) {
        return;
      }

      for (const guestSpot of curPos.loungeGuests) {
        const guestId = `__guest__${guestSpot.guestId}`;
        const guestBusy =
          guestRepliesRef.current.has(guestId) ||
          guestSocialVisitsRef.current.has(guestId) ||
          baristaServiceRef.current?.guestId === guestId ||
          secretaryDeliveryRef.current?.guestActorId === guestId;
        if (
          tryStartVisit(
            guestId,
            "guest",
            { x: guestSpot.seatX, z: guestSpot.seatZ },
            guestSpot.seatRot,
            !guestBusy,
            14,
          )
        ) {
          break;
        }
      }
    };

    const advanceGuestSocialActions = (now: number) => {
      const curPos = positionsRef.current;
      if (!curPos) return;

      const checkHostAvailable = (kind: GuestSocialKind): boolean => {
        if (kind === "askSecretary") {
          const sec = actorsRef.current.get("__secretary__");
          if (!sec) return false;
          if (
            secretaryDeliveryRef.current ||
            secretaryQueueRef.current.length > 0 ||
            npcRestroomVisitsRef.current.has("__secretary__") ||
            baristaServiceRef.current?.guestId === "__secretary__"
          ) {
            return false;
          }
          return Math.hypot(sec.root.position.x - curPos.secretaryHome.seatX, sec.root.position.z - curPos.secretaryHome.seatZ) <= 0.85;
        }
        if (kind === "greetGuard") {
          const guardActor = actorsRef.current.get("__guard__");
          if (!guardActor) return false;
          if (
            npcRestroomVisitsRef.current.has("__guard__") ||
            Boolean(guardActor.tag.dataset.intervention) ||
            now < scoldUntil.__guard__
          ) {
            return false;
          }
          return Math.hypot(guardActor.root.position.x - curPos.guardHome.x, guardActor.root.position.z - curPos.guardHome.z) <= 0.85;
        }
        const barista = actorsRef.current.get("__barista__");
        if (!barista) return false;
        const counterOrderWaiting = [...leisurePlansRef.current.values()].some(
          (p) => p.phase === "rest" && isCafeOrder(p.kind) && !p.cafeServed,
        );
        if (
          npcRestroomVisitsRef.current.has("__barista__") ||
          Boolean(baristaServiceRef.current) ||
          hostReplies.has("__barista__") ||
          counterOrderWaiting
        ) {
          return false;
        }
        return Math.hypot(barista.root.position.x - curPos.baristaHome.x, barista.root.position.z - curPos.baristaHome.z) <= 0.85;
      };

      guestSocialVisitsRef.current.forEach((visit, id) => {
        const actor = actorsRef.current.get(id);
        if (!actor) {
          guestSocialVisitsRef.current.delete(id);
          return;
        }
        const copy = GUEST_SOCIAL_COPY[visit.kind];
        if (visit.phase === "outbound") {
          actor.state = "idle";
          setActorBubble(actor, copy.intent, "chat");
          const enterInteract = () => {
            visit.phase = "interact";
            const available = checkHostAvailable(visit.kind);
            visit.hostAvailable = available;
            if (available) {
              visit.until = now + 3.4;
              const hostId =
                visit.kind === "askSecretary"
                  ? "__secretary__"
                  : visit.kind === "greetGuard"
                    ? "__guard__"
                    : "__barista__";
              hostReplies.set(hostId, { text: visit.replyLine, until: now + 3.2 });
              if (visit.kind === "askBarista") {
                visit.served = true;
                const barista = actorsRef.current.get("__barista__");
                if (barista) {
                  barista.tRot = Math.atan2(
                    actor.root.position.x - barista.root.position.x,
                    actor.root.position.z - barista.root.position.z,
                  );
                }
              }
            } else {
              visit.until = now + 2.4;
            }
          };
          const wp = visit.route[visit.wpIndex];
          if (!wp) {
            enterInteract();
            return;
          }
          actor.tx = wp.x;
          actor.tz = wp.z;
          if (Math.hypot(wp.x - actor.root.position.x, wp.z - actor.root.position.z) <= 0.18) {
            visit.wpIndex += 1;
            if (visit.wpIndex >= visit.route.length) {
              enterInteract();
            }
          }
        } else if (visit.phase === "interact") {
          actor.tRot = visit.targetRot;
          if (visit.hostAvailable) {
            actor.state = "receive";
            setActorBubble(actor, visit.askLine, "chat");
          } else {
            actor.state = "idle";
            setActorBubble(actor, visit.busyLine, "chat");
          }
          if (now >= visit.until) {
            visit.phase = "return";
            visit.wpIndex = 0;
            setActorBubble(actor, null);
          }
        } else {
          actor.state = "idle";
          setActorBubble(actor, null);
          const finishReturn = () => {
            guestSocialVisitsRef.current.delete(id);
            actor.tx = visit.homePos.x;
            actor.tz = visit.homePos.z;
            actor.tRot = visit.homeRot;
            actor.state = "sit";
            nextGuestSocialRef.current.set(
              `${id}::${visit.kind}`,
              now + nextGuestSocialDelay(visit.kind, false, now - visit.startedAt),
            );
          };
          const wp = visit.returnRoute[visit.wpIndex];
          if (!wp) {
            finishReturn();
            return;
          }
          actor.tx = wp.x;
          actor.tz = wp.z;
          if (Math.hypot(wp.x - actor.root.position.x, wp.z - actor.root.position.z) <= 0.18) {
            visit.wpIndex += 1;
            if (visit.wpIndex >= visit.returnRoute.length) {
              finishReturn();
            }
          }
        }
      });

      const activeKindsByOthers = new Set<GuestSocialKind>();
      for (const v of guestSocialVisitsRef.current.values()) {
        activeKindsByOthers.add(v.kind);
      }

      for (const guestSpot of curPos.loungeGuests) {
        const guestId = `__guest__${guestSpot.guestId}`;
        const guestBusy =
          npcRestroomVisitsRef.current.has(guestId) ||
          guestSocialVisitsRef.current.has(guestId) ||
          guestRepliesRef.current.has(guestId) ||
          baristaServiceRef.current?.guestId === guestId ||
          secretaryDeliveryRef.current?.guestActorId === guestId;
        if (guestBusy) continue;

        const kind = pickDueGuestSocialAction(guestId, now, nextGuestSocialRef.current, activeKindsByOthers);
        if (!kind) continue;

        const homePos = { x: guestSpot.seatX, z: guestSpot.seatZ };
        const target =
          kind === "askSecretary"
            ? { x: curPos.secretaryHome.deskX - 1.15, z: curPos.secretaryHome.deskZ + 0.5 }
            : kind === "greetGuard"
              ? { x: curPos.guardHome.x - 1.0, z: curPos.guardHome.z - 0.5 }
              : { x: curPos.cafeOrder.x, z: curPos.cafeOrder.z };
        const targetRot =
          kind === "askSecretary"
            ? Math.PI / 2
            : kind === "greetGuard"
              ? Math.atan2(curPos.guardHome.x - target.x, curPos.guardHome.z - target.z)
              : curPos.cafeOrder.rot;
        const { outbound, returnRoute } = buildGuestPath(homePos, target, curPos);
        const copy = GUEST_SOCIAL_COPY[kind];
        guestSocialVisitsRef.current.set(guestId, {
          startedAt: now,
          kind,
          phase: "outbound",
          route: outbound,
          returnRoute,
          wpIndex: 0,
          until: 0,
          targetRot,
          homePos,
          homeRot: guestSpot.seatRot,
          askLine: copy.ask[Math.floor(Math.random() * copy.ask.length)]!,
          replyLine: copy.reply[Math.floor(Math.random() * copy.reply.length)]!,
          busyLine: copy.busyOrAway[Math.floor(Math.random() * copy.busyOrAway.length)]!,
        });
        activeKindsByOthers.add(kind);
      }
    };

    const animate = () => {
      if (disposed || document.hidden) {
        rafId = 0;
        return;
      }
      rafId = requestAnimationFrame(animate);
      const perfMs = performance.now();
      const dt = Math.min(0.1, Math.max(0.001, (perfMs - lastPerfMs) / 1000));
      lastPerfMs = perfMs;
      elapsedTime += dt;
      const t = elapsedTime;
      const cw = viewW;
      const ch = viewH;
      const now = perfMs / 1000;
      const positions = positionsRef.current;
      if (!positions) return;

      const glide = cameraGlideRef.current;
      if (glide) {
        const rawP = Math.min(1, (now - glide.startTime) / glide.duration);
        const ease = 1 - Math.pow(1 - rawP, 4);
        camera.position.lerpVectors(glide.fromPos, glide.toPos, ease);
        controls.target.lerpVectors(glide.fromTarget, glide.toTarget, ease);
        if (rawP >= 1) {
          cameraGlideRef.current = null;
        }
      }
      controls.update();

      // Director approval announcement state
      const dirActor = actorsRef.current.get("__director__");
      if (dirActor) {
        const announce = bossApprovalAnnounceRef.current;
        const dState = directorStateRef.current;
        const dirUrgent =
          Boolean(announce && now < announce.until) ||
          dState.liveStatus === "thinking" ||
          dState.liveStatus === "assigning";
        if (dirUrgent && npcRestroomVisitsRef.current.has("__director__")) {
          npcRestroomVisitsRef.current.delete("__director__");
          dirActor.tx = positions.bossHome.x;
          dirActor.tz = positions.bossHome.z;
        }
        if (announce && now < announce.until) {
          dirActor.state = "assign";
          dirActor.tRot = positions.bossHome.rot + 0.45;
          setActorBubble(dirActor, announce.text, "assign");
        } else {
          if (announce && now >= announce.until) bossApprovalAnnounceRef.current = null;
          if (!npcRestroomVisitsRef.current.has("__director__")) {
            dirActor.tx = positions.bossHome.x;
            dirActor.tz = positions.bossHome.z;
            if (dState.liveStatus === "assigning" || dState.liveStatus === "speaking") {
              dirActor.state = "assign";
              dirActor.tRot = positions.bossHome.rot + 0.45;
            } else if (dState.liveStatus === "thinking") {
              dirActor.state = "thinking";
              dirActor.tRot = positions.bossHome.rot;
            } else {
              dirActor.state = "sit";
              dirActor.tRot = positions.bossHome.rot;
            }
            if (!hostReplies.has("__director__")) {
              setActorBubble(dirActor, dState.bubbleText, dState.bubbleKind);
            }
          }
        }
      }

      advanceStaffResultDeliveries(now, positions);
      advanceSecretaryDelivery(dt, now);
      advanceManagerBossDelivery(now);
      advanceBarista(now);
      advanceNpcRestroomVisits(now);
      advanceGuestSocialActions(now);

      const returnFromBreak = (plan: LeisurePlan) => {
        plan.phase = "return";
        plan.route = [...plan.route].reverse().slice(1).concat(plan.home);
        plan.waypoint = 0;
      };

      idleHomesRef.current.forEach((home, id) => {
        const actor = actorsRef.current.get(id);
        if (!actor) return;
        let plan = leisurePlansRef.current.get(id);
        if (!nextLeisureRef.current.has(id)) nextLeisureRef.current.set(id, now + 3 + Math.random() * 9);
        if (!plan && now >= nextLeisureRef.current.get(id)!) {
          let peerEntry: [string, OfficeWaypoint] | undefined;
          for (const entry of idleHomesRef.current) {
            const [peerId, peerHome] = entry;
            if (
              peerId !== id &&
              !leisurePlansRef.current.has(peerId) &&
              Math.abs(peerHome.z - home.z) < 1 &&
              Math.abs(peerHome.x - home.x) < 5
            ) {
              peerEntry = entry;
              break;
            }
          }
          const cafeOccupied = [...leisurePlansRef.current.values()].some((plan) => isCafeOrder(plan.kind));
          const restroomOccupied = restroomReserved(positions);
          const activities: LeisureKind[] = [
            "walk", "window", "guard", "sneak", "secretary", "boss", "leaves", "teaseBarista",
          ];
          if (!cafeOccupied) activities.push("drink", "coffee", "snack");
          if (!restroomOccupied && Math.random() < 0.25) activities.push("restroom", "washFace");
          const kind: LeisureKind =
            Math.random() < 0.25 && peerEntry
              ? "chat"
              : activities[Math.floor(Math.random() * activities.length)]!;
          const aisleX = Math.min(positions.floorPlan.workAisleX, home.x + 1.65);
          const plant =
            positions.plants.length > 0
              ? positions.plants[Math.floor(Math.random() * positions.plants.length)]!
              : { x: positions.bounds.minX + 1.2, z: positions.bounds.minZ + 1.2 };
          const windowView =
            positions.windows.length > 0
              ? positions.windows[Math.floor(Math.random() * positions.windows.length)]!
              : { x: (positions.bounds.minX + positions.floorPlan.splitX) / 2, z: positions.bounds.minZ + 1.6, view: null as unknown as THREE.Mesh };

          const destination: OfficeWaypoint =
            kind === "chat" && peerEntry
              ? { x: (home.x + peerEntry[1].x) / 2, z: home.z + 1.6 }
              : isCafeOrder(kind)
                ? positions.cafeOrder
                    : kind === "guard"
                      ? { x: positions.guardHome.x - 1.1, z: positions.guardHome.z - 0.6 }
                      : kind === "sneak"
                        ? { x: positions.sneakPoint.x, z: positions.sneakPoint.z }
                        : kind === "secretary"
                          ? { x: positions.secretaryHome.deskX - 1.15, z: positions.secretaryHome.deskZ + 0.5 }
                          : kind === "boss"
                            ? { x: positions.bossFront.x, z: positions.bossFront.z }
                            : kind === "leaves"
                              ? { x: plant.x + (plant.x < positions.bounds.minX + 2 ? 0.8 : -0.8), z: plant.z + 0.5 }
                              : kind === "teaseBarista"
                                ? { x: positions.baristaTeasePoint.x, z: positions.baristaTeasePoint.z }
                                : kind === "restroom"
                                  ? { x: positions.restroom.toilet.x, z: positions.restroom.toilet.z }
                                  : kind === "washFace"
                                    ? { x: positions.restroom.sink.x, z: positions.restroom.sink.z }
                                    : kind === "window"
                                      ? { x: windowView.x, z: windowView.z }
                                      : {
                                          x: aisleX,
                                          z: [
                                            positions.bounds.minZ + 2.6,
                                            positions.floorPlan.workAisleZ,
                                            home.z + 1.75,
                                          ][Math.floor(Math.random() * 3)]!,
                                        };

          const facing =
            kind === "window"
              ? Math.PI
              : isCafeOrder(kind)
                ? positions.cafeOrder.rot
                    : kind === "teaseBarista"
                      ? positions.baristaTeasePoint.rot
                      : kind === "restroom"
                        ? positions.restroom.toilet.rot
                        : kind === "washFace"
                          ? positions.restroom.sink.rot
                          : 0;

          const route = officeRoute(positions.floorPlan, home, destination);

          plan = {
            kind,
            home,
            waypoint: 0,
            phase: "outbound",
            until: 0,
            facing,
            labelUntil: now + 3,
            route,
          };
          leisurePlansRef.current.set(id, plan);
          if (kind === "chat" && peerEntry) {
            leisurePlansRef.current.set(peerEntry[0], {
              kind,
              home: peerEntry[1],
              waypoint: 0,
              phase: "outbound",
              until: 0,
              facing: Math.PI,
              labelUntil: now + 3,
              route: [{ x: peerEntry[1].x, z: peerEntry[1].z + 1.6 }, { x: destination.x + 0.7, z: destination.z }],
            });
          }
        }
        if (!plan) return;
        actor.tag.dataset.leisure = plan.kind;
        actor.tag.dataset.leisurePhase = plan.phase;
        actor.ty = 0;
        actor.state = "idle";
        if (plan.phase === "rest") {
          if (!plan.replied && (plan.kind === "boss" || plan.kind === "secretary" || plan.kind === "guard")) {
            plan.until = Math.max(plan.until, now + 3.5);
            const hostId =
              plan.kind === "boss" ? "__director__" : plan.kind === "secretary" ? "__secretary__" : "__guard__";
            const host = actorsRef.current.get(hostId);
            const busy =
              (plan.kind === "secretary" && (Boolean(secretaryDeliveryRef.current) || npcRestroomVisitsRef.current.has("__secretary__"))) ||
              (plan.kind === "boss" && (Boolean(bossApprovalAnnounceRef.current) || npcRestroomVisitsRef.current.has("__director__")));
            if (host && !busy && host.root.position.distanceTo(actor.root.position) < 4.5) {
              const lines = HOST_REPLIES[plan.kind];
              hostReplies.set(hostId, { text: lines[Math.floor(Math.random() * lines.length)]!, until: now + 3 });
              plan.replied = true;
            }
          }
          actor.tRot = plan.facing;
          if (plan.kind === "chat" || plan.kind === "guard" || plan.kind === "secretary" || plan.kind === "boss") {
            actor.state = "receive";
          }
          if (plan.kind === "restroom") actor.state = "sit";
          if (plan.kind === "secretary" || plan.kind === "boss") {
            const host = actorsRef.current.get(plan.kind === "secretary" ? "__secretary__" : "__director__");
            if (host) {
              actor.tRot = Math.atan2(
                host.root.position.x - actor.root.position.x,
                host.root.position.z - actor.root.position.z,
              );
            }
          }
          if (plan.kind === "teaseBarista") {
            if (Number.isFinite(plan.until)) {
              const guardActor = actorsRef.current.get("__guard__");
              if (guardActor) {
                actor.tRot = Math.atan2(
                  guardActor.root.position.x - actor.root.position.x,
                  guardActor.root.position.z - actor.root.position.z,
                );
              }
              actor.state = "sad";
            } else {
              actor.state = "cheer";
            }
          }
          if (
            plan.kind === "guard" ||
            plan.kind === "sneak" ||
            (plan.kind === "leaves" && Number.isFinite(plan.until))
          ) {
            const responder = actorsRef.current.get(incidentResponder(plan.kind, actor, positions));
            if (responder) {
              actor.tRot = Math.atan2(
                responder.root.position.x - actor.root.position.x,
                responder.root.position.z - actor.root.position.z,
              );
            }
            if ((plan.kind === "sneak" || plan.kind === "leaves") && Number.isFinite(plan.until)) actor.state = "sad";
          }
          if (isCafeOrder(plan.kind)) {
            actor.state = plan.cafeServed ? "thinking" : "receive";
          }
          if (plan.kind === "fight") {
            const peer = actorsRef.current.get(plan.peerId ?? "");
            if (!peer || leisurePlansRef.current.get(plan.peerId ?? "")?.kind !== "fight") {
              returnFromBreak(plan);
            } else {
              actor.tRot = Math.atan2(
                peer.root.position.x - actor.root.position.x,
                peer.root.position.z - actor.root.position.z,
              );
              actor.state = "cheer";
            }
          }
          if (now >= plan.until) {
            returnFromBreak(plan);
          }
        } else {
          const target = plan.route[plan.waypoint];
          if (target) {
            actor.tx = target.x;
            actor.tz = target.z;
            if (Math.hypot(actor.root.position.x - target.x, actor.root.position.z - target.z) < 0.18) {
              plan.waypoint++;
            }
          } else if (plan.phase === "outbound") {
            plan.phase = "rest";
            plan.until =
              plan.kind === "sneak" || plan.kind === "leaves" || plan.kind === "teaseBarista"
                ? Infinity
                : now + 5 + Math.random() * 10;
            if (isCafeOrder(plan.kind)) {
              plan.until = Infinity;
              plan.label = CAFE_ORDERS[plan.kind].ask;
              plan.labelUntil = Infinity;
            }
            if (plan.kind === "teaseBarista") {
              plan.labelUntil = now + 3.5;
              const barista = actorsRef.current.get("__barista__");
              if (barista && !baristaServiceRef.current) {
                const reaction =
                  BARISTA_REACTIONS[Math.floor(Math.random() * BARISTA_REACTIONS.length)]!;
                hostReplies.set("__barista__", { text: reaction, until: now + 3.5 });
                barista.tRot = Math.atan2(
                  actor.root.position.x - barista.root.position.x,
                  actor.root.position.z - barista.root.position.z,
                );
              }
            }
            if (plan.kind === "window" && positions.windows.length > 0) {
              const view = positions.windows.reduce((nearest, item) =>
                Math.abs(item.x - actor.root.position.x) < Math.abs(nearest.x - actor.root.position.x) ? item : nearest,
              );
              const choices = view.view?.userData.scenery as THREE.Texture[] | undefined;
              if (choices && choices.length > 0) {
                (view.view.material as THREE.MeshBasicMaterial).map =
                  choices[Math.floor(Math.random() * choices.length)]!;
              }
            }
          } else {
            leisurePlansRef.current.delete(id);
            delete actor.tag.dataset.leisure;
            delete actor.tag.dataset.leisurePhase;
            nextLeisureRef.current.set(id, now + 15 + Math.random() * 30);
            actor.tx = home.x;
            actor.tz = home.z;
            actor.tRot = Math.PI;
            setActorBubble(actor, null);
          }
        }
        if (leisurePlansRef.current.has(id)) {
          setActorBubble(actor, now < plan.labelUntil ? plan.label ?? LEISURE_LABELS[plan.kind] : null, "chat");
        }
      });

      // Separation check before another encounter can be rolled
      touchingPairs.forEach(([id, peerId], key) => {
        const actor = actorsRef.current.get(id);
        const peer = actorsRef.current.get(peerId);
        if (!actor || !peer || actor.root.position.distanceTo(peer.root.position) > 1.6) touchingPairs.delete(key);
      });
      activeWalkers.length = 0;
      for (const [id, plan] of leisurePlansRef.current) {
        if (plan.kind === "fight" || plan.phase === "rest" || resultDeliveriesRef.current.has(id)) continue;
        const actor = actorsRef.current.get(id);
        if (!actor) continue;
        if (Math.hypot(actor.tx - actor.root.position.x, actor.tz - actor.root.position.z) > 0.08) {
          activeWalkers.push([id, plan, actor]);
        }
      }
      for (let a = 0; a < activeWalkers.length; a++) {
        const [id, plan, actor] = activeWalkers[a]!;
        if (plan.phase === "rest") continue;
        for (let b = a + 1; b < activeWalkers.length; b++) {
          const [peerId, peerPlan, peer] = activeWalkers[b]!;
          if (peerPlan.phase === "rest") continue;
          const pairKey = id < peerId ? `${id}\0${peerId}` : `${peerId}\0${id}`;
          if (touchingPairs.has(pairKey) || actor.root.position.distanceTo(peer.root.position) > 1.15) {
            continue;
          }
          touchingPairs.set(pairKey, [id, peerId]);
          const kind = Math.random() < 0.7 ? "chat" : "fight";
          for (const [participant, activity, other] of [
            [actor, plan, peer],
            [peer, peerPlan, actor],
          ] as const) {
            activity.kind = kind;
            activity.phase = "rest";
            activity.peerId = other.id;
            activity.until = kind === "fight" ? Infinity : now + 8;
            activity.fightUntil = kind === "fight" ? now + 10 : undefined;
            activity.labelUntil = now + 3;
            activity.label = undefined;
            activity.facing = Math.atan2(
              other.root.position.x - participant.root.position.x,
              other.root.position.z - participant.root.position.z,
            );
            participant.tx = participant.root.position.x;
            participant.tz = participant.root.position.z;
            participant.tag.dataset.leisure = kind;
            setActorBubble(participant, LEISURE_LABELS[kind], "chat");
          }
          break;
        }
      }

      // One response per role, so independent incidents in different rooms can resolve together.
      const guard = actorsRef.current.get("__guard__");
      for (const responderId of ["__manager__", "__guard__"] as const) {
        const responder = actorsRef.current.get(responderId);
        if (!responder) continue;
        if (responderId === "__manager__" && managerDeliveryRef.current) continue;
        let incident: { visitor: ChibiActor; plan: LeisurePlan; priority: number } | undefined;
        for (const [id, plan] of leisurePlansRef.current) {
          if (plan.phase !== "rest") continue;
          const priority = plan.kind === "fight" ? 5 : plan.kind === "leaves" ? 4 :
            plan.kind === "teaseBarista" ? 3 : plan.kind === "sneak" ? 2 : plan.kind === "guard" ? 1 : 0;
          if (priority <= (incident?.priority ?? 0)) continue;
          const visitor = actorsRef.current.get(id);
          if (!visitor || incidentResponder(plan.kind, visitor, positions) !== responderId) continue;
          // When two agents stop on opposite sides of a doorway, only one role handles the pair.
          if (plan.kind === "fight" && plan.peerId && id > plan.peerId &&
              leisurePlansRef.current.get(plan.peerId)?.kind === "fight") continue;
          incident = { visitor, plan, priority };
        }
        if (incident) {
          if (npcRestroomVisitsRef.current.delete(responderId)) {
            responderRoutes.delete(responderId);
          }
          const { visitor, plan } = incident;
          const origin = visitor.root.position;
          const room = officeZone(origin, positions.floorPlan);
          const nearby = { x: origin.x + (plan.kind === "teaseBarista" ? 0.9 : -0.55), z: origin.z + 0.8 };
          const withinBounds =
            nearby.x >= positions.bounds.minX + 0.35 && nearby.x <= positions.bounds.maxX - 0.35 &&
            nearby.z >= positions.bounds.minZ + 0.35 && nearby.z <= positions.bounds.maxZ - 0.35;
          const destination = withinBounds && officeZone(nearby, positions.floorPlan) === room
            ? nearby : { x: origin.x, z: origin.z };
          stepResponderToward(responder, destination, positions);
          responder.state = "receive";
          responder.tag.dataset.intervention = plan.kind;
          responder.tRot = Math.atan2(origin.x - responder.root.position.x, origin.z - responder.root.position.z);
          const arrived = Math.hypot(destination.x - responder.root.position.x, destination.z - responder.root.position.z) < 0.4;
          if (arrived && !Number.isFinite(plan.until) && now >= (plan.fightUntil ?? 0)) {
            const scold = plan.kind === "leaves" || plan.kind === "teaseBarista";
            const name = responderId === "__manager__" ? "Trưởng phòng" : "Bảo vệ";
            const label = plan.kind === "fight" ? `${name} can ngăn, về bàn thôi` :
              scold ? `${name} nhắc nhở, về bàn thôi` : `Bị ${name.toLowerCase()} chặn, về bàn thôi`;
            if (scold) scoldUntil[responderId] = now + 3;
            plan.until = now + (scold ? 3 : 2);
            plan.labelUntil = now + 3;
            plan.label = label;
            setActorBubble(visitor, label, "chat");
            const peerPlan = leisurePlansRef.current.get(plan.peerId ?? "");
            if (peerPlan?.kind === "fight") {
              peerPlan.until = now + 2;
              peerPlan.label = label;
              peerPlan.labelUntil = now + 3;
            }
            responder.tag.dataset.intervention = `resolved-${visitor.id}`;
          }
          if (responderId === "__manager__") managerRoutine.phase = "return";
        } else {
          delete responder.tag.dataset.intervention;
          if (!npcRestroomVisitsRef.current.has(responderId)) {
            if (responderId === "__manager__") {
              advanceManagerRoutine(responder, now, positions);
            } else {
              const home = positions.guardHome;
              stepResponderToward(responder, home, positions);
              responder.tRot = home.rot;
              const atPost = Math.hypot(home.x - responder.root.position.x, home.z - responder.root.position.z) < 0.25;
              responder.state = atPost ? (hostReplies.has("__guard__") ? "receive" : "sleep") : "idle";
            }
          }
        }
        if (!npcRestroomVisitsRef.current.has(responderId)) {
          const response = responderId === "__manager__" ? "Giữ trật tự trong phòng nhé." : "Giữ trật tự ở đây nhé.";
          setActorBubble(responder, now < scoldUntil[responderId] ? response : null, "chat");
        }
      }

      // Host replies (Boss, Secretary, Guard, Barista)
      hostReplies.forEach((reply, id) => {
        const host = actorsRef.current.get(id);
        if (!host) return;
        const guardInt = guard?.tag.dataset.intervention;
        const interrupted =
          (id === "__secretary__" && (Boolean(secretaryDeliveryRef.current) || npcRestroomVisitsRef.current.has("__secretary__"))) ||
          (id === "__director__" && (Boolean(bossApprovalAnnounceRef.current) || npcRestroomVisitsRef.current.has("__director__"))) ||
          (id === "__guard__" && ((Boolean(guardInt) && guardInt !== "guard") || npcRestroomVisitsRef.current.has("__guard__"))) ||
          (id === "__barista__" && (Boolean(baristaServiceRef.current) || npcRestroomVisitsRef.current.has("__barista__")));
        if (now >= reply.until || interrupted) {
          hostReplies.delete(id);
          if (
            !(id === "__guard__" && now < scoldUntil.__guard__) &&
            !(id === "__secretary__" && secretaryDeliveryRef.current) &&
            !(id === "__director__" && bossApprovalAnnounceRef.current) &&
            !(id === "__barista__" && baristaServiceRef.current) &&
            !npcRestroomVisitsRef.current.has(id)
          ) {
            setActorBubble(host, id === "__director__" ? directorStateRef.current.bubbleText : null);
          }
        } else {
          setActorBubble(host, reply.text, "chat");
        }
      });

      // Guest replies & seated state
      positions.loungeGuests.forEach((guestSpot) => {
        const guestId = `__guest__${guestSpot.guestId}`;
        const guest = actorsRef.current.get(guestId);
        if (!guest) return;
        if (npcRestroomVisitsRef.current.has(guestId) || guestSocialVisitsRef.current.has(guestId)) return;
        const reply = guestRepliesRef.current.get(guestId);
        if (reply && now < reply.until) {
          guest.state = reply.isApprovalOk ? "cheer" : "receive";
          setActorBubble(guest, reply.text, reply.isApprovalOk ? "present" : "chat");
        } else {
          if (reply && now >= reply.until) guestRepliesRef.current.delete(guestId);
          guest.tx = guestSpot.seatX;
          guest.tz = guestSpot.seatZ;
          guest.tRot = guestSpot.seatRot;
          guest.state = "sit";
          setActorBubble(guest, null);
        }
      });

      // Fight dust clouds (reuses pre-allocated activeClouds Set)
      activeClouds.clear();
      leisurePlansRef.current.forEach((plan, id) => {
        if (plan.kind !== "fight" || plan.phase !== "rest" || Number.isFinite(plan.until) || !plan.peerId) return;
        const actor = actorsRef.current.get(id);
        const peer = actorsRef.current.get(plan.peerId);
        if (!actor || !peer || !idleHomesRef.current.has(plan.peerId)) return;
        const key = id < plan.peerId ? `${id}\0${plan.peerId}` : `${plan.peerId}\0${id}`;
        if (activeClouds.has(key)) return;
        activeClouds.add(key);
        let cloud = fightClouds.get(key);
        if (!cloud) {
          cloud = new THREE.Group();
          for (let i = 0; i < 14; i++) cloud.add(new THREE.Mesh(dustGeometry, dustMaterial));
          for (let i = 0; i < 4; i++) cloud.add(new THREE.Mesh(sparkGeometry, sparkMaterial));
          scene.add(cloud);
          fightClouds.set(key, cloud);
        }
        cloud.position.copy(actor.root.position).add(peer.root.position).multiplyScalar(0.5);
        cloud.children.forEach((puff, i) => {
          const angle = i * 2.4 + t * (i % 2 ? 4 : -3);
          const radius = (i >= 14 ? 1.35 : 0.75) + Math.sin(t * 7 + i) * 0.22;
          puff.position.set(
            Math.cos(angle) * radius,
            0.45 + (i % 4) * 0.28 + Math.sin(t * 9 + i) * 0.12,
            Math.sin(angle) * radius,
          );
          puff.scale.setScalar(0.7 + Math.sin(t * 8 + i) * 0.25);
          puff.rotation.set(t * 4 + i, t * 6 + i, t * 8);
        });
      });
      if (fightClouds.size > 0) {
        fightClouds.forEach((cloud, key) => {
          if (!activeClouds.has(key)) {
            scene.remove(cloud);
            fightClouds.delete(key);
          }
        });
      }

      // Staff resource deliveries are handled in advanceStaffResultDeliveries() before Boss departure checks.

      // Sleep transitions into the dormitory
      sleepTransitionsRef.current.forEach((transition, id) => {
        const actor = actorsRef.current.get(id);
        if (!actor) return;
        const announcing = now < transition.until;
        if (announcing) {
          actor.tag.dataset.sleepPhase = "announcing";
          actor.tx = actor.root.position.x;
          actor.tz = actor.root.position.z;
          actor.ty = actor.root.position.y;
          actor.state = "idle";
          setActorBubble(actor, "buồn ngủ quá đi ngủ thôi", "chat");
        } else if (transition.wpIndex < transition.route.length) {
          actor.tag.dataset.sleepPhase = "walking";
          const wp = transition.route[transition.wpIndex]!;
          actor.tx = wp.x;
          actor.tz = wp.z;
          actor.ty = 0;
          actor.state = "idle";
          setActorBubble(actor, null);
          if (Math.hypot(actor.root.position.x - wp.x, actor.root.position.z - wp.z) < 0.2) {
            transition.wpIndex += 1;
          }
        } else {
          actor.tag.dataset.sleepPhase = "bed";
          actor.tx = transition.bed.x;
          actor.ty = transition.bed.y;
          actor.tz = transition.bed.z;
          actor.tRot = transition.bed.rot;
          actor.state = "sleep";
          setActorBubble(actor, null);
        }
      });

      // Return to the desk after waking or an interrupted activity
      deskReturnsRef.current.forEach((wake, id) => {
        const actor = actorsRef.current.get(id);
        if (!actor) {
          deskReturnsRef.current.delete(id);
          return;
        }
        const wp = wake.route[wake.wpIndex];
        if (!wp) {
          deskReturnsRef.current.delete(id);
          return;
        }
        actor.tx = wp.x;
        actor.tz = wp.z;
        actor.ty = 0;
        actor.state = wake.wpIndex < wake.route.length - 1 ? "idle" : wake.state;
        if (Math.hypot(actor.root.position.x - wp.x, actor.root.position.z - wp.z) < 0.2) {
          wake.wpIndex += 1;
          if (wake.wpIndex >= wake.route.length) {
            deskReturnsRef.current.delete(id);
          }
        }
      });

      // Pose, dt-normalized movement & GPU-composited nameplate projection for all actors
      let idx = 0;
      let anyActorMoving = fightClouds.size > 0;
      actorsRef.current.forEach((actor) => {
        idx += 1;
        const leisure = leisurePlansRef.current.get(actor.id);
        const npcVisit = npcRestroomVisitsRef.current.get(actor.id);
        const guestSocial = guestSocialVisitsRef.current.get(actor.id);
        const isDrinkingWater = leisure?.kind === "drink" && leisure.phase === "rest" && leisure.cafeServed === true;
        const isDrinkingCoffee = leisure?.kind === "coffee" && leisure.phase === "rest" && leisure.cafeServed === true;
        const isEatingSnack = leisure?.kind === "snack" && leisure.phase === "rest" && leisure.cafeServed === true;
        const isWashingFace =
          (leisure?.kind === "washFace" && leisure.phase === "rest") ||
          (npcVisit?.kind === "washFace" && npcVisit.phase === "rest");
        const isSeatedGuest = actor.id.startsWith("__guest__") && !npcVisit && !guestSocial;

        if (actor.accessories.waterCup) actor.accessories.waterCup.visible = isDrinkingWater;
        if (actor.accessories.coffee) actor.accessories.coffee.visible = isDrinkingCoffee;
        if (actor.accessories.snack) actor.accessories.snack.visible = isEatingSnack;
        if (actor.accessories.teacup) actor.accessories.teacup.visible = isSeatedGuest || Boolean(guestSocial?.served);

        // Clean per-frame sub-joint reset so poses never leak across states
        actor.bodyGroup.rotation.x = 0;
        actor.bodyGroup.rotation.z = 0;
        actor.torsoGroup.rotation.set(0, 0, 0);
        actor.headGroup.rotation.set(0, 0, 0);
        actor.armL.rotation.z = 0;
        actor.armR.rotation.z = 0;
        actor.forearmL.rotation.x = 0;
        actor.forearmR.rotation.x = 0;
        actor.legL.rotation.z = 0;
        actor.legR.rotation.z = 0;
        actor.shinL.rotation.x = 0;
        actor.shinR.rotation.x = 0;

        const dx = actor.tx - actor.root.position.x;
        const dz = actor.tz - actor.root.position.z;
        const dist = Math.hypot(dx, dz);
        let seatKind: "chair" | "sofa" | null = null;
        let showZzz = false;
        const isWalking = dist > 0.08;

        if (isWalking) {
          anyActorMoving = true;
          const walkSpeed = actor.id === "__secretary__" ? 10.2 : 7.2;
          const step = Math.min(dist, walkSpeed * dt);
          actor.root.position.x += (dx / dist) * step;
          actor.root.position.z += (dz / dist) * step;
          actor.root.position.y += (actor.ty - actor.root.position.y) * Math.min(1, dt * 12);
          actor.root.rotation.y = lerpAngle(
            actor.root.rotation.y,
            Math.atan2(dx, dz),
            Math.min(1, dt * 14),
          );

          const walkPhase = t * 10 + idx;
          actor.legL.rotation.x = Math.sin(walkPhase) * 0.52;
          actor.legR.rotation.x = -Math.sin(walkPhase) * 0.52;
          actor.shinL.rotation.x = Math.max(0, -Math.cos(walkPhase)) * 0.35;
          actor.shinR.rotation.x = Math.max(0, Math.cos(walkPhase)) * 0.35;

          if (actor.docMesh.visible || actor.accessories.tray?.visible) {
            actor.armL.rotation.x = -0.58;
            actor.armR.rotation.x = -0.58;
            actor.forearmL.rotation.x = -0.68;
            actor.forearmR.rotation.x = -0.68;
          } else {
            actor.armL.rotation.x = -Math.sin(walkPhase) * 0.42;
            actor.armR.rotation.x = Math.sin(walkPhase) * 0.42;
            actor.forearmL.rotation.x = -0.22 - Math.max(0, Math.sin(walkPhase)) * 0.18;
            actor.forearmR.rotation.x = -0.22 - Math.max(0, -Math.sin(walkPhase)) * 0.18;
          }
          actor.torsoGroup.rotation.x = 0.04;
          actor.headGroup.rotation.z = Math.sin(walkPhase) * 0.035;
          actor.bodyGroup.position.y = Math.abs(Math.sin(walkPhase)) * 0.055;
        } else {
          if (Math.abs(actor.ty - actor.root.position.y) > 0.01) {
            anyActorMoving = true;
          }
          actor.root.position.y += (actor.ty - actor.root.position.y) * Math.min(1, dt * 9);
          actor.root.rotation.y = lerpAngle(
            actor.root.rotation.y,
            actor.tRot,
            Math.min(1, dt * 12),
          );

          const rx = actor.root.position.x;
          const rz = actor.root.position.z;
          if (actor.ty <= 0.05) {
            if (isSeatedGuest) {
              seatKind = "sofa";
            } else {
              const sleepTrans = sleepTransitionsRef.current.get(actor.id);
              const isWalkingToSleep = Boolean(sleepTrans && now >= sleepTrans.until);
              const atBossChair =
                actor.id === "__director__" &&
                !npcVisit &&
                Math.hypot(rx - positions.bossHome.x, rz - positions.bossHome.z) < 0.32;
              const atSecChair =
                actor.id === "__secretary__" &&
                !secretaryDeliveryRef.current &&
                !npcVisit &&
                Math.hypot(
                  rx - positions.secretaryHome.seatX,
                  rz - positions.secretaryHome.seatZ,
                ) < 0.32;
              const atGuardChair =
                actor.id === "__guard__" &&
                Math.hypot(rx - positions.guardHome.x, rz - positions.guardHome.z) < 0.32;
              const atManagerChair =
                actor.id === "__manager__" &&
                actor.state === "sit" &&
                !managerDeliveryRef.current &&
                !npcVisit &&
                Math.hypot(rx - positions.managerHome.x, rz - positions.managerHome.z) < 0.32;
              const atToilet =
                actor.state === "sit" &&
                Math.hypot(rx - positions.restroom.toilet.x, rz - positions.restroom.toilet.z) <
                  0.32;
              const myDesk = staffDeskMapRef.current.get(actor.id);
              const atStaffDesk = Boolean(
                myDesk &&
                  !leisure &&
                  !resultDeliveriesRef.current.has(actor.id) &&
                  !isWalkingToSleep &&
                  !deskReturnsRef.current.has(actor.id) &&
                  Math.hypot(rx - myDesk.x, rz - myDesk.z) < 0.32,
              );

              if (atBossChair || atSecChair || atGuardChair || atManagerChair || atToilet || atStaffDesk) {
                seatKind = "chair";
              }
            }
          }

          if (actor.state === "sleep" && actor.ty > 0.05) {
            // Sleeping horizontally on Dormitory Bed mattress
            actor.bodyGroup.rotation.x = -Math.PI / 2;
            actor.bodyGroup.position.y = 0.18;
            actor.legL.rotation.x = 0;
            actor.legR.rotation.x = 0;
            actor.shinL.rotation.x = 0;
            actor.shinR.rotation.x = 0;
            actor.armL.rotation.x = -0.12;
            actor.armR.rotation.x = -0.12;
            actor.forearmL.rotation.x = -0.25;
            actor.forearmR.rotation.x = -0.25;
            showZzz = true;
          } else if (seatKind !== null) {
            // Seated ON TOP of chair (0.52) or lounge sofa (0.46) with chibi legs bent forward
            const seatLift = seatKind === "sofa" ? 0.16 : 0.22;
            actor.bodyGroup.position.y = seatLift;
            actor.legL.rotation.x = -1.35;
            actor.legR.rotation.x = -1.35;
            actor.legL.rotation.z = 0.06;
            actor.legR.rotation.z = -0.06;
            actor.shinL.rotation.x = 0.38;
            actor.shinR.rotation.x = 0.38;

            if (actor.state === "work") {
              actor.torsoGroup.rotation.x = 0.08;
              const paintingSlot = actor.tag.dataset.painting;
              const device = paintingSlot ? positions.deskDevices[Number(paintingSlot)] : undefined;
              const painting = !!device && device.progress >= 0.9;
              if (device) {
                actor.armL.rotation.x = -0.5;
                actor.armR.rotation.x = painting ? -1 + Math.sin(t * 3 + idx) * 0.24 : -1.15;
                actor.armR.rotation.z = painting ? Math.sin(t * 2.2 + idx) * 0.2 : device.progress * 0.35;
              } else {
                actor.armL.rotation.x = -0.75 + Math.sin(t * 16 + idx) * 0.18;
                actor.armR.rotation.x = -0.75 - Math.sin(t * 16 + idx) * 0.18;
              }
              actor.forearmL.rotation.x = -0.55;
              actor.forearmR.rotation.x = -0.55;
              actor.headGroup.rotation.y = Math.sin(t * 1.6 + idx) * 0.1;
            } else if (actor.state === "assign") {
              actor.torsoGroup.rotation.x = 0.05;
              actor.armL.rotation.x = -0.35;
              actor.forearmL.rotation.x = -0.5;
              actor.armR.rotation.x = -1.15 + Math.sin(t * 7) * 0.28;
              actor.forearmR.rotation.x = -0.45;
              actor.headGroup.rotation.y = Math.sin(t * 2.2) * 0.12;
            } else if (actor.state === "thinking") {
              actor.armL.rotation.x = -0.35;
              actor.forearmL.rotation.x = -0.55;
              actor.armR.rotation.x = -1.15;
              actor.forearmR.rotation.x = -0.95 + Math.sin(t * 3) * 0.06;
              actor.headGroup.rotation.x = 0.08;
              actor.headGroup.rotation.y = Math.sin(t * 1.5) * 0.1;
            } else if (actor.state === "sleep") {
              // Guard snoozing in chair — stays seated, never rotates -Math.PI/2!
              actor.torsoGroup.rotation.x = 0.12;
              actor.headGroup.rotation.x = 0.26 + Math.sin(t * 1.8) * 0.05;
              actor.armL.rotation.x = -0.35;
              actor.armR.rotation.x = -0.35;
              actor.forearmL.rotation.x = -0.65;
              actor.forearmR.rotation.x = -0.65;
              showZzz = true;
            } else if (actor.state === "sad") {
              actor.torsoGroup.rotation.x = 0.16;
              actor.headGroup.rotation.x = 0.22;
              actor.armL.rotation.x = -0.25;
              actor.armR.rotation.x = -0.25;
              actor.forearmL.rotation.x = -0.45;
              actor.forearmR.rotation.x = -0.45;
            } else if (actor.state === "cheer") {
              actor.bodyGroup.position.y = seatLift + Math.abs(Math.sin(t * 6)) * 0.06;
              actor.armL.rotation.x = -2.2 + Math.sin(t * 8) * 0.25;
              actor.armR.rotation.x = -2.2 + Math.sin(t * 8) * 0.25;
            } else if (actor.state === "receive") {
              actor.armL.rotation.x = -0.35;
              actor.forearmL.rotation.x = -0.5;
              actor.armR.rotation.x = -1.85 + Math.sin(t * 9 + idx) * 0.3;
              actor.forearmR.rotation.x = -0.35;
            } else {
              // Default seated ("sit" / "idle" at desk / Guest on sofa)
              actor.armL.rotation.x = -0.32;
              actor.forearmL.rotation.x = -0.55;
              actor.headGroup.rotation.y = Math.sin(t * 1.0 + idx * 1.7) * 0.14;
              if (seatKind === "sofa" && Math.sin(t * 0.65 + idx * 1.7) > 0.72) {
                actor.armR.rotation.x = -1.25;
                actor.forearmR.rotation.x = -0.95 + Math.sin(t * 3.2) * 0.08;
              } else {
                actor.armR.rotation.x = -0.38;
                actor.forearmR.rotation.x = -0.55;
              }
            }
          } else {
            // Standing on floor (canteen, restroom sink, handover, guard scold, barista counter)
            actor.legL.rotation.x = 0;
            actor.legR.rotation.x = 0;

            if (isDrinkingWater || isDrinkingCoffee || isEatingSnack) {
              actor.armL.rotation.x = -0.25;
              actor.forearmL.rotation.x = -0.35;
              actor.armR.rotation.x = -1.35;
              actor.forearmR.rotation.x = -1.05 + Math.sin(t * 2.2) * 0.14;
              actor.headGroup.rotation.x = -0.06;
              actor.bodyGroup.position.y = 0;
            } else if (isWashingFace) {
              actor.torsoGroup.rotation.x = 0.18;
              actor.armL.rotation.x = -1.25 + Math.sin(t * 8 + idx) * 0.25;
              actor.armR.rotation.x = -1.25 - Math.sin(t * 8 + idx) * 0.25;
              actor.forearmL.rotation.x = -0.75;
              actor.forearmR.rotation.x = -0.75;
              actor.bodyGroup.position.y = Math.abs(Math.sin(t * 5)) * 0.025;
            } else if (
              leisure?.kind === "leaves" &&
              leisure.phase === "rest" &&
              !Number.isFinite(leisure.until)
            ) {
              actor.torsoGroup.rotation.x = 0.14;
              actor.armL.rotation.x = -0.25;
              actor.forearmL.rotation.x = -0.3;
              actor.armR.rotation.x = -1.15 + Math.sin(t * 9) * 0.32;
              actor.forearmR.rotation.x = -0.45;
              actor.bodyGroup.position.y = 0;
              actor.tRot = Math.PI / 2;
            } else if (leisure?.kind === "fight" && leisure.phase === "rest") {
              const stopped = Number.isFinite(leisure.until);
              actor.armL.rotation.x = stopped ? -0.25 : -1.35 + Math.sin(t * 12) * 0.5;
              actor.armR.rotation.x = stopped ? -0.25 : -1.35 - Math.sin(t * 12) * 0.5;
              actor.forearmL.rotation.x = stopped ? -0.3 : -0.55;
              actor.forearmR.rotation.x = stopped ? -0.3 : -0.55;
              actor.torsoGroup.rotation.x = stopped ? 0.08 : Math.sin(t * 8) * 0.12;
              actor.bodyGroup.position.y = stopped ? 0 : Math.abs(Math.sin(t * 8)) * 0.08;
            } else if (actor.state === "present") {
              const secDeliv =
                actor.id === "__secretary__" ? secretaryDeliveryRef.current : null;
              const handingOver =
                resultDeliveriesRef.current.get(actor.id)?.phase === "handover" ||
                secDeliv?.phase === "handing_over" ||
                (actor.id === "__barista__" && baristaServiceRef.current?.phase === "serve");
              if (secDeliv?.phase === "handing_over" && secDeliv.kind === "muse_task") {
                const progress =
                  1 - Math.max(0, Math.min(1, secDeliv.holdTimer / Math.max(0.01, secDeliv.holdDuration)));
                const reach = progress < 0.65 ? Math.sin((progress / 0.65) * Math.PI) : 0;
                actor.armL.rotation.x = -0.82 - reach * 0.42;
                actor.armR.rotation.x = -0.82 - reach * 0.42;
                actor.forearmL.rotation.x = -0.68 + reach * 0.24;
                actor.forearmR.rotation.x = -0.68 + reach * 0.24;
                actor.torsoGroup.rotation.x = 0.06 + reach * 0.22;
                actor.bodyGroup.position.y = Math.abs(Math.sin(t * 4 + idx)) * 0.02;
              } else {
                actor.armL.rotation.x = handingOver ? -0.82 : -0.58;
                actor.armR.rotation.x = handingOver ? -0.82 : -0.58;
                actor.forearmL.rotation.x = -0.68;
                actor.forearmR.rotation.x = -0.68;
                actor.torsoGroup.rotation.x = handingOver ? 0.06 : 0.02;
                actor.bodyGroup.position.y = Math.abs(Math.sin(t * 4 + idx)) * 0.025;
              }
            } else if (actor.state === "receive") {
              actor.armL.rotation.x = -0.28;
              actor.forearmL.rotation.x = -0.35;
              actor.armR.rotation.x = -1.65 + Math.sin(t * 9 + idx) * 0.32;
              actor.forearmR.rotation.x = -0.45;
              actor.bodyGroup.position.y = Math.abs(Math.sin(t * 6 + idx)) * 0.06;
            } else if (actor.state === "cheer") {
              actor.armL.rotation.x = -2.3 + Math.sin(t * 8) * 0.28;
              actor.armR.rotation.x = -2.3 + Math.sin(t * 8) * 0.28;
              actor.bodyGroup.position.y = Math.abs(Math.sin(t * 6)) * 0.16;
            } else if (actor.state === "sad") {
              actor.torsoGroup.rotation.x = 0.14;
              actor.headGroup.rotation.x = 0.2;
              actor.armL.rotation.x = 0.08;
              actor.armR.rotation.x = 0.08;
              actor.forearmL.rotation.x = -0.2;
              actor.forearmR.rotation.x = -0.2;
              actor.bodyGroup.position.y = 0;
            } else if (actor.state === "sleep") {
              // Standing snooze (e.g., Barista behind counter when lounge has no guests)
              actor.torsoGroup.rotation.x = 0.1;
              actor.headGroup.rotation.x = 0.24 + Math.sin(t * 1.8) * 0.05;
              actor.armL.rotation.x = -0.18;
              actor.armR.rotation.x = -0.18;
              actor.forearmL.rotation.x = -0.35;
              actor.forearmR.rotation.x = -0.35;
              actor.bodyGroup.position.y = 0;
              showZzz = true;
            } else {
              actor.armL.rotation.x = -0.1;
              actor.armR.rotation.x = -0.1;
              actor.forearmL.rotation.x = -0.18;
              actor.forearmR.rotation.x = -0.18;
              actor.headGroup.rotation.y = Math.sin(t * 1.1 + idx * 1.3) * 0.1;
              actor.bodyGroup.position.y = Math.sin(t * 2 + idx) * 0.014;
            }
          }
        }

        const shadowSig = `${actor.state}:${isWalking ? 1 : 0}:${seatKind ?? ""}`;
        if (actor.tag.dataset.lastShadowSig !== shadowSig) {
          actor.tag.dataset.lastShadowSig = shadowSig;
          shadowDirtyRef.current = true;
        }

        const nextZzzDisplay = showZzz ? "block" : "none";
        if (actor.zzzEl.style.display !== nextZzzDisplay) {
          actor.zzzEl.style.display = nextZzzDisplay;
        }

        const jobTimer = jobBubbleTimersRef.current.get(actor.id);
        if (
          jobTimer &&
          now >= jobTimer.expiresAt &&
          actor.tag.classList.contains("has-bubble") &&
          !leisurePlansRef.current.has(actor.id) &&
          !resultDeliveriesRef.current.has(actor.id) &&
          !sleepTransitionsRef.current.has(actor.id) &&
          !npcRestroomVisitsRef.current.has(actor.id)
        ) {
          setActorBubble(actor, null);
        }

        const tagY = actor.ty > 0.05 ? 0.95 : seatKind ? 2.08 : 1.92;
        projVec.set(actor.root.position.x, actor.root.position.y + tagY, actor.root.position.z);
        projVec.project(camera);
        const hidden = projVec.z > 1;
        const sx = (projVec.x * 0.5 + 0.5) * cw;
        const sy = (-projVec.y * 0.5 + 0.5) * ch;
        const hasBubble = actor.tag.classList.contains("has-bubble");
        const isSelected = actor.tag.classList.contains("is-selected");
        const nextZ = (hasBubble ? 2000 : isSelected ? 1500 : 0) + Math.round(sy);
        const prevTag = tagTransformCacheRef.current.get(actor.id);

        if (
          !prevTag ||
          prevTag.hidden !== hidden ||
          (!hidden &&
            (Math.abs(sx - prevTag.sx) > 0.25 ||
              Math.abs(sy - prevTag.sy) > 0.25 ||
              nextZ !== prevTag.z))
        ) {
          if (hidden) {
            actor.tag.style.transform = "translate3d(-9999px, -9999px, 0)";
          } else {
            actor.tag.style.transform = `translate3d(${sx.toFixed(1)}px, ${sy.toFixed(1)}px, 0) translate(-50%, -100%)`;
            if (!prevTag || nextZ !== prevTag.z) {
              actor.tag.style.zIndex = String(nextZ);
            }
          }
          tagTransformCacheRef.current.set(actor.id, { sx, sy, z: nextZ, hidden });
        }
      });

      // Animate desk document placement drops in-place (zero array allocations)
      const drops = deskDropEffectsRef.current;
      if (drops.length > 0) {
        anyActorMoving = true;
        for (let di = drops.length - 1; di >= 0; di--) {
          const eff = drops[di]!;
          eff.elapsed += dt;
          const flightDuration = 0.4;
          if (eff.elapsed < flightDuration) {
            const u = Math.max(0, eff.elapsed / flightDuration);
            const ease = 1 - Math.pow(1 - u, 3);
            eff.folder.position.lerpVectors(eff.startPos, eff.endPos, ease);
            eff.folder.position.y += Math.sin(u * Math.PI) * 0.26 + 0.04 * (1 - ease);
            eff.folder.rotation.x = 0.35 * (1 - ease);
            eff.folder.rotation.y = lerpAngle(eff.startRotY, eff.endRotY, ease);
            continue;
          }

          if (!eff.landed) {
            eff.landed = true;
            eff.folder.position.copy(eff.endPos);
            eff.folder.position.y += 0.02;
            eff.folder.rotation.set(0, eff.endRotY, 0);
            eff.ring.visible = true;
            eff.sparks.forEach((sp) => {
              sp.visible = true;
            });
            pendingDeskDropsRef.current.delete(eff.deskSlot);
            const targetStack = positions.deskStacks[eff.deskSlot]?.[eff.targetStackIndex];
            if (targetStack) {
              targetStack.visible = true;
            }
            deskStackBounceRef.current.set(`${eff.deskSlot}:${eff.targetStackIndex}`, 0.32);
          }

          const settleDuration = eff.duration - flightDuration;
          const v = Math.min(1, (eff.elapsed - flightDuration) / Math.max(0.01, settleDuration));
          eff.folder.visible = v < 0.25;
          eff.ring.scale.setScalar(1 + v * 2.2);
          eff.ringMat.opacity = (1 - v) * 0.85;
          eff.sparkMat.opacity = Math.max(0, 1 - v * 1.15);
          eff.sparks.forEach((sp, si) => {
            const ang = (si / eff.sparks.length) * Math.PI * 2 + 0.4;
            const rad = 0.14 + v * 0.28;
            sp.position.set(
              eff.endPos.x + Math.cos(ang) * rad,
              eff.endPos.y + 0.06 + v * 0.32,
              eff.endPos.z + Math.sin(ang) * rad,
            );
            sp.scale.setScalar(Math.max(0.01, 1 - v));
            sp.rotation.y += dt * 6;
          });

          if (eff.elapsed >= eff.duration) {
            scene.remove(eff.group);
            eff.ringMat.dispose();
            eff.sparkMat.dispose();
            drops.splice(di, 1);
          }
        }
      }

      // Animate desk stack pop-in bounce when a document lands
      if (deskStackBounceRef.current.size > 0) {
        deskStackBounceRef.current.forEach((rem, key) => {
          const [slotStr, idxStr] = key.split(":");
          const stack = positions.deskStacks[Number(slotStr)]?.[Number(idxStr)];
          const nextRem = rem - dt;
          if (!stack || nextRem <= 0) {
            if (stack) {
              stack.scale.set(1, 1, 1);
              stack.position.y = 0.805;
            }
            deskStackBounceRef.current.delete(key);
          } else {
            const u = 1 - nextRem / 0.32;
            const bump = Math.sin(u * Math.PI);
            stack.scale.set(1 + bump * 0.28, 1 + bump * 0.45, 1 + bump * 0.28);
            stack.position.y = 0.805 + bump * 0.05;
            deskStackBounceRef.current.set(key, nextRem);
          }
        });
      }

      for (let di = 0; di < positions.deskDevices.length; di++) {
        const device = positions.deskDevices[di]!;
        const mat = device.screen;
        const target = paintingDeskIndicesRef.current.has(di) ? 1 : 0;
        if (device.progress !== target) {
          device.progress = THREE.MathUtils.clamp(device.progress + Math.sign(target - device.progress) * dt * 1.5, 0, 1);
          const closing = THREE.MathUtils.smoothstep(device.progress, 0, 0.62);
          const drawing = THREE.MathUtils.smoothstep(device.progress, 0.62, 1);
          device.lid.rotation.x = closing * (Math.PI / 2);
          device.tablet.visible = drawing > 0;
          device.tablet.position.x = device.lid.position.x + (1 - drawing) * 0.7;
          device.tablet.position.y = 0.905 + Math.sin(Math.PI * drawing) * 0.19;
          device.tablet.position.z = device.lid.position.z + 0.57;
          device.tablet.rotation.y = (1 - drawing) * 0.3;
        }
        if (device.progress === 0 && workingDeskIndicesRef.current.has(di)) {
          if (mat.map) mat.map.offset.y = (t * 0.42 + di * 0.19) % 1;
          mat.emissiveIntensity = 0.65 + Math.sin(t * 6 + di) * 0.2;
          mat.userData.wasWorking = true;
        } else if (mat.userData.wasWorking) {
          if (mat.map) mat.map.offset.y = 0;
          mat.emissiveIntensity = 0.25;
          mat.userData.wasWorking = false;
        }
      }

      if (shadowDirtyRef.current) {
        renderer.shadowMap.needsUpdate = true;
        shadowDirtyRef.current = false;
        shadowFrameCounter = 0;
      } else if (anyActorMoving) {
        shadowFrameCounter = (shadowFrameCounter + 1) % 3;
        if (shadowFrameCounter === 0) {
          renderer.shadowMap.needsUpdate = true;
        }
      }

      renderer.render(scene, camera);
    };
    if (!document.hidden) {
      animate();
    }

    const handleVisibilityChange = () => {
      if (disposed) return;
      if (document.hidden) {
        if (rafId) {
          cancelAnimationFrame(rafId);
          rafId = 0;
        }
      } else {
        lastPerfMs = performance.now();
        tagTransformCacheRef.current.clear();
        shadowDirtyRef.current = true;
        if (!rafId) {
          animate();
        }
      }
    };
    document.addEventListener("visibilitychange", handleVisibilityChange);

    const ro = new ResizeObserver(() => {
      const nw = wrap.clientWidth || 800;
      const nh = wrap.clientHeight || 600;
      viewW = nw;
      viewH = nh;
      fitCamera(nw, nh);
      renderer.setSize(nw, nh);
      tagTransformCacheRef.current.clear();
    });
    ro.observe(wrap);

    return () => {
      disposed = true;
      cancelAnimationFrame(rafId);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      ro.disconnect();
      controls.removeEventListener("start", handleControlStart);
      renderer.domElement.removeEventListener("pointerdown", handlePointerDown);
      renderer.domElement.removeEventListener("pointerup", handlePointerUp);
      controls.dispose();
      fightClouds.forEach((cloud) => scene.remove(cloud));
      deskDropEffectsRef.current.forEach((eff) => {
        scene.remove(eff.group);
        eff.ringMat.dispose();
        eff.sparkMat.dispose();
      });
      deskDropEffectsRef.current = [];
      pendingDeskDropsRef.current.clear();
      deskStackBounceRef.current.clear();
      dustGeometry.dispose();
      dustMaterial.dispose();
      sparkGeometry.dispose();
      sparkMaterial.dispose();
      dropRingGeometry.dispose();
      dropSparkGeometry.dispose();
      if (envGroupRef.current) {
        scene.remove(envGroupRef.current);
        disposeObject3D(envGroupRef.current);
        envGroupRef.current = null;
      }
      actorsRef.current.forEach((actor) => {
        scene.remove(actor.root);
        disposeObject3D(actor.root);
      });
      secretaryQueueRef.current = [];
      secretaryDeliveryRef.current = null;
      managerDeliveryRef.current = null;
      managerBatchRef.current = createManagerBatchState();
      baristaServiceRef.current = null;
      cameraGlideRef.current = null;
      scene.environment = null;
      envRT.dispose();
      renderer.dispose();
      renderer.domElement.remove();
      labelsEl.innerHTML = "";
      actorsRef.current.clear();
      tagTransformCacheRef.current.clear();
      idleHomesRef.current.clear();
      leisurePlansRef.current.clear();
      nextLeisureRef.current.clear();
      resultDeliveriesRef.current.clear();
      sleepTransitionsRef.current.clear();
      deskReturnsRef.current.clear();
      npcRestroomVisitsRef.current.clear();
      nextNpcRestroomRef.current.clear();
      guestSocialVisitsRef.current.clear();
      nextGuestSocialRef.current.clear();
      presentedEventsRef.current.clear();
      jobBubbleTimersRef.current.clear();
      guestRepliesRef.current.clear();
      staffDeskMapRef.current.clear();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Rebuild environment dynamically when museCount or guest list changes
  useEffect(() => {
    const scene = sceneRef.current;
    const controls = controlsRef.current;
    const camera = cameraRef.current;
    const dirLight = dirLightRef.current;
    if (!scene) return;

    const nextSig = `${museCount}::${guestsLayoutSig}`;
    if (envSigRef.current === nextSig) return;
    envSigRef.current = nextSig;

    if (envGroupRef.current) {
      scene.remove(envGroupRef.current);
      disposeObject3D(envGroupRef.current);
      envGroupRef.current = null;
    }

    const { group, positions } = buildOfficeEnvironment(scene, { museCount, guests: activeGuests });
    envGroupRef.current = group;
    positionsRef.current = positions;
    shadowDirtyRef.current = true;

    if (controls) {
      controls.target.set(positions.bounds.centerX, 0, positions.bounds.centerZ);
      controls.maxDistance = positions.bounds.maxCameraDist;
      controls.update();
    }
    if (camera) {
      const minCamDist = Math.max(26, positions.bounds.width * 0.56);
      if (camera.position.length() < minCamDist) {
        camera.position.set(
          positions.bounds.centerX,
          Math.max(26, positions.bounds.depth * 1.1),
          positions.bounds.centerZ + Math.max(28, positions.bounds.width * 0.62),
        );
      }
    }
    if (dirLight) {
      dirLight.shadow.camera.left = positions.bounds.minX - 6;
      dirLight.shadow.camera.right = positions.bounds.maxX + 6;
      dirLight.shadow.camera.top = positions.bounds.maxZ + 6;
      dirLight.shadow.camera.bottom = positions.bounds.minZ - 6;
      dirLight.shadow.camera.updateProjectionMatrix();
    }

    // Clear transient movement routes that pointed to old room coordinates
    leisurePlansRef.current.clear();
    resultDeliveriesRef.current.clear();
    sleepTransitionsRef.current.clear();
    deskReturnsRef.current.clear();
    npcRestroomVisitsRef.current.clear();
    guestSocialVisitsRef.current.clear();
    requeueManagerInTransit(managerBatchRef.current, performance.now() / 1000);
    managerDeliveryRef.current = null;
    workingDeskIndicesRef.current.clear();
    paintingDeskIndicesRef.current.clear();
    staffDeskMapRef.current.clear();
    tagTransformCacheRef.current.clear();
    cameraGlideRef.current = null;
    secretaryQueueRef.current = [];
    secretaryDeliveryRef.current = null;
    deskDropEffectsRef.current.forEach((eff) => {
      scene.remove(eff.group);
      eff.ringMat.dispose();
      eff.sparkMat.dispose();
    });
    deskDropEffectsRef.current = [];
    pendingDeskDropsRef.current.clear();
    deskStackBounceRef.current.clear();
    baristaServiceRef.current = null;

    const dirActor = actorsRef.current.get("__director__");
    if (dirActor) {
      dirActor.root.position.set(positions.bossHome.x, 0, positions.bossHome.z);
      dirActor.tx = positions.bossHome.x;
      dirActor.tz = positions.bossHome.z;
      dirActor.tRot = positions.bossHome.rot;
    }
    const secActor = actorsRef.current.get("__secretary__");
    if (secActor) {
      secActor.root.position.set(positions.secretaryHome.seatX, 0, positions.secretaryHome.seatZ);
      secActor.tx = positions.secretaryHome.seatX;
      secActor.tz = positions.secretaryHome.seatZ;
      secActor.tRot = positions.secretaryHome.rot;
      secActor.state = "sit";
      secActor.docMesh.visible = false;
    }
    const managerActor = actorsRef.current.get("__manager__");
    if (managerActor) {
      const home = positions.managerHome;
      managerActor.root.position.set(home.x, 0, home.z);
      managerActor.tx = home.x;
      managerActor.tz = home.z;
      managerActor.tRot = home.rot;
      managerActor.state = "sit";
    }
    const guardActor = actorsRef.current.get("__guard__");
    if (guardActor) {
      guardActor.root.position.set(positions.guardHome.x, 0, positions.guardHome.z);
      guardActor.tx = positions.guardHome.x;
      guardActor.tz = positions.guardHome.z;
      guardActor.tRot = positions.guardHome.rot;
    }
    const baristaActor = actorsRef.current.get("__barista__");
    if (baristaActor) {
      baristaActor.root.position.set(positions.baristaHome.x, 0, positions.baristaHome.z);
      baristaActor.tx = positions.baristaHome.x;
      baristaActor.tz = positions.baristaHome.z;
      baristaActor.tRot = positions.baristaHome.rot;
      if (baristaActor.accessories.tray) baristaActor.accessories.tray.visible = false;
    }
  }, [museCount, activeGuests, guestsLayoutSig]);

  // Sync members, director, guests & approvals to 3D actors
  useEffect(() => {
    const scene = sceneRef.current;
    const labelsEl = labelsRef.current;
    const pos = positionsRef.current;
    if (!scene || !labelsEl || !pos) return;

    const nextDirName = bossDisplayName || director?.display_name || "Sếp LLM";
    directorStateRef.current = {
      displayName: nextDirName,
      liveStatus: director?.live_status,
      bubbleText: director?.bubble_text,
      bubbleKind: director?.bubble_kind,
    };

    const dirActor = actorsRef.current.get("__director__");
    if (dirActor && dirActor.name !== nextDirName) {
      dirActor.name = nextDirName;
      dirActor.nameEl.textContent = nextDirName;
    }

    const nextSecName = secretaryDisplayName || "Thư ký";
    const secActor = actorsRef.current.get("__secretary__");
    if (secActor && secActor.name !== nextSecName) {
      secActor.name = nextSecName;
      secActor.nameEl.textContent = nextSecName;
    }

    const activeIds = new Set(["__director__", "__secretary__", "__manager__", "__guard__", "__barista__"]);
    let actorsChanged = false;

    // Sync Groupchat Lounge Guests
    const guestById = new Map(activeGuests.map((g) => [g.id, g]));
    pos.loungeGuests.forEach((guestSpot, gi) => {
      const latestGuest = guestById.get(guestSpot.guestId);
      if (latestGuest) {
        guestSpot.guestName = latestGuest.name;
        guestSpot.projectId = latestGuest.project_id ?? null;
      }
      const guestId = `__guest__${guestSpot.guestId}`;
      activeIds.add(guestId);
      const guestLabel = `Khách: ${guestSpot.guestName}`;
      let guestActor = actorsRef.current.get(guestId);
      if (!guestActor) {
        guestActor = createChibi3D(scene, labelsEl, {
          id: guestId,
          name: guestLabel,
          x: guestSpot.seatX,
          z: guestSpot.seatZ,
          rot: guestSpot.seatRot,
          color: COLORS[(gi + 4) % COLORS.length],
          hair: HAIRS[(gi + 2) % HAIRS.length],
          head: "short",
          glasses: gi % 2 === 0,
          accessories: ["teacup"],
          state: "sit",
        });
        if (guestActor.accessories.teacup) guestActor.accessories.teacup.visible = true;
        actorsRef.current.set(guestId, guestActor);
        actorsChanged = true;
      } else {
        if (!npcRestroomVisitsRef.current.has(guestId) && !guestSocialVisitsRef.current.has(guestId)) {
          guestActor.tx = guestSpot.seatX;
          guestActor.tz = guestSpot.seatZ;
          guestActor.tRot = guestSpot.seatRot;
        }
        if (guestActor.name !== guestLabel) {
          guestActor.name = guestLabel;
          guestActor.nameEl.textContent = guestLabel;
        }
      }
    });

    // Handle recent resource approval events (Boss announces + Secretary reports to Guest)
    recentApprovals.forEach((ev) => {
      if (!ev.event_id || seenApprovalIdsRef.current.has(ev.event_id)) return;
      seenApprovalIdsRef.current.add(ev.event_id);

      const ageMs = Date.now() - Date.parse(ev.created_at);
      const isStaleOnMount =
        !seededInitialApprovalsRef.current && (!Number.isFinite(ageMs) || ageMs > 15000);
      if (isStaleOnMount) return;

      const matchingGuests = pos.loungeGuests.filter(
        (g) => g.guestId === ev.project_id || g.projectId === ev.project_id,
      );
      const announceName =
        matchingGuests.length === 1 ? matchingGuests[0]!.guestName : ev.project_name;
      bossApprovalAnnounceRef.current = {
        text: `📋 Báo khách "${announceName}": ${ev.label} đạt rồi!`,
        until: performance.now() / 1000 + 4.5,
      };
      for (const guestSpot of matchingGuests) {
        const reply =
          GUEST_APPROVAL_OK_REPLIES[Math.floor(Math.random() * GUEST_APPROVAL_OK_REPLIES.length)]!;
        secretaryQueueRef.current.push({
          kind: "approval_report",
          rowAisleZ: guestSpot.serveZ + 0.55,
          targetX: guestSpot.serveX,
          targetZ: guestSpot.serveZ,
          targetRot: guestSpot.serveRot,
          bubbleText: `${ev.label} đạt rồi anh ạ!`,
          guestActorId: `__guest__${guestSpot.guestId}`,
          guestReplyText: reply,
        });
      }
    });
    if (recentApprovals.length > 0 || staffMembers.length > 0 || activeGuests.length > 0) {
      seededInitialApprovalsRef.current = true;
    }

    const activeTaskByMember = new Map<string, OfficeCanvas3DProps["tasks"][number]>();
    for (let ti = 0; ti < tasks.length; ti++) {
      const task = tasks[ti]!;
      if (
        task.assignee_member_id &&
        task.status !== "approved" &&
        task.status !== "done" &&
        !activeTaskByMember.has(task.assignee_member_id)
      ) {
        activeTaskByMember.set(task.assignee_member_id, task);
      }
    }

    const nextWorkingDesks = new Set<number>();
    const nextPaintingDesks = new Set<number>();
    const nextStaffDesks = new Map<string, OfficeWaypoint>();

    // Sync Staff / Muses
    staffMembers.forEach((m, i) => {
      activeIds.add(m.id);
      if (pos.desks.length === 0 || pos.beds.length === 0) return;

      const deskIdx =
        typeof m.desk_slot === "number" && Number.isFinite(m.desk_slot) && m.desk_slot >= 0
          ? Math.floor(m.desk_slot)
          : i;
      const bunkIdx =
        typeof m.bunk_slot === "number" && Number.isFinite(m.bunk_slot) && m.bunk_slot >= 0
          ? Math.floor(m.bunk_slot)
          : i;
      const deskSlot = deskIdx % pos.desks.length;
      const desk = pos.desks[deskSlot]!;
      const bed = pos.beds[bunkIdx % pos.beds.length]!;

      const memberTask = activeTaskByMember.get(m.id) ?? null;

      const isReceiving =
        m.activity_state === "receiving" || m.live_status === "receiving";
      const isWorking =
        m.activity_state === "working" ||
        m.live_status === "working" ||
        memberTask?.status === "working" ||
        memberTask?.status === "in_progress";
      const isPainting = (isWorking || isReceiving) && (m.active_action === undefined
        ? memberTask?.task_type === "image"
        : m.active_action === "image");
      nextStaffDesks.set(m.id, desk);
      if (isWorking && !isPainting) nextWorkingDesks.add(deskSlot);
      const isPresenting =
        memberTask?.status === "needs_approval" ||
        memberTask?.status === "delivering" ||
        memberTask?.status === "reviewing" ||
        m.activity_state === "presenting" ||
        m.live_status === "presenting";
      const isRejected =
        memberTask?.status === "rejected" || m.live_status === "error";
      const isSleeping =
        !isReceiving &&
        !isWorking &&
        !isPresenting &&
        !isRejected &&
        (m.activity_state === "offline" ||
          m.live_status === "sleeping" ||
          m.muse_online === false);

      const refKey = (m.member_ref || m.muse_id || "").toLowerCase();
      const usage = refKey ? usageReports?.get(refKey) : undefined;
      const rawQuota =
        usage?.weeklyRemainingPercent ??
        (usage as { remaining_pct?: number } | undefined)?.remaining_pct;
      const quota =
        typeof rawQuota === "number" && Number.isFinite(rawQuota)
          ? Math.max(0, Math.min(100, rawQuota))
          : 85;

      let actor = actorsRef.current.get(m.id);
      const isNewActor = !actor;
      const wasOnBed = actor?.tag.dataset.sleepPhase === "bed";
      if (!actor) {
        actor = createChibi3D(scene, labelsEl, {
          id: m.id,
          name: m.display_name,
          x: isSleeping ? bed.x : desk.x,
          z: isSleeping ? bed.z : desk.z,
          rot: isSleeping ? bed.rot : Math.PI,
          color: m.avatar_color || COLORS[i % COLORS.length],
          hair: HAIRS[i % HAIRS.length],
          head: i % 3 === 1 ? "ponytail" : "short",
          female: i % 3 === 1,
          quota,
          accessories: ["waterCup", "coffee", "snack"],
          state: isSleeping ? "sleep" : "idle",
        });
        actor.tag.style.pointerEvents = "auto";
        actor.tag.style.cursor = "pointer";
        actor.tag.onclick = () => onSelectMemberRef.current(m.id);
        actorsRef.current.set(m.id, actor);
        actorsChanged = true;
      } else {
        if (actor.name !== m.display_name) {
          actor.name = m.display_name;
          actor.nameEl.textContent = m.display_name;
        }
        const quotaStr = String(quota);
        if (actor.fillEl && actor.tag.dataset.quota !== quotaStr) {
          actor.tag.dataset.quota = quotaStr;
          actor.fillEl.style.width = `${quota}%`;
          actor.fillEl.style.background =
            quota > 60 ? "#22c55e" : quota > 30 ? "#f59e0b" : "#ef4444";
        }
      }
      const nextSelected = m.id === selectedMemberId ? "1" : "0";
      if (actor.tag.dataset.selected !== nextSelected) {
        actor.tag.dataset.selected = nextSelected;
        actor.tag.classList.toggle("is-selected", nextSelected === "1");
      }

      const nowSec = performance.now() / 1000;
      const shouldQueueTask = Boolean(
        m.event_id &&
          !seenEventIdsRef.current.has(m.event_id) &&
          ((seededInitialEventsRef.current && (isReceiving || isWorking)) || isReceiving),
      );
      if (m.event_id) {
        seenEventIdsRef.current.add(m.event_id);
      }

      const stacks = pos.deskStacks[deskSlot];
      let targetStackIndex = 0;
      if (stacks) {
        const jobCount =
          isSleeping || isPresenting || isRejected
            ? 0
            : Math.max(m.active_jobs_count ?? 0, isReceiving || isWorking ? 1 : 0);
        const desiredVisible = Math.min(stacks.length, Math.max(0, jobCount));
        targetStackIndex = Math.max(0, Math.min(stacks.length - 1, desiredVisible - 1));

        if (desiredVisible === 0) {
          pendingDeskDropsRef.current.delete(deskSlot);
        } else if (shouldQueueTask) {
          const prevVisible = stacks.reduce((acc, st) => acc + (st.visible ? 1 : 0), 0);
          pendingDeskDropsRef.current.set(deskSlot, {
            minVisibleCap: Math.min(prevVisible, desiredVisible - 1),
            expiresAt: nowSec + 60,
          });
        }

        const pendingDrop = pendingDeskDropsRef.current.get(deskSlot);
        let effectiveVisible = desiredVisible;
        if (pendingDrop) {
          if (nowSec < pendingDrop.expiresAt) {
            effectiveVisible = Math.min(desiredVisible, pendingDrop.minVisibleCap);
          } else {
            pendingDeskDropsRef.current.delete(deskSlot);
          }
        }
        for (let si = 0; si < stacks.length; si++) {
          const stack = stacks[si]!;
          const nextVis = si < effectiveVisible;
          if (stack.visible !== nextVis) stack.visible = nextVis;
        }
      }

      let jobBubbleExpired = false;
      if (isReceiving || isWorking) {
        const bubbleKey = `${m.event_id ?? ""}|${m.bubble_text ?? ""}|${isReceiving ? "r" : "w"}`;
        const existing = jobBubbleTimersRef.current.get(m.id);
        if (!existing || existing.key !== bubbleKey) {
          jobBubbleTimersRef.current.set(m.id, { key: bubbleKey, expiresAt: nowSec + 4.5 });
        } else if (nowSec >= existing.expiresAt) {
          jobBubbleExpired = true;
        }
      } else {
        jobBubbleTimersRef.current.delete(m.id);
      }

      if (
        !leisurePlansRef.current.has(m.id) &&
        !resultDeliveriesRef.current.has(m.id) &&
        !sleepTransitionsRef.current.has(m.id)
      ) {
        if ((isReceiving || isWorking) && jobBubbleExpired) {
          setActorBubble(actor, null);
        } else {
          setActorBubble(actor, m.bubble_text, m.bubble_kind);
        }
      }

      if (!isSleeping) {
        const wasSleeping = sleepTransitionsRef.current.delete(m.id);
        if (wasSleeping) {
          if ((isReceiving || isWorking) && jobBubbleExpired) {
            setActorBubble(actor, null);
          } else {
            setActorBubble(actor, m.bubble_text, m.bubble_kind);
          }
        }
        delete actor.tag.dataset.sleepPhase;
        if (
          !isPresenting &&
          !deskReturnsRef.current.has(m.id) &&
          (
            wasSleeping ||
            (!leisurePlansRef.current.has(m.id) && officeZone(actor.root.position, pos.floorPlan) !== "work") ||
            ((isWorking || isReceiving || isRejected) &&
              (leisurePlansRef.current.has(m.id) || resultDeliveriesRef.current.has(m.id)))
          )
        ) {
          deskReturnsRef.current.set(m.id, {
            wpIndex: 0,
            route: officeRoute(pos.floorPlan, actor.root.position, desk),
            state: isRejected ? "sad" : isWorking || isPainting ? "work" : isReceiving ? "receive" : "idle",
          });
        }
      } else {
        deskReturnsRef.current.delete(m.id);
      }

      const painting = isPainting && !isPresenting;
      actor.tag.dataset.painting = painting ? String(deskSlot) : "";
      if (painting) nextPaintingDesks.add(deskSlot);

      const canTakeBreak =
        !resultDeliveriesRef.current.has(m.id) &&
        !deskReturnsRef.current.has(m.id) &&
        !isReceiving &&
        !isWorking &&
        !isPresenting &&
        !isRejected &&
        !isSleeping &&
        m.member_kind !== "human";

      if (canTakeBreak) {
        idleHomesRef.current.set(m.id, { x: desk.x, z: desk.z });
      } else {
        idleHomesRef.current.delete(m.id);
        leisurePlansRef.current.delete(m.id);
        nextLeisureRef.current.delete(m.id);
        delete actor.tag.dataset.leisure;
        delete actor.tag.dataset.leisurePhase;
      }

      // Secretary carries newly assigned task folders to all assigned Muses' desks in one trip
      if (shouldQueueTask) {
        const activeDeliv = secretaryDeliveryRef.current;
        const alreadyHeadingHere =
          activeDeliv?.kind === "muse_task" &&
          activeDeliv.phase === "to_desk" &&
          activeDeliv.currentStop?.memberId === m.id;
        if (!alreadyHeadingHere) {
          const stopData: SecretaryQueuedTask = {
            kind: "muse_task",
            targetX: desk.x - 1.45,
            targetZ: desk.z - 0.15,
            targetRot: Math.atan2(0.5, -0.55),
            rowAisleZ: desk.z + 0.65,
            bubbleText: "📋 Đi giao việc",
            memberId: m.id,
            deskSlot,
            targetStackIndex,
          };
          const existingIdx = secretaryQueueRef.current.findIndex(
            (q) => q.kind === "muse_task" && q.memberId === m.id,
          );
          if (existingIdx >= 0) {
            secretaryQueueRef.current[existingIdx] = stopData;
          } else {
            secretaryQueueRef.current.push(stopData);
          }
        }
      }

      const isReturningToDesk = deskReturnsRef.current.has(m.id);

      if (isPresenting) {
        deskReturnsRef.current.delete(m.id);
        const deliveryEvent = m.event_id || memberTask?.status || "presenting";
        if (presentedEventsRef.current.get(m.id) !== deliveryEvent && !resultDeliveriesRef.current.has(m.id)) {
          presentedEventsRef.current.set(m.id, deliveryEvent);
          handoverSeqRef.current += 1;
          const handoverKey = `${m.id}::${deliveryEvent}::#${handoverSeqRef.current}`;
          resultDeliveriesRef.current.set(m.id, {
            phase: "outbound",
            waypoint: 0,
            holdUntil: 0,
            home: { x: desk.x, z: desk.z },
            route: officeRoute(pos.floorPlan, actor.root.position, pos.managerFront),
            handoverKey,
            label: m.bubble_text || memberTask?.task_type || "Tài nguyên",
          });
          setActorBubble(actor, "Mang kết quả giao trưởng phòng", "present");
        } else if (!resultDeliveriesRef.current.has(m.id)) {
          actor.tx = desk.x;
          actor.tz = desk.z;
          actor.state = "idle";
          actor.docMesh.visible = false;
          setActorBubble(actor, null);
        }
      } else if (isReceiving) {
        if (!isReturningToDesk) {
          actor.tx = desk.x;
          actor.ty = 0;
          actor.tz = desk.z;
          actor.tRot = isPainting ? Math.PI : -Math.PI / 2;
          actor.state = isPainting ? "work" : "receive";
        }
        actor.docMesh.visible = false;
      } else if (isWorking) {
        if (!isReturningToDesk) {
          actor.tx = desk.x;
          actor.ty = 0;
          actor.tz = desk.z;
          actor.tRot = Math.PI;
          actor.state = "work";
        }
        actor.docMesh.visible = false;
      } else if (isRejected) {
        if (!isReturningToDesk) {
          actor.tx = desk.x;
          actor.ty = 0;
          actor.tz = desk.z;
          actor.tRot = Math.PI;
          actor.state = "sad";
        }
        actor.docMesh.visible = true;
      } else if (isSleeping) {
        if (!sleepTransitionsRef.current.has(m.id)) {
          if (isNewActor || wasOnBed) {
            actor.root.position.set(bed.x, bed.y, bed.z);
            actor.root.rotation.y = bed.rot;
            actor.bodyGroup.rotation.x = bed.y > 0.05 ? -Math.PI / 2 : 0.12;
            actor.bodyGroup.position.y = bed.y > 0.05 ? 0.18 : 0;
            actor.legL.rotation.x = 0;
            actor.legR.rotation.x = 0;
            actor.shinL.rotation.x = 0;
            actor.shinR.rotation.x = 0;
            actor.tx = bed.x;
            actor.ty = bed.y;
            actor.tz = bed.z;
            actor.tRot = bed.rot;
            actor.state = "sleep";
            actor.tag.dataset.sleepPhase = "bed";
            actor.zzzEl.style.display = "block";
            setActorBubble(actor, null);
            sleepTransitionsRef.current.set(m.id, {
              until: 0,
              bed,
              route: [],
              wpIndex: 0,
            });
          } else {
            const sleepRoute = officeRoute(pos.floorPlan, actor.root.position, bed);
            sleepTransitionsRef.current.set(m.id, {
              until: performance.now() / 1000 + 3,
              bed,
              route: sleepRoute,
              wpIndex: 0,
            });
            actor.tx = actor.root.position.x;
            actor.tz = actor.root.position.z;
            actor.state = "idle";
            setActorBubble(actor, "buồn ngủ quá đi ngủ thôi", "chat");
          }
        }
        actor.docMesh.visible = false;
      } else {
        if (!isReturningToDesk && !leisurePlansRef.current.has(m.id) && !resultDeliveriesRef.current.has(m.id)) {
          actor.tx = desk.x;
          actor.ty = 0;
          actor.tz = desk.z;
          actor.tRot = Math.PI;
          actor.state = "idle";
        }
        if (!resultDeliveriesRef.current.has(m.id)) actor.docMesh.visible = false;
      }

      if (!isPresenting && (isWorking || isReceiving || isSleeping || isRejected)) {
        resultDeliveriesRef.current.delete(m.id);
        delete actor.tag.dataset.delivery;
      }
      if (!isPresenting && !resultDeliveriesRef.current.has(m.id)) {
        presentedEventsRef.current.delete(m.id);
      }
    });

    workingDeskIndicesRef.current = nextWorkingDesks;
    paintingDeskIndicesRef.current = nextPaintingDesks;
    staffDeskMapRef.current = nextStaffDesks;

    if (staffMembers.length > 0) {
      seededInitialEventsRef.current = true;
    }

    // Remove departed members & removed project guests
    actorsRef.current.forEach((actor, id) => {
      if (!activeIds.has(id)) {
        scene.remove(actor.root);
        disposeObject3D(actor.root);
        actor.tag.remove();
        actorsRef.current.delete(id);
        tagTransformCacheRef.current.delete(id);
        idleHomesRef.current.delete(id);
        leisurePlansRef.current.delete(id);
        nextLeisureRef.current.delete(id);
        resultDeliveriesRef.current.delete(id);
        sleepTransitionsRef.current.delete(id);
        deskReturnsRef.current.delete(id);
        npcRestroomVisitsRef.current.delete(id);
        nextNpcRestroomRef.current.delete(id);
        guestSocialVisitsRef.current.delete(id);
        for (const key of nextGuestSocialRef.current.keys()) {
          if (key.startsWith(`${id}::`)) nextGuestSocialRef.current.delete(key);
        }
        presentedEventsRef.current.delete(id);
        jobBubbleTimersRef.current.delete(id);
        guestRepliesRef.current.delete(id);
        actorsChanged = true;
      }
    });
    if (actorsChanged) {
      shadowDirtyRef.current = true;
    }
  }, [director, bossDisplayName, secretaryDisplayName, members, staffMembers, tasks, activeGuests, guestsSig, recentApprovals, usageReports, selectedMemberId]);

  // Smooth camera glide when user picks a zone preset button in the HUD
  useEffect(() => {
    if (!cameraPreset || cameraPresetSeq <= 0) return;
    const camera = cameraRef.current;
    const controls = controlsRef.current;
    const pos = positionsRef.current;
    if (!camera || !controls || !pos) return;

    const dest = computePresetCamera(cameraPreset, pos);
    cameraGlideRef.current = {
      fromPos: camera.position.clone(),
      toPos: dest.position,
      fromTarget: controls.target.clone(),
      toTarget: dest.target,
      startTime: performance.now() / 1000,
      duration: 0.78,
    };
  }, [cameraPreset, cameraPresetSeq]);

  return (
    <div
      className="office-canvas-wrap"
      ref={wrapRef}
      style={{ position: "relative", width: "100%", height: "100%", overflow: "hidden" }}
    >
      <div
        ref={labelsRef}
        style={{ position: "absolute", inset: 0, pointerEvents: "none", overflow: "hidden", zIndex: 1 }}
      />
    </div>
  );
}
