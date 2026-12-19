import { CanvasCandidateGrid } from "../studio/CanvasCandidateGrid";
import { DeskProductionControls, type DeskCanvasProductionControls } from "../studio/DeskProductionControls";
import {
  type CanvasPreviewMedia,
  appendCandidateToNode,
  candidateIndexAfterDeletion,
  previewImageGallery,
  previewVideoGallery,
  canvasPreviewImages,
  canvasPreviewVideos,
  canvasFrameCandidatePreviews,
  canvasVideoCandidatePreviews,
  canvasAssetCandidatePreviews,
  candidateImageTitle,
  canvasPreviewObjective,
  computeNodeCandidateProgress,
  filterDeletedMediaRefs,
  getUnapprovedImageNodeKey,
  getPreviousFrameNodePreview,
} from "../studio/canvasPreview";
import { CalendarTransferModal } from "../studio/CalendarTransferModal";
import { downloadGatewayFile, ResourceThumbImage, ResourceVideoPlayer } from "../studio/canvasMedia";
import { downloadReleaseZipArchive, ReleaseNodeCard } from "../studio/ReleaseNodeCard";
import { TimelinePreviewNodeCard } from "../studio/TimelinePreviewNodeCard";
import { CinemaFlowPreviewModal } from "../studio/CinemaFlowPreviewModal";
import { MediaObjective } from "../studio/MediaObjective";
import {
  MAX_IMAGE_REF_PATHS,
  MAX_VIDEO_REF_PATHS,
  mergeServerAddedAssets,
  remapAssetKeysAfterDelete,
  resolveAssetImagePath,
  validateReferenceLimit,
} from "../studio/canvasAssets";
import {
  hydrateCharactersAndEdges,
  isBranchNodeKey,
  isCharacterNodeKey,
  isValidCharacterTargetKey,
  mergeServerAddedCharacters,
  migrateLegacyCharacterPositions,
  nextCharacterId,
  normalizeCharacterNodeKey,
  parseBranchNodeKey,
  resolveCharacterRefPathsForTarget,
  resolveScopedCharactersForTarget,
  syncLegacyCharacterFields,
} from "../studio/canvasCharacters";
import { LlmImageGenerateAction } from "../studio/LlmImageGenerateAction";
import {
  useCandidateModalShortcuts,
  useCanvasTouchGestures,
} from "../studio/canvasViewport";
import { FlowGradientEdge } from "../studio/FlowGradientEdge";
import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type MouseEvent as ReactMouseEvent,
  type WheelEvent as ReactWheelEvent,
} from "react";
import {
  approveCinemaResource,
  cancelAllToolProjectJobs,
  controlCinemaManager,
  fetchToolProjectJobs,
  generateNodeLlmImage,
  generateToolMediaStream,
  generateToolStoryboard,
  getToolProject,
  subscribeToolProjectEvents,
  updateToolProject,
  uploadGatewayFile,
} from "../../lib/api";
import { museConnectionInfo } from "../../lib/format";
import { tNow, useLang } from "../../lib/i18n";
import { isImageAgent } from "../../lib/imageAgents";
import {
  dedupeMediaRefs,
  formatDeskOperator,
  isDeskOrchestrated,
  isIngredientsTool,
  MAX_INGREDIENTS_IMAGES,
  resolveIngredientImages,
} from "../../lib/studioTools";
import {
  buildAutoVideoTargetEdges,
  computeAutoArrangeLayout,
  computeFitViewTransform,
  measureCanvasNodeSizes,
  mergeRefreshedProjectMedia,
} from "../../lib/canvasArrange";
import {
  computeReleaseNodePosition,
  isReleaseNodeKey,
  reconcileReleaseAfterStoryboardChange,
  RELEASE_NODE_KEY,
  resolveReleaseZipEntries,
} from "../../lib/releaseZip";
import {
  computeTimelineNodePosition,
  isTimelineNodeKey,
  reconcileTimelineAfterStoryboardChange,
  TIMELINE_NODE_KEY,
} from "../../lib/timelinePreview";
import { fileName } from "../../lib/resources";
import { newUuid } from "../../lib/uuid";
import type {
  CinemaFlowAssetKind,
  CinemaFlowAssetPlan,
  CinemaFlowAssetState,
  CinemaFlowCharacterState,
  CinemaFlowEdge,
  CinemaFlowFrameState,
  CinemaFlowMediaRef,
  CinemaFlowNodePosition,
  CinemaFlowProjectState,
  CinemaFlowReleaseState,
  CinemaFlowScenePlan,
  CinemaFlowSceneRole,
  CinemaFlowSceneState,
  CinemaFlowStoryboard,
  CinemaFlowTimelinePreviewState,
  CinemaFlowVideoState,
  Muse,
  OpenAIAgent,
  ToolGenerationJob,
  ToolProject,
} from "../../types";
import { NavigationLink } from "../common/NavigationLink";
import {
  BotIcon,
  CheckIcon,
  DownloadIcon,
  EyeIcon,
  ImageIcon,
  LayersIcon,
  LockIcon,
  SlidersIcon,
  TrashIcon,
  UploadIcon,
  UsersIcon,
  VideoIcon,
  WandIcon,
  XIcon,
} from "../common/Icons";
import { Modal, copyText, toast } from "../common/ui";
import { ProjectDoneButton } from "../studio/ProjectDoneButton";
import { CanvasProjectHeader, CanvasViewportControls } from "./CanvasProjectHeader";
import { CanvasImageUploadButton } from "../studio/CanvasImageUploadButton";
import { CanvasCountSlider } from "../studio/CanvasCountSlider";
import { KocPickerModal } from "../studio/KocPickerModal";
import "./CinemaFlowCanvas.css";

const CARD_WIDTH = 320;
const TIMELINE_CARD_WIDTH = 420;
const ROOT_WIDTH = 660;
const ROOT_HEIGHT = 360;
const ASSET_HEIGHT = 276;
const BRANCH_HEIGHT = 156;
const FRAME_HEIGHT = 400;
const VIDEO_HEIGHT = 480;
const COL_GAP = 70;
const PORT_IN_Y_OFFSET = 72;
const PORT_OUT_Y_OFFSET = 300;

const ASPECT_RATIOS = ["9:16", "16:9", "1:1", "4:5", "3:4"] as const;

const DEFAULT_MANAGER_TIMEOUT_SECONDS = 600;
const MIN_MANAGER_TIMEOUT_SECONDS = 60;
const MAX_MANAGER_TIMEOUT_SECONDS = 3600;

const DEFAULT_QA_PASS_SCORE = 75;
const MIN_QA_PASS_SCORE = 1;
const MAX_QA_PASS_SCORE = 100;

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
  category: "creative",
  sceneCount: 3,
  assets: [
    {
      id: "asset_0",
      nameVi: "Đĩa bánh pancake vàng ruộm",
      kind: "product",
      usesCharacterRef: false,
      prompt:
        "9:16 vertical studio culinary hero shot of a tall stack of golden fluffy artisan pancakes on a modern matte ceramic plate with melting butter pat, warm soft daylight, clean tabletop. No people in frame, no hands, no silhouette or reflection.\nNegative: subtitles, captions, on-screen text, typography, watermark, logo, split screen",
    },
  ],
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
  imageEdges: [
    { from: "asset_0", to: "start_0" },
    { from: "start_0", to: "end_0" },
    { from: "start_1", to: "end_1" },
    { from: "asset_0", to: "end_2" },
    { from: "start_2", to: "end_2" },
  ],
  dependencyExplanation:
    "Asset hero đĩa pancake dùng chung cho cảnh mở màn S01 và kết quả S03; S02 dựng độc lập giúp chạy song song.",
};

const SAMPLE_STORYBOARD_JSON = JSON.stringify(SAMPLE_STORYBOARD_DATA, null, 2);

function clampDuration(raw: unknown, fallback = 8): number {
  const num = typeof raw === "number" && Number.isFinite(raw) ? Math.round(raw) : fallback;
  return Math.max(4, Math.min(10, num));
}

function clampSceneCount(raw: unknown, fallback = 8): number {
  const num = typeof raw === "number" && Number.isFinite(raw) ? Math.round(raw) : fallback;
  return Math.max(2, Math.min(50, num));
}

function clampManagerTimeout(raw: unknown, fallback = DEFAULT_MANAGER_TIMEOUT_SECONDS): number {
  const num = typeof raw === "number" && Number.isFinite(raw) ? Math.round(raw) : fallback;
  return Math.max(MIN_MANAGER_TIMEOUT_SECONDS, Math.min(MAX_MANAGER_TIMEOUT_SECONDS, num));
}

function clampQaPassScore(raw: unknown, fallback = DEFAULT_QA_PASS_SCORE): number {
  const num = typeof raw === "number" && Number.isFinite(raw) ? Math.round(raw) : fallback;
  return Math.max(MIN_QA_PASS_SCORE, Math.min(MAX_QA_PASS_SCORE, num));
}

function parseFrameNodeKey(key: string): { type: "start" | "end"; index: number } | null {
  const m = /^(start|end)_(\d+)$/.exec(key);
  if (!m) return null;
  return { type: m[1] as "start" | "end", index: Number(m[2]) };
}

function parseAssetNodeKey(key: string): { index: number } | null {
  const m = /^asset_(\d+)$/.exec(key);
  if (!m) return null;
  return { index: Number(m[1]) };
}

function parseVideoNodeKey(key: string): { index: number } | null {
  const m = /^video_(\d+)$/.exec(key);
  if (!m) return null;
  return { index: Number(m[1]) };
}

function isFrameNodeKey(key: string): boolean {
  return parseFrameNodeKey(key) !== null;
}

function isAssetNodeKey(key: string): boolean {
  return parseAssetNodeKey(key) !== null;
}

function isImageEdgeSourceKey(key: string): boolean {
  return isAssetNodeKey(key) || isFrameNodeKey(key);
}

function isVideoNodeKey(key: string): boolean {
  return parseVideoNodeKey(key) !== null;
}

function normalizeAssetKind(raw: unknown): CinemaFlowAssetKind {
  if (raw === "product" || raw === "prop" || raw === "setting" || raw === "other") {
    return raw;
  }
  return "other";
}

function buildDefaultImageEdges(numScenes: number, isIngredients = false): CinemaFlowEdge[] {
  if (isIngredients) return [];
  const edges: CinemaFlowEdge[] = [];
  for (let i = 0; i < numScenes; i++) {
    edges.push({ id: `def_se_${i}`, from: `start_${i}`, to: `end_${i}` });
    if (i > 0) {
      edges.push({ id: `def_chain_${i - 1}_${i}`, from: `end_${i - 1}`, to: `start_${i}` });
    }
  }
  return edges;
}

function sanitizeEdges(
  raw: unknown,
  isFromKey: (k: string) => boolean,
  isToKey: (k: string) => boolean,
  numScenes: number,
  numAssets = 0,
): CinemaFlowEdge[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<string>();
  const adj = new Map<string, string[]>();
  const out: CinemaFlowEdge[] = [];
  const inBounds = (key: string): boolean => {
    if (isReleaseNodeKey(key) || isTimelineNodeKey(key)) return true;
    const a = parseAssetNodeKey(key);
    if (a) return a.index >= 0 && a.index < numAssets;
    const f = parseFrameNodeKey(key);
    if (f) return f.index >= 0 && f.index < numScenes;
    const v = parseVideoNodeKey(key);
    if (v) return v.index >= 0 && v.index < numScenes;
    return false;
  };
  const canReach = (start: string, target: string): boolean => {
    if (start === target) return true;
    const visited = new Set<string>([start]);
    const queue = [start];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      for (const next of adj.get(cur) ?? []) {
        if (next === target) return true;
        if (!visited.has(next)) {
          visited.add(next);
          queue.push(next);
        }
      }
    }
    return false;
  };
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const from = typeof obj.from === "string" ? obj.from.trim() : "";
    const to = typeof obj.to === "string" ? obj.to.trim() : "";
    if (!from || !to || from === to) continue;
    if (!isFromKey(from) || !isToKey(to)) continue;
    if (!inBounds(from) || !inBounds(to)) continue;
    const pairKey = `${from}->${to}`;
    if (seen.has(pairKey)) continue;
    if (canReach(to, from)) continue;
    seen.add(pairKey);
    const list = adj.get(from);
    if (list) list.push(to);
    else adj.set(from, [to]);
    const id =
      typeof obj.id === "string" && obj.id.trim() ? obj.id.trim() : `e_${out.length}_${from}_${to}`;
    out.push({ id, from, to });
  }
  return out;
}

function formatNodeLabel(
  nodeKey: string,
  sceneList: CinemaFlowSceneState[],
  assetList: CinemaFlowAssetState[] = [],
  isIngredients = false,
): string {
  const assetParsed = parseAssetNodeKey(nodeKey);
  if (assetParsed) {
    const asset = assetList[assetParsed.index];
    return asset?.nameVi || `ASSET_${assetParsed.index + 1}`;
  }
  const frameParsed = parseFrameNodeKey(nodeKey);
  if (frameParsed) {
    const id =
      sceneList[frameParsed.index]?.plan.id ??
      `S${String(frameParsed.index + 1).padStart(2, "0")}`;
    if (isIngredients && frameParsed.type === "start") {
      return `${id}_IMAGES`;
    }
    return `${id}_${frameParsed.type.toUpperCase()}`;
  }
  const vidParsed = parseVideoNodeKey(nodeKey);
  if (vidParsed) {
    const id =
      sceneList[vidParsed.index]?.plan.id ?? `S${String(vidParsed.index + 1).padStart(2, "0")}`;
    return `${id}_VIDEO`;
  }
  return nodeKey;
}

function computeLayoutAnchors(numScenes: number, numAssets = 0, isIngredients = false) {
  const safeCount = Math.max(1, numScenes);
  const configImgX = 60;
  const startX = configImgX + CARD_WIDTH + COL_GAP;
  const sceneColumnsWidth = safeCount * CARD_WIDTH + (safeCount - 1) * COL_GAP;
  const rootX = Math.max(startX, startX + (sceneColumnsWidth - ROOT_WIDTH) / 2);
  const leftConfigX = Math.max(configImgX, rootX - CARD_WIDTH - COL_GAP);
  const charX = rootX + (ROOT_WIDTH - CARD_WIDTH) / 2;
  const charY = 50;
  const rootY = charY + ROOT_HEIGHT + 80;
  const tierAssetY = rootY + ROOT_HEIGHT + 100;
  const assetsRowWidth =
    numAssets > 0 ? numAssets * CARD_WIDTH + (numAssets - 1) * COL_GAP : 0;
  const assetsStartX =
    numAssets > 0 ? Math.max(60, Math.round(rootX + ROOT_WIDTH / 2 - assetsRowWidth / 2)) : rootX;
  const tierBranchY =
    numAssets > 0 ? tierAssetY + ASSET_HEIGHT + 100 : rootY + ROOT_HEIGHT + 110;
  const tierStartY = tierBranchY + BRANCH_HEIGHT + 75;
  const tierEndY = tierStartY + FRAME_HEIGHT + 130;
  const tierVideoY = isIngredients
    ? tierStartY + FRAME_HEIGHT + 110
    : tierEndY + FRAME_HEIGHT + 100;
  return {
    leftConfigX,
    startX,
    rootX,
    charX,
    charY,
    rootY,
    tierAssetY,
    assetsStartX,
    tierBranchY,
    tierStartY,
    tierEndY,
    tierVideoY,
  };
}

function computeInitialLayout(
  numScenes: number,
  numAssets = 0,
  isIngredients = false,
): Record<string, CinemaFlowNodePosition> {
  const a = computeLayoutAnchors(numScenes, numAssets, isIngredients);
  const positions: Record<string, CinemaFlowNodePosition> = {
    config: { x: a.leftConfigX, y: a.rootY },
    character_0: { x: a.charX, y: a.charY },
    root: { x: a.rootX, y: a.rootY },
    config_video: { x: a.rootX + ROOT_WIDTH + COL_GAP, y: a.rootY },
  };
  for (let k = 0; k < numAssets; k++) {
    positions[`asset_${k}`] = {
      x: a.assetsStartX + k * (CARD_WIDTH + COL_GAP),
      y: a.tierAssetY,
    };
  }
  for (let i = 0; i < numScenes; i++) {
    const x = a.startX + i * (CARD_WIDTH + COL_GAP);
    positions[`branch_${i}`] = { x, y: a.tierBranchY };
    positions[`start_${i}`] = { x, y: a.tierStartY };
    if (!isIngredients) {
      positions[`end_${i}`] = { x, y: a.tierEndY };
    }
    positions[`video_${i}`] = { x, y: a.tierVideoY };
  }
  return positions;
}

function sanitizeMediaRef(raw: unknown): CinemaFlowMediaRef | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const path = typeof r.file_path === "string" ? r.file_path.trim() : "";
  if (!path) return null;
  return {
    id: typeof r.id === "string" && r.id.trim() ? r.id : newUuid(),
    file_path: path,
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
  if (idx === total - 1 && total > 1) return "reward";
  if (idx === 1) return "setup";
  return "body";
}

function resolveFrameSelected(
  frame: Pick<CinemaFlowFrameState, "selected" | "candidates" | "isGenerating"> | undefined,
): CinemaFlowMediaRef | null {
  if (!frame) return null;
  if (frame.selected) return frame.selected;
  return null;
}

function resolveAssetSelected(
  asset: Pick<CinemaFlowAssetState, "selected" | "candidates" | "isGenerating"> | undefined,
): CinemaFlowMediaRef | null {
  if (!asset) return null;
  if (asset.selected) return asset.selected;
  return null;
}

function resolveVideoSelectedPath(
  video: Pick<CinemaFlowVideoState, "file_path" | "candidates" | "isRendering"> | undefined,
): string | null {
  if (!video) return null;
  if (video.file_path) return video.file_path;
  return null;
}

/** Hydrates persisted CinemaFlow state while enforcing LLM-mode defaults. */
function hydrateState(
  rawState: ToolProject["state"],
  isIngredients = false,
): CinemaFlowProjectState {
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
    typeof r.genCountPerNode === "number" && r.genCountPerNode >= 1 && Number.isFinite(r.genCountPerNode)
      ? Math.round(r.genCountPerNode)
      : 4;
  const videoAspectRatio =
    typeof r.videoAspectRatio === "string" &&
    (ASPECT_RATIOS as readonly string[]).includes(r.videoAspectRatio)
      ? r.videoAspectRatio
      : "9:16";
  const videoGenCountPerNode =
    typeof r.videoGenCountPerNode === "number" &&
    r.videoGenCountPerNode >= 1 &&
    Number.isFinite(r.videoGenCountPerNode)
      ? Math.round(r.videoGenCountPerNode)
      : 1;
  const defaultVideoDuration = clampDuration(r.defaultVideoDuration ?? r.videoDuration, 8);
  const managerTimeoutSeconds = clampManagerTimeout(
    r.managerTimeoutSeconds,
    DEFAULT_MANAGER_TIMEOUT_SECONDS,
  );
  const qaPassScore = clampQaPassScore(
    r.qaPassScore,
    DEFAULT_QA_PASS_SCORE,
  );

  const sbRecord =
    r.storyboard && typeof r.storyboard === "object" && !Array.isArray(r.storyboard)
      ? (r.storyboard as Record<string, unknown>)
      : null;

  const rawAssets = Array.isArray(r.assets)
    ? r.assets
    : sbRecord && Array.isArray(sbRecord.assets)
      ? sbRecord.assets
      : [];
  const assets: CinemaFlowAssetState[] = [];
  for (let i = 0; i < rawAssets.length; i++) {
    const item = rawAssets[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const aObj = item as Record<string, unknown>;
    assets.push({
      id: `asset_${assets.length}`,
      nameVi:
        typeof aObj.nameVi === "string" && aObj.nameVi.trim()
          ? aObj.nameVi.trim()
          : `Tài sản ${assets.length + 1}`,
      kind: normalizeAssetKind(aObj.kind),
      prompt: typeof aObj.prompt === "string" ? aObj.prompt : "",
      ...(typeof aObj.usesCharacterRef === "boolean"
        ? { usesCharacterRef: aObj.usesCharacterRef }
        : {}),
      candidates: Array.isArray(aObj.candidates)
        ? aObj.candidates
            .map(sanitizeMediaRef)
            .filter((c): c is CinemaFlowMediaRef => c !== null)
        : [],
      selected: sanitizeMediaRef(aObj.selected),
      isGenerating: Boolean(aObj.isGenerating),
      error: typeof aObj.error === "string" && aObj.error.trim() ? aObj.error : null,
    });
  }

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

    const rawSelectedImages = Array.isArray(rawStart.selectedImages)
      ? rawStart.selectedImages
          .map(sanitizeMediaRef)
          .filter((c): c is CinemaFlowMediaRef => c !== null)
      : [];
    const selectedStartSingle = sanitizeMediaRef(rawStart.selected);
    const hydratedSelectedImages =
      rawSelectedImages.length > 0
        ? dedupeMediaRefs(rawSelectedImages)
        : selectedStartSingle
          ? [selectedStartSingle]
          : [];

    scenes.push({
      plan,
      startFrame: {
        prompt: typeof rawStart.prompt === "string" ? rawStart.prompt : plan.startPrompt,
        candidates: Array.isArray(rawStart.candidates)
          ? rawStart.candidates
              .map(sanitizeMediaRef)
              .filter((c): c is CinemaFlowMediaRef => c !== null)
          : [],
        selected:
          Array.isArray(rawStart.selectedImages) || isIngredients
            ? (hydratedSelectedImages[0] ?? null)
            : selectedStartSingle,
        ...(Array.isArray(rawStart.selectedImages) || isIngredients
          ? { selectedImages: hydratedSelectedImages }
          : {}),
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
        file_path:
          typeof rawVid.file_path === "string" && rawVid.file_path.trim()
            ? rawVid.file_path.trim()
            : null,
        candidates: Array.isArray(rawVid.candidates)
          ? rawVid.candidates
              .map(sanitizeMediaRef)
              .filter((c): c is CinemaFlowMediaRef => c !== null)
          : [],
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

  const assetPlans: CinemaFlowAssetPlan[] = assets.map((a) => ({
    id: a.id,
    nameVi: a.nameVi,
    kind: a.kind,
    prompt: a.prompt,
    ...(a.usesCharacterRef !== undefined ? { usesCharacterRef: a.usesCharacterRef } : {}),
  }));

  const isToFrameKey = (key: string): boolean =>
    isIngredients ? parseFrameNodeKey(key)?.type === "start" : isFrameNodeKey(key);
  const isFromKey = (key: string): boolean =>
    isAssetNodeKey(key) || isToFrameKey(key);

  const hydratedImageEdges =
    sanitizeEdges(r.imageEdges, isFromKey, isToFrameKey, scenes.length, assets.length) ??
    (sbRecord
      ? sanitizeEdges(
          sbRecord.imageEdges,
          isFromKey,
          isToFrameKey,
          scenes.length,
          assets.length,
        )
      : undefined) ??
    (scenes.length > 0 ? buildDefaultImageEdges(scenes.length, isIngredients) : []);
  const hasReleaseObj =
    Boolean(r.release && typeof r.release === "object" && !Array.isArray(r.release));
  const release: CinemaFlowReleaseState | null = hasReleaseObj
    ? {
        ...(typeof (r.release as Record<string, unknown>).createdAt === "number"
          ? { createdAt: (r.release as Record<string, unknown>).createdAt as number }
          : {}),
      }
    : null;
  const hasTimelineObj = Boolean(
    r.timelinePreview && typeof r.timelinePreview === "object" && !Array.isArray(r.timelinePreview),
  );
  const timelinePreview: CinemaFlowTimelinePreviewState | null = hasTimelineObj
    ? {
        ...(typeof (r.timelinePreview as Record<string, unknown>).createdAt === "number"
          ? { createdAt: (r.timelinePreview as Record<string, unknown>).createdAt as number }
          : {}),
      }
    : null;
  const hydratedVideoEdges =
    sanitizeEdges(
      r.videoEdges,
      (k) => isVideoNodeKey(k) || isAssetNodeKey(k),
      (k) =>
        isVideoNodeKey(k) ||
        (Boolean(release) && isReleaseNodeKey(k)) ||
        (Boolean(timelinePreview) && isTimelineNodeKey(k)),
      scenes.length,
      assets.length,
    ) ?? [];

  let storyboard: CinemaFlowStoryboard | null = null;
  if (sbRecord) {
    storyboard = {
      topic: typeof sbRecord.topic === "string" ? sbRecord.topic : topicInput,
      category: typeof sbRecord.category === "string" ? sbRecord.category : "creative",
      totalDurationSeconds:
        typeof sbRecord.totalDurationSeconds === "number"
          ? sbRecord.totalDurationSeconds
          : scenes.reduce((acc, s) => acc + s.plan.durationSeconds, 0),
      ...(assetPlans.length > 0 || Array.isArray(sbRecord.assets) ? { assets: assetPlans } : {}),
      scenes: scenes.map((s) => s.plan),
      ...(Array.isArray(r.imageEdges) || Array.isArray(sbRecord.imageEdges)
        ? { imageEdges: hydratedImageEdges }
        : {}),
      dependencyExplanation:
        typeof sbRecord.dependencyExplanation === "string" ? sbRecord.dependencyExplanation : "",
    };
  } else if (scenes.length > 0) {
    storyboard = {
      topic: topicInput,
      category: "creative",
      totalDurationSeconds: scenes.reduce((acc, s) => acc + s.plan.durationSeconds, 0),
      ...(assetPlans.length > 0 ? { assets: assetPlans } : {}),
      scenes: scenes.map((s) => s.plan),
      ...(Array.isArray(r.imageEdges) ? { imageEdges: hydratedImageEdges } : {}),
      dependencyExplanation: "",
    };
  }

  const baseLayout = computeInitialLayout(scenes.length || sceneCount, assets.length, isIngredients);
  const { characters, characterEdges } = hydrateCharactersAndEdges(r, {
    sanitizeMediaRef,
    sceneCount: scenes.length,
    assetCount: assets.length,
    isIngredients,
  });
  const savedPositions =
    r.nodePositions && typeof r.nodePositions === "object" && !Array.isArray(r.nodePositions)
      ? (r.nodePositions as Record<string, unknown>)
      : {};
  const nodePositions: Record<string, CinemaFlowNodePosition> = { ...baseLayout };
  for (const [key, val] of Object.entries(savedPositions)) {
    if (isIngredients && /^end_\d+$/.test(key)) continue;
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
  const migratedPositions = migrateLegacyCharacterPositions(nodePositions);
  if (migratedPositions !== nodePositions) {
    for (const key of Object.keys(nodePositions)) delete nodePositions[key];
    Object.assign(nodePositions, migratedPositions);
  }
  if (!characters.some((c) => c.id === "character_0")) {
    delete nodePositions.character_0;
  }
  const anchorChar = baseLayout.character_0!;
  characters.forEach((char, idx) => {
    if (!nodePositions[char.id]) {
      nodePositions[char.id] = {
        x: anchorChar.x + idx * (CARD_WIDTH + COL_GAP),
        y: anchorChar.y,
      };
    }
  });

  if (
    nodePositions.root &&
    nodePositions.character_0 &&
    nodePositions.root.y < 150 &&
    Math.abs(nodePositions.character_0.y - nodePositions.root.y) < 30
  ) {
    const deltaY = baseLayout.root.y - nodePositions.root.y;
    for (const key of Object.keys(nodePositions)) {
      if (isCharacterNodeKey(key)) continue;
      nodePositions[key] = {
        x: nodePositions[key]!.x,
        y: nodePositions[key]!.y + deltaY,
      };
    }
    nodePositions.character_0 = {
      x: nodePositions.root.x + (ROOT_WIDTH - CARD_WIDTH) / 2,
      y: anchorChar.y,
    };
  }
  if (release) {
    if (!nodePositions[RELEASE_NODE_KEY]) {
      nodePositions[RELEASE_NODE_KEY] = computeReleaseNodePosition(
        nodePositions,
        scenes.length,
        CARD_WIDTH,
        ROOT_WIDTH,
      );
    }
  } else {
    delete nodePositions[RELEASE_NODE_KEY];
  }
  if (timelinePreview) {
    if (!nodePositions[TIMELINE_NODE_KEY]) {
      nodePositions[TIMELINE_NODE_KEY] = computeTimelineNodePosition(
        nodePositions,
        scenes.length,
        CARD_WIDTH,
        ROOT_WIDTH,
      );
    }
  } else {
    delete nodePositions[TIMELINE_NODE_KEY];
  }

  const imageAgentId =
    typeof r.imageAgentId === "string"
      ? r.imageAgentId
      : r.imageAgentId === null
        ? null
        : undefined;

  const deskQualityTier =
    r.deskQualityTier === "fast" ||
    r.deskQualityTier === "balanced" ||
    r.deskQualityTier === "strict"
      ? r.deskQualityTier
      : r.deskQualityTier === null
        ? null
        : undefined;
  const deskQaMode =
    r.deskQaMode === "none" || r.deskQaMode === "careful" || r.deskQaMode === "strict"
      ? r.deskQaMode
      : undefined;
  const legacyChar = syncLegacyCharacterFields(characters, characterEdges);

  return {
    version: "2026-11-26",
    topicInput,
    sceneCount,
    aspectRatio,
    genCountPerNode,
    videoAspectRatio,
    videoGenCountPerNode,
    defaultVideoDuration,
    autoSequential: true,
    autoReuseImages: false,
    managerTimeoutSeconds,
    qaPassScore,
    ...(deskQualityTier !== undefined ? { deskQualityTier } : {}),
    ...(deskQaMode !== undefined ? { deskQaMode } : {}),
    ...(imageAgentId !== undefined ? { imageAgentId } : {}),
    characterPrompt: legacyChar.characterPrompt,
    characterImages: legacyChar.characterImages,
    characters,
    characterEdges,
    assets,
    storyboard,
    scenes,
    nodePositions,
    imageEdges: hydratedImageEdges,
    videoEdges: hydratedVideoEdges,
    release,
    timelinePreview,
    ...(r.referenceOrder && typeof r.referenceOrder === "object" && !Array.isArray(r.referenceOrder)
      ? { referenceOrder: r.referenceOrder as Record<string, string[]> }
      : {}),
  };
}

function buildPersistableSnapshot(params: {
  topicInput: string;
  sceneCount: number;
  aspectRatio: string;
  genCountPerNode: number;
  videoAspectRatio?: string;
  videoGenCountPerNode?: number;
  defaultVideoDuration: number;
  managerTimeoutSeconds?: number;
  qaPassScore?: number;
  deskQualityTier?: "fast" | "balanced" | "strict" | null;
  deskQaMode?: "none" | "careful" | "strict";
  imageAgentId?: string | null;
  characterPrompt?: string;
  characterImages: CinemaFlowMediaRef[];
  characters?: CinemaFlowCharacterState[];
  characterEdges?: CinemaFlowEdge[];
  assets?: CinemaFlowAssetState[];
  storyboard: CinemaFlowStoryboard | null;
  scenes: CinemaFlowSceneState[];
  nodePositions: Record<string, CinemaFlowNodePosition>;
  imageEdges?: CinemaFlowEdge[];
  videoEdges?: CinemaFlowEdge[];
  release?: CinemaFlowReleaseState | null;
  timelinePreview?: CinemaFlowTimelinePreviewState | null;
  referenceOrder?: Record<string, string[]>;
}): CinemaFlowProjectState {
  const characters = params.characters ?? [];
  const characterEdges = params.characterEdges ?? [];
  const legacyChar =
    params.characters !== undefined
      ? syncLegacyCharacterFields(characters, characterEdges)
      : {
          characterPrompt: params.characterPrompt ?? "",
          characterImages: params.characterImages,
        };
  return {
    version: "2026-11-26",
    topicInput: params.topicInput,
    sceneCount: params.sceneCount,
    aspectRatio: params.aspectRatio,
    genCountPerNode: params.genCountPerNode,
    videoAspectRatio: params.videoAspectRatio ?? "9:16",
    videoGenCountPerNode: params.videoGenCountPerNode ?? 1,
    defaultVideoDuration: params.defaultVideoDuration,
    autoSequential: true,
    autoReuseImages: false,
    ...(params.deskQualityTier !== undefined ? { deskQualityTier: params.deskQualityTier } : {}),
    ...(params.deskQaMode !== undefined ? { deskQaMode: params.deskQaMode } : {}),
    ...(params.imageAgentId !== undefined ? { imageAgentId: params.imageAgentId } : {}),
    characterPrompt: legacyChar.characterPrompt,
    characterImages: legacyChar.characterImages,
    characters,
    characterEdges,
    assets: (params.assets ?? []).map((a) => ({
      id: a.id,
      nameVi: a.nameVi,
      kind: a.kind,
      prompt: a.prompt,
      ...(a.usesCharacterRef !== undefined ? { usesCharacterRef: a.usesCharacterRef } : {}),
      candidates: a.candidates,
      selected: a.selected,
    })),
    storyboard: params.storyboard,
    scenes: params.scenes.map((s) => ({
      plan: s.plan,
      startFrame: {
        prompt: s.startFrame.prompt,
        candidates: s.startFrame.candidates,
        selected:
          s.startFrame.selectedImages !== undefined
            ? (s.startFrame.selectedImages[0] ?? null)
            : s.startFrame.selected,
        ...(s.startFrame.selectedImages !== undefined
          ? { selectedImages: s.startFrame.selectedImages }
          : {}),
        isExactVisualReuse: Boolean(s.startFrame.isExactVisualReuse),
      },
      endFrame: {
        prompt: s.endFrame.prompt,
        candidates: s.endFrame.candidates,
        selected: s.endFrame.selected,
      },
      video: {
        file_path: s.video.file_path,
        candidates: s.video.candidates ?? [],
        ...(s.video.muse_recipient ? { muse_recipient: s.video.muse_recipient } : {}),
        ...(s.video.muse_name ? { muse_name: s.video.muse_name } : {}),
        ...(s.video.lastRenderDuration != null
          ? { lastRenderDuration: s.video.lastRenderDuration }
          : {}),
        customVideoPrompt: s.video.customVideoPrompt ?? s.plan.videoPrompt,
      },
    })),
    nodePositions: params.nodePositions,
    imageEdges: params.imageEdges ?? [],
    videoEdges: params.videoEdges ?? [],
    ...(params.release ? { release: params.release } : { release: null }),
    ...(params.timelinePreview ? { timelinePreview: params.timelinePreview } : { timelinePreview: null }),
    ...(params.referenceOrder ? { referenceOrder: params.referenceOrder } : {}),
  };
}

function extractRefsFromGenerationJob(
  job: ToolGenerationJob,
  nowIso: string,
): CinemaFlowMediaRef[] {
  const refs: CinemaFlowMediaRef[] = [];
  const seen = new Set<string>();
  for (const entry of job.results) {
    for (const rawPath of entry.file_paths) {
      const clean = rawPath.trim();
      if (!clean || seen.has(clean)) continue;
      seen.add(clean);
      refs.push({
        id: newUuid(),
        file_path: clean,
        muse_recipient: entry.recipient || undefined,
        muse_name: entry.muse_name || undefined,
        created_at: nowIso,
      });
    }
  }
  return refs;
}

function alignMediaRefsWithServer(
  refs: CinemaFlowMediaRef[],
  serverRefs: CinemaFlowMediaRef[],
): CinemaFlowMediaRef[] {
  if (serverRefs.length === 0) return refs;
  const byPath = new Map(serverRefs.map((r) => [r.file_path, r]));
  let changed = false;
  const out = refs.map((r) => {
    const srv = byPath.get(r.file_path);
    if (
      srv &&
      (srv.id !== r.id ||
        srv.created_at !== r.created_at ||
        srv.muse_recipient !== r.muse_recipient ||
        srv.muse_name !== r.muse_name)
    ) {
      changed = true;
      return srv;
    }
    return r;
  });
  return changed ? out : refs;
}

function mergeUniqueMediaRefs(
  existing: CinemaFlowMediaRef[],
  incoming: CinemaFlowMediaRef[],
  deletedPaths?: ReadonlySet<string>,
): CinemaFlowMediaRef[] {
  const seen = new Set<string>();
  const out: CinemaFlowMediaRef[] = [];
  for (const ref of existing) {
    if (!ref.file_path || seen.has(ref.file_path) || deletedPaths?.has(ref.file_path)) continue;
    seen.add(ref.file_path);
    out.push(ref);
  }
  for (const ref of incoming) {
    if (!ref.file_path || seen.has(ref.file_path) || deletedPaths?.has(ref.file_path)) continue;
    seen.add(ref.file_path);
    out.push(ref);
  }
  return out;
}

function toPersistedFrame(frame: CinemaFlowFrameState): CinemaFlowFrameState {
  return {
    prompt: frame.prompt,
    candidates: frame.candidates,
    selected:
      frame.selectedImages !== undefined
        ? (frame.selectedImages[0] ?? null)
        : frame.selected,
    ...(frame.selectedImages !== undefined ? { selectedImages: frame.selectedImages } : {}),
    ...(frame.isExactVisualReuse !== undefined
      ? { isExactVisualReuse: Boolean(frame.isExactVisualReuse) }
      : {}),
  };
}

function toPersistedVideo(
  video: CinemaFlowVideoState,
  fallbackPrompt: string,
): CinemaFlowVideoState {
  return {
    file_path: video.file_path,
    candidates: video.candidates ?? [],
    ...(video.muse_recipient ? { muse_recipient: video.muse_recipient } : {}),
    ...(video.muse_name ? { muse_name: video.muse_name } : {}),
    ...(video.lastRenderDuration != null
      ? { lastRenderDuration: video.lastRenderDuration }
      : {}),
    customVideoPrompt: video.customVideoPrompt ?? fallbackPrompt,
  };
}

function applyJobsToScenesAndSnapshot(params: {
  prevScenes: CinemaFlowSceneState[];
  jobs: ToolGenerationJob[];
  serverState: CinemaFlowProjectState | null;
  isIngredients?: boolean;
  deletedPaths: ReadonlySet<string>;
  lastSavedSnapshotObj: CinemaFlowProjectState;
  nowIso: string;
}): {
  scenes: CinemaFlowSceneState[];
  scenesChanged: boolean;
  nextSavedSnapshotObj: CinemaFlowProjectState;
  savedSnapshotChanged: boolean;
} {
  const { prevScenes, jobs, serverState, isIngredients = false, deletedPaths, lastSavedSnapshotObj, nowIso } = params;

  const nextScenes = prevScenes.map((s) => ({ ...s }));
  const nextSavedScenes = lastSavedSnapshotObj.scenes.map((s) => ({ ...s }));
  let scenesChanged = false;
  let savedSnapshotChanged = false;

  const syncSavedFrame = (
    idx: number,
    isStart: boolean,
    frame: CinemaFlowFrameState,
    srvFrame: CinemaFlowFrameState | undefined,
  ) => {
    const savedScene = nextSavedScenes[idx];
    if (!savedScene) return;
    const base = isStart ? savedScene.startFrame : savedScene.endFrame;
    const source = srvFrame ?? frame;
    const updated: CinemaFlowFrameState = {
      ...toPersistedFrame(source),
      prompt: base.prompt,
      ...(isStart ? { isExactVisualReuse: Boolean(source.isExactVisualReuse) } : {}),
    };
    if (JSON.stringify(base) !== JSON.stringify(updated)) {
      nextSavedScenes[idx] = isStart
        ? { ...savedScene, startFrame: updated }
        : { ...savedScene, endFrame: updated };
      savedSnapshotChanged = true;
    }
  };

  const syncSavedVideo = (
    idx: number,
    video: CinemaFlowVideoState,
    srvVideo: CinemaFlowVideoState | undefined,
  ) => {
    const savedScene = nextSavedScenes[idx];
    if (!savedScene) return;
    const source = srvVideo ?? video;
    const updated: CinemaFlowVideoState = {
      ...toPersistedVideo(source, savedScene.plan.videoPrompt),
      customVideoPrompt: savedScene.video.customVideoPrompt ?? savedScene.plan.videoPrompt,
    };
    if (JSON.stringify(savedScene.video) !== JSON.stringify(updated)) {
      nextSavedScenes[idx] = { ...savedScene, video: updated };
      savedSnapshotChanged = true;
    }
  };

  for (const job of jobs) {
    const idx = job.scene_index;
    if (idx < 0 || idx >= nextScenes.length) continue;
    const scene = nextScenes[idx]!;
    const srvScene = serverState?.scenes[idx];
    const arrivedRefs = extractRefsFromGenerationJob(job, nowIso).filter(
      (r) => !deletedPaths.has(r.file_path),
    );

    if (job.node_type === "start" || job.node_type === "end") {
      const isStart = job.node_type === "start";
      const frame = isStart ? scene.startFrame : scene.endFrame;
      const srvFrame = srvScene ? (isStart ? srvScene.startFrame : srvScene.endFrame) : undefined;
      let nextFrame = frame;

      if (isIngredients && isStart) {
        const existingImgs = resolveIngredientImages(frame);
        const existingPaths = new Set(existingImgs.map((img) => img.file_path));
        let mergedCands = mergeUniqueMediaRefs(frame.candidates, srvFrame?.candidates ?? [], deletedPaths);
        mergedCands = mergeUniqueMediaRefs(mergedCands, arrivedRefs, deletedPaths).filter(
          (c) => !existingPaths.has(c.file_path),
        );
        if (srvFrame?.candidates.length) {
          mergedCands = alignMediaRefsWithServer(mergedCands, srvFrame.candidates);
        }
        const totalJobFiles = job.results.reduce(
          (sum, r) => sum + r.file_paths.filter((p) => p.trim().length > 0).length,
          0,
        );
        if (job.status === "running") {
          nextFrame = { ...frame, candidates: mergedCands, isGenerating: true, error: null };
        } else if (job.status === "done") {
          if (
            mergedCands.length === 1 &&
            (job.expected_count <= 1 || totalJobFiles <= 1) &&
            existingImgs.length < MAX_INGREDIENTS_IMAGES
          ) {
            const nextImgs = dedupeMediaRefs([...existingImgs, mergedCands[0]!]).slice(
              0,
              MAX_INGREDIENTS_IMAGES,
            );
            nextFrame = {
              ...frame,
              selectedImages: nextImgs,
              selected: nextImgs[0] ?? null,
              candidates: [],
              isGenerating: false,
              isExactVisualReuse: false,
              error: null,
            };
          } else {
            nextFrame = {
              ...frame,
              candidates: mergedCands,
              isGenerating: false,
              error: mergedCands.length === 0 ? job.error || null : null,
            };
          }
        } else if (job.status === "failed") {
          nextFrame = {
            ...frame,
            candidates: mergedCands,
            isGenerating: false,
            error: mergedCands.length === 0 ? job.error || tNow("api.failed") : frame.error ?? null,
          };
        } else {
          nextFrame = { ...frame, candidates: mergedCands, isGenerating: false };
        }
      } else if (frame.selected) {
        if (frame.isGenerating || frame.error) {
          nextFrame = { ...frame, isGenerating: false, error: null };
        }
      } else {
        let mergedCands = mergeUniqueMediaRefs(frame.candidates, srvFrame?.candidates ?? [], deletedPaths);
        mergedCands = mergeUniqueMediaRefs(mergedCands, arrivedRefs, deletedPaths);
        if (srvFrame?.candidates.length) {
          mergedCands = alignMediaRefsWithServer(mergedCands, srvFrame.candidates);
        }
        if (job.status === "done" && srvFrame?.selected && !deletedPaths.has(srvFrame.selected.file_path)) {
          nextFrame = {
            ...frame,
            selected: srvFrame.selected,
            candidates: [],
            isGenerating: false,
            error: null,
            isExactVisualReuse: Boolean(srvFrame.isExactVisualReuse),
          };
        }

        if (!nextFrame.selected) {
          const totalJobFiles = job.results.reduce(
            (sum, r) => sum + r.file_paths.filter((p) => p.trim().length > 0).length,
            0,
          );
          if (job.status === "running") {
            nextFrame = {
              ...frame,
              candidates: mergedCands,
              isGenerating: true,
              error: null,
            };
          } else if (job.status === "done") {
            if (mergedCands.length === 1 && (job.expected_count <= 1 || totalJobFiles <= 1)) {
              const sole =
                srvFrame?.selected && srvFrame.selected.file_path === mergedCands[0]!.file_path
                  ? srvFrame.selected
                  : mergedCands[0]!;
              nextFrame = {
                ...frame,
                selected: sole,
                candidates: [],
                isGenerating: false,
                isExactVisualReuse: false,
                error: null,
              };
            } else if (mergedCands.length >= 1) {
              nextFrame = {
                ...frame,
                selected: null,
                candidates: mergedCands,
                isGenerating: false,
                error: null,
              };
            } else {
              nextFrame = {
                ...frame,
                candidates: [],
                isGenerating: false,
                error: job.error || null,
              };
            }
          } else if (job.status === "failed") {
            nextFrame = {
              ...frame,
              candidates: mergedCands,
              isGenerating: false,
              error:
                mergedCands.length === 0 ? job.error || tNow("api.failed") : frame.error ?? null,
            };
          } else {
            nextFrame = {
              ...frame,
              candidates: mergedCands,
              isGenerating: false,
            };
          }
        }
      }

      if (nextFrame !== frame && JSON.stringify(nextFrame) !== JSON.stringify(frame)) {
        nextScenes[idx] = isStart
          ? { ...scene, startFrame: nextFrame }
          : { ...scene, endFrame: nextFrame };
        scenesChanged = true;
      }

      syncSavedFrame(idx, isStart, nextFrame, srvFrame);
      continue;
    }

    const vid = scene.video;
    const srvVid = srvScene?.video;
    let nextVid = vid;

    if (vid.file_path) {
      if (vid.isRendering || vid.error) {
        nextVid = { ...vid, isRendering: false, error: null };
      }
    } else {
      let mergedCands = mergeUniqueMediaRefs(vid.candidates ?? [], srvVid?.candidates ?? [], deletedPaths);
      mergedCands = mergeUniqueMediaRefs(mergedCands, arrivedRefs, deletedPaths);
      if (srvVid?.candidates?.length) {
        mergedCands = alignMediaRefsWithServer(mergedCands, srvVid.candidates);
      }
      if (job.status === "done" && srvVid?.file_path && !deletedPaths.has(srvVid.file_path)) {
        nextVid = {
          ...vid,
          file_path: srvVid.file_path,
          muse_recipient: srvVid.muse_recipient,
          muse_name: srvVid.muse_name,
          lastRenderDuration: srvVid.lastRenderDuration ?? vid.lastRenderDuration,
          candidates: [],
          isRendering: false,
          error: null,
        };
      }

      if (!nextVid.file_path) {
        const totalJobFiles = job.results.reduce(
          (sum, r) => sum + r.file_paths.filter((p) => p.trim().length > 0).length,
          0,
        );
        if (job.status === "running") {
          nextVid = {
            ...vid,
            candidates: mergedCands,
            isRendering: true,
            error: null,
          };
        } else if (job.status === "done") {
          if (mergedCands.length === 1 && (job.expected_count <= 1 || totalJobFiles <= 1)) {
            const sole = mergedCands[0]!;
            nextVid = {
              ...vid,
              file_path: sole.file_path,
              muse_recipient: sole.muse_recipient,
              muse_name: sole.muse_name,
              candidates: [],
              isRendering: false,
              error: null,
              lastRenderDuration: vid.lastRenderDuration ?? scene.plan.durationSeconds,
            };
          } else if (mergedCands.length >= 1) {
            nextVid = {
              ...vid,
              file_path: null,
              candidates: mergedCands,
              isRendering: false,
              error: null,
            };
          } else {
            nextVid = {
              ...vid,
              file_path: null,
              candidates: [],
              isRendering: false,
              error: job.error || null,
            };
          }
        } else if (job.status === "failed") {
          nextVid = {
            ...vid,
            candidates: mergedCands,
            isRendering: false,
            error:
              mergedCands.length === 0 ? job.error || tNow("api.failed") : vid.error ?? null,
          };
        } else {
          nextVid = {
            ...vid,
            candidates: mergedCands,
            isRendering: false,
          };
        }
      }
    }

    if (nextVid !== vid && JSON.stringify(nextVid) !== JSON.stringify(vid)) {
      nextScenes[idx] = { ...scene, video: nextVid };
      scenesChanged = true;
    }
    syncSavedVideo(idx, nextVid, srvVid);
  }

  return {
    scenes: scenesChanged ? nextScenes : prevScenes,
    scenesChanged,
    nextSavedSnapshotObj: savedSnapshotChanged
      ? { ...lastSavedSnapshotObj, scenes: nextSavedScenes }
      : lastSavedSnapshotObj,
    savedSnapshotChanged,
  };
}

function mergeServerAddedResources(params: {
  prevScenes: CinemaFlowSceneState[];
  prevAssets?: CinemaFlowAssetState[];
  prevCharacters?: CinemaFlowCharacterState[];
  snapshotSent: CinemaFlowProjectState;
  serverState: CinemaFlowProjectState;
  deletedPaths: ReadonlySet<string>;
  lastSavedSnapshotObj: CinemaFlowProjectState;
}): {
  scenes: CinemaFlowSceneState[];
  assets: CinemaFlowAssetState[];
  characters: CinemaFlowCharacterState[];
  scenesChanged: boolean;
  assetsChanged: boolean;
  charactersChanged: boolean;
  nextSavedSnapshotObj: CinemaFlowProjectState;
  savedSnapshotChanged: boolean;
} {
  const {
    prevScenes,
    prevAssets,
    prevCharacters,
    snapshotSent,
    serverState,
    deletedPaths,
    lastSavedSnapshotObj,
  } = params;
  const count = Math.min(prevScenes.length, serverState.scenes.length);
  const nextScenes = prevScenes.map((s) => ({ ...s }));
  const nextSavedScenes = lastSavedSnapshotObj.scenes.map((s) => ({ ...s }));
  let scenesChanged = false;
  let savedSnapshotChanged = false;

  for (let i = 0; i < count; i++) {
    const localScene = nextScenes[i]!;
    const srvScene = serverState.scenes[i]!;
    const sentScene = snapshotSent.scenes[i];

    const mergeFrame = (isStart: boolean) => {
      const localFrame = isStart ? localScene.startFrame : localScene.endFrame;
      const srvFrame = isStart ? srvScene.startFrame : srvScene.endFrame;
      const sentFrame = sentScene ? (isStart ? sentScene.startFrame : sentScene.endFrame) : undefined;

      const srvSel = srvFrame.selected;
      const addedSelected =
        srvSel &&
        sentFrame?.selected?.file_path !== srvSel.file_path &&
        !deletedPaths.has(srvSel.file_path)
          ? srvSel
          : null;

      const sentCandPaths = new Set((sentFrame?.candidates ?? []).map((c) => c.file_path));
      const addedCands = srvFrame.candidates.filter(
        (c) => !sentCandPaths.has(c.file_path) && !deletedPaths.has(c.file_path),
      );

      if (!addedSelected && addedCands.length === 0) return;

      let nextFrame = localFrame;
      if (!localFrame.selected) {
        if (addedSelected) {
          nextFrame = {
            ...localFrame,
            selected: addedSelected,
            candidates: [],
            isGenerating: false,
            error: null,
            isExactVisualReuse: Boolean(srvFrame.isExactVisualReuse),
          };
        } else if (addedCands.length > 0) {
          nextFrame = {
            ...localFrame,
            candidates: mergeUniqueMediaRefs(localFrame.candidates, addedCands, deletedPaths),
            error: null,
          };
        }
      }

      if (nextFrame !== localFrame) {
        nextScenes[i] = isStart
          ? { ...nextScenes[i]!, startFrame: nextFrame }
          : { ...nextScenes[i]!, endFrame: nextFrame };
        scenesChanged = true;
      }

      const savedScene = nextSavedScenes[i];
      if (savedScene) {
        const savedBase = isStart ? savedScene.startFrame : savedScene.endFrame;
        const mergedSaved: CinemaFlowFrameState = {
          ...toPersistedFrame(srvFrame),
          prompt: savedBase.prompt,
          ...(isStart ? { isExactVisualReuse: Boolean(srvFrame.isExactVisualReuse) } : {}),
        };
        if (JSON.stringify(savedBase) !== JSON.stringify(mergedSaved)) {
          nextSavedScenes[i] = isStart
            ? { ...savedScene, startFrame: mergedSaved }
            : { ...savedScene, endFrame: mergedSaved };
          savedSnapshotChanged = true;
        }
      }
    };

    mergeFrame(true);
    mergeFrame(false);

    const localVid = localScene.video;
    const srvVid = srvScene.video;
    const sentVid = sentScene?.video;
    const addedVidPath =
      srvVid.file_path &&
      sentVid?.file_path !== srvVid.file_path &&
      !deletedPaths.has(srvVid.file_path)
        ? srvVid.file_path
        : null;
    const sentVidCandPaths = new Set((sentVid?.candidates ?? []).map((c) => c.file_path));
    const addedVidCands = (srvVid.candidates ?? []).filter(
      (c) => !sentVidCandPaths.has(c.file_path) && !deletedPaths.has(c.file_path),
    );

    if (addedVidPath || addedVidCands.length > 0) {
      let nextVid = localVid;
      if (!localVid.file_path || localVid.file_path === sentVid?.file_path) {
        if (addedVidPath) {
          nextVid = {
            ...localVid,
            file_path: addedVidPath,
            muse_recipient: srvVid.muse_recipient,
            muse_name: srvVid.muse_name,
            lastRenderDuration: srvVid.lastRenderDuration ?? localVid.lastRenderDuration,
            candidates: [],
            isRendering: false,
            error: null,
          };
        } else if (!localVid.file_path && addedVidCands.length > 0) {
          nextVid = {
            ...localVid,
            candidates: mergeUniqueMediaRefs(localVid.candidates ?? [], addedVidCands, deletedPaths),
            error: null,
          };
        }
      }

      if (nextVid !== localVid) {
        nextScenes[i] = { ...nextScenes[i]!, video: nextVid };
        scenesChanged = true;
      }

      const savedScene = nextSavedScenes[i];
      if (savedScene) {
        const mergedSavedVid: CinemaFlowVideoState = {
          ...toPersistedVideo(srvVid, savedScene.plan.videoPrompt),
          customVideoPrompt: savedScene.video.customVideoPrompt ?? savedScene.plan.videoPrompt,
        };
        if (JSON.stringify(savedScene.video) !== JSON.stringify(mergedSavedVid)) {
          nextSavedScenes[i] = { ...savedScene, video: mergedSavedVid };
          savedSnapshotChanged = true;
        }
      }
    }
  }

  const mergedAssets = prevAssets !== undefined
    ? mergeServerAddedAssets({
        prevAssets,
        sentAssets: snapshotSent.assets ?? [],
        serverAssets: serverState.assets ?? [],
        deletedPaths,
        lastSavedAssets: lastSavedSnapshotObj.assets ?? [],
      })
    : {
        assets: [],
        assetsChanged: false,
        nextSavedAssets: lastSavedSnapshotObj.assets ?? [],
        savedAssetsChanged: false,
      };
  const mergedChars = prevCharacters !== undefined
    ? mergeServerAddedCharacters({
        prevCharacters,
        sentCharacters: snapshotSent.characters ?? [],
        serverCharacters: serverState.characters ?? [],
        deletedPaths,
        lastSavedCharacters: lastSavedSnapshotObj.characters ?? [],
      })
    : {
        characters: [],
        charactersChanged: false,
        nextSavedCharacters: lastSavedSnapshotObj.characters ?? [],
        savedCharactersChanged: false,
      };

  const anySavedChanged =
    savedSnapshotChanged || mergedAssets.savedAssetsChanged || mergedChars.savedCharactersChanged;
  let nextSavedSnapshotObj = lastSavedSnapshotObj;
  if (anySavedChanged) {
    const legacyChar = mergedChars.savedCharactersChanged
      ? syncLegacyCharacterFields(
          mergedChars.nextSavedCharacters,
          lastSavedSnapshotObj.characterEdges ?? [],
        )
      : null;
    nextSavedSnapshotObj = {
      ...lastSavedSnapshotObj,
      ...(savedSnapshotChanged ? { scenes: nextSavedScenes } : {}),
      ...(mergedAssets.savedAssetsChanged ? { assets: mergedAssets.nextSavedAssets } : {}),
      ...(mergedChars.savedCharactersChanged
        ? {
            characters: mergedChars.nextSavedCharacters,
            characterPrompt: legacyChar!.characterPrompt,
            characterImages: legacyChar!.characterImages,
          }
        : {}),
    };
  }

  return {
    scenes: scenesChanged ? nextScenes : prevScenes,
    assets: mergedAssets.assets,
    characters: mergedChars.characters,
    scenesChanged,
    assetsChanged: mergedAssets.assetsChanged,
    charactersChanged: mergedChars.charactersChanged,
    nextSavedSnapshotObj,
    savedSnapshotChanged: anySavedChanged,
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

function normalizeImportedEdgeEndpoint(
  raw: unknown,
  assetIdMap?: Map<string, string>,
): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (assetIdMap) {
    const mapped = assetIdMap.get(trimmed) ?? assetIdMap.get(trimmed.toLowerCase());
    if (mapped) return mapped;
  }
  const match = /^(asset|start|end)_(\d+)$/i.exec(trimmed);
  if (match) {
    return `${match[1]!.toLowerCase()}_${match[2]!}`;
  }
  return trimmed;
}

function parseImportedStoryboardJson(
  rawText: string,
  fallbackTopic: string,
  defaultVideoDuration: number,
): { topic: string; storyboard: CinemaFlowStoryboard } {
  let cleaned = rawText.trim();
  const fenceMatch = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(cleaned);
  if (fenceMatch?.[1] !== undefined) {
    cleaned = fenceMatch[1].trim();
  }
  const parsed = JSON.parse(cleaned) as unknown;
  const obj =
    parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  const sbObj =
    obj?.storyboard && typeof obj.storyboard === "object" && !Array.isArray(obj.storyboard)
      ? (obj.storyboard as Record<string, unknown>)
      : null;

  let rawScenes: unknown[] = [];
  if (Array.isArray(parsed)) {
    rawScenes = parsed;
  } else if (obj && Array.isArray(obj.scenes)) {
    rawScenes = obj.scenes;
  } else if (sbObj && Array.isArray(sbObj.scenes)) {
    rawScenes = sbObj.scenes;
  }
  if (rawScenes.length === 0) {
    throw new Error("No valid scenes array found in JSON.");
  }

  const nextTopic =
    obj && typeof obj.topic === "string" && obj.topic.trim()
      ? obj.topic.trim()
      : sbObj && typeof sbObj.topic === "string" && sbObj.topic.trim()
        ? sbObj.topic.trim()
        : fallbackTopic;

  const rawAssets =
    obj && Array.isArray(obj.assets)
      ? obj.assets
      : sbObj && Array.isArray(sbObj.assets)
        ? sbObj.assets
        : undefined;
  const assetIdMap = new Map<string, string>();
  const assets: CinemaFlowAssetPlan[] | undefined = rawAssets
    ? rawAssets
        .filter(
          (entry): entry is Record<string, unknown> =>
            Boolean(entry && typeof entry === "object" && !Array.isArray(entry)),
        )
        .map((entry, idx) => {
          const normalizedId = `asset_${idx}`;
          if (typeof entry.id === "string" && entry.id.trim()) {
            const rawId = entry.id.trim();
            assetIdMap.set(rawId, normalizedId);
            assetIdMap.set(rawId.toLowerCase(), normalizedId);
          }
          return {
            id: normalizedId,
            nameVi:
              typeof entry.nameVi === "string" && entry.nameVi.trim()
                ? entry.nameVi.trim()
                : typeof entry.name === "string" && entry.name.trim()
                  ? entry.name.trim()
                  : `Tài sản ${idx + 1}`,
            kind: normalizeAssetKind(entry.kind),
            prompt: typeof entry.prompt === "string" ? entry.prompt : "",
            ...(typeof entry.usesCharacterRef === "boolean"
              ? { usesCharacterRef: entry.usesCharacterRef }
              : {}),
          };
        })
    : undefined;

  const plans: CinemaFlowScenePlan[] = rawScenes.map((rawItem, idx) => {
    const outer =
      rawItem && typeof rawItem === "object" && !Array.isArray(rawItem)
        ? (rawItem as Record<string, unknown>)
        : {};
    const item =
      outer.plan && typeof outer.plan === "object" && !Array.isArray(outer.plan)
        ? (outer.plan as Record<string, unknown>)
        : outer;
    const outerStart =
      outer.startFrame && typeof outer.startFrame === "object" && !Array.isArray(outer.startFrame)
        ? (outer.startFrame as Record<string, unknown>)
        : null;
    const outerEnd =
      outer.endFrame && typeof outer.endFrame === "object" && !Array.isArray(outer.endFrame)
        ? (outer.endFrame as Record<string, unknown>)
        : null;
    const outerVid =
      outer.video && typeof outer.video === "object" && !Array.isArray(outer.video)
        ? (outer.video as Record<string, unknown>)
        : null;

    const startP = String(
      item.startPrompt ??
        item.start_prompt ??
        item.imagePromptStart ??
        outerStart?.prompt ??
        item.prompt ??
        "",
    );
    const endP = String(
      item.endPrompt ??
        item.end_prompt ??
        item.imagePromptEnd ??
        outerEnd?.prompt ??
        startP,
    );
    const vidP = String(
      item.videoPrompt ??
        item.video_prompt ??
        item.video ??
        outerVid?.customVideoPrompt ??
        item.prompt ??
        "",
    );
    return {
      id:
        typeof item.id === "string" && item.id.trim()
          ? item.id.trim()
          : `S${String(idx + 1).padStart(2, "0")}`,
      nameVi:
        typeof item.nameVi === "string" && item.nameVi.trim()
          ? item.nameVi.trim()
          : typeof item.title === "string" && item.title.trim()
            ? item.title.trim()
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

  const rawImageEdges =
    obj && Array.isArray(obj.imageEdges)
      ? obj.imageEdges
      : sbObj && Array.isArray(sbObj.imageEdges)
        ? sbObj.imageEdges
        : undefined;
  const imageEdges: CinemaFlowEdge[] | undefined = rawImageEdges
    ? rawImageEdges
        .filter(
          (entry): entry is Record<string, unknown> =>
            Boolean(entry && typeof entry === "object" && !Array.isArray(entry)),
        )
        .map((entry, idx) => {
          const from = normalizeImportedEdgeEndpoint(entry.from, assetIdMap);
          const to = normalizeImportedEdgeEndpoint(entry.to);
          const id =
            typeof entry.id === "string" && entry.id.trim()
              ? entry.id.trim()
              : `e_${idx}_${from}_${to}`;
          return { id, from, to };
        })
    : undefined;

  const category =
    typeof obj?.category === "string" && obj.category.trim()
      ? obj.category.trim()
      : typeof sbObj?.category === "string" && sbObj.category.trim()
        ? sbObj.category.trim()
        : "creative";
  const dependencyExplanation =
    typeof obj?.dependencyExplanation === "string" && obj.dependencyExplanation.trim()
      ? obj.dependencyExplanation.trim()
      : typeof sbObj?.dependencyExplanation === "string" && sbObj.dependencyExplanation.trim()
        ? sbObj.dependencyExplanation.trim()
        : "Imported from JSON";

  return {
    topic: nextTopic,
    storyboard: {
      topic: nextTopic,
      category,
      totalDurationSeconds: plans.reduce((acc, p) => acc + p.durationSeconds, 0),
      ...(assets !== undefined ? { assets } : {}),
      scenes: plans,
      ...(imageEdges !== undefined ? { imageEdges } : {}),
      dependencyExplanation,
    },
  };
}

/** LLM-managed CinemaFlow Studio canvas with setup controls, Start/Stop manager, and download-only scene nodes. */
export function CinemaFlowLlmCanvas(props: {
  project: ToolProject;
  muses: Muse[];
  openaiAgents: OpenAIAgent[];
  inspectorOpen: boolean;
  onToggleInspector: () => void;
  onBack: () => void;
  onEditAgents: () => void;
  onProjectUpdated: (updated: ToolProject) => void;
  deskControls?: DeskCanvasProductionControls;
}) {
  const { project, muses, openaiAgents, inspectorOpen, onToggleInspector, onBack, onEditAgents } =
    props;
  const { t, lang } = useLang();
  const isIngredients = isIngredientsTool(project.tool_id);
  const isDesk = isDeskOrchestrated(project);

  const [manager, setManager] = useState(project.manager);
  const [controllerRecipient, setControllerRecipient] = useState(project.manager?.controller_recipient ?? "");
  useEffect(() => {
    setControllerRecipient(manager?.controller_recipient ?? "");
  }, [project.id, manager?.controller_recipient]);
  const [managerBusy, setManagerBusy] = useState(false);
  const deskRunning = props.deskControls?.status === "active";
  const managerRunning = deskRunning || manager?.status === "running";
  const managerRunningRef = useRef(managerRunning);
  managerRunningRef.current = managerRunning;
  useEffect(() => {
    setManager(project.manager);
  }, [project.manager]);

  const initialHydrated = useMemo(() => hydrateState(project.state, isIngredients), [project.id, isIngredients]);
  const initialTimeout = initialHydrated.managerTimeoutSeconds ?? DEFAULT_MANAGER_TIMEOUT_SECONDS;
  const initialQaPassScore = initialHydrated.qaPassScore ?? DEFAULT_QA_PASS_SCORE;

  const [topicInput, setTopicInput] = useState<string>(initialHydrated.topicInput);
  const [sceneCount, setSceneCount] = useState<number>(initialHydrated.sceneCount);
  const [aspectRatio, setAspectRatio] = useState<string>(initialHydrated.aspectRatio);
  const [genCountPerNode, setGenCountPerNode] = useState<number>(initialHydrated.genCountPerNode);
  const [videoAspectRatio, setVideoAspectRatio] = useState<string>(
    initialHydrated.videoAspectRatio ?? "9:16",
  );
  const [videoGenCountPerNode, setVideoGenCountPerNode] = useState<number>(
    initialHydrated.videoGenCountPerNode ?? 1,
  );
  const [defaultVideoDuration, setDefaultVideoDuration] = useState<number>(
    initialHydrated.defaultVideoDuration,
  );
  const [managerTimeoutSeconds, setManagerTimeoutSeconds] = useState<number>(initialTimeout);
  const [timeoutDraft, setTimeoutDraft] = useState<string>(String(initialTimeout));
  const [qaPassScore, setQaPassScore] = useState<number>(initialQaPassScore);
  const [qaPassScoreDraft, setQaPassScoreDraft] = useState<string>(String(initialQaPassScore));
  const [imageAgentId, setImageAgentId] = useState<string | null | undefined>(
    initialHydrated.imageAgentId,
  );
  const [deskQualityTier, setDeskQualityTier] = useState<CinemaFlowProjectState["deskQualityTier"]>(
    initialHydrated.deskQualityTier,
  );
  const [deskQaMode, setDeskQaMode] = useState<CinemaFlowProjectState["deskQaMode"]>(
    initialHydrated.deskQaMode,
  );
  const [characters, setCharacters] = useState<CinemaFlowCharacterState[]>(
    initialHydrated.characters ?? [],
  );
  const [characterEdges, setCharacterEdges] = useState<CinemaFlowEdge[]>(
    initialHydrated.characterEdges ?? [],
  );
  const [assets, setAssets] = useState<CinemaFlowAssetState[]>(initialHydrated.assets ?? []);
  const [storyboard, setStoryboard] = useState<CinemaFlowStoryboard | null>(
    initialHydrated.storyboard,
  );
  const [scenes, setScenes] = useState<CinemaFlowSceneState[]>(initialHydrated.scenes);
  const [nodePositions, setNodePositions] = useState<Record<string, CinemaFlowNodePosition>>(
    initialHydrated.nodePositions,
  );
  const [imageEdges, setImageEdges] = useState<CinemaFlowEdge[]>(
    initialHydrated.imageEdges ?? [],
  );
  const [videoEdges, setVideoEdges] = useState<CinemaFlowEdge[]>(
    initialHydrated.videoEdges ?? [],
  );
  const [releaseNode, setReleaseNode] = useState<CinemaFlowReleaseState | null>(
    initialHydrated.release ?? null,
  );
  const releaseNodeRef = useRef<CinemaFlowReleaseState | null>(releaseNode);
  releaseNodeRef.current = releaseNode;
  const [timelinePreviewNode, setTimelinePreviewNode] =
    useState<CinemaFlowTimelinePreviewState | null>(initialHydrated.timelinePreview ?? null);
  const timelinePreviewNodeRef = useRef<CinemaFlowTimelinePreviewState | null>(timelinePreviewNode);
  timelinePreviewNodeRef.current = timelinePreviewNode;
  const [isDownloadingReleaseZip, setIsDownloadingReleaseZip] = useState(false);
  const [showCalendarModal, setShowCalendarModal] = useState(false);
  const [isRefreshingDeliveryNodes, setIsRefreshingDeliveryNodes] = useState(false);
  const [deliveryRefreshError, setDeliveryRefreshError] = useState<string | null>(null);
  const [timelineRefreshSignal, setTimelineRefreshSignal] = useState(0);

  const [isPlanning, setIsPlanning] = useState(false);
  const [planningProgress, setPlanningProgress] = useState<{ chars: number; phase?: string } | null>(
    null,
  );
  const [planningError, setPlanningError] = useState<string | null>(null);
  const [jsonStatus, setJsonStatus] = useState<{ type: "ok" | "err"; text: string } | null>(null);
  const [uploadingCharId, setUploadingCharId] = useState<string | null>(null);
  const [charGeneratingMap, setCharGeneratingMap] = useState<Record<string, boolean>>({});
  const [kocPickerCharId, setKocPickerCharId] = useState<string | null>(null);
  const [frameTotalMap, setFrameTotalMap] = useState<Record<string, number>>({});
  const [frameCompletedMap, setFrameCompletedMap] = useState<Record<string, number>>({});
  const [videoTotalMap, setVideoTotalMap] = useState<Record<string, number>>({});
  const [videoCompletedMap, setVideoCompletedMap] = useState<Record<string, number>>({});
  const deletedCandidateIdsRef = useRef<Set<string>>(new Set());
  const deletedCandidatePathsRef = useRef<Set<string>>(new Set());

  const [saveStatus, setSaveStatus] = useState<"saved" | "saving" | "dirty" | "error">("saved");
  const saveStatusRef = useRef<"saved" | "saving" | "dirty" | "error">(saveStatus);
  saveStatusRef.current = saveStatus;
  const initialSavedSnapshot = useMemo(
    () =>
      buildPersistableSnapshot({
        topicInput: initialHydrated.topicInput,
        sceneCount: initialHydrated.sceneCount,
        aspectRatio: initialHydrated.aspectRatio,
        genCountPerNode: initialHydrated.genCountPerNode,
        videoAspectRatio: initialHydrated.videoAspectRatio,
        videoGenCountPerNode: initialHydrated.videoGenCountPerNode,
        defaultVideoDuration: initialHydrated.defaultVideoDuration,
        managerTimeoutSeconds: initialHydrated.managerTimeoutSeconds,
        qaPassScore: initialHydrated.qaPassScore,
        deskQualityTier: initialHydrated.deskQualityTier,
        deskQaMode: initialHydrated.deskQaMode,
        imageAgentId: initialHydrated.imageAgentId,
        characterPrompt: initialHydrated.characterPrompt,
        characterImages: initialHydrated.characterImages,
        characters: initialHydrated.characters ?? [],
        characterEdges: initialHydrated.characterEdges ?? [],
        assets: initialHydrated.assets ?? [],
        storyboard: initialHydrated.storyboard,
        scenes: initialHydrated.scenes,
        nodePositions: initialHydrated.nodePositions,
        imageEdges: initialHydrated.imageEdges ?? [],
        videoEdges: initialHydrated.videoEdges ?? [],
        release: initialHydrated.release ?? null,
      }),
    [initialHydrated],
  );
  const hydratedProjectIdRef = useRef<string>(project.id);
  const projectUpdatedAtRef = useRef<string | undefined>(project.updated_at || undefined);
  const stateRevisionRef = useRef<number | undefined>(project.state_revision);
  const saveQueueRef = useRef<Promise<void>>(Promise.resolve());
  const lastSavedSnapshotObjRef = useRef<CinemaFlowProjectState>(initialSavedSnapshot);
  const lastSavedSnapshotRef = useRef<string>(JSON.stringify(initialSavedSnapshot));

  const syncProjectCursor = useCallback(
    (updatedAt?: string, stateRevision?: number) => {
      if (typeof stateRevision === "number" && Number.isFinite(stateRevision)) {
        if (stateRevisionRef.current === undefined || stateRevision >= stateRevisionRef.current) {
          stateRevisionRef.current = stateRevision;
          if (updatedAt) projectUpdatedAtRef.current = updatedAt;
        }
        return;
      }
      if (updatedAt) {
        projectUpdatedAtRef.current = updatedAt;
      }
    },
    [],
  );

  const scenesRef = useRef<CinemaFlowSceneState[]>(scenes);
  scenesRef.current = scenes;
  const assetsRef = useRef<CinemaFlowAssetState[]>(assets);
  assetsRef.current = assets;
  const charactersRef = useRef<CinemaFlowCharacterState[]>(characters);
  charactersRef.current = characters;
  const characterEdgesRef = useRef<CinemaFlowEdge[]>(characterEdges);
  characterEdgesRef.current = characterEdges;
  const imageEdgesRef = useRef<CinemaFlowEdge[]>(imageEdges);
  imageEdgesRef.current = imageEdges;
  const nodePositionsRef = useRef<Record<string, CinemaFlowNodePosition>>(nodePositions);
  nodePositionsRef.current = nodePositions;
  const isMountedRef = useRef(true);
  const activeProjectIdRef = useRef(project.id);
  activeProjectIdRef.current = project.id;

  const planningAbortRef = useRef<AbortController | null>(null);
  const trackedJobIdsRef = useRef<Set<string>>(new Set());
  const [hasTrackedJobs, setHasTrackedJobs] = useState(false);
  const processedTerminalJobIdsRef = useRef<Set<string>>(new Set());

  const syncTrackedJobs = useCallback(() => {
    setHasTrackedJobs(trackedJobIdsRef.current.size > 0);
  }, []);

  const cleanupLocalListeners = useCallback((opts?: { keepPlanning?: boolean }) => {
    if (!opts?.keepPlanning && planningAbortRef.current) {
      planningAbortRef.current.abort();
      planningAbortRef.current = null;
    }
    if (!opts?.keepPlanning) {
      setIsPlanning(false);
      setPlanningProgress(null);
    }
    trackedJobIdsRef.current.clear();
    setHasTrackedJobs(false);
  }, []);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      cleanupLocalListeners();
    };
  }, [cleanupLocalListeners]);

  const [transform, setTransform] = useState<{ x: number; y: number; zoom: number }>({
    x: 32,
    y: 28,
    zoom: 0.72,
  });
  const containerRef = useRef<HTMLDivElement | null>(null);
  const centeredProjectIdRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (hydratedProjectIdRef.current !== project.id) return;
    if (centeredProjectIdRef.current === project.id) return;

    let rafId: number | null = null;
    const tryFitOnOpen = () => {
      const container = containerRef.current;
      if (!container || container.clientWidth <= 0 || container.clientHeight <= 0) {
        rafId = window.requestAnimationFrame(tryFitOnOpen);
        return;
      }
      const numCols = Math.max(scenesRef.current.length, 1);
      const totalContentWidth =
        CARD_WIDTH * 2 + COL_GAP * 2 + numCols * CARD_WIDTH + (numCols - 1) * COL_GAP + 140;
      const totalContentHeight =
        scenesRef.current.length > 0 ? (isIngredients ? 2320 : 2860) : 1080;
      const nextTransform = computeFitViewTransform({
        containerWidth: container.clientWidth,
        containerHeight: container.clientHeight,
        nodePositions,
        nodeSizes: measureCanvasNodeSizes(container),
        fallbackWidth: totalContentWidth,
        fallbackHeight: totalContentHeight,
        defaultCardWidth: CARD_WIDTH,
        timelineCardWidth: TIMELINE_CARD_WIDTH,
        rootWidth: ROOT_WIDTH,
      });
      centeredProjectIdRef.current = project.id;
      setTransform(nextTransform);
    };
    rafId = window.requestAnimationFrame(tryFitOnOpen);
    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
    };
  }, [project.id, nodePositions, sceneCount, isIngredients]);
  const isPanningRef = useRef(false);
  const panStartRef = useRef({ clientX: 0, clientY: 0, startX: 32, startY: 28 });
  const activeDragNodeRef = useRef<{
    nodeKey: string;
    startClientX: number;
    startClientY: number;
    startNodeX: number;
    startNodeY: number;
  } | null>(null);

  const [showKnowledgeModal, setShowKnowledgeModal] = useState(false);
  const [showSampleModal, setShowSampleModal] = useState(false);
  const [copiedSample, setCopiedSample] = useState(false);
  const [previewMedia, setPreviewMedia] = useState<CanvasPreviewMedia | null>(null);
  const previewImages = useMemo(
    () => canvasPreviewImages(characters, scenes, assets, { isIngredients }),
    [characters, scenes, assets, isIngredients],
  );
  const previewVideos = useMemo(() => canvasPreviewVideos(scenes), [scenes]);
  const candidatePreviewImages = useMemo(
    () => [
      ...canvasAssetCandidatePreviews(assets),
      ...canvasFrameCandidatePreviews(scenes, { isIngredients }),
    ],
    [scenes, assets, isIngredients],
  );
  const candidatePreviewVideos = useMemo(() => canvasVideoCandidatePreviews(scenes), [scenes]);
  const uploadNodeInput = useRef<HTMLInputElement>(null);
  const uploadNodeTarget = useRef<string | null>(null);
  const [approvingNode, setApprovingNode] = useState<string | null>(null);
  const [candidateModal, setCandidateModal] = useState<
    | {
        kind: "frame";
        sceneIndex: number;
        frameType: "start" | "end";
        candidateIndex: number;
        candidate: CinemaFlowMediaRef;
      }
    | {
        kind: "video";
        sceneIndex: number;
        candidateIndex: number;
        candidate: CinemaFlowMediaRef;
      }
    | {
        kind: "asset";
        assetIndex: number;
        candidateIndex: number;
        candidate: CinemaFlowMediaRef;
      }
    | null
  >(null);

  const imageCandidate = candidateModal && candidateModal.kind !== "video" ? candidateModal : null;
  const currentCandidateImage = imageCandidate
    ? candidatePreviewImages.find(item => item.title === candidateImageTitle(imageCandidate) && item.candidate.id === imageCandidate.candidate.id)
    : undefined;
  const activePreview = candidateModal?.kind === "video"
    ? {
        file_path: candidateModal.candidate.file_path,
        type: "video" as const,
        nodeKey: `video_${candidateModal.sceneIndex}`,
        nodeLabel: `${scenes[candidateModal.sceneIndex]?.plan.id ?? `S${String(candidateModal.sceneIndex + 1).padStart(2, "0")}`}_VIDEO`,
        title: t("cf.vidCandidateModalTitle", {index: candidateModal.candidateIndex + 1}),
        museName: candidateModal.candidate.muse_name,
        isCandidate: true,
      }
    : currentCandidateImage ?? previewMedia;
  const previewObjective = activePreview
    ? canvasPreviewObjective(activePreview, scenes, assets, characters)
    : null;
  const imageGallery = activePreview?.type === "image"
    ? previewImageGallery(previewImages, activePreview, { wrap: !isIngredients })
    : null;
  const videoGallery = activePreview?.type === "video" ? previewVideoGallery(previewVideos, activePreview) : null;
  const activeGallery = imageGallery ?? videoGallery;
  const unapprovedImageNodeKey = getUnapprovedImageNodeKey(activePreview, scenes, assets);
  const previousFramePreview = useMemo(
    () => getPreviousFrameNodePreview(activePreview, scenes, imageEdges, { isIngredients }),
    [activePreview, scenes, imageEdges, isIngredients],
  );
  const [previousNodeOpen, setPreviousNodeOpen] = useState(false);
  const isPreviewModalOpen = Boolean(activePreview);
  useEffect(() => {
    if (!isPreviewModalOpen) setPreviousNodeOpen(false);
  }, [isPreviewModalOpen]);
  const activePreviewNodeKeyRef = useRef<string | null>(null);
  activePreviewNodeKeyRef.current = activePreview?.nodeKey ?? null;

  const activeImageAgents = useMemo(
    () => openaiAgents.filter((a) => isImageAgent(a) && !a.archived_at),
    [openaiAgents],
  );
  const stateImageAgentId =
    typeof (project.state as CinemaFlowProjectState | null)?.imageAgentId === "string"
      ? String((project.state as CinemaFlowProjectState).imageAgentId)
      : "";
  const defaultImageAgentId = useMemo(
    () =>
      stateImageAgentId && activeImageAgents.some((a) => a.id === stateImageAgentId)
        ? stateImageAgentId
        : activeImageAgents[0]?.id ?? "",
    [activeImageAgents, stateImageAgentId],
  );
  const [selectedLlmImageAgentId, setSelectedLlmImageAgentId] = useState<string>(defaultImageAgentId);
  useEffect(() => {
    setSelectedLlmImageAgentId((cur) =>
      cur && activeImageAgents.some((a) => a.id === cur) ? cur : defaultImageAgentId,
    );
  }, [activeImageAgents, defaultImageAgentId]);
  const [llmImageBusy, setLlmImageBusy] = useState(false);

  const handleGenerateCharacterImages = async (charId: string) => {
    const targetChar = charactersRef.current.find((c) => c.id === charId);
    const prompt = targetChar?.prompt.trim() ?? "";
    if (
      !targetChar ||
      !prompt ||
      charGeneratingMap[charId] ||
      uploadingCharId === charId ||
      managerRunning ||
      imageCount <= 0
    ) {
      return;
    }
    const targetProjectId = project.id;
    setCharGeneratingMap((prev) => ({ ...prev, [charId]: true }));
    try {
      const res = await generateToolMediaStream(targetProjectId, {
        kind: "image",
        prompt,
        aspect_ratio: aspectRatio,
        count: imageCount,
      });
      if (!isMountedRef.current || activeProjectIdRef.current !== targetProjectId) return;
      if (res.error) {
        toast(t("common.errorPrefix", { err: res.error }));
        return;
      }
      if (Array.isArray(res.items) && res.items.length > 0) {
        const now = Date.now();
        const newRefs: CinemaFlowMediaRef[] = res.items.map((item, idx) => ({
          id: `char_gen_${now}_${idx}`,
          file_path: item.file_path,
          muse_name: item.muse_name ?? res.muse_name ?? "Muse",
          muse_recipient: item.muse_recipient ?? res.muse_recipient,
          created_at: new Date().toISOString(),
        }));
        setCharacters((prev) =>
          prev.map((c) => {
            if (c.id !== charId) return c;
            const seen = new Set(c.images.map((img) => img.file_path));
            const merged = [...c.images];
            for (const nr of newRefs) {
              if (!seen.has(nr.file_path)) {
                seen.add(nr.file_path);
                merged.push(nr);
              }
            }
            return { ...c, images: merged };
          }),
        );
      }
    } finally {
      if (isMountedRef.current) {
        setCharGeneratingMap((prev) => {
          const next = { ...prev };
          delete next[charId];
          return next;
        });
      }
    }
  };

  const handleGenerateLlmImageForNode = async (nodeKey: string) => {
    if (llmImageBusy) return;
    const agentId = selectedLlmImageAgentId || defaultImageAgentId;
    if (!agentId) {
      toast(t("cf.callLlmImageNoAgent"));
      return;
    }
    if (isCharacterNodeKey(nodeKey)) {
      const normalizedId = normalizeCharacterNodeKey(nodeKey);
      const targetChar =
        charactersRef.current.find((c) => c.id === nodeKey) ??
        charactersRef.current.find((c) => c.id === normalizedId);
      const prompt = targetChar?.prompt.trim() ?? "";
      if (!targetChar || !prompt || managerRunning || uploadingCharId === targetChar.id) return;
      const targetProjectId = project.id;
      setLlmImageBusy(true);
      try {
        const snapshot = persistableSnapshotRef.current;
        const snapshotJson = JSON.stringify(snapshot);
        if (snapshotJson !== lastSavedSnapshotRef.current) {
          const saved = await saveSnapshotNow(snapshot, snapshotJson);
          if (!isMountedRef.current || activeProjectIdRef.current !== targetProjectId) return;
          if (!saved.project) {
            if (saved.error) toast(t("common.errorPrefix", { err: saved.error }));
            return;
          }
        }
        const res = await generateNodeLlmImage(targetProjectId, {
          node_key: targetChar.id,
          agent_id: agentId,
          prompt,
        });
        if (!isMountedRef.current || activeProjectIdRef.current !== targetProjectId) return;
        if (res.error) {
          toast(t("common.errorPrefix", { err: res.error }));
          return;
        }
        syncProjectCursor(res.updated_at, res.state_revision);
        let nextImages: CinemaFlowMediaRef[] | null = null;
        if (Array.isArray(res.candidates)) {
          nextImages = res.candidates;
        } else if (res.project?.state) {
          const srv = hydrateState(res.project.state, isIngredients);
          const srvChar =
            srv.characters?.find((c) => c.id === targetChar.id) ??
            srv.characters?.find((c) => c.id === normalizedId);
          nextImages = srvChar ? srvChar.images : srv.characterImages;
        } else if (res.candidate) {
          nextImages = appendCandidateToNode(targetChar.images, res.candidate);
        }
        if (!nextImages) {
          toast(t("api.failed"));
          return;
        }
        const updatedChars = charactersRef.current.map((c) =>
          c.id === targetChar.id ? { ...c, prompt, images: nextImages } : c,
        );
        charactersRef.current = updatedChars;
        setCharacters(updatedChars);
        const legacy = syncLegacyCharacterFields(updatedChars, characterEdgesRef.current);
        const saved = {
          ...lastSavedSnapshotObjRef.current,
          characterPrompt: legacy.characterPrompt,
          characterImages: legacy.characterImages,
          characters: updatedChars,
        };
        lastSavedSnapshotObjRef.current = saved;
        lastSavedSnapshotRef.current = JSON.stringify(saved);
        if (res.project) onProjectUpdatedRef.current(res.project);
        toast(t("cf.callLlmImageSuccess"));
      } finally {
        if (isMountedRef.current) setLlmImageBusy(false);
      }
      return;
    }
    const match = /^(asset|start|end)_(\d+)$/.exec(nodeKey);
    if (!match) return;
    const nodeKind = match[1] as "asset" | "start" | "end";
    const index = Number(match[2]);
    const localNodePrompt =
      nodeKind === "asset"
        ? (assetsRef.current[index]?.prompt?.trim() ?? "")
        : (scenesRef.current[index]?.[nodeKind === "start" ? "startFrame" : "endFrame"]?.prompt?.trim() ?? "");

    const charRefs = resolveCharacterRefPathsForTarget(
      charactersRef.current,
      characterEdgesRef.current,
      nodeKey,
      assetsRef.current,
    );
    const edgeRefs: string[] = [];
    if (nodeKind !== "asset") {
      for (const edge of imageEdgesRef.current) {
        if (edge.to !== nodeKey) continue;
        const assetMatch = parseAssetNodeKey(edge.from);
        if (assetMatch) {
          const ap = resolveAssetImagePath(assetsRef.current[assetMatch.index]);
          if (ap && !edgeRefs.includes(ap)) edgeRefs.push(ap);
          continue;
        }
        const frameMatch = parseFrameNodeKey(edge.from);
        if (frameMatch) {
          const srcScene = scenesRef.current[frameMatch.index];
          const srcFrame =
            frameMatch.type === "start" ? srcScene?.startFrame : srcScene?.endFrame;
          const fp = srcFrame?.selected?.file_path?.trim();
          if (fp && !edgeRefs.includes(fp)) edgeRefs.push(fp);
        }
      }
    }
    const combinedRefs = Array.from(new Set([...charRefs, ...edgeRefs].filter(Boolean)));
    const selectedAgent = activeImageAgents.find((a) => a.id === agentId);
    const agentLimit = selectedAgent?.image_config?.max_input_images ?? MAX_IMAGE_REF_PATHS;
    const refCheck = validateReferenceLimit(combinedRefs, Math.max(1, agentLimit));
    if (!refCheck.ok) {
      toast(refCheck.message);
      return;
    }
    const targetProjectId = project.id;

    setLlmImageBusy(true);
    try {
      const snapshot = persistableSnapshotRef.current;
      const snapshotJson = JSON.stringify(snapshot);
      if (snapshotJson !== lastSavedSnapshotRef.current) {
        const saved = await saveSnapshotNow(snapshot, snapshotJson);
        if (!isMountedRef.current || activeProjectIdRef.current !== targetProjectId) return;
        if (!saved.project) {
          if (saved.error) toast(t("common.errorPrefix", { err: saved.error }));
          return;
        }
      }
      const res = await generateNodeLlmImage(targetProjectId, {
        node_key: nodeKey,
        agent_id: agentId,
        ...(localNodePrompt ? { prompt: localNodePrompt } : {}),
      });
      if (!isMountedRef.current || activeProjectIdRef.current !== targetProjectId) return;
      if (res.error) {
        toast(t("common.errorPrefix", { err: res.error }));
        return;
      }

      syncProjectCursor(res.updated_at, res.state_revision);

      const frameKey = nodeKind === "start" ? "startFrame" : "endFrame";
      const currentCandidates =
        nodeKind === "asset"
          ? (assetsRef.current[index]?.candidates ?? [])
          : (scenesRef.current[index]?.[frameKey]?.candidates ?? []);
      let nextCandidates: CinemaFlowMediaRef[] | null = null;
      if (Array.isArray(res.candidates)) {
        nextCandidates = res.candidates;
      } else {
        let newCandidate: CinemaFlowMediaRef | null = res.candidate;
        if (!newCandidate && res.project?.state) {
          const serverState = hydrateState(res.project.state, isIngredients);
          const serverCandidates =
            nodeKind === "asset"
              ? (serverState.assets?.[index]?.candidates ?? [])
              : (serverState.scenes[index]?.[frameKey]?.candidates ?? []);
          const added = serverCandidates.filter(
            (sc) => !currentCandidates.some((cc) => cc.id === sc.id),
          );
          newCandidate = added[added.length - 1] ?? serverCandidates[serverCandidates.length - 1] ?? null;
        }
        if (newCandidate) {
          nextCandidates = appendCandidateToNode(currentCandidates, newCandidate);
        }
      }

      let targetCandidateIndex = -1;
      let targetCandidate: CinemaFlowMediaRef | null = null;
      if (nextCandidates) {
        const authoritativeCandidates = nextCandidates;
        if (res.candidate) {
          const matchedIdx = authoritativeCandidates.findIndex((c) => c.id === res.candidate?.id);
          targetCandidateIndex = matchedIdx >= 0 ? matchedIdx : authoritativeCandidates.length - 1;
        } else {
          targetCandidateIndex = authoritativeCandidates.length - 1;
        }
        targetCandidate = authoritativeCandidates[targetCandidateIndex] ?? res.candidate ?? null;

        if (nodeKind === "asset") {
          const nextAssets = assetsRef.current.map((a, idx) =>
            idx === index ? { ...a, candidates: authoritativeCandidates, error: null } : a,
          );
          assetsRef.current = nextAssets;
          setAssets(nextAssets);

          const prevSaved = lastSavedSnapshotObjRef.current;
          const nextSaved: CinemaFlowProjectState = {
            ...prevSaved,
            assets: (prevSaved.assets ?? []).map((a, idx) =>
              idx === index ? { ...a, candidates: authoritativeCandidates } : a,
            ),
          };
          const nextSavedJson = JSON.stringify(nextSaved);
          lastSavedSnapshotObjRef.current = nextSaved;
          lastSavedSnapshotRef.current = nextSavedJson;

          const nextLiveSnap = buildPersistableSnapshot({
            ...persistableSnapshotRef.current,
            assets: nextAssets,
          });
          if (JSON.stringify(nextLiveSnap) === nextSavedJson) {
            setSaveStatus("saved");
          }
        } else {
          const nextScenes = scenesRef.current.map((s, idx) =>
            idx === index
              ? {
                  ...s,
                  [frameKey]: {
                    ...s[frameKey],
                    candidates: authoritativeCandidates,
                    error: null,
                  },
                }
              : s,
          );
          scenesRef.current = nextScenes;
          setScenes(nextScenes);

          const prevSaved = lastSavedSnapshotObjRef.current;
          const nextSaved: CinemaFlowProjectState = {
            ...prevSaved,
            scenes: prevSaved.scenes.map((s, idx) =>
              idx === index
                ? {
                    ...s,
                    [frameKey]: {
                      ...s[frameKey],
                      candidates: authoritativeCandidates,
                    },
                  }
                : s,
            ),
          };
          const nextSavedJson = JSON.stringify(nextSaved);
          lastSavedSnapshotObjRef.current = nextSaved;
          lastSavedSnapshotRef.current = nextSavedJson;

          const nextLiveSnap = buildPersistableSnapshot({
            ...persistableSnapshotRef.current,
            scenes: nextScenes,
          });
          if (JSON.stringify(nextLiveSnap) === nextSavedJson) {
            setSaveStatus("saved");
          }
        }
      }

      if (res.project) {
        onProjectUpdatedRef.current(res.project);
      }
      if (
        targetCandidate &&
        targetCandidateIndex >= 0 &&
        activePreviewNodeKeyRef.current === nodeKey
      ) {
        if (nodeKind === "asset") {
          setCandidateModal({
            kind: "asset",
            assetIndex: index,
            candidateIndex: targetCandidateIndex,
            candidate: targetCandidate,
          });
        } else {
          setCandidateModal({
            kind: "frame",
            sceneIndex: index,
            frameType: nodeKind,
            candidateIndex: targetCandidateIndex,
            candidate: targetCandidate,
          });
        }
        setPreviewMedia(null);
      }
      toast(t("cf.callLlmImageSuccess"));
    } finally {
      if (isMountedRef.current) setLlmImageBusy(false);
    }
  };

  const closePreview = () => {
    setCandidateModal(null);
    setPreviewMedia(null);
  };
  const navigatePreview = (media: CanvasPreviewMedia) => {
    const candidate = media.isCandidate
      ? (media.type === "video" ? candidatePreviewVideos : candidatePreviewImages).find(
          (item) => item.nodeKey === media.nodeKey && item.file_path === media.file_path,
        )
      : undefined;
    setCandidateModal(candidate ?? null);
    setPreviewMedia(candidate ? null : media);
  };


  const charFileInputRef = useRef<HTMLInputElement | null>(null);
  const charUploadTargetRef = useRef<string | null>(null);
  const jsonImportInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (hydratedProjectIdRef.current === project.id) return;
    hydratedProjectIdRef.current = project.id;
    setCandidateModal(null);
    setPreviewMedia(null);
    projectUpdatedAtRef.current = project.updated_at || undefined;
    stateRevisionRef.current = project.state_revision;
    saveQueueRef.current = Promise.resolve();
    cleanupLocalListeners();
    processedTerminalJobIdsRef.current.clear();
    deletedCandidateIdsRef.current.clear();
    deletedCandidatePathsRef.current.clear();
    setFrameTotalMap({});
    setFrameCompletedMap({});
    setVideoTotalMap({});
    setVideoCompletedMap({});
    setPlanningError(null);
    setJsonStatus(null);
    setShowSampleModal(false);
    setCopiedSample(false);
    const next = hydrateState(project.state, isIngredients);
    const nextTimeout = next.managerTimeoutSeconds ?? DEFAULT_MANAGER_TIMEOUT_SECONDS;
    setTopicInput(next.topicInput);
    setSceneCount(next.sceneCount);
    setAspectRatio(next.aspectRatio);
    setGenCountPerNode(next.genCountPerNode);
    setVideoAspectRatio(next.videoAspectRatio ?? "9:16");
    setVideoGenCountPerNode(next.videoGenCountPerNode ?? 1);
    setDefaultVideoDuration(next.defaultVideoDuration);
    setManagerTimeoutSeconds(nextTimeout);
    setTimeoutDraft(String(nextTimeout));
    setImageAgentId(next.imageAgentId);
    setDeskQualityTier(next.deskQualityTier);
    setDeskQaMode(next.deskQaMode);
    setCharacters(next.characters ?? []);
    setCharacterEdges(next.characterEdges ?? []);
    const activeTargets = new Set(
      project.manager?.status === "running" ? project.manager.active_targets ?? [] : [],
    );
    const nextAssets = (next.assets ?? []).map((asset, idx) =>
      !asset.selected && activeTargets.has(`asset_${idx}`)
        ? { ...asset, isGenerating: true }
        : asset,
    );
    const nextScenes = next.scenes.map((scene, idx) => ({
      ...scene,
      startFrame:
        !scene.startFrame.selected && activeTargets.has(`${idx}:startFrame`)
          ? { ...scene.startFrame, isGenerating: true }
          : scene.startFrame,
      endFrame:
        !scene.endFrame.selected && activeTargets.has(`${idx}:endFrame`)
          ? { ...scene.endFrame, isGenerating: true }
          : scene.endFrame,
      video:
        !scene.video.file_path && activeTargets.has(`${idx}:video`)
          ? { ...scene.video, isRendering: true }
          : scene.video,
    }));
    assetsRef.current = nextAssets;
    setAssets(nextAssets);
    setStoryboard(next.storyboard);
    scenesRef.current = nextScenes;
    setScenes(nextScenes);
    nodePositionsRef.current = next.nodePositions;
    setNodePositions(next.nodePositions);
    setImageEdges(next.imageEdges ?? []);
    setVideoEdges(next.videoEdges ?? []);
    setReleaseNode(next.release ?? null);
    setTimelinePreviewNode(next.timelinePreview ?? null);
    const snap = buildPersistableSnapshot({ ...next, assets: nextAssets, scenes: nextScenes });
    lastSavedSnapshotObjRef.current = snap;
    lastSavedSnapshotRef.current = JSON.stringify(snap);
    setSaveStatus("saved");
  }, [cleanupLocalListeners, project.id, project.manager, project.state, project.state_revision, project.updated_at]);

  useEffect(() => {
    if (hydratedProjectIdRef.current !== project.id) return;
    const isExternalBump =
      typeof project.state_revision === "number" &&
      (stateRevisionRef.current === undefined || project.state_revision > stateRevisionRef.current);
    syncProjectCursor(project.updated_at, project.state_revision);
    const st = project.state as Partial<CinemaFlowProjectState> | null;
    if (st && typeof st === "object") {
      if ("imageAgentId" in st) {
        const nextId =
          typeof st.imageAgentId === "string"
            ? st.imageAgentId
            : st.imageAgentId === null
              ? null
              : undefined;
        setImageAgentId(nextId);
        const prevSaved = lastSavedSnapshotObjRef.current;
        const nextSaved: CinemaFlowProjectState =
          nextId !== undefined ? { ...prevSaved, imageAgentId: nextId } : prevSaved;
        lastSavedSnapshotObjRef.current = nextSaved;
        lastSavedSnapshotRef.current = JSON.stringify(nextSaved);
      }
      if (!isExternalBump) return;
      if (typeof st.managerTimeoutSeconds === "number" && Number.isFinite(st.managerTimeoutSeconds)) {
        const clamped = clampManagerTimeout(
          st.managerTimeoutSeconds,
          DEFAULT_MANAGER_TIMEOUT_SECONDS,
        );
        setManagerTimeoutSeconds(clamped);
        setTimeoutDraft(String(clamped));
      }
      if (typeof st.qaPassScore === "number" && Number.isFinite(st.qaPassScore)) {
        const clampedQa = clampQaPassScore(st.qaPassScore, DEFAULT_QA_PASS_SCORE);
        setQaPassScore(clampedQa);
        setQaPassScoreDraft(String(clampedQa));
      }
      if ("deskQualityTier" in st) {
        const nextTier =
          st.deskQualityTier === "fast" ||
          st.deskQualityTier === "balanced" ||
          st.deskQualityTier === "strict"
            ? st.deskQualityTier
            : st.deskQualityTier === null
              ? null
              : undefined;
        setDeskQualityTier(nextTier);
      }
      if ("deskQaMode" in st) {
        const nextMode =
          st.deskQaMode === "none" || st.deskQaMode === "careful" || st.deskQaMode === "strict"
            ? st.deskQaMode
            : undefined;
        setDeskQaMode(nextMode);
      }
    }
  }, [project.id, project.updated_at, project.state_revision, project.state, syncProjectCursor]);

  const assignedOpenai = useMemo(
    () => openaiAgents.find((a) => a.id === project.openai_agent_id) ?? null,
    [openaiAgents, project.openai_agent_id],
  );
  const assignedMuses = useMemo(() => {
    const recipientSet = new Set(project.muse_recipients.map((r) => r.trim().toLowerCase()));
    const secLower = manager?.secondary_controller_recipient?.trim().toLowerCase() ?? "";
    return muses.filter((m) => {
      const lower = m.recipient.trim().toLowerCase();
      return (
        recipientSet.has(lower) &&
        lower !== controllerRecipient.toLowerCase() &&
        (!secLower || lower !== secLower)
      );
    });
  }, [
    muses,
    project.muse_recipients,
    controllerRecipient,
    manager?.secondary_controller_recipient,
  ]);
  const selectedController = muses.find(
    (m) => m.recipient.toLowerCase() === controllerRecipient.toLowerCase(),
  );
  const secondaryControllerLabel = useMemo(() => {
    if (manager?.secondary_controller_recipient) {
      const recLower = manager.secondary_controller_recipient.trim().toLowerCase();
      return (
        muses.find((m) => m.recipient.trim().toLowerCase() === recLower)?.name ??
        manager.secondary_controller_recipient.slice(0, 8)
      );
    }
    if (manager?.secondary_openai_agent_id) {
      const agent = openaiAgents.find((a) => a.id === manager.secondary_openai_agent_id);
      return agent ? `${agent.name} (${agent.model})` : t("studio.missingAgent");
    }
    return null;
  }, [
    manager?.secondary_controller_recipient,
    manager?.secondary_openai_agent_id,
    muses,
    openaiAgents,
    t,
  ]);
  const imageMuses = useMemo(() => assignedMuses.filter((m) => m.cap_image), [assignedMuses]);
  const videoMuses = useMemo(() => assignedMuses.filter((m) => m.cap_video), [assignedMuses]);
  const imageCount = Math.min(genCountPerNode, imageMuses.length);
  const videoCount = Math.min(videoGenCountPerNode, videoMuses.length);
  const liveImageMuses = useMemo(
    () => imageMuses.filter((m) => museConnectionInfo(m).state === "live"),
    [imageMuses],
  );
  const liveVideoMuses = useMemo(
    () => videoMuses.filter((m) => museConnectionInfo(m).state === "live"),
    [videoMuses],
  );

  const persistableSnapshot = useMemo(
    () =>
      buildPersistableSnapshot({
        topicInput,
        sceneCount,
        aspectRatio,
        genCountPerNode,
        videoAspectRatio,
        videoGenCountPerNode,
        defaultVideoDuration,
        managerTimeoutSeconds,
        qaPassScore,
        deskQualityTier,
        deskQaMode,
        imageAgentId,
        characterPrompt: "",
        characterImages: [],
        characters,
        characterEdges,
        assets,
        storyboard,
        scenes,
        nodePositions,
        imageEdges,
        videoEdges,
        release: releaseNode,
        timelinePreview: timelinePreviewNode,
      }),
    [
      topicInput,
      sceneCount,
      aspectRatio,
      genCountPerNode,
      videoAspectRatio,
      videoGenCountPerNode,
      defaultVideoDuration,
      managerTimeoutSeconds,
      qaPassScore,
      deskQualityTier,
      deskQaMode,
      imageAgentId,
      characters,
      characterEdges,
      assets,
      storyboard,
      scenes,
      nodePositions,
      imageEdges,
      videoEdges,
      releaseNode,
      timelinePreviewNode,
    ],
  );
  const serializedSnapshot = useMemo(
    () => JSON.stringify(persistableSnapshot),
    [persistableSnapshot],
  );
  const persistableSnapshotRef = useRef(persistableSnapshot);
  persistableSnapshotRef.current = persistableSnapshot;
  const serializedSnapshotRef = useRef(serializedSnapshot);
  serializedSnapshotRef.current = serializedSnapshot;

  const onProjectUpdatedRef = useRef(props.onProjectUpdated);
  onProjectUpdatedRef.current = props.onProjectUpdated;

  const applyServerProjectSnapshotRef = useRef<(fresh: ToolProject) => void>(() => {});

  const saveSnapshotNow = useCallback(
    (
      snapshotObj: CinemaFlowProjectState,
      jsonStr: string,
    ): Promise<{ project: ToolProject | null; error: string | null }> => {
      const targetProjectId = project.id;
      const run = async (): Promise<{ project: ToolProject | null; error: string | null }> => {
        if (!isMountedRef.current || activeProjectIdRef.current !== targetProjectId) {
          return { project: null, error: null };
        }
        setSaveStatus("saving");
        saveStatusRef.current = "saving";
        const res = await updateToolProject(targetProjectId, {
          state: snapshotObj,
          ...(deletedCandidatePathsRef.current.size > 0
            ? { deleted_candidate_paths: Array.from(deletedCandidatePathsRef.current) }
            : {}),
          ...(projectUpdatedAtRef.current ? { base_updated_at: projectUpdatedAtRef.current } : {}),
          ...(typeof stateRevisionRef.current === "number"
            ? { base_state_revision: stateRevisionRef.current }
            : {}),
        });
        if (!isMountedRef.current || activeProjectIdRef.current !== targetProjectId) {
          return { project: null, error: null };
        }
        if (res.error === "revision_conflict") {
          const latest = await getToolProject(targetProjectId);
          if (!isMountedRef.current || activeProjectIdRef.current !== targetProjectId) {
            return { project: null, error: null };
          }
          const fresh = latest.project;
          if (
            !fresh ||
            (typeof fresh.state_revision === "number" &&
              typeof stateRevisionRef.current === "number" &&
              fresh.state_revision < stateRevisionRef.current)
          ) {
            setSaveStatus("error");
            saveStatusRef.current = "error";
            return { project: null, error: res.error };
          }
          if (jsonStr === lastSavedSnapshotRef.current) {
            applyServerProjectSnapshotRef.current(fresh);
            setManager(fresh.manager);
            return { project: fresh, error: null };
          }

          const serverState = hydrateState(fresh.state, isIngredients);
          const merged = mergeServerAddedResources({
            prevScenes: snapshotObj.scenes,
            prevAssets: snapshotObj.assets ?? [],
            prevCharacters: snapshotObj.characters ?? [],
            snapshotSent: lastSavedSnapshotObjRef.current,
            serverState,
            deletedPaths: deletedCandidatePathsRef.current,
            lastSavedSnapshotObj: snapshotObj,
          });
          const adoptServerScenes =
            snapshotObj.scenes.length === 0 && serverState.scenes.length > 0;
          const reconciledPositions = {
            ...serverState.nodePositions,
            ...snapshotObj.nodePositions,
          };
          const reconciledObj = buildPersistableSnapshot({
            ...merged.nextSavedSnapshotObj,
            ...(adoptServerScenes
              ? {
                  scenes: serverState.scenes,
                  storyboard: serverState.storyboard ?? snapshotObj.storyboard,
                  imageEdges: serverState.imageEdges ?? snapshotObj.imageEdges,
                  videoEdges: serverState.videoEdges ?? snapshotObj.videoEdges,
                }
              : {
                  scenes: merged.scenes,
                }),
            assets: merged.assets,
            characters: merged.characters,
            nodePositions: reconciledPositions,
            ...(snapshotObj.release == null && serverState.release
              ? { release: serverState.release }
              : {}),
            ...(snapshotObj.timelinePreview == null && serverState.timelinePreview
              ? { timelinePreview: serverState.timelinePreview }
              : {}),
            ...(snapshotObj.deskQualityTier === lastSavedSnapshotObjRef.current.deskQualityTier &&
            serverState.deskQualityTier !== undefined
              ? { deskQualityTier: serverState.deskQualityTier }
              : {}),
            ...(snapshotObj.deskQaMode === lastSavedSnapshotObjRef.current.deskQaMode &&
            serverState.deskQaMode !== undefined
              ? { deskQaMode: serverState.deskQaMode }
              : {}),
          });

          syncProjectCursor(fresh.updated_at, fresh.state_revision);
          const retryRes = await updateToolProject(targetProjectId, {
            state: reconciledObj,
            ...(deletedCandidatePathsRef.current.size > 0
              ? { deleted_candidate_paths: Array.from(deletedCandidatePathsRef.current) }
              : {}),
            ...(fresh.updated_at ? { base_updated_at: fresh.updated_at } : {}),
            ...(typeof fresh.state_revision === "number"
              ? { base_state_revision: fresh.state_revision }
              : {}),
          });
          if (!isMountedRef.current || activeProjectIdRef.current !== targetProjectId) {
            return { project: null, error: null };
          }
          if (retryRes.error || !retryRes.project) {
            setSaveStatus("error");
            saveStatusRef.current = "error";
            return { project: null, error: retryRes.error || tNow("api.failed") };
          }
          syncProjectCursor(retryRes.project.updated_at, retryRes.project.state_revision);

          if (adoptServerScenes && scenesRef.current.length === 0) {
            scenesRef.current = reconciledObj.scenes;
            setScenes(reconciledObj.scenes);
            if (reconciledObj.storyboard) setStoryboard(reconciledObj.storyboard);
            if (reconciledObj.imageEdges) setImageEdges(reconciledObj.imageEdges);
            if (reconciledObj.videoEdges) setVideoEdges(reconciledObj.videoEdges);
            nodePositionsRef.current = reconciledObj.nodePositions;
            setNodePositions(reconciledObj.nodePositions);
          }
          if (reconciledObj.release && !snapshotObj.release) {
            setReleaseNode(reconciledObj.release);
          }
          if (reconciledObj.timelinePreview && !snapshotObj.timelinePreview) {
            setTimelinePreviewNode(reconciledObj.timelinePreview);
          }

          let nextSavedObj = reconciledObj;
          let nextSavedJson = JSON.stringify(reconciledObj);
          if (retryRes.project.state) {
            const retryServerState = hydrateState(retryRes.project.state, isIngredients);
            const postMerged = mergeServerAddedResources({
              prevScenes: scenesRef.current,
              prevAssets: assetsRef.current,
              prevCharacters: charactersRef.current,
              snapshotSent: snapshotObj,
              serverState: retryServerState,
              deletedPaths: deletedCandidatePathsRef.current,
              lastSavedSnapshotObj: reconciledObj,
            });
            if (postMerged.savedSnapshotChanged) {
              nextSavedObj = postMerged.nextSavedSnapshotObj;
              nextSavedJson = JSON.stringify(nextSavedObj);
            }
            if (postMerged.scenesChanged) {
              scenesRef.current = postMerged.scenes;
              setScenes(postMerged.scenes);
            }
            if (postMerged.assetsChanged) {
              assetsRef.current = postMerged.assets;
              setAssets(postMerged.assets);
            }
            if (postMerged.charactersChanged) {
              charactersRef.current = postMerged.characters;
              setCharacters(postMerged.characters);
            }
          }

          lastSavedSnapshotObjRef.current = nextSavedObj;
          lastSavedSnapshotRef.current = nextSavedJson;
          setSaveStatus("saved");
          saveStatusRef.current = "saved";
          onProjectUpdatedRef.current(retryRes.project);
          return { project: retryRes.project, error: null };
        }
        if (res.error || !res.project) {
          setSaveStatus("error");
          saveStatusRef.current = "error";
          return { project: null, error: res.error || tNow("api.failed") };
        }
        syncProjectCursor(res.project.updated_at, res.project.state_revision);

        let nextSavedObj = snapshotObj;
        let nextSavedJson = jsonStr;
        if (res.project.state) {
          const serverState = hydrateState(res.project.state, isIngredients);
          const merged = mergeServerAddedResources({
            prevScenes: scenesRef.current,
            prevAssets: assetsRef.current,
            prevCharacters: charactersRef.current,
            snapshotSent: snapshotObj,
            serverState,
            deletedPaths: deletedCandidatePathsRef.current,
            lastSavedSnapshotObj: snapshotObj,
          });
          if (merged.savedSnapshotChanged) {
            nextSavedObj = merged.nextSavedSnapshotObj;
            nextSavedJson = JSON.stringify(nextSavedObj);
          }
          if (merged.scenesChanged) {
            scenesRef.current = merged.scenes;
            setScenes(merged.scenes);
          }
          if (merged.assetsChanged) {
            assetsRef.current = merged.assets;
            setAssets(merged.assets);
          }
          if (merged.charactersChanged) {
            charactersRef.current = merged.characters;
            setCharacters(merged.characters);
          }
        }

        lastSavedSnapshotObjRef.current = nextSavedObj;
        lastSavedSnapshotRef.current = nextSavedJson;
        setSaveStatus("saved");
        saveStatusRef.current = "saved";
        onProjectUpdatedRef.current(res.project);
        return { project: res.project, error: null };
      };
      const queued = saveQueueRef.current.then(run, run);
      saveQueueRef.current = queued.then(
        () => undefined,
        () => undefined,
      );
      return queued;
    },
    [isIngredients, project.id, syncProjectCursor],
  );

  const applyJobBatch = useCallback(
    (jobs: ToolGenerationJob[], serverProject: ToolProject | null) => {
      if (jobs.length === 0) return;
      const nowIso = new Date().toISOString();
      const serverState = serverProject?.state ? hydrateState(serverProject.state, isIngredients) : null;

      let trackedMutated = false;
      const nextFrameTotals: Record<string, number> = {};
      const nextFrameCompleted: Record<string, number> = {};
      const nextVideoTotals: Record<string, number> = {};
      const nextVideoCompleted: Record<string, number> = {};
      const applicableJobs: ToolGenerationJob[] = [];

      for (const job of jobs) {
        if (job.scene_index < 0 || job.scene_index >= scenesRef.current.length) {
          continue;
        }
        if (job.status !== "running" && processedTerminalJobIdsRef.current.has(job.id)) {
          if (trackedJobIdsRef.current.delete(job.id)) {
            trackedMutated = true;
          }
          continue;
        }

        const total = Math.max(1, job.expected_count || job.jobs.length || 1);
        const completed = job.results.filter(
          (r) => r.file_paths.some((p) => p.trim().length > 0) || Boolean(r.error),
        ).length;
        const vidKey = `video_${job.scene_index}`;

        if (job.status === "running") {
          if (!trackedJobIdsRef.current.has(job.id)) {
            trackedJobIdsRef.current.add(job.id);
            trackedMutated = true;
          }
          if (job.node_type === "video") {
            nextVideoTotals[vidKey] = total;
            nextVideoCompleted[vidKey] = completed;
          } else {
            const nodeKey = `${job.node_type}_${job.scene_index}`;
            nextFrameTotals[nodeKey] = total;
            nextFrameCompleted[nodeKey] = completed;
          }
        } else {
          processedTerminalJobIdsRef.current.add(job.id);
          if (trackedJobIdsRef.current.delete(job.id)) {
            trackedMutated = true;
          }
        }
        applicableJobs.push(job);
      }

      if (Object.keys(nextFrameTotals).length > 0) {
        setFrameTotalMap((prev) => ({ ...prev, ...nextFrameTotals }));
      }
      if (Object.keys(nextFrameCompleted).length > 0) {
        setFrameCompletedMap((prev) => ({ ...prev, ...nextFrameCompleted }));
      }
      if (Object.keys(nextVideoTotals).length > 0) {
        setVideoTotalMap((prev) => ({ ...prev, ...nextVideoTotals }));
      }
      if (Object.keys(nextVideoCompleted).length > 0) {
        setVideoCompletedMap((prev) => ({ ...prev, ...nextVideoCompleted }));
      }
      if (trackedMutated) {
        syncTrackedJobs();
      }
      if (applicableJobs.length === 0) return;

      const applied = applyJobsToScenesAndSnapshot({
        prevScenes: scenesRef.current,
        jobs: applicableJobs,
        serverState,
        isIngredients,
        deletedPaths: deletedCandidatePathsRef.current,
        lastSavedSnapshotObj: lastSavedSnapshotObjRef.current,
        nowIso,
      });

      if (applied.savedSnapshotChanged) {
        lastSavedSnapshotObjRef.current = applied.nextSavedSnapshotObj;
        lastSavedSnapshotRef.current = JSON.stringify(applied.nextSavedSnapshotObj);
      }
      if (applied.scenesChanged) {
        scenesRef.current = applied.scenes;
        setScenes(applied.scenes);
      }
    },
    [syncTrackedJobs],
  );

  useEffect(() => {
    syncProjectCursor(project.updated_at, project.state_revision);
    if (!project.active_jobs || project.active_jobs.length === 0) return;
    applyJobBatch(project.active_jobs, project);
  }, [applyJobBatch, project, syncProjectCursor]);

  useEffect(() => {
    if (!hasTrackedJobs) return;
    const targetProjectId = project.id;
    let cancelled = false;
    let timerId: number | null = null;
    let inFlight = false;

    const pollOnce = async () => {
      if (
        cancelled ||
        inFlight ||
        !isMountedRef.current ||
        activeProjectIdRef.current !== targetProjectId
      ) {
        return;
      }
      const ids = Array.from(trackedJobIdsRef.current);
      if (ids.length === 0) return;
      inFlight = true;
      try {
        const res = await fetchToolProjectJobs(targetProjectId, ids);
        if (
          cancelled ||
          !isMountedRef.current ||
          activeProjectIdRef.current !== targetProjectId
        ) {
          return;
        }
        if (res.error) return;
        if (res.project) {
          syncProjectCursor(res.project.updated_at, res.project.state_revision);
        }
        applyJobBatch(res.jobs, res.project);
      } finally {
        inFlight = false;
        if (
          !cancelled &&
          isMountedRef.current &&
          activeProjectIdRef.current === targetProjectId &&
          trackedJobIdsRef.current.size > 0
        ) {
          timerId = window.setTimeout(() => void pollOnce(), 1500);
        }
      }
    };

    timerId = window.setTimeout(() => void pollOnce(), 1500);
    return () => {
      cancelled = true;
      if (timerId !== null) window.clearTimeout(timerId);
    };
  }, [applyJobBatch, hasTrackedJobs, project.id, syncProjectCursor]);

  useEffect(() => {
    if (managerRunning) return;
    if (serializedSnapshot === lastSavedSnapshotRef.current) return;
    setSaveStatus("dirty");
    const timer = window.setTimeout(() => {
      if (serializedSnapshotRef.current === lastSavedSnapshotRef.current) return;
      void saveSnapshotNow(persistableSnapshotRef.current, serializedSnapshotRef.current);
    }, 1200);
    return () => window.clearTimeout(timer);
  }, [serializedSnapshot, saveSnapshotNow, managerRunning]);

  const applyServerProjectSnapshot = useCallback(
    (fresh: ToolProject) => {
      if (
        typeof fresh.state_revision === "number" &&
        typeof stateRevisionRef.current === "number" &&
        fresh.state_revision < stateRevisionRef.current
      ) {
        return;
      }
      const next = hydrateState(fresh.state, isIngredients);
      const activeTargets = new Set(
        fresh.manager?.status === "running" ? fresh.manager.active_targets ?? [] : [],
      );
      const nextAssets = (next.assets ?? []).map((asset, idx) => {
        const filtered = filterDeletedMediaRefs(
          asset.candidates,
          deletedCandidateIdsRef.current,
          deletedCandidatePathsRef.current,
        );
        const base = filtered.length === asset.candidates.length ? asset : { ...asset, candidates: filtered };
        return !base.selected && activeTargets.has(`asset_${idx}`)
          ? { ...base, isGenerating: true }
          : base;
      });
      const nextScenes = next.scenes.map((scene, idx) => {
        const startCands = filterDeletedMediaRefs(
          scene.startFrame.candidates,
          deletedCandidateIdsRef.current,
          deletedCandidatePathsRef.current,
        );
        const endCands = filterDeletedMediaRefs(
          scene.endFrame.candidates,
          deletedCandidateIdsRef.current,
          deletedCandidatePathsRef.current,
        );
        const vidCands = filterDeletedMediaRefs(
          scene.video.candidates ?? [],
          deletedCandidateIdsRef.current,
          deletedCandidatePathsRef.current,
        );
        const startBase =
          startCands.length === scene.startFrame.candidates.length
            ? scene.startFrame
            : { ...scene.startFrame, candidates: startCands };
        const endBase =
          endCands.length === scene.endFrame.candidates.length
            ? scene.endFrame
            : { ...scene.endFrame, candidates: endCands };
        const vidBase =
          vidCands.length === (scene.video.candidates ?? []).length
            ? scene.video
            : { ...scene.video, candidates: vidCands };
        return {
          ...scene,
          startFrame:
            !startBase.selected && activeTargets.has(`${idx}:startFrame`)
              ? { ...startBase, isGenerating: true }
              : startBase,
          endFrame:
            !endBase.selected && activeTargets.has(`${idx}:endFrame`)
              ? { ...endBase, isGenerating: true }
              : endBase,
          video:
            !vidBase.file_path && activeTargets.has(`${idx}:video`)
              ? { ...vidBase, isRendering: true }
              : vidBase,
        };
      });
      const fallbackLayout = computeInitialLayout(
        nextScenes.length || next.sceneCount,
        nextAssets.length,
        isIngredients,
      );
      const prevPositions = nodePositionsRef.current;
      let mergedPositions = prevPositions;
      let positionsChanged = false;
      for (const [key, pos] of Object.entries(fallbackLayout)) {
        if (!mergedPositions[key]) {
          if (!positionsChanged) {
            mergedPositions = { ...prevPositions };
            positionsChanged = true;
          }
          mergedPositions[key] = pos;
        }
      }
      if (next.release && !mergedPositions[RELEASE_NODE_KEY]) {
        mergedPositions = {
          ...mergedPositions,
          [RELEASE_NODE_KEY]: computeReleaseNodePosition(
            mergedPositions,
            nextScenes.length,
            CARD_WIDTH,
            ROOT_WIDTH,
          ),
        };
        positionsChanged = true;
      }
      if (next.timelinePreview && !mergedPositions[TIMELINE_NODE_KEY]) {
        mergedPositions = {
          ...mergedPositions,
          [TIMELINE_NODE_KEY]: computeTimelineNodePosition(
            mergedPositions,
            nextScenes.length,
            CARD_WIDTH,
            ROOT_WIDTH,
          ),
        };
        positionsChanged = true;
      }
      if (positionsChanged) {
        nodePositionsRef.current = mergedPositions;
        setNodePositions(mergedPositions);
      }

      const prevRevision = stateRevisionRef.current;
      const prevUpdatedAt = projectUpdatedAtRef.current;
      const nextTimeout = clampManagerTimeout(
        next.managerTimeoutSeconds,
        DEFAULT_MANAGER_TIMEOUT_SECONDS,
      );
      const nextQaPassScore = clampQaPassScore(
        next.qaPassScore,
        DEFAULT_QA_PASS_SCORE,
      );
      const baselinePositions = managerRunningRef.current
        ? next.nodePositions
        : mergedPositions;
      const snapshot = buildPersistableSnapshot({
        ...persistableSnapshotRef.current,
        ...(isDesk
          ? {
              topicInput: next.topicInput,
              sceneCount: next.sceneCount,
            }
          : {}),
        aspectRatio: next.aspectRatio,
        genCountPerNode: next.genCountPerNode,
        videoAspectRatio: next.videoAspectRatio ?? "9:16",
        videoGenCountPerNode: next.videoGenCountPerNode ?? 1,
        defaultVideoDuration: next.defaultVideoDuration,
        managerTimeoutSeconds: nextTimeout,
        qaPassScore: nextQaPassScore,
        deskQualityTier: next.deskQualityTier,
        deskQaMode: next.deskQaMode,
        imageAgentId: next.imageAgentId,
        characterPrompt: next.characterPrompt,
        characterImages: next.characterImages,
        characters: next.characters ?? [],
        characterEdges: next.characterEdges ?? [],
        assets: nextAssets,
        storyboard: next.storyboard ?? persistableSnapshotRef.current.storyboard,
        scenes: nextScenes,
        nodePositions: baselinePositions,
        imageEdges: next.imageEdges ?? persistableSnapshotRef.current.imageEdges,
        videoEdges: next.videoEdges ?? persistableSnapshotRef.current.videoEdges,
        release: next.release ?? null,
        timelinePreview: next.timelinePreview ?? null,
      });
      const baselineJson = JSON.stringify(snapshot);
      lastSavedSnapshotRef.current = baselineJson;
      lastSavedSnapshotObjRef.current = snapshot;
      assetsRef.current = nextAssets;
      setAssets(nextAssets);
      setAspectRatio(next.aspectRatio);
      setGenCountPerNode(next.genCountPerNode);
      setVideoAspectRatio(next.videoAspectRatio ?? "9:16");
      setVideoGenCountPerNode(next.videoGenCountPerNode ?? 1);
      setDefaultVideoDuration(next.defaultVideoDuration);
      setManagerTimeoutSeconds(nextTimeout);
      setTimeoutDraft(String(nextTimeout));
      setQaPassScore(nextQaPassScore);
      setQaPassScoreDraft(String(nextQaPassScore));
      setImageAgentId(next.imageAgentId);
      setDeskQualityTier(next.deskQualityTier);
      setDeskQaMode(next.deskQaMode);
      charactersRef.current = next.characters ?? [];
      setCharacters(next.characters ?? []);
      characterEdgesRef.current = next.characterEdges ?? [];
      setCharacterEdges(next.characterEdges ?? []);
      scenesRef.current = nextScenes;
      setScenes(nextScenes);
      if (isDesk) {
        setTopicInput(next.topicInput);
        setSceneCount(next.sceneCount);
      }
      if (next.storyboard) setStoryboard(next.storyboard);
      if (next.imageEdges) setImageEdges(next.imageEdges);
      if (next.videoEdges) setVideoEdges(next.videoEdges);
      if ("release" in next) setReleaseNode(next.release ?? null);
      if ("timelinePreview" in next) setTimelinePreviewNode(next.timelinePreview ?? null);
      syncProjectCursor(fresh.updated_at, fresh.state_revision);
      const hasLocalPositionDiff =
        managerRunningRef.current &&
        JSON.stringify(mergedPositions) !== JSON.stringify(baselinePositions);
      const nextStatus = hasLocalPositionDiff ? "dirty" : "saved";
      setSaveStatus(nextStatus);
      saveStatusRef.current = nextStatus;
      if (fresh.active_jobs && fresh.active_jobs.length > 0) {
        applyJobBatch(fresh.active_jobs, fresh);
      }
      if (fresh.state_revision !== prevRevision || fresh.updated_at !== prevUpdatedAt) {
        onProjectUpdatedRef.current(fresh);
      }
    },
    [applyJobBatch, isDesk, isIngredients, syncProjectCursor],
  );
  applyServerProjectSnapshotRef.current = applyServerProjectSnapshot;

  useEffect(() => {
    const targetProjectId = project.id;
    let cancelled = false;
    let inFlight = false;
    let pendingRefresh = false;

    const refresh = async () => {
      if (cancelled) return;
      if (inFlight) {
        pendingRefresh = true;
        return;
      }
      inFlight = true;
      try {
        do {
          pendingRefresh = false;
          const result = await getToolProject(targetProjectId);
          if (cancelled || !isMountedRef.current || activeProjectIdRef.current !== targetProjectId) {
            return;
          }
          if (!result.project) continue;
          const fresh = result.project;
          const wasRunning = managerRunningRef.current;
          const nowRunning = fresh.desk_production?.status === "active" || fresh.manager?.status === "running";
          const isStaleRevision =
            typeof fresh.state_revision === "number" &&
            typeof stateRevisionRef.current === "number" &&
            fresh.state_revision < stateRevisionRef.current;
          if (isStaleRevision && wasRunning === nowRunning) {
            continue;
          }
          const dirty = serializedSnapshotRef.current !== lastSavedSnapshotRef.current;
          const hasNewerRevision =
            fresh.state_revision !== undefined &&
            (stateRevisionRef.current === undefined ||
              fresh.state_revision > stateRevisionRef.current);

          if (
            !isStaleRevision &&
            (wasRunning || nowRunning || (hasNewerRevision && (!dirty || saveStatusRef.current === "error")))
          ) {
            applyServerProjectSnapshot(fresh);
          } else if (
            !isStaleRevision &&
            hasNewerRevision &&
            dirty &&
            !managerRunningRef.current &&
            fresh.state
          ) {
            const serverState = hydrateState(fresh.state, isIngredients);
            const merged = mergeServerAddedResources({
              prevScenes: scenesRef.current,
              prevAssets: assetsRef.current,
              prevCharacters: charactersRef.current,
              snapshotSent: lastSavedSnapshotObjRef.current,
              serverState,
              deletedPaths: deletedCandidatePathsRef.current,
              lastSavedSnapshotObj: lastSavedSnapshotObjRef.current,
            });
            if (merged.scenesChanged) {
              scenesRef.current = merged.scenes;
              setScenes(merged.scenes);
            }
            if (merged.assetsChanged) {
              assetsRef.current = merged.assets;
              setAssets(merged.assets);
            }
            if (merged.charactersChanged) {
              charactersRef.current = merged.characters;
              setCharacters(merged.characters);
            }
            if (merged.scenesChanged || merged.assetsChanged || merged.charactersChanged) {
              onProjectUpdatedRef.current(fresh);
            }
          }
          setManager(fresh.manager);
          if (wasRunning || nowRunning) {
            window.dispatchEvent(new Event("cinemaflow:conversation-updated"));
          }
        } while (pendingRefresh && !cancelled);
      } finally {
        inFlight = false;
      }
    };

    const unsubscribeSse = subscribeToolProjectEvents(targetProjectId, {
      onUpdate: () => {
        if (!cancelled) {
          void refresh();
        }
      },
    });
    const id = window.setInterval(() => void refresh(), 5000);
    return () => {
      cancelled = true;
      unsubscribeSse();
      window.clearInterval(id);
    };
  }, [applyServerProjectSnapshot, project.id]);

  const handleBackClick = async () => {
    const targetProjectId = project.id;
    cleanupLocalListeners();
    if (!managerRunning && serializedSnapshot !== lastSavedSnapshotRef.current) {
      await saveSnapshotNow(persistableSnapshot, serializedSnapshot);
      if (!isMountedRef.current || activeProjectIdRef.current !== targetProjectId) return;
    }
    onBack();
  };

  const handleRefreshDeliveryNodes = useCallback(async () => {
    if (isRefreshingDeliveryNodes) return;
    const targetProjectId = project.id;
    setIsRefreshingDeliveryNodes(true);
    setDeliveryRefreshError(null);
    try {
      const res = await getToolProject(targetProjectId);
      if (!isMountedRef.current || activeProjectIdRef.current !== targetProjectId) return;
      if (res.error || !res.project) {
        setDeliveryRefreshError(res.error || tNow("api.failed"));
        return;
      }
      const fresh = res.project;
      if (fresh.state) {
        const freshState = hydrateState(fresh.state, isIngredients);
        const activeTargets = new Set(
          fresh.manager?.status === "running" ? fresh.manager.active_targets ?? [] : [],
        );
        const merged = mergeRefreshedProjectMedia({
          prevScenes: scenesRef.current,
          prevAssets: assetsRef.current,
          serverScenes: freshState.scenes,
          serverAssets: freshState.assets ?? [],
          lastSavedSnapshotObj: lastSavedSnapshotObjRef.current,
          deletedPaths: deletedCandidatePathsRef.current,
          activeTargets,
        });
        if (merged.savedSnapshotChanged) {
          lastSavedSnapshotObjRef.current = merged.nextSavedSnapshotObj;
          lastSavedSnapshotRef.current = JSON.stringify(merged.nextSavedSnapshotObj);
        }
        if (merged.scenesChanged) {
          scenesRef.current = merged.scenes;
          setScenes(merged.scenes);
        }
        if (merged.assetsChanged) {
          assetsRef.current = merged.assets;
          setAssets(merged.assets);
        }
      }
      syncProjectCursor(fresh.updated_at, fresh.state_revision);
      setManager(fresh.manager);
      if (fresh.active_jobs && fresh.active_jobs.length > 0) {
        applyJobBatch(fresh.active_jobs, fresh);
      }
      setTimelineRefreshSignal((n) => n + 1);
    } catch (err) {
      if (isMountedRef.current && activeProjectIdRef.current === targetProjectId) {
        setDeliveryRefreshError(err instanceof Error ? err.message : tNow("api.failed"));
      }
    } finally {
      if (isMountedRef.current && activeProjectIdRef.current === targetProjectId) {
        setIsRefreshingDeliveryNodes(false);
      }
    }
  }, [applyJobBatch, isIngredients, isRefreshingDeliveryNodes, project.id, syncProjectCursor]);

  const handleAutoArrange = useCallback(() => {
    const nodeSizes = measureCanvasNodeSizes(containerRef.current);
    const firstChar = charactersRef.current[0];
    const layoutSizes = { ...nodeSizes };
    if (firstChar && nodeSizes[firstChar.id] && !layoutSizes.character) {
      layoutSizes.character = nodeSizes[firstChar.id]!;
    }
    const nextPositions = computeAutoArrangeLayout({
      sceneCount: scenesRef.current.length,
      assetCount: assetsRef.current.length,
      isIngredients,
      hasRelease: Boolean(releaseNodeRef.current),
      hasTimelinePreview: Boolean(timelinePreviewNodeRef.current),
      nodeSizes: layoutSizes,
      defaults: {
        cardWidth: CARD_WIDTH,
        timelineCardWidth: TIMELINE_CARD_WIDTH,
        rootWidth: ROOT_WIDTH,
        rootHeight: ROOT_HEIGHT,
        assetHeight: ASSET_HEIGHT,
        branchHeight: BRANCH_HEIGHT,
        frameHeight: FRAME_HEIGHT,
        videoHeight: VIDEO_HEIGHT,
        colGap: COL_GAP,
      },
    });
    const charAnchor = nextPositions.character;
    delete nextPositions.character;
    const chars = charactersRef.current;
    if (chars.length > 0 && charAnchor) {
      const totalCharsWidth =
        chars.reduce((sum, c) => sum + (nodeSizes[c.id]?.width ?? CARD_WIDTH), 0) +
        (chars.length - 1) * COL_GAP;
      const rootPos = nextPositions.root;
      const centerX = rootPos ? rootPos.x + ROOT_WIDTH / 2 : charAnchor.x + CARD_WIDTH / 2;
      let cursorX = Math.round(centerX - totalCharsWidth / 2);
      for (const c of chars) {
        const w = nodeSizes[c.id]?.width ?? CARD_WIDTH;
        nextPositions[c.id] = { x: cursorX, y: charAnchor.y };
        cursorX += w + COL_GAP;
      }
    }
    nodePositionsRef.current = nextPositions;
    setNodePositions(nextPositions);
    if (!managerRunning) {
      const nextSnapshot: CinemaFlowProjectState = {
        ...persistableSnapshotRef.current,
        nodePositions: nextPositions,
      };
      void saveSnapshotNow(nextSnapshot, JSON.stringify(nextSnapshot));
    }
  }, [isIngredients, managerRunning, saveSnapshotNow]);

  const fitView = useCallback(() => {
    if (!containerRef.current) return;
    const containerWidth = containerRef.current.clientWidth;
    const containerHeight = containerRef.current.clientHeight;
    const numCols = Math.max(scenesRef.current.length, assetsRef.current.length, 3);
    const totalContentWidth =
      CARD_WIDTH * 2 + COL_GAP * 2 + numCols * CARD_WIDTH + (numCols - 1) * COL_GAP + 140;
    const hasAssets = assetsRef.current.length > 0;
    const baseHeight = isIngredients ? 2320 : 2860;
    const totalContentHeight =
      scenesRef.current.length > 0
        ? hasAssets
          ? baseHeight + 380
          : baseHeight
        : hasAssets
          ? 1460
          : 1080;
    const nextTransform = computeFitViewTransform({
      containerWidth,
      containerHeight,
      nodePositions: nodePositionsRef.current,
      nodeSizes: measureCanvasNodeSizes(containerRef.current),
      fallbackWidth: totalContentWidth,
      fallbackHeight: totalContentHeight,
      defaultCardWidth: CARD_WIDTH,
      timelineCardWidth: TIMELINE_CARD_WIDTH,
      rootWidth: ROOT_WIDTH,
    });
    setTransform(nextTransform);
  }, [isIngredients]);

  const handleZoom = (delta: number) => {
    setTransform((prev) => ({
      ...prev,
      zoom: Math.min(1.8, Math.max(0.22, +(prev.zoom + delta).toFixed(2))),
    }));
  };

  const getFrameDependencyStatus = useCallback(
    (
      sceneIdx: number,
      frameType: "start" | "end",
      sceneList: CinemaFlowSceneState[],
      edges: CinemaFlowEdge[],
      assetList: CinemaFlowAssetState[] = [],
    ): {
      canGenerate: boolean;
      reason?: string;
      predecessorLabel: string;
    } => {
      const scene = sceneList[sceneIdx];
      if (!scene) {
        return {
          canGenerate: false,
          reason: "Scene not found",
          predecessorLabel: "None",
        };
      }
      const nodeKey = `${frameType}_${sceneIdx}`;
      const incoming = edges.filter((e) => {
        if (e.to !== nodeKey) return false;
        const parsedFrame = parseFrameNodeKey(e.from);
        if (parsedFrame) return Boolean(sceneList[parsedFrame.index]);
        const parsedAsset = parseAssetNodeKey(e.from);
        if (parsedAsset) return Boolean(assetList[parsedAsset.index]);
        return false;
      });

      if (incoming.length === 0) {
        return {
          canGenerate: true,
          predecessorLabel:
            sceneIdx === 0 && frameType === "start"
              ? tNow("cf.hookMaster")
              : tNow("cf.independentNode"),
        };
      }

      const allLabels: string[] = [];
      const missingLabels: string[] = [];

      for (const edge of incoming) {
        const parsedAsset = parseAssetNodeKey(edge.from);
        if (parsedAsset) {
          const srcAsset = assetList[parsedAsset.index];
          if (!srcAsset) continue;
          const srcSel = resolveAssetSelected(srcAsset);
          const srcLabel = formatNodeLabel(edge.from, sceneList, assetList);
          allLabels.push(srcLabel);
          if (!srcSel) {
            missingLabels.push(srcLabel);
          }
          continue;
        }
        const parsed = parseFrameNodeKey(edge.from);
        if (!parsed) continue;
        const srcScene = sceneList[parsed.index];
        if (!srcScene) continue;
        const srcFrame = parsed.type === "start" ? srcScene.startFrame : srcScene.endFrame;
        const srcSel = resolveFrameSelected(srcFrame);
        const srcLabel = formatNodeLabel(edge.from, sceneList, assetList);
        allLabels.push(srcLabel);
        if (!srcSel) {
          missingLabels.push(srcLabel);
        }
      }

      if (missingLabels.length > 0) {
        return {
          canGenerate: false,
          reason: tNow("cf.lockedNeedRefs", { refs: missingLabels.join(", ") }),
          predecessorLabel: allLabels.join(", "),
        };
      }

      return {
        canGenerate: true,
        predecessorLabel: allLabels.join(", "),
      };
    },
    [],
  );

  const getVideoDependencyStatus = useCallback(
    (
      sceneIdx: number,
      sceneList: CinemaFlowSceneState[],
      edges: CinemaFlowEdge[],
    ): {
      startSel: CinemaFlowMediaRef | null;
      endSel: CinemaFlowMediaRef | null;
      refLabels: string[];
      canRender: boolean;
      missingRefsReason: string | null;
    } => {
      const scene = sceneList[sceneIdx];
      if (!scene) {
        return {
          startSel: null,
          endSel: null,
          refLabels: [],
          canRender: false,
          missingRefsReason: null,
        };
      }
      const startSel = resolveFrameSelected(scene.startFrame);
      const endSel = resolveFrameSelected(scene.endFrame);
      const hasBothFrames = Boolean(startSel && endSel);
      const nodeKey = `video_${sceneIdx}`;
      const incoming = edges.filter((e) => {
        if (e.to !== nodeKey) return false;
        const parsed = parseVideoNodeKey(e.from);
        return parsed !== null && Boolean(sceneList[parsed.index]);
      });

      const refLabels: string[] = [];
      const missingRefLabels: string[] = [];

      for (const edge of incoming) {
        const parsed = parseVideoNodeKey(edge.from);
        if (!parsed) continue;
        const srcScene = sceneList[parsed.index];
        if (!srcScene) continue;
        const label = `${srcScene.plan.id}_VIDEO`;
        refLabels.push(label);
        if (!resolveVideoSelectedPath(srcScene.video)) {
          missingRefLabels.push(label);
        }
      }

      const hasAllVideoRefs = missingRefLabels.length === 0;
      const missingRefsReason =
        missingRefLabels.length > 0
          ? tNow("cf.llmLockedNeedRefVideos", { refs: missingRefLabels.join(", ") })
          : null;

      return {
        startSel,
        endSel,
        refLabels,
        canRender: hasBothFrames && hasAllVideoRefs,
        missingRefsReason,
      };
    },
    [],
  );

  const applyStoryboardPlans = useCallback(
    async (sb: CinemaFlowStoryboard, opts?: { keepPlanning?: boolean }): Promise<void> => {
      const targetProjectId = activeProjectIdRef.current;
      cleanupLocalListeners(opts);
      await cancelAllToolProjectJobs(targetProjectId);
      if (!isMountedRef.current || activeProjectIdRef.current !== targetProjectId) return;
      setCandidateModal(null);
      setPreviewMedia(null);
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
          file_path: null,
          candidates: [],
          isRendering: false,
          error: null,
          customVideoPrompt: plan.videoPrompt || "",
        },
      }));
      const nextAssets: CinemaFlowAssetState[] = (sb.assets ?? []).map((a, idx) => ({
        id: `asset_${idx}`,
        nameVi: a.nameVi,
        kind: a.kind,
        prompt: a.prompt,
        ...(a.usesCharacterRef !== undefined ? { usesCharacterRef: a.usesCharacterRef } : {}),
        candidates: [],
        selected: null,
        isGenerating: false,
        error: null,
      }));
      const nextImageEdges =
        sb.imageEdges !== undefined
          ? sanitizeEdges(
              sb.imageEdges,
              isImageEdgeSourceKey,
              isFrameNodeKey,
              nextScenes.length,
              nextAssets.length,
            ) ?? []
          : buildDefaultImageEdges(nextScenes.length);
      const nextPositions = computeInitialLayout(nextScenes.length, nextAssets.length);
      setStoryboard({
        ...sb,
        ...(sb.assets !== undefined ? { assets: nextAssets.map((a) => ({ id: a.id, nameVi: a.nameVi, kind: a.kind, prompt: a.prompt, ...(a.usesCharacterRef !== undefined ? { usesCharacterRef: a.usesCharacterRef } : {}) })) } : {}),
        scenes: nextScenes.map((s) => s.plan),
        ...(sb.imageEdges !== undefined ? { imageEdges: nextImageEdges } : {}),
        totalDurationSeconds: nextScenes.reduce((acc, s) => acc + s.plan.durationSeconds, 0),
      });
      assetsRef.current = nextAssets;
      setAssets(nextAssets);
      const reconciled = reconcileReleaseAfterStoryboardChange({
        release: releaseNodeRef.current,
        nextPositions: nextPositions,
        nextSceneCount: nextScenes.length,
        cardWidth: CARD_WIDTH,
        rootWidth: ROOT_WIDTH,
      });
      const reconciledTimeline = reconcileTimelineAfterStoryboardChange({
        timelinePreview: timelinePreviewNodeRef.current,
        nextPositions: reconciled.nodePositions,
        nextSceneCount: nextScenes.length,
        cardWidth: CARD_WIDTH,
        rootWidth: ROOT_WIDTH,
      });
      scenesRef.current = nextScenes;
      setScenes(nextScenes);
      nodePositionsRef.current = reconciledTimeline.nodePositions;
      setNodePositions(reconciledTimeline.nodePositions);
      setImageEdges(nextImageEdges);
      setVideoEdges(reconciled.videoEdges);
      setPendingConnectFrom(null);
      window.setTimeout(() => fitView(), 120);
    },
    [cleanupLocalListeners, defaultVideoDuration, fitView],
  );

  const handlePlanStoryboard = async () => {
    if (managerRunning) return;
    const clean = topicInput.trim();
    if (!clean) {
      setPlanningError(t("cf.topicPlaceholder"));
      return;
    }
    const targetProjectId = project.id;
    planningAbortRef.current?.abort();
    const controller = new AbortController();
    planningAbortRef.current = controller;

    setIsPlanning(true);
    setPlanningProgress(null);
    setPlanningError(null);

    try {
      const res = await generateToolStoryboard(
        targetProjectId,
        {
          topic: clean,
          scene_count: sceneCount,
          aspect_ratio: aspectRatio,
          character_images: resolveCharacterRefPathsForTarget(
            charactersRef.current,
            characterEdgesRef.current,
            "root",
            assetsRef.current,
          ),
        },
        {
          signal: controller.signal,
          onProgress: (info) => {
            if (
              controller.signal.aborted ||
              !isMountedRef.current ||
              activeProjectIdRef.current !== targetProjectId
            ) {
              return;
            }
            setPlanningProgress(info);
          },
        },
      );
      if (
        controller.signal.aborted ||
        !isMountedRef.current ||
        activeProjectIdRef.current !== targetProjectId
      ) {
        return;
      }
      if (res.error || !res.storyboard) {
        setPlanningError(res.error || tNow("api.failed"));
        return;
      }
      if (planningAbortRef.current === controller) {
        planningAbortRef.current = null;
      }
      await applyStoryboardPlans(res.storyboard, { keepPlanning: true });
    } finally {
      if (planningAbortRef.current === controller) {
        planningAbortRef.current = null;
      }
      if (
        !controller.signal.aborted &&
        isMountedRef.current &&
        activeProjectIdRef.current === targetProjectId
      ) {
        setIsPlanning(false);
        setPlanningProgress(null);
      }
    }
  };

  const handleCharacterFiles = async (e: ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    const charId = charUploadTargetRef.current;
    e.target.value = "";
    charUploadTargetRef.current = null;
    if (managerRunning || !files || files.length === 0 || !charId) return;

    const targetProjectId = project.id;
    const picked = Array.from(files);
    setUploadingCharId(charId);
    const uploaded: CinemaFlowMediaRef[] = [];
    for (const file of picked) {
      const res = await uploadGatewayFile({
        recipient: "owner",
        threadId: targetProjectId,
        file,
      });
      if (!isMountedRef.current || activeProjectIdRef.current !== targetProjectId) return;
      if (res.error || !res.file_path) {
        toast(res.error || tNow("api.failed"));
        continue;
      }
      uploaded.push({
        id: newUuid(),
        file_path: res.file_path,
        created_at: new Date().toISOString(),
      });
    }
    if (!isMountedRef.current || activeProjectIdRef.current !== targetProjectId) return;
    setUploadingCharId(null);
    if (uploaded.length > 0) {
      setCharacters((prev) =>
        prev.map((c) => {
          if (c.id !== charId) return c;
          const seen = new Set(c.images.map((img) => img.file_path));
          const merged = [...c.images];
          for (const up of uploaded) {
            if (!seen.has(up.file_path)) {
              seen.add(up.file_path);
              merged.push(up);
            }
          }
          return { ...c, images: merged };
        }),
      );
    }
  };

  const handleUpdateSceneDuration = (sceneIdx: number, dur: number) => {
    if (managerRunning) return;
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

  const handleUpdateFramePrompt = (
    sceneIdx: number,
    frameType: "start" | "end",
    value: string,
  ) => {
    if (managerRunning) return;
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
    if (managerRunning) return;
    setScenes((prev) =>
      prev.map((s, idx) =>
        idx === sceneIdx ? { ...s, video: { ...s.video, customVideoPrompt: value } } : s,
      ),
    );
  };

  const handleUpdateAssetPrompt = (assetIdx: number, value: string) => {
    if (managerRunning) return;
    setAssets((prev) =>
      prev.map((a, idx) => (idx === assetIdx ? { ...a, prompt: value } : a)),
    );
  };

  const handleImportJsonFile = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file || managerRunning || isPlanning) return;
    const targetProjectId = project.id;
    const importProjectId = project.id;
    const reader = new FileReader();
    reader.onload = () => {
      void (async () => {
        try {
          const document = JSON.parse(String(reader.result ?? ""));
          if (document?.format === "cinemaflow-canvas-v1") {
            const state = document.canvas;
            if (!state || !Array.isArray(state.scenes) || !state.scenes.every(
              (scene: unknown) => scene && typeof scene === "object" && "plan" in scene && "startFrame" in scene && "endFrame" in scene && "video" in scene,
            )) throw new Error("Invalid CinemaFlow canvas backup");
            if (!isMountedRef.current || activeProjectIdRef.current !== importProjectId || managerRunningRef.current) throw new Error("Stop production before importing a canvas backup");
            const next = hydrateState(state);
            const snapshot = buildPersistableSnapshot(next);
            const saved = await saveSnapshotNow(snapshot, JSON.stringify(snapshot));
            if (!isMountedRef.current || activeProjectIdRef.current !== importProjectId) return;
            if (!saved.project) throw new Error(saved.error || tNow("api.failed"));
            const restored = hydrateState(saved.project.state);
            setTopicInput(restored.topicInput);
            setSceneCount(restored.sceneCount);
            setAspectRatio(restored.aspectRatio);
            setGenCountPerNode(restored.genCountPerNode);
            setVideoAspectRatio(restored.videoAspectRatio ?? "9:16");
            setVideoGenCountPerNode(restored.videoGenCountPerNode ?? 1);
            setDefaultVideoDuration(restored.defaultVideoDuration);
            setDeskQualityTier(restored.deskQualityTier);
            setDeskQaMode(restored.deskQaMode);
            setCharacters(restored.characters ?? []);
            setCharacterEdges(restored.characterEdges ?? []);
            const nextAssets = restored.assets ?? [];
            assetsRef.current = nextAssets;
            setAssets(nextAssets);
            setStoryboard(restored.storyboard);
            scenesRef.current = restored.scenes;
            setScenes(restored.scenes);
            nodePositionsRef.current = restored.nodePositions;
            setNodePositions(restored.nodePositions);
            setImageEdges(restored.imageEdges ?? []);
            setVideoEdges(restored.videoEdges ?? []);
            setReleaseNode(restored.release ?? null);
            setTimelinePreviewNode(restored.timelinePreview ?? null);
            setPreviewMedia(null);
            setCandidateModal(null);
            window.setTimeout(() => fitView(), 120);
            setJsonStatus({ type: "ok", text: `Imported ${next.scenes.length} scenes with resource paths.` });
            return;
          }
          const { topic: nextTopic, storyboard: importedStoryboard } = parseImportedStoryboardJson(
            String(reader.result ?? ""),
            topicInput || project.name,
            defaultVideoDuration,
          );
          if (
            !isMountedRef.current ||
            activeProjectIdRef.current !== targetProjectId ||
            managerRunningRef.current
          ) {
            return;
          }
          setTopicInput(nextTopic);
          setSceneCount(
            clampSceneCount(importedStoryboard.scenes.length, importedStoryboard.scenes.length),
          );
          setPlanningError(null);
          await applyStoryboardPlans(importedStoryboard);
          if (!isMountedRef.current || activeProjectIdRef.current !== targetProjectId) return;
          const assetCount = importedStoryboard.assets?.length ?? 0;
          setJsonStatus({
            type: "ok",
            text: `Imported ${importedStoryboard.scenes.length} scenes${assetCount > 0 ? `, ${assetCount} assets` : ""}.`,
          });
        } catch (err) {
          if (!isMountedRef.current || activeProjectIdRef.current !== targetProjectId) return;
          setJsonStatus({
            type: "err",
            text: err instanceof Error ? err.message : "Invalid JSON",
          });
        }
      })();
    };
    reader.readAsText(file);
  };

  const handleExportJson = () => {
    if (scenes.length === 0 && characters.every((c) => c.images.length === 0) && assets.length === 0) {
      setJsonStatus({ type: "err", text: "No scenes to export yet." });
      return;
    }
    const payload = {
      format: "cinemaflow-canvas-v1",
      canvas: persistableSnapshot,
      topic: topicInput || project.name,
      sceneCount: scenes.length,
      exportedAt: new Date().toISOString(),
      ...(assets.length > 0
        ? {
            assets: assets.map((a) => ({
              id: a.id,
              nameVi: a.nameVi,
              kind: a.kind,
              prompt: a.prompt,
              ...(a.usesCharacterRef !== undefined ? { usesCharacterRef: a.usesCharacterRef } : {}),
            })),
          }
        : {}),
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
      imageEdges,
    };
    triggerJsonDownload(payload, `${project.name.replace(/[^a-zA-Z0-9_-]+/g, "_")}_canvas.json`);
    setJsonStatus({ type: "ok", text: `Exported ${scenes.length} scenes.` });
  };

  const handleToggleManager = async () => {
    const targetProjectId = project.id;
    const stopping = managerRunning;
    setManagerBusy(true);
    try {
      if (stopping) {
        const result = await controlCinemaManager(targetProjectId, "stop");
        if (!isMountedRef.current || activeProjectIdRef.current !== targetProjectId) return;
        if (result.error) {
          toast(result.error);
          return;
        }
        const freshRes = await getToolProject(targetProjectId);
        if (!isMountedRef.current || activeProjectIdRef.current !== targetProjectId) return;
        if (freshRes.project) {
          applyServerProjectSnapshot(freshRes.project);
          setManager(freshRes.project.manager ?? result.manager);
        } else {
          setManager(result.manager);
        }
        window.dispatchEvent(new Event("cinemaflow:conversation-updated"));
        return;
      }

      const clampedTimeout = clampManagerTimeout(
        timeoutDraft.trim() !== "" && Number.isFinite(Number(timeoutDraft))
          ? Number(timeoutDraft)
          : managerTimeoutSeconds,
        DEFAULT_MANAGER_TIMEOUT_SECONDS,
      );
      const timeoutChanged = clampedTimeout !== managerTimeoutSeconds;
      setManagerTimeoutSeconds(clampedTimeout);
      setTimeoutDraft(String(clampedTimeout));

      const clampedQaPassScore = clampQaPassScore(
        qaPassScoreDraft.trim() !== "" && Number.isFinite(Number(qaPassScoreDraft))
          ? Number(qaPassScoreDraft)
          : qaPassScore,
        DEFAULT_QA_PASS_SCORE,
      );
      const qaPassScoreChanged = clampedQaPassScore !== qaPassScore;
      setQaPassScore(clampedQaPassScore);
      setQaPassScoreDraft(String(clampedQaPassScore));

      const nextSnapshot = buildPersistableSnapshot({
        ...persistableSnapshotRef.current,
        managerTimeoutSeconds: clampedTimeout,
        qaPassScore: clampedQaPassScore,
      });
      const nextJson = JSON.stringify(nextSnapshot);

      if (
        timeoutChanged ||
        qaPassScoreChanged ||
        nextJson !== lastSavedSnapshotRef.current ||
        saveStatus !== "saved"
      ) {
        const saved = await saveSnapshotNow(nextSnapshot, nextJson);
        if (!isMountedRef.current || activeProjectIdRef.current !== targetProjectId) return;
        if (saved.error || !saved.project) {
          toast(saved.error || tNow("api.failed"));
          return;
        }
      }

      const result = await controlCinemaManager(targetProjectId, "start", {
        controller_recipient: controllerRecipient || null,
      });
      if (!isMountedRef.current || activeProjectIdRef.current !== targetProjectId) return;
      if (result.error) {
        toast(result.error);
        return;
      }
      setManager(result.manager);
      window.dispatchEvent(new Event("cinemaflow:conversation-updated"));
    } finally {
      if (isMountedRef.current && activeProjectIdRef.current === targetProjectId) {
        setManagerBusy(false);
      }
    }
  };

  const getFallbackNodePos = useCallback((nodeKey: string): CinemaFlowNodePosition => {
    const a = computeLayoutAnchors(scenesRef.current.length || 1, assetsRef.current.length);
    if (nodeKey === "config") return { x: a.leftConfigX, y: a.rootY };
    if (isCharacterNodeKey(nodeKey)) {
      const m = /^character_(\d+)$/.exec(normalizeCharacterNodeKey(nodeKey));
      const idx = m ? Number(m[1]) : 0;
      return { x: a.charX + idx * (CARD_WIDTH + COL_GAP), y: a.charY };
    }
    if (nodeKey === "root") return { x: a.rootX, y: a.rootY };
    if (nodeKey === "config_video") {
      return { x: a.rootX + ROOT_WIDTH + COL_GAP, y: a.rootY };
    }

    const assetParsed = parseAssetNodeKey(nodeKey);
    if (assetParsed) {
      return {
        x: a.assetsStartX + assetParsed.index * (CARD_WIDTH + COL_GAP),
        y: a.tierAssetY,
      };
    }
    const frameParsed = parseFrameNodeKey(nodeKey);
    if (frameParsed) {
      return {
        x: a.startX + frameParsed.index * (CARD_WIDTH + COL_GAP),
        y: frameParsed.type === "start" ? a.tierStartY : a.tierEndY,
      };
    }
    const vidParsed = parseVideoNodeKey(nodeKey);
    if (vidParsed) {
      return {
        x: a.startX + vidParsed.index * (CARD_WIDTH + COL_GAP),
        y: a.tierVideoY,
      };
    }
    const branchMatch = /^branch_(\d+)$/.exec(nodeKey);
    if (branchMatch) {
      return {
        x: a.startX + Number(branchMatch[1]) * (CARD_WIDTH + COL_GAP),
        y: a.tierBranchY,
      };
    }
    return { x: 0, y: 0 };
  }, []);

  const getNodePos = useCallback(
    (nodeKey: string): CinemaFlowNodePosition =>
      nodePositions[nodeKey] ?? getFallbackNodePos(nodeKey),
    [getFallbackNodePos, nodePositions],
  );

  const getPortWorldPos = useCallback(
    (nodeKey: string, side: "in" | "out", targetKey?: string): CinemaFlowNodePosition => {
      const pos = getNodePos(nodeKey);
      if (side === "in" && nodeKey === "root") {
        return {
          x: pos.x + Math.round(ROOT_WIDTH / 2),
          y: pos.y,
        };
      }
      if (side === "in" && isBranchNodeKey(nodeKey)) {
        return {
          x: pos.x,
          y: pos.y + Math.round(BRANCH_HEIGHT / 2),
        };
      }
      if (side === "out" && (isCharacterNodeKey(nodeKey) || parseAssetNodeKey(nodeKey))) {
        const fallbackH = parseAssetNodeKey(nodeKey) ? 276 : ROOT_HEIGHT;
        const measuredH = containerRef.current
          ? measureCanvasNodeSizes(containerRef.current)[nodeKey]?.height
          : undefined;
        const h = measuredH && measuredH > 80 ? measuredH : fallbackH;
        return {
          x: pos.x + Math.round(CARD_WIDTH / 2),
          y: pos.y + h,
        };
      }
      if (parseAssetNodeKey(nodeKey)) {
        return {
          x: pos.x,
          y: pos.y + PORT_IN_Y_OFFSET,
        };
      }
      if (
        side === "out" &&
        isVideoNodeKey(nodeKey) &&
        (isTimelineNodeKey(targetKey) || isReleaseNodeKey(targetKey))
      ) {
        return {
          x: pos.x + Math.round(CARD_WIDTH / 2),
          y: pos.y + VIDEO_HEIGHT,
        };
      }
      if (side === "in" && isTimelineNodeKey(nodeKey)) {
        return {
          x: pos.x + Math.round(TIMELINE_CARD_WIDTH / 2),
          y: pos.y,
        };
      }
      if (side === "in" && isReleaseNodeKey(nodeKey)) {
        return {
          x: pos.x + Math.round(CARD_WIDTH / 2),
          y: pos.y,
        };
      }
      return {
        x: pos.x + (side === "out" ? CARD_WIDTH : 0),
        y: pos.y + (side === "out" ? PORT_OUT_Y_OFFSET : PORT_IN_Y_OFFSET),
      };
    },
    [getNodePos],
  );

  const [connecting, setConnecting] = useState<{
    fromKey: string;
    kind: "frame" | "video" | "character";
    outSide: "right" | "bottom";
    startX: number;
    startY: number;
    curX: number;
    curY: number;
    startClientX: number;
    startClientY: number;
  } | null>(null);
  const [hoveredInPort, setHoveredInPort] = useState<string | null>(null);

  const tryAddCharacterEdge = useCallback(
    (fromKey: string, toKey: string, outSide?: "right" | "bottom") => {
      const normalizedFrom = normalizeCharacterNodeKey(fromKey);
      if (
        outSide === "bottom" ||
        !isValidCharacterTargetKey(toKey, {
          sceneCount: scenesRef.current.length,
          assetCount: assetsRef.current.length,
          isIngredients,
        })
      ) {
        toast(tNow("cf.edgeIncompatible"));
        return;
      }
      const current = characterEdgesRef.current;
      if (current.some((e) => e.from === normalizedFrom && e.to === toKey)) {
        toast(tNow("cf.edgeAlreadyExists"));
        return;
      }
      const nextCharEdges = [...current, { id: newUuid(), from: normalizedFrom, to: toKey }];
      setCharacterEdges(nextCharEdges);
      const charCount = resolveCharacterRefPathsForTarget(
        charactersRef.current,
        nextCharEdges,
        toKey,
        assetsRef.current,
      ).length;
      if (isVideoNodeKey(toKey) && charCount + (isIngredients ? 1 : 2) > MAX_VIDEO_REF_PATHS) {
        toast(tNow("cf.edgeMaxRefsWarn", { max: MAX_VIDEO_REF_PATHS }));
      }
    },
    [isIngredients],
  );

  const handleMouseDownCanvas = (e: ReactMouseEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;
    if (target.closest("[data-port-out]") || target.closest("[data-port-in]")) {
      return;
    }
    if (pendingConnectFrom) {
      setPendingConnectFrom(null);
    }
    const dragHandle = target.closest("[data-drag-node]") as HTMLElement | null;
    if (dragHandle && !deskRunning) {
      const nodeKey = dragHandle.getAttribute("data-drag-node");
      if (nodeKey) {
        const cur = getNodePos(nodeKey);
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
      target.closest("a") ||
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

  const {
    handleTouchStartCanvas,
    handleTouchMoveCanvas,
    handleTouchEndCanvas,
  } = useCanvasTouchGestures({
    containerRef,
    transform,
    setTransform,
    getNodePos,
    setNodePositions,
    activeDragNodeRef,
    isPanningRef,
    panStartRef,
    canDragNodes: !deskRunning,
  });

  const handleMouseMoveCanvas = (e: ReactMouseEvent<HTMLDivElement>) => {
    if (connecting && containerRef.current) {
      const rect = containerRef.current.getBoundingClientRect();
      const worldX = (e.clientX - rect.left - transform.x) / transform.zoom;
      const worldY = (e.clientY - rect.top - transform.y) / transform.zoom;
      setConnecting((prev) => (prev ? { ...prev, curX: worldX, curY: worldY } : prev));
      const el = document.elementFromPoint(e.clientX, e.clientY)?.closest("[data-port-in]");
      const candidateTo = el?.getAttribute("data-port-in") ?? null;
      const isCompatible =
        candidateTo !== null &&
        candidateTo !== connecting.fromKey &&
        (connecting.kind === "character"
          ? isValidCharacterTargetKey(candidateTo, {
              sceneCount: scenesRef.current.length,
              assetCount: assetsRef.current.length,
              isIngredients,
            })
          : connecting.outSide === "bottom"
            ? isReleaseNodeKey(candidateTo) || isTimelineNodeKey(candidateTo)
            : connecting.kind === "video"
              ? isVideoNodeKey(candidateTo)
              : isFrameNodeKey(candidateTo));
      setHoveredInPort(isCompatible ? candidateTo : null);
      return;
    }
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

  const handleMouseUpCanvas = (e?: ReactMouseEvent<HTMLDivElement>) => {
    if (connecting) {
      let toKey: string | null = null;
      if (e) {
        const direct = (e.target as HTMLElement | null)?.closest("[data-port-in]");
        const atPoint = document.elementFromPoint(e.clientX, e.clientY)?.closest("[data-port-in]");
        toKey = (direct ?? atPoint)?.getAttribute("data-port-in") ?? null;
      }
      if (toKey) {
        if (isCharacterNodeKey(connecting.fromKey)) {
          tryAddCharacterEdge(connecting.fromKey, toKey, connecting.outSide);
        }
        setPendingConnectFrom(null);
      } else if (
        e &&
        Math.hypot(e.clientX - connecting.startClientX, e.clientY - connecting.startClientY) < 6
      ) {
        setPendingConnectOutSide(connecting.outSide);
        setPendingConnectFrom((prev) =>
          prev === connecting.fromKey && pendingConnectOutSide === connecting.outSide
            ? null
            : connecting.fromKey,
        );
      } else {
        setPendingConnectFrom(null);
      }
      setConnecting(null);
      setHoveredInPort(null);
    }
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
      const nextZoom = Math.min(1.8, Math.max(0.2, +(prev.zoom * zoomFactor).toFixed(3)));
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

  const computeBezierWithMidpoint = (
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    vertical = false,
  ): { d: string; midX: number; midY: number } => {
    let cx1: number;
    let cy1: number;
    let cx2: number;
    let cy2: number;

    if (vertical) {
      const dy = Math.max(48, Math.abs(y2 - y1) * 0.45);
      cx1 = x1;
      cy1 = y1 + dy;
      cx2 = x2;
      cy2 = y2 - dy;
    } else if (Math.abs(x2 - x1) < 120 && Math.abs(y2 - y1) > 120) {
      cx1 = x1 + 68;
      cy1 = y1 + (y2 - y1) * 0.25;
      cx2 = x2 - 68;
      cy2 = y2 - (y2 - y1) * 0.25;
    } else if (x2 < x1 - 40) {
      const arc = Math.min(200, 75 + Math.abs(x1 - x2) * 0.08);
      cx1 = x1 + 70;
      cy1 = y1 - arc;
      cx2 = x2 - 70;
      cy2 = y2 - arc;
    } else if (x2 - x1 > CARD_WIDTH + COL_GAP + 40) {
      const arc = Math.min(200, 75 + (x2 - x1) * 0.08);
      cx1 = x1 + 70;
      cy1 = y1 + arc;
      cx2 = x2 - 70;
      cy2 = y2 + arc;
    } else {
      const dx = Math.max(45, Math.abs(x2 - x1) * 0.45);
      cx1 = x1 + dx;
      cy1 = y1;
      cx2 = x2 - dx;
      cy2 = y2;
    }

    const midX = 0.125 * x1 + 0.375 * cx1 + 0.375 * cx2 + 0.125 * x2;
    const midY = 0.125 * y1 + 0.375 * cy1 + 0.375 * cy2 + 0.125 * y2;
    return {
      d: `M ${x1} ${y1} C ${cx1} ${cy1}, ${cx2} ${cy2}, ${x2} ${y2}`,
      midX,
      midY,
    };
  };

  const renderVerticalEdge = (
    key: string,
    fromPos: CinemaFlowNodePosition,
    toPos: CinemaFlowNodePosition,
    fromW: number,
    fromH: number,
    toW: number,
    color: string,
    arrowId: string,
    muted = false,
  ) => {
    const x1 = fromPos.x + fromW / 2;
    const y1 = fromPos.y + fromH;
    const x2 = toPos.x + toW / 2;
    const y2 = toPos.y;
    const dy = Math.max(30, Math.abs(y2 - y1) * 0.5);
    const d = `M ${x1} ${y1} C ${x1} ${y1 + dy}, ${x2} ${y2 - dy}, ${x2} ${y2}`;
    return (
      <FlowGradientEdge
        key={key}
        id={key}
        d={d}
        x1={x1}
        y1={y1}
        x2={x2}
        y2={y2}
        color={color}
        strokeWidth={2.2}
        strokeDasharray={muted ? "5 5" : undefined}
        markerEnd={`url(#cf-arrow-${arrowId})`}
        startDotRadius={3.5}
        muted={muted}
      />
    );
  };

  const rootPos = nodePositions.root ?? getFallbackNodePos("root");
  const imgCfgPos = nodePositions.config ?? getFallbackNodePos("config");
  const vidCfgPos = nodePositions.config_video ?? getFallbackNodePos("config_video");

  const editableCharacterEdgeGeoms = useMemo(() => {
    const charMap = new Map(characters.map((c) => [c.id, c]));
    return characterEdges
      .filter((edge) => {
        if (!charMap.has(normalizeCharacterNodeKey(edge.from))) return false;
        return isValidCharacterTargetKey(edge.to, {
          sceneCount: scenes.length,
          assetCount: assets.length,
          isIngredients,
        });
      })
      .map((edge) => {
        const fromId = normalizeCharacterNodeKey(edge.from);
        const fromChar = charMap.get(fromId);
        const p1 = getPortWorldPos(fromId, "out");
        const p2 = getPortWorldPos(edge.to, "in");
        let geom: { d: string; midX: number; midY: number };
        if (edge.to === "root") {
          const cx1 = p1.x + Math.max(55, Math.abs(p2.x - p1.x) * 0.45);
          const cy1 = p1.y;
          const cx2 = p2.x;
          const cy2 = p2.y - Math.max(55, Math.abs(p2.y - p1.y) * 0.45);
          geom = {
            d: `M ${p1.x} ${p1.y} C ${cx1} ${cy1}, ${cx2} ${cy2}, ${p2.x} ${p2.y}`,
            midX: 0.125 * p1.x + 0.375 * cx1 + 0.375 * cx2 + 0.125 * p2.x,
            midY: 0.125 * p1.y + 0.375 * cy1 + 0.375 * cy2 + 0.125 * p2.y,
          };
        } else {
          geom = computeBezierWithMidpoint(p1.x, p1.y, p2.x, p2.y);
        }
        const toAssetIdx = parseAssetNodeKey(edge.to);
        const toBranch = parseBranchNodeKey(edge.to);
        const toLabel =
          edge.to === "root"
            ? t("cf.rootTitle")
            : toAssetIdx !== null
              ? assets[toAssetIdx.index]?.nameVi ?? edge.to
              : toBranch !== null
                ? `${scenes[toBranch.index]?.plan.id ?? `S${String(toBranch.index + 1).padStart(2, "0")}`} Branch`
                : formatNodeLabel(edge.to, scenes, assets, isIngredients);
        return {
          edge,
          ...geom,
          p1,
          p2,
          fromLabel: fromChar?.nameVi ?? fromId,
          toLabel,
        };
      });
  }, [assets, characterEdges, characters, getPortWorldPos, isIngredients, scenes, t]);

  const svgDimensions = useMemo(() => {
    let maxX = scenes.length * (CARD_WIDTH + COL_GAP) + 1600;
    let maxY = 3200;
    for (const pos of Object.values(nodePositions)) {
      if (pos.x + 800 > maxX) maxX = pos.x + 800;
      if (pos.y + 800 > maxY) maxY = pos.y + 800;
    }
    return {
      width: Math.max(12000, maxX),
      height: Math.max(5000, maxY),
    };
  }, [nodePositions, scenes.length]);

  const deskReferenceEdgeGeoms = useMemo(() => {
    const state = project.state as { deskReferenceEdges?: unknown } | null;
    if (!Array.isArray(state?.deskReferenceEdges)) return [];
    return state.deskReferenceEdges.flatMap((edge: unknown) => {
      if (!edge || typeof edge !== "object") return [];
      const { assetId, from, to, position } = edge as Record<string, unknown>;
      if (
        typeof assetId !== "string" ||
        typeof from !== "string" ||
        typeof to !== "string" ||
        typeof position !== "number" ||
        !/^video_\d+$/.test(to) ||
        !scenes[Number(to.slice(6))]
      ) return [];
      const frame = parseFrameNodeKey(from);
      if (from !== "root" && (!frame || !scenes[frame.index])) return [];
      const source = isIngredients && frame?.type === "end" ? `start_${frame.index}` : from;
      const start = getPortWorldPos(source, "out");
      const end = getPortWorldPos(to, "in");
      return [{ assetId, to, position, start, end, d: computeBezierWithMidpoint(start.x, start.y, end.x, end.y).d }];
    });
  }, [getPortWorldPos, isIngredients, project.state, scenes]);

  const editableImageEdgeGeoms = useMemo(
    () =>
      imageEdges
        .filter((edge) => {
          const fromAsset = parseAssetNodeKey(edge.from);
          const fromFrame = parseFrameNodeKey(edge.from);
          const toFrame = parseFrameNodeKey(edge.to);
          const validFrom = Boolean(
            (fromAsset && assets[fromAsset.index]) || (fromFrame && scenes[fromFrame.index]),
          );
          return Boolean(validFrom && toFrame && scenes[toFrame.index]);
        })
        .map((edge) => {
          const fromAsset = parseAssetNodeKey(edge.from);
          const fromFrame = parseFrameNodeKey(edge.from);
          const toFrame = parseFrameNodeKey(edge.to);
          const fromPos = getNodePos(edge.from);
          const toPos = getNodePos(edge.to);
          const isDirectDownward =
            Boolean(fromFrame) &&
            Math.abs(fromPos.x - toPos.x) < 120 &&
            toPos.y >= fromPos.y + FRAME_HEIGHT - 20;

          let p1: CinemaFlowNodePosition;
          let p2: CinemaFlowNodePosition;
          let d: string;

          if (isDirectDownward) {
            p1 = { x: fromPos.x + CARD_WIDTH / 2, y: fromPos.y + FRAME_HEIGHT };
            p2 = { x: toPos.x + CARD_WIDTH / 2, y: toPos.y };
            const dy = Math.max(30, Math.abs(p2.y - p1.y) * 0.5);
            d = `M ${p1.x} ${p1.y} C ${p1.x} ${p1.y + dy}, ${p2.x} ${p2.y - dy}, ${p2.x} ${p2.y}`;
          } else {
            p1 = getPortWorldPos(edge.from, "out");
            p2 = getPortWorldPos(edge.to, "in");
            d = computeBezierWithMidpoint(p1.x, p1.y, p2.x, p2.y).d;
          }

          const isSameColStartEnd = Boolean(
            fromFrame &&
              toFrame &&
              fromFrame.index === toFrame.index &&
              fromFrame.type === "start" &&
              toFrame.type === "end",
          );
          const color = fromAsset
            ? "#14b8a6"
            : isSameColStartEnd
              ? "#a855f7"
              : "var(--color-ok)";
          const arrowId = fromAsset ? "teal" : isSameColStartEnd ? "purple" : "ok";
          return {
            edge,
            d,
            p1,
            p2,
            color,
            arrowId,
          };
        }),
    [assets, getNodePos, getPortWorldPos, imageEdges, scenes],
  );

  const editableVideoEdgeGeoms = useMemo(
    () =>
      videoEdges
        .filter((edge) => {
          const fromAsset = parseAssetNodeKey(edge.from);
          const f = parseVideoNodeKey(edge.from);
          const validFrom = Boolean(
            (fromAsset && assets[fromAsset.index]) || (f && scenes[f.index]),
          );
          if (!validFrom) return false;
          if (isReleaseNodeKey(edge.to)) return Boolean(releaseNode);
          if (isTimelineNodeKey(edge.to)) return Boolean(timelinePreviewNode);
          const tNode = parseVideoNodeKey(edge.to);
          return Boolean(tNode && scenes[tNode.index]);
        })
        .map((edge) => {
          const fromAsset = parseAssetNodeKey(edge.from);
          const isTimeline = isTimelineNodeKey(edge.to);
          const isRelease = isReleaseNodeKey(edge.to);
          const isDelivery = isTimeline || isRelease;
          const p1 = getPortWorldPos(edge.from, "out", edge.to);
          const p2 = getPortWorldPos(edge.to, "in");
          const { d } = computeBezierWithMidpoint(p1.x, p1.y, p2.x, p2.y, isDelivery);
          return {
            edge,
            d,
            midX: Math.round((p1.x + p2.x) / 2),
            midY: Math.round((p1.y + p2.y) / 2),
            p1,
            p2,
            color:
              fromAsset !== null
                ? "#14b8a6"
                : isTimeline
                  ? "#38bdf8"
                  : isRelease
                    ? "#34d399"
                    : "#a855f7",
            arrowId:
              fromAsset !== null
                ? "teal"
                : isTimeline
                  ? "sky"
                  : isRelease
                    ? "emerald"
                    : "purple",
          };
        }),
    [assets, getPortWorldPos, releaseNode, scenes, timelinePreviewNode, videoEdges],
  );

  async function approveNodeResource(targetKey: string, file: File | string) {
    if (deskRunning) return;
    const targetProject = project.id;
    const assetMatch = /^asset_(\d+)$/.exec(targetKey);
    const sceneMatch = /^(\d+):(startFrame|endFrame|video)$/.exec(targetKey);
    const wasActive = assetMatch
      ? Boolean(assetsRef.current[Number(assetMatch[1])]?.isGenerating)
      : sceneMatch
        ? sceneMatch[2] === "video"
          ? Boolean(scenesRef.current[Number(sceneMatch[1])]?.video.isRendering)
          : Boolean(
              scenesRef.current[Number(sceneMatch[1])]?.[
                sceneMatch[2] as "startFrame" | "endFrame"
              ].isGenerating,
            )
        : false;

    setApprovingNode(targetKey);
    try {
      let path: string;
      if (typeof file === "string") {
        path = file;
      } else {
        const upload = await uploadGatewayFile({ recipient: "owner", threadId: targetProject, file });
        if (!isMountedRef.current || activeProjectIdRef.current !== targetProject) return;
        if (upload.error || !upload.file_path) {
          toast(t("common.errorPrefix", { err: upload.error || t("api.failed") }));
          return;
        }
        path = upload.file_path;
        if (!managerRunningRef.current && serializedSnapshotRef.current !== lastSavedSnapshotRef.current) {
          const flushed = await saveSnapshotNow(
            persistableSnapshotRef.current,
            serializedSnapshotRef.current,
          );
          if (!isMountedRef.current || activeProjectIdRef.current !== targetProject) return;
          if (flushed.error) {
            if (flushed.error === "revision_conflict") {
              const { project: fresh } = await getToolProject(targetProject);
              if (!isMountedRef.current || activeProjectIdRef.current !== targetProject) return;
              if (fresh && (fresh.state_revision ?? 0) >= (stateRevisionRef.current ?? 0)) {
                applyServerProjectSnapshot(fresh);
                setManager(fresh.manager);
              }
            }
            toast(t("common.errorPrefix", { err: flushed.error }));
            return;
          }
        }
      }
      const result = await approveCinemaResource(targetProject, targetKey, path, typeof file !== "string");
      if (!isMountedRef.current || activeProjectIdRef.current !== targetProject) return;
      if (result.error) {
        toast(t("common.errorPrefix", { err: result.error }));
        return;
      }

      setCandidateModal(null);
      if (assetMatch) {
        const idx = Number(assetMatch[1]);
        const nextAssets = assetsRef.current.map((asset, i) => {
          if (i !== idx) return asset;
          const picked =
            asset.candidates.find((c) => c.file_path === path) ??
            ({ id: `approved_${idx}`, file_path: path } satisfies CinemaFlowMediaRef);
          return { ...asset, selected: picked, candidates: [], isGenerating: false, error: null };
        });
        assetsRef.current = nextAssets;
        setAssets(nextAssets);
        const picked = nextAssets[idx]?.selected ?? null;
        if (picked) {
          const prevSaved = lastSavedSnapshotObjRef.current;
          const nextSaved: CinemaFlowProjectState = {
            ...prevSaved,
            assets: (prevSaved.assets ?? []).map((asset, i) =>
              i === idx ? { ...asset, selected: picked, candidates: [] } : asset,
            ),
          };
          const nextSavedJson = JSON.stringify(nextSaved);
          lastSavedSnapshotObjRef.current = nextSaved;
          lastSavedSnapshotRef.current = nextSavedJson;
          const nextLiveSnap = buildPersistableSnapshot({
            ...persistableSnapshotRef.current,
            assets: nextAssets,
          });
          if (JSON.stringify(nextLiveSnap) === nextSavedJson) {
            setSaveStatus("saved");
            saveStatusRef.current = "saved";
          }
        }
      } else if (sceneMatch) {
        const idx = Number(sceneMatch[1]);
        const node = sceneMatch[2] as "startFrame" | "endFrame" | "video";
        const nextScenes = scenesRef.current.map((scene, i) => {
          if (i !== idx) return scene;
          if (node === "video") {
            const picked = scene.video.candidates?.find((c) => c.file_path === path);
            return {
              ...scene,
              video: {
                ...scene.video,
                file_path: path,
                muse_recipient: picked?.muse_recipient ?? scene.video.muse_recipient,
                muse_name: picked?.muse_name ?? scene.video.muse_name,
                candidates: [],
                isRendering: false,
                error: null,
              },
            };
          }
          const base = scene[node];
          const picked =
            base.candidates.find((c) => c.file_path === path) ??
            ({ id: `approved_${idx}_${node}`, file_path: path } satisfies CinemaFlowMediaRef);
          return {
            ...scene,
            [node]: {
              ...base,
              selected: picked,
              ...(node === "startFrame" && base.selectedImages !== undefined
                ? { selectedImages: [picked] }
                : {}),
              candidates: [],
              isGenerating: false,
              error: null,
            },
          };
        });
        scenesRef.current = nextScenes;
        setScenes(nextScenes);
        const updatedScene = nextScenes[idx];
        if (updatedScene) {
          const prevSaved = lastSavedSnapshotObjRef.current;
          const nextSaved: CinemaFlowProjectState = {
            ...prevSaved,
            scenes: prevSaved.scenes.map((scene, i) => {
              if (i !== idx) return scene;
              if (node === "video") {
                return {
                  ...scene,
                  video: {
                    ...toPersistedVideo(updatedScene.video, scene.plan.videoPrompt),
                    customVideoPrompt: scene.video.customVideoPrompt ?? scene.plan.videoPrompt,
                  },
                };
              }
              return {
                ...scene,
                [node]: {
                  ...toPersistedFrame(updatedScene[node]),
                  prompt: scene[node].prompt,
                  ...(node === "startFrame"
                    ? { isExactVisualReuse: Boolean(updatedScene.startFrame.isExactVisualReuse) }
                    : {}),
                },
              };
            }),
          };
          const nextSavedJson = JSON.stringify(nextSaved);
          lastSavedSnapshotObjRef.current = nextSaved;
          lastSavedSnapshotRef.current = nextSavedJson;
          const nextLiveSnap = buildPersistableSnapshot({
            ...persistableSnapshotRef.current,
            scenes: nextScenes,
          });
          if (JSON.stringify(nextLiveSnap) === nextSavedJson) {
            setSaveStatus("saved");
            saveStatusRef.current = "saved";
          }
        }
      }
      if (wasActive) {
        toast(t("cf.earlyApprovedToast"));
      }

      const { project: fresh } = await getToolProject(targetProject);
      if (!fresh || !isMountedRef.current || activeProjectIdRef.current !== targetProject) return;
      if ((fresh.state_revision ?? 0) < (stateRevisionRef.current ?? 0)) return;
      applyServerProjectSnapshot(fresh);
      setManager(fresh.manager);
      onProjectUpdatedRef.current(fresh);
      window.dispatchEvent(new Event("cinemaflow:conversation-updated"));
    } finally {
      setApprovingNode(null);
    }
  }

  const [deletingCandidate, setDeletingCandidate] = useState(false);

  async function deleteCandidateOption(target: NonNullable<typeof candidateModal>) {
    if (managerRunningRef.current || approvingNode !== null || deletingCandidate) return;
    const snapshot = persistableSnapshotRef.current;
    const matches = (candidate: CinemaFlowMediaRef) =>
      candidate.id === target.candidate.id && candidate.file_path === target.candidate.file_path;

    let candidates: CinemaFlowMediaRef[] | undefined;
    let isApproved = false;
    if (target.kind === "asset") {
      const a = snapshot.assets?.[target.assetIndex];
      isApproved = Boolean(a?.selected?.file_path);
      candidates = a?.candidates;
    } else if (target.kind === "video") {
      const v = snapshot.scenes[target.sceneIndex]?.video;
      isApproved = Boolean(v?.file_path);
      candidates = v?.candidates;
    } else {
      const frameKey = target.frameType === "end" ? "endFrame" : "startFrame";
      const f = snapshot.scenes[target.sceneIndex]?.[frameKey];
      isApproved = !(isIngredients && target.frameType === "start") && Boolean(f?.selected?.file_path);
      candidates = f?.candidates;
    }
    if (isApproved) return;

    const deletedIndex = candidates?.findIndex(matches) ?? -1;
    if (deletedIndex < 0) return;

    deletedCandidateIdsRef.current.add(target.candidate.id);
    if (target.candidate.file_path) {
      deletedCandidatePathsRef.current.add(target.candidate.file_path);
    }

    const next =
      target.kind === "asset"
        ? {
            ...snapshot,
            assets: (snapshot.assets ?? []).map((asset, index) =>
              index === target.assetIndex
                ? { ...asset, candidates: asset.candidates.filter((c) => !matches(c)) }
                : asset,
            ),
          }
        : target.kind === "video"
          ? {
              ...snapshot,
              scenes: snapshot.scenes.map((scene, index) =>
                index === target.sceneIndex
                  ? {
                      ...scene,
                      video: {
                        ...scene.video,
                        candidates: (scene.video.candidates ?? []).filter((c) => !matches(c)),
                      },
                    }
                  : scene,
              ),
            }
          : {
              ...snapshot,
              scenes: snapshot.scenes.map((scene, index) => {
                if (index !== target.sceneIndex) return scene;
                const frameKey = target.frameType === "end" ? "endFrame" : "startFrame";
                return {
                  ...scene,
                  [frameKey]: {
                    ...scene[frameKey],
                    candidates: scene[frameKey].candidates.filter((c) => !matches(c)),
                  },
                };
              }),
            };

    setDeletingCandidate(true);
    try {
      const { project: saved, error } = await saveSnapshotNow(next, JSON.stringify(next));
      if (!isMountedRef.current || activeProjectIdRef.current !== project.id) return;
      if (!saved || error) {
        toast(t("common.errorPrefix", { err: error || t("api.failed") }));
        return;
      }
      applyServerProjectSnapshot(saved);
      const savedState = hydrateState(saved.state, isIngredients);
      const remaining =
        target.kind === "asset"
          ? savedState.assets?.[target.assetIndex]?.candidates
          : target.kind === "video"
            ? savedState.scenes[target.sceneIndex]?.video.candidates
            : savedState.scenes[target.sceneIndex]?.[
                target.frameType === "end" ? "endFrame" : "startFrame"
              ].candidates;
      if (remaining?.some(matches)) {
        toast(
          lang === "vi"
            ? "Node đang cập nhật. Anh thử xóa lại sau."
            : "This node is updating. Try deleting again shortly.",
        );
        return;
      }
      const available = remaining ?? [];
      const candidateIndex = candidateIndexAfterDeletion(available, deletedIndex);
      const candidate = available[candidateIndex];
      setCandidateModal((current) => {
        if (!current) return null;
        const sameTarget =
          current === target ||
          (current.kind === target.kind &&
            current.candidate.id === target.candidate.id &&
            current.candidate.file_path === target.candidate.file_path);
        if (!sameTarget) return current;
        return candidate ? { ...target, candidateIndex, candidate } : null;
      });
    } finally {
      if (isMountedRef.current) setDeletingCandidate(false);
    }
  }

  function renderNodeUpload(targetKey: string) {
    if (deskRunning) return null;
    return (
      <CanvasImageUploadButton
        busy={approvingNode === targetKey}
        disabled={approvingNode !== null}
        onClick={() => {
          uploadNodeTarget.current = targetKey;
          uploadNodeInput.current?.click();
        }}
      />
    );
  }

  const candidateTarget = candidateModal
    ? candidateModal.kind === "asset"
      ? `asset_${candidateModal.assetIndex}`
      : `${candidateModal.sceneIndex}:${candidateModal.kind === "video" ? "video" : candidateModal.frameType === "start" ? "startFrame" : "endFrame"}`
    : null;
  const canApproveCandidate =
    Boolean(candidateModal) &&
    !deskRunning &&
    candidateTarget !== null &&
    approvingNode === null &&
    !deletingCandidate &&
    !llmImageBusy;
  const candidateApproved = Boolean(
    candidateModal &&
      (candidateModal.kind === "asset"
        ? assets[candidateModal.assetIndex]?.selected?.file_path
        : candidateModal.kind === "video"
          ? scenes[candidateModal.sceneIndex]?.video.file_path
          : !(isIngredients && candidateModal.frameType === "start") &&
            scenes[candidateModal.sceneIndex]?.[
              candidateModal.frameType === "end" ? "endFrame" : "startFrame"
            ].selected?.file_path),
  );
  const canDeleteCandidate =
    Boolean(candidateModal) &&
    !candidateApproved &&
    !managerRunning &&
    approvingNode === null &&
    !deletingCandidate &&
    !llmImageBusy;

  useEffect(() => {
    if (candidateModal && !activePreview) {
      setCandidateModal(null);
    }
  }, [candidateModal, activePreview]);

  useCandidateModalShortcuts({
    open: Boolean(candidateModal && activePreview),
    canApprove: canApproveCandidate,
    canDelete: canDeleteCandidate,
    onApprove: () => {
      if (!candidateModal || !candidateTarget || !canApproveCandidate) return;
      void approveNodeResource(candidateTarget, candidateModal.candidate.file_path);
    },
    onDelete: () => {
      if (!candidateModal || !canDeleteCandidate) return;
      void deleteCandidateOption(candidateModal);
    },
  });

  const totalDurationSeconds = useMemo(
    () => scenes.reduce((acc, s) => acc + s.plan.durationSeconds, 0),
    [scenes],
  );

  const [pendingConnectFrom, setPendingConnectFrom] = useState<string | null>(null);
  const [pendingConnectOutSide, setPendingConnectOutSide] = useState<"right" | "bottom">("right");

  useEffect(() => {
    if (!connecting && !pendingConnectFrom) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        setConnecting(null);
        setPendingConnectFrom(null);
        setHoveredInPort(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [connecting, pendingConnectFrom]);

  const handleCharacterOutputPortMouseDown = useCallback(
    (e: ReactMouseEvent<HTMLButtonElement>, charId: string) => {
      if (managerRunning) return;
      e.stopPropagation();
      e.preventDefault();
      const startPos = getPortWorldPos(charId, "out");
      setConnecting({
        fromKey: charId,
        kind: "character",
        outSide: "right",
        startX: startPos.x,
        startY: startPos.y,
        curX: startPos.x,
        curY: startPos.y,
        startClientX: e.clientX,
        startClientY: e.clientY,
      });
    },
    [getPortWorldPos, managerRunning],
  );

  const handleAddCharacter = useCallback(() => {
    if (managerRunning) return;
    const curChars = charactersRef.current;
    const nextId = nextCharacterId(curChars);
    const numMatch = /^character_(\d+)$/.exec(nextId);
    const num = numMatch ? Number(numMatch[1]) + 1 : curChars.length + 1;
    const newChar: CinemaFlowCharacterState = {
      id: nextId,
      nameVi: tNow("cf.characterDefaultName", { index: num }),
      prompt: "",
      images: [],
    };
    setNodePositions((prev) => {
      const rootP = prev.root ?? { x: 450, y: 490 };
      let nextX = rootP.x + (ROOT_WIDTH - CARD_WIDTH) / 2;
      let nextY = Math.max(50, rootP.y - ROOT_HEIGHT - 80);
      if (curChars.length > 0) {
        let maxRight = Number.NEGATIVE_INFINITY;
        let refY = nextY;
        for (const c of curChars) {
          const p = prev[c.id];
          if (p && p.x >= maxRight) {
            maxRight = p.x;
            refY = p.y;
          }
        }
        if (Number.isFinite(maxRight)) {
          nextX = maxRight + CARD_WIDTH + COL_GAP;
          nextY = refY;
        }
      }
      return {
        ...prev,
        [nextId]: { x: nextX, y: nextY },
      };
    });
    setCharacters((prev) => [...prev, newChar]);
  }, [managerRunning]);

  const handleDeleteCharacter = useCallback(
    (charId: string) => {
      if (managerRunning) return;
      setCharacters((prev) => prev.filter((c) => c.id !== charId));
      setCharacterEdges((prev) => prev.filter((e) => e.from !== charId));
      setNodePositions((prev) => {
        if (!(charId in prev)) return prev;
        const next = { ...prev };
        delete next[charId];
        return next;
      });
      setPendingConnectFrom((prev) => (prev === charId ? null : prev));
      setConnecting((prev) => (prev?.fromKey === charId ? null : prev));
      setKocPickerCharId((prev) => (prev === charId ? null : prev));
    },
    [managerRunning],
  );

  const handleAddAsset = useCallback(() => {
    const idx = assets.length;
    const newAsset: CinemaFlowAssetState = {
      id: `asset_${Date.now().toString(36)}`,
      nameVi: `Tài sản ${idx + 1}`,
      kind: "prop",
      prompt: "",
      candidates: [],
      selected: null,
    };
    const firstCharId = charactersRef.current[0]?.id ?? "character_0";
    const charPos = getNodePos(firstCharId);
    setNodePositions((prev) => ({
      ...prev,
      [`asset_${idx}`]: {
        x: charPos.x + (idx + 1) * (CARD_WIDTH + 32),
        y: charPos.y,
      },
    }));
    setAssets((prev) => [...prev, newAsset]);
  }, [assets.length, getNodePos]);

  const handleAddReleaseNode = useCallback(() => {
    if (releaseNodeRef.current) {
      toast("Mỗi canvas chỉ được có tối đa 1 node Release.");
      return;
    }
    setNodePositions((prev) => ({
      ...prev,
      [RELEASE_NODE_KEY]: computeReleaseNodePosition(
        prev,
        scenesRef.current.length,
        CARD_WIDTH,
        ROOT_WIDTH,
      ),
    }));
    setReleaseNode({ createdAt: Date.now() });
    setVideoEdges((prev) =>
      buildAutoVideoTargetEdges({
        sceneCount: scenesRef.current.length,
        targetKey: RELEASE_NODE_KEY,
        existingEdges: prev,
        createId: newUuid,
      }),
    );
  }, []);

  const handleDeleteReleaseNode = useCallback(() => {
    setReleaseNode(null);
    setVideoEdges((prev) =>
      prev.filter((e) => e.to !== RELEASE_NODE_KEY && e.from !== RELEASE_NODE_KEY),
    );
    setNodePositions((prev) => {
      if (!(RELEASE_NODE_KEY in prev)) return prev;
      const next = { ...prev };
      delete next[RELEASE_NODE_KEY];
      return next;
    });
    setPendingConnectFrom((prev) => (isReleaseNodeKey(prev) ? null : prev));
  }, []);

  const handleConnectAllVideosToRelease = useCallback(() => {
    if (!releaseNodeRef.current) return;
    setVideoEdges((prev) =>
      buildAutoVideoTargetEdges({
        sceneCount: scenesRef.current.length,
        targetKey: RELEASE_NODE_KEY,
        existingEdges: prev,
        createId: newUuid,
      }),
    );
  }, []);

  const handleAddTimelinePreviewNode = useCallback(() => {
    if (timelinePreviewNodeRef.current) {
      toast("Mỗi canvas chỉ được có tối đa 1 node Preview Timeline.");
      return;
    }
    setNodePositions((prev) => ({
      ...prev,
      [TIMELINE_NODE_KEY]: computeTimelineNodePosition(
        prev,
        scenesRef.current.length,
        CARD_WIDTH,
        ROOT_WIDTH,
      ),
    }));
    setTimelinePreviewNode({ createdAt: Date.now() });
    setVideoEdges((prev) =>
      buildAutoVideoTargetEdges({
        sceneCount: scenesRef.current.length,
        targetKey: TIMELINE_NODE_KEY,
        existingEdges: prev,
        createId: newUuid,
      }),
    );
  }, []);

  const handleDeleteTimelinePreviewNode = useCallback(() => {
    setTimelinePreviewNode(null);
    setVideoEdges((prev) =>
      prev.filter((e) => e.to !== TIMELINE_NODE_KEY && e.from !== TIMELINE_NODE_KEY),
    );
    setNodePositions((prev) => {
      if (!(TIMELINE_NODE_KEY in prev)) return prev;
      const next = { ...prev };
      delete next[TIMELINE_NODE_KEY];
      return next;
    });
    setPendingConnectFrom((prev) => (isTimelineNodeKey(prev) ? null : prev));
  }, []);

  const handleConnectAllVideosToTimeline = useCallback(() => {
    if (!timelinePreviewNodeRef.current) return;
    setVideoEdges((prev) =>
      buildAutoVideoTargetEdges({
        sceneCount: scenesRef.current.length,
        targetKey: TIMELINE_NODE_KEY,
        existingEdges: prev,
        createId: newUuid,
      }),
    );
  }, []);

  const handleDownloadReleaseZip = useCallback(async () => {
    if (isDownloadingReleaseZip) return;
    setIsDownloadingReleaseZip(true);
    try {
      await downloadReleaseZipArchive({
        projectName: project.name,
        scenes: scenesRef.current,
        videoEdges,
      });
    } catch (err) {
      toast(err instanceof Error ? err.message : tNow("api.failed"));
    } finally {
      setIsDownloadingReleaseZip(false);
    }
  }, [isDownloadingReleaseZip, project.name, videoEdges]);

  const handleDeleteAsset = useCallback(
    (idx: number) => {
      setAssets((prev) => prev.filter((_, i) => i !== idx));
      const remappedImg = remapAssetKeysAfterDelete(idx, imageEdges, nodePositions);
      const remappedVid = remapAssetKeysAfterDelete(idx, videoEdges, {});
      setImageEdges(remappedImg.edges);
      setVideoEdges(remappedVid.edges);
      setNodePositions(remappedImg.nodePositions);
      if (pendingConnectFrom && isAssetNodeKey(pendingConnectFrom)) {
        setPendingConnectFrom(null);
      }
    },
    [imageEdges, nodePositions, pendingConnectFrom, videoEdges],
  );

  const handleConnectAssetToTarget = useCallback(
    (targetKey: string) => {
      if (deskRunning || !pendingConnectFrom) return;
      if (isCharacterNodeKey(pendingConnectFrom)) {
        tryAddCharacterEdge(pendingConnectFrom, targetKey, pendingConnectOutSide);
        setPendingConnectFrom(null);
        return;
      }
      if (isReleaseNodeKey(targetKey)) {
        if (!isVideoNodeKey(pendingConnectFrom) || pendingConnectOutSide !== "bottom") {
          toast(tNow("cf.edgeIncompatible"));
          setPendingConnectFrom(null);
          return;
        }
        setVideoEdges((prev) =>
          prev.some((e) => e.from === pendingConnectFrom && e.to === RELEASE_NODE_KEY)
            ? prev
            : [...prev, { id: newUuid(), from: pendingConnectFrom, to: RELEASE_NODE_KEY }],
        );
        setPendingConnectFrom(null);
        return;
      }
      if (isTimelineNodeKey(targetKey)) {
        if (!isVideoNodeKey(pendingConnectFrom) || pendingConnectOutSide !== "bottom") {
          toast(tNow("cf.edgeIncompatible"));
          setPendingConnectFrom(null);
          return;
        }
        setVideoEdges((prev) =>
          prev.some((e) => e.from === pendingConnectFrom && e.to === TIMELINE_NODE_KEY)
            ? prev
            : [...prev, { id: newUuid(), from: pendingConnectFrom, to: TIMELINE_NODE_KEY }],
        );
        setPendingConnectFrom(null);
        return;
      }
      if (isVideoNodeKey(targetKey) && pendingConnectOutSide === "bottom") {
        toast(tNow("cf.edgeIncompatible"));
        setPendingConnectFrom(null);
        return;
      }
      if (isVideoNodeKey(targetKey)) {
        setVideoEdges((prev) =>
          prev.some((e) => e.from === pendingConnectFrom && e.to === targetKey)
            ? prev
            : [...prev, { id: newUuid(), from: pendingConnectFrom, to: targetKey }],
        );
      } else if (isFrameNodeKey(targetKey) || (isAssetNodeKey(pendingConnectFrom) && (targetKey === "root" || isBranchNodeKey(targetKey)))) {
        setImageEdges((prev) =>
          prev.some((e) => e.from === pendingConnectFrom && e.to === targetKey)
            ? prev
            : [...prev, { id: newUuid(), from: pendingConnectFrom, to: targetKey }],
        );
      }
      setPendingConnectFrom(null);
    },
    [deskRunning, pendingConnectFrom, pendingConnectOutSide, tryAddCharacterEdge],
  );

  return (
    <div className="cf-shell">
      <input ref={uploadNodeInput} type="file" accept="image/png,image/jpeg,image/webp"
        className="cf-hidden-input"
        onChange={event => {
          const file = event.currentTarget.files?.[0];
          const targetKey = uploadNodeTarget.current;
          event.currentTarget.value = "";
          uploadNodeTarget.current = null;
          if (file && targetKey) void approveNodeResource(targetKey, file);
        }}
      />
      <input
        ref={charFileInputRef}
        type="file"
        accept="image/*"
        multiple
        className="cf-hidden-input"
        onChange={handleCharacterFiles}
      />
      <input
        ref={jsonImportInputRef}
        type="file"
        accept="application/json,.json"
        className="cf-hidden-input"
        onChange={handleImportJsonFile}
      />

      {/* Top Canvas Header */}
      <CanvasProjectHeader
        projectName={project.name}
        toolId={project.tool_id}
        saveStatus={saveStatus}
        inspectorOpen={inspectorOpen}
        onBack={() => void handleBackClick()}
        onToggleInspector={onToggleInspector}
        onAddCharacter={managerRunning ? undefined : handleAddCharacter}
        onAddAsset={managerRunning ? undefined : handleAddAsset}
        onAddTimeline={deskRunning || timelinePreviewNode ? undefined : handleAddTimelinePreviewNode}
        onAddRelease={deskRunning || releaseNode ? undefined : handleAddReleaseNode}
        doneAction={deskRunning ? null : <ProjectDoneButton project={project} onUpdated={props.onProjectUpdated} confirmChange />}
        agentName={isDesk
          ? formatDeskOperator(project)
          : manager?.active_controller_slot === 2 && secondaryControllerLabel
            ? secondaryControllerLabel
            : selectedController?.name ?? (assignedOpenai ? `${assignedOpenai.name} (${assignedOpenai.model})` : t("studio.missingAgent"))}
        isDesk={isDesk}
        deskProductionStatus={props.deskControls?.status}
        deskQualityTier={deskQualityTier}
        imageWorkers={imageMuses.length}
        videoWorkers={videoMuses.length}
        onEditAgents={onEditAgents}
        onShowRules={() => setShowKnowledgeModal(true)}
        notice={!isDesk && (secondaryControllerLabel || manager?.active_controller_slot === 2) && (
          <span className={`cf-agent-pill cf-header-notice ${manager?.active_controller_slot === 2 ? "failover-active" : "backup"}`}
            title={secondaryControllerLabel ? t("cf.secondaryControllerPill", { name: secondaryControllerLabel }) : t("cf.failoverSlotActiveNoTurns")}>
            <span>
              {manager?.active_controller_slot === 2
                ? typeof manager.secondary_turns_remaining === "number" && manager.secondary_turns_remaining > 0
                  ? t("cf.failoverSlotActive", { turns: manager.secondary_turns_remaining })
                  : t("cf.failoverSlotActiveNoTurns")
                : secondaryControllerLabel && t("cf.secondaryControllerPill", { name: secondaryControllerLabel })}
            </span>
          </span>
        )}
      />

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
        onTouchStart={handleTouchStartCanvas}
        onTouchMove={handleTouchMoveCanvas}
        onTouchEnd={handleTouchEndCanvas}
        onTouchCancel={handleTouchEndCanvas}
        onWheel={handleWheelCanvas}
      >
        <CanvasViewportControls
          zoom={transform.zoom}
          onZoom={handleZoom}
          onFit={fitView}
          onAutoArrange={deskRunning ? undefined : handleAutoArrange}
          stats={(scenes.length > 0 || assets.length > 0) && (
            <div className="cf-stats-pill">
              {assets.length > 0 && (
                <>
                  <span>
                    {t("cf.assetsCount")} <strong>{assets.length}</strong>
                  </span>
                  {scenes.length > 0 && <span className="cf-sep">|</span>}
                </>
              )}
              {scenes.length > 0 && (
                <>
                  <span>
                    {t("cf.totalDuration")} <strong>{totalDurationSeconds}s</strong>
                  </span>
                  <span className="cf-sep">|</span>
                  <span>
                    {t("cf.sceneColumns")} <strong>{scenes.length}</strong>
                  </span>
                </>
              )}
            </div>
          )}
        />
        <div
          className="cf-world"
          style={{
            transform: `translate(${transform.x}px, ${transform.y}px) scale(${transform.zoom})`,
          }}
        >
          {/* SVG Edges (read-only) */}
          <svg
            className="cf-edges-svg"
            width={svgDimensions.width}
            height={svgDimensions.height}
            style={{ width: svgDimensions.width, height: svgDimensions.height }}
          >
            <defs>
              {[
                { id: "accent", color: "var(--color-accent)" },
                { id: "busy", color: "var(--color-busy)" },
                { id: "purple", color: "#a855f7" },
                { id: "sky", color: "#38bdf8" },
                { id: "emerald", color: "#34d399" },
                { id: "ok", color: "var(--color-ok)" },
                { id: "pink", color: "#ec4899" },
                { id: "teal", color: "#14b8a6" },
                { id: "muted", color: "var(--color-ink-3)" },
              ].map((m) => (
                <marker
                  key={m.id}
                  id={`cf-arrow-${m.id}`}
                  viewBox="0 0 10 10"
                  refX="8.5"
                  refY="5"
                  markerWidth="6.5"
                  markerHeight="6.5"
                  orient="auto-start-reverse"
                >
                  <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill={m.color} />
                </marker>
              ))}
            </defs>

            {(() => {
              const rLeft = rootPos.x;
              const rRight = rootPos.x + ROOT_WIDTH;
              const rY1 = rootPos.y + 120;
              const cImgX = imgCfgPos.x + CARD_WIDTH;
              const cImgY = imgCfgPos.y + 120;
              const dx1 = Math.max(30, Math.abs(rLeft - cImgX) / 2);
              const pathImg = `M ${cImgX} ${cImgY} C ${cImgX + dx1} ${cImgY}, ${rLeft - dx1} ${rY1}, ${rLeft} ${rY1}`;

              const vCfgX = vidCfgPos.x;
              const vCfgY = vidCfgPos.y + 120;
              const dxVid = Math.max(30, Math.abs(vCfgX - rRight) / 2);
              const pathVid = `M ${vCfgX} ${vCfgY} C ${vCfgX - dxVid} ${vCfgY}, ${rRight + dxVid} ${rY1}, ${rRight} ${rY1}`;

              return (
                <g key="top-row-edges">
                  <FlowGradientEdge
                    id="top-img-cfg"
                    d={pathImg}
                    x1={cImgX}
                    y1={cImgY}
                    x2={rLeft}
                    y2={rY1}
                    color="var(--color-busy)"
                    strokeWidth={2.4}
                    markerEnd="url(#cf-arrow-busy)"
                    startDotRadius={4}
                  />
                  <FlowGradientEdge
                    id="top-vid-cfg"
                    d={pathVid}
                    x1={vCfgX}
                    y1={vCfgY}
                    x2={rRight}
                    y2={rY1}
                    color="#a855f7"
                    strokeWidth={2.4}
                    markerEnd="url(#cf-arrow-purple)"
                    startDotRadius={4}
                  />
                </g>
              );
            })()}

            {assets.map((asset, idx) => {
              const assetPos = getNodePos(`asset_${idx}`);
              return renderVerticalEdge(
                `ra-${asset.id}-${idx}`,
                rootPos,
                assetPos,
                ROOT_WIDTH,
                ROOT_HEIGHT,
                CARD_WIDTH,
                "#14b8a6",
                "teal",
              );
            })}

            {editableCharacterEdgeGeoms.map(({ edge, d, p1, p2 }) => (
              <FlowGradientEdge
                key={`char-edge-${edge.id}`}
                id={`char-edge-${edge.id}`}
                d={d}
                x1={p1.x}
                y1={p1.y}
                x2={p2.x}
                y2={p2.y}
                color="#ec4899"
                strokeWidth={2.4}
                markerEnd="url(#cf-arrow-pink)"
                startDotRadius={3.5}
              />
            ))}

            {scenes.map((scene, idx) => {
              const branchPos = getNodePos(`branch_${idx}`);
              const startPos = getNodePos(`start_${idx}`);
              const endPos = getNodePos(`end_${idx}`);
              const videoPos = getNodePos(`video_${idx}`);
              const vidStatus = getVideoDependencyStatus(idx, scenes, videoEdges);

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
                    "accent",
                  )}
                  {renderVerticalEdge(
                    `bs-${idx}`,
                    branchPos,
                    startPos,
                    CARD_WIDTH,
                    BRANCH_HEIGHT,
                    CARD_WIDTH,
                    "var(--color-busy)",
                    "busy",
                  )}
                  {renderVerticalEdge(
                    `ev-${idx}`,
                    endPos,
                    videoPos,
                    CARD_WIDTH,
                    FRAME_HEIGHT,
                    CARD_WIDTH,
                    vidStatus.canRender ? "var(--color-accent)" : "var(--color-ink-3)",
                    vidStatus.canRender ? "accent" : "muted",
                    !vidStatus.canRender,
                  )}
                </g>
              );
            })}

            {deskReferenceEdgeGeoms.map(({ assetId, to, position, start, end, d }) => (
              <FlowGradientEdge
                key={`desk-reference-${to}-${assetId}`}
                id={`desk-ref-${to}-${assetId}`}
                d={d}
                x1={start.x}
                y1={start.y}
                x2={end.x}
                y2={end.y}
                color="#a855f7"
                strokeWidth={2.4}
                strokeDasharray="5 4"
                markerEnd="url(#cf-arrow-purple)"
                title={`Video reference ${position}`}
              />
            ))}
            {editableImageEdgeGeoms.map(({ edge, d, p1, p2, color, arrowId }) => (
              <FlowGradientEdge
                key={`img-edge-${edge.id}`}
                id={`img-edge-${edge.id}`}
                d={d}
                x1={p1.x}
                y1={p1.y}
                x2={p2.x}
                y2={p2.y}
                color={color}
                strokeWidth={2.6}
                markerEnd={`url(#cf-arrow-${arrowId})`}
                startDotRadius={3.5}
              />
            ))}

            {editableVideoEdgeGeoms.map(({ edge, d, p1, p2, color, arrowId }) => (
              <FlowGradientEdge
                key={`vid-edge-${edge.id}`}
                id={`vid-edge-${edge.id}`}
                d={d}
                x1={p1.x}
                y1={p1.y}
                x2={p2.x}
                y2={p2.y}
                color={color}
                strokeWidth={2.6}
                markerEnd={`url(#cf-arrow-${arrowId})`}
                startDotRadius={3.5}
              />
            ))}

            {connecting && (
              <FlowGradientEdge
                id="live-connecting"
                d={
                  computeBezierWithMidpoint(
                    connecting.startX,
                    connecting.startY,
                    connecting.curX,
                    connecting.curY,
                    connecting.outSide === "bottom",
                  ).d
                }
                x1={connecting.startX}
                y1={connecting.startY}
                x2={connecting.curX}
                y2={connecting.curY}
                color={
                  connecting.outSide === "bottom"
                    ? "#38bdf8"
                    : connecting.kind === "character"
                      ? "#ec4899"
                      : connecting.kind === "video"
                        ? "#a855f7"
                        : "var(--color-ok)"
                }
                strokeWidth={2.8}
                markerEnd={
                  connecting.outSide === "bottom"
                    ? "url(#cf-arrow-sky)"
                    : connecting.kind === "character"
                      ? "url(#cf-arrow-pink)"
                      : connecting.kind === "video"
                        ? "url(#cf-arrow-purple)"
                        : "url(#cf-arrow-ok)"
                }
              />
            )}
          </svg>

          {!managerRunning &&
            editableCharacterEdgeGeoms.map(({ edge, midX, midY, fromLabel, toLabel }) => (
              <button
                key={`del-char-${edge.id}`}
                type="button"
                className="cf-edge-del-btn char nodrag"
                style={{ left: midX, top: midY }}
                onMouseDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  setCharacterEdges((prev) => prev.filter((item) => item.id !== edge.id));
                }}
                aria-label={t("cf.deleteEdgeAria", { from: fromLabel, to: toLabel })}
                title={t("cf.deleteEdgeAria", { from: fromLabel, to: toLabel })}
              >
                <XIcon size={10} />
              </button>
            ))}

          {!deskRunning && editableVideoEdgeGeoms
            .filter(({ edge }) => isReleaseNodeKey(edge.to) || isTimelineNodeKey(edge.to))
            .map(({ edge, midX, midY }) => (
              <button
                key={`del-vid-${edge.id}`}
                type="button"
                className="cf-edge-del-btn video nodrag"
                style={{ left: midX, top: midY }}
                onMouseDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  setVideoEdges((prev) => prev.filter((item) => item.id !== edge.id));
                }}
                aria-label={`Xóa kết nối ${edge.from} tới ${isTimelineNodeKey(edge.to) ? "Preview Timeline" : "Release"}`}
                title={`Xóa kết nối ${edge.from} tới ${isTimelineNodeKey(edge.to) ? "Preview Timeline" : "Release"}`}
              >
                <XIcon size={10} />
              </button>
            ))}

          {releaseNode && (
            <ReleaseNodeCard
              position={getNodePos(RELEASE_NODE_KEY)}
              width={CARD_WIDTH}
              portInYOffset={PORT_IN_Y_OFFSET}
              scenes={scenes}
              videoEdges={videoEdges}
              isPortCompatible={Boolean(
                pendingConnectFrom &&
                  isVideoNodeKey(pendingConnectFrom) &&
                  pendingConnectOutSide === "bottom",
              )}
              isPortHovered={false}
              isDownloadingZip={isDownloadingReleaseZip}
              isRefreshing={isRefreshingDeliveryNodes}
              refreshError={deliveryRefreshError}
              onInputPortClick={deskRunning ? undefined : () => handleConnectAssetToTarget(RELEASE_NODE_KEY)}
              onConnectAllVideos={deskRunning ? undefined : handleConnectAllVideosToRelease}
              onDownloadZip={() => void handleDownloadReleaseZip()}
              onTransferToCalendar={() => setShowCalendarModal(true)}
              onRefresh={() => void handleRefreshDeliveryNodes()}
              onDelete={deskRunning ? undefined : handleDeleteReleaseNode}
            />
          )}

          {timelinePreviewNode && (
            <TimelinePreviewNodeCard
              position={getNodePos(TIMELINE_NODE_KEY)}
              width={TIMELINE_CARD_WIDTH}
              portInYOffset={PORT_IN_Y_OFFSET}
              scenes={scenes}
              videoEdges={videoEdges}
              isPortCompatible={Boolean(
                pendingConnectFrom &&
                  isVideoNodeKey(pendingConnectFrom) &&
                  pendingConnectOutSide === "bottom",
              )}
              isPortHovered={false}
              isRefreshing={isRefreshingDeliveryNodes}
              refreshError={deliveryRefreshError}
              refreshSignal={timelineRefreshSignal}
              onInputPortClick={deskRunning ? undefined : () => handleConnectAssetToTarget(TIMELINE_NODE_KEY)}
              onConnectAllVideos={deskRunning ? undefined : handleConnectAllVideosToTimeline}
              onRefresh={() => void handleRefreshDeliveryNodes()}
              onDelete={deskRunning ? undefined : handleDeleteTimelinePreviewNode}
            />
          )}

          {/* 2. CHARACTER REFERENCE NODES */}
          {characters.map((char) => {
            const cPos = getNodePos(char.id);
            const isOutActive =
              (connecting?.fromKey === char.id && connecting.outSide === "bottom") ||
              (pendingConnectFrom === char.id && pendingConnectOutSide === "bottom");
            const isCharGen = Boolean(charGeneratingMap[char.id]);
            const isCharUp = uploadingCharId === char.id;
            return (
              <div
                key={char.id}
                className="cf-node cf-node-char"
                style={{ left: cPos.x, top: cPos.y, width: CARD_WIDTH, minHeight: ROOT_HEIGHT }}
              >
                {!managerRunning && (
                  <button
                    type="button"
                    className={`cf-port cf-port-out-bottom cf-port-char${isOutActive ? " active" : ""}`}
                    data-port-out={char.id}
                    onMouseDown={(e) => handleCharacterOutputPortMouseDown(e, char.id)}
                    title={t("cf.charPortOutTitle")}
                    aria-label={t("cf.charPortOutTitle")}
                  />
                )}
                <div className="cf-node-head" data-drag-node={char.id}>
                  <span className="cf-node-title" style={{ flex: 1, minWidth: 0 }}>
                    <ImageIcon size={14} />
                    <input
                      type="text"
                      className="cf-char-title-input nodrag"
                      value={char.nameVi}
                      disabled={managerRunning}
                      aria-label={t("cf.charTitle")}
                      onMouseDown={(e) => e.stopPropagation()}
                      onChange={(e) => {
                        const val = e.target.value;
                        setCharacters((prev) =>
                          prev.map((c) => (c.id === char.id ? { ...c, nameVi: val } : c)),
                        );
                      }}
                    />
                  </span>
                  <div className="cf-row-actions">
                    <span className="cf-node-badge pink">{char.images.length}</span>
                    <button
                      type="button"
                      className="btn-ghost btn-sm"
                      disabled={managerRunning}
                      onClick={(e) => {
                        e.stopPropagation();
                        handleDeleteCharacter(char.id);
                      }}
                      title={t("cf.deleteCharacterTitle")}
                      aria-label={t("cf.deleteCharacterTitle")}
                    >
                      ✕
                    </button>
                  </div>
                </div>

                <div className="cf-node-body nodrag">
                  <p className="cf-node-hint">{t("cf.charDesc")}</p>

                  <div className="cf-char-grid nowheel">
                    {char.images.length === 0 ? (
                      <div className="cf-char-empty">
                        <ImageIcon size={22} />
                        <span>{t("cf.charEmpty")}</span>
                      </div>
                    ) : (
                      char.images.map((img, idx) => (
                        <div
                          key={img.id}
                          className="cf-char-tile"
                          onClick={() =>
                            setPreviewMedia({
                              file_path: img.file_path,
                              type: "image",
                              nodeKey: char.id,
                              title: `${char.nameVi} #${idx + 1}`,
                            })
                          }
                        >
                          <ResourceThumbImage
                            path={img.file_path}
                            alt={`${char.nameVi} ${idx + 1}`}
                          />
                          <span className="cf-char-tag">NV #{idx + 1}</span>
                          <div className="cf-char-tile-actions">
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                void downloadGatewayFile(
                                  img.file_path,
                                  `${char.id}_${idx + 1}.png`,
                                );
                              }}
                              title={t("res.download")}
                              aria-label={t("res.download")}
                            >
                              <DownloadIcon size={12} />
                            </button>
                            {!managerRunning && (
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setCharacters((prev) =>
                                    prev.map((c) =>
                                      c.id === char.id
                                        ? { ...c, images: c.images.filter((_, i) => i !== idx) }
                                        : c,
                                    ),
                                  );
                                }}
                                disabled={llmImageBusy}
                                title="Remove"
                                aria-label="Remove"
                              >
                                <TrashIcon size={12} />
                              </button>
                            )}
                          </div>
                        </div>
                      ))
                    )}
                  </div>

                  <div className="cf-field nowheel">
                    <label htmlFor={`cf-character-prompt-${char.id}`} className="cf-field-label">
                      {t("cf.charPromptLabel")}
                    </label>
                    <textarea
                      id={`cf-character-prompt-${char.id}`}
                      rows={2}
                      value={char.prompt}
                      placeholder={t("cf.charPromptPlaceholder")}
                      disabled={managerRunning || llmImageBusy || isCharGen}
                      onChange={(event) => {
                        const val = event.target.value;
                        setCharacters((prev) =>
                          prev.map((c) => (c.id === char.id ? { ...c, prompt: val } : c)),
                        );
                      }}
                    />
                  </div>

                  {!managerRunning && (
                    <div className="cf-char-toolbar">
                      <button
                        type="button"
                        className="btn-ghost btn-sm"
                        disabled={isCharUp || llmImageBusy || isCharGen || managerRunning}
                        title={isCharUp ? t("cf.charUploading") : t("cf.charUploadBtn")}
                        aria-label={isCharUp ? t("cf.charUploading") : t("cf.charUploadBtn")}
                        onClick={() => {
                          charUploadTargetRef.current = char.id;
                          charFileInputRef.current?.click();
                        }}
                      >
                        <UploadIcon size={13} />
                      </button>
                      <button
                        type="button"
                        className="btn-ghost btn-sm cf-flex-1"
                        disabled={isCharUp || llmImageBusy || isCharGen || managerRunning}
                        onClick={() => setKocPickerCharId(char.id)}
                      >
                        <UsersIcon size={13} />
                        <span>{t("cf.charPickKocBtn")}</span>
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm cf-flex-1"
                        disabled={
                          !char.prompt.trim() ||
                          isCharUp ||
                          llmImageBusy ||
                          isCharGen ||
                          managerRunning ||
                          imageCount <= 0
                        }
                        onClick={() => void handleGenerateCharacterImages(char.id)}
                      >
                        <WandIcon size={12} />
                        <span>
                          {isCharGen
                            ? t("cf.generatingImages")
                            : t("cf.genImagesBtn", { count: imageCount })}
                        </span>
                      </button>
                      {char.images.length > 0 && (
                        <button
                          type="button"
                          className="btn-ghost btn-sm"
                          disabled={llmImageBusy || isCharGen}
                          onClick={() =>
                            setCharacters((prev) =>
                              prev.map((c) => (c.id === char.id ? { ...c, images: [] } : c)),
                            )
                          }
                        >
                          {t("cf.charClearAll")}
                        </button>
                      )}
                    </div>
                  )}
                </div>
              </div>
            );
          })}

          {/* 3. ROOT NODE */}
          <div
            className="cf-node cf-node-root"
            style={{ left: rootPos.x, top: rootPos.y, width: ROOT_WIDTH, minHeight: ROOT_HEIGHT }}
          >
            {!managerRunning && (
              <button
                type="button"
                className={`cf-port cf-port-in-top cf-port-char${
                  (connecting && (connecting.kind === "character" || isAssetNodeKey(connecting.fromKey))) ||
                  (pendingConnectFrom !== null && (isCharacterNodeKey(pendingConnectFrom) || isAssetNodeKey(pendingConnectFrom)))
                    ? " compatible"
                    : ""
                }${hoveredInPort === "root" ? " hovered" : ""}`}
                data-port-in="root"
                onMouseDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  handleConnectAssetToTarget("root");
                }}
                title={t("cf.charPortInRootTitle")}
                aria-label={t("cf.charPortInRootTitle")}
              />
            )}
            <div className="cf-node-head" data-drag-node="root">
              <span className="cf-node-title">
                <WandIcon size={15} />
                <span>{t("cf.rootTitle")}</span>
              </span>
              <span className="cf-node-badge amber">{t("cf.rootBadge")}</span>
            </div>

            <div className="cf-node-body nodrag nowheel">
              <div className="cf-root-grid">
                <div className="cf-root-col-configs">
                  <div className="cf-root-config-section">
                    <div className="cf-root-config-head">
                      <span className="cf-node-title">
                        <SlidersIcon size={13} />
                        <span>{t("cf.imgConfigTitle")}</span>
                      </span>
                      <span className="cf-node-badge cyan">
                        {imageMuses.length} Muse · {liveImageMuses.length} Live
                      </span>
                    </div>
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
                            disabled={managerRunning}
                            onClick={() => setAspectRatio(ar)}
                          >
                            {ar}
                          </button>
                        ))}
                      </div>
                    </div>
                    <CanvasCountSlider
                      label={t("cf.imgCountLabel")}
                      value={imageCount}
                      max={imageMuses.length}
                      disabled={managerRunning}
                      onChange={setGenCountPerNode}
                    />
                  </div>

                  <div className="cf-root-config-section">
                    <div className="cf-root-config-head">
                      <span className="cf-node-title">
                        <VideoIcon size={13} />
                        <span>{t("cf.vidConfigTitle")}</span>
                      </span>
                      <span className="cf-node-badge purple">
                        {videoMuses.length} Muse · {liveVideoMuses.length} Live
                      </span>
                    </div>
                    {videoMuses.length === 0 && (
                      <div className="cf-warn-banner">{t("cf.noVidMuseWarn")}</div>
                    )}
                    <div className="cf-field">
                      <span className="cf-field-label">{t("cf.vidAspectLabel")}</span>
                      <div className="cf-seg-row">
                        {ASPECT_RATIOS.map((ar) => (
                          <button
                            key={ar}
                            type="button"
                            className={`cf-seg-btn${videoAspectRatio === ar ? " active" : ""}`}
                            disabled={managerRunning}
                            onClick={() => setVideoAspectRatio(ar)}
                          >
                            {ar}
                          </button>
                        ))}
                      </div>
                    </div>
                    <CanvasCountSlider
                      label={t("cf.vidCountLabel")}
                      value={videoCount}
                      max={videoMuses.length}
                      disabled={managerRunning}
                      onChange={setVideoGenCountPerNode}
                    />
                  </div>
                </div>

                <div className="cf-root-col-main">
              <div className="cf-field">
                <label htmlFor="cf-topic-input" className="cf-field-label">
                  {t("cf.topicLabel")}
                </label>
                <textarea
                  id="cf-topic-input"
                  rows={3}
                  readOnly={managerRunning}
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
                  min={2}
                  max={50}
                  disabled={managerRunning}
                  value={sceneCount}
                  onChange={(e) => setSceneCount(Number(e.target.value))}
                />
                <div className="cf-range-labels">
                  <span>{t("cf.sceneCountMin")}</span>
                  <span>{t("cf.sceneCountDefault")}</span>
                  <span>{t("cf.sceneCountMax")}</span>
                </div>
              </div>

              {!managerRunning && (
                <button
                  type="button"
                  className={`btn cf-full-btn${isPlanning ? " is-loading" : ""}`}
                  disabled={isPlanning}
                  onClick={() => void handlePlanStoryboard()}
                >
                  <WandIcon size={14} />
                  <span>
                    {isPlanning
                      ? planningProgress?.phase === "thinking"
                        ? t("cf.planningThinking")
                        : planningProgress && planningProgress.chars > 0
                          ? t("cf.planningWriting", {
                              chars: planningProgress.chars.toLocaleString(
                                lang === "vi" ? "vi-VN" : "en-US",
                              ),
                            })
                          : t("cf.planningBtn")
                      : t("cf.planBtn", { count: sceneCount })}
                  </span>
                </button>
              )}

              {planningError && <div className="cf-error-banner">{planningError}</div>}


              {isDesk ? (
                <div className="cf-field">
                  {props.deskControls && <DeskProductionControls project={project} {...props.deskControls} />}
                  {(deskQualityTier || deskQaMode) && (
                    <div className="cf-desk-tier-row">
                      {deskQualityTier && (
                        <span className="cf-node-badge cyan">
                          {t("cf.deskTierBadge", { tier: deskQualityTier })}
                        </span>
                      )}
                      {deskQaMode && (
                        <span className="cf-node-badge amber">
                          {t("cf.deskQaBadge", { mode: deskQaMode })}
                        </span>
                      )}
                    </div>
                  )}
                </div>
              ) : (
                <div className="cf-field">
                  <label htmlFor="cf-controller">{t("cf.controllerLabel")}</label>
                  <select
                    id="cf-controller"
                    value={controllerRecipient}
                    disabled={managerRunning || managerBusy}
                    onChange={(event) => setControllerRecipient(event.target.value)}
                  >
                    <option value="" disabled={!assignedOpenai}>{assignedOpenai?.name ?? "OpenAI"}</option>
                    {muses
                      .filter(
                        (muse) =>
                          muse.cap_chat &&
                          muse.recipient.toLowerCase() !==
                            manager?.secondary_controller_recipient?.toLowerCase(),
                      )
                      .map((muse) => (
                        <option key={muse.recipient} value={muse.recipient}>{muse.name}</option>
                      ))}
                  </select>
                  <button
                    type="button"
                    className={`btn cf-full-btn${managerRunning ? " btn-danger" : ""}`}
                    disabled={managerBusy || (!managerRunning && !storyboard)}
                    onClick={() => void handleToggleManager()}
                  >
                    {managerRunning ? <XIcon size={14} /> : <BotIcon size={14} />}
                    <span>{managerRunning ? t("cf.managerStopBtn") : t("cf.managerStartBtn")}</span>
                  </button>
                  {manager?.chat_project_id && manager?.conversation_id && (
                    <NavigationLink
                      room={{
                        kind: "conversation",
                        projectId: manager.chat_project_id,
                        conversationId: manager.conversation_id,
                      }}
                      className="btn-ghost btn-sm"
                    >
                      {t("cf.managerHistoryLink")} · {manager.status}
                    </NavigationLink>
                  )}
                  {(secondaryControllerLabel || manager?.active_controller_slot === 2) && (
                    <div className="cf-controller-failover-note">
                      {secondaryControllerLabel && (
                        <span>{t("cf.secondaryControllerPill", { name: secondaryControllerLabel })}</span>
                      )}
                      {manager?.active_controller_slot === 2 && (
                        <span className="cf-failover-active-tag">
                          {typeof manager.secondary_turns_remaining === "number" &&
                          manager.secondary_turns_remaining > 0
                            ? t("cf.failoverSlotActive", { turns: manager.secondary_turns_remaining })
                            : t("cf.failoverSlotActiveNoTurns")}
                        </span>
                      )}
                    </div>
                  )}
                </div>
              )}

              <div className="cf-root-io">
                <div className="cf-row-actions">
                  <button
                    type="button"
                    className="btn-ghost btn-sm cf-flex-1"
                    disabled={managerRunning || isPlanning}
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
          </div>
          </div>

          {/* SHARED ASSET NODES (asset_0..asset_K) */}
          {assets.map((asset, idx) => {
            const nodeKey = `asset_${idx}`;
            const pos = getNodePos(nodeKey);
            const scopedAssetChars = resolveScopedCharactersForTarget(
              characters,
              characterEdges,
              nodeKey,
              assets,
            );
            const kindLabel =
              asset.kind === "product"
                ? t("cf.assetKindProduct")
                : asset.kind === "prop"
                  ? t("cf.assetKindProp")
                  : asset.kind === "setting"
                    ? t("cf.assetKindSetting")
                    : t("cf.assetKindOther");
            return (
              <div
                key={`${asset.id}-${idx}`}
                className="cf-node cf-node-asset"
                style={{ left: pos.x, top: pos.y, width: CARD_WIDTH, minHeight: ASSET_HEIGHT }}
              >
                <button
                  type="button"
                  className={`cf-port cf-port-out-bottom cf-port-asset${pendingConnectFrom === nodeKey ? " active" : ""}`}
                  disabled={deskRunning}
                  onClick={(e) => {
                    e.stopPropagation();
                    setPendingConnectFrom((cur) => (cur === nodeKey ? null : nodeKey));
                  }}
                  title="Nối tài sản đến node ảnh/video"
                  aria-label="Nối tài sản đến node ảnh/video"
                />
                <div className="cf-node-head" data-drag-node={nodeKey}>
                  <span className="cf-node-title" title={asset.nameVi}>
                    <LayersIcon size={13} />
                    <span className="cf-asset-title-text">{asset.nameVi}</span>
                  </span>
                  <div className="cf-row-actions">
                    <span className="cf-node-badge teal">{kindLabel}</span>
                    {asset.selected ? (
                      <span className="cf-node-badge ok">
                        <CheckIcon size={11} />
                        <span>{t("cf.selectedBadge")}</span>
                      </span>
                    ) : asset.isGenerating ? (
                      <span className="cf-node-badge cyan">{t("cf.generatingImages")}</span>
                    ) : asset.candidates.length > 0 ? (
                      <span className="cf-node-badge cyan">
                        {t("cf.candidatesCount", { count: asset.candidates.length })}
                      </span>
                    ) : null}
                    {!managerRunning && (
                      <button
                        type="button"
                        className="btn-ghost btn-sm"
                        onClick={(e) => {
                          e.stopPropagation();
                          handleDeleteAsset(idx);
                        }}
                        title="Xóa tài sản"
                        aria-label="Xóa tài sản"
                      >
                        ✕
                      </button>
                    )}
                  </div>
                </div>

                <div className="cf-node-body nodrag">
                  {renderNodeUpload(`asset_${idx}`)}
                  {scopedAssetChars.length > 0 && (
                    <div
                      className="cf-dep-bar cf-dep-bar-char"
                      title={scopedAssetChars.map((c) => c.nameVi).join(", ")}
                    >
                      <span>{t("cf.charScopedRef")}</span>
                      <strong>{scopedAssetChars.map((c) => c.nameVi).join(", ")}</strong>
                    </div>
                  )}
                  {asset.usesCharacterRef && (
                    <div className="cf-dep-bar cf-dep-bar-char">
                      <span>{t("cf.assetUsesCharRef")}</span>
                      <strong>{asset.id.toUpperCase()}</strong>
                    </div>
                  )}

                  <div className="cf-asset-stage">
                    {asset.selected ? (
                      <div
                        className="cf-selected-media"
                        onClick={() =>
                          setPreviewMedia({
                            file_path: asset.selected!.file_path,
                            type: "image",
                            nodeKey: `asset_${idx}`,
                            title: asset.nameVi,
                            museName: asset.selected?.muse_name,
                          })
                        }
                      >
                        <ResourceThumbImage path={asset.selected.file_path} alt={asset.nameVi} />
                        {asset.selected.muse_name && (
                          <span className="cf-muse-pill">{asset.selected.muse_name}</span>
                        )}
                        <div className="cf-media-overlay top-only">
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              void downloadGatewayFile(
                                asset.selected!.file_path,
                                `${asset.id}.png`,
                              );
                            }}
                            title={t("res.download")}
                            aria-label={t("res.download")}
                          >
                            <DownloadIcon size={13} />
                          </button>
                        </div>
                      </div>
                    ) : asset.candidates.length > 0 ? (
                      <CanvasCandidateGrid
                        items={asset.candidates}
                        renderItem={(cand, cIdx) => (
                          <div
                            key={cand.id}
                            role="button"
                            tabIndex={0}
                            className="cf-cand-tile"
                            onClick={() =>
                              setCandidateModal({
                                kind: "asset",
                                assetIndex: idx,
                                candidateIndex: cIdx,
                                candidate: cand,
                              })
                            }
                            onKeyDown={(e) => {
                              if (e.key === "Enter" || e.key === " ") {
                                e.preventDefault();
                                e.stopPropagation();
                                setCandidateModal({
                                  kind: "asset",
                                  assetIndex: idx,
                                  candidateIndex: cIdx,
                                  candidate: cand,
                                });
                              }
                            }}
                          >
                            <ResourceThumbImage
                              path={cand.file_path}
                              alt={`${asset.nameVi} #${cIdx + 1}`}
                            />
                            {cand.muse_name && (
                              <span className="cf-muse-pill sm">{cand.muse_name}</span>
                            )}
                            <span className="cf-cand-idx">#{cIdx + 1}</span>
                            {!managerRunning && (
                              <button
                                type="button"
                                className="cf-cand-del"
                                disabled={approvingNode !== null || deletingCandidate || llmImageBusy}
                                aria-label={t("cf.candidateDeleteBtn")}
                                title={t("cf.candidateDeleteBtn")}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void deleteCandidateOption({
                                    kind: "asset",
                                    assetIndex: idx,
                                    candidateIndex: cIdx,
                                    candidate: cand,
                                  });
                                }}
                              >
                                <XIcon size={11} />
                              </button>
                            )}
                          </div>
                        )}
                        progress={asset.isGenerating && <>
                          <span className="cf-spinner sm" aria-hidden="true" />
                          <span>{t("cf.assetGenerating")}</span>
                        </>}
                      />
                    ) : asset.isGenerating ? (
                      <div className="cf-media-placeholder">
                        <span className="cf-spinner" aria-hidden="true" />
                        <span>{t("cf.assetGenerating")}</span>
                      </div>
                    ) : (
                      <div className="cf-media-placeholder">
                        <span>{t("cf.assetWaitingHint")}</span>
                      </div>
                    )}
                  </div>

                  <textarea
                    rows={2}
                    className="nowheel"
                    readOnly={managerRunning}
                    aria-label={t("cf.assetPromptLabel")}
                    value={asset.prompt}
                    onChange={(e) => handleUpdateAssetPrompt(idx, e.target.value)}
                  />

                  {asset.error && <div className="cf-error-banner">{asset.error}</div>}
                </div>
              </div>
            );
          })}

          {/* EMPTY TREE BANNER */}
          {scenes.length === 0 && assets.length === 0 && (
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
              <p>{t("cf.llmEmptyTreeBody")}</p>
            </div>
          )}

          {/* SCENE COLUMNS (S01..SNN) */}
          {scenes.map((scene, idx) => {
            const branchPos = getNodePos(`branch_${idx}`);
            const startPos = getNodePos(`start_${idx}`);
            const endPos = getNodePos(`end_${idx}`);
            const videoPos = getNodePos(`video_${idx}`);

            const startStatus = getFrameDependencyStatus(idx, "start", scenes, imageEdges, assets);
            const endStatus = getFrameDependencyStatus(idx, "end", scenes, imageEdges, assets);
            const vidStatus = getVideoDependencyStatus(idx, scenes, videoEdges);
            const hasStart = Boolean(vidStatus.startSel);
            const hasEnd = Boolean(vidStatus.endSel);

            const renderPassivePorts = (portKind: "frame" | "video", targetKey?: string) => {
              const canConnectDeliveryOut =
                !deskRunning &&
                portKind === "video" &&
                (Boolean(releaseNode) || Boolean(timelinePreviewNode)) &&
                Boolean(targetKey && isVideoNodeKey(targetKey));
              const isOutActive = Boolean(
                targetKey && pendingConnectFrom === targetKey && pendingConnectOutSide === "right",
              );
              const isBottomOutActive = Boolean(
                targetKey && pendingConnectFrom === targetKey && pendingConnectOutSide === "bottom",
              );
              const isCharConnecting = Boolean(
                !managerRunning &&
                  ((connecting && connecting.kind === "character") ||
                    (pendingConnectFrom && isCharacterNodeKey(pendingConnectFrom))),
              );
              const isInCompatible = Boolean(
                isCharConnecting ||
                  (pendingConnectFrom &&
                    targetKey &&
                    (isAssetNodeKey(pendingConnectFrom) || pendingConnectOutSide !== "bottom")),
              );
              const isInHovered = Boolean(targetKey && hoveredInPort === targetKey);
              return (
                <>
                  <span
                    className={`cf-port cf-port-in ${isCharConnecting ? "cf-port-char" : `cf-port-${portKind}`}${isInCompatible ? " compatible" : ""}${isInHovered ? " hovered" : ""}`}
                    data-port-in={targetKey}
                    style={{
                      top: PORT_IN_Y_OFFSET,
                      pointerEvents: isInCompatible ? "auto" : "none",
                      cursor: isInCompatible ? "pointer" : "default",
                    }}
                    onMouseDown={isInCompatible ? (e) => e.stopPropagation() : undefined}
                    onClick={
                      isInCompatible && targetKey
                        ? (e) => {
                            e.stopPropagation();
                            handleConnectAssetToTarget(targetKey);
                          }
                        : undefined
                    }
                    aria-hidden={!isInCompatible}
                  />
                  <span
                    className={`cf-port cf-port-out cf-port-${portKind}${isOutActive ? " active" : ""}`}
                    style={{
                      top: PORT_OUT_Y_OFFSET,
                      pointerEvents: "none",
                    }}
                    aria-hidden
                  />
                  {portKind === "video" && (
                    <button
                      type="button"
                      className={`cf-port cf-port-out-bottom cf-port-timeline${isBottomOutActive ? " active" : ""}`}
                      data-port-out={targetKey}
                      data-port-out-side="bottom"
                      style={{
                        pointerEvents: canConnectDeliveryOut ? "auto" : "none",
                        cursor: canConnectDeliveryOut ? "pointer" : "default",
                      }}
                      onMouseDown={
                        canConnectDeliveryOut ? (e) => e.stopPropagation() : undefined
                      }
                      onClick={
                        canConnectDeliveryOut && targetKey
                          ? (e) => {
                              e.stopPropagation();
                              setPendingConnectOutSide("bottom");
                              setPendingConnectFrom((prev) =>
                                prev === targetKey && pendingConnectOutSide === "bottom"
                                  ? null
                                  : targetKey,
                              );
                            }
                          : undefined
                      }
                      title={
                        canConnectDeliveryOut
                          ? "Nhấn để nối video tới Preview Timeline hoặc Release"
                          : undefined
                      }
                      aria-label="Cổng dưới node Video nối Timeline hoặc Release"
                      aria-hidden={!canConnectDeliveryOut}
                    />
                  )}
                </>
              );
            };

            const renderFrameNode = (
              frameType: "start" | "end",
              pos: CinemaFlowNodePosition,
              status: ReturnType<typeof getFrameDependencyStatus>,
            ) => {
              const frame = frameType === "start" ? scene.startFrame : scene.endFrame;
              const nodeKey = `${frameType}_${idx}`;
              const label = `${scene.plan.id}_${frameType.toUpperCase()}`;
              const frameProgress = computeNodeCandidateProgress({
                readyCount: frame.candidates.length,
                expectedTotal: frameTotalMap[nodeKey] ?? imageCount,
                completedCount: frameCompletedMap[nodeKey],
              });
              const totalExpected = frameProgress.total;
              return (
                <div
                  className={`cf-node cf-node-frame frame-${frameType}`}
                  style={{ left: pos.x, top: pos.y, width: CARD_WIDTH, minHeight: FRAME_HEIGHT }}
                >
                  {renderPassivePorts("frame", nodeKey)}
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
                    ) : frame.isGenerating ? (
                      <span className="cf-node-badge cyan">
                        {t("cf.generatingStreamingBadge", {
                          ready: frameProgress.ready,
                          total: totalExpected,
                        })}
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
                    {renderNodeUpload(`${idx}:${frameType === "start" ? "startFrame" : "endFrame"}`)}
                    <div className="cf-dep-bar" title={status.predecessorLabel}>
                      <span>{t("cf.dependsOn")}</span>
                      <strong>{status.predecessorLabel}</strong>
                    </div>
                    {(() => {
                      const scopedChars = resolveScopedCharactersForTarget(
                        characters,
                        characterEdges,
                        nodeKey,
                        assets,
                      );
                      if (scopedChars.length === 0) return null;
                      const names = scopedChars.map((c) => c.nameVi).join(", ");
                      return (
                        <div className="cf-dep-bar cf-dep-bar-char" title={names}>
                          <span>{t("cf.charScopedRef")}</span>
                          <strong>{names}</strong>
                        </div>
                      );
                    })()}

                    <div className="cf-frame-stage">
                      {frame.selected ? (
                        <div
                          className="cf-selected-media"
                          onClick={() =>
                            setPreviewMedia({
                              file_path: frame.selected!.file_path,
                              type: "image",
                              nodeKey: `${frameType}_${idx}`,
                              title: label,
                              museName: frame.selected?.muse_name,
                            })
                          }
                        >
                          <ResourceThumbImage path={frame.selected.file_path} alt={label} />
                          {frame.selected.muse_name && (
                            <span className="cf-muse-pill">{frame.selected.muse_name}</span>
                          )}
                          <div className="cf-media-overlay top-only">
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                void downloadGatewayFile(
                                  frame.selected!.file_path,
                                  `${label}.png`,
                                );
                              }}
                              title={t("res.download")}
                              aria-label={t("res.download")}
                            >
                              <DownloadIcon size={13} />
                            </button>
                          </div>
                        </div>
                      ) : frame.candidates.length > 0 ? (
                        <CanvasCandidateGrid
                          items={frame.candidates}
                          renderItem={(cand, cIdx) => (
                            <div
                              key={cand.id}
                              role="button"
                              tabIndex={0}
                              className="cf-cand-tile"
                              onClick={() =>
                                setCandidateModal({
                                  kind: "frame",
                                  sceneIndex: idx,
                                  frameType,
                                  candidateIndex: cIdx,
                                  candidate: cand,
                                })
                              }
                              onKeyDown={(e) => {
                                if (e.key === "Enter" || e.key === " ") {
                                  e.preventDefault();
                                  e.stopPropagation();
                                  setCandidateModal({
                                    kind: "frame",
                                    sceneIndex: idx,
                                    frameType,
                                    candidateIndex: cIdx,
                                    candidate: cand,
                                  });
                                }
                              }}
                            >
                              <ResourceThumbImage
                                path={cand.file_path}
                                alt={`${label} #${cIdx + 1}`}
                              />
                              {cand.muse_name && (
                                <span className="cf-muse-pill sm">{cand.muse_name}</span>
                              )}
                              <span className="cf-cand-idx">#{cIdx + 1}</span>
                              {!managerRunning && (
                                <button
                                  type="button"
                                  className="cf-cand-del"
                                  disabled={approvingNode !== null || deletingCandidate || llmImageBusy}
                                  aria-label={t("cf.candidateDeleteBtn")}
                                  title={t("cf.candidateDeleteBtn")}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    void deleteCandidateOption({
                                      kind: "frame",
                                      sceneIndex: idx,
                                      frameType,
                                      candidateIndex: cIdx,
                                      candidate: cand,
                                    });
                                  }}
                                >
                                  <XIcon size={11} />
                                </button>
                              )}
                            </div>
                          )}
                          progress={frame.isGenerating && <>
                            <span className="cf-spinner sm" aria-hidden="true" />
                            <span>
                              {t("cf.generatingProgress", {
                                ready: frameProgress.ready,
                                total: totalExpected,
                              })}
                            </span>
                          </>}
                        />
                      ) : frame.isGenerating ? (
                        <div className="cf-media-placeholder">
                          <span className="cf-spinner" aria-hidden="true" />
                          <span>
                            {t("cf.generatingProgress", { ready: 0, total: totalExpected })}
                          </span>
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
                            <span>{t("cf.llmEmptyFrameHint")}</span>
                          )}
                        </div>
                      )}
                    </div>

                    <textarea
                      rows={2}
                      className="nowheel"
                      readOnly={managerRunning}
                      value={frame.prompt}
                      onChange={(e) => handleUpdateFramePrompt(idx, frameType, e.target.value)}
                    />

                    {frame.error && <div className="cf-error-banner">{frame.error}</div>}
                  </div>
                </div>
              );
            };

            return (
              <Fragment key={`${scene.plan.id}-${idx}`}>
                {/* Tier 1: Branch */}
                {(() => {
                  const branchKey = `branch_${idx}`;
                  const isBranchInCompatible = Boolean(
                    !managerRunning &&
                      ((connecting && (connecting.kind === "character" || isAssetNodeKey(connecting.fromKey))) ||
                        (pendingConnectFrom && (isCharacterNodeKey(pendingConnectFrom) || isAssetNodeKey(pendingConnectFrom)))),
                  );
                  const isBranchHovered = hoveredInPort === branchKey;
                  const branchChars = resolveScopedCharactersForTarget(
                    characters,
                    characterEdges,
                    branchKey,
                    assets,
                  );
                  return (
                    <div
                      className="cf-node cf-node-branch"
                      style={{
                        left: branchPos.x,
                        top: branchPos.y,
                        width: CARD_WIDTH,
                        minHeight: BRANCH_HEIGHT,
                      }}
                    >
                      {!managerRunning && (
                        <button
                          type="button"
                          className={`cf-port cf-port-in cf-port-char${isBranchInCompatible ? " compatible" : ""}${isBranchHovered ? " hovered" : ""}`}
                          style={{ top: Math.round(BRANCH_HEIGHT / 2) }}
                          data-port-in={branchKey}
                          onMouseDown={(e) => e.stopPropagation()}
                          onClick={(e) => {
                            e.stopPropagation();
                            handleConnectAssetToTarget(branchKey);
                          }}
                          title={t("cf.charPortInBranchTitle")}
                          aria-label={t("cf.charPortInBranchTitle")}
                        />
                      )}
                      <div className="cf-node-head" data-drag-node={branchKey}>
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
                        {branchChars.length > 0 && (
                          <div
                            className="cf-dep-bar cf-dep-bar-char"
                            title={branchChars.map((c) => c.nameVi).join(", ")}
                          >
                            <span>{t("cf.charScopedRef")}</span>
                            <strong>{branchChars.map((c) => c.nameVi).join(", ")}</strong>
                          </div>
                        )}
                        <div className="cf-branch-meta">
                          <p title={scene.plan.stateChange}>
                            <strong>{t("cf.stateChangeLabel")}</strong> {scene.plan.stateChange}
                          </p>
                          <p title={scene.plan.scaleAnchorDesc}>
                            <strong>{t("cf.scaleAnchorLabel")}</strong> {scene.plan.scaleAnchorDesc}
                          </p>
                        </div>
                        {isIngredients && (
                          <div className="cf-branch-objectives">
                            <MediaObjective
                              projectId={project.id}
                              mediaKey={JSON.stringify(["image", "start", scene.plan.id])}
                              prompt={scene.startFrame.prompt}
                              kind="image"
                              hasCharacterReference={resolveCharacterRefPathsForTarget(characters, characterEdges, `start_${idx}`, assets).length > 0}
                              manualGen
                            />
                            <MediaObjective
                              projectId={project.id}
                              mediaKey={JSON.stringify(["video", "video", scene.plan.id])}
                              prompt={scene.video.customVideoPrompt ?? scene.plan.videoPrompt}
                              kind="video"
                              hasCharacterReference={resolveCharacterRefPathsForTarget(characters, characterEdges, `video_${idx}`, assets).length > 0}
                              manualGen
                            />
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })()}

                {/* Tier 2: START Frame */}
                {renderFrameNode("start", startPos, startStatus)}

                {/* Tier 3: END Frame */}
                {renderFrameNode("end", endPos, endStatus)}

                {/* Tier 4: VIDEO */}
                {(() => {
                  const vidCandidates = scene.video.candidates ?? [];
                  const vidProgress = computeNodeCandidateProgress({
                    readyCount: vidCandidates.length,
                    expectedTotal: videoTotalMap[`video_${idx}`] ?? videoCount,
                    completedCount: videoCompletedMap[`video_${idx}`],
                  });
                  const vidTotalExpected = vidProgress.total;
                  return (
                    <div
                      className={`cf-node cf-node-video${vidStatus.canRender ? " ready" : ""}`}
                      style={{
                        left: videoPos.x,
                        top: videoPos.y,
                        width: CARD_WIDTH,
                        minHeight: VIDEO_HEIGHT,
                      }}
                    >
                      {renderPassivePorts("video", `video_${idx}`)}
                      <div className="cf-node-head" data-drag-node={`video_${idx}`}>
                        <span className="cf-node-title">
                          <VideoIcon size={13} />
                          <span>{scene.plan.id}_VIDEO</span>
                        </span>
                        <div className="cf-row-actions">
                          {scene.video.isRendering && vidTotalExpected > 1 ? (
                            <span className="cf-node-badge cyan">
                              {t("cf.generatingStreamingBadge", {
                                ready: vidProgress.ready,
                                total: vidTotalExpected,
                              })}
                            </span>
                          ) : !scene.video.file_path && vidCandidates.length > 0 ? (
                            <span className="cf-node-badge cyan">
                              {t("cf.candidatesCount", { count: vidCandidates.length })}
                            </span>
                          ) : null}
                          <span className="cf-node-badge purple">
                            {scene.plan.durationSeconds}s
                          </span>
                        </div>
                      </div>

                      <div className="cf-node-body nodrag">
                        {(() => {
                          const vidChars = resolveScopedCharactersForTarget(
                            characters,
                            characterEdges,
                            `video_${idx}`,
                            assets,
                          );
                          if (vidChars.length === 0) return null;
                          const names = vidChars.map((c) => c.nameVi).join(", ");
                          return (
                            <div className="cf-dep-bar cf-dep-bar-char" title={names}>
                              <span>{t("cf.charScopedRef")}</span>
                              <strong>{names}</strong>
                            </div>
                          );
                        })()}
                        {vidStatus.refLabels.length > 0 && (
                          <div
                            className="cf-dep-bar cf-dep-bar-video"
                            title={vidStatus.refLabels.join(", ")}
                          >
                            <span>
                              {t("cf.videoRefBadge", { refs: vidStatus.refLabels.join(", ") })}
                            </span>
                          </div>
                        )}

                        <div className="cf-video-stage">
                          {scene.video.file_path ? (
                            <div className="cf-selected-media">
                              <ResourceVideoPlayer path={scene.video.file_path} />
                              {scene.video.muse_name && (
                                <span className="cf-muse-pill">{scene.video.muse_name}</span>
                              )}
                              <div className="cf-media-overlay top-only">
                                <button
                                  type="button"
                                  title={t("cf.previewVideo")}
                                  aria-label={t("cf.previewVideo")}
                                  onClick={() => setPreviewMedia({
                                    file_path: scene.video.file_path!,
                                    type: "video",
                                    nodeKey: `video_${idx}`,
                                    title: `${scene.plan.id} Video`,
                                    museName: scene.video.muse_name,
                                  })}
                                >
                                  <EyeIcon size={13} />
                                </button>
                                <button
                                  type="button"
                                  onClick={() =>
                                    void downloadGatewayFile(
                                      scene.video.file_path!,
                                      `${scene.plan.id}.mp4`,
                                    )
                                  }
                                  title={t("res.download")}
                                  aria-label={t("res.download")}
                                >
                                  <DownloadIcon size={13} />
                                </button>
                              </div>
                            </div>
                          ) : vidCandidates.length > 0 ? (
                            <CanvasCandidateGrid
                              items={vidCandidates}
                              renderItem={(cand, cIdx) => (
                                <div
                                  key={cand.id}
                                  role="button"
                                  tabIndex={0}
                                  className="cf-cand-tile"
                                  onClick={() =>
                                    setCandidateModal({
                                      kind: "video",
                                      sceneIndex: idx,
                                      candidateIndex: cIdx,
                                      candidate: cand,
                                    })
                                  }
                                  onKeyDown={(e) => {
                                    if (e.key === "Enter" || e.key === " ") {
                                      e.preventDefault();
                                      e.stopPropagation();
                                      setCandidateModal({
                                        kind: "video",
                                        sceneIndex: idx,
                                        candidateIndex: cIdx,
                                        candidate: cand,
                                      });
                                    }
                                  }}
                                >
                                  <ResourceVideoPlayer path={cand.file_path} preview />
                                  {cand.muse_name && (
                                    <span className="cf-muse-pill sm">{cand.muse_name}</span>
                                  )}
                                  <span className="cf-cand-idx">#{cIdx + 1}</span>
                                  {!managerRunning && (
                                    <button
                                      type="button"
                                      className="cf-cand-del"
                                      disabled={approvingNode !== null || deletingCandidate || llmImageBusy}
                                      aria-label={t("cf.candidateDeleteBtn")}
                                      title={t("cf.candidateDeleteBtn")}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        void deleteCandidateOption({
                                          kind: "video",
                                          sceneIndex: idx,
                                          candidateIndex: cIdx,
                                          candidate: cand,
                                        });
                                      }}
                                    >
                                      <XIcon size={11} />
                                    </button>
                                  )}
                                </div>
                              )}
                              progress={scene.video.isRendering && <>
                                <span className="cf-spinner sm" aria-hidden="true" />
                                <span>
                                  {t("cf.generatingProgress", {
                                    ready: vidProgress.ready,
                                    total: vidTotalExpected,
                                  })}
                                </span>
                              </>}
                            />
                          ) : scene.video.isRendering ? (
                            <div className="cf-media-placeholder">
                              <span className="cf-spinner" aria-hidden="true" />
                              <span>
                                {vidTotalExpected > 1
                                  ? t("cf.generatingProgress", {
                                      ready: 0,
                                      total: vidTotalExpected,
                                    })
                                  : t("cf.videoRendering")}
                              </span>
                            </div>
                          ) : vidStatus.canRender ? (
                            <div className="cf-media-placeholder ok">
                              <CheckIcon size={18} />
                              <span>
                                {vidStatus.refLabels.length > 0
                                  ? t("cf.llmVideoRefReady")
                                  : t("cf.llmVideoReadyHint")}
                              </span>
                            </div>
                          ) : (
                            <div className="cf-media-placeholder">
                              <LockIcon size={16} />
                              <span>
                                {vidStatus.missingRefsReason ?? t("cf.videoLockedHint")}
                              </span>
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
                        </div>
                        <textarea
                          rows={3}
                          className="nowheel"
                          readOnly={managerRunning}
                          value={scene.video.customVideoPrompt ?? scene.plan.videoPrompt}
                          onChange={(e) => handleUpdateVideoPrompt(idx, e.target.value)}
                        />

                        <div className="cf-field">
                          <div className="cf-field-row">
                            <span className="cf-field-label">{t("cf.durationLabel")}</span>
                            <span className="cf-node-badge amber">
                              {scene.plan.durationSeconds}s
                            </span>
                          </div>
                          <input
                            type="range"
                            min={4}
                            max={10}
                            disabled={managerRunning}
                            value={scene.plan.durationSeconds}
                            onChange={(e) =>
                              handleUpdateSceneDuration(idx, Number(e.target.value))
                            }
                          />
                        </div>

                        {vidStatus.missingRefsReason && (
                          <div className="cf-warn-banner">{vidStatus.missingRefsReason}</div>
                        )}

                        {videoMuses.length === 0 && (
                          <div className="cf-warn-banner">{t("cf.noVidMuseWarn")}</div>
                        )}

                        {scene.video.error && (
                          <div className="cf-error-banner">{scene.video.error}</div>
                        )}
                      </div>
                    </div>
                  );
                })()}
              </Fragment>
            );
          })}
        </div>
      </div>

      {activePreview && (
        <CinemaFlowPreviewModal
          projectId={project.id}
          activePreview={activePreview}
          activeGallery={activeGallery}
          isImageGallery={Boolean(imageGallery)}
          isIngredients={isIngredients}
          fallbackAspectRatio={activePreview.type === "video" ? videoAspectRatio : aspectRatio}
          previousFramePreview={previousFramePreview}
          previousNodeOpen={previousNodeOpen}
          onTogglePreviousNode={() => setPreviousNodeOpen((cur) => !cur)}
          previewObjective={previewObjective}
          hasCharacterReference={(() => {
            const nk = activePreview.nodeKey;
            if (!nk) return false;
            if (nk === "characters" || nk === "character") {
              return characters.some((c) => c.images.some((img) => Boolean(img.file_path?.trim())));
            }
            if (isCharacterNodeKey(nk)) {
              const targetChar = characters.find((c) => c.id === normalizeCharacterNodeKey(nk));
              return Boolean(targetChar?.images.some((img) => Boolean(img.file_path?.trim())));
            }
            return resolveCharacterRefPathsForTarget(characters, characterEdges, nk, assets).length > 0;
          })()}
          onNavigate={navigatePreview}
          onClose={closePreview}
          actions={
            candidateModal ? (
              <div className="actions cf-preview-actions">
                <div className="cf-preview-actions-group">
                  {candidateTarget && (
                    <button type="button" className="btn" disabled={!canApproveCandidate}
                      onClick={() => void approveNodeResource(candidateTarget, candidateModal.candidate.file_path)}>
                      <CheckIcon size={14} />
                      <span>{candidateModal.kind === "video" ? (lang === "vi" ? "Duyệt tài nguyên" : "Approve resource") : t("cf.candidateCommitBtn")}</span>
                    </button>
                  )}
                    <button type="button" className="btn btn-danger"
                      disabled={!canDeleteCandidate}
                      onClick={() => void deleteCandidateOption(candidateModal)}>
                      <TrashIcon size={14} />
                      <span>{t("cf.candidateDeleteBtn")}</span>
                    </button>
                </div>
                <div className="cf-preview-actions-group">
                  <LlmImageGenerateAction
                    nodeKey={unapprovedImageNodeKey}
                    imageAgents={activeImageAgents}
                    selectedAgentId={selectedLlmImageAgentId}
                    onSelectAgentId={setSelectedLlmImageAgentId}
                    busy={llmImageBusy}
                    disabled={approvingNode !== null || deletingCandidate}
                    onGenerate={(key) => void handleGenerateLlmImageForNode(key)}
                  />
                  <button
                    type="button"
                    className="btn-ghost"
                    onClick={() =>
                      void downloadGatewayFile(
                        candidateModal.candidate.file_path,
                        fileName(candidateModal.candidate.file_path),
                      )
                    }
                  >
                    <DownloadIcon size={14} />
                    <span>{t("res.download")}</span>
                  </button>
                  <button type="button" className="btn-ghost" onClick={() => setCandidateModal(null)}>
                    {t("common.close")}
                  </button>
                </div>
              </div>
            ) : previewMedia ? (
              <div className="actions cf-preview-actions">
                <div className="cf-preview-actions-group">
                  <LlmImageGenerateAction
                    nodeKey={unapprovedImageNodeKey}
                    imageAgents={activeImageAgents}
                    selectedAgentId={selectedLlmImageAgentId}
                    onSelectAgentId={setSelectedLlmImageAgentId}
                    busy={llmImageBusy}
                    disabled={approvingNode !== null || deletingCandidate}
                    onGenerate={(key) => void handleGenerateLlmImageForNode(key)}
                  />
                </div>
                <div className="cf-preview-actions-group">
                  <button
                    type="button"
                    className="btn"
                    onClick={() =>
                      void downloadGatewayFile(
                        previewMedia.file_path,
                        fileName(previewMedia.file_path),
                      )
                    }
                  >
                    <DownloadIcon size={14} />
                    <span>{t("res.download")}</span>
                  </button>
                  <button type="button" className="btn-ghost" onClick={() => setPreviewMedia(null)}>
                    {t("common.close")}
                  </button>
                </div>
              </div>
            ) : null
          }
        />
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

      <KocPickerModal
        open={kocPickerCharId !== null && !managerRunning}
        maxSelect={20}
        onClose={() => setKocPickerCharId(null)}
        onConfirm={(refs) => {
          const targetId = kocPickerCharId;
          if (!managerRunningRef.current && targetId) {
            setCharacters((prev) =>
              prev.map((c) => {
                if (c.id !== targetId) return c;
                const seen = new Set(c.images.map((img) => img.file_path));
                const merged = [...c.images];
                for (const r of refs) {
                  if (!seen.has(r.file_path)) {
                    seen.add(r.file_path);
                    merged.push(r);
                  }
                }
                return { ...c, images: merged };
              }),
            );
          }
          setKocPickerCharId(null);
        }}
      />
      <CalendarTransferModal
        open={showCalendarModal}
        projectName={project.name}
        entries={resolveReleaseZipEntries(scenes, videoEdges)}
        onClose={() => setShowCalendarModal(false)}
      />
    </div>
  );
}
