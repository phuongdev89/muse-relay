import { useEffect, useRef } from "react";
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import type { UsageReport } from "../../lib/api";
import { buildOfficeEnvironment, type OfficePositions } from "./officeScene3D";
import { createChibi3D, setActorBubble, type ChibiActor } from "./officeChibi3D";
import { HOST_REPLIES } from "./officeLeisure";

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
}

export interface OfficeCanvas3DProps {
  director: {
    display_name?: string;
    live_status?: string;
    bubble_text?: string | null;
    bubble_kind?: "assign" | "receive" | "work" | "present" | "error" | "chat" | null;
    event_id?: string | null;
  } | null;
  members: OfficeCanvas3DMember[];
  tasks: Array<{
    assignee_member_id: string | null;
    status: string;
  }>;
  briefingActive: boolean;
  approvedDocsCount: number;
  usageReports?: Map<string, UsageReport>;
  selectedMemberId: string | null;
  onSelectMember: (id: string | null) => void;
}

interface SecretaryWaypoint {
  x: number;
  z: number;
  rot?: number;
}

interface SecretaryQueuedTask {
  targetX: number;
  targetZ: number;
  targetRot: number;
  bubbleText: string;
}

interface SecretaryDeliveryState {
  waypoints: SecretaryWaypoint[];
  wpIndex: number;
  phase: "to_desk" | "handing_over" | "returning";
  holdTimer: number;
  bubbleText: string;
}

interface LeisurePlan {
  kind: "walk" | "window" | "chat" | "drink" | "guard" | "sneak" | "secretary" | "boss" | "leaves" | "fight";
  route: Array<{ x: number; z: number }>;
  waypoint: number;
  phase: "outbound" | "rest" | "return";
  until: number;
  home: { x: number; z: number };
  facing: number;
  labelUntil: number;
  peerId?: string;
  label?: string;
  replied?: boolean;
  fightUntil?: number;
}

interface ResultDelivery {
  route: SecretaryWaypoint[];
  waypoint: number;
  phase: "outbound" | "handover" | "return";
  holdUntil: number;
  home: { x: number; z: number };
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
const SECRETARY_HOME: SecretaryWaypoint = { x: -7.6, z: -7.2, rot: -0.3 };
const SECRETARY_BOSS_PICKUP: SecretaryWaypoint = { x: -9.0, z: -6.5 };
const DOOR_BOSS_SIDE: SecretaryWaypoint = { x: -6.0, z: 1.5 };
const DOOR_WORK_SIDE: SecretaryWaypoint = { x: -4.2, z: 1.5 };
const GUARD_HOME = { x: 11.6, z: 8.6 };
const LEISURE_LABELS: Record<LeisurePlan["kind"], string> = {
  walk: "Đi dạo một vòng",
  window: "Ngắm cảnh bên cửa sổ",
  chat: "Tám chuyện một chút",
  drink: "Đi uống nước",
  guard: "Hỏi thăm bảo vệ",
  sneak: "Thử trốn đi chơi",
  fight: "Va nhau rồi cãi cọ!",
  secretary: "Đi hỏi thăm thư ký",
  boss: "Đi chào sếp",
  leaves: "Lén vặt lá cây",
};

export function OfficeCanvas3D({
  director,
  members,
  tasks,
  briefingActive,
  usageReports,
  selectedMemberId,
  onSelectMember,
}: OfficeCanvas3DProps) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const labelsRef = useRef<HTMLDivElement>(null);
  const actorsRef = useRef<Map<string, ChibiActor>>(new Map());
  const positionsRef = useRef<OfficePositions | null>(null);
  const sceneRef = useRef<THREE.Scene | null>(null);
  const secretaryQueueRef = useRef<SecretaryQueuedTask[]>([]);
  const secretaryDeliveryRef = useRef<SecretaryDeliveryState | null>(null);
  const seenEventIdsRef = useRef<Set<string>>(new Set());
  const seededInitialEventsRef = useRef(false);
  const onSelectMemberRef = useRef(onSelectMember);
  const idleHomesRef = useRef(new Map<string, { x: number; z: number }>());
  const leisurePlansRef = useRef(new Map<string, LeisurePlan>());
  const nextLeisureRef = useRef(new Map<string, number>());
  const resultDeliveriesRef = useRef(new Map<string, ResultDelivery>());
  const sleepTransitionsRef = useRef(new Map<string, {
    until: number;
    bed: { x: number; y: number; z: number };
  }>());
  const presentedEventsRef = useRef(new Map<string, string>());
  onSelectMemberRef.current = onSelectMember;

  // Initialize Three.js Scene once
  useEffect(() => {
    const wrap = wrapRef.current;
    const labelsEl = labelsRef.current;
    if (!wrap || !labelsEl) return;

    const scene = new THREE.Scene();
    scene.background = new THREE.Color("#111827");
    sceneRef.current = scene;

    const w = wrap.clientWidth || 800;
    const h = wrap.clientHeight || 600;
    const camera = new THREE.PerspectiveCamera(38, w / h, 0.1, 200);
    const fitCamera = (width: number, height: number) => {
      camera.aspect = width / height;
      camera.fov = THREE.MathUtils.radToDeg(
        2 * Math.atan(Math.tan(THREE.MathUtils.degToRad(38 / 2)) * Math.max(1, 1.65 * height / width)),
      );
      camera.updateProjectionMatrix();
    };
    fitCamera(w, h);
    camera.position.set(0, 26, 26);

    const renderer = new THREE.WebGLRenderer({ antialias: true });
    renderer.setSize(w, h);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    wrap.prepend(renderer.domElement);

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.06;
    controls.maxPolarAngle = Math.PI / 2.25;
    controls.minPolarAngle = 0.35;
    controls.minDistance = 14;
    controls.maxDistance = 45;
    controls.target.set(0, 0, 0);

    const hemi = new THREE.HemisphereLight("#fff7ed", "#334155", 1.15);
    scene.add(hemi);

    const dirLight = new THREE.DirectionalLight("#fffbeb", 1.55);
    dirLight.position.set(14, 26, 16);
    dirLight.castShadow = true;
    dirLight.shadow.mapSize.set(2048, 2048);
    dirLight.shadow.camera.left = -22;
    dirLight.shadow.camera.right = 22;
    dirLight.shadow.camera.top = 16;
    dirLight.shadow.camera.bottom = -16;
    dirLight.shadow.bias = -0.0005;
    scene.add(dirLight);

    positionsRef.current = buildOfficeEnvironment(scene);

    // Static NPCs: Director, Secretary, Guard
    const dirActor = createChibi3D(scene, labelsEl, {
      id: "__director__",
      name: director?.display_name || "Sếp LLM",
      x: -10.5,
      z: -7.8,
      rot: 0,
      color: "#1e293b",
      glasses: true,
      state: "sit",
    });
    const secActor = createChibi3D(scene, labelsEl, {
      id: "__secretary__",
      name: "Thư ký",
      x: SECRETARY_HOME.x,
      z: SECRETARY_HOME.z,
      rot: SECRETARY_HOME.rot,
      color: "#e11d48",
      head: "ponytail",
      hair: "#3b2f2f",
      female: true,
      state: "stand",
    });
    const guardActor = createChibi3D(scene, labelsEl, {
      id: "__guard__",
      name: "Bảo vệ",
      x: GUARD_HOME.x,
      z: GUARD_HOME.z,
      rot: -Math.PI / 4,
      color: "#1e3a8a",
      head: "cap",
      state: "sleep",
    });

    actorsRef.current.set("__director__", dirActor);
    actorsRef.current.set("__secretary__", secActor);
    actorsRef.current.set("__guard__", guardActor);

    const clock = new THREE.Clock();
    const projVec = new THREE.Vector3();
    let lastTime = 0;
    let rafId = 0;
    let guardScoldUntil = 0;
    const hostReplies = new Map<string, { text: string; until: number }>();
    const fightClouds = new Map<string, THREE.Group>();
    const dustGeometry = new THREE.SphereGeometry(0.55, 8, 6);
    const dustMaterial = new THREE.MeshStandardMaterial({ color: "#d6d3cf", roughness: 1 });
    const sparkGeometry = new THREE.OctahedronGeometry(0.22);
    const sparkMaterial = new THREE.MeshBasicMaterial({ color: "#ffcf33" });
    const touchingPairs = new Map<string, [string, string]>();

    const advanceSecretaryDelivery = (dt: number) => {
      const secretary = actorsRef.current.get("__secretary__");
      if (!secretary) return;

      const startNextQueued = () => {
        const next = secretaryQueueRef.current.shift();
        if (!next) return false;
        const onBossSide = secretary.root.position.x < -5.2;
        const waypoints: SecretaryWaypoint[] = onBossSide
          ? [
              SECRETARY_BOSS_PICKUP,
              DOOR_BOSS_SIDE,
              DOOR_WORK_SIDE,
              { x: next.targetX, z: next.targetZ, rot: next.targetRot },
            ]
          : [{ x: next.targetX, z: next.targetZ, rot: next.targetRot }];

        secretaryDeliveryRef.current = {
          waypoints,
          wpIndex: 0,
          phase: "to_desk",
          holdTimer: 0,
          bubbleText: next.bubbleText,
        };
        secretary.docMesh.visible = true;
        secretary.state = "present";
        setActorBubble(secretary, next.bubbleText, "assign");
        return true;
      };

      if (!secretaryDeliveryRef.current) {
        startNextQueued();
      }

      const deliv = secretaryDeliveryRef.current;
      if (!deliv) return;

      if (deliv.phase === "to_desk") {
        const wp = deliv.waypoints[deliv.wpIndex];
        if (!wp) {
          deliv.phase = "handing_over";
          deliv.holdTimer = 1.1;
          return;
        }
        secretary.tx = wp.x;
        secretary.tz = wp.z;
        if (wp.rot !== undefined) secretary.tRot = wp.rot;
        const dist = Math.hypot(
          wp.x - secretary.root.position.x,
          wp.z - secretary.root.position.z,
        );
        if (dist <= 0.14) {
          deliv.wpIndex += 1;
          if (deliv.wpIndex >= deliv.waypoints.length) {
            deliv.phase = "handing_over";
            deliv.holdTimer = 1.1;
            secretary.state = "present";
            secretary.docMesh.visible = true;
          }
        }
      } else if (deliv.phase === "handing_over") {
        deliv.holdTimer -= dt;
        if (deliv.holdTimer <= 0) {
          secretaryDeliveryRef.current = null;
          if (!startNextQueued()) {
            const returnWaypoints: SecretaryWaypoint[] =
              secretary.root.position.x >= -5.2
                ? [DOOR_WORK_SIDE, DOOR_BOSS_SIDE, SECRETARY_HOME]
                : [SECRETARY_HOME];
            secretaryDeliveryRef.current = {
              waypoints: returnWaypoints,
              wpIndex: 0,
              phase: "returning",
              holdTimer: 0,
              bubbleText: "",
            };
            secretary.docMesh.visible = false;
            secretary.state = "stand";
            setActorBubble(secretary, null);
          }
        }
      } else if (deliv.phase === "returning") {
        // If a new task arrives while returning on the workroom side, pivot directly to it
        if (secretaryQueueRef.current.length > 0 && secretary.root.position.x >= -5.2) {
          secretaryDeliveryRef.current = null;
          startNextQueued();
          return;
        }
        const wp = deliv.waypoints[deliv.wpIndex];
        if (!wp) {
          secretaryDeliveryRef.current = null;
          secretary.state = "stand";
          secretary.tRot = SECRETARY_HOME.rot ?? -0.3;
          return;
        }
        secretary.tx = wp.x;
        secretary.tz = wp.z;
        const dist = Math.hypot(
          wp.x - secretary.root.position.x,
          wp.z - secretary.root.position.z,
        );
        if (dist <= 0.14) {
          deliv.wpIndex += 1;
          if (deliv.wpIndex >= deliv.waypoints.length) {
            secretaryDeliveryRef.current = null;
            secretary.tx = SECRETARY_HOME.x;
            secretary.tz = SECRETARY_HOME.z;
            secretary.tRot = SECRETARY_HOME.rot ?? -0.3;
            secretary.state = "stand";
            secretary.docMesh.visible = false;
          }
        }
      }
    };

    const animate = () => {
      rafId = requestAnimationFrame(animate);
      const t = clock.getElapsedTime();
      const dt = Math.min(0.1, Math.max(0.001, t - lastTime));
      lastTime = t;
      const cw = wrap.clientWidth || 800;
      const ch = wrap.clientHeight || 600;

      advanceSecretaryDelivery(dt);
      const now = performance.now() / 1000;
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
          const peer = [...idleHomesRef.current.entries()].find(([peerId, peerHome]) =>
            peerId !== id && !leisurePlansRef.current.has(peerId) &&
            Math.abs(peerHome.z - home.z) < 1 && Math.abs(peerHome.x - home.x) < 5);
          const activities = ["walk", "window", "drink", "guard", "sneak", "secretary", "boss", "leaves"] as const;
          const kind = Math.random() < 0.3 && peer ? "chat" : activities[Math.floor(Math.random() * activities.length)]!;
          const aisleX = home.x + 1.8;
          const positions = positionsRef.current!;
          const plant = positions.plants[Math.floor(Math.random() * positions.plants.length)]!;
          const windowView = positions.windows[Math.floor(Math.random() * positions.windows.length)]!;
          const destination = kind === "chat" && peer
            ? { x: (home.x + peer[1].x) / 2, z: home.z + 1.8 }
            : kind === "drink" ? { x: 13.8, z: -2.5 }
            : kind === "guard" ? { x: 10.5, z: 8 }
            : kind === "sneak" ? { x: 12.7, z: 8.7 }
            : kind === "secretary" ? { x: -7.0, z: -6.0 }
            : kind === "boss" ? { x: -9.5, z: -5.2 }
            : kind === "leaves" ? { x: plant.x + (plant.x < 0 ? 0.8 : -0.8), z: plant.z + 0.5 }
            : kind === "window" ? { x: windowView.x, z: windowView.z }
            : { x: aisleX, z: [-3.7, 1.5, 7][Math.floor(Math.random() * 3)]! };
          plan = {
            kind, home, waypoint: 0, phase: "outbound", until: 0,
            facing: kind === "window" ? Math.PI : kind === "drink" ? Math.PI / 2 : 0,
            labelUntil: now + 3,
            route: [{ x: home.x, z: home.z + 1.8 }, { x: destination.x, z: home.z + 1.8 }, destination],
          };
          if (kind === "secretary" || kind === "boss" || (kind === "leaves" && plant.x < -5.2)) {
            plan.route = [
              { x: home.x, z: home.z + 1.8 }, { x: aisleX, z: home.z + 1.8 },
              { x: aisleX, z: 1.5 }, DOOR_WORK_SIDE, DOOR_BOSS_SIDE, destination,
            ];
          }
          leisurePlansRef.current.set(id, plan);
          if (kind === "chat" && peer) {
            leisurePlansRef.current.set(peer[0], {
              kind, home: peer[1], waypoint: 0, phase: "outbound", until: 0, facing: Math.PI,
              labelUntil: now + 3,
              route: [{ x: peer[1].x, z: peer[1].z + 1.8 }, { x: destination.x + 0.7, z: destination.z }],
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
            const hostId = plan.kind === "boss" ? "__director__" : plan.kind === "secretary" ? "__secretary__" : "__guard__";
            const host = actorsRef.current.get(hostId);
            const busy = plan.kind === "secretary" && secretaryDeliveryRef.current;
            if (host && !busy && host.root.position.distanceTo(actor.root.position) < 4) {
              const lines = HOST_REPLIES[plan.kind];
              hostReplies.set(hostId, { text: lines[Math.floor(Math.random() * lines.length)]!, until: now + 3 });
              plan.replied = true;
            }
          }
          actor.tRot = plan.facing;
          if (["chat", "guard", "secretary", "boss"].includes(plan.kind)) actor.state = "receive";
          if (plan.kind === "secretary" || plan.kind === "boss") {
            const host = actorsRef.current.get(plan.kind === "secretary" ? "__secretary__" : "__director__");
            if (host) actor.tRot = Math.atan2(host.root.position.x - actor.root.position.x,
              host.root.position.z - actor.root.position.z);
          }
          if (plan.kind === "guard" || plan.kind === "sneak" ||
            (plan.kind === "leaves" && Number.isFinite(plan.until))) {
            const guard = actorsRef.current.get("__guard__");
            if (guard) actor.tRot = Math.atan2(guard.root.position.x - actor.root.position.x,
              guard.root.position.z - actor.root.position.z);
            if ((plan.kind === "sneak" || plan.kind === "leaves") && Number.isFinite(plan.until)) actor.state = "sad";
          }
          if (plan.kind === "drink") actor.state = "thinking";
          if (plan.kind === "fight") {
            const peer = actorsRef.current.get(plan.peerId ?? "");
            if (!peer || leisurePlansRef.current.get(plan.peerId ?? "")?.kind !== "fight") {
              returnFromBreak(plan);
            } else {
              actor.tRot = Math.atan2(peer.root.position.x - actor.root.position.x, peer.root.position.z - actor.root.position.z);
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
            if (Math.hypot(actor.root.position.x - target.x, actor.root.position.z - target.z) < 0.18) plan.waypoint++;
          } else if (plan.phase === "outbound") {
            plan.phase = "rest";
            plan.until = plan.kind === "sneak" || plan.kind === "leaves" ? Infinity : now + 5 + Math.random() * 10;
            if (plan.kind === "window") {
              const view = positionsRef.current!.windows.reduce((nearest, item) =>
                Math.abs(item.x - actor.root.position.x) < Math.abs(nearest.x - actor.root.position.x) ? item : nearest);
              const choices = view.view.userData.scenery as THREE.Texture[];
              (view.view.material as THREE.MeshBasicMaterial).map = choices[Math.floor(Math.random() * choices.length)]!;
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
      // A pair must separate before another encounter can be rolled.
      touchingPairs.forEach(([id, peerId], key) => {
        const actor = actorsRef.current.get(id);
        const peer = actorsRef.current.get(peerId);
        if (!actor || !peer || actor.root.position.distanceTo(peer.root.position) > 1.6) touchingPairs.delete(key);
      });
      const isLeisureTraveler = (id: string, plan: LeisurePlan) => {
        const actor = actorsRef.current.get(id);
        return actor && plan.kind !== "fight" && plan.phase !== "rest" &&
          !resultDeliveriesRef.current.has(id) &&
          Math.hypot(actor.tx - actor.root.position.x, actor.tz - actor.root.position.z) > 0.08;
      };
      const walkers = [...leisurePlansRef.current.entries()].filter(([id, plan]) => isLeisureTraveler(id, plan));
      for (let a = 0; a < walkers.length; a++) {
        const [id, plan] = walkers[a]!;
        const actor = actorsRef.current.get(id);
        if (!actor || !isLeisureTraveler(id, plan)) continue;
        for (let b = a + 1; b < walkers.length; b++) {
          const [peerId, peerPlan] = walkers[b]!;
          const peer = actorsRef.current.get(peerId);
          const pairKey = JSON.stringify([id, peerId].sort());
          if (!peer || !isLeisureTraveler(peerId, peerPlan) || touchingPairs.has(pairKey) ||
            actor.root.position.distanceTo(peer.root.position) > 1.15) continue;
          touchingPairs.set(pairKey, [id, peerId]);
          const kind = Math.random() < 0.7 ? "chat" : "fight";
          for (const [participant, activity, other] of [
            [actor, plan, peer], [peer, peerPlan, actor],
          ] as const) {
            activity.kind = kind;
            activity.phase = "rest";
            activity.peerId = other.id;
            activity.until = kind === "fight" ? Infinity : now + 8;
            activity.fightUntil = kind === "fight" ? now + 10 : undefined;
            activity.labelUntil = now + 3;
            activity.label = undefined;
            activity.facing = Math.atan2(other.root.position.x - participant.root.position.x,
              other.root.position.z - participant.root.position.z);
            participant.tx = participant.root.position.x;
            participant.tz = participant.root.position.z;
            participant.tag.dataset.leisure = kind;
            setActorBubble(participant, LEISURE_LABELS[kind], "chat");
          }
          break;
        }
      }
      const guard = actorsRef.current.get("__guard__");
      if (guard) {
        const incidents = [...leisurePlansRef.current.entries()];
        const incident = incidents.find(([, plan]) => plan.kind === "fight" && plan.phase === "rest") ??
          incidents.find(([, plan]) => plan.kind === "leaves" && plan.phase === "rest") ??
          incidents.find(([, plan]) => plan.kind === "sneak" && plan.phase === "rest") ??
          incidents.find(([, plan]) => plan.kind === "guard" && plan.phase === "rest");
        const visitor = incident && actorsRef.current.get(incident[0]);
        guard.tx = visitor ? visitor.root.position.x + (incident![1].kind === "fight" ? 0 : -0.8) : GUARD_HOME.x;
        guard.tz = visitor ? visitor.root.position.z + 0.9 : GUARD_HOME.z;
        guard.state = visitor ? "receive" : "sleep";
        if (incident && visitor) {
          const [id, plan] = incident;
          guard.tag.dataset.intervention = plan.kind !== "guard" && Number.isFinite(plan.until)
            ? `resolved-${id}` : plan.kind;
          guard.tRot = Math.atan2(visitor.root.position.x - guard.root.position.x,
            visitor.root.position.z - guard.root.position.z);
          const arrived = Math.hypot(guard.tx - guard.root.position.x, guard.tz - guard.root.position.z) < 0.3;
          if (arrived && !Number.isFinite(plan.until) && now >= (plan.fightUntil ?? 0)) {
            const label = plan.kind === "fight" ? "Bảo vệ can ngăn, về bàn thôi" :
              plan.kind === "leaves" ? "Bị bảo vệ mắng, về bàn thôi" : "Bị bảo vệ chặn, về bàn thôi";
            if (plan.kind === "leaves") guardScoldUntil = now + 3;
            plan.until = now + (plan.kind === "leaves" ? 3 : 2);
            plan.labelUntil = now + 3;
            plan.label = label;
            setActorBubble(visitor, label, "chat");
            const peerPlan = leisurePlansRef.current.get(plan.peerId ?? "");
            if (peerPlan?.kind === "fight") {
              peerPlan.until = now + 2;
              peerPlan.label = label;
              peerPlan.labelUntil = now + 3;
            }
            guard.tag.dataset.intervention = `resolved-${id}`;
          }
        } else {
          delete guard.tag.dataset.intervention;
        }
        setActorBubble(guard, now < guardScoldUntil ? "!&^@%!#*!&" : null, "chat");
      }
      hostReplies.forEach((reply, id) => {
        const host = actorsRef.current.get(id);
        if (!host) return;
        const interrupted = (id === "__secretary__" && secretaryDeliveryRef.current) ||
          (id === "__guard__" && guard?.tag.dataset.intervention !== "guard");
        if (now >= reply.until || interrupted) {
          hostReplies.delete(id);
          if (!(id === "__guard__" && now < guardScoldUntil) && !(id === "__secretary__" && secretaryDeliveryRef.current)) {
            setActorBubble(host, id === "__director__" ? director?.bubble_text : null);
          }
        } else {
          setActorBubble(host, reply.text, "chat");
        }
      });
      const activeClouds = new Set<string>();
      leisurePlansRef.current.forEach((plan, id) => {
        if (plan.kind !== "fight" || plan.phase !== "rest" || Number.isFinite(plan.until) || !plan.peerId) return;
        const actor = actorsRef.current.get(id);
        const peer = actorsRef.current.get(plan.peerId);
        if (!actor || !peer || !idleHomesRef.current.has(plan.peerId)) return;
        const key = JSON.stringify([id, plan.peerId].sort());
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
          puff.position.set(Math.cos(angle) * radius, 0.45 + (i % 4) * 0.28 + Math.sin(t * 9 + i) * 0.12,
            Math.sin(angle) * radius);
          puff.scale.setScalar(0.7 + Math.sin(t * 8 + i) * 0.25);
          puff.rotation.set(t * 4 + i, t * 6 + i, t * 8);
        });
      });
      fightClouds.forEach((cloud, key) => {
        if (!activeClouds.has(key)) { scene.remove(cloud); fightClouds.delete(key); }
      });
      resultDeliveriesRef.current.forEach((delivery, id) => {
        const actor = actorsRef.current.get(id);
        if (!actor) return;
        actor.tag.dataset.delivery = delivery.phase;
        actor.ty = 0;
        actor.state = "present";
        actor.docMesh.visible = delivery.phase !== "return";
        if (delivery.phase === "handover") {
          actor.tRot = Math.PI;
          if (now >= delivery.holdUntil) {
            actor.docMesh.visible = false;
            delivery.phase = "return";
            delivery.route = [
              DOOR_BOSS_SIDE, DOOR_WORK_SIDE,
              { x: delivery.home.x, z: 1.5 }, delivery.home,
            ];
            delivery.waypoint = 0;
            setActorBubble(actor, null);
          }
          return;
        }
        const target = delivery.route[delivery.waypoint];
        if (target) {
          actor.tx = target.x;
          actor.tz = target.z;
          if (Math.hypot(actor.root.position.x - target.x, actor.root.position.z - target.z) < 0.18) {
            delivery.waypoint++;
          }
        } else if (delivery.phase === "outbound") {
          delivery.phase = "handover";
          delivery.holdUntil = now + 2;
          setActorBubble(actor, "Bàn giao kết quả", "present");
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

      sleepTransitionsRef.current.forEach((transition, id) => {
        const actor = actorsRef.current.get(id);
        if (!actor) return;
        const announcing = now < transition.until;
        actor.tag.dataset.sleepPhase = announcing ? "announcing" : "bed";
        if (announcing) {
          actor.tx = actor.root.position.x;
          actor.tz = actor.root.position.z;
          actor.ty = actor.root.position.y;
          actor.state = "idle";
          setActorBubble(actor, "buồn ngủ quá đi ngủ thôi", "chat");
        } else {
          actor.tx = transition.bed.x;
          actor.ty = transition.bed.y;
          actor.tz = transition.bed.z;
          actor.tRot = Math.PI / 2;
          actor.state = "sleep";
          setActorBubble(actor, null);
        }
      });
      let idx = 0;
      actorsRef.current.forEach((actor) => {
        idx += 1;
        const leisure = leisurePlansRef.current.get(actor.id);
        const drinking = leisure?.kind === "drink" && leisure.phase === "rest";
        const cup = actor.armR.getObjectByName("leisure-cup");
        if (cup) cup.visible = drinking;
        const dx = actor.tx - actor.root.position.x;
        const dz = actor.tz - actor.root.position.z;
        const dist = Math.hypot(dx, dz);

        if (dist > 0.08) {
          const step = Math.min(dist, actor.id === "__secretary__" ? 0.17 : 0.12);
          actor.root.position.x += (dx / dist) * step;
          actor.root.position.z += (dz / dist) * step;
          actor.root.rotation.y = Math.atan2(dx, dz);
          actor.legL.rotation.x = Math.sin(t * 10 + idx) * 0.55;
          actor.legR.rotation.x = -Math.sin(t * 10 + idx) * 0.55;
          if (actor.docMesh.visible) {
            // Keep both arms holding the document folder while walking
            actor.armL.rotation.x = -0.88;
            actor.armR.rotation.x = -0.88;
          } else {
            actor.armL.rotation.x = -Math.sin(t * 10 + idx) * 0.45;
            actor.armR.rotation.x = Math.sin(t * 10 + idx) * 0.45;
          }
          actor.bodyGroup.rotation.x = 0;
          actor.bodyGroup.position.y = Math.abs(Math.sin(t * 10 + idx)) * 0.06;
          actor.zzzEl.style.display = "none";
        } else {
          actor.root.position.y += (actor.ty - actor.root.position.y) * 0.15;
          actor.root.rotation.y = actor.tRot;
          actor.legL.rotation.x = 0;
          actor.legR.rotation.x = 0;

          if (drinking) {
            actor.armL.rotation.x = -0.3;
            actor.armR.rotation.x = -2.5 + Math.sin(t * 2) * 0.15;
            actor.bodyGroup.rotation.x = -0.04;
            actor.bodyGroup.position.y = 0;
            actor.zzzEl.style.display = "none";
          } else if (leisure?.kind === "leaves" && leisure.phase === "rest" && !Number.isFinite(leisure.until)) {
            actor.armL.rotation.x = -0.3;
            actor.armR.rotation.x = -1.3 + Math.sin(t * 9) * 0.35;
            actor.bodyGroup.rotation.x = 0.15;
            actor.bodyGroup.position.y = 0;
            actor.tRot = Math.PI / 2;
            actor.zzzEl.style.display = "none";
          } else if (leisure?.kind === "fight" && leisure.phase === "rest") {
            const stopped = Number.isFinite(leisure.until);
            actor.armL.rotation.x = stopped ? -0.3 : -1.6 + Math.sin(t * 12) * 0.55;
            actor.armR.rotation.x = stopped ? -0.3 : -1.6 - Math.sin(t * 12) * 0.55;
            actor.bodyGroup.rotation.x = stopped ? 0 : Math.sin(t * 8) * 0.12;
            actor.bodyGroup.position.y = stopped ? 0 : Math.abs(Math.sin(t * 8)) * 0.09;
            actor.zzzEl.style.display = "none";
          } else if (actor.state === "work") {
            actor.armL.rotation.x = -0.85 + Math.sin(t * 18 + idx) * 0.28;
            actor.armR.rotation.x = -0.85 - Math.sin(t * 18 + idx) * 0.28;
            actor.bodyGroup.rotation.x = 0.04;
            actor.bodyGroup.position.y = Math.abs(Math.sin(t * 9 + idx)) * 0.02;
            actor.zzzEl.style.display = "none";
          } else if (actor.state === "receive") {
            // Excited wave + nod while receiving a newly assigned task
            actor.armL.rotation.x = -0.4;
            actor.armR.rotation.x = -2.1 + Math.sin(t * 10 + idx) * 0.35;
            actor.bodyGroup.rotation.x = 0;
            actor.bodyGroup.position.y = Math.abs(Math.sin(t * 7 + idx)) * 0.12;
            actor.zzzEl.style.display = "none";
          } else if (actor.state === "assign") {
            // Director gesturing/pointing toward secretary & workroom while assigning task
            actor.legL.rotation.x = -Math.PI / 2.6;
            actor.legR.rotation.x = -Math.PI / 2.6;
            actor.armL.rotation.x = -0.35;
            actor.armR.rotation.x = -1.35 + Math.sin(t * 7) * 0.35;
            actor.bodyGroup.rotation.x = 0.06;
            actor.bodyGroup.position.y = Math.abs(Math.sin(t * 5)) * 0.03;
            actor.zzzEl.style.display = "none";
          } else if (actor.state === "thinking") {
            actor.legL.rotation.x = -Math.PI / 2.6;
            actor.legR.rotation.x = -Math.PI / 2.6;
            actor.armL.rotation.x = 0;
            actor.armR.rotation.x = -1.55 + Math.sin(t * 3) * 0.08;
            actor.bodyGroup.rotation.x = Math.sin(t * 2.5) * 0.04;
            actor.bodyGroup.position.y = 0;
            actor.zzzEl.style.display = "none";
          } else if (actor.state === "sleep") {
            actor.bodyGroup.rotation.x = actor.ty > 0 ? -Math.PI / 2 : 0.15;
            actor.bodyGroup.position.y = actor.ty > 0 ? 0.25 : 0;
            actor.armL.rotation.x = 0;
            actor.armR.rotation.x = 0;
            actor.zzzEl.style.display = "block";
          } else if (actor.state === "cheer") {
            actor.armL.rotation.x = -2.4 + Math.sin(t * 8) * 0.3;
            actor.armR.rotation.x = -2.4 + Math.sin(t * 8) * 0.3;
            actor.bodyGroup.rotation.x = 0;
            actor.bodyGroup.position.y = Math.abs(Math.sin(t * 6)) * 0.22;
            actor.zzzEl.style.display = "none";
          } else if (actor.state === "present") {
            const handingOver = resultDeliveriesRef.current.get(actor.id)?.phase === "handover";
            actor.armL.rotation.x = handingOver ? -1.4 : -0.95;
            actor.armR.rotation.x = handingOver ? -1.4 : -0.95;
            actor.bodyGroup.rotation.x = 0;
            actor.bodyGroup.position.y = Math.abs(Math.sin(t * 4 + idx)) * 0.03;
            actor.zzzEl.style.display = "none";
          } else if (actor.state === "sad") {
            actor.armL.rotation.x = 0.1;
            actor.armR.rotation.x = 0.1;
            actor.bodyGroup.rotation.x = 0.16;
            actor.bodyGroup.position.y = 0;
            actor.zzzEl.style.display = "none";
          } else if (actor.state === "sit") {
            actor.legL.rotation.x = -Math.PI / 2.4;
            actor.legR.rotation.x = -Math.PI / 2.4;
            actor.armL.rotation.x = 0;
            actor.armR.rotation.x = 0;
            actor.bodyGroup.rotation.x = 0;
            actor.bodyGroup.position.y = 0;
            actor.zzzEl.style.display = "none";
          } else {
            actor.armL.rotation.x = 0;
            actor.armR.rotation.x = 0;
            actor.bodyGroup.rotation.x = 0;
            actor.bodyGroup.position.y = Math.sin(t * 2 + idx) * 0.015;
            actor.zzzEl.style.display = "none";
          }
        }

        projVec.set(actor.root.position.x, actor.root.position.y + 2.15, actor.root.position.z);
        projVec.project(camera);
        const sx = (projVec.x * 0.5 + 0.5) * cw;
        const sy = (-projVec.y * 0.5 + 0.5) * ch;
        actor.tag.style.left = `${sx}px`;
        actor.tag.style.top = `${sy}px`;
      });

      controls.update();
      renderer.render(scene, camera);
    };
    animate();

    const ro = new ResizeObserver(() => {
      const nw = wrap.clientWidth || 800;
      const nh = wrap.clientHeight || 600;
      fitCamera(nw, nh);
      renderer.setSize(nw, nh);
    });
    ro.observe(wrap);

    return () => {
      cancelAnimationFrame(rafId);
      ro.disconnect();
      controls.dispose();
      fightClouds.forEach(cloud => scene.remove(cloud));
      dustGeometry.dispose();
      dustMaterial.dispose();
      sparkGeometry.dispose();
      sparkMaterial.dispose();
      secretaryQueueRef.current = [];
      secretaryDeliveryRef.current = null;
      renderer.dispose();
      renderer.domElement.remove();
      labelsEl.innerHTML = "";
      actorsRef.current.clear();
      idleHomesRef.current.clear();
      leisurePlansRef.current.clear();
      nextLeisureRef.current.clear();
      resultDeliveriesRef.current.clear();
      sleepTransitionsRef.current.clear();
      presentedEventsRef.current.clear();
    };
  }, []);

  // Sync members, director & live chat/task activity to 3D actors
  useEffect(() => {
    const scene = sceneRef.current;
    const labelsEl = labelsRef.current;
    const pos = positionsRef.current;
    if (!scene || !labelsEl || !pos) return;

    const dirActor = actorsRef.current.get("__director__");
    if (dirActor) {
      const nextDirName = director?.display_name || "Sếp LLM";
      if (dirActor.name !== nextDirName) {
        dirActor.name = nextDirName;
        const nameEl = dirActor.tag.querySelector(".office-3d-name");
        if (nameEl) nameEl.textContent = nextDirName;
      }
      if (director?.live_status === "assigning" || director?.live_status === "speaking") {
        dirActor.state = "assign";
        dirActor.tRot = Math.PI / 3;
      } else if (director?.live_status === "thinking") {
        dirActor.state = "thinking";
        dirActor.tRot = 0;
      } else {
        dirActor.state = "sit";
        dirActor.tRot = 0;
      }
      setActorBubble(dirActor, director?.bubble_text, director?.bubble_kind);
    }

    const activeIds = new Set(["__director__", "__secretary__", "__guard__"]);
    const staffMembers = members.filter((m) => m.member_kind !== "openai");

    staffMembers.forEach((m, i) => {
      activeIds.add(m.id);

      const deskIdx =
        typeof m.desk_slot === "number" && Number.isFinite(m.desk_slot) && m.desk_slot >= 0
          ? Math.floor(m.desk_slot)
          : i;
      const bunkIdx =
        typeof m.bunk_slot === "number" && Number.isFinite(m.bunk_slot) && m.bunk_slot >= 0
          ? Math.floor(m.bunk_slot)
          : i;
      const desk = pos.desks[deskIdx % pos.desks.length];
      const bed = pos.beds[bunkIdx % pos.beds.length];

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
      if (!actor) {
        actor = createChibi3D(scene, labelsEl, {
          id: m.id,
          name: m.display_name,
          x: desk.x,
          z: desk.z,
          rot: Math.PI,
          color: m.avatar_color || COLORS[i % COLORS.length],
          hair: HAIRS[i % HAIRS.length],
          head: i % 3 === 1 ? "ponytail" : "short",
          female: i % 3 === 1,
          quota,
          state: "idle",
        });
        actor.tag.style.pointerEvents = "auto";
        const cup = new THREE.Mesh(
          new THREE.CylinderGeometry(0.095, 0.07, 0.18, 12),
          new THREE.MeshStandardMaterial({ color: "#e0f2fe" }),
        );
        cup.name = "leisure-cup";
        cup.position.set(0, -0.34, 0.08);
        cup.visible = false;
        actor.armR.add(cup);
        actor.tag.style.cursor = "pointer";
        actor.tag.onclick = () => onSelectMemberRef.current(m.id);
        actorsRef.current.set(m.id, actor);
      } else {
        if (actor.name !== m.display_name) {
          actor.name = m.display_name;
          const nameEl = actor.tag.querySelector(".office-3d-name");
          if (nameEl) nameEl.textContent = m.display_name;
        }
        const fillEl = actor.tag.querySelector(".office-3d-fill") as HTMLElement | null;
        if (fillEl) {
          fillEl.style.width = `${quota}%`;
          fillEl.style.background =
            quota > 60 ? "#22c55e" : quota > 30 ? "#f59e0b" : "#ef4444";
        }
      }
      actor.tag.classList.toggle("is-selected", m.id === selectedMemberId);
      if (!leisurePlansRef.current.has(m.id) && !resultDeliveriesRef.current.has(m.id) &&
        !sleepTransitionsRef.current.has(m.id)) {
        setActorBubble(actor, m.bubble_text, m.bubble_kind);
      }

      const memberTask =
        tasks.find(
          (t) =>
            t.assignee_member_id === m.id &&
            t.status !== "approved" &&
            t.status !== "done",
        ) ?? null;

      const isReceiving =
        m.activity_state === "receiving" || m.live_status === "receiving";
      const isWorking =
        m.activity_state === "working" ||
        m.live_status === "working" ||
        memberTask?.status === "working" ||
        memberTask?.status === "in_progress";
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
      if (!isSleeping) {
        if (sleepTransitionsRef.current.delete(m.id)) setActorBubble(actor, m.bubble_text, m.bubble_kind);
        delete actor.tag.dataset.sleepPhase;
      }
      const canTakeBreak = !resultDeliveriesRef.current.has(m.id) && !isReceiving && !isWorking && !isPresenting &&
        !isRejected && !isSleeping && !briefingActive && m.member_kind !== "human";
      if (canTakeBreak) {
        idleHomesRef.current.set(m.id, { x: desk.x, z: desk.z });
      } else {
        idleHomesRef.current.delete(m.id);
        leisurePlansRef.current.delete(m.id);
        nextLeisureRef.current.delete(m.id);
        delete actor.tag.dataset.leisure;
        delete actor.tag.dataset.leisurePhase;
      }

      // Have the Secretary physically carry the assignment document to the staff member's desk
      if (m.event_id && !seenEventIdsRef.current.has(m.event_id)) {
        seenEventIdsRef.current.add(m.event_id);
        if ((seededInitialEventsRef.current && (isReceiving || isWorking)) || isReceiving) {
          secretaryQueueRef.current.push({
            targetX: desk.x - 1.45,
            targetZ: desk.z + 0.65,
            targetRot: Math.PI / 2,
            bubbleText: `📄 Đưa việc → ${m.display_name}`,
          });
        }
      }

      if (briefingActive && !isSleeping) {
        resultDeliveriesRef.current.delete(m.id);
        delete actor.tag.dataset.delivery;
        const seat = pos.meetingSeats[i % pos.meetingSeats.length];
        actor.tx = seat.x;
        actor.ty = 0;
        actor.tz = seat.z;
        actor.tRot = seat.rot;
        actor.state = "sit";
        actor.docMesh.visible = false;
      } else if (isPresenting) {
        const deliveryEvent = m.event_id || memberTask?.status || "presenting";
        if (presentedEventsRef.current.get(m.id) !== deliveryEvent && !resultDeliveriesRef.current.has(m.id)) {
          presentedEventsRef.current.set(m.id, deliveryEvent);
          resultDeliveriesRef.current.set(m.id, {
            phase: "outbound", waypoint: 0, holdUntil: 0,
            home: { x: desk.x, z: desk.z },
            route: [
              { x: desk.x, z: desk.z + 1.8 }, { x: desk.x + 1.8, z: desk.z + 1.8 },
              { x: desk.x + 1.8, z: 1.5 }, DOOR_WORK_SIDE, DOOR_BOSS_SIDE,
              { x: -8.6, z: -5.2 },
            ],
          });
          setActorBubble(actor, "Mang kết quả về bàn giao", "present");
        } else if (!resultDeliveriesRef.current.has(m.id)) {
          actor.tx = desk.x;
          actor.tz = desk.z;
          actor.state = "idle";
          actor.docMesh.visible = false;
          setActorBubble(actor, null);
        }
      } else if (isReceiving) {
        actor.tx = desk.x;
        actor.ty = 0;
        actor.tz = desk.z;
        actor.tRot = -Math.PI / 2;
        actor.state = "receive";
        actor.docMesh.visible = false;
      } else if (isWorking) {
        actor.tx = desk.x;
        actor.ty = 0;
        actor.tz = desk.z;
        actor.tRot = Math.PI;
        actor.state = "work";
        actor.docMesh.visible = false;
      } else if (isRejected) {
        actor.tx = desk.x;
        actor.ty = 0;
        actor.tz = desk.z;
        actor.tRot = Math.PI;
        actor.state = "sad";
        actor.docMesh.visible = true;
      } else if (isSleeping) {
        if (!sleepTransitionsRef.current.has(m.id)) {
          sleepTransitionsRef.current.set(m.id, { until: performance.now() / 1000 + 3, bed });
          actor.tx = actor.root.position.x;
          actor.tz = actor.root.position.z;
          actor.state = "idle";
          setActorBubble(actor, "buồn ngủ quá đi ngủ thôi", "chat");
        }
        actor.docMesh.visible = false;
      } else {
        if (!leisurePlansRef.current.has(m.id) && !resultDeliveriesRef.current.has(m.id)) {
          actor.tx = desk.x;
          actor.ty = 0;
          actor.tz = desk.z;
          actor.tRot = Math.PI;
          actor.state = "idle";
        }
        if (!resultDeliveriesRef.current.has(m.id)) actor.docMesh.visible = false;
      }
      if ((!isPresenting && (isWorking || isReceiving || isSleeping || isRejected)) || briefingActive) {
        resultDeliveriesRef.current.delete(m.id);
        delete actor.tag.dataset.delivery;
      }
      if (!isPresenting && !resultDeliveriesRef.current.has(m.id)) presentedEventsRef.current.delete(m.id);
    });

    if (staffMembers.length > 0) {
      seededInitialEventsRef.current = true;
    }

    // Remove departed members
    actorsRef.current.forEach((actor, id) => {
      if (!activeIds.has(id)) {
        scene.remove(actor.root);
        actor.tag.remove();
        actorsRef.current.delete(id);
        idleHomesRef.current.delete(id);
        leisurePlansRef.current.delete(id);
        nextLeisureRef.current.delete(id);
        resultDeliveriesRef.current.delete(id);
        sleepTransitionsRef.current.delete(id);
        presentedEventsRef.current.delete(id);
      }
    });
  }, [director, members, tasks, briefingActive, usageReports, selectedMemberId]);

  return (
    <div className="office-canvas-wrap" ref={wrapRef} style={{ position: "relative", width: "100%", height: "100%", overflow: "hidden" }}>
      <div
        ref={labelsRef}
        style={{ position: "absolute", inset: 0, pointerEvents: "none", overflow: "hidden" }}
      />
    </div>
  );
}
