import { useEffect, useRef } from "react";
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import type { UsageReport } from "../../lib/api";
import { buildOfficeEnvironment, type OfficePositions } from "./officeScene3D";
import { createChibi3D, type ChibiActor } from "./officeChibi3D";

export interface OfficeCanvas3DProps {
  director: { display_name?: string } | null;
  members: Array<{
    id: string;
    muse_id?: string | null;
    display_name: string;
    activity_state?: string;
  }>;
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

export function OfficeCanvas3D({
  director,
  members,
  tasks,
  briefingActive,
  usageReports,
  onSelectMember,
}: OfficeCanvas3DProps) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const labelsRef = useRef<HTMLDivElement>(null);
  const actorsRef = useRef<Map<string, ChibiActor>>(new Map());
  const positionsRef = useRef<OfficePositions | null>(null);
  const sceneRef = useRef<THREE.Scene | null>(null);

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
      x: -7.6,
      z: -7.2,
      rot: -0.3,
      color: "#e11d48",
      head: "ponytail",
      hair: "#3b2f2f",
      female: true,
      state: "stand",
    });
    const guardActor = createChibi3D(scene, labelsEl, {
      id: "__guard__",
      name: "Bảo vệ",
      x: 11.6,
      z: 8.6,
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
    let rafId = 0;

    const animate = () => {
      rafId = requestAnimationFrame(animate);
      const t = clock.getElapsedTime();
      const cw = wrap.clientWidth || 800;
      const ch = wrap.clientHeight || 600;

      let idx = 0;
      actorsRef.current.forEach((actor) => {
        idx += 1;
        const dx = actor.tx - actor.root.position.x;
        const dz = actor.tz - actor.root.position.z;
        const dist = Math.hypot(dx, dz);

        if (dist > 0.08) {
          const step = Math.min(dist, 0.11);
          actor.root.position.x += (dx / dist) * step;
          actor.root.position.z += (dz / dist) * step;
          actor.root.rotation.y = Math.atan2(dx, dz);
          actor.legL.rotation.x = Math.sin(t * 10 + idx) * 0.55;
          actor.legR.rotation.x = -Math.sin(t * 10 + idx) * 0.55;
          actor.armL.rotation.x = -Math.sin(t * 10 + idx) * 0.45;
          actor.armR.rotation.x = Math.sin(t * 10 + idx) * 0.45;
          actor.bodyGroup.rotation.x = 0;
          actor.bodyGroup.position.y = Math.abs(Math.sin(t * 10 + idx)) * 0.06;
          actor.zzzEl.style.display = "none";
        } else {
          actor.root.position.y += (actor.ty - actor.root.position.y) * 0.15;
          actor.root.rotation.y = actor.tRot;
          actor.legL.rotation.x = 0;
          actor.legR.rotation.x = 0;

          if (actor.state === "work") {
            actor.armL.rotation.x = -0.8 + Math.sin(t * 18 + idx) * 0.25;
            actor.armR.rotation.x = -0.8 - Math.sin(t * 18 + idx) * 0.25;
            actor.bodyGroup.rotation.x = 0;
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
            actor.bodyGroup.position.y = Math.abs(Math.sin(t * 6)) * 0.22;
            actor.zzzEl.style.display = "none";
          } else {
            actor.armL.rotation.x = 0;
            actor.armR.rotation.x = 0;
            actor.bodyGroup.rotation.x = 0;
            actor.bodyGroup.position.y = 0;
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
      camera.aspect = nw / nh;
      camera.updateProjectionMatrix();
      renderer.setSize(nw, nh);
    });
    ro.observe(wrap);

    return () => {
      cancelAnimationFrame(rafId);
      ro.disconnect();
      controls.dispose();
      renderer.dispose();
      renderer.domElement.remove();
      labelsEl.innerHTML = "";
      actorsRef.current.clear();
    };
  }, []);

  // Sync members & tasks to 3D actors
  useEffect(() => {
    const scene = sceneRef.current;
    const labelsEl = labelsRef.current;
    const pos = positionsRef.current;
    if (!scene || !labelsEl || !pos) return;

    const activeIds = new Set(["__director__", "__secretary__", "__guard__"]);

    members.slice(0, 12).forEach((m, i) => {
      activeIds.add(m.id);
      let actor = actorsRef.current.get(m.id);
      if (!actor) {
        const usage = m.muse_id ? usageReports?.get(m.muse_id) : undefined;
        const quota = (usage as { remaining_pct?: number } | undefined)?.remaining_pct ?? 85;
        actor = createChibi3D(scene, labelsEl, {
          id: m.id,
          name: m.display_name,
          x: pos.desks[i].x,
          z: pos.desks[i].z,
          rot: Math.PI,
          color: COLORS[i % COLORS.length],
          hair: HAIRS[i % HAIRS.length],
          head: i % 3 === 1 ? "ponytail" : "short",
          female: i % 3 === 1,
          quota,
          state: "idle",
        });
        actor.tag.style.pointerEvents = "auto";
        actor.tag.style.cursor = "pointer";
        actor.tag.onclick = () => onSelectMember(m.id);
        actorsRef.current.set(m.id, actor);
      }

      const memberTask = tasks.find((t) => t.assignee_member_id === m.id && t.status !== "approved");
      if (briefingActive) {
        const seat = pos.meetingSeats[i % pos.meetingSeats.length];
        actor.tx = seat.x;
        actor.ty = 0;
        actor.tz = seat.z;
        actor.tRot = seat.rot;
        actor.state = "sit";
        actor.docMesh.visible = false;
      } else if (m.activity_state === "offline") {
        const bed = pos.beds[i % pos.beds.length];
        actor.tx = bed.x;
        actor.ty = bed.y;
        actor.tz = bed.z;
        actor.tRot = Math.PI / 2;
        actor.state = "sleep";
        actor.docMesh.visible = false;
      } else if (memberTask?.status === "delivering" || memberTask?.status === "reviewing") {
        actor.tx = -8.6;
        actor.ty = 0;
        actor.tz = -5.2;
        actor.tRot = Math.PI;
        actor.state = "present";
        actor.docMesh.visible = true;
      } else if (memberTask?.status === "rejected") {
        actor.tx = pos.desks[i].x;
        actor.ty = 0;
        actor.tz = pos.desks[i].z;
        actor.tRot = Math.PI;
        actor.state = "sad";
        actor.docMesh.visible = true;
      } else if (m.activity_state === "working" || memberTask?.status === "in_progress") {
        actor.tx = pos.desks[i].x;
        actor.ty = 0;
        actor.tz = pos.desks[i].z;
        actor.tRot = Math.PI;
        actor.state = "work";
        actor.docMesh.visible = false;
      } else {
        actor.tx = pos.desks[i].x;
        actor.ty = 0;
        actor.tz = pos.desks[i].z;
        actor.tRot = Math.PI;
        actor.state = "idle";
        actor.docMesh.visible = false;
      }
    });

    // Remove departed members
    actorsRef.current.forEach((actor, id) => {
      if (!activeIds.has(id)) {
        scene.remove(actor.root);
        actor.tag.remove();
        actorsRef.current.delete(id);
      }
    });
  }, [members, tasks, briefingActive, usageReports, onSelectMember]);

  return (
    <div ref={wrapRef} style={{ position: "relative", width: "100%", height: "100%", overflow: "hidden" }}>
      <div
        ref={labelsRef}
        style={{ position: "absolute", inset: 0, pointerEvents: "none", overflow: "hidden" }}
      />
    </div>
  );
}
