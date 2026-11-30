import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type MouseEvent as ReactMouseEvent,
  type WheelEvent as ReactWheelEvent,
} from "react";
import {
  generateToolMedia,
  generateToolStoryboard,
  getDropboxTempLink,
  getDropboxThumb,
  updateToolProject,
  uploadFileToMuseDropbox,
} from "../../lib/api";
import { fileName } from "../../lib/dropbox";
import { tNow, useLang } from "../../lib/i18n";
import { newUuid } from "../../lib/uuid";
import type {
  CinemaFlowMediaRef,
  CinemaFlowNodePosition,
  CinemaFlowProjectState,
  CinemaFlowScenePlan,
  CinemaFlowSceneRole,
  CinemaFlowSceneState,
  CinemaFlowStoryboard,
  Muse,
  OpenAIAgent,
  ToolProject,
} from "../../types";
import {
  BotIcon,
  CheckIcon,
  ChevronLeftIcon,
  DownloadIcon,
  EditIcon,
  EyeIcon,
  FileTextIcon,
  ImageIcon,
  LayersIcon,
  LockIcon,
  PanelRightIcon,
  PlayIcon,
  RefreshIcon,
  ReplyIcon,
  SlidersIcon,
  TrashIcon,
  UploadIcon,
  VideoIcon,
  WandIcon,
  XIcon,
} from "../common/Icons";
import { Modal, copyText, toast } from "../common/ui";
import "./CinemaFlowCanvas.css";

const CARD_WIDTH = 320;
const ROOT_WIDTH = 420;
const ROOT_HEIGHT = 480;
const BRANCH_HEIGHT = 186;
const FRAME_HEIGHT = 408;
const VIDEO_HEIGHT = 560;
const COL_GAP = 70;

const ASPECT_RATIOS = ["9:16", "16:9", "1:1", "4:5", "3:4"] as const;
const CANDIDATE_COUNTS = [1, 2, 3, 4] as const;

const WONDER_MINIS_KNOWLEDGE = {
  version: "CINEMAFLOW - 2026-11-26",
  principles: {
    visualStyle:
      "High-end cinematic live-action direction, realistic lighting, organic textures, balanced depth of field, and crisp professional visual composition.",
    forbidden: [
      "No on-screen text, titles, subtitles, or watermarks",
      "No commercial logos or branded labels",
      "No fisheye distortion, no black vignetting, no dark curved corners, no low-resolution visual artifacts",
    ],
    continuity:
      "Strict causal dependency: Hook S01 starts the story arc. Each subsequent scene S(n) naturally develops and builds upon the preceding scene S(n-1) to ensure flawless visual continuity across the entire production.",
  },
};

const SAMPLE_STORYBOARD_DATA = {
  topic: "Golden artisan pancakes, culinary perfection",
  sceneCount: 3,
  scenes: [
    {
      id: "S01",
      nameVi: "Gourmet pancake mở màn",
      role: "hook",
      durationSeconds: 5,
      startPrompt:
        "A masterfully prepared stack of golden fluffy pancakes on a modern ceramic plate, glistening butter melting on top, gourmet kitchen lighting",
      endPrompt:
        "Warm amber maple syrup drizzled lavishly over the stack, gentle steam rising gracefully into the air",
      videoPrompt:
        "Rich golden maple syrup cascades down over the warm fluffy pancake stack in slow motion, studio culinary lighting, smooth locked-off camera shot",
    },
    {
      id: "S02",
      nameVi: "Rót bột bánh vào chảo nóng",
      role: "setup",
      durationSeconds: 6,
      startPrompt:
        "Shimmering melted butter in a heavy-bottomed gourmet skillet, a stainless steel ladle pouring smooth creamy batter",
      endPrompt:
        "Three perfectly round golden pancakes cooking in the skillet, aerated bubbles forming across the surface",
      videoPrompt:
        "Smooth creamy batter streams down from ladle forming golden circular discs in sizzling pan, delicate steam rising, locked professional shot",
    },
    {
      id: "S03",
      nameVi: "Lật bánh vàng ruộm và thưởng thức",
      role: "reward",
      durationSeconds: 6,
      startPrompt:
        "A chef spatula sliding smoothly under the first pancake, golden-brown caramelized base revealed",
      endPrompt:
        "The plated stack garnished with fresh organic berries, a fork cutting an appetizing tender bite, ultimate culinary reward",
      videoPrompt:
        "Chef spatula flips pancake with effortless fluid flick showing golden toasted crust, slow motion plating with berries and syrup, cinematic quality",
    },
  ],
};

const SAMPLE_STORYBOARD_JSON = JSON.stringify(SAMPLE_STORYBOARD_DATA, null, 2);

function clampDuration(raw: unknown, fallback = 8): number {
  const num = typeof raw === "number" && Number.isFinite(raw) ? Math.round(raw) : fallback;
  return Math.max(5, Math.min(10, num));
}

function clampSceneCount(raw: unknown, fallback = 8): number {
  const num = typeof raw === "number" && Number.isFinite(raw) ? Math.round(raw) : fallback;
  return Math.max(4, Math.min(25, num));
}

function computeInitialLayout(numScenes: number): Record<string, CinemaFlowNodePosition> {
  const safeCount = Math.max(1, numScenes);
  const positions: Record<string, CinemaFlowNodePosition> = {};
  const CONFIG_IMG_X = 60;
  const CHAR_X = CONFIG_IMG_X + CARD_WIDTH + COL_GAP;
  const startX = CHAR_X + CARD_WIDTH + COL_GAP;
  const sceneColumnsWidth = safeCount * CARD_WIDTH + (safeCount - 1) * COL_GAP;
  const rootX = Math.max(startX, startX + (sceneColumnsWidth - ROOT_WIDTH) / 2);
  const rootY = 50;

  positions.config = { x: CONFIG_IMG_X, y: 50 };
  positions.character = { x: Math.max(CHAR_X, rootX - CARD_WIDTH - COL_GAP), y: 50 };
  positions.root = { x: rootX, y: rootY };
  positions.config_video = { x: rootX + ROOT_WIDTH + COL_GAP, y: 50 };

  const TIER_BRANCH_Y = rootY + ROOT_HEIGHT + 90;
  const TIER_START_Y = TIER_BRANCH_Y + BRANCH_HEIGHT + 65;
  const TIER_END_Y = TIER_START_Y + FRAME_HEIGHT + 65;
  const TIER_VIDEO_Y = TIER_END_Y + FRAME_HEIGHT + 65;

  for (let i = 0; i < safeCount; i++) {
    const colX = startX + i * (CARD_WIDTH + COL_GAP);
    positions[`branch_${i}`] = { x: colX, y: TIER_BRANCH_Y };
    positions[`start_${i}`] = { x: colX, y: TIER_START_Y };
    positions[`end_${i}`] = { x: colX, y: TIER_END_Y };
    positions[`video_${i}`] = { x: colX, y: TIER_VIDEO_Y };
  }
  return positions;
}

function sanitizeMediaRef(raw: unknown): CinemaFlowMediaRef | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const path = typeof r.dropbox_path === "string" ? r.dropbox_path.trim() : "";
  if (!path) return null;
  return {
    id: typeof r.id === "string" && r.id ? r.id : newUuid(),
    dropbox_path: path,
    ...(typeof r.muse_recipient === "string" && r.muse_recipient
      ? { muse_recipient: r.muse_recipient }
      : {}),
    ...(typeof r.muse_name === "string" && r.muse_name ? { muse_name: r.muse_name } : {}),
    ...(typeof r.created_at === "string" && r.created_at ? { created_at: r.created_at } : {}),
  };
}

function sanitizeRole(raw: unknown, idx: number, total: number): CinemaFlowSceneRole {
  if (raw === "hook" || raw === "setup" || raw === "body" || raw === "reward") return raw;
  if (idx === 0) return "hook";
  if (idx === 1) return "setup";
  if (idx === total - 1) return "reward";
  return "body";
}

function hydrateState(rawState: ToolProject["state"]): CinemaFlowProjectState {
  const r =
    rawState && typeof rawState === "object" && !Array.isArray(rawState)
      ? (rawState as Record<string, unknown>)
      : {};

  const topicInput = typeof r.topicInput === "string" ? r.topicInput : "";
  const sceneCount = clampSceneCount(r.sceneCount, 8);
  const aspectRatio =
    typeof r.aspectRatio === "string" &&
    (ASPECT_RATIOS as readonly string[]).includes(r.aspectRatio)
      ? r.aspectRatio
      : "9:16";
  const genCountPerNode =
    typeof r.genCountPerNode === "number" && r.genCountPerNode >= 1 && r.genCountPerNode <= 4
      ? Math.round(r.genCountPerNode)
      : 4;
  const defaultVideoDuration = clampDuration(r.defaultVideoDuration, 8);
  const autoSequential = Boolean(r.autoSequential);
  const autoReuseImages = Boolean(r.autoReuseImages);

  const characterImages = Array.isArray(r.characterImages)
    ? r.characterImages
        .map(sanitizeMediaRef)
        .filter((c): c is CinemaFlowMediaRef => c !== null)
        .slice(0, 2)
    : [];

  const rawScenes = Array.isArray(r.scenes) ? r.scenes : [];
  const total = rawScenes.length;
  const scenes: CinemaFlowSceneState[] = [];
  for (let i = 0; i < total; i++) {
    const item = rawScenes[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const sObj = item as Record<string, unknown>;
    const rawPlan =
      sObj.plan && typeof sObj.plan === "object" && !Array.isArray(sObj.plan)
        ? (sObj.plan as Record<string, unknown>)
        : {};
    const plan: CinemaFlowScenePlan = {
      id:
        typeof rawPlan.id === "string" && rawPlan.id.trim()
          ? rawPlan.id.trim()
          : `S${String(i + 1).padStart(2, "0")}`,
      nameVi:
        typeof rawPlan.nameVi === "string" && rawPlan.nameVi.trim()
          ? rawPlan.nameVi
          : `Cảnh ${i + 1}`,
      role: sanitizeRole(rawPlan.role, i, total),
      durationSeconds: clampDuration(rawPlan.durationSeconds, defaultVideoDuration),
      editorialTrimNotes:
        typeof rawPlan.editorialTrimNotes === "string" ? rawPlan.editorialTrimNotes : "",
      startPrompt: typeof rawPlan.startPrompt === "string" ? rawPlan.startPrompt : "",
      endPrompt: typeof rawPlan.endPrompt === "string" ? rawPlan.endPrompt : "",
      videoPrompt: typeof rawPlan.videoPrompt === "string" ? rawPlan.videoPrompt : "",
      scaleAnchorDesc:
        typeof rawPlan.scaleAnchorDesc === "string" ? rawPlan.scaleAnchorDesc : "",
      stateChange: typeof rawPlan.stateChange === "string" ? rawPlan.stateChange : "",
    };

    const rawStart =
      sObj.startFrame && typeof sObj.startFrame === "object"
        ? (sObj.startFrame as Record<string, unknown>)
        : {};
    const rawEnd =
      sObj.endFrame && typeof sObj.endFrame === "object"
        ? (sObj.endFrame as Record<string, unknown>)
        : {};
    const rawVid =
      sObj.video && typeof sObj.video === "object"
        ? (sObj.video as Record<string, unknown>)
        : {};

    scenes.push({
      plan,
      startFrame: {
        prompt: typeof rawStart.prompt === "string" ? rawStart.prompt : plan.startPrompt,
        candidates: Array.isArray(rawStart.candidates)
          ? rawStart.candidates
              .map(sanitizeMediaRef)
              .filter((c): c is CinemaFlowMediaRef => c !== null)
          : [],
        selected: sanitizeMediaRef(rawStart.selected),
        isExactVisualReuse: Boolean(rawStart.isExactVisualReuse),
        isGenerating: false,
        isUploading: false,
        error: null,
      },
      endFrame: {
        prompt: typeof rawEnd.prompt === "string" ? rawEnd.prompt : plan.endPrompt,
        candidates: Array.isArray(rawEnd.candidates)
          ? rawEnd.candidates
              .map(sanitizeMediaRef)
              .filter((c): c is CinemaFlowMediaRef => c !== null)
          : [],
        selected: sanitizeMediaRef(rawEnd.selected),
        isGenerating: false,
        isUploading: false,
        error: null,
      },
      video: {
        dropbox_path:
          typeof rawVid.dropbox_path === "string" && rawVid.dropbox_path.trim()
            ? rawVid.dropbox_path.trim()
            : null,
        ...(typeof rawVid.muse_recipient === "string" && rawVid.muse_recipient
          ? { muse_recipient: rawVid.muse_recipient }
          : {}),
        ...(typeof rawVid.muse_name === "string" && rawVid.muse_name
          ? { muse_name: rawVid.muse_name }
          : {}),
        ...(typeof rawVid.lastRenderDuration === "number"
          ? { lastRenderDuration: rawVid.lastRenderDuration }
          : {}),
        customVideoPrompt:
          typeof rawVid.customVideoPrompt === "string"
            ? rawVid.customVideoPrompt
            : plan.videoPrompt,
        isRendering: false,
        error: null,
      },
    });
  }

  let storyboard: CinemaFlowStoryboard | null = null;
  if (r.storyboard && typeof r.storyboard === "object" && !Array.isArray(r.storyboard)) {
    const sb = r.storyboard as Record<string, unknown>;
    storyboard = {
      topic: typeof sb.topic === "string" ? sb.topic : topicInput,
      category: typeof sb.category === "string" ? sb.category : "creative",
      totalDurationSeconds:
        typeof sb.totalDurationSeconds === "number"
          ? sb.totalDurationSeconds
          : scenes.reduce((acc, s) => acc + s.plan.durationSeconds, 0),
      scenes: scenes.map((s) => s.plan),
      dependencyExplanation:
        typeof sb.dependencyExplanation === "string" ? sb.dependencyExplanation : "",
    };
  } else if (scenes.length > 0) {
    storyboard = {
      topic: topicInput,
      category: "creative",
      totalDurationSeconds: scenes.reduce((acc, s) => acc + s.plan.durationSeconds, 0),
      scenes: scenes.map((s) => s.plan),
      dependencyExplanation: "",
    };
  }

  const baseLayout = computeInitialLayout(scenes.length || sceneCount);
  const savedPositions =
    r.nodePositions && typeof r.nodePositions === "object" && !Array.isArray(r.nodePositions)
      ? (r.nodePositions as Record<string, unknown>)
      : {};
  const nodePositions: Record<string, CinemaFlowNodePosition> = { ...baseLayout };
  for (const [key, val] of Object.entries(savedPositions)) {
    if (
      val &&
      typeof val === "object" &&
      typeof (val as Record<string, unknown>).x === "number" &&
      typeof (val as Record<string, unknown>).y === "number"
    ) {
      nodePositions[key] = {
        x: Number((val as Record<string, unknown>).x),
        y: Number((val as Record<string, unknown>).y),
      };
    }
  }

  return {
    version: "2026-11-26",
    topicInput,
    sceneCount,
    aspectRatio,
    genCountPerNode,
    defaultVideoDuration,
    autoSequential,
    autoReuseImages,
    characterImages,
    storyboard,
    scenes,
    nodePositions,
  };
}

function buildPersistableSnapshot(params: {
  topicInput: string;
  sceneCount: number;
  aspectRatio: string;
  genCountPerNode: number;
  defaultVideoDuration: number;
  autoSequential: boolean;
  autoReuseImages: boolean;
  characterImages: CinemaFlowMediaRef[];
  storyboard: CinemaFlowStoryboard | null;
  scenes: CinemaFlowSceneState[];
  nodePositions: Record<string, CinemaFlowNodePosition>;
}): CinemaFlowProjectState {
  return {
    version: "2026-11-26",
    topicInput: params.topicInput,
    sceneCount: params.sceneCount,
    aspectRatio: params.aspectRatio,
    genCountPerNode: params.genCountPerNode,
    defaultVideoDuration: params.defaultVideoDuration,
    autoSequential: params.autoSequential,
    autoReuseImages: params.autoReuseImages,
    characterImages: params.characterImages,
    storyboard: params.storyboard,
    scenes: params.scenes.map((s) => ({
      plan: s.plan,
      startFrame: {
        prompt: s.startFrame.prompt,
        candidates: s.startFrame.candidates,
        selected: s.startFrame.selected,
        isExactVisualReuse: Boolean(s.startFrame.isExactVisualReuse),
      },
      endFrame: {
        prompt: s.endFrame.prompt,
        candidates: s.endFrame.candidates,
        selected: s.endFrame.selected,
      },
      video: {
        dropbox_path: s.video.dropbox_path,
        ...(s.video.muse_recipient ? { muse_recipient: s.video.muse_recipient } : {}),
        ...(s.video.muse_name ? { muse_name: s.video.muse_name } : {}),
        ...(s.video.lastRenderDuration != null
          ? { lastRenderDuration: s.video.lastRenderDuration }
          : {}),
        customVideoPrompt: s.video.customVideoPrompt ?? s.plan.videoPrompt,
      },
    })),
    nodePositions: params.nodePositions,
  };
}

function triggerJsonDownload(data: unknown, filename: string): void {
  const blob = new Blob([JSON.stringify(data, null, 2)], {
    type: "application/json;charset=utf-8",
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

async function downloadDropboxFile(path: string, filename: string): Promise<void> {
  const res = await getDropboxTempLink(path);
  if (!res.link) {
    toast(res.error || tNow("api.failed"));
    return;
  }
  try {
    const response = await fetch(res.link);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const blob = await response.blob();
    const objectUrl = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = objectUrl;
    a.download = filename || fileName(path);
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(objectUrl), 10000);
  } catch {
    window.open(res.link, "_blank", "noopener,noreferrer");
  }
}

function DropboxThumbImage(props: {
  path: string;
  alt: string;
  className?: string;
  fullRes?: boolean;
}) {
  const { path, alt, className, fullRes = false } = props;
  const [url, setUrl] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setUrl(null);
    if (fullRes) {
      void getDropboxTempLink(path).then((res) => {
        if (!cancelled) setUrl(res.link);
      });
    } else {
      void getDropboxThumb(path).then((thumb) => {
        if (cancelled) return;
        if (thumb) {
          setUrl(thumb);
        } else {
          void getDropboxTempLink(path).then((res) => {
            if (!cancelled) setUrl(res.link);
          });
        }
      });
    }
    return () => {
      cancelled = true;
    };
  }, [path, fullRes]);

  if (!url) {
    return (
      <div className="cf-media-placeholder">
        <ImageIcon size={20} />
        <span>{fileName(path)}</span>
      </div>
    );
  }
  return <img src={url} alt={alt} className={className} loading="lazy" />;
}

function DropboxVideoPlayer(props: { path: string; autoPlay?: boolean }) {
  const { path, autoPlay = false } = props;
  const { t } = useLang();
  const [url, setUrl] = useState<string | null>(null);
  const [err, setErr] = useState("");
  const [tick, setTick] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setUrl(null);
    setErr("");
    void getDropboxTempLink(path).then((res) => {
      if (cancelled) return;
      if (res.link) setUrl(res.link);
      else setErr(res.error || tNow("api.failed"));
    });
    return () => {
      cancelled = true;
    };
  }, [path, tick]);

  if (err) {
    return (
      <div className="cf-media-placeholder">
        <span>{err}</span>
        <button
          type="button"
          className="btn-ghost btn-sm"
          onClick={() => setTick((n) => n + 1)}
        >
          <RefreshIcon size={12} />
          <span>{t("common.retry")}</span>
        </button>
      </div>
    );
  }
  if (!url) {
    return (
      <div className="cf-media-placeholder">
        <span className="cf-spinner" aria-hidden="true" />
      </div>
    );
  }
  return <video src={url} controls autoPlay={autoPlay} playsInline className="cf-video-el" />;
}

export function CinemaFlowCanvas(props: {
  project: ToolProject;
  muses: Muse[];
  openaiAgents: OpenAIAgent[];
  inspectorOpen: boolean;
  onToggleInspector: () => void;
  onBack: () => void;
  onEditAgents: () => void;
  onProjectUpdated: (updated: ToolProject) => void;
}) {
  const { project, muses, openaiAgents, inspectorOpen, onToggleInspector, onBack, onEditAgents } =
    props;
  const { t } = useLang();

  const initialHydrated = useMemo(() => hydrateState(project.state), [project.id]);

  const [topicInput, setTopicInput] = useState<string>(initialHydrated.topicInput);
  const [sceneCount, setSceneCount] = useState<number>(initialHydrated.sceneCount);
  const [aspectRatio, setAspectRatio] = useState<string>(initialHydrated.aspectRatio);
  const [genCountPerNode, setGenCountPerNode] = useState<number>(initialHydrated.genCountPerNode);
  const [defaultVideoDuration, setDefaultVideoDuration] = useState<number>(
    initialHydrated.defaultVideoDuration,
  );
  const [autoSequential, setAutoSequential] = useState<boolean>(initialHydrated.autoSequential);
  const [autoReuseImages, setAutoReuseImages] = useState<boolean>(initialHydrated.autoReuseImages);
  const [characterImages, setCharacterImages] = useState<CinemaFlowMediaRef[]>(
    initialHydrated.characterImages,
  );
  const [storyboard, setStoryboard] = useState<CinemaFlowStoryboard | null>(
    initialHydrated.storyboard,
  );
  const [scenes, setScenes] = useState<CinemaFlowSceneState[]>(initialHydrated.scenes);
  const [nodePositions, setNodePositions] = useState<Record<string, CinemaFlowNodePosition>>(
    initialHydrated.nodePositions,
  );

  const [isPlanning, setIsPlanning] = useState(false);
  const [planningError, setPlanningError] = useState<string | null>(null);
  const [jsonStatus, setJsonStatus] = useState<{ type: "ok" | "err"; text: string } | null>(null);
  const [isUploadingChar, setIsUploadingChar] = useState(false);
  const [isAutoGenerating, setIsAutoGenerating] = useState(false);
  const [isBatchRendering, setIsBatchRendering] = useState(false);

  const [saveStatus, setSaveStatus] = useState<"saved" | "saving" | "dirty" | "error">("saved");
  const hydratedProjectIdRef = useRef<string>(project.id);
  const lastSavedSnapshotRef = useRef<string>(
    JSON.stringify(
      buildPersistableSnapshot({
        topicInput: initialHydrated.topicInput,
        sceneCount: initialHydrated.sceneCount,
        aspectRatio: initialHydrated.aspectRatio,
        genCountPerNode: initialHydrated.genCountPerNode,
        defaultVideoDuration: initialHydrated.defaultVideoDuration,
        autoSequential: initialHydrated.autoSequential,
        autoReuseImages: initialHydrated.autoReuseImages,
        characterImages: initialHydrated.characterImages,
        storyboard: initialHydrated.storyboard,
        scenes: initialHydrated.scenes,
        nodePositions: initialHydrated.nodePositions,
      }),
    ),
  );

  // Refs for async sequential / batch loops
  const scenesRef = useRef<CinemaFlowSceneState[]>(scenes);
  scenesRef.current = scenes;
  const characterImagesRef = useRef<CinemaFlowMediaRef[]>(characterImages);
  characterImagesRef.current = characterImages;
  const aspectRatioRef = useRef<string>(aspectRatio);
  aspectRatioRef.current = aspectRatio;
  const genCountRef = useRef<number>(genCountPerNode);
  genCountRef.current = genCountPerNode;
  const autoSequentialRef = useRef<boolean>(autoSequential);
  autoSequentialRef.current = autoSequential;
  const autoReuseRef = useRef<boolean>(autoReuseImages);
  autoReuseRef.current = autoReuseImages;
  const cancelAutoRef = useRef<boolean>(false);
  const cancelBatchVideoRef = useRef<boolean>(false);

  // Viewport transform (pan & zoom)
  const [transform, setTransform] = useState<{ x: number; y: number; zoom: number }>({
    x: 32,
    y: 28,
    zoom: 0.72,
  });
  const containerRef = useRef<HTMLDivElement | null>(null);
  const isPanningRef = useRef(false);
  const panStartRef = useRef({ clientX: 0, clientY: 0, startX: 32, startY: 28 });
  const activeDragNodeRef = useRef<{
    nodeKey: string;
    startClientX: number;
    startClientY: number;
    startNodeX: number;
    startNodeY: number;
  } | null>(null);

  // Modals & file inputs
  const [showKnowledgeModal, setShowKnowledgeModal] = useState(false);
  const [showSampleModal, setShowSampleModal] = useState(false);
  const [copiedSample, setCopiedSample] = useState(false);
  const [previewMedia, setPreviewMedia] = useState<{
    dropbox_path: string;
    type: "image" | "video";
    title: string;
    museName?: string;
  } | null>(null);
  const [candidateModal, setCandidateModal] = useState<{
    sceneIndex: number;
    frameType: "start" | "end";
    candidateIndex: number;
    candidate: CinemaFlowMediaRef;
  } | null>(null);

  const charFileInputRef = useRef<HTMLInputElement | null>(null);
  const frameUploadInputRef = useRef<HTMLInputElement | null>(null);
  const frameUploadTargetRef = useRef<{ sceneIndex: number; frameType: "start" | "end" } | null>(
    null,
  );
  const jsonImportInputRef = useRef<HTMLInputElement | null>(null);
  const restoreBackupInputRef = useRef<HTMLInputElement | null>(null);

  // Re-hydrate only if switching to a different project ID
  useEffect(() => {
    if (hydratedProjectIdRef.current === project.id) return;
    hydratedProjectIdRef.current = project.id;
    const next = hydrateState(project.state);
    setTopicInput(next.topicInput);
    setSceneCount(next.sceneCount);
    setAspectRatio(next.aspectRatio);
    setGenCountPerNode(next.genCountPerNode);
    setDefaultVideoDuration(next.defaultVideoDuration);
    setAutoSequential(next.autoSequential);
    setAutoReuseImages(next.autoReuseImages);
    setCharacterImages(next.characterImages);
    setStoryboard(next.storyboard);
    setScenes(next.scenes);
    setNodePositions(next.nodePositions);
    lastSavedSnapshotRef.current = JSON.stringify(buildPersistableSnapshot(next));
    setSaveStatus("saved");
  }, [project.id, project.state]);

  // Assigned agents metadata
  const assignedOpenai = useMemo(
    () => openaiAgents.find((a) => a.id === project.openai_agent_id) ?? null,
    [openaiAgents, project.openai_agent_id],
  );
  const assignedMuses = useMemo(() => {
    const recipientSet = new Set(project.muse_recipients);
    return muses.filter((m) => recipientSet.has(m.recipient));
  }, [muses, project.muse_recipients]);
  const imageMuses = useMemo(() => assignedMuses.filter((m) => m.cap_image), [assignedMuses]);
  const videoMuses = useMemo(() => assignedMuses.filter((m) => m.cap_video), [assignedMuses]);

  // Debounced auto-save
  const persistableSnapshot = useMemo(
    () =>
      buildPersistableSnapshot({
        topicInput,
        sceneCount,
        aspectRatio,
        genCountPerNode,
        defaultVideoDuration,
        autoSequential,
        autoReuseImages,
        characterImages,
        storyboard,
        scenes,
        nodePositions,
      }),
    [
      topicInput,
      sceneCount,
      aspectRatio,
      genCountPerNode,
      defaultVideoDuration,
      autoSequential,
      autoReuseImages,
      characterImages,
      storyboard,
      scenes,
      nodePositions,
    ],
  );
  const serializedSnapshot = useMemo(
    () => JSON.stringify(persistableSnapshot),
    [persistableSnapshot],
  );

  const onProjectUpdatedRef = useRef(props.onProjectUpdated);
  onProjectUpdatedRef.current = props.onProjectUpdated;

  const saveSnapshotNow = useCallback(
    async (snapshotObj: CinemaFlowProjectState, jsonStr: string) => {
      setSaveStatus("saving");
      const res = await updateToolProject(project.id, { state: snapshotObj });
      if (res.error || !res.project) {
        setSaveStatus("error");
        return;
      }
      lastSavedSnapshotRef.current = jsonStr;
      setSaveStatus("saved");
      onProjectUpdatedRef.current(res.project);
    },
    [project.id],
  );

  useEffect(() => {
    if (serializedSnapshot === lastSavedSnapshotRef.current) return;
    setSaveStatus("dirty");
    const timer = window.setTimeout(() => {
      void saveSnapshotNow(persistableSnapshot, serializedSnapshot);
    }, 1200);
    return () => window.clearTimeout(timer);
  }, [persistableSnapshot, serializedSnapshot, saveSnapshotNow]);

  const handleBackClick = async () => {
    cancelAutoRef.current = true;
    cancelBatchVideoRef.current = true;
    if (serializedSnapshot !== lastSavedSnapshotRef.current) {
      await saveSnapshotNow(persistableSnapshot, serializedSnapshot);
    }
    onBack();
  };

  // Fit View
  const fitView = useCallback(() => {
    if (!containerRef.current) return;
    const containerWidth = containerRef.current.clientWidth;
    const containerHeight = containerRef.current.clientHeight;
    const numCols = Math.max(scenesRef.current.length, 3);
    const totalContentWidth =
      CARD_WIDTH * 2 + COL_GAP * 2 + numCols * CARD_WIDTH + (numCols - 1) * COL_GAP + 140;
    const totalContentHeight = scenesRef.current.length > 0 ? 2350 : 720;
    const padding = 40;
    const scaleX = (containerWidth - padding * 2) / totalContentWidth;
    const scaleY = (containerHeight - padding * 2) / totalContentHeight;
    const zoom = Math.min(1.0, Math.max(0.24, Math.min(scaleX, scaleY)));
    const x = Math.max(20, (containerWidth - totalContentWidth * zoom) / 2);
    const y = 24;
    setTransform({ x, y, zoom });
  }, []);

  const handleZoom = (delta: number) => {
    setTransform((prev) => ({
      ...prev,
      zoom: Math.min(1.8, Math.max(0.22, +(prev.zoom + delta).toFixed(2))),
    }));
  };

  // Predecessor causal guard
  const getPredecessorStatus = useCallback(
    (
      sceneIdx: number,
      frameType: "start" | "end",
      sceneList: CinemaFlowSceneState[],
    ): {
      canGenerate: boolean;
      reason?: string;
      predecessorLabel: string;
      refDropboxPath?: string;
      canAutoReuse?: boolean;
    } => {
      const scene = sceneList[sceneIdx];
      if (!scene) {
        return { canGenerate: false, reason: "Scene not found", predecessorLabel: "None" };
      }
      if (frameType === "start") {
        if (sceneIdx === 0) {
          return {
            canGenerate: true,
            predecessorLabel: tNow("cf.hookMaster"),
          };
        }
        const prevScene = sceneList[sceneIdx - 1];
        const prevEndSelected =
          prevScene?.endFrame?.selected ??
          (prevScene?.endFrame?.candidates.length === 1
            ? prevScene.endFrame.candidates[0]
            : null);
        const prevId = prevScene?.plan.id || `S${String(sceneIdx).padStart(2, "0")}`;
        if (!prevEndSelected) {
          return {
            canGenerate: Boolean(scene.startFrame.selected),
            reason: tNow("cf.lockedNeedPrevEnd", { prev: prevId }),
            predecessorLabel: `${prevId}_END`,
            canAutoReuse: false,
          };
        }
        return {
          canGenerate: true,
          refDropboxPath: prevEndSelected.dropbox_path,
          predecessorLabel: `${prevId}_END`,
          canAutoReuse: sceneIdx >= 2,
        };
      }
      const ownStartSelected =
        scene.startFrame.selected ??
        (scene.startFrame.candidates.length === 1 ? scene.startFrame.candidates[0] : null);
      if (!ownStartSelected) {
        return {
          canGenerate: false,
          reason: tNow("cf.lockedNeedStart", { id: scene.plan.id }),
          predecessorLabel: `${scene.plan.id}_START`,
        };
      }
      return {
        canGenerate: true,
        refDropboxPath: ownStartSelected.dropbox_path,
        predecessorLabel: `${scene.plan.id}_START`,
      };
    },
    [],
  );

  // Build scene states from plans
  const applyStoryboardPlans = useCallback(
    (sb: CinemaFlowStoryboard) => {
      const nextScenes: CinemaFlowSceneState[] = sb.scenes.map((plan) => ({
        plan: {
          ...plan,
          durationSeconds: clampDuration(plan.durationSeconds, defaultVideoDuration),
        },
        startFrame: {
          prompt: plan.startPrompt || "",
          candidates: [],
          selected: null,
          isGenerating: false,
          isUploading: false,
          error: null,
          isExactVisualReuse: false,
        },
        endFrame: {
          prompt: plan.endPrompt || "",
          candidates: [],
          selected: null,
          isGenerating: false,
          isUploading: false,
          error: null,
        },
        video: {
          dropbox_path: null,
          isRendering: false,
          error: null,
          customVideoPrompt: plan.videoPrompt || "",
        },
      }));
      setStoryboard({
        ...sb,
        scenes: nextScenes.map((s) => s.plan),
        totalDurationSeconds: nextScenes.reduce((acc, s) => acc + s.plan.durationSeconds, 0),
      });
      setScenes(nextScenes);
      setNodePositions(computeInitialLayout(nextScenes.length));
      window.setTimeout(() => fitView(), 120);
    },
    [defaultVideoDuration, fitView],
  );

  // Plan storyboard via OpenAI Agent
  const handlePlanStoryboard = async () => {
    const clean = topicInput.trim();
    if (!clean) {
      setPlanningError(t("cf.topicPlaceholder"));
      return;
    }
    setIsPlanning(true);
    setPlanningError(null);
    const res = await generateToolStoryboard(project.id, {
      topic: clean,
      scene_count: sceneCount,
    });
    setIsPlanning(false);
    if (res.error || !res.storyboard) {
      setPlanningError(res.error || tNow("api.failed"));
      return;
    }
    applyStoryboardPlans(res.storyboard);
  };

  // Character upload
  const handleCharacterFiles = async (e: ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files || files.length === 0) return;
    const remaining = 2 - characterImages.length;
    if (remaining <= 0) return;

    const picked = Array.from(files).slice(0, remaining);
    setIsUploadingChar(true);
    const uploaded: CinemaFlowMediaRef[] = [];
    for (const file of picked) {
      const res = await uploadFileToMuseDropbox({
        recipient: "owner",
        threadId: project.id,
        file,
      });
      if (res.error || !res.dropbox_path) {
        toast(res.error || tNow("api.failed"));
        continue;
      }
      uploaded.push({
        id: newUuid(),
        dropbox_path: res.dropbox_path,
        created_at: new Date().toISOString(),
      });
    }
    setIsUploadingChar(false);
    e.target.value = "";
    if (uploaded.length > 0) {
      setCharacterImages((prev) => [...prev, ...uploaded].slice(0, 2));
    }
  };

  // Update scene duration
  const handleUpdateSceneDuration = (sceneIdx: number, dur: number) => {
    const clamped = clampDuration(dur, defaultVideoDuration);
    setScenes((prev) =>
      prev.map((s, idx) =>
        idx === sceneIdx ? { ...s, plan: { ...s.plan, durationSeconds: clamped } } : s,
      ),
    );
    setStoryboard((prev) => {
      if (!prev) return prev;
      const updated = prev.scenes.map((p, idx) =>
        idx === sceneIdx ? { ...p, durationSeconds: clamped } : p,
      );
      return {
        ...prev,
        scenes: updated,
        totalDurationSeconds: updated.reduce((acc, s) => acc + s.durationSeconds, 0),
      };
    });
  };

  // Update default video duration & sync scenes if user changes it
  const handleDefaultDurationChange = (dur: number) => {
    const clamped = clampDuration(dur, 8);
    setDefaultVideoDuration(clamped);
    setScenes((prev) =>
      prev.map((s) => ({ ...s, plan: { ...s.plan, durationSeconds: clamped } })),
    );
    setStoryboard((prev) => {
      if (!prev) return prev;
      const updated = prev.scenes.map((p) => ({ ...p, durationSeconds: clamped }));
      return {
        ...prev,
        scenes: updated,
        totalDurationSeconds: updated.reduce((acc, s) => acc + s.durationSeconds, 0),
      };
    });
  };

  // Update prompts
  const handleUpdateFramePrompt = (
    sceneIdx: number,
    frameType: "start" | "end",
    value: string,
  ) => {
    setScenes((prev) =>
      prev.map((s, idx) => {
        if (idx !== sceneIdx) return s;
        return frameType === "start"
          ? { ...s, startFrame: { ...s.startFrame, prompt: value } }
          : { ...s, endFrame: { ...s.endFrame, prompt: value } };
      }),
    );
  };

  const handleUpdateVideoPrompt = (sceneIdx: number, value: string) => {
    setScenes((prev) =>
      prev.map((s, idx) =>
        idx === sceneIdx
          ? { ...s, video: { ...s.video, customVideoPrompt: value } }
          : s,
      ),
    );
  };

  // Generate candidate images via rotating Muse fleet
  const handleGenerateCandidates = useCallback(
    async (
      sceneIdx: number,
      frameType: "start" | "end",
      explicitCount?: number,
    ): Promise<CinemaFlowMediaRef[]> => {
      const status = getPredecessorStatus(sceneIdx, frameType, scenesRef.current);
      if (!status.canGenerate) {
        toast(status.reason || "Node locked");
        return [];
      }
      const targetScene = scenesRef.current[sceneIdx];
      if (!targetScene) return [];
      const targetFrame =
        frameType === "start" ? targetScene.startFrame : targetScene.endFrame;
      const prompt = targetFrame.prompt.trim();
      if (!prompt) {
        toast("Prompt cannot be empty");
        return [];
      }

      setScenes((prev) =>
        prev.map((s, idx) => {
          if (idx !== sceneIdx) return s;
          const nextFrame = {
            ...(frameType === "start" ? s.startFrame : s.endFrame),
            isGenerating: true,
            error: null,
            selected: null,
            candidates: [],
            isExactVisualReuse: false,
          };
          return frameType === "start"
            ? { ...s, startFrame: nextFrame }
            : { ...s, endFrame: nextFrame };
        }),
      );

      const refs: string[] = [];
      for (const charImg of characterImagesRef.current) {
        if (charImg.dropbox_path && !refs.includes(charImg.dropbox_path)) {
          refs.push(charImg.dropbox_path);
        }
      }
      if (status.refDropboxPath && !refs.includes(status.refDropboxPath)) {
        refs.push(status.refDropboxPath);
      }

      const count = explicitCount ?? genCountRef.current;
      const res = await generateToolMedia(project.id, {
        kind: "image",
        prompt,
        aspect_ratio: aspectRatioRef.current,
        count,
        ...(refs.length > 0 ? { reference_dropbox_paths: refs.slice(0, 4) } : {}),
      });

      if (res.error || res.items.length === 0) {
        const errMsg = res.error || tNow("api.failed");
        setScenes((prev) =>
          prev.map((s, idx) => {
            if (idx !== sceneIdx) return s;
            const nextFrame = {
              ...(frameType === "start" ? s.startFrame : s.endFrame),
              isGenerating: false,
              error: errMsg,
            };
            return frameType === "start"
              ? { ...s, startFrame: nextFrame }
              : { ...s, endFrame: nextFrame };
          }),
        );
        return [];
      }

      if (res.notes) {
        toast(res.notes);
      }

      const nowIso = new Date().toISOString();
      const newCandidates: CinemaFlowMediaRef[] = res.items.map((item) => ({
        id: newUuid(),
        dropbox_path: item.dropbox_path,
        muse_recipient: item.muse_recipient ?? res.muse_recipient,
        muse_name: item.muse_name ?? res.muse_name,
        created_at: nowIso,
      }));

      setScenes((prev) =>
        prev.map((s, idx) => {
          if (idx !== sceneIdx) return s;
          const baseFrame = frameType === "start" ? s.startFrame : s.endFrame;
          const nextFrame = {
            ...baseFrame,
            isGenerating: false,
            error: null,
            ...(newCandidates.length === 1
              ? { selected: newCandidates[0], candidates: [], isExactVisualReuse: false }
              : { candidates: newCandidates, selected: null }),
          };
          return frameType === "start"
            ? { ...s, startFrame: nextFrame }
            : { ...s, endFrame: nextFrame };
        }),
      );

      if (newCandidates.length === 1 && frameType === "end" && autoReuseRef.current) {
        const nextIdx = sceneIdx + 1;
        if (nextIdx >= 2 && nextIdx < scenesRef.current.length) {
          setScenes((prev) =>
            prev.map((s, idx) =>
              idx === nextIdx
                ? {
                    ...s,
                    startFrame: {
                      ...s.startFrame,
                      selected: newCandidates[0],
                      candidates: [],
                      isExactVisualReuse: true,
                    },
                  }
                : s,
            ),
          );
        }
      }

      return newCandidates;
    },
    [getPredecessorStatus, project.id],
  );

  // Sequential pipeline runner
  const runSequentialPipeline = useCallback(
    async (startSceneIdx: number, startFrameType: "start" | "end") => {
      cancelAutoRef.current = false;
      setIsAutoGenerating(true);
      let currentIdx = startSceneIdx;
      let currentType = startFrameType;

      try {
        while (currentIdx < scenesRef.current.length && !cancelAutoRef.current) {
          await new Promise((r) => setTimeout(r, 60));
          if (cancelAutoRef.current) break;
          const list = scenesRef.current;
          const scene = list[currentIdx];
          if (!scene) break;
          const frame = currentType === "start" ? scene.startFrame : scene.endFrame;

          if (frame.selected) {
            if (currentType === "start") {
              currentType = "end";
            } else {
              currentIdx += 1;
              currentType = "start";
            }
            continue;
          }

          if (autoReuseRef.current && currentType === "start" && currentIdx >= 2) {
            const prevEnd = list[currentIdx - 1]?.endFrame.selected;
            if (prevEnd) {
              setScenes((prev) =>
                prev.map((s, idx) =>
                  idx === currentIdx
                    ? {
                        ...s,
                        startFrame: {
                          ...s.startFrame,
                          selected: prevEnd,
                          candidates: [],
                          isExactVisualReuse: true,
                        },
                      }
                    : s,
                ),
              );
              currentType = "end";
              continue;
            }
          }

          const status = getPredecessorStatus(currentIdx, currentType, list);
          if (!status.canGenerate) break;

          const cands = await handleGenerateCandidates(
            currentIdx,
            currentType,
            genCountRef.current,
          );
          if (cancelAutoRef.current || cands.length === 0) break;

          if (cands.length === 1) {
            if (currentType === "start") {
              currentType = "end";
            } else {
              currentIdx += 1;
              currentType = "start";
            }
          } else {
            // Multiple candidates returned — pause so user selects a milestone
            break;
          }
        }
      } finally {
        setIsAutoGenerating(false);
      }
    },
    [getPredecessorStatus, handleGenerateCandidates],
  );

  // Select candidate milestone (and resume sequential pipeline if enabled)
  const handleSelectCandidate = (
    sceneIdx: number,
    frameType: "start" | "end",
    candidate: CinemaFlowMediaRef,
  ) => {
    setScenes((prev) =>
      prev.map((s, idx) => {
        if (idx === sceneIdx) {
          const base = frameType === "start" ? s.startFrame : s.endFrame;
          const nextFrame = {
            ...base,
            selected: candidate,
            candidates: [],
            isExactVisualReuse: false,
          };
          return frameType === "start"
            ? { ...s, startFrame: nextFrame }
            : { ...s, endFrame: nextFrame };
        }
        if (autoReuseRef.current && frameType === "end" && idx === sceneIdx + 1 && idx >= 2) {
          return {
            ...s,
            startFrame: {
              ...s.startFrame,
              selected: candidate,
              candidates: [],
              isExactVisualReuse: true,
            },
          };
        }
        return s;
      }),
    );
    setCandidateModal(null);

    if (autoSequentialRef.current) {
      const total = scenesRef.current.length;
      if (frameType === "start") {
        window.setTimeout(() => void runSequentialPipeline(sceneIdx, "end"), 120);
      } else {
        const nextIdx = sceneIdx + 1;
        if (nextIdx < total) {
          const nextType = autoReuseRef.current && nextIdx >= 2 ? "end" : "start";
          window.setTimeout(() => void runSequentialPipeline(nextIdx, nextType), 120);
        }
      }
    }
  };

  const handleDeleteCandidate = (
    sceneIdx: number,
    frameType: "start" | "end",
    candIdx: number,
  ) => {
    setScenes((prev) =>
      prev.map((s, idx) => {
        if (idx !== sceneIdx) return s;
        const base = frameType === "start" ? s.startFrame : s.endFrame;
        return frameType === "start"
          ? {
              ...s,
              startFrame: {
                ...base,
                candidates: base.candidates.filter((_, i) => i !== candIdx),
              },
            }
          : {
              ...s,
              endFrame: {
                ...base,
                candidates: base.candidates.filter((_, i) => i !== candIdx),
              },
            };
      }),
    );
    setCandidateModal(null);
  };

  const handleClearSelectedFrame = (sceneIdx: number, frameType: "start" | "end") => {
    setScenes((prev) =>
      prev.map((s, idx) => {
        if (idx !== sceneIdx) return s;
        return frameType === "start"
          ? {
              ...s,
              startFrame: { ...s.startFrame, selected: null, isExactVisualReuse: false },
            }
          : { ...s, endFrame: { ...s.endFrame, selected: null } };
      }),
    );
  };

  const handleReusePredecessorEnd = (sceneIdx: number) => {
    if (sceneIdx < 2) return;
    const prevEnd = scenes[sceneIdx - 1]?.endFrame.selected;
    if (!prevEnd) return;
    setScenes((prev) =>
      prev.map((s, idx) =>
        idx === sceneIdx
          ? {
              ...s,
              startFrame: {
                ...s.startFrame,
                selected: prevEnd,
                candidates: [],
                isExactVisualReuse: true,
                error: null,
              },
            }
          : s,
      ),
    );
  };

  const handleTriggerFrameUpload = (sceneIdx: number, frameType: "start" | "end") => {
    frameUploadTargetRef.current = { sceneIndex: sceneIdx, frameType };
    if (frameUploadInputRef.current) {
      frameUploadInputRef.current.value = "";
      frameUploadInputRef.current.click();
    }
  };

  const handleFrameFileChange = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    const target = frameUploadTargetRef.current;
    e.target.value = "";
    if (!file || !target) return;
    const { sceneIndex, frameType } = target;

    setScenes((prev) =>
      prev.map((s, idx) => {
        if (idx !== sceneIndex) return s;
        const base = frameType === "start" ? s.startFrame : s.endFrame;
        return frameType === "start"
          ? { ...s, startFrame: { ...base, isUploading: true, error: null } }
          : { ...s, endFrame: { ...base, isUploading: true, error: null } };
      }),
    );

    const res = await uploadFileToMuseDropbox({
      recipient: "owner",
      threadId: project.id,
      file,
    });

    if (res.error || !res.dropbox_path) {
      setScenes((prev) =>
        prev.map((s, idx) => {
          if (idx !== sceneIndex) return s;
          const base = frameType === "start" ? s.startFrame : s.endFrame;
          return frameType === "start"
            ? {
                ...s,
                startFrame: { ...base, isUploading: false, error: res.error || tNow("api.failed") },
              }
            : {
                ...s,
                endFrame: { ...base, isUploading: false, error: res.error || tNow("api.failed") },
              };
        }),
      );
      return;
    }

    const uploadedRef: CinemaFlowMediaRef = {
      id: newUuid(),
      dropbox_path: res.dropbox_path,
      muse_name: "Upload",
      created_at: new Date().toISOString(),
    };

    setScenes((prev) =>
      prev.map((s, idx) => {
        if (idx !== sceneIndex) return s;
        const base = frameType === "start" ? s.startFrame : s.endFrame;
        const nextFrame = {
          ...base,
          isUploading: false,
          error: null,
          selected: uploadedRef,
          candidates: [],
          isExactVisualReuse: false,
        };
        return frameType === "start"
          ? { ...s, startFrame: nextFrame }
          : { ...s, endFrame: nextFrame };
      }),
    );
  };

  // Render Video
  const handleRenderVideo = useCallback(
    async (sceneIdx: number): Promise<boolean> => {
      const scene = scenesRef.current[sceneIdx];
      if (!scene) return false;
      const startSel = scene.startFrame.selected;
      const endSel = scene.endFrame.selected;
      if (!startSel || !endSel) return false;

      const duration = clampDuration(scene.plan.durationSeconds, defaultVideoDuration);
      const prompt = (scene.video.customVideoPrompt ?? scene.plan.videoPrompt).trim();
      if (!prompt) {
        toast("Video prompt cannot be empty");
        return false;
      }

      setScenes((prev) =>
        prev.map((s, idx) =>
          idx === sceneIdx
            ? {
                ...s,
                video: {
                  ...s.video,
                  dropbox_path: null,
                  isRendering: true,
                  error: null,
                },
              }
            : s,
        ),
      );

      const res = await generateToolMedia(project.id, {
        kind: "video",
        prompt,
        aspect_ratio: aspectRatioRef.current === "16:9" ? "16:9" : "9:16",
        duration_seconds: duration,
        reference_dropbox_paths: [startSel.dropbox_path, endSel.dropbox_path],
      });

      if (res.error || res.items.length === 0) {
        setScenes((prev) =>
          prev.map((s, idx) =>
            idx === sceneIdx
              ? {
                  ...s,
                  video: {
                    ...s.video,
                    isRendering: false,
                    error: res.error || tNow("api.failed"),
                  },
                }
              : s,
          ),
        );
        return false;
      }

      const rendered = res.items[0]!;
      setScenes((prev) =>
        prev.map((s, idx) =>
          idx === sceneIdx
            ? {
                ...s,
                video: {
                  ...s.video,
                  dropbox_path: rendered.dropbox_path,
                  muse_recipient: rendered.muse_recipient ?? res.muse_recipient,
                  muse_name: rendered.muse_name ?? res.muse_name,
                  isRendering: false,
                  error: null,
                  lastRenderDuration: duration,
                },
              }
            : s,
        ),
      );
      return true;
    },
    [defaultVideoDuration, project.id],
  );

  const handleDeleteVideo = (sceneIdx: number) => {
    setScenes((prev) =>
      prev.map((s, idx) =>
        idx === sceneIdx
          ? {
              ...s,
              video: {
                ...s.video,
                dropbox_path: null,
                muse_recipient: undefined,
                muse_name: undefined,
                error: null,
              },
            }
          : s,
      ),
    );
  };

  const handleRenderAllVideos = async () => {
    cancelBatchVideoRef.current = false;
    setIsBatchRendering(true);
    try {
      for (let i = 0; i < scenesRef.current.length; i++) {
        if (cancelBatchVideoRef.current) break;
        const sc = scenesRef.current[i];
        if (!sc) continue;
        if (sc.video.dropbox_path || sc.video.isRendering) continue;
        if (!sc.startFrame.selected || !sc.endFrame.selected) continue;
        await handleRenderVideo(i);
      }
    } finally {
      setIsBatchRendering(false);
    }
  };

  // JSON Import / Export & Full Canvas Backup / Restore
  const handleImportJsonFile = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const parsed = JSON.parse(String(reader.result ?? "")) as unknown;
        let rawScenes: unknown[] = [];
        const obj =
          parsed && typeof parsed === "object" && !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>)
            : null;
        if (Array.isArray(parsed)) {
          rawScenes = parsed;
        } else if (obj && Array.isArray(obj.scenes)) {
          rawScenes = obj.scenes;
        } else if (
          obj?.storyboard &&
          typeof obj.storyboard === "object" &&
          Array.isArray((obj.storyboard as Record<string, unknown>).scenes)
        ) {
          rawScenes = (obj.storyboard as Record<string, unknown>).scenes as unknown[];
        }
        if (rawScenes.length === 0) {
          throw new Error("No valid scenes array found in JSON.");
        }
        const nextTopic =
          obj && typeof obj.topic === "string" && obj.topic.trim()
            ? obj.topic.trim()
            : topicInput || project.name;
        const plans: CinemaFlowScenePlan[] = rawScenes.map((rawItem, idx) => {
          const item =
            rawItem && typeof rawItem === "object" ? (rawItem as Record<string, unknown>) : {};
          const startP =
            String(
              item.startPrompt ??
                item.start_prompt ??
                item.imagePromptStart ??
                item.prompt ??
                "",
            );
          const endP =
            String(item.endPrompt ?? item.end_prompt ?? item.imagePromptEnd ?? startP);
          const vidP = String(
            item.videoPrompt ?? item.video_prompt ?? item.video ?? item.prompt ?? "",
          );
          return {
            id:
              typeof item.id === "string" && item.id.trim()
                ? item.id.trim()
                : `S${String(idx + 1).padStart(2, "0")}`,
            nameVi:
              typeof item.nameVi === "string" && item.nameVi.trim()
                ? item.nameVi.trim()
                : typeof item.title === "string"
                  ? item.title
                  : `Cảnh ${idx + 1}`,
            role: sanitizeRole(item.role, idx, rawScenes.length),
            durationSeconds: clampDuration(
              item.durationSeconds ?? item.duration,
              defaultVideoDuration,
            ),
            editorialTrimNotes:
              typeof item.editorialTrimNotes === "string" ? item.editorialTrimNotes : "",
            startPrompt: startP,
            endPrompt: endP,
            videoPrompt: vidP,
            scaleAnchorDesc:
              typeof item.scaleAnchorDesc === "string" ? item.scaleAnchorDesc : "",
            stateChange: typeof item.stateChange === "string" ? item.stateChange : "",
          };
        });
        setTopicInput(nextTopic);
        setSceneCount(clampSceneCount(plans.length, plans.length));
        applyStoryboardPlans({
          topic: nextTopic,
          category: typeof obj?.category === "string" ? obj.category : "creative",
          totalDurationSeconds: plans.reduce((acc, p) => acc + p.durationSeconds, 0),
          scenes: plans,
          dependencyExplanation: "Imported from JSON",
        });
        setJsonStatus({ type: "ok", text: `Imported ${plans.length} scenes.` });
      } catch (err) {
        setJsonStatus({
          type: "err",
          text: err instanceof Error ? err.message : "Invalid JSON",
        });
      }
    };
    reader.readAsText(file);
  };

  const handleExportJson = () => {
    if (scenes.length === 0) {
      setJsonStatus({ type: "err", text: "No scenes to export yet." });
      return;
    }
    const payload = {
      topic: topicInput || project.name,
      sceneCount: scenes.length,
      exportedAt: new Date().toISOString(),
      scenes: scenes.map((s) => ({
        id: s.plan.id,
        nameVi: s.plan.nameVi,
        role: s.plan.role,
        durationSeconds: s.plan.durationSeconds,
        startPrompt: s.startFrame.prompt,
        endPrompt: s.endFrame.prompt,
        videoPrompt: s.video.customVideoPrompt ?? s.plan.videoPrompt,
        scaleAnchorDesc: s.plan.scaleAnchorDesc,
        stateChange: s.plan.stateChange,
      })),
    };
    triggerJsonDownload(payload, `${project.name.replace(/[^a-zA-Z0-9_-]+/g, "_")}_prompts.json`);
    setJsonStatus({ type: "ok", text: `Exported ${scenes.length} scenes.` });
  };

  const handleBackupJson = () => {
    const payload = {
      app: "CINEMAFLOW",
      version: "2026-11-26",
      signature: "CINEMAFLOW_TOOL_BACKUP_VALID_2026",
      createdAt: new Date().toISOString(),
      projectName: project.name,
      state: persistableSnapshot,
    };
    triggerJsonDownload(
      payload,
      `CINEMAFLOW_backup_${new Date().toISOString().slice(0, 10)}.json`,
    );
    setJsonStatus({ type: "ok", text: "Backup JSON downloaded." });
  };

  const handleRestoreBackupJson = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const parsed = JSON.parse(String(reader.result ?? "")) as Record<string, unknown>;
        if (!parsed || parsed.signature !== "CINEMAFLOW_TOOL_BACKUP_VALID_2026") {
          throw new Error("Invalid CinemaFlow backup signature.");
        }
        const stateObj =
          parsed.state && typeof parsed.state === "object"
            ? parsed.state
            : parsed;
        const restored = hydrateState(stateObj as CinemaFlowProjectState);
        setTopicInput(restored.topicInput);
        setSceneCount(restored.sceneCount);
        setAspectRatio(restored.aspectRatio);
        setGenCountPerNode(restored.genCountPerNode);
        setDefaultVideoDuration(restored.defaultVideoDuration);
        setAutoSequential(restored.autoSequential);
        setAutoReuseImages(restored.autoReuseImages);
        setCharacterImages(restored.characterImages);
        setStoryboard(restored.storyboard);
        setScenes(restored.scenes);
        setNodePositions(restored.nodePositions);
        setJsonStatus({
          type: "ok",
          text: `Restored ${restored.scenes.length} scenes from backup.`,
        });
        window.setTimeout(() => fitView(), 150);
      } catch (err) {
        setJsonStatus({
          type: "err",
          text: err instanceof Error ? err.message : "Failed to restore backup",
        });
      }
    };
    reader.readAsText(file);
  };

  // Mouse pan / node drag / wheel zoom handlers
  const handleMouseDownCanvas = (e: ReactMouseEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;
    const dragHandle = target.closest("[data-drag-node]") as HTMLElement | null;
    if (dragHandle) {
      const nodeKey = dragHandle.getAttribute("data-drag-node");
      if (nodeKey) {
        const cur = nodePositions[nodeKey] ?? { x: 0, y: 0 };
        activeDragNodeRef.current = {
          nodeKey,
          startClientX: e.clientX,
          startClientY: e.clientY,
          startNodeX: cur.x,
          startNodeY: cur.y,
        };
      }
      return;
    }
    if (
      target.closest(".nodrag") ||
      target.closest("button") ||
      target.closest("textarea") ||
      target.closest("input") ||
      target.closest("select")
    ) {
      return;
    }
    isPanningRef.current = true;
    panStartRef.current = {
      clientX: e.clientX,
      clientY: e.clientY,
      startX: transform.x,
      startY: transform.y,
    };
  };

  const handleMouseMoveCanvas = (e: ReactMouseEvent<HTMLDivElement>) => {
    if (activeDragNodeRef.current) {
      const { nodeKey, startClientX, startClientY, startNodeX, startNodeY } =
        activeDragNodeRef.current;
      const dx = (e.clientX - startClientX) / transform.zoom;
      const dy = (e.clientY - startClientY) / transform.zoom;
      setNodePositions((prev) => ({
        ...prev,
        [nodeKey]: {
          x: Math.round(startNodeX + dx),
          y: Math.round(startNodeY + dy),
        },
      }));
      return;
    }
    if (isPanningRef.current) {
      const dx = e.clientX - panStartRef.current.clientX;
      const dy = e.clientY - panStartRef.current.clientY;
      setTransform((prev) => ({
        ...prev,
        x: panStartRef.current.startX + dx,
        y: panStartRef.current.startY + dy,
      }));
    }
  };

  const handleMouseUpCanvas = () => {
    isPanningRef.current = false;
    activeDragNodeRef.current = null;
  };

  const handleWheelCanvas = (e: ReactWheelEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;
    if (target.closest(".nowheel") || target.closest("textarea")) return;
    e.preventDefault();
    if (!containerRef.current) return;
    const rect = containerRef.current.getBoundingClientRect();
    const mouseX = e.clientX - rect.left;
    const mouseY = e.clientY - rect.top;
    const zoomFactor = e.deltaY > 0 ? 0.92 : 1.08;
    setTransform((prev) => {
      const nextZoom = Math.min(1.8, Math.max(0.22, +(prev.zoom * zoomFactor).toFixed(3)));
      if (nextZoom === prev.zoom) return prev;
      const worldX = (mouseX - prev.x) / prev.zoom;
      const worldY = (mouseY - prev.y) / prev.zoom;
      return {
        x: mouseX - worldX * nextZoom,
        y: mouseY - worldY * nextZoom,
        zoom: nextZoom,
      };
    });
  };

  // Edge rendering helpers
  const renderVerticalEdge = (
    key: string,
    fromPos: CinemaFlowNodePosition,
    toPos: CinemaFlowNodePosition,
    fromW: number,
    fromH: number,
    toW: number,
    color: string,
    dashed = false,
  ) => {
    const x1 = fromPos.x + fromW / 2;
    const y1 = fromPos.y + fromH;
    const x2 = toPos.x + toW / 2;
    const y2 = toPos.y;
    const dy = Math.max(30, Math.abs(y2 - y1) * 0.5);
    const d = `M ${x1} ${y1} C ${x1} ${y1 + dy}, ${x2} ${y2 - dy}, ${x2} ${y2}`;
    return (
      <g key={key}>
        <path
          d={d}
          fill="none"
          stroke={color}
          strokeWidth={2.2}
          strokeDasharray={dashed ? "5 5" : undefined}
          strokeOpacity={0.78}
        />
        <circle cx={x1} cy={y1} r={3.5} fill={color} />
        <circle cx={x2} cy={y2} r={3.5} fill={color} />
      </g>
    );
  };

  const renderCrossColumnEdge = (
    key: string,
    fromEndPos: CinemaFlowNodePosition,
    toStartPos: CinemaFlowNodePosition,
    label: string,
  ) => {
    const x1 = fromEndPos.x + CARD_WIDTH;
    const y1 = fromEndPos.y + FRAME_HEIGHT * 0.45;
    const x2 = toStartPos.x;
    const y2 = toStartPos.y + FRAME_HEIGHT * 0.45;
    const midX = (x1 + x2) / 2;
    const midY = (y1 + y2) / 2;
    const d = `M ${x1} ${y1} C ${x1 + 35} ${y1}, ${midX} ${y1}, ${midX} ${midY} C ${midX} ${y2}, ${x2 - 35} ${y2}, ${x2} ${y2}`;
    return (
      <g key={key}>
        <path
          d={d}
          fill="none"
          stroke="var(--color-ok)"
          strokeWidth={2.6}
          strokeDasharray="6 4"
          strokeOpacity={0.9}
        />
        <circle cx={x1} cy={y1} r={4} fill="var(--color-ok)" />
        <circle cx={x2} cy={y2} r={4} fill="var(--color-ok)" />
        <rect
          x={midX - 52}
          y={midY - 10}
          width={104}
          height={20}
          rx={5}
          fill="var(--color-paper-2)"
          stroke="var(--color-ok)"
          strokeWidth={1}
        />
        <text
          x={midX}
          y={midY + 3.5}
          fill="var(--color-ok)"
          fontSize={9.5}
          fontFamily="var(--font-mono)"
          fontWeight={700}
          textAnchor="middle"
        >
          {label}
        </text>
      </g>
    );
  };

  const rootPos = nodePositions.root ?? { x: 840, y: 50 };
  const imgCfgPos = nodePositions.config ?? { x: 60, y: 50 };
  const charPos = nodePositions.character ?? { x: 450, y: 50 };
  const vidCfgPos = nodePositions.config_video ?? { x: 1330, y: 50 };

  const totalDurationSeconds = useMemo(
    () => scenes.reduce((acc, s) => acc + s.plan.durationSeconds, 0),
    [scenes],
  );

  return (
    <div className="cf-shell">
      <input
        ref={charFileInputRef}
        type="file"
        accept="image/*"
        multiple
        className="cf-hidden-input"
        onChange={handleCharacterFiles}
      />
      <input
        ref={frameUploadInputRef}
        type="file"
        accept="image/*"
        className="cf-hidden-input"
        onChange={handleFrameFileChange}
      />
      <input
        ref={jsonImportInputRef}
        type="file"
        accept=".json,application/json"
        className="cf-hidden-input"
        onChange={handleImportJsonFile}
      />
      <input
        ref={restoreBackupInputRef}
        type="file"
        accept=".json,application/json"
        className="cf-hidden-input"
        onChange={handleRestoreBackupJson}
      />

      {/* Top Canvas Header */}
      <header className="cf-topbar">
        <div className="cf-topbar-left">
          <button
            type="button"
            className="btn-ghost btn-sm"
            onClick={() => void handleBackClick()}
          >
            <ChevronLeftIcon size={14} />
            <span>{t("cf.backToProjects")}</span>
          </button>

          <div className="cf-brand-meta">
            <span className="cf-brand-badge">CF</span>
            <div className="cf-project-title-wrap">
              <strong className="cf-project-title">{project.name}</strong>
              <span className="cf-version-pill">CinemaFlow 2026-11-26</span>
            </div>
          </div>

          <div className="cf-agent-pills">
            <span className="cf-agent-pill openai">
              <BotIcon size={12} />
              <span>
                {assignedOpenai
                  ? `${assignedOpenai.name} (${assignedOpenai.model})`
                  : t("studio.missingAgent")}
              </span>
            </span>
            <span className="cf-agent-pill muse">
              <ImageIcon size={12} />
              <span>{t("cf.rotatingImgMuses", { count: imageMuses.length })}</span>
            </span>
            <span className="cf-agent-pill muse">
              <VideoIcon size={12} />
              <span>{t("cf.rotatingVidMuses", { count: videoMuses.length })}</span>
            </span>
            <button type="button" className="btn-ghost btn-sm" onClick={onEditAgents}>
              <EditIcon size={12} />
              <span>{t("cf.editAgents")}</span>
            </button>
          </div>
        </div>

        <div className="cf-topbar-right">
          {scenes.length > 0 && (
            <div className="cf-stats-pill">
              <span>
                {t("cf.totalDuration")} <strong>{totalDurationSeconds}s</strong>
              </span>
              <span className="cf-sep">|</span>
              <span>
                {t("cf.sceneColumns")} <strong>{scenes.length}</strong>
              </span>
            </div>
          )}

          <span className={`cf-save-pill state-${saveStatus}`}>
            {saveStatus === "saving"
              ? t("cf.saveStatusSaving")
              : saveStatus === "dirty"
                ? t("cf.saveStatusDirty")
                : saveStatus === "error"
                  ? t("cf.saveStatusError")
                  : t("cf.saveStatusSaved")}
          </span>

          <div className="cf-zoom-bar">
            <button
              type="button"
              className="cf-zoom-btn"
              onClick={() => handleZoom(-0.15)}
              title={t("cf.zoomOut")}
              aria-label={t("cf.zoomOut")}
            >
              −
            </button>
            <span className="cf-zoom-pct">{Math.round(transform.zoom * 100)}%</span>
            <button
              type="button"
              className="cf-zoom-btn"
              onClick={() => handleZoom(0.15)}
              title={t("cf.zoomIn")}
              aria-label={t("cf.zoomIn")}
            >
              +
            </button>
            <button
              type="button"
              className="cf-zoom-btn cf-fit-btn"
              onClick={fitView}
              title={t("cf.fitView")}
            >
              Fit
            </button>
          </div>

          <button
            type="button"
            className="btn-ghost btn-sm"
            onClick={() => setShowKnowledgeModal(true)}
          >
            <FileTextIcon size={13} />
            <span>{t("cf.knowledgeBtn")}</span>
          </button>

          <button
            type="button"
            className={`btn-ghost btn-sm${inspectorOpen ? " active" : ""}`}
            onClick={onToggleInspector}
            aria-pressed={inspectorOpen}
            title={t("insp.titleStudio")}
          >
            <PanelRightIcon size={14} />
          </button>
        </div>
      </header>

      {/* Infinite Pan & Zoom Canvas */}
      <div
        ref={containerRef}
        className="cf-canvas-viewport"
        style={{
          backgroundPosition: `${transform.x}px ${transform.y}px`,
        }}
        onMouseDown={handleMouseDownCanvas}
        onMouseMove={handleMouseMoveCanvas}
        onMouseUp={handleMouseUpCanvas}
        onMouseLeave={handleMouseUpCanvas}
        onWheel={handleWheelCanvas}
      >
        <div
          className="cf-world"
          style={{
            transform: `translate(${transform.x}px, ${transform.y}px) scale(${transform.zoom})`,
          }}
        >
          {/* SVG Edges */}
          <svg className="cf-edges-svg">
            {/* Top Row Connections */}
            {(() => {
              const rLeft = rootPos.x;
              const rRight = rootPos.x + ROOT_WIDTH;
              const rY1 = rootPos.y + 120;
              const cImgX = imgCfgPos.x + CARD_WIDTH;
              const cImgY = imgCfgPos.y + 120;
              const dx1 = Math.max(30, Math.abs(rLeft - cImgX) / 2);
              const pathImg = `M ${rLeft} ${rY1} C ${rLeft - dx1} ${rY1}, ${cImgX + dx1} ${cImgY}, ${cImgX} ${cImgY}`;

              const charX = charPos.x + CARD_WIDTH;
              const charY = charPos.y + 150;
              const dxChar = Math.max(30, Math.abs(rLeft - charX) / 2);
              const pathChar = `M ${rLeft} ${rY1 + 55} C ${rLeft - dxChar} ${rY1 + 55}, ${charX + dxChar} ${charY}, ${charX} ${charY}`;

              const cVidX = vidCfgPos.x;
              const cVidY = vidCfgPos.y + 120;
              const dx2 = Math.max(30, Math.abs(cVidX - rRight) / 2);
              const pathVid = `M ${rRight} ${rY1} C ${rRight + dx2} ${rY1}, ${cVidX - dx2} ${cVidY}, ${cVidX} ${cVidY}`;

              return (
                <g key="top-row-edges">
                  <path
                    d={pathImg}
                    fill="none"
                    stroke="var(--color-busy)"
                    strokeWidth={2.4}
                    strokeDasharray="5 3"
                  />
                  <circle cx={rLeft} cy={rY1} r={4} fill="var(--color-busy)" />
                  <circle cx={cImgX} cy={cImgY} r={4} fill="var(--color-busy)" />

                  <path
                    d={pathChar}
                    fill="none"
                    stroke="#ec4899"
                    strokeWidth={2.4}
                    strokeDasharray="4 4"
                  />
                  <circle cx={rLeft} cy={rY1 + 55} r={4} fill="#ec4899" />
                  <circle cx={charX} cy={charY} r={4} fill="#ec4899" />

                  <path
                    d={pathVid}
                    fill="none"
                    stroke="#a855f7"
                    strokeWidth={2.4}
                    strokeDasharray="5 3"
                  />
                  <circle cx={rRight} cy={rY1} r={4} fill="#a855f7" />
                  <circle cx={cVidX} cy={cVidY} r={4} fill="#a855f7" />
                </g>
              );
            })()}

            {/* Scene Column Edges */}
            {scenes.map((scene, idx) => {
              const branchPos = nodePositions[`branch_${idx}`] ?? {
                x: 840 + idx * (CARD_WIDTH + COL_GAP),
                y: 620,
              };
              const startPos = nodePositions[`start_${idx}`] ?? {
                x: 840 + idx * (CARD_WIDTH + COL_GAP),
                y: 870,
              };
              const endPos = nodePositions[`end_${idx}`] ?? {
                x: 840 + idx * (CARD_WIDTH + COL_GAP),
                y: 1340,
              };
              const videoPos = nodePositions[`video_${idx}`] ?? {
                x: 840 + idx * (CARD_WIDTH + COL_GAP),
                y: 1810,
              };
              const hasBoth = Boolean(scene.startFrame.selected && scene.endFrame.selected);

              return (
                <g key={`col-edges-${scene.plan.id}-${idx}`}>
                  {renderVerticalEdge(
                    `rb-${idx}`,
                    rootPos,
                    branchPos,
                    ROOT_WIDTH,
                    ROOT_HEIGHT,
                    CARD_WIDTH,
                    "var(--color-accent)",
                  )}
                  {renderVerticalEdge(
                    `bs-${idx}`,
                    branchPos,
                    startPos,
                    CARD_WIDTH,
                    BRANCH_HEIGHT,
                    CARD_WIDTH,
                    "var(--color-busy)",
                  )}
                  {renderVerticalEdge(
                    `se-${idx}`,
                    startPos,
                    endPos,
                    CARD_WIDTH,
                    FRAME_HEIGHT,
                    CARD_WIDTH,
                    "#a855f7",
                  )}
                  {renderVerticalEdge(
                    `ev-${idx}`,
                    endPos,
                    videoPos,
                    CARD_WIDTH,
                    FRAME_HEIGHT,
                    CARD_WIDTH,
                    hasBoth ? "var(--color-accent)" : "var(--color-ink-3)",
                    !hasBoth,
                  )}
                  {idx > 0 &&
                    renderCrossColumnEdge(
                      `cross-${idx}`,
                      nodePositions[`end_${idx - 1}`] ?? {
                        x: 840 + (idx - 1) * (CARD_WIDTH + COL_GAP),
                        y: 1340,
                      },
                      startPos,
                      idx === 1
                        ? "S01_END→S02_START"
                        : `${scenes[idx - 1]?.plan.id || `S${idx}`}_END→START`,
                    )}
                </g>
              );
            })}
          </svg>

          {/* 1. IMAGE CONFIG NODE */}
          <div
            className="cf-node cf-node-config-img"
            style={{ left: imgCfgPos.x, top: imgCfgPos.y, width: CARD_WIDTH }}
          >
            <div className="cf-node-head" data-drag-node="config">
              <span className="cf-node-title">
                <SlidersIcon size={14} />
                <span>{t("cf.imgConfigTitle")}</span>
              </span>
              <span className="cf-node-badge cyan">{imageMuses.length} Muse</span>
            </div>

            <div className="cf-node-body nodrag">
              {imageMuses.length === 0 && (
                <div className="cf-warn-banner">{t("cf.noImgMuseWarn")}</div>
              )}

              <div className="cf-field">
                <span className="cf-field-label">{t("cf.imgAspectLabel")}</span>
                <div className="cf-seg-row">
                  {ASPECT_RATIOS.map((ar) => (
                    <button
                      key={ar}
                      type="button"
                      className={`cf-seg-btn${aspectRatio === ar ? " active" : ""}`}
                      onClick={() => setAspectRatio(ar)}
                    >
                      {ar}
                    </button>
                  ))}
                </div>
              </div>

              <div className="cf-field">
                <span className="cf-field-label">{t("cf.imgCountLabel")}</span>
                <div className="cf-seg-row">
                  {CANDIDATE_COUNTS.map((n) => (
                    <button
                      key={n}
                      type="button"
                      className={`cf-seg-btn${genCountPerNode === n ? " active" : ""}`}
                      onClick={() => setGenCountPerNode(n)}
                    >
                      x{n}
                    </button>
                  ))}
                </div>
              </div>

              <label className="cf-toggle-row">
                <div>
                  <strong>{t("cf.autoSeqLabel")}</strong>
                  <span>{autoSequential ? t("cf.autoSeqOn") : t("cf.autoSeqOff")}</span>
                </div>
                <input
                  type="checkbox"
                  checked={autoSequential}
                  onChange={(e) => {
                    setAutoSequential(e.target.checked);
                    if (!e.target.checked && isAutoGenerating) {
                      cancelAutoRef.current = true;
                      setIsAutoGenerating(false);
                    }
                  }}
                />
              </label>

              <label className="cf-toggle-row">
                <div>
                  <strong>{t("cf.autoReuseLabel")}</strong>
                  <span>{t("cf.autoReuseSub")}</span>
                </div>
                <input
                  type="checkbox"
                  checked={autoReuseImages}
                  onChange={(e) => setAutoReuseImages(e.target.checked)}
                />
              </label>

              {scenes.length > 0 && (
                <div className="cf-node-actions">
                  {isAutoGenerating ? (
                    <button
                      type="button"
                      className="btn btn-danger btn-sm cf-full-btn"
                      onClick={() => {
                        cancelAutoRef.current = true;
                        setIsAutoGenerating(false);
                      }}
                    >
                      <XIcon size={13} />
                      <span>{t("cf.stopSeqBtn")}</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="btn-ghost btn-sm cf-full-btn"
                      disabled={imageMuses.length === 0}
                      onClick={() => void runSequentialPipeline(0, "start")}
                    >
                      <PlayIcon size={12} />
                      <span>{t("cf.runSeqBtn")}</span>
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>

          {/* 2. CHARACTER REFERENCE NODE */}
          <div
            className="cf-node cf-node-char"
            style={{ left: charPos.x, top: charPos.y, width: CARD_WIDTH, minHeight: ROOT_HEIGHT }}
          >
            <div className="cf-node-head" data-drag-node="character">
              <span className="cf-node-title">
                <ImageIcon size={14} />
                <span>{t("cf.charTitle")}</span>
              </span>
              <span className="cf-node-badge pink">{characterImages.length}/2</span>
            </div>

            <div className="cf-node-body nodrag">
              <p className="cf-node-hint">{t("cf.charDesc")}</p>

              <div className="cf-char-grid">
                {characterImages.length === 0 ? (
                  <div className="cf-char-empty">
                    <ImageIcon size={22} />
                    <span>{t("cf.charEmpty")}</span>
                  </div>
                ) : (
                  characterImages.map((img, idx) => (
                    <div key={img.id} className="cf-char-tile">
                      <DropboxThumbImage path={img.dropbox_path} alt={`Character ${idx + 1}`} />
                      <span className="cf-char-tag">NV #{idx + 1}</span>
                      <div className="cf-char-tile-actions">
                        <button
                          type="button"
                          onClick={() =>
                            setPreviewMedia({
                              dropbox_path: img.dropbox_path,
                              type: "image",
                              title: `Character #${idx + 1}`,
                            })
                          }
                          title="Preview"
                        >
                          <EyeIcon size={12} />
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            setCharacterImages((prev) => prev.filter((_, i) => i !== idx))
                          }
                          title="Remove"
                        >
                          <TrashIcon size={12} />
                        </button>
                      </div>
                    </div>
                  ))
                )}
              </div>

              <div className="cf-row-actions">
                <button
                  type="button"
                  className="btn btn-sm cf-flex-1"
                  disabled={characterImages.length >= 2 || isUploadingChar}
                  onClick={() => charFileInputRef.current?.click()}
                >
                  <UploadIcon size={13} />
                  <span>{isUploadingChar ? t("cf.charUploading") : t("cf.charUploadBtn")}</span>
                </button>
                {characterImages.length > 0 && (
                  <button
                    type="button"
                    className="btn-ghost btn-sm"
                    onClick={() => setCharacterImages([])}
                  >
                    {t("cf.charClearAll")}
                  </button>
                )}
              </div>
            </div>
          </div>

          {/* 3. ROOT NODE */}
          <div
            className="cf-node cf-node-root"
            style={{ left: rootPos.x, top: rootPos.y, width: ROOT_WIDTH, minHeight: ROOT_HEIGHT }}
          >
            <div className="cf-node-head" data-drag-node="root">
              <span className="cf-node-title">
                <WandIcon size={15} />
                <span>{t("cf.rootTitle")}</span>
              </span>
              <span className="cf-node-badge amber">{t("cf.rootBadge")}</span>
            </div>

            <div className="cf-node-body nodrag nowheel">
              <div className="cf-field">
                <label htmlFor="cf-topic-input" className="cf-field-label">
                  {t("cf.topicLabel")}
                </label>
                <textarea
                  id="cf-topic-input"
                  rows={3}
                  value={topicInput}
                  placeholder={t("cf.topicPlaceholder")}
                  onChange={(e) => setTopicInput(e.target.value)}
                />
              </div>

              <div className="cf-field">
                <div className="cf-field-row">
                  <span className="cf-field-label">{t("cf.sceneCountLabel")}</span>
                  <span className="cf-node-badge amber">
                    {t("cf.sceneCountUnit", { count: sceneCount })}
                  </span>
                </div>
                <input
                  type="range"
                  min={4}
                  max={25}
                  value={sceneCount}
                  onChange={(e) => setSceneCount(Number(e.target.value))}
                />
                <div className="cf-range-labels">
                  <span>{t("cf.sceneCountMin")}</span>
                  <span>{t("cf.sceneCountDefault")}</span>
                  <span>{t("cf.sceneCountMax")}</span>
                </div>
              </div>

              <button
                type="button"
                className={`btn cf-full-btn${isPlanning ? " is-loading" : ""}`}
                disabled={isPlanning}
                onClick={() => void handlePlanStoryboard()}
              >
                <WandIcon size={14} />
                <span>
                  {isPlanning
                    ? t("cf.planningBtn")
                    : t("cf.planBtn", { count: sceneCount })}
                </span>
              </button>

              {planningError && <div className="cf-error-banner">{planningError}</div>}

              <div className="cf-root-io">
                <div className="cf-row-actions">
                  <button
                    type="button"
                    className="btn-ghost btn-sm cf-flex-1"
                    onClick={handleBackupJson}
                  >
                    <DownloadIcon size={12} />
                    <span>{t("cf.backupBtn")}</span>
                  </button>
                  <button
                    type="button"
                    className="btn-ghost btn-sm cf-flex-1"
                    onClick={() => restoreBackupInputRef.current?.click()}
                  >
                    <UploadIcon size={12} />
                    <span>{t("cf.restoreBtn")}</span>
                  </button>
                </div>

                <div className="cf-row-actions">
                  <button
                    type="button"
                    className="btn-ghost btn-sm cf-flex-1"
                    onClick={() => jsonImportInputRef.current?.click()}
                  >
                    <UploadIcon size={12} />
                    <span>{t("cf.importJson")}</span>
                  </button>
                  <button
                    type="button"
                    className="btn-ghost btn-sm cf-flex-1"
                    onClick={handleExportJson}
                  >
                    <DownloadIcon size={12} />
                    <span>{t("cf.exportJson")}</span>
                  </button>
                  <button
                    type="button"
                    className="btn-ghost btn-sm"
                    onClick={() => setShowSampleModal(true)}
                  >
                    <EyeIcon size={12} />
                    <span>{t("cf.sampleJson")}</span>
                  </button>
                </div>

                {jsonStatus && (
                  <div className={`cf-status-msg ${jsonStatus.type}`}>{jsonStatus.text}</div>
                )}
              </div>
            </div>
          </div>

          {/* 4. VIDEO CONFIG NODE */}
          <div
            className="cf-node cf-node-config-vid"
            style={{ left: vidCfgPos.x, top: vidCfgPos.y, width: CARD_WIDTH }}
          >
            <div className="cf-node-head" data-drag-node="config_video">
              <span className="cf-node-title">
                <VideoIcon size={14} />
                <span>{t("cf.vidConfigTitle")}</span>
              </span>
              <span className="cf-node-badge purple">{videoMuses.length} Muse</span>
            </div>

            <div className="cf-node-body nodrag">
              {videoMuses.length === 0 && (
                <div className="cf-warn-banner">{t("cf.noVidMuseWarn")}</div>
              )}

              <div className="cf-field">
                <div className="cf-field-row">
                  <span className="cf-field-label">{t("cf.vidDurationLabel")}</span>
                  <span className="cf-node-badge purple">{defaultVideoDuration}s</span>
                </div>
                <input
                  type="range"
                  min={5}
                  max={10}
                  value={defaultVideoDuration}
                  onChange={(e) => handleDefaultDurationChange(Number(e.target.value))}
                />
                <div className="cf-range-labels">
                  <span>5s</span>
                  <span>8s</span>
                  <span>10s</span>
                </div>
              </div>

              {scenes.length > 0 && (
                <div className="cf-node-actions">
                  {isBatchRendering ? (
                    <button
                      type="button"
                      className="btn btn-danger btn-sm cf-full-btn"
                      onClick={() => {
                        cancelBatchVideoRef.current = true;
                        setIsBatchRendering(false);
                      }}
                    >
                      <XIcon size={13} />
                      <span>{t("cf.vidStopAllBtn")}</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="btn btn-sm cf-full-btn"
                      disabled={
                        videoMuses.length === 0 ||
                        !scenes.some(
                          (s) =>
                            s.startFrame.selected &&
                            s.endFrame.selected &&
                            !s.video.dropbox_path,
                        )
                      }
                      onClick={() => void handleRenderAllVideos()}
                    >
                      <PlayIcon size={12} />
                      <span>{t("cf.vidRenderAllBtn")}</span>
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>

          {/* EMPTY TREE BANNER */}
          {scenes.length === 0 && (
            <div
              className="cf-empty-tree"
              style={{
                left: rootPos.x - 60,
                top: rootPos.y + ROOT_HEIGHT + 70,
                width: 540,
              }}
            >
              <div className="cf-empty-tree-icon">
                <LayersIcon size={26} />
              </div>
              <h3>{t("cf.emptyTreeTitle")}</h3>
              <p>{t("cf.emptyTreeBody")}</p>
            </div>
          )}

          {/* SCENE COLUMNS (S01..SNN) */}
          {scenes.map((scene, idx) => {
            const branchPos = nodePositions[`branch_${idx}`] ?? {
              x: 840 + idx * (CARD_WIDTH + COL_GAP),
              y: 620,
            };
            const startPos = nodePositions[`start_${idx}`] ?? {
              x: 840 + idx * (CARD_WIDTH + COL_GAP),
              y: 870,
            };
            const endPos = nodePositions[`end_${idx}`] ?? {
              x: 840 + idx * (CARD_WIDTH + COL_GAP),
              y: 1340,
            };
            const videoPos = nodePositions[`video_${idx}`] ?? {
              x: 840 + idx * (CARD_WIDTH + COL_GAP),
              y: 1810,
            };

            const startStatus = getPredecessorStatus(idx, "start", scenes);
            const endStatus = getPredecessorStatus(idx, "end", scenes);
            const hasStart = Boolean(scene.startFrame.selected);
            const hasEnd = Boolean(scene.endFrame.selected);
            const hasBoth = hasStart && hasEnd;

            const renderFrameNode = (
              frameType: "start" | "end",
              pos: CinemaFlowNodePosition,
              status: ReturnType<typeof getPredecessorStatus>,
            ) => {
              const frame = frameType === "start" ? scene.startFrame : scene.endFrame;
              const nodeKey = `${frameType}_${idx}`;
              const label = `${scene.plan.id}_${frameType.toUpperCase()}`;
              return (
                <div
                  className={`cf-node cf-node-frame frame-${frameType}`}
                  style={{ left: pos.x, top: pos.y, width: CARD_WIDTH, minHeight: FRAME_HEIGHT }}
                >
                  <div className="cf-node-head" data-drag-node={nodeKey}>
                    <span className="cf-node-title">
                      <ImageIcon size={13} />
                      <span>{label}</span>
                    </span>
                    {frame.selected ? (
                      <span className="cf-node-badge ok">
                        <CheckIcon size={11} />
                        <span>
                          {frame.isExactVisualReuse ? t("cf.reusedBadge") : t("cf.selectedBadge")}
                        </span>
                      </span>
                    ) : frame.candidates.length > 0 ? (
                      <span className="cf-node-badge cyan">
                        {t("cf.candidatesCount", { count: frame.candidates.length })}
                      </span>
                    ) : !status.canGenerate ? (
                      <span className="cf-node-badge warn">
                        <LockIcon size={10} />
                      </span>
                    ) : null}
                  </div>

                  <div className="cf-node-body nodrag">
                    <div className="cf-dep-bar">
                      <span>{t("cf.dependsOn")}</span>
                      <strong>{status.predecessorLabel}</strong>
                    </div>

                    <div className="cf-frame-stage">
                      {frame.selected ? (
                        <div className="cf-selected-media">
                          <DropboxThumbImage
                            path={frame.selected.dropbox_path}
                            alt={label}
                          />
                          {frame.selected.muse_name && (
                            <span className="cf-muse-pill">{frame.selected.muse_name}</span>
                          )}
                          <div className="cf-media-overlay">
                            <button
                              type="button"
                              onClick={() =>
                                setPreviewMedia({
                                  dropbox_path: frame.selected!.dropbox_path,
                                  type: "image",
                                  title: label,
                                  museName: frame.selected?.muse_name,
                                })
                              }
                              title="Zoom"
                            >
                              <EyeIcon size={13} />
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                void downloadDropboxFile(
                                  frame.selected!.dropbox_path,
                                  `${label}.png`,
                                )
                              }
                              title="Download"
                            >
                              <DownloadIcon size={13} />
                            </button>
                            <button
                              type="button"
                              className="danger"
                              onClick={() => handleClearSelectedFrame(idx, frameType)}
                              title="Clear"
                            >
                              <TrashIcon size={13} />
                            </button>
                          </div>
                        </div>
                      ) : frame.candidates.length > 0 ? (
                        <div
                          className={`cf-cand-grid count-${Math.min(4, frame.candidates.length)}`}
                        >
                          {frame.candidates.map((cand, cIdx) => (
                            <button
                              key={cand.id}
                              type="button"
                              className="cf-cand-tile"
                              onClick={() =>
                                setCandidateModal({
                                  sceneIndex: idx,
                                  frameType,
                                  candidateIndex: cIdx,
                                  candidate: cand,
                                })
                              }
                            >
                              <DropboxThumbImage
                                path={cand.dropbox_path}
                                alt={`${label} #${cIdx + 1}`}
                              />
                              {cand.muse_name && (
                                <span className="cf-muse-pill sm">{cand.muse_name}</span>
                              )}
                              <span className="cf-cand-idx">#{cIdx + 1}</span>
                            </button>
                          ))}
                        </div>
                      ) : frame.isGenerating ? (
                        <div className="cf-media-placeholder">
                          <span className="cf-spinner" aria-hidden="true" />
                          <span>{t("cf.generatingImages")}</span>
                        </div>
                      ) : frame.isUploading ? (
                        <div className="cf-media-placeholder">
                          <span className="cf-spinner" aria-hidden="true" />
                          <span>{t("cf.uploadingFrame")}</span>
                        </div>
                      ) : (
                        <div className="cf-media-placeholder">
                          {!status.canGenerate && status.reason ? (
                            <span className="cf-lock-msg">{status.reason}</span>
                          ) : (
                            <span>{t("cf.emptyFrameHint")}</span>
                          )}
                        </div>
                      )}
                    </div>

                    <textarea
                      rows={2}
                      className="nowheel"
                      value={frame.prompt}
                      onChange={(e) => handleUpdateFramePrompt(idx, frameType, e.target.value)}
                    />

                    {frame.error && <div className="cf-error-banner">{frame.error}</div>}

                    <div className="cf-row-actions">
                      <button
                        type="button"
                        className="btn btn-sm cf-flex-1"
                        disabled={
                          !status.canGenerate ||
                          Boolean(frame.isGenerating) ||
                          isAutoGenerating ||
                          imageMuses.length === 0
                        }
                        onClick={() => void handleGenerateCandidates(idx, frameType)}
                      >
                        <WandIcon size={12} />
                        <span>{t("cf.genImagesBtn", { count: genCountPerNode })}</span>
                      </button>

                      {frameType === "start" && status.canAutoReuse && (
                        <button
                          type="button"
                          className="btn-ghost btn-sm"
                          onClick={() => handleReusePredecessorEnd(idx)}
                          title={t("cf.reuseEndBtn", {
                            prev: scenes[idx - 1]?.plan.id || `S${idx}`,
                          })}
                        >
                          <ReplyIcon size={12} />
                        </button>
                      )}

                      <button
                        type="button"
                        className="btn-ghost btn-sm"
                        disabled={Boolean(frame.isUploading)}
                        onClick={() => handleTriggerFrameUpload(idx, frameType)}
                        title={t("cf.uploadFrameBtn")}
                      >
                        <UploadIcon size={12} />
                      </button>
                    </div>
                  </div>
                </div>
              );
            };

            return (
              <Fragment key={`${scene.plan.id}-${idx}`}>
                {/* Tier 1: Branch */}
                <div
                  className="cf-node cf-node-branch"
                  style={{
                    left: branchPos.x,
                    top: branchPos.y,
                    width: CARD_WIDTH,
                    height: BRANCH_HEIGHT,
                  }}
                >
                  <div className="cf-node-head" data-drag-node={`branch_${idx}`}>
                    <span className="cf-node-badge amber">
                      {scene.plan.id} · {t("cf.colLabel", { index: idx + 1 })}
                    </span>
                    <span className={`cf-role-pill role-${scene.plan.role}`}>
                      {scene.plan.role}
                    </span>
                  </div>
                  <div className="cf-node-body nodrag">
                    <h4 className="cf-branch-title" title={scene.plan.nameVi}>
                      {scene.plan.nameVi}
                    </h4>
                    <div className="cf-branch-meta">
                      <p title={scene.plan.stateChange}>
                        <strong>{t("cf.stateChangeLabel")}</strong> {scene.plan.stateChange}
                      </p>
                      <p title={scene.plan.scaleAnchorDesc}>
                        <strong>{t("cf.scaleAnchorLabel")}</strong> {scene.plan.scaleAnchorDesc}
                      </p>
                    </div>
                    <div className="cf-branch-dur-row">
                      <span>{t("cf.durationLabel")}</span>
                      <input
                        type="number"
                        min={5}
                        max={10}
                        value={scene.plan.durationSeconds}
                        onChange={(e) =>
                          handleUpdateSceneDuration(idx, Number(e.target.value))
                        }
                      />
                      <span>s</span>
                    </div>
                  </div>
                </div>

                {/* Tier 2: START Frame */}
                {renderFrameNode("start", startPos, startStatus)}

                {/* Tier 3: END Frame */}
                {renderFrameNode("end", endPos, endStatus)}

                {/* Tier 4: VIDEO */}
                <div
                  className={`cf-node cf-node-video${hasBoth ? " ready" : ""}`}
                  style={{
                    left: videoPos.x,
                    top: videoPos.y,
                    width: CARD_WIDTH,
                    height: VIDEO_HEIGHT,
                  }}
                >
                  <div className="cf-node-head" data-drag-node={`video_${idx}`}>
                    <span className="cf-node-title">
                      <VideoIcon size={13} />
                      <span>{scene.plan.id}_VIDEO</span>
                    </span>
                    <span className="cf-node-badge purple">{scene.plan.durationSeconds}s</span>
                  </div>

                  <div className="cf-node-body nodrag">
                    <div className="cf-video-stage">
                      {scene.video.dropbox_path ? (
                        <div className="cf-selected-media">
                          <DropboxVideoPlayer path={scene.video.dropbox_path} />
                          {scene.video.muse_name && (
                            <span className="cf-muse-pill">{scene.video.muse_name}</span>
                          )}
                          <div className="cf-media-overlay top-only">
                            <button
                              type="button"
                              onClick={() =>
                                setPreviewMedia({
                                  dropbox_path: scene.video.dropbox_path!,
                                  type: "video",
                                  title: `${scene.plan.id} Video`,
                                  museName: scene.video.muse_name,
                                })
                              }
                              title="Fullscreen"
                            >
                              <EyeIcon size={13} />
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                void downloadDropboxFile(
                                  scene.video.dropbox_path!,
                                  `${scene.plan.id}.mp4`,
                                )
                              }
                              title="Download"
                            >
                              <DownloadIcon size={13} />
                            </button>
                            <button
                              type="button"
                              className="danger"
                              onClick={() => handleDeleteVideo(idx)}
                              title="Delete"
                            >
                              <TrashIcon size={13} />
                            </button>
                          </div>
                        </div>
                      ) : scene.video.isRendering ? (
                        <div className="cf-media-placeholder">
                          <span className="cf-spinner" aria-hidden="true" />
                          <span>{t("cf.videoRendering")}</span>
                        </div>
                      ) : hasBoth ? (
                        <div className="cf-media-placeholder ok">
                          <CheckIcon size={18} />
                          <span>{t("cf.videoReadyHint")}</span>
                        </div>
                      ) : (
                        <div className="cf-media-placeholder">
                          <LockIcon size={16} />
                          <span>{t("cf.videoLockedHint")}</span>
                          <div className="cf-check-dots">
                            <span className={hasStart ? "ok" : ""}>
                              {hasStart ? "✓ START" : "○ START"}
                            </span>
                            <span className={hasEnd ? "ok" : ""}>
                              {hasEnd ? "✓ END" : "○ END"}
                            </span>
                          </div>
                        </div>
                      )}
                    </div>

                    <div className="cf-field-row">
                      <span className="cf-field-label">Video Prompt</span>
                      {scene.video.customVideoPrompt !== undefined &&
                        scene.video.customVideoPrompt !== scene.plan.videoPrompt && (
                          <button
                            type="button"
                            className="cf-text-link"
                            onClick={() =>
                              handleUpdateVideoPrompt(idx, scene.plan.videoPrompt)
                            }
                          >
                            {t("cf.videoRestorePrompt")}
                          </button>
                        )}
                    </div>
                    <textarea
                      rows={3}
                      className="nowheel"
                      value={scene.video.customVideoPrompt ?? scene.plan.videoPrompt}
                      onChange={(e) => handleUpdateVideoPrompt(idx, e.target.value)}
                    />

                    <div className="cf-field">
                      <div className="cf-field-row">
                        <span className="cf-field-label">{t("cf.durationLabel")}</span>
                        <span className="cf-node-badge amber">{scene.plan.durationSeconds}s</span>
                      </div>
                      <input
                        type="range"
                        min={5}
                        max={10}
                        value={scene.plan.durationSeconds}
                        onChange={(e) =>
                          handleUpdateSceneDuration(idx, Number(e.target.value))
                        }
                      />
                    </div>

                    {scene.video.error && <div className="cf-error-banner">{scene.video.error}</div>}

                    <button
                      type="button"
                      className="btn btn-sm cf-full-btn"
                      disabled={
                        !hasBoth ||
                        Boolean(scene.video.isRendering) ||
                        videoMuses.length === 0
                      }
                      onClick={() => void handleRenderVideo(idx)}
                    >
                      <PlayIcon size={12} />
                      <span>
                        {scene.video.isRendering
                          ? t("cf.videoRendering")
                          : scene.video.dropbox_path
                            ? t("cf.videoRerenderBtn", { sec: scene.plan.durationSeconds })
                            : t("cf.videoRenderBtn", { sec: scene.plan.durationSeconds })}
                      </span>
                    </button>
                  </div>
                </div>
              </Fragment>
            );
          })}
        </div>

        {/* Floating Minimap */}
        {scenes.length > 0 && (
          <div className="cf-minimap nodrag">
            <div className="cf-minimap-head">
              <span>{t("cf.minimapTitle")}</span>
              <button type="button" onClick={fitView}>
                Fit
              </button>
            </div>
            <div className="cf-minimap-body">
              <div
                className="cf-minimap-root"
                style={{ left: Math.min(165, Math.max(4, rootPos.x * 0.04)) }}
              />
              {scenes.map((sc, i) => {
                const pos = nodePositions[`start_${i}`] ?? {
                  x: 840 + i * (CARD_WIDTH + COL_GAP),
                  y: 870,
                };
                return (
                  <div
                    key={sc.plan.id}
                    className={`cf-minimap-col${sc.video.dropbox_path ? " done" : ""}`}
                    style={{ left: Math.min(182, Math.max(4, pos.x * 0.04)) }}
                  />
                );
              })}
            </div>
          </div>
        )}
      </div>

      {/* Candidate Inspect Modal */}
      {candidateModal && (
        <Modal open onClose={() => setCandidateModal(null)} labelledBy="cf-cand-title">
          <h2 id="cf-cand-title">
            {t("cf.candidateModalTitle", { index: candidateModal.candidateIndex + 1 })}
          </h2>
          {candidateModal.candidate.muse_name && (
            <p className="lead">Muse: {candidateModal.candidate.muse_name}</p>
          )}
          <div className="cf-modal-media-box">
            <DropboxThumbImage
              path={candidateModal.candidate.dropbox_path}
              alt="Candidate preview"
              fullRes
            />
          </div>
          <p className="lead">{t("cf.candidateModalNote")}</p>
          <div className="actions">
            <button
              type="button"
              className="btn"
              onClick={() =>
                handleSelectCandidate(
                  candidateModal.sceneIndex,
                  candidateModal.frameType,
                  candidateModal.candidate,
                )
              }
            >
              <CheckIcon size={14} />
              <span>{t("cf.candidateCommitBtn")}</span>
            </button>
            <button
              type="button"
              className="btn btn-danger"
              onClick={() =>
                handleDeleteCandidate(
                  candidateModal.sceneIndex,
                  candidateModal.frameType,
                  candidateModal.candidateIndex,
                )
              }
            >
              <TrashIcon size={14} />
              <span>{t("cf.candidateDeleteBtn")}</span>
            </button>
            <button
              type="button"
              className="btn-ghost"
              onClick={() => setCandidateModal(null)}
            >
              {t("common.cancel")}
            </button>
          </div>
        </Modal>
      )}

      {/* Lightbox Media Preview Modal */}
      {previewMedia && (
        <Modal open onClose={() => setPreviewMedia(null)} labelledBy="cf-preview-title">
          <h2 id="cf-preview-title">
            {previewMedia.title}
            {previewMedia.museName ? ` · ${previewMedia.museName}` : ""}
          </h2>
          <div className="cf-modal-media-box">
            {previewMedia.type === "video" ? (
              <DropboxVideoPlayer path={previewMedia.dropbox_path} autoPlay />
            ) : (
              <DropboxThumbImage
                path={previewMedia.dropbox_path}
                alt={previewMedia.title}
                fullRes
              />
            )}
          </div>
          <div className="actions">
            <button
              type="button"
              className="btn"
              onClick={() =>
                void downloadDropboxFile(
                  previewMedia.dropbox_path,
                  fileName(previewMedia.dropbox_path),
                )
              }
            >
              <DownloadIcon size={14} />
              <span>{t("dropbox.download")}</span>
            </button>
            <button type="button" className="btn-ghost" onClick={() => setPreviewMedia(null)}>
              {t("common.close")}
            </button>
          </div>
        </Modal>
      )}

      {/* Knowledge Rules Modal */}
      {showKnowledgeModal && (
        <Modal open onClose={() => setShowKnowledgeModal(false)} labelledBy="cf-knowledge-title">
          <h2 id="cf-knowledge-title">
            {t("cf.knowledgeModalTitle", { version: WONDER_MINIS_KNOWLEDGE.version })}
          </h2>
          <div className="cf-knowledge-body">
            <div className="cf-knowledge-card">
              <strong>Visual Style:</strong> {WONDER_MINIS_KNOWLEDGE.principles.visualStyle}
            </div>
            <div>
              <strong>Forbidden:</strong>
              <ul>
                {WONDER_MINIS_KNOWLEDGE.principles.forbidden.map((rule) => (
                  <li key={rule}>{rule}</li>
                ))}
              </ul>
            </div>
            <div>
              <strong>Continuity:</strong> {WONDER_MINIS_KNOWLEDGE.principles.continuity}
            </div>
          </div>
          <div className="actions">
            <button type="button" className="btn" onClick={() => setShowKnowledgeModal(false)}>
              {t("common.close")}
            </button>
          </div>
        </Modal>
      )}

      {/* JSON Sample Modal */}
      {showSampleModal && (
        <Modal open wide onClose={() => setShowSampleModal(false)} labelledBy="cf-sample-title">
          <h2 id="cf-sample-title">{t("cf.sampleModalTitle")}</h2>
          <p className="lead">{t("cf.sampleModalDesc")}</p>
          <pre className="cf-sample-pre">{SAMPLE_STORYBOARD_JSON}</pre>
          <div className="actions">
            <button
              type="button"
              className="btn-ghost"
              onClick={() => {
                void copyText(SAMPLE_STORYBOARD_JSON).then((ok) => {
                  if (ok) {
                    setCopiedSample(true);
                    window.setTimeout(() => setCopiedSample(false), 1800);
                  }
                });
              }}
            >
              <span>{copiedSample ? t("common.copied") : t("cf.copySampleBtn")}</span>
            </button>
            <button
              type="button"
              className="btn"
              onClick={() =>
                triggerJsonDownload(SAMPLE_STORYBOARD_DATA, "storyboard_sample_prompts.json")
              }
            >
              <DownloadIcon size={14} />
              <span>{t("cf.downloadSampleBtn")}</span>
            </button>
            <button type="button" className="btn-ghost" onClick={() => setShowSampleModal(false)}>
              {t("common.close")}
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}
