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
  candidateImageTitle,
  canvasPreviewObjective,
  computeNodeCandidateProgress,
  getUnapprovedImageNodeKey,
  getPreviousFrameNodePreview,
} from "../studio/canvasPreview";
import { CalendarTransferModal } from "../studio/CalendarTransferModal";
import { downloadGatewayFile, ResourceThumbImage, ResourceVideoPlayer } from "../studio/canvasMedia";
import { createCanvasAutosaveScheduler } from "../studio/canvasAutosave";
import { downloadReleaseZipArchive, ReleaseNodeCard } from "../studio/ReleaseNodeCard";
import { TimelinePreviewNodeCard } from "../studio/TimelinePreviewNodeCard";
import { CinemaFlowPreviewModal } from "../studio/CinemaFlowPreviewModal";
import {
  computeDirectionalBezier,
  getBottomPortWorldPos,
  getTopPortWorldPos,
} from "../studio/canvasEdgeGeom";
import {
  computeTrimmedPromptSha1,
  executeObjectiveDescribeWithSave,
  setCachedObjective,
} from "../studio/mediaObjectiveStore";
import { MediaObjective } from "../studio/MediaObjective";
import {
  MAX_VIDEO_REF_PATHS,
  buildCanvasExportPayload,
  buildNodeDependencyBadges,
  getSampleCanvasJsonData,
  isAssetNodeKey,
  parseAssetNodeKey,
  parseCanvasImportV2,
  isRenderableImageEdge,
  isRenderableVideoEdge,
  remapAssetKeysAfterDelete,
  remapDeletedNodePathsAfterAssetDelete,
  removeImageFromAsset,
  removeImageFromFrame,
  resolveAssetImagePath,
  resolveAssetRefPathsForTarget,
  resolveScopedAssetsForTarget,
  sanitizeAssetList,
  collectEligibleObjectiveTargets,
  resolveNextSequentialStep,
  shouldResumeSequentialOnSelect,
  shouldRunScheduledSequentialResume,
  shouldSkipSequentialFrame,
  validateReferenceLimit,
} from "../studio/canvasAssets";
import {
  hydrateCharactersAndEdges,
  isBranchNodeKey,
  isCharacterNodeKey,
  isValidCharacterTargetKey,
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
  cancelAllToolProjectJobs,
  cancelToolProjectJob,
  cancelToolProjectJobSlot,
  approveCinemaResource,
  controlCinemaManager,
  generateNodeLlmImage,
  describeToolMediaObjective,
  getToolProject,
  fetchToolProjectJobs,
  generateToolMediaStream,
  generateToolStoryboard,
  resubmitToolProjectJobSlot,
  stopTrackingToolProjectJobSlot,
  subscribeToolProjectEvents,
  updateToolProject,
  uploadGatewayFile,
} from "../../lib/api";
import { CanvasJobPlaceholderCard } from "../studio/CanvasJobProgressList";
import {
  applySlotResultToRows,
  applySlotStatusToRows,
  bindStartedJobToRows,
  buildNodeGridItems,
  createPendingSlotRows,
  pendingSlotIdentityKey,
  reconcileToolJobsIntoSlotRows,
  slotIdentityKey,
  type CanvasJobSlotRow,
} from "../studio/canvasJobProgress";
import { fileName } from "../../lib/resources";
import { museConnectionInfo } from "../../lib/format";
import { tNow, useLang } from "../../lib/i18n";
import { isImageAgent } from "../../lib/imageAgents";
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
  clampTimelineWidth,
  computeTimelineNodePosition,
  isTimelineNodeKey,
  reconcileTimelineAfterStoryboardChange,
  TIMELINE_NODE_KEY,
} from "../../lib/timelinePreview";
import {
  dedupeMediaRefs,
  formatDeskOperator,
  isDeskOrchestrated,
  isIngredientsTool,
  MAX_INGREDIENTS_IMAGES,
  resolveIngredientImages,
} from "../../lib/studioTools";
import { newUuid } from "../../lib/uuid";
import type {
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
  UnlockIcon,
  PlayIcon,
  ReplyIcon,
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
const ROOT_WIDTH = 760;
const ROOT_HEIGHT = 360;
const BRANCH_HEIGHT = 156;
const FRAME_HEIGHT = 400;
const VIDEO_HEIGHT = 480;
const COL_GAP = 70;
const PORT_IN_Y_OFFSET = 72;
const PORT_OUT_Y_OFFSET = 300;

const ASPECT_RATIOS = ["9:16", "16:9", "1:1", "4:5", "3:4"] as const;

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

function clampDuration(raw: unknown, fallback = 8): number {
  const num = typeof raw === "number" && Number.isFinite(raw) ? Math.round(raw) : fallback;
  return Math.max(4, Math.min(10, num));
}

function clampSceneCount(raw: unknown, fallback = 8): number {
  const num = typeof raw === "number" && Number.isFinite(raw) ? Math.round(raw) : fallback;
  return Math.max(2, Math.min(50, num));
}

function parseFrameNodeKey(key: string): { type: "start" | "end"; index: number } | null {
  const m = /^(start|end)_(\d+)$/.exec(key);
  if (!m) return null;
  return { type: m[1] as "start" | "end", index: Number(m[2]) };
}

function parseVideoNodeKey(key: string): { index: number } | null {
  const m = /^video_(\d+)$/.exec(key);
  if (!m) return null;
  return { index: Number(m[1]) };
}

function isFrameNodeKey(key: string): boolean {
  return parseFrameNodeKey(key) !== null;
}

function isVideoNodeKey(key: string): boolean {
  return parseVideoNodeKey(key) !== null;
}

function buildDefaultImageEdges(numScenes: number, isIngredients = false): CinemaFlowEdge[] {
  if (isIngredients) return [];
  const edges: CinemaFlowEdge[] = [];
  for (let i = 0; i < numScenes; i++) {
    edges.push({ id: `img-se-${i}`, from: `start_${i}`, to: `end_${i}` });
    if (i >= 1) {
      edges.push({ id: `img-es-${i - 1}-${i}`, from: `end_${i - 1}`, to: `start_${i}` });
    }
  }
  return edges;
}

function sanitizeEdges(
  raw: unknown,
  validator: (key: string) => boolean,
  maxScenes?: number,
): CinemaFlowEdge[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<string>();
  const out: CinemaFlowEdge[] = [];
  const inBounds = (key: string): boolean => {
    if (key === "root" || isAssetNodeKey(key) || isReleaseNodeKey(key) || isTimelineNodeKey(key)) return true;
    const b = parseBranchNodeKey(key);
    if (b) return maxScenes === undefined || (b.index >= 0 && b.index < maxScenes);
    if (maxScenes === undefined) return true;
    const f = parseFrameNodeKey(key);
    if (f) return f.index >= 0 && f.index < maxScenes;
    const v = parseVideoNodeKey(key);
    if (v) return v.index >= 0 && v.index < maxScenes;
    return false;
  };
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const from = typeof obj.from === "string" ? obj.from.trim() : "";
    const to = typeof obj.to === "string" ? obj.to.trim() : "";
    const validAssetTarget =
      isAssetNodeKey(from) && (to === "root" || isBranchNodeKey(to) || validator(to));
    if (
      !from ||
      !to ||
      from === to ||
      (!validator(from) && !isAssetNodeKey(from)) ||
      (!validator(to) && !validAssetTarget) ||
      !inBounds(from) ||
      !inBounds(to)
    ) {
      continue;
    }
    const pairKey = `${from}->${to}`;
    if (seen.has(pairKey)) continue;
    seen.add(pairKey);
    out.push({
      id: typeof obj.id === "string" && obj.id.trim() ? obj.id.trim() : newUuid(),
      from,
      to,
    });
  }
  return out;
}

/** Returns true if `targetKey` is reachable from `startKey` following directed edges. */
function canReach(startKey: string, targetKey: string, edges: CinemaFlowEdge[]): boolean {
  if (startKey === targetKey) return true;
  const visited = new Set<string>([startKey]);
  const queue: string[] = [startKey];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const edge of edges) {
      if (edge.from !== cur) continue;
      if (edge.to === targetKey) return true;
      if (!visited.has(edge.to)) {
        visited.add(edge.to);
        queue.push(edge.to);
      }
    }
  }
  return false;
}

function formatNodeLabel(
  nodeKey: string,
  sceneList: CinemaFlowSceneState[],
  isIngredients = false,
): string {
  if (isReleaseNodeKey(nodeKey)) return "Release";
  if (isTimelineNodeKey(nodeKey)) return "Preview Timeline";
  const frameParsed = parseFrameNodeKey(nodeKey);
  if (frameParsed) {
    const id =
      sceneList[frameParsed.index]?.plan.id ||
      `S${String(frameParsed.index + 1).padStart(2, "0")}`;
    if (isIngredients && frameParsed.type === "start") {
      return `${id}_IMAGES`;
    }
    return `${id}_${frameParsed.type.toUpperCase()}`;
  }
  const vidParsed = parseVideoNodeKey(nodeKey);
  if (vidParsed) {
    const id =
      sceneList[vidParsed.index]?.plan.id ||
      `S${String(vidParsed.index + 1).padStart(2, "0")}`;
    return `${id}_VIDEO`;
  }
  return nodeKey;
}

function computeLayoutAnchors(numScenes: number, isIngredients = false) {
  const safeCount = Math.max(1, numScenes);
  const configImgX = 60;
  const startX = configImgX + CARD_WIDTH + COL_GAP;
  const sceneColumnsWidth = safeCount * CARD_WIDTH + (safeCount - 1) * COL_GAP;
  const rootX = Math.max(startX, startX + (sceneColumnsWidth - ROOT_WIDTH) / 2);
  const leftConfigX = Math.max(configImgX, rootX - CARD_WIDTH - COL_GAP);
  const charX = rootX + (ROOT_WIDTH - CARD_WIDTH) / 2;
  const charY = 50;
  const rootY = charY + ROOT_HEIGHT + 80;
  const tierBranchY = rootY + ROOT_HEIGHT + 110;
  const tierStartY = tierBranchY + BRANCH_HEIGHT + 75;
  const tierEndY = tierStartY + FRAME_HEIGHT + 130;
  const tierVideoY = isIngredients
    ? tierStartY + FRAME_HEIGHT + 110
    : tierEndY + FRAME_HEIGHT + 100;
  return {
    safeCount,
    leftConfigX,
    charX,
    charY,
    startX,
    rootX,
    rootY,
    tierBranchY,
    tierStartY,
    tierEndY,
    tierVideoY,
  };
}

function computeInitialLayout(
  numScenes: number,
  isIngredients = false,
): Record<string, CinemaFlowNodePosition> {
  const a = computeLayoutAnchors(numScenes, isIngredients);
  const positions: Record<string, CinemaFlowNodePosition> = {
    config: { x: a.leftConfigX, y: a.rootY },
    character_0: { x: a.charX, y: a.charY },
    root: { x: a.rootX, y: a.rootY },
    config_video: { x: a.rootX + ROOT_WIDTH + COL_GAP, y: a.rootY },
  };

  for (let i = 0; i < a.safeCount; i++) {
    const colX = a.startX + i * (CARD_WIDTH + COL_GAP);
    positions[`branch_${i}`] = { x: colX, y: a.tierBranchY };
    positions[`start_${i}`] = { x: colX, y: a.tierStartY };
    if (!isIngredients) {
      positions[`end_${i}`] = { x: colX, y: a.tierEndY };
    }
    positions[`video_${i}`] = { x: colX, y: a.tierVideoY };
  }
  return positions;
}

function sanitizeMediaRef(raw: unknown): CinemaFlowMediaRef | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const path = typeof r.file_path === "string" ? r.file_path.trim() : "";
  if (!path) return null;
  return {
    id: typeof r.id === "string" && r.id ? r.id : newUuid(),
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

function resolveVideoSelectedPath(
  video: Pick<CinemaFlowVideoState, "file_path" | "candidates" | "isRendering"> | undefined,
): string | null {
  if (!video) return null;
  if (video.file_path) return video.file_path;
  return null;
}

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
  const autoSequential = Boolean(r.autoSequential);
  const autoReuseImages = Boolean(r.autoReuseImages);
  const assets = sanitizeAssetList(r.assets, sanitizeMediaRef);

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
        locked: Boolean(rawStart.locked),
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
        locked: Boolean(rawEnd.locked),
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
        locked: Boolean(rawVid.locked),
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

  const baseLayout = computeInitialLayout(scenes.length || sceneCount, isIngredients);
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

  // Migrate legacy side-by-side top-row layouts where character sat next to root at y~50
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

  const frameEdgeValidator = (key: string): boolean =>
    isIngredients ? parseFrameNodeKey(key)?.type === "start" : isFrameNodeKey(key);
  const hasReleaseObj =
    Boolean(r.release && typeof r.release === "object" && !Array.isArray(r.release));
  const release: CinemaFlowReleaseState | null = hasReleaseObj
    ? {
        ...(typeof (r.release as Record<string, unknown>).createdAt === "number"
          ? { createdAt: (r.release as Record<string, unknown>).createdAt as number }
          : {}),
      }
    : null;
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
  const hasTimelineObj = Boolean(
    r.timelinePreview && typeof r.timelinePreview === "object" && !Array.isArray(r.timelinePreview),
  );
  const timelinePreview: CinemaFlowTimelinePreviewState | null = hasTimelineObj
    ? {
        ...(typeof (r.timelinePreview as Record<string, unknown>).createdAt === "number"
          ? { createdAt: (r.timelinePreview as Record<string, unknown>).createdAt as number }
          : {}),
        ...(clampTimelineWidth((r.timelinePreview as Record<string, unknown>).width) !== undefined
          ? { width: clampTimelineWidth((r.timelinePreview as Record<string, unknown>).width) }
          : {}),
      }
    : null;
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
  const hydratedImageEdges =
    sanitizeEdges(r.imageEdges, frameEdgeValidator, scenes.length) ??
    (scenes.length > 0 ? buildDefaultImageEdges(scenes.length, isIngredients) : []);
  const hydratedVideoEdges =
    sanitizeEdges(
      r.videoEdges,
      (k) =>
        isVideoNodeKey(k) ||
        (Boolean(release) && isReleaseNodeKey(k)) ||
        (Boolean(timelinePreview) && isTimelineNodeKey(k)),
      scenes.length,
    ) ?? [];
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
    autoSequential,
    autoReuseImages,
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
  autoSequential: boolean;
  autoReuseImages: boolean;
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
    autoSequential: params.autoSequential,
    autoReuseImages: params.autoReuseImages,
    ...(params.deskQualityTier !== undefined ? { deskQualityTier: params.deskQualityTier } : {}),
    ...(params.deskQaMode !== undefined ? { deskQaMode: params.deskQaMode } : {}),
    ...(params.imageAgentId !== undefined ? { imageAgentId: params.imageAgentId } : {}),
    characterPrompt: legacyChar.characterPrompt,
    characterImages: legacyChar.characterImages,
    characters,
    characterEdges,
    ...(params.assets && params.assets.length > 0 ? { assets: params.assets } : {}),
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
        ...(s.startFrame.locked ? { locked: true } : {}),
      },
      endFrame: {
        prompt: s.endFrame.prompt,
        candidates: s.endFrame.candidates,
        selected: s.endFrame.selected,
        ...(s.endFrame.locked ? { locked: true } : {}),
      },
      video: {
        file_path: s.video.file_path,
        candidates: s.video.candidates ?? [],
        ...(s.video.muse_recipient ? { muse_recipient: s.video.muse_recipient } : {}),
        ...(s.video.muse_name ? { muse_name: s.video.muse_name } : {}),
        ...(s.video.lastRenderDuration != null
          ? { lastRenderDuration: s.video.lastRenderDuration }
          : {}),
        ...(s.video.locked ? { locked: true } : {}),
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

function mergeRefsInBatchSlotOrder(
  existingRefs: CinemaFlowMediaRef[],
  newlyArrived: CinemaFlowMediaRef[],
  batchSlotByPath: ReadonlyMap<string, number>,
): CinemaFlowMediaRef[] {
  const combined = dedupeMediaRefs([...existingRefs, ...newlyArrived]);
  if (batchSlotByPath.size === 0) return combined;
  const inBatch: Array<{ ref: CinemaFlowMediaRef; slot: number }> = [];
  const rest: CinemaFlowMediaRef[] = [];
  for (const ref of combined) {
    const slot = batchSlotByPath.get(ref.file_path);
    if (slot !== undefined) {
      inBatch.push({ ref, slot });
    } else {
      rest.push(ref);
    }
  }
  inBatch.sort((a, b) => a.slot - b.slot);
  return [...inBatch.map((entry) => entry.ref), ...rest];
}

function extractRefsFromGenerationJob(
  job: ToolGenerationJob,
  nowIso: string,
  locallyCancelledSlotKeys?: ReadonlySet<string>,
): CinemaFlowMediaRef[] {
  const refs: CinemaFlowMediaRef[] = [];
  const seen = new Set<string>();
  const cancelledBySlot = new Set(
    job.jobs
      .filter((slot) => slot.local_cancelled || slot.status === "cancelled")
      .map((slot) => slot.index),
  );
  for (const entry of [...job.results].sort((a, b) => a.index - b.index)) {
    if (
      cancelledBySlot.has(entry.index) ||
      locallyCancelledSlotKeys?.has(slotIdentityKey(job.id, entry.index))
    ) {
      continue;
    }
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
  deletedPaths: ReadonlySet<string>,
): CinemaFlowMediaRef[] {
  const seen = new Set<string>();
  const out: CinemaFlowMediaRef[] = [];
  for (const ref of existing) {
    if (!ref.file_path || deletedPaths.has(ref.file_path) || seen.has(ref.file_path)) {
      continue;
    }
    seen.add(ref.file_path);
    out.push(ref);
  }
  for (const ref of incoming) {
    if (!ref.file_path || deletedPaths.has(ref.file_path) || seen.has(ref.file_path)) {
      continue;
    }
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
    ...(frame.locked ? { locked: true } : {}),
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
    ...(video.locked ? { locked: true } : {}),
    customVideoPrompt: video.customVideoPrompt ?? fallbackPrompt,
  };
}

function mergedNodeDeletedSet(
  globalDeleted: ReadonlySet<string>,
  deletedNodePaths: ReadonlyMap<string, ReadonlySet<string>> | undefined,
  nodeKey: string,
): ReadonlySet<string> {
  const nodeSet = deletedNodePaths?.get(nodeKey);
  if (!nodeSet || nodeSet.size === 0) return globalDeleted;
  if (globalDeleted.size === 0) return nodeSet;
  return new Set([...globalDeleted, ...nodeSet]);
}

function applyJobsToScenesAndSnapshot(params: {
  prevScenes: CinemaFlowSceneState[];
  jobs: ToolGenerationJob[];
  serverState: CinemaFlowProjectState | null;
  imageEdges: CinemaFlowEdge[];
  autoReuse: boolean;
  isIngredients?: boolean;
  deletedPaths: ReadonlySet<string>;
  deletedNodePaths?: ReadonlyMap<string, ReadonlySet<string>>;
  locallyCancelledSlotKeys?: ReadonlySet<string>;
  lastSavedSnapshotObj: CinemaFlowProjectState;
  nowIso: string;
}): {
  scenes: CinemaFlowSceneState[];
  scenesChanged: boolean;
  nextSavedSnapshotObj: CinemaFlowProjectState;
  savedSnapshotChanged: boolean;
} {
  const {
    prevScenes,
    jobs,
    serverState,
    imageEdges,
    autoReuse,
    isIngredients = false,
    deletedPaths,
    deletedNodePaths,
    locallyCancelledSlotKeys,
    lastSavedSnapshotObj,
    nowIso,
  } = params;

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
      ...(isStart
        ? { isExactVisualReuse: Boolean(source.isExactVisualReuse) }
        : {}),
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
    const jobDeletedPaths = mergedNodeDeletedSet(
      deletedPaths,
      deletedNodePaths,
      `${job.node_type}_${idx}`,
    );
    const arrivedRefs = extractRefsFromGenerationJob(job, nowIso, locallyCancelledSlotKeys).filter(
      (r) => !jobDeletedPaths.has(r.file_path),
    );

    if (job.node_type === "start" || job.node_type === "end") {
      const isStart = job.node_type === "start";
      const frame = isStart ? scene.startFrame : scene.endFrame;
      const srvFrame = srvScene ? (isStart ? srvScene.startFrame : srvScene.endFrame) : undefined;
      let nextFrame = frame;

      if (isIngredients && isStart) {
        const existingImgs = resolveIngredientImages(frame);
        const existingPaths = new Set(existingImgs.map((img) => img.file_path));
        let mergedCands = mergeUniqueMediaRefs(
          frame.candidates,
          srvFrame?.candidates ?? [],
          jobDeletedPaths,
        );
        mergedCands = mergeUniqueMediaRefs(mergedCands, arrivedRefs, jobDeletedPaths).filter(
          (c) => !existingPaths.has(c.file_path),
        );
        if (srvFrame?.candidates.length) {
          mergedCands = alignMediaRefsWithServer(mergedCands, srvFrame.candidates);
        }
        if (job.status === "running") {
          nextFrame = {
            ...frame,
            candidates: mergedCands,
            isGenerating: true,
            error: null,
          };
        } else if (job.status === "done") {
          const nextImgs = dedupeMediaRefs([...mergedCands, ...existingImgs]);
          nextFrame = {
            ...frame,
            selectedImages: nextImgs,
            selected: nextImgs[0] ?? null,
            candidates: [],
            isGenerating: false,
            isExactVisualReuse: false,
            error: nextImgs.length === 0 ? job.error || null : null,
          };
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
      } else if (frame.selected) {
        if (job.status !== "running" && (frame.isGenerating || frame.error)) {
          nextFrame = { ...frame, isGenerating: false, error: null };
        }
      } else {
        let mergedCands = mergeUniqueMediaRefs(
          frame.candidates,
          srvFrame?.candidates ?? [],
          jobDeletedPaths,
        );
        mergedCands = mergeUniqueMediaRefs(mergedCands, arrivedRefs, jobDeletedPaths);
        if (srvFrame?.candidates.length) {
          mergedCands = alignMediaRefsWithServer(mergedCands, srvFrame.candidates);
        }
        if (job.status === "done" && srvFrame) {
          if (srvFrame.selected && !jobDeletedPaths.has(srvFrame.selected.file_path)) {
            nextFrame = {
              ...frame,
              selected: srvFrame.selected,
              candidates: [],
              isGenerating: false,
              error: null,
              isExactVisualReuse: Boolean(srvFrame.isExactVisualReuse),
            };
          }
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
                mergedCands.length === 0
                  ? job.error || tNow("api.failed")
                  : frame.error ?? null,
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

      if (job.status === "done" && !isStart && autoReuse && nextFrame.selected) {
        const nextIdx = idx + 1;
        const hasNextEdge =
          nextIdx >= 2 &&
          nextIdx < nextScenes.length &&
          imageEdges.some((e) => e.from === `end_${idx}` && e.to === `start_${nextIdx}`);
        const nextScene = nextScenes[nextIdx];
        if (hasNextEdge && nextScene && !nextScene.startFrame.selected) {
          const reusedStart: CinemaFlowFrameState = {
            ...nextScene.startFrame,
            selected: nextFrame.selected,
            candidates: [],
            isExactVisualReuse: true,
          };
          nextScenes[nextIdx] = { ...nextScene, startFrame: reusedStart };
          scenesChanged = true;

          const srvNextStart = serverState?.scenes[nextIdx]?.startFrame;
          if (srvNextStart?.selected) {
            syncSavedFrame(nextIdx, true, reusedStart, srvNextStart);
          }
        }
      }
      continue;
    }

    // Video node
    const vid = scene.video;
    const srvVid = srvScene?.video;
    let nextVid = vid;

    if (vid.file_path) {
      if (job.status !== "running" && (vid.isRendering || vid.error)) {
        nextVid = { ...vid, isRendering: false, error: null };
      }
    } else {
      let mergedCands = mergeUniqueMediaRefs(
        vid.candidates ?? [],
        srvVid?.candidates ?? [],
        jobDeletedPaths,
      );
      mergedCands = mergeUniqueMediaRefs(mergedCands, arrivedRefs, jobDeletedPaths);
      if (srvVid?.candidates?.length) {
        mergedCands = alignMediaRefsWithServer(mergedCands, srvVid.candidates);
      }
      if (job.status === "done" && srvVid) {
        if (srvVid.file_path && !jobDeletedPaths.has(srvVid.file_path)) {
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
              mergedCands.length === 0
                ? job.error || tNow("api.failed")
                : vid.error ?? null,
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
  snapshotSent: CinemaFlowProjectState;
  serverState: CinemaFlowProjectState;
  deletedPaths: ReadonlySet<string>;
  deletedNodePaths?: ReadonlyMap<string, ReadonlySet<string>>;
  lastSavedSnapshotObj: CinemaFlowProjectState;
}): {
  scenes: CinemaFlowSceneState[];
  scenesChanged: boolean;
  nextSavedSnapshotObj: CinemaFlowProjectState;
  savedSnapshotChanged: boolean;
} {
  const { prevScenes, snapshotSent, serverState, deletedPaths, deletedNodePaths, lastSavedSnapshotObj } = params;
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
      const nodeDeleted = mergedNodeDeletedSet(
        deletedPaths,
        deletedNodePaths,
        `${isStart ? "start" : "end"}_${i}`,
      );

      const srvSel = srvFrame.selected;
      const addedSelected =
        srvSel &&
        sentFrame?.selected?.file_path !== srvSel.file_path &&
        !nodeDeleted.has(srvSel.file_path)
          ? srvSel
          : null;

      const sentCandPaths = new Set((sentFrame?.candidates ?? []).map((c) => c.file_path));
      const addedCands = srvFrame.candidates.filter(
        (c) => !sentCandPaths.has(c.file_path) && !nodeDeleted.has(c.file_path),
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
            candidates: mergeUniqueMediaRefs(localFrame.candidates, addedCands, nodeDeleted),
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
    const vidDeleted = mergedNodeDeletedSet(deletedPaths, deletedNodePaths, `video_${i}`);
    const addedVidPath =
      srvVid.file_path &&
      sentVid?.file_path !== srvVid.file_path &&
      !vidDeleted.has(srvVid.file_path)
        ? srvVid.file_path
        : null;
    const sentVidCandPaths = new Set((sentVid?.candidates ?? []).map((c) => c.file_path));
    const addedVidCands = (srvVid.candidates ?? []).filter(
      (c) => !sentVidCandPaths.has(c.file_path) && !vidDeleted.has(c.file_path),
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

  return {
    scenes: scenesChanged ? nextScenes : prevScenes,
    scenesChanged,
    nextSavedSnapshotObj: savedSnapshotChanged
      ? { ...lastSavedSnapshotObj, scenes: nextSavedScenes }
      : lastSavedSnapshotObj,
    savedSnapshotChanged,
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

export function CinemaFlowCanvas(props: {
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
  const productionUnavailable = project.production_dispatch_available === false
    ? t("cf.productionDispatchUnavailable")
    : null;
  const isIngredients = isIngredientsTool(project.tool_id);
  const isDesk = isDeskOrchestrated(project);
  const [manager, setManager] = useState(project.manager);
  const [managerBusy, setManagerBusy] = useState(false);
  const managerRunning = manager?.status === "running";
  useEffect(() => { setManager(project.manager); }, [project.manager]);

  const initialHydrated = useMemo(() => hydrateState(project.state, isIngredients), [project.id, isIngredients]);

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
  const [autoSequential, setAutoSequential] = useState<boolean>(initialHydrated.autoSequential);
  const [autoReuseImages, setAutoReuseImages] = useState<boolean>(initialHydrated.autoReuseImages);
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
  const [isAutoGenerating, setIsAutoGenerating] = useState(false);
  const [isBatchRendering, setIsBatchRendering] = useState(false);
  const videoFileInputRef = useRef<HTMLInputElement>(null);
  const videoUploadTargetRef = useRef<{ projectId: string; sceneId: string } | null>(null);
  const videoUploadsRef = useRef(new Set<string>());
  const [videoUploads, setVideoUploads] = useState<ReadonlySet<string>>(() => new Set());
  const [frameTotalMap, setFrameTotalMap] = useState<Record<string, number>>({});
  const [frameCompletedMap, setFrameCompletedMap] = useState<Record<string, number>>({});
  const [videoTotalMap, setVideoTotalMap] = useState<Record<string, number>>({});
  const [videoCompletedMap, setVideoCompletedMap] = useState<Record<string, number>>({});
  const [slotRows, setSlotRows] = useState<CanvasJobSlotRow[]>([]);
  const slotRowsRef = useRef<CanvasJobSlotRow[]>(slotRows);
  slotRowsRef.current = slotRows;
  const locallyCancelledSlotKeysRef = useRef<Set<string>>(new Set());
  const slotRowsByNodeKey = useMemo(() => {
    const map: Record<string, CanvasJobSlotRow[]> = {};
    for (const row of slotRows) {
      (map[row.nodeKey] ??= []).push(row);
    }
    return map;
  }, [slotRows]);

  const [saveStatus, setSaveStatus] = useState<"saved" | "saving" | "dirty" | "error">("saved");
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
        autoSequential: initialHydrated.autoSequential,
        autoReuseImages: initialHydrated.autoReuseImages,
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
  const saveStatusRef = useRef(saveStatus);
  saveStatusRef.current = saveStatus;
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

  // Refs for async sequential / batch loops & per-frame generation tokens
  const scenesRef = useRef<CinemaFlowSceneState[]>(scenes);
  scenesRef.current = scenes;
  const imageEdgesRef = useRef<CinemaFlowEdge[]>(imageEdges);
  imageEdgesRef.current = imageEdges;
  const videoEdgesRef = useRef<CinemaFlowEdge[]>(videoEdges);
  videoEdgesRef.current = videoEdges;
  const charactersRef = useRef<CinemaFlowCharacterState[]>(characters);
  charactersRef.current = characters;
  const characterEdgesRef = useRef<CinemaFlowEdge[]>(characterEdges);
  characterEdgesRef.current = characterEdges;
  const assetsRef = useRef<CinemaFlowAssetState[]>(assets);
  assetsRef.current = assets;
  const nodePositionsRef = useRef<Record<string, CinemaFlowNodePosition>>(nodePositions);
  nodePositionsRef.current = nodePositions;
  const aspectRatioRef = useRef<string>(aspectRatio);
  aspectRatioRef.current = aspectRatio;
  const genCountRef = useRef<number>(genCountPerNode);
  const videoAspectRatioRef = useRef<string>(videoAspectRatio);
  videoAspectRatioRef.current = videoAspectRatio;
  const videoGenCountRef = useRef<number>(videoGenCountPerNode);
  const autoSequentialRef = useRef<boolean>(autoSequential);
  autoSequentialRef.current = autoSequential;
  const autoReuseRef = useRef<boolean>(autoReuseImages);
  autoReuseRef.current = autoReuseImages;
  const cancelAutoRef = useRef<boolean>(false);
  const cancelBatchVideoRef = useRef<boolean>(false);
  const pipelineRunIdRef = useRef<number>(0);
  const isSequentialRunningRef = useRef<boolean>(false);
  const activeSeqFrameKeyRef = useRef<string | null>(null);
  const pendingSeqTimerRef = useRef<number | null>(null);
  const batchRunIdRef = useRef<number>(0);
  const isMountedRef = useRef<boolean>(true);
  const activeProjectIdRef = useRef<string>(project.id);
  activeProjectIdRef.current = project.id;
  const deletedCandidateIdsRef = useRef<Set<string>>(new Set());
  const deletedCandidatePathsRef = useRef<Set<string>>(new Set());
  const deletedNodePathsRef = useRef<Map<string, Set<string>>>(new Map());
  const deletedAssetIdsRef = useRef<Set<string>>(new Set());

  const markDeletedForNode = useCallback((nodeKey: string, filePath?: string | null) => {
    const clean = filePath?.trim();
    if (!clean) return;
    let set = deletedNodePathsRef.current.get(nodeKey);
    if (!set) {
      set = new Set<string>();
      deletedNodePathsRef.current.set(nodeKey, set);
    }
    set.add(clean);
  }, []);

  const unmarkDeletedForNode = useCallback((nodeKey: string, filePath?: string | null) => {
    const clean = filePath?.trim();
    if (!clean) return;
    deletedNodePathsRef.current.get(nodeKey)?.delete(clean);
  }, []);

  const isDeletedForNode = useCallback((nodeKey: string, filePath?: string | null): boolean => {
    const clean = filePath?.trim();
    if (!clean) return false;
    return (
      deletedCandidatePathsRef.current.has(clean) ||
      Boolean(deletedNodePathsRef.current.get(nodeKey)?.has(clean))
    );
  }, []);

  const serializeDeletedNodePaths = useCallback((): Record<string, string[]> | undefined => {
    if (deletedNodePathsRef.current.size === 0) return undefined;
    const out: Record<string, string[]> = {};
    for (const [nodeKey, set] of deletedNodePathsRef.current.entries()) {
      if (set.size > 0) out[nodeKey] = Array.from(set);
    }
    return Object.keys(out).length > 0 ? out : undefined;
  }, []);
  const genTokenRef = useRef<Record<string, number>>({});
  const genAbortRef = useRef<Record<string, AbortController>>({});
  const vidTokenRef = useRef<Record<string, number>>({});
  const vidAbortRef = useRef<Record<string, AbortController>>({});
  const [generatingAllObjectives, setGeneratingAllObjectives] = useState(false);
  const [objectivesProgress, setObjectivesProgress] = useState<{ done: number; total: number } | null>(null);
  const generatingAllObjectivesRef = useRef<boolean>(false);
  const allObjectivesAbortRef = useRef<AbortController | null>(null);
  const planningAbortRef = useRef<AbortController | null>(null);
  const frameJobIdRef = useRef<Record<string, string>>({});
  const vidJobIdRef = useRef<Record<string, string>>({});
  const jobMetaRef = useRef<
    Record<
      string,
      { kind: "image" | "video"; scene_index: number; node_type: "start" | "end" | "video" }
    >
  >({});
  const sseOwnedJobIdsRef = useRef<Set<string>>(new Set());
  const trackedJobIdsRef = useRef<Set<string>>(new Set());
  const cancelledJobIdsRef = useRef<Set<string>>(new Set());
  const remoteCancelPendingKeysRef = useRef<Set<string>>(new Set());
  const processedTerminalJobIdsRef = useRef<Set<string>>(new Set());
  const [hasTrackedJobs, setHasTrackedJobs] = useState<boolean>(false);

  const syncTrackedJobs = useCallback(() => {
    setHasTrackedJobs(trackedJobIdsRef.current.size > 0);
  }, []);

  const cancelAllFrameGenerations = useCallback(() => {
    for (const [key, ctrl] of Object.entries(genAbortRef.current)) {
      ctrl.abort();
      genTokenRef.current[key] = (genTokenRef.current[key] ?? 0) + 1;
    }
    genAbortRef.current = {};
  }, []);

  const cancelAllVideoGenerations = useCallback(() => {
    for (const [key, ctrl] of Object.entries(vidAbortRef.current)) {
      ctrl.abort();
      vidTokenRef.current[key] = (vidTokenRef.current[key] ?? 0) + 1;
    }
    vidAbortRef.current = {};
  }, []);

  /**
   * Aborts only local SSE fetch controllers & polling timers without cancelling
   * server-side jobs (used on Back navigation, unmount, or project switching).
   */
  const cleanupLocalListeners = useCallback((opts?: { keepPlanning?: boolean }) => {
    pipelineRunIdRef.current += 1;
    isSequentialRunningRef.current = false;
    activeSeqFrameKeyRef.current = null;
    if (pendingSeqTimerRef.current !== null) {
      window.clearTimeout(pendingSeqTimerRef.current);
      pendingSeqTimerRef.current = null;
    }
    batchRunIdRef.current += 1;
    cancelAutoRef.current = true;
    cancelBatchVideoRef.current = true;
    if (allObjectivesAbortRef.current) {
      allObjectivesAbortRef.current.abort();
      allObjectivesAbortRef.current = null;
    }
    generatingAllObjectivesRef.current = false;
    if (planningAbortRef.current) {
      planningAbortRef.current.abort();
      planningAbortRef.current = null;
    }
    if (!opts?.keepPlanning) {
      setIsPlanning(false);
      setPlanningProgress(null);
    }
    cancelAllFrameGenerations();
    cancelAllVideoGenerations();
    sseOwnedJobIdsRef.current.clear();
    trackedJobIdsRef.current.clear();
    setHasTrackedJobs(false);
  }, [cancelAllFrameGenerations, cancelAllVideoGenerations]);

  const cancelNodeJob = useCallback(
    (kind: "frame" | "video", key: string): boolean => {
      const map = kind === "frame" ? frameJobIdRef.current : vidJobIdRef.current;
      const toCancel = new Set<string>();
      if (map[key]) {
        toCancel.add(map[key]);
        delete map[key];
      }
      for (const id of trackedJobIdsRef.current) {
        const meta = jobMetaRef.current[id];
        if (!meta) continue;
        const metaKey =
          meta.node_type === "video"
            ? `video_${meta.scene_index}`
            : `${meta.scene_index}_${meta.node_type}`;
        if ((kind === "video" ? meta.kind === "video" : meta.kind === "image") && metaKey === key) {
          toCancel.add(id);
        }
      }
      if (toCancel.size === 0) return false;
      let removedTracked = false;
      for (const jobId of toCancel) {
        cancelledJobIdsRef.current.add(jobId);
        sseOwnedJobIdsRef.current.delete(jobId);
        if (trackedJobIdsRef.current.delete(jobId)) {
          removedTracked = true;
        }
        void cancelToolProjectJob(activeProjectIdRef.current, jobId);
      }
      if (removedTracked) syncTrackedJobs();
      return true;
    },
    [syncTrackedJobs],
  );

  const cancelBatchVideo = useCallback(() => {
    cancelBatchVideoRef.current = true;
    batchRunIdRef.current += 1;
    cancelAllVideoGenerations();

    const toCancel = new Set<string>(Object.values(vidJobIdRef.current));
    for (const id of trackedJobIdsRef.current) {
      if (jobMetaRef.current[id]?.kind === "video") {
        toCancel.add(id);
      }
    }
    vidJobIdRef.current = {};
    let removedTracked = false;
    for (const jobId of toCancel) {
      cancelledJobIdsRef.current.add(jobId);
      sseOwnedJobIdsRef.current.delete(jobId);
      if (trackedJobIdsRef.current.delete(jobId)) {
        removedTracked = true;
      }
      void cancelToolProjectJob(activeProjectIdRef.current, jobId);
    }
    if (removedTracked) syncTrackedJobs();

    setIsBatchRendering(false);
    setScenes((prev) =>
      prev.map((s) =>
        s.video.isRendering ? { ...s, video: { ...s.video, isRendering: false } } : s,
      ),
    );
  }, [cancelAllVideoGenerations, syncTrackedJobs]);

  const stopSequentialPipeline = useCallback(() => {
    cancelAutoRef.current = true;
    pipelineRunIdRef.current += 1;
    isSequentialRunningRef.current = false;
    activeSeqFrameKeyRef.current = null;
    if (pendingSeqTimerRef.current !== null) {
      window.clearTimeout(pendingSeqTimerRef.current);
      pendingSeqTimerRef.current = null;
    }
    cancelAllFrameGenerations();

    const toCancel = new Set<string>(Object.values(frameJobIdRef.current));
    for (const id of trackedJobIdsRef.current) {
      if (jobMetaRef.current[id]?.kind === "image") {
        toCancel.add(id);
      }
    }
    frameJobIdRef.current = {};
    let removedTracked = false;
    for (const jobId of toCancel) {
      cancelledJobIdsRef.current.add(jobId);
      sseOwnedJobIdsRef.current.delete(jobId);
      if (trackedJobIdsRef.current.delete(jobId)) {
        removedTracked = true;
      }
      void cancelToolProjectJob(activeProjectIdRef.current, jobId);
    }
    if (removedTracked) syncTrackedJobs();

    setIsAutoGenerating(false);
    setScenes((prev) =>
      prev.map((s) =>
        s.startFrame.isGenerating || s.endFrame.isGenerating
          ? {
              ...s,
              startFrame: s.startFrame.isGenerating
                ? { ...s.startFrame, isGenerating: false }
                : s.startFrame,
              endFrame: s.endFrame.isGenerating
                ? { ...s.endFrame, isGenerating: false }
                : s.endFrame,
            }
          : s,
      ),
    );
  }, [cancelAllFrameGenerations, syncTrackedJobs]);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      cleanupLocalListeners();
    };
  }, [cleanupLocalListeners]);

  // Viewport transform (pan & zoom)
  const [transform, setTransform] = useState<{ x: number; y: number; zoom: number }>({
    x: 32,
    y: 28,
    zoom: 0.72,
  });
  const containerRef = useRef<HTMLDivElement | null>(null);
  const rootNodeRef = useRef<HTMLDivElement | null>(null);
  const [rootMeasuredHeight, setRootMeasuredHeight] = useState<number>(ROOT_HEIGHT);
  useEffect(() => {
    const el = rootNodeRef.current;
    if (!el) return;
    const measure = () => {
      const next = Math.round(el.offsetHeight);
      if (next > 0) {
        setRootMeasuredHeight((prev) => (prev === next ? prev : next));
      }
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [project.id]);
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

  // Port-to-port connection drag / click state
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
  const [pendingConnectFrom, setPendingConnectFrom] = useState<string | null>(null);
  const [pendingConnectOutSide, setPendingConnectOutSide] = useState<"right" | "bottom">("right");
  const [hoveredInPort, setHoveredInPort] = useState<string | null>(null);

  // Modals & file inputs
  const [showKnowledgeModal, setShowKnowledgeModal] = useState(false);
  const [showGuideModal, setShowGuideModal] = useState(false);
  const [showSampleModal, setShowSampleModal] = useState(false);
  const [copiedSample, setCopiedSample] = useState(false);
  const [previewMedia, setPreviewMedia] = useState<CanvasPreviewMedia | null>(null);
  const previewImages = useMemo(
    () => canvasPreviewImages(characters, scenes, assets, { isIngredients }),
    [characters, scenes, assets, isIngredients],
  );
  const previewVideos = useMemo(() => canvasPreviewVideos(scenes), [scenes]);
  const candidatePreviewImages = useMemo(
    () => canvasFrameCandidatePreviews(scenes, { isIngredients }),
    [scenes, isIngredients],
  );
  const candidatePreviewVideos = useMemo(() => canvasVideoCandidatePreviews(scenes), [scenes]);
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
  const unapprovedImageNodeKey = getUnapprovedImageNodeKey(activePreview, scenes);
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

  const handleAddCharacter = useCallback(() => {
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
      const rootPos = prev.root ?? { x: 450, y: 490 };
      let nextX = rootPos.x + (ROOT_WIDTH - CARD_WIDTH) / 2;
      let nextY = Math.max(50, rootPos.y - ROOT_HEIGHT - 80);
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
  }, []);

  const handleDeleteCharacter = useCallback(
    (charId: string) => {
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
    [],
  );

  const handleAddAsset = useCallback(() => {
    const idx = assetsRef.current.length;
    const newAsset: CinemaFlowAssetState = {
      id: `asset_${Date.now().toString(36)}`,
      nameVi: `Tài sản ${idx + 1}`,
      kind: "prop",
      prompt: "",
      candidates: [],
      selected: null,
    };
    setNodePositions((prev) => {
      const charPos = prev.character_0 ?? prev.character ?? { x: 40, y: 240 };
      return {
        ...prev,
        [`asset_${idx}`]: {
          x: charPos.x + (idx + 1) * (CARD_WIDTH + 32),
          y: charPos.y,
        },
      };
    });
    setAssets((prev) => [...prev, newAsset]);
  }, []);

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
        videoEdges: videoEdgesRef.current,
      });
    } catch (err) {
      toast(err instanceof Error ? err.message : tNow("api.failed"));
    } finally {
      setIsDownloadingReleaseZip(false);
    }
  }, [isDownloadingReleaseZip, project.name]);

  const handleDeleteAsset = useCallback((idx: number) => {
    const target = assetsRef.current[idx];
    if (target?.uid?.trim()) deletedAssetIdsRef.current.add(target.uid.trim());
    if (target?.id?.trim()) deletedAssetIdsRef.current.add(target.id.trim());
    setAssets((prev) => prev.filter((_, i) => i !== idx));
    deletedNodePathsRef.current = remapDeletedNodePathsAfterAssetDelete(
      idx,
      deletedNodePathsRef.current,
    );
    const remappedImg = remapAssetKeysAfterDelete(idx, imageEdgesRef.current, nodePositions);
    const remappedVid = remapAssetKeysAfterDelete(idx, videoEdgesRef.current, {});
    setImageEdges(remappedImg.edges);
    setVideoEdges(remappedVid.edges);
    setNodePositions(remappedImg.nodePositions);
    if (isAssetNodeKey(pendingConnectFrom)) {
      setPendingConnectFrom(null);
    }
  }, [nodePositions, pendingConnectFrom]);

  const handleGenerateAssetImages = async (idx: number) => {
    if (productionUnavailable) {
      toast(productionUnavailable);
      return;
    }
    const asset = assetsRef.current[idx];
    const prompt = asset?.prompt.trim() ?? "";
    if (!asset || !prompt || asset.isGenerating || managerRunning || imageCount <= 0) return;
    const nodeKey = `asset_${idx}`;
    const charRefs = resolveCharacterRefPathsForTarget(
      charactersRef.current,
      characterEdgesRef.current,
      nodeKey,
      assetsRef.current,
    );
    const targetProjectId = project.id;
    setAssets((prev) => prev.map((a, i) => (i === idx ? { ...a, isGenerating: true, error: null } : a)));
    try {
      const res = await generateToolMediaStream(targetProjectId, {
        kind: "image",
        prompt,
        aspect_ratio: aspectRatio,
        count: imageCount,
        ...(charRefs.length > 0 ? { reference_file_paths: charRefs } : {}),
      });
      if (!isMountedRef.current || activeProjectIdRef.current !== targetProjectId) return;
      if (res.error) {
        setAssets((prev) => prev.map((a, i) => (i === idx ? { ...a, isGenerating: false, error: res.error } : a)));
        toast(t("common.errorPrefix", { err: res.error }));
        return;
      }
      if (Array.isArray(res.items) && res.items.length > 0) {
        const now = Date.now();
        const newRefs: CinemaFlowMediaRef[] = res.items.map((item, cIdx) => ({
          id: `asset_gen_${now}_${cIdx}`,
          file_path: item.file_path,
          muse_name: item.muse_name ?? res.muse_name ?? "Muse",
        }));
        setAssets((prev) =>
          prev.map((a, i) =>
            i === idx
              ? {
                  ...a,
                  isGenerating: false,
                  candidates: [...a.candidates, ...newRefs],
                  selected: a.selected ?? newRefs[0],
                }
              : a,
          ),
        );
      } else {
        setAssets((prev) => prev.map((a, i) => (i === idx ? { ...a, isGenerating: false } : a)));
      }
    } catch (err) {
      if (!isMountedRef.current || activeProjectIdRef.current !== targetProjectId) return;
      const msg = err instanceof Error ? err.message : t("api.failed");
      setAssets((prev) => prev.map((a, i) => (i === idx ? { ...a, isGenerating: false, error: msg } : a)));
      toast(t("common.errorPrefix", { err: msg }));
    }
  };

  const handleGenerateCharacterImages = async (charId: string) => {
    if (productionUnavailable) {
      toast(productionUnavailable);
      return;
    }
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
    const lockedFrameMatch = /^(start|end)_(\d+)$/.exec(nodeKey);
    if (lockedFrameMatch) {
      const fKey = lockedFrameMatch[1] === "start" ? "startFrame" : "endFrame";
      if (scenesRef.current[Number(lockedFrameMatch[2])]?.[fKey]?.locked) {
        toast(t("cf.nodeLockedHint"));
        return;
      }
    }
    if (nodeKey.startsWith("video_")) {
      const vIdx = Number(nodeKey.slice(6));
      if (scenesRef.current[vIdx]?.video?.locked) {
        toast(t("cf.nodeLockedHint"));
        return;
      }
    }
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
    const match = /^(start|end)_(\d+)$/.exec(nodeKey);
    if (!match) return;
    const frameType = match[1] as "start" | "end";
    const sceneIndex = Number(match[2]);
    const frameKey = frameType === "start" ? "startFrame" : "endFrame";
    const localNodePrompt = scenesRef.current[sceneIndex]?.[frameKey]?.prompt?.trim() ?? "";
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

      const currentCandidates = scenesRef.current[sceneIndex]?.[frameKey]?.candidates ?? [];
      let nextCandidates: CinemaFlowMediaRef[] | null = null;
      if (Array.isArray(res.candidates)) {
        nextCandidates = res.candidates;
      } else {
        let newCandidate: CinemaFlowMediaRef | null = res.candidate;
        if (!newCandidate && res.project?.state) {
          const serverState = hydrateState(res.project.state, isIngredients);
          const serverCandidates = serverState.scenes[sceneIndex]?.[frameKey]?.candidates ?? [];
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
        const nextScenes = scenesRef.current.map((s, idx) =>
          idx === sceneIndex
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

        if (res.candidate) {
          const matchedIdx = authoritativeCandidates.findIndex((c) => c.id === res.candidate?.id);
          targetCandidateIndex = matchedIdx >= 0 ? matchedIdx : authoritativeCandidates.length - 1;
        } else {
          targetCandidateIndex = authoritativeCandidates.length - 1;
        }
        targetCandidate = authoritativeCandidates[targetCandidateIndex] ?? res.candidate ?? null;

        const prevSaved = lastSavedSnapshotObjRef.current;
        const nextSaved: CinemaFlowProjectState = {
          ...prevSaved,
          scenes: prevSaved.scenes.map((s, idx) =>
            idx === sceneIndex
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

      if (res.project) {
        onProjectUpdatedRef.current(res.project);
      }
      if (
        targetCandidate &&
        targetCandidateIndex >= 0 &&
        activePreviewNodeKeyRef.current === nodeKey
      ) {
        setCandidateModal({
          kind: "frame",
          sceneIndex,
          frameType,
          candidateIndex: targetCandidateIndex,
          candidate: targetCandidate,
        });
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


  const [candidateApprovalBusy, setCandidateApprovalBusy] = useState(false);

  const refreshManagedApproval = async (projectId: string) => {
    const { project: fresh } = await getToolProject(projectId);
    if (!fresh || hydratedProjectIdRef.current !== projectId) return;
    if ((fresh.state_revision ?? 0) < (stateRevisionRef.current ?? 0)) return;
    const next = hydrateState(fresh.state, isIngredients);
    const snapshot = buildPersistableSnapshot({ ...persistableSnapshotRef.current, scenes: next.scenes });
    lastSavedSnapshotRef.current = JSON.stringify(snapshot);
    lastSavedSnapshotObjRef.current = snapshot;
    syncProjectCursor(fresh.updated_at, fresh.state_revision);
    setScenes(next.scenes);
    setSaveStatus("saved");
    setManager(fresh.manager);
    window.dispatchEvent(new Event("cinemaflow:conversation-updated"));
  };

  useEffect(() => {
    if (!inspectorOpen) return;
    let cancelled = false;
    let inFlight = false;
    const projectId = project.id;
    const poll = async () => {
      if (inFlight || document.hidden || saveStatusRef.current === "saving" || saveStatusRef.current === "dirty") return;
      inFlight = true;
      try {
        const { project: fresh } = await getToolProject(projectId);
        const statusAfter: string = saveStatusRef.current;
        if (
          cancelled ||
          !fresh ||
          hydratedProjectIdRef.current !== projectId ||
          statusAfter === "saving" ||
          statusAfter === "dirty"
        ) {
          return;
        }
        const nextRev = fresh.state_revision ?? 0;
        const curRev = stateRevisionRef.current ?? 0;
        if (nextRev <= curRev) return;
        const next = hydrateState(fresh.state, isIngredients);
        const snapshot = buildPersistableSnapshot(next);
        lastSavedSnapshotRef.current = JSON.stringify(snapshot);
        lastSavedSnapshotObjRef.current = snapshot;
        syncProjectCursor(fresh.updated_at, fresh.state_revision);
        setTopicInput(next.topicInput);
        setSceneCount(next.sceneCount);
        setAspectRatio(next.aspectRatio);
        setGenCountPerNode(next.genCountPerNode);
        setVideoAspectRatio(next.videoAspectRatio ?? "9:16");
        setVideoGenCountPerNode(next.videoGenCountPerNode ?? 1);
        setDefaultVideoDuration(next.defaultVideoDuration);
        setAutoSequential(next.autoSequential);
        setAutoReuseImages(next.autoReuseImages);
        setImageAgentId(next.imageAgentId);
        setDeskQualityTier(next.deskQualityTier);
        setDeskQaMode(next.deskQaMode);
        setCharacters(next.characters ?? []);
        setCharacterEdges(next.characterEdges ?? []);
        setStoryboard(next.storyboard);
        scenesRef.current = next.scenes;
        setScenes(next.scenes);
        setNodePositions(next.nodePositions);
        setImageEdges(next.imageEdges ?? []);
        setVideoEdges(next.videoEdges ?? []);
        setReleaseNode(next.release ?? null);
        setTimelinePreviewNode(next.timelinePreview ?? null);
        setSaveStatus("saved");
        setManager(fresh.manager);
      } catch {
        // ignore transient polling errors
      } finally {
        inFlight = false;
      }
    };
    const timer = setInterval(() => void poll(), 3000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [inspectorOpen, project.id, isIngredients, saveStatus]);

  const [managedFrameUpload, setManagedFrameUpload] = useState<{ projectId: string; frameKey: string } | null>(null);

  const approveManagedCandidate = async (candidate: NonNullable<typeof candidateModal>) => {
    const node = candidate.kind === "video"
      ? "video"
      : candidate.frameType === "start" ? "startFrame" : "endFrame";
    const jobKind = candidate.kind === "video" ? "video" : "frame";
    const nodeJobKey = candidate.kind === "video"
      ? `video_${candidate.sceneIndex}`
      : `${candidate.sceneIndex}_${candidate.frameType}`;
    const wasActive = candidate.kind === "video"
      ? Boolean(
          scenesRef.current[candidate.sceneIndex]?.video.isRendering ||
            vidJobIdRef.current[nodeJobKey] ||
            vidAbortRef.current[nodeJobKey],
        )
      : Boolean(
          scenesRef.current[candidate.sceneIndex]?.[
            candidate.frameType === "start" ? "startFrame" : "endFrame"
          ].isGenerating ||
            frameJobIdRef.current[nodeJobKey] ||
            genAbortRef.current[nodeJobKey],
        );

    setCandidateApprovalBusy(true);
    try {
      const result = await approveCinemaResource(
        project.id,
        `${candidate.sceneIndex}:${node}`,
        candidate.candidate.file_path,
      );
      if (hydratedProjectIdRef.current !== project.id) return;
      if (result.error) {
        toast(t("common.errorPrefix", { err: result.error }));
        return;
      }

      if (jobKind === "video") {
        vidTokenRef.current[nodeJobKey] = (vidTokenRef.current[nodeJobKey] ?? 0) + 1;
        vidAbortRef.current[nodeJobKey]?.abort();
        delete vidAbortRef.current[nodeJobKey];
      } else {
        genTokenRef.current[nodeJobKey] = (genTokenRef.current[nodeJobKey] ?? 0) + 1;
        genAbortRef.current[nodeJobKey]?.abort();
        delete genAbortRef.current[nodeJobKey];
      }
      const cancelled = cancelNodeJob(jobKind, nodeJobKey);

      setCandidateModal(null);
      await refreshManagedApproval(project.id);
      if (wasActive || cancelled) {
        toast(t("cf.earlyApprovedToast"));
      }
    } finally {
      setCandidateApprovalBusy(false);
    }
  };

  const charFileInputRef = useRef<HTMLInputElement | null>(null);
  const charUploadTargetRef = useRef<string | null>(null);
  const frameUploadInputRef = useRef<HTMLInputElement | null>(null);
  const frameUploadTargetRef = useRef<{ sceneIndex: number; frameType: "start" | "end" } | null>(
    null,
  );
  const jsonImportInputRef = useRef<HTMLInputElement | null>(null);

  // Re-hydrate only if switching to a different project ID
  useEffect(() => {
    if (hydratedProjectIdRef.current === project.id) return;
    hydratedProjectIdRef.current = project.id;
    setCandidateModal(null);
    setPreviewMedia(null);
    projectUpdatedAtRef.current = project.updated_at || undefined;
    stateRevisionRef.current = project.state_revision;
    saveQueueRef.current = Promise.resolve();
    cleanupLocalListeners();
    frameJobIdRef.current = {};
    vidJobIdRef.current = {};
    jobMetaRef.current = {};
    cancelledJobIdsRef.current.clear();
    processedTerminalJobIdsRef.current.clear();
    deletedCandidateIdsRef.current.clear();
    deletedCandidatePathsRef.current.clear();
    deletedNodePathsRef.current.clear();
    deletedAssetIdsRef.current.clear();
    setFrameTotalMap({});
    setFrameCompletedMap({});
    setVideoTotalMap({});
    setVideoCompletedMap({});
    const next = hydrateState(project.state, isIngredients);
    setTopicInput(next.topicInput);
    setSceneCount(next.sceneCount);
    setAspectRatio(next.aspectRatio);
    setGenCountPerNode(next.genCountPerNode);
    setVideoAspectRatio(next.videoAspectRatio ?? "9:16");
    setVideoGenCountPerNode(next.videoGenCountPerNode ?? 1);
    setDefaultVideoDuration(next.defaultVideoDuration);
    setAutoSequential(next.autoSequential);
    setAutoReuseImages(next.autoReuseImages);
    setImageAgentId(next.imageAgentId);
    setDeskQualityTier(next.deskQualityTier);
    setDeskQaMode(next.deskQaMode);
    setCharacters(next.characters ?? []);
    setCharacterEdges(next.characterEdges ?? []);
    setStoryboard(next.storyboard);
    scenesRef.current = next.scenes;
    setScenes(next.scenes);
    setNodePositions(next.nodePositions);
    setImageEdges(next.imageEdges ?? []);
    setVideoEdges(next.videoEdges ?? []);
    setReleaseNode(next.release ?? null);
    setTimelinePreviewNode(next.timelinePreview ?? null);
    setPendingConnectFrom(null);
    setConnecting(null);
    const snap = buildPersistableSnapshot(next);
    lastSavedSnapshotObjRef.current = snap;
    lastSavedSnapshotRef.current = JSON.stringify(snap);
    setSaveStatus("saved");
  }, [cleanupLocalListeners, project.id, project.state, project.state_revision, project.updated_at]);

  useEffect(() => {
    if (hydratedProjectIdRef.current !== project.id) return;
    const st = project.state as Partial<CinemaFlowProjectState> | null;
    if (!st || typeof st !== "object" || !("imageAgentId" in st)) return;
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
  }, [project.id, project.state, project.state_revision]);

  // Assigned agents metadata
  const assignedOpenai = useMemo(
    () => openaiAgents.find((a) => a.id === project.openai_agent_id) ?? null,
    [openaiAgents, project.openai_agent_id],
  );
  const selectedController = useMemo(
    () =>
      project.manager?.controller_recipient
        ? muses.find(
            (m) =>
              m.recipient.toLowerCase() ===
              project.manager?.controller_recipient?.toLowerCase(),
          ) ?? null
        : null,
    [muses, project.manager?.controller_recipient],
  );
  const assignedMuses = useMemo(() => {
    const recipientSet = new Set(
      project.muse_recipients.map((r) => r.trim().toLowerCase()),
    );
    return muses.filter((m) => recipientSet.has(m.recipient.trim().toLowerCase()) &&
      m.recipient.toLowerCase() !== project.manager?.controller_recipient?.toLowerCase());
  }, [muses, project.muse_recipients, project.manager?.controller_recipient]);
  const imageMuses = useMemo(() => assignedMuses.filter((m) => m.cap_image), [assignedMuses]);
  const videoMuses = useMemo(() => assignedMuses.filter((m) => m.cap_video), [assignedMuses]);
  const imageCount = Math.min(genCountPerNode, imageMuses.length);
  const videoCount = Math.min(videoGenCountPerNode, videoMuses.length);
  genCountRef.current = imageCount;
  videoGenCountRef.current = videoCount;
  const liveImageMuses = useMemo(
    () => imageMuses.filter((m) => museConnectionInfo(m).state === "live"),
    [imageMuses],
  );
  const liveVideoMuses = useMemo(
    () => videoMuses.filter((m) => museConnectionInfo(m).state === "live"),
    [videoMuses],
  );

  // Debounced auto-save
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
        autoSequential,
        autoReuseImages,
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
      autoSequential,
      autoReuseImages,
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
        const serializedNodeDeletes = serializeDeletedNodePaths();
        const res = await updateToolProject(targetProjectId, {
          state: snapshotObj,
          ...(deletedCandidatePathsRef.current.size > 0
            ? { deleted_candidate_paths: Array.from(deletedCandidatePathsRef.current) }
            : {}),
          ...(serializedNodeDeletes ? { deleted_node_paths: serializedNodeDeletes } : {}),
          ...(deletedAssetIdsRef.current.size > 0
            ? { deleted_asset_ids: Array.from(deletedAssetIdsRef.current) }
            : {}),
          ...(projectUpdatedAtRef.current ? { base_updated_at: projectUpdatedAtRef.current } : {}),
          ...(typeof stateRevisionRef.current === "number"
            ? { base_state_revision: stateRevisionRef.current }
            : {}),
        });
        if (!isMountedRef.current || activeProjectIdRef.current !== targetProjectId) {
          return { project: null, error: null };
        }
        if (res.error || !res.project) {
          setSaveStatus("error");
          return { project: null, error: res.error || tNow("api.failed") };
        }
        syncProjectCursor(res.project.updated_at, res.project.state_revision);

        let nextSavedObj = snapshotObj;
        let nextSavedJson = jsonStr;
        if (res.project.state) {
          const serverState = hydrateState(res.project.state, isIngredients);
          const merged = mergeServerAddedResources({
            prevScenes: scenesRef.current,
            snapshotSent: snapshotObj,
            serverState,
            deletedPaths: deletedCandidatePathsRef.current,
            deletedNodePaths: deletedNodePathsRef.current,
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
        }

        lastSavedSnapshotObjRef.current = nextSavedObj;
        lastSavedSnapshotRef.current = nextSavedJson;
        setSaveStatus(serializedSnapshotRef.current === nextSavedJson ? "saved" : "dirty");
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
    [project.id, syncProjectCursor],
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

      const clearFrameProgress: string[] = [];
      const clearVideoProgress: string[] = [];
      for (const job of jobs) {
        if (
          sseOwnedJobIdsRef.current.has(job.id) ||
          cancelledJobIdsRef.current.has(job.id)
        ) {
          continue;
        }
        if (job.scene_index < 0 || job.scene_index >= scenesRef.current.length) {
          continue;
        }
        const frameKey = `${job.scene_index}_${job.node_type}`;
        const vidKey = `video_${job.scene_index}`;
        const nodeKey = `${job.node_type}_${job.scene_index}`;
        if (job.status !== "running" && processedTerminalJobIdsRef.current.has(job.id)) {
          if (trackedJobIdsRef.current.delete(job.id)) {
            trackedMutated = true;
          }
          if (job.node_type === "video") {
            if (!vidJobIdRef.current[vidKey]) clearVideoProgress.push(vidKey);
          } else if (!frameJobIdRef.current[frameKey]) {
            clearFrameProgress.push(nodeKey);
          }
          continue;
        }

        jobMetaRef.current[job.id] = {
          kind: job.kind,
          scene_index: job.scene_index,
          node_type: job.node_type,
        };
        const total = Math.max(1, job.expected_count || job.jobs.length || 1);
        const completed = job.results.filter(
          (r) => r.file_paths.some((p) => p.trim().length > 0) || Boolean(r.error),
        ).length;

        if (job.status === "running") {
          if (!trackedJobIdsRef.current.has(job.id)) {
            trackedJobIdsRef.current.add(job.id);
            trackedMutated = true;
          }
          if (job.node_type === "video") {
            vidJobIdRef.current[vidKey] = job.id;
            nextVideoTotals[vidKey] = total;
            nextVideoCompleted[vidKey] = completed;
          } else {
            frameJobIdRef.current[frameKey] = job.id;
            nextFrameTotals[nodeKey] = total;
            nextFrameCompleted[nodeKey] = completed;
          }
        } else {
          processedTerminalJobIdsRef.current.add(job.id);
          if (trackedJobIdsRef.current.delete(job.id)) {
            trackedMutated = true;
          }
          if (job.node_type === "video") {
            if (vidJobIdRef.current[vidKey] === job.id) {
              delete vidJobIdRef.current[vidKey];
            }
            if (!vidJobIdRef.current[vidKey]) clearVideoProgress.push(vidKey);
          } else {
            if (frameJobIdRef.current[frameKey] === job.id) {
              delete frameJobIdRef.current[frameKey];
            }
            if (!frameJobIdRef.current[frameKey]) clearFrameProgress.push(nodeKey);
          }
        }
        applicableJobs.push(job);
      }

      if (Object.keys(nextFrameTotals).length > 0 || clearFrameProgress.length > 0) {
        setFrameTotalMap((prev) => {
          const next = { ...prev, ...nextFrameTotals };
          for (const k of clearFrameProgress) {
            if (!(k in nextFrameTotals)) delete next[k];
          }
          return next;
        });
      }
      if (Object.keys(nextFrameCompleted).length > 0 || clearFrameProgress.length > 0) {
        setFrameCompletedMap((prev) => {
          const next = { ...prev, ...nextFrameCompleted };
          for (const k of clearFrameProgress) {
            if (!(k in nextFrameCompleted)) delete next[k];
          }
          return next;
        });
      }
      if (Object.keys(nextVideoTotals).length > 0 || clearVideoProgress.length > 0) {
        setVideoTotalMap((prev) => {
          const next = { ...prev, ...nextVideoTotals };
          for (const k of clearVideoProgress) {
            if (!(k in nextVideoTotals)) delete next[k];
          }
          return next;
        });
      }
      if (Object.keys(nextVideoCompleted).length > 0 || clearVideoProgress.length > 0) {
        setVideoCompletedMap((prev) => {
          const next = { ...prev, ...nextVideoCompleted };
          for (const k of clearVideoProgress) {
            if (!(k in nextVideoCompleted)) delete next[k];
          }
          return next;
        });
      }
      if (trackedMutated) {
        syncTrackedJobs();
      }
      if (applicableJobs.length === 0) return;

      setSlotRows((prev) =>
        reconcileToolJobsIntoSlotRows(
          prev,
          applicableJobs,
          locallyCancelledSlotKeysRef.current,
          deletedCandidatePathsRef.current,
          deletedNodePathsRef.current,
        ),
      );

      const applied = applyJobsToScenesAndSnapshot({
        prevScenes: scenesRef.current,
        jobs: applicableJobs,
        serverState,
        imageEdges: imageEdgesRef.current,
        autoReuse: autoReuseRef.current,
        isIngredients,
        deletedPaths: deletedCandidatePathsRef.current,
        deletedNodePaths: deletedNodePathsRef.current,
        locallyCancelledSlotKeys: locallyCancelledSlotKeysRef.current,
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

  const setNodeBusyState = useCallback((nodeKey: string, busy: boolean) => {
    const match = /^(start|end|video)_(\d+)$/.exec(nodeKey);
    if (!match) return;
    const kind = match[1]!;
    const sceneIdx = Number(match[2]);
    setScenes((prev) =>
      prev.map((s, idx) => {
        if (idx !== sceneIdx) return s;
        if (kind === "video") {
          return s.video.isRendering !== busy ? { ...s, video: { ...s.video, isRendering: busy } } : s;
        }
        if (kind === "start") {
          return s.startFrame.isGenerating !== busy
            ? { ...s, startFrame: { ...s.startFrame, isGenerating: busy } }
            : s;
        }
        return s.endFrame.isGenerating !== busy
          ? { ...s, endFrame: { ...s.endFrame, isGenerating: busy } }
          : s;
      }),
    );
  }, []);

  const clearNodeBusyStateIfEmpty = useCallback((nodeKey: string, remainingRows: CanvasJobSlotRow[]) => {
    if (remainingRows.some((r) => r.nodeKey === nodeKey)) return;
    setNodeBusyState(nodeKey, false);
  }, [setNodeBusyState]);

  const stopTrackingAndSyncRace = useCallback(
    async (
      targetProjectId: string,
      jobId: string,
      index: number,
      nodeKey: string,
      pendingKeyToClear?: string,
    ) => {
      const res = await stopTrackingToolProjectJobSlot(targetProjectId, jobId, index);
      if (!isMountedRef.current || activeProjectIdRef.current !== targetProjectId) return;
      if (res.ok) return;

      const idKey = slotIdentityKey(jobId, index);
      if (res.code === "slot_needs_review") {
        locallyCancelledSlotKeysRef.current.delete(idKey);
        if (pendingKeyToClear) locallyCancelledSlotKeysRef.current.delete(pendingKeyToClear);
        const syncedJob = res.job ?? (await fetchToolProjectJobs(targetProjectId, [jobId])).jobs[0] ?? null;
        if (!isMountedRef.current || activeProjectIdRef.current !== targetProjectId) return;
        if (syncedJob) {
          setSlotRows((prev) =>
            reconcileToolJobsIntoSlotRows(prev, [syncedJob], locallyCancelledSlotKeysRef.current, deletedCandidatePathsRef.current, deletedNodePathsRef.current),
          );
          if (!sseOwnedJobIdsRef.current.has(jobId) && !trackedJobIdsRef.current.has(jobId)) {
            trackedJobIdsRef.current.add(jobId);
            syncTrackedJobs();
          }
          setNodeBusyState(nodeKey, true);
        }
        toast(res.error || tNow("cf.jobStatusNeedsReview"));
        return;
      }

      if (res.job) {
        setSlotRows((prev) =>
          reconcileToolJobsIntoSlotRows(prev, [res.job!], locallyCancelledSlotKeysRef.current, deletedCandidatePathsRef.current, deletedNodePathsRef.current),
        );
      }
      if (res.error) toast(res.error);
    },
    [setNodeBusyState, syncTrackedJobs, toast],
  );

  const handleStopTrackingSlot = useCallback(
    (row: CanvasJobSlotRow) => {
      const pendingKey = pendingSlotIdentityKey(row.nodeKey, row.runToken, row.index);
      if (row.jobId) {
        locallyCancelledSlotKeysRef.current.add(slotIdentityKey(row.jobId, row.index));
      } else {
        locallyCancelledSlotKeysRef.current.add(pendingKey);
      }
      const nextRows = slotRowsRef.current.filter((r) => r.key !== row.key);
      slotRowsRef.current = nextRows;
      setSlotRows(nextRows);
      clearNodeBusyStateIfEmpty(row.nodeKey, nextRows);
      if (row.jobId) {
        void stopTrackingAndSyncRace(
          activeProjectIdRef.current,
          row.jobId,
          row.index,
          row.nodeKey,
          pendingKey,
        );
      }
    },
    [clearNodeBusyStateIfEmpty, stopTrackingAndSyncRace],
  );

  const handleResubmitSlot = useCallback(
    async (row: CanvasJobSlotRow) => {
      if (!row.jobId || row.pendingAction !== null) return;
      const targetProjectId = activeProjectIdRef.current;
      setSlotRows((prev) =>
        prev.map((r) => (r.key === row.key ? { ...r, pendingAction: "resubmit" } : r)),
      );
      const res = await resubmitToolProjectJobSlot(targetProjectId, row.jobId, row.index);
      if (!isMountedRef.current || activeProjectIdRef.current !== targetProjectId) return;
      if (!res.ok || res.error) {
        if (res.job) {
          setSlotRows((prev) =>
            reconcileToolJobsIntoSlotRows(prev, [res.job!], locallyCancelledSlotKeysRef.current, deletedCandidatePathsRef.current, deletedNodePathsRef.current).map((r) =>
              r.key === row.key ? { ...r, pendingAction: null } : r,
            ),
          );
        } else {
          setSlotRows((prev) =>
            prev.map((r) => (r.key === row.key ? { ...r, pendingAction: null } : r)),
          );
        }
        toast(res.error || tNow("api.failed"));
        return;
      }
      if (!sseOwnedJobIdsRef.current.has(row.jobId) && !trackedJobIdsRef.current.has(row.jobId)) {
        trackedJobIdsRef.current.add(row.jobId);
        syncTrackedJobs();
      }
      setSlotRows((prev) =>
        prev.map((r) =>
          r.key === row.key
            ? { ...r, status: "queued", error: null, pendingAction: null }
            : r,
        ),
      );
    },
    [syncTrackedJobs, toast],
  );

  const handleCancelRemoteSlot = useCallback(
    async (row: CanvasJobSlotRow) => {
      if (row.pendingAction !== null) return;
      const targetProjectId = activeProjectIdRef.current;
      if (!row.jobId) {
        const pendingKey = pendingSlotIdentityKey(row.nodeKey, row.runToken, row.index);
        locallyCancelledSlotKeysRef.current.add(pendingKey);
        remoteCancelPendingKeysRef.current.add(pendingKey);
        const nextRows = slotRowsRef.current.filter((r) => r.key !== row.key);
        slotRowsRef.current = nextRows;
        setSlotRows(nextRows);
        clearNodeBusyStateIfEmpty(row.nodeKey, nextRows);
        return;
      }
      setSlotRows((prev) =>
        prev.map((r) => (r.key === row.key ? { ...r, pendingAction: "cancel" } : r)),
      );
      const res = await cancelToolProjectJobSlot(targetProjectId, row.jobId, row.index);
      if (!isMountedRef.current || activeProjectIdRef.current !== targetProjectId) return;
      if (!res.ok || res.error) {
        if (res.job) {
          setSlotRows((prev) =>
            reconcileToolJobsIntoSlotRows(prev, [res.job!], locallyCancelledSlotKeysRef.current, deletedCandidatePathsRef.current, deletedNodePathsRef.current).map((r) =>
              r.key === row.key ? { ...r, pendingAction: null } : r,
            ),
          );
        } else {
          setSlotRows((prev) =>
            prev.map((r) => (r.key === row.key ? { ...r, pendingAction: null } : r)),
          );
        }
        toast(res.error || tNow("api.failed"));
        return;
      }
      locallyCancelledSlotKeysRef.current.add(slotIdentityKey(row.jobId, row.index));
      const nextRows = slotRowsRef.current.filter((r) => r.key !== row.key);
      slotRowsRef.current = nextRows;
      setSlotRows(nextRows);
      clearNodeBusyStateIfEmpty(row.nodeKey, nextRows);
    },
    [clearNodeBusyStateIfEmpty, toast],
  );

  // Rehydrate in-flight jobs on mount / project reopen / active_jobs update
  useEffect(() => {
    syncProjectCursor(project.updated_at, project.state_revision);
    if (!project.active_jobs || project.active_jobs.length === 0) return;
    applyJobBatch(project.active_jobs, project);
  }, [applyJobBatch, project, syncProjectCursor]);

  // Poll tracked server-side generation jobs every 1500ms while any remain running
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
      const ids = Array.from(trackedJobIdsRef.current).filter(
        (id) => !sseOwnedJobIdsRef.current.has(id),
      );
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
          activeProjectIdRef.current === targetProjectId
        ) {
          const remaining = Array.from(trackedJobIdsRef.current).filter(
            (id) => !sseOwnedJobIdsRef.current.has(id),
          );
          if (remaining.length > 0) {
            timerId = window.setTimeout(() => void pollOnce(), 1500);
          }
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
    setSaveStatus((prev) => (prev === "saving" ? prev : "dirty"));
  }, [serializedSnapshot, managerRunning]);

  useEffect(() => {
    if (managerRunning) return;
    const targetProjectId = project.id;
    const scheduler = createCanvasAutosaveScheduler({
      isPaused: () => managerRunning,
      isDirty: () =>
        isMountedRef.current &&
        activeProjectIdRef.current === targetProjectId &&
        serializedSnapshotRef.current !== lastSavedSnapshotRef.current,
      onSave: () =>
        saveSnapshotNow(persistableSnapshotRef.current, serializedSnapshotRef.current),
    });
    scheduler.start();
    return () => scheduler.dispose();
  }, [project.id, saveSnapshotNow, managerRunning]);

  useEffect(() => {
    if (!project.manager?.enabled) return;
    let cancelled = false;
    const refresh = async () => {
      const result = await getToolProject(project.id);
      if (cancelled || !result.project) return;
      const fresh = result.project;
      if ((fresh.state_revision ?? 0) < (stateRevisionRef.current ?? 0)) return;
      if (managerRunning || fresh.manager?.status === "running") {
        const next = hydrateState(fresh.state, isIngredients);
        const snapshot = buildPersistableSnapshot({ ...persistableSnapshotRef.current, scenes: next.scenes });
        lastSavedSnapshotRef.current = JSON.stringify(snapshot);
        lastSavedSnapshotObjRef.current = snapshot;
        setScenes(next.scenes);
        syncProjectCursor(fresh.updated_at, fresh.state_revision);
        setSaveStatus("saved");
      }
      setManager(fresh.manager);
      if (managerRunning) window.dispatchEvent(new Event("cinemaflow:conversation-updated"));
    };
    const id = setInterval(() => void refresh(), 5000);
    return () => { cancelled = true; clearInterval(id); };
  }, [project.id, project.manager?.enabled, managerRunning, syncProjectCursor]);

  const handleBackClick = async () => {
    const targetProjectId = project.id;
    cleanupLocalListeners();
    if (serializedSnapshot !== lastSavedSnapshotRef.current) {
      await saveSnapshotNow(persistableSnapshot, serializedSnapshot);
      if (!isMountedRef.current || activeProjectIdRef.current !== targetProjectId) return;
    }
    onBack();
  };

  const saveBeforeDeskResume = useCallback(async () => {
    await saveQueueRef.current;
    if (!isMountedRef.current || activeProjectIdRef.current !== project.id) return t("api.failed");
    if (serializedSnapshotRef.current === lastSavedSnapshotRef.current) return null;
    const result = await saveSnapshotNow(persistableSnapshotRef.current, serializedSnapshotRef.current);
    return result.project ? null : result.error ?? t("api.failed");
  }, [project.id, saveSnapshotNow, t]);

  const applyServerProjectUpdate = useCallback(
    (fresh: ToolProject) => {
      if ((fresh.state_revision ?? 0) < (stateRevisionRef.current ?? 0)) return;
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
          deletedAssetIds: deletedAssetIdsRef.current,
          activeTargets,
        });
        let nextSnapshotObj = merged.nextSavedSnapshotObj;
        let snapshotChanged = merged.savedSnapshotChanged;

        if (
          JSON.stringify(imageEdgesRef.current) === JSON.stringify(lastSavedSnapshotObjRef.current.imageEdges ?? []) &&
          JSON.stringify(freshState.imageEdges ?? []) !== JSON.stringify(imageEdgesRef.current)
        ) {
          const nextEdges = freshState.imageEdges ?? [];
          imageEdgesRef.current = nextEdges;
          setImageEdges(nextEdges);
          nextSnapshotObj = { ...nextSnapshotObj, imageEdges: nextEdges };
          snapshotChanged = true;
        }
        if (
          JSON.stringify(videoEdgesRef.current) === JSON.stringify(lastSavedSnapshotObjRef.current.videoEdges ?? []) &&
          JSON.stringify(freshState.videoEdges ?? []) !== JSON.stringify(videoEdgesRef.current)
        ) {
          const nextVEdges = freshState.videoEdges ?? [];
          videoEdgesRef.current = nextVEdges;
          setVideoEdges(nextVEdges);
          nextSnapshotObj = { ...nextSnapshotObj, videoEdges: nextVEdges };
          snapshotChanged = true;
        }
        if (
          JSON.stringify(charactersRef.current) === JSON.stringify(lastSavedSnapshotObjRef.current.characters ?? []) &&
          JSON.stringify(freshState.characters ?? []) !== JSON.stringify(charactersRef.current)
        ) {
          const nextChars = freshState.characters ?? [];
          charactersRef.current = nextChars;
          setCharacters(nextChars);
          nextSnapshotObj = { ...nextSnapshotObj, characters: nextChars };
          snapshotChanged = true;
        }
        if (
          JSON.stringify(characterEdgesRef.current) === JSON.stringify(lastSavedSnapshotObjRef.current.characterEdges ?? []) &&
          JSON.stringify(freshState.characterEdges ?? []) !== JSON.stringify(characterEdgesRef.current)
        ) {
          const nextCEdges = freshState.characterEdges ?? [];
          characterEdgesRef.current = nextCEdges;
          setCharacterEdges(nextCEdges);
          nextSnapshotObj = { ...nextSnapshotObj, characterEdges: nextCEdges };
          snapshotChanged = true;
        }

        if (snapshotChanged) {
          lastSavedSnapshotObjRef.current = nextSnapshotObj;
          lastSavedSnapshotRef.current = JSON.stringify(nextSnapshotObj);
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
    },
    [applyJobBatch, isIngredients, syncProjectCursor],
  );

  useEffect(() => {
    const targetProjectId = project.id;
    let cancelled = false;
    let inFlight = false;
    let pendingRefresh = false;

    const refreshFromEvent = async () => {
      if (cancelled || activeProjectIdRef.current !== targetProjectId) return;
      if (inFlight) {
        pendingRefresh = true;
        return;
      }
      inFlight = true;
      try {
        do {
          pendingRefresh = false;
          const res = await getToolProject(targetProjectId);
          if (cancelled || !isMountedRef.current || activeProjectIdRef.current !== targetProjectId) {
            return;
          }
          if (res.project) {
            applyServerProjectUpdate(res.project);
            setTimelineRefreshSignal((n) => n + 1);
          }
        } while (pendingRefresh && !cancelled);
      } finally {
        inFlight = false;
      }
    };

    const unsub = subscribeToolProjectEvents(targetProjectId, {
      onUpdate: (ev) => {
        if (
          ev.state_revision !== undefined &&
          ev.state_revision <= (stateRevisionRef.current ?? 0)
        ) {
          return;
        }
        void refreshFromEvent();
      },
      onReconnect: () => {
        void refreshFromEvent();
      },
    });
    return () => {
      cancelled = true;
      unsub();
    };
  }, [applyServerProjectUpdate, project.id]);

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
      applyServerProjectUpdate(res.project);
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

  // Fit View
  const fitView = useCallback(() => {
    if (!containerRef.current) return;
    const containerWidth = containerRef.current.clientWidth;
    const containerHeight = containerRef.current.clientHeight;
    const numCols = Math.max(scenesRef.current.length, 3);
    const totalContentWidth =
      CARD_WIDTH * 2 + COL_GAP * 2 + numCols * CARD_WIDTH + (numCols - 1) * COL_GAP + 140;
    const totalContentHeight =
      scenesRef.current.length > 0 ? (isIngredients ? 2320 : 2860) : 1080;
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

  // Dynamic edge-based dependency status for Frame nodes
  const getFrameDependencyStatus = useCallback(
    (
      sceneIdx: number,
      frameType: "start" | "end",
      sceneList: CinemaFlowSceneState[],
      edges: CinemaFlowEdge[],
    ): {
      canGenerate: boolean;
      reason?: string;
      predecessorLabel: string;
      refFilePaths: string[];
      canAutoReuse: boolean;
    } => {
      const scene = sceneList[sceneIdx];
      if (!scene) {
        return {
          canGenerate: false,
          reason: "Scene not found",
          predecessorLabel: "None",
          refFilePaths: [],
          canAutoReuse: false,
        };
      }
      const nodeKey = `${frameType}_${sceneIdx}`;
      const incoming = edges.filter((e) => {
        if (e.to !== nodeKey) return false;
        const assetIdx = parseAssetNodeKey(e.from);
        if (assetIdx !== null) return Boolean(assetsRef.current[assetIdx]);
        const parsed = parseFrameNodeKey(e.from);
        return parsed !== null && Boolean(sceneList[parsed.index]);
      });

      if (incoming.length === 0) {
        return {
          canGenerate: true,
          predecessorLabel:
            sceneIdx === 0 && frameType === "start"
              ? tNow("cf.hookMaster")
              : tNow("cf.independentNode"),
          refFilePaths: [],
          canAutoReuse: false,
        };
      }

      const allLabels: string[] = [];
      const missingLabels: string[] = [];
      const refPaths: string[] = [];
      let hasPrevEndEdge = false;

      for (const edge of incoming) {
        const assetIdx = parseAssetNodeKey(edge.from);
        if (assetIdx !== null) {
          const asset = assetsRef.current[assetIdx];
          if (!asset) continue;
          allLabels.push(asset.nameVi);
          const assetPath = resolveAssetImagePath(asset);
          if (!assetPath) {
            missingLabels.push(asset.nameVi);
          } else if (!refPaths.includes(assetPath)) {
            refPaths.push(assetPath);
          }
          continue;
        }
        const parsed = parseFrameNodeKey(edge.from);
        if (!parsed) continue;
        if (isIngredients && parsed.type !== "start") continue;
        const srcScene = sceneList[parsed.index];
        if (!srcScene) continue;
        const srcFrame = parsed.type === "start" ? srcScene.startFrame : srcScene.endFrame;
        const srcLabel = formatNodeLabel(edge.from, sceneList, isIngredients);
        allLabels.push(srcLabel);
        if (isIngredients) {
          const srcImgs = resolveIngredientImages(srcFrame);
          if (srcImgs.length === 0) {
            missingLabels.push(srcLabel);
          } else {
            for (const img of srcImgs) {
              if (!refPaths.includes(img.file_path)) {
                refPaths.push(img.file_path);
              }
            }
          }
          continue;
        }
        const srcSel = resolveFrameSelected(srcFrame);
        if (
          frameType === "start" &&
          sceneIdx >= 2 &&
          edge.from === `end_${sceneIdx - 1}` &&
          Boolean(srcSel)
        ) {
          hasPrevEndEdge = true;
        }
        if (!srcSel) {
          missingLabels.push(srcLabel);
        } else if (!refPaths.includes(srcSel.file_path)) {
          refPaths.push(srcSel.file_path);
        }
      }

      if (missingLabels.length > 0) {
        return {
          canGenerate: false,
          reason: tNow("cf.lockedNeedRefs", { refs: missingLabels.join(", ") }),
          predecessorLabel: allLabels.join(", "),
          refFilePaths: refPaths,
          canAutoReuse: false,
        };
      }

      return {
        canGenerate: true,
        predecessorLabel: allLabels.join(", "),
        refFilePaths: refPaths,
        canAutoReuse: hasPrevEndEdge,
      };
    },
    [isIngredients],
  );

  // Dynamic edge-based dependency status for Video nodes
  const getVideoDependencyStatus = useCallback(
    (
      sceneIdx: number,
      sceneList: CinemaFlowSceneState[],
      edges: CinemaFlowEdge[],
      completedVideoOverrides?: ReadonlyMap<number, string>,
    ): {
      startSel: CinemaFlowMediaRef | null;
      endSel: CinemaFlowMediaRef | null;
      ingredientImages: CinemaFlowMediaRef[];
      ingredientCount: number;
      hasBothFrames: boolean;
      refLabels: string[];
      missingRefLabels: string[];
      refVideoPaths: string[];
      hasAllVideoRefs: boolean;
      canRender: boolean;
      missingRefsReason: string | null;
    } => {
      const scene = sceneList[sceneIdx];
      if (!scene) {
        return {
          startSel: null,
          endSel: null,
          ingredientImages: [],
          ingredientCount: 0,
          hasBothFrames: false,
          refLabels: [],
          missingRefLabels: [],
          refVideoPaths: [],
          hasAllVideoRefs: true,
          canRender: false,
          missingRefsReason: null,
        };
      }
      const startSel = resolveFrameSelected(scene.startFrame);
      const endSel = resolveFrameSelected(scene.endFrame);
      const ingredientImages = isIngredients ? resolveIngredientImages(scene.startFrame) : [];
      const ingredientCount = ingredientImages.length;
      const hasValidIngredients = ingredientCount > 0 && ingredientCount <= MAX_INGREDIENTS_IMAGES;
      const hasBothFrames = isIngredients ? hasValidIngredients : Boolean(startSel && endSel);
      const nodeKey = `video_${sceneIdx}`;
      const incoming = edges.filter((e) => {
        if (e.to !== nodeKey) return false;
        const assetIdx = parseAssetNodeKey(e.from);
        if (assetIdx !== null) return Boolean(assetsRef.current[assetIdx]);
        const parsed = parseVideoNodeKey(e.from);
        return parsed !== null && Boolean(sceneList[parsed.index]);
      });

      const refLabels: string[] = [];
      const missingRefLabels: string[] = [];
      const refVideoPaths: string[] = [];

      for (const edge of incoming) {
        const assetIdx = parseAssetNodeKey(edge.from);
        if (assetIdx !== null) {
          const asset = assetsRef.current[assetIdx];
          if (!asset) continue;
          refLabels.push(asset.nameVi);
          const assetPath = resolveAssetImagePath(asset);
          if (!assetPath) {
            missingRefLabels.push(asset.nameVi);
          } else if (!refVideoPaths.includes(assetPath)) {
            refVideoPaths.push(assetPath);
          }
          continue;
        }
        const parsed = parseVideoNodeKey(edge.from);
        if (!parsed) continue;
        const srcScene = sceneList[parsed.index];
        if (!srcScene) continue;
        const label = `${srcScene.plan.id}_VIDEO`;
        refLabels.push(label);
        const videoPath =
          completedVideoOverrides?.get(parsed.index) ??
          resolveVideoSelectedPath(srcScene.video);
        if (!videoPath) {
          missingRefLabels.push(label);
        } else if (!refVideoPaths.includes(videoPath)) {
          refVideoPaths.push(videoPath);
        }
      }

      const hasAllVideoRefs = missingRefLabels.length === 0;
      const missingRefsReason =
        missingRefLabels.length > 0
          ? tNow("cf.lockedNeedRefVideos", { refs: missingRefLabels.join(", ") })
          : isIngredients && ingredientCount > MAX_INGREDIENTS_IMAGES
            ? tNow("cf.ingredientsTooManyHint", { count: ingredientCount })
            : null;

      return {
        startSel,
        endSel,
        ingredientImages,
        ingredientCount,
        hasBothFrames,
        refLabels,
        missingRefLabels,
        refVideoPaths,
        hasAllVideoRefs,
        canRender: hasBothFrames && hasAllVideoRefs,
        missingRefsReason,
      };
    },
    [isIngredients],
  );

  // Build scene states from plans
  const applyStoryboardPlans = useCallback(
    async (sb: CinemaFlowStoryboard, opts?: { keepPlanning?: boolean }): Promise<void> => {
      const targetProjectId = activeProjectIdRef.current;
      cleanupLocalListeners(opts);
      for (const id of Object.keys(jobMetaRef.current)) {
        cancelledJobIdsRef.current.add(id);
      }
      frameJobIdRef.current = {};
      vidJobIdRef.current = {};
      jobMetaRef.current = {};
      await cancelAllToolProjectJobs(targetProjectId);
      if (!isMountedRef.current || activeProjectIdRef.current !== targetProjectId) return;
      setIsAutoGenerating(false);
      setIsBatchRendering(false);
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
          ...(isIngredients ? { selectedImages: [] } : {}),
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
      setStoryboard({
        ...sb,
        scenes: nextScenes.map((s) => s.plan),
        totalDurationSeconds: nextScenes.reduce((acc, s) => acc + s.plan.durationSeconds, 0),
      });
      scenesRef.current = nextScenes;
      setScenes(nextScenes);
      const reconciled = reconcileReleaseAfterStoryboardChange({
        release: releaseNodeRef.current,
        nextPositions: computeInitialLayout(nextScenes.length, isIngredients),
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
      setNodePositions(reconciledTimeline.nodePositions);
      setImageEdges(buildDefaultImageEdges(nextScenes.length, isIngredients));
      setVideoEdges(reconciled.videoEdges);
      setPendingConnectFrom(null);
      setConnecting(null);
      window.setTimeout(() => fitView(), 120);
    },
    [cleanupLocalListeners, defaultVideoDuration, fitView, isIngredients],
  );

  // Plan storyboard via OpenAI Agent
  const handlePlanStoryboard = async () => {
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

  // Character upload
  const handleCharacterFiles = async (e: ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    const charId = charUploadTargetRef.current;
    e.target.value = "";
    charUploadTargetRef.current = null;
    if (!files || files.length === 0 || !charId) return;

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

  // Generate candidate images via rotating Muse fleet (incremental SSE streaming)
  const handleGenerateCandidates = useCallback(
    async (
      sceneIdx: number,
      frameType: "start" | "end",
      explicitCount?: number,
      waitForQuota = false,
    ): Promise<CinemaFlowMediaRef[]> => {
      if (productionUnavailable) {
        toast(productionUnavailable);
        return [];
      }
      const status = getFrameDependencyStatus(
        sceneIdx,
        frameType,
        scenesRef.current,
        imageEdgesRef.current,
      );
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

      const count = Math.min(explicitCount ?? genCountRef.current, genCountRef.current);
      if (!count) return [];

      const frameKey = `${sceneIdx}_${frameType}`;
      const nodeKey = `${frameType}_${sceneIdx}`;
      if (
        scenesRef.current[sceneIdx]?.[
          frameType === "start" ? "startFrame" : "endFrame"
        ]?.locked
      ) {
        toast(tNow("cf.nodeLockedHint"));
        return [];
      }

      const preRefs: string[] = [];
      for (const charPath of resolveCharacterRefPathsForTarget(
        charactersRef.current,
        characterEdgesRef.current,
        nodeKey,
        assetsRef.current,
      )) {
        if (charPath && !preRefs.includes(charPath)) {
          preRefs.push(charPath);
        }
      }
      for (const assetPath of resolveAssetRefPathsForTarget(
        assetsRef.current,
        imageEdgesRef.current,
        videoEdgesRef.current,
        nodeKey,
      )) {
        if (assetPath && !preRefs.includes(assetPath)) {
          preRefs.push(assetPath);
        }
      }
      for (const refPath of status.refFilePaths) {
        if (refPath && !preRefs.includes(refPath)) {
          preRefs.push(refPath);
        }
      }

      cancelNodeJob("frame", frameKey);
      genAbortRef.current[frameKey]?.abort();
      const ctrl = new AbortController();
      genAbortRef.current[frameKey] = ctrl;
      const runToken = (genTokenRef.current[frameKey] ?? 0) + 1;
      genTokenRef.current[frameKey] = runToken;

      const isIngStart = isIngredients && frameType === "start";
      if (!isIngStart) {
        if (targetFrame.selected) {
          deletedCandidateIdsRef.current.add(targetFrame.selected.id);
          if (targetFrame.selected.file_path) {
            markDeletedForNode(nodeKey, targetFrame.selected.file_path);
          }
        }
        for (const c of targetFrame.candidates) {
          deletedCandidateIdsRef.current.add(c.id);
          if (c.file_path) {
            markDeletedForNode(nodeKey, c.file_path);
          }
        }
      }

      setFrameTotalMap((prev) => ({ ...prev, [nodeKey]: count }));
      setSlotRows((prev) => [
        ...prev.filter((r) => r.nodeKey !== nodeKey),
        ...createPendingSlotRows(nodeKey, runToken, count),
      ]);

      const nextScenesForFlush = scenesRef.current.map((s, idx) => {
        if (idx !== sceneIdx) return s;
        const baseFrame = frameType === "start" ? s.startFrame : s.endFrame;
        const nextFrame = isIngStart
          ? {
              ...baseFrame,
              selectedImages: resolveIngredientImages(baseFrame),
              selected: resolveIngredientImages(baseFrame)[0] ?? null,
              isGenerating: true,
              error: null,
              candidates: [],
            }
          : {
              ...baseFrame,
              isGenerating: true,
              error: null,
              selected: null,
              candidates: [],
              isExactVisualReuse: false,
            };
        return frameType === "start"
          ? { ...s, startFrame: nextFrame }
          : { ...s, endFrame: nextFrame };
      });
      scenesRef.current = nextScenesForFlush;
      setScenes(nextScenesForFlush);

      const targetProjectId = project.id;
      const flushSnapshot = buildPersistableSnapshot({
        ...persistableSnapshotRef.current,
        scenes: nextScenesForFlush,
      });
      const flushJson = JSON.stringify(flushSnapshot);
      if (flushJson !== lastSavedSnapshotRef.current) {
        const saved = await saveSnapshotNow(flushSnapshot, flushJson);
        if (
          !isMountedRef.current ||
          activeProjectIdRef.current !== targetProjectId ||
          genTokenRef.current[frameKey] !== runToken
        ) {
          if (genAbortRef.current[frameKey] === ctrl) {
            delete genAbortRef.current[frameKey];
          }
          return [];
        }
        if (!saved.project) {
          if (genAbortRef.current[frameKey] === ctrl) {
            delete genAbortRef.current[frameKey];
          }
          const errMsg = saved.error || tNow("api.failed");
          const abortedScenes = scenesRef.current.map((s, idx) => {
            if (idx !== sceneIdx) return s;
            const baseFrame = frameType === "start" ? s.startFrame : s.endFrame;
            const nextFrame = { ...baseFrame, isGenerating: false, error: errMsg };
            return frameType === "start"
              ? { ...s, startFrame: nextFrame }
              : { ...s, endFrame: nextFrame };
          });
          scenesRef.current = abortedScenes;
          setScenes(abortedScenes);
          setSlotRows((prev) =>
            prev.filter((r) => !(r.nodeKey === nodeKey && r.runToken === runToken)),
          );
          toast(errMsg);
          return [];
        }
      }

      const streamedRefs: CinemaFlowMediaRef[] = [];
      const seenPaths = new Set<string>();
      const batchSlotByPath = new Map<string, number>();
      let completedAgents = 0;
      let startedJobId: string | undefined;

      const res = await generateToolMediaStream(
        targetProjectId,
        {
          kind: "image",
          prompt,
          aspect_ratio: aspectRatioRef.current,
          count,
          target: { scene_index: sceneIdx, node_type: frameType },
          ...(preRefs.length > 0 ? { reference_file_paths: preRefs } : {}),
        },
        {
          signal: ctrl.signal,
          waitForQuota,
          onStarted: (jobs, jobId) => {
            if (
              !isMountedRef.current ||
              activeProjectIdRef.current !== targetProjectId ||
              genTokenRef.current[frameKey] !== runToken
            ) {
              return;
            }
            if (jobId) {
              startedJobId = jobId;
              frameJobIdRef.current[frameKey] = jobId;
              jobMetaRef.current[jobId] = {
                kind: "image",
                scene_index: sceneIdx,
                node_type: frameType,
              };
              sseOwnedJobIdsRef.current.add(jobId);
              if (trackedJobIdsRef.current.delete(jobId)) {
                syncTrackedJobs();
              }
              setSlotRows((prev) => {
                const bound = bindStartedJobToRows(
                  prev,
                  nodeKey,
                  runToken,
                  jobId,
                  jobs,
                  locallyCancelledSlotKeysRef.current,
                );
                for (const idx of bound.cancelledIndicesToNotify) {
                  const pendingKey = pendingSlotIdentityKey(nodeKey, runToken, idx);
                  locallyCancelledSlotKeysRef.current.add(slotIdentityKey(jobId, idx));
                  if (remoteCancelPendingKeysRef.current.delete(pendingKey)) {
                    void cancelToolProjectJobSlot(targetProjectId, jobId, idx);
                  } else {
                    void stopTrackingAndSyncRace(
                      targetProjectId,
                      jobId,
                      idx,
                      nodeKey,
                      pendingKey,
                    );
                  }
                }
                return bound.rows;
              });
            }
            setFrameCompletedMap((prev) => ({ ...prev, [nodeKey]: 0 }));
            if (jobs.length > 0) {
              setFrameTotalMap((prev) => ({ ...prev, [nodeKey]: jobs.length }));
            }
          },
          onSlotStatus: (ev) => {
            if (
              !isMountedRef.current ||
              activeProjectIdRef.current !== targetProjectId ||
              genTokenRef.current[frameKey] !== runToken
            ) {
              return;
            }
            const effectiveJobId = ev.job_id ?? startedJobId;
            if (!effectiveJobId) return;
            setSlotRows((prev) =>
              applySlotStatusToRows(
                prev,
                effectiveJobId,
                ev.index,
                {
                  m4aJobId: ev.m4a_job_id,
                  status: ev.status,
                  state: ev.state,
                  error: ev.error,
                },
                locallyCancelledSlotKeysRef.current,
              ),
            );
          },
          onResult: (item) => {
            if (
              !isMountedRef.current ||
              activeProjectIdRef.current !== targetProjectId ||
              genTokenRef.current[frameKey] !== runToken
            ) {
              return;
            }
            if (
              startedJobId &&
              locallyCancelledSlotKeysRef.current.has(slotIdentityKey(startedJobId, item.index))
            ) {
              return;
            }
            syncProjectCursor(item.updated_at, item.state_revision);
            completedAgents += 1;
            setFrameCompletedMap((prev) => ({ ...prev, [nodeKey]: completedAgents }));
            const nowIso = new Date().toISOString();
            const newlyArrived: CinemaFlowMediaRef[] = [];
            for (const p of item.file_paths) {
              if (seenPaths.has(p)) continue;
              seenPaths.add(p);
              if (isDeletedForNode(nodeKey, p)) continue;
              const ref: CinemaFlowMediaRef = {
                id: newUuid(),
                file_path: p,
                muse_recipient: item.recipient || undefined,
                muse_name: item.muse_name || undefined,
                created_at: nowIso,
              };
              streamedRefs.push(ref);
              newlyArrived.push(ref);
              batchSlotByPath.set(p, item.index);
            }
            if (startedJobId) {
              setSlotRows((prev) =>
                applySlotResultToRows(
                  prev,
                  startedJobId!,
                  item.index,
                  newlyArrived[0] ?? null,
                  locallyCancelledSlotKeysRef.current,
                ),
              );
            }
            if (newlyArrived.length === 0) return;

            setScenes((prev) =>
              prev.map((s, idx) => {
                if (idx !== sceneIdx) return s;
                const baseFrame = frameType === "start" ? s.startFrame : s.endFrame;
                if (isIngStart) {
                  const existingImgs = resolveIngredientImages(baseFrame);
                  const existingPaths = new Set(existingImgs.map((img) => img.file_path));
                  const freshCands = newlyArrived.filter((c) => !existingPaths.has(c.file_path));
                  const nextImgs = mergeRefsInBatchSlotOrder(
                    existingImgs,
                    freshCands,
                    batchSlotByPath,
                  );
                  return {
                    ...s,
                    startFrame: {
                      ...baseFrame,
                      selectedImages: nextImgs,
                      selected: nextImgs[0] ?? null,
                      candidates: [],
                      isExactVisualReuse: false,
                      error: null,
                    },
                  };
                }
                // User already committed a milestone early — never overwrite selected
                if (baseFrame.selected) return s;

                const nextFrame =
                  count === 1
                    ? {
                        ...baseFrame,
                        selected: newlyArrived[0]!,
                        candidates: [],
                        isExactVisualReuse: false,
                        error: null,
                      }
                    : {
                        ...baseFrame,
                        candidates: mergeRefsInBatchSlotOrder(
                          baseFrame.candidates,
                          newlyArrived,
                          batchSlotByPath,
                        ),
                        error: null,
                      };
                return frameType === "start"
                  ? { ...s, startFrame: nextFrame }
                  : { ...s, endFrame: nextFrame };
              }),
            );
          },
          onDone: (meta) => {
            if (
              !isMountedRef.current ||
              activeProjectIdRef.current !== targetProjectId ||
              genTokenRef.current[frameKey] !== runToken
            ) {
              return;
            }
            syncProjectCursor(meta.updated_at, meta.state_revision);
          },
        },
      );

      if (genAbortRef.current[frameKey] === ctrl) {
        delete genAbortRef.current[frameKey];
      }
      const finishedJobId = res.job_id ?? startedJobId;
      if (finishedJobId) {
        sseOwnedJobIdsRef.current.delete(finishedJobId);
      }
      if (
        !isMountedRef.current ||
        activeProjectIdRef.current !== targetProjectId ||
        genTokenRef.current[frameKey] !== runToken
      ) {
        return [];
      }
      if (!finishedJobId && res.error && res.items.length === 0) {
        setSlotRows((prev) =>
          prev.filter((r) => !(r.nodeKey === nodeKey && r.runToken === runToken)),
        );
        for (const candidate of [targetFrame.selected, ...targetFrame.candidates]) {
          if (!candidate) continue;
          deletedCandidateIdsRef.current.delete(candidate.id);
          unmarkDeletedForNode(nodeKey, candidate.file_path);
        }
        const restored = scenesRef.current.map((scene, idx) => {
          if (idx !== sceneIdx) return scene;
          const frame = frameType === "start" ? scene.startFrame : scene.endFrame;
          const next = {
            ...frame, selected: targetFrame.selected, candidates: targetFrame.candidates,
            isExactVisualReuse: targetFrame.isExactVisualReuse, isGenerating: false, error: res.error,
          };
          return frameType === "start" ? { ...scene, startFrame: next } : { ...scene, endFrame: next };
        });
        scenesRef.current = restored;
        setScenes(restored);
        toast(res.error);
        return [];
      }
      syncProjectCursor(res.updated_at, res.state_revision);
      if (res.stream_incomplete && finishedJobId && !ctrl.signal.aborted) {
        frameJobIdRef.current[frameKey] = finishedJobId;
        trackedJobIdsRef.current.add(finishedJobId);
        syncTrackedJobs();
        return [];
      }
      if (finishedJobId) {
        processedTerminalJobIdsRef.current.add(finishedJobId);
        if (frameJobIdRef.current[frameKey] === finishedJobId) {
          delete frameJobIdRef.current[frameKey];
        }
        setSlotRows((prev) =>
          prev.filter((r) => r.jobId !== finishedJobId || r.status === "needs_review"),
        );
      } else {
        setSlotRows((prev) =>
          prev.filter((r) => !(r.nodeKey === nodeKey && r.runToken === runToken)),
        );
      }
      setFrameTotalMap((prev) => {
        if (!(nodeKey in prev)) return prev;
        const next = { ...prev };
        delete next[nodeKey];
        return next;
      });
      setFrameCompletedMap((prev) => {
        if (!(nodeKey in prev)) return prev;
        const next = { ...prev };
        delete next[nodeKey];
        return next;
      });

      // Reconcile any items returned via non-streaming JSON fallback
      const nowIso = new Date().toISOString();
      const fallbackRefs: CinemaFlowMediaRef[] = [];
      for (const item of res.items) {
        if (seenPaths.has(item.file_path)) continue;
        seenPaths.add(item.file_path);
        const ref: CinemaFlowMediaRef = {
          id: newUuid(),
          file_path: item.file_path,
          muse_recipient: item.muse_recipient ?? res.muse_recipient,
          muse_name: item.muse_name ?? res.muse_name,
          created_at: nowIso,
        };
        streamedRefs.push(ref);
        fallbackRefs.push(ref);
      }

      const curScene = scenesRef.current[sceneIdx];
      const curFrame = frameType === "start" ? curScene?.startFrame : curScene?.endFrame;
      if (!isIngStart && curFrame?.selected) {
        setScenes((prev) =>
          prev.map((s, idx) => {
            if (idx !== sceneIdx) return s;
            const baseFrame = frameType === "start" ? s.startFrame : s.endFrame;
            return frameType === "start"
              ? { ...s, startFrame: { ...baseFrame, isGenerating: false, error: null } }
              : { ...s, endFrame: { ...baseFrame, isGenerating: false, error: null } };
          }),
        );
        return [curFrame.selected];
      }

      const survivingRefs = streamedRefs.filter(
        (ref) =>
          !deletedCandidateIdsRef.current.has(ref.id) &&
          !isDeletedForNode(nodeKey, ref.file_path),
      );
      const survivingFallback = fallbackRefs.filter(
        (ref) =>
          !deletedCandidateIdsRef.current.has(ref.id) &&
          !isDeletedForNode(nodeKey, ref.file_path),
      );

      if (res.notes && survivingRefs.length > 0) {
        toast(res.notes);
      }

      const preExisting = (curFrame?.candidates ?? []).filter(
        (c) =>
          !deletedCandidateIdsRef.current.has(c.id) &&
          !isDeletedForNode(nodeKey, c.file_path),
      );
      if (survivingRefs.length === 0 && preExisting.length === 0) {
        const errMsg =
          streamedRefs.length === 0
            ? res.error || res.notes || tNow("api.failed")
            : res.error || res.notes || null;
        setScenes((prev) =>
          prev.map((s, idx) => {
            if (idx !== sceneIdx) return s;
            const baseFrame = frameType === "start" ? s.startFrame : s.endFrame;
            const nextFrame = {
              ...baseFrame,
              isGenerating: false,
              candidates: [],
              error: isIngStart ? errMsg : baseFrame.selected ? null : errMsg,
            };
            return frameType === "start"
              ? { ...s, startFrame: nextFrame }
              : { ...s, endFrame: nextFrame };
          }),
        );
        return [];
      }

      setScenes((prev) =>
        prev.map((s, idx) => {
          if (idx !== sceneIdx) return s;
          const baseFrame = frameType === "start" ? s.startFrame : s.endFrame;
          if (isIngStart) {
            const existingImgs = resolveIngredientImages(baseFrame);
            const existingPaths = new Set(existingImgs.map((img) => img.file_path));
            const combined = (
              survivingFallback.length > 0
                ? [...baseFrame.candidates, ...survivingFallback]
                : baseFrame.candidates
            ).filter(
              (c) =>
                !existingPaths.has(c.file_path) &&
                !deletedCandidateIdsRef.current.has(c.id) &&
                !isDeletedForNode(nodeKey, c.file_path),
            );
            const nextImgs = mergeRefsInBatchSlotOrder(
              existingImgs,
              combined,
              batchSlotByPath,
            );
            return {
              ...s,
              startFrame: {
                ...baseFrame,
                selectedImages: nextImgs,
                selected: nextImgs[0] ?? null,
                candidates: [],
                isGenerating: false,
                isExactVisualReuse: false,
                error: nextImgs.length === 0 && streamedRefs.length === 0 ? res.error || res.notes || null : null,
              },
            };
          }
          if (baseFrame.selected) {
            return frameType === "start"
              ? { ...s, startFrame: { ...baseFrame, isGenerating: false, error: null } }
              : { ...s, endFrame: { ...baseFrame, isGenerating: false, error: null } };
          }
          const combined = (
            survivingFallback.length > 0
              ? [...baseFrame.candidates, ...survivingFallback]
              : baseFrame.candidates
          ).filter(
            (c) =>
              !deletedCandidateIdsRef.current.has(c.id) &&
              !isDeletedForNode(nodeKey, c.file_path),
          );
          const autoSelectSole =
            combined.length === 1 && (count === 1 || streamedRefs.length <= 1);
          const nextFrame =
            combined.length === 0
              ? {
                  ...baseFrame,
                  isGenerating: false,
                  candidates: [],
                  error: streamedRefs.length === 0 ? res.error || res.notes || null : null,
                }
              : autoSelectSole
                ? {
                    ...baseFrame,
                    isGenerating: false,
                    error: null,
                    selected: combined[0]!,
                    candidates: [],
                    isExactVisualReuse: false,
                  }
                : {
                    ...baseFrame,
                    isGenerating: false,
                    error: null,
                    candidates: combined,
                    selected: null,
                  };
          return frameType === "start"
            ? { ...s, startFrame: nextFrame }
            : { ...s, endFrame: nextFrame };
        }),
      );

      if (survivingRefs.length === 1 && frameType === "end" && autoReuseRef.current) {
        const nextIdx = sceneIdx + 1;
        const hasNextEdge = imageEdgesRef.current.some(
          (e) => e.from === `end_${sceneIdx}` && e.to === `start_${nextIdx}`,
        );
        if (nextIdx >= 2 && nextIdx < scenesRef.current.length && hasNextEdge) {
          setScenes((prev) =>
            prev.map((s, idx) =>
              idx === nextIdx && !s.startFrame.selected
                ? {
                    ...s,
                    startFrame: {
                      ...s.startFrame,
                      selected: survivingRefs[0]!,
                      candidates: [],
                      isExactVisualReuse: true,
                    },
                  }
                : s,
            ),
          );
        }
      }

      return survivingRefs;
    },
    [
      cancelNodeJob,
      getFrameDependencyStatus,
      isIngredients,
      productionUnavailable,
      project.id,
      saveSnapshotNow,
      syncProjectCursor,
      syncTrackedJobs,
    ],
  );

  const handleGenerateAllObjectives = useCallback(async () => {
    if (productionUnavailable) {
      toast(productionUnavailable);
      return;
    }
    if (generatingAllObjectivesRef.current) return;
    const targets = collectEligibleObjectiveTargets({
      scenes: scenesRef.current,
      characters: charactersRef.current,
      characterEdges: characterEdgesRef.current,
      assets: assetsRef.current,
    });
    if (targets.length === 0) return;

    generatingAllObjectivesRef.current = true;
    allObjectivesAbortRef.current?.abort();
    const controller = new AbortController();
    allObjectivesAbortRef.current = controller;
    setGeneratingAllObjectives(true);
    setObjectivesProgress({ done: 0, total: targets.length });

    let succeeded = 0;
    let failed = 0;
    try {
      const saveBeforeBatch = await executeObjectiveDescribeWithSave({
        beforeSave: saveBeforeDeskResume,
        isStale: () => controller.signal.aborted || !isMountedRef.current,
        runPost: async () => true,
      });
      if (!saveBeforeBatch.ok) {
        if (saveBeforeBatch.saveError && isMountedRef.current) {
          toast(saveBeforeBatch.saveError);
        }
        return;
      }

      for (let i = 0; i < targets.length; i += 1) {
        if (controller.signal.aborted || !isMountedRef.current) break;
        const target = targets[i]!;
        const res = await describeToolMediaObjective(
          project.id,
          {
            media_key: target.mediaKey,
            prompt: target.prompt,
            prompt_sha1: target.promptSha1,
            kind: target.kind,
            language: lang,
            has_character_reference: target.hasCharacterReference,
            force: true,
          },
          controller.signal,
        );
        if (controller.signal.aborted || !isMountedRef.current) break;
        const liveScene = scenesRef.current.find((s) => s.plan.id === target.sceneId);
        const livePrompt = liveScene
          ? target.kind === "image"
            ? liveScene.startFrame.prompt
            : (liveScene.video.customVideoPrompt ?? liveScene.plan.videoPrompt)
          : "";
        if (res.description && computeTrimmedPromptSha1(livePrompt) === target.promptSha1) {
          setCachedObjective(project.id, target.mediaKey, res.description, target.promptSha1);
          succeeded += 1;
        } else if (!res.description) {
          failed += 1;
        }
        setObjectivesProgress({ done: i + 1, total: targets.length });
      }
      if (!controller.signal.aborted && isMountedRef.current) {
        if (failed > 0) {
          toast(t("cf.genAllObjectivesPartial", { ok: succeeded, total: targets.length, failed }));
        } else if (succeeded > 0) {
          toast(t("cf.genAllObjectivesDone", { count: succeeded }));
        }
      }
    } finally {
      if (allObjectivesAbortRef.current === controller) {
        allObjectivesAbortRef.current = null;
      }
      generatingAllObjectivesRef.current = false;
      if (isMountedRef.current) {
        setGeneratingAllObjectives(false);
        setObjectivesProgress(null);
      }
    }
  }, [lang, productionUnavailable, project.id, saveBeforeDeskResume, t]);

  // Sequential pipeline runner
  const runSequentialPipeline = useCallback(
    async (startSceneIdx: number, startFrameType: "start" | "end") => {
      if (productionUnavailable) {
        toast(productionUnavailable);
        return;
      }
      cancelAutoRef.current = false;
      const myRunId = ++pipelineRunIdRef.current;
      isSequentialRunningRef.current = true;
      activeSeqFrameKeyRef.current = null;
      setIsAutoGenerating(true);
      let currentIdx = startSceneIdx;
      let currentType = startFrameType;

      try {
        while (
          currentIdx < scenesRef.current.length &&
          !cancelAutoRef.current &&
          pipelineRunIdRef.current === myRunId
        ) {
          await new Promise((r) => setTimeout(r, 60));
          if (cancelAutoRef.current || pipelineRunIdRef.current !== myRunId) break;
          const list = scenesRef.current;
          const scene = list[currentIdx];
          if (!scene) break;
          const frame = currentType === "start" ? scene.startFrame : scene.endFrame;

          if (shouldSkipSequentialFrame(frame, isIngredients && currentType === "start")) {
            if (isIngredients || currentType === "end") {
              currentIdx += 1;
              currentType = "start";
            } else {
              currentType = "end";
            }
            continue;
          }

          if (!isIngredients && autoReuseRef.current && currentType === "start" && currentIdx >= 2) {
            const hasReuseEdge = imageEdgesRef.current.some(
              (e) => e.from === `end_${currentIdx - 1}` && e.to === `start_${currentIdx}`,
            );
            const prevEnd = hasReuseEdge
              ? resolveFrameSelected(list[currentIdx - 1]?.endFrame)
              : null;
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

          const status = getFrameDependencyStatus(
            currentIdx,
            currentType,
            list,
            imageEdgesRef.current,
          );
          if (!status.canGenerate) break;

          activeSeqFrameKeyRef.current = `${currentIdx}_${currentType}`;
          const cands = await handleGenerateCandidates(
            currentIdx,
            currentType,
            genCountRef.current,
            true,
          );
          if (activeSeqFrameKeyRef.current === `${currentIdx}_${currentType}`) {
            activeSeqFrameKeyRef.current = null;
          }
          if (
            cancelAutoRef.current ||
            pipelineRunIdRef.current !== myRunId ||
            cands.length === 0
          ) {
            break;
          }

          const step = resolveNextSequentialStep({
            currentIdx,
            currentType,
            isIngredients,
            candidateCount: cands.length,
          });
          if (step.done) {
            break;
          }
          currentIdx = step.nextIdx;
          currentType = step.nextType;
        }
      } finally {
        if (pipelineRunIdRef.current === myRunId) {
          isSequentialRunningRef.current = false;
          activeSeqFrameKeyRef.current = null;
          setIsAutoGenerating(false);
        }
      }
    },
    [getFrameDependencyStatus, handleGenerateCandidates, productionUnavailable],
  );

  // Select candidate milestone (and resume sequential pipeline if enabled)
  const handleSelectCandidate = (
    sceneIdx: number,
    frameType: "start" | "end",
    candidate: CinemaFlowMediaRef,
  ) => {
    const isIngStart = isIngredients && frameType === "start";

    const frameKey = `${sceneIdx}_${frameType}`;
    const wasGenerating = Boolean(
      scenesRef.current[sceneIdx]?.[frameType === "start" ? "startFrame" : "endFrame"]
        .isGenerating ||
        frameJobIdRef.current[frameKey] ||
        genAbortRef.current[frameKey],
    );
    genTokenRef.current[frameKey] = (genTokenRef.current[frameKey] ?? 0) + 1;
    genAbortRef.current[frameKey]?.abort();
    delete genAbortRef.current[frameKey];
    const cancelled = cancelNodeJob("frame", frameKey);

    const canReuseNext =
      !isIngredients &&
      autoReuseRef.current &&
      frameType === "end" &&
      sceneIdx + 1 >= 2 &&
      !shouldSkipSequentialFrame(scenesRef.current[sceneIdx + 1]?.startFrame, false) &&
      imageEdgesRef.current.some(
        (e) => e.from === `end_${sceneIdx}` && e.to === `start_${sceneIdx + 1}`,
      );

    setScenes((prev) =>
      prev.map((s, idx) => {
        if (idx === sceneIdx) {
          const base = frameType === "start" ? s.startFrame : s.endFrame;
          if (isIngStart) {
            const existingImgs = resolveIngredientImages(base);
            const nextImgs = dedupeMediaRefs([...existingImgs, candidate]);
            const remainingCands = base.candidates.filter(
              (c) => c.id !== candidate.id && c.file_path !== candidate.file_path,
            );
            return {
              ...s,
              startFrame: {
                ...base,
                selectedImages: nextImgs,
                selected: nextImgs[0] ?? null,
                candidates: remainingCands,
                isGenerating: false,
                error: null,
                isExactVisualReuse: false,
              },
            };
          }
          const nextFrame = {
            ...base,
            selected: candidate,
            candidates: [],
            isGenerating: false,
            error: null,
            isExactVisualReuse: false,
          };
          return frameType === "start"
            ? { ...s, startFrame: nextFrame }
            : { ...s, endFrame: nextFrame };
        }
        if (canReuseNext && idx === sceneIdx + 1) {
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
    if (wasGenerating || cancelled) {
      toast(t("cf.earlyApprovedToast"));
    }

    if (
      shouldResumeSequentialOnSelect({
        autoSequential: autoSequentialRef.current,
        isIngredients,
        frameType,
        sceneIdx,
        totalScenes: scenesRef.current.length,
        isSequentialRunning: isSequentialRunningRef.current,
        activeFrameKey: activeSeqFrameKeyRef.current,
        wasGeneratingTarget: wasGenerating || cancelled,
      })
    ) {
      if (pendingSeqTimerRef.current !== null) {
        window.clearTimeout(pendingSeqTimerRef.current);
        pendingSeqTimerRef.current = null;
      }
      const scheduledRunId = pipelineRunIdRef.current;
      const nextIdx = isIngStart || frameType === "end" ? sceneIdx + 1 : sceneIdx;
      const nextType: "start" | "end" = isIngStart
        ? "start"
        : frameType === "start"
          ? "end"
          : canReuseNext
            ? "end"
            : "start";
      pendingSeqTimerRef.current = window.setTimeout(() => {
        pendingSeqTimerRef.current = null;
        if (
          !shouldRunScheduledSequentialResume({
            autoSequential: autoSequentialRef.current,
            scheduledRunId,
            currentRunId: pipelineRunIdRef.current,
            isSequentialRunning: isSequentialRunningRef.current,
          })
        ) {
          return;
        }
        void runSequentialPipeline(nextIdx, nextType);
      }, 120);
    }
  };

  const handleDeleteCandidate = (target: NonNullable<typeof imageCandidate>) => {
    if (managerRunning) return;
    const {sceneIndex, frameType, candidate} = target;
    const frameKey = frameType === "start" ? "startFrame" : "endFrame";
    const targetFrame = scenesRef.current[sceneIndex]?.[frameKey];
    if (!targetFrame || targetFrame.locked || (!(isIngredients && frameType === "start") && targetFrame.selected)) return;
    const deletedIndex = targetFrame.candidates.findIndex(item =>
      item.id === candidate.id && item.file_path === candidate.file_path);
    if (deletedIndex < 0) return;

    deletedCandidateIdsRef.current.add(candidate.id);
    if (candidate.file_path) {
      const targetNodeKey = `${frameType}_${sceneIndex}`;
      markDeletedForNode(targetNodeKey, candidate.file_path);
      setSlotRows((prev) => prev.filter((r) => r.nodeKey !== targetNodeKey || !r.resultRef || r.resultRef.file_path !== candidate.file_path));
    }

    const removeCandidate = (items: CinemaFlowMediaRef[]) => items.filter(item =>
      item.id !== candidate.id || item.file_path !== candidate.file_path);
    const remaining = removeCandidate(targetFrame.candidates);
    const localJobKey = `${sceneIndex}_${frameType}`;
    const nodeKey = `${frameType}_${sceneIndex}`;
    const isNodeJobRunning = Boolean(frameJobIdRef.current[localJobKey] || genAbortRef.current[localJobKey]);
    if (remaining.length === 0 && !isNodeJobRunning) {
      setFrameTotalMap((prev) => {
        if (!(nodeKey in prev)) return prev;
        const next = { ...prev };
        delete next[nodeKey];
        return next;
      });
      setFrameCompletedMap((prev) => {
        if (!(nodeKey in prev)) return prev;
        const next = { ...prev };
        delete next[nodeKey];
        return next;
      });
    }
    setScenes(prev => prev.map((scene, index) => {
      if (index !== sceneIndex) return scene;
      const nextCands = removeCandidate(scene[frameKey].candidates);
      return {
        ...scene,
        [frameKey]: {
          ...scene[frameKey],
          candidates: nextCands,
          ...(nextCands.length === 0 && !isNodeJobRunning ? { isGenerating: false } : {}),
        },
      };
    }));

    setCandidateModal((current) => {
      if (!current || current.kind !== "frame") return current;
      if (
        current.sceneIndex !== sceneIndex ||
        current.frameType !== frameType ||
        current.candidate.id !== candidate.id ||
        current.candidate.file_path !== candidate.file_path
      ) {
        return current;
      }
      const candidateIndex = candidateIndexAfterDeletion(remaining, deletedIndex);
      const next = remaining[candidateIndex];
      return next ? { ...target, candidateIndex, candidate: next } : null;
    });
  };

  const handleClearSelectedFrame = (sceneIdx: number, frameType: "start" | "end") => {
    const targetFrame =
      frameType === "start"
        ? scenesRef.current[sceneIdx]?.startFrame
        : scenesRef.current[sceneIdx]?.endFrame;
    if (targetFrame?.locked) return;
    const frameKey = `${sceneIdx}_${frameType}`;
    genTokenRef.current[frameKey] = (genTokenRef.current[frameKey] ?? 0) + 1;
    genAbortRef.current[frameKey]?.abort();
    delete genAbortRef.current[frameKey];
    cancelNodeJob("frame", frameKey);
    const targetNodeKey = `${frameType}_${sceneIdx}`;
    if (targetFrame?.selected) {
      deletedCandidateIdsRef.current.add(targetFrame.selected.id);
      if (targetFrame.selected.file_path) {
        markDeletedForNode(targetNodeKey, targetFrame.selected.file_path);
      }
    }
    for (const c of targetFrame?.candidates ?? []) {
      deletedCandidateIdsRef.current.add(c.id);
      if (c.file_path) {
        markDeletedForNode(targetNodeKey, c.file_path);
      }
    }

    setScenes((prev) =>
      prev.map((s, idx) => {
        if (idx !== sceneIdx) return s;
        return frameType === "start"
          ? {
              ...s,
              startFrame: {
                ...s.startFrame,
                selected: null,
                ...(isIngredients ? { selectedImages: [] } : {}),
                candidates: [],
                isGenerating: false,
                isExactVisualReuse: false,
              },
            }
          : {
              ...s,
              endFrame: { ...s.endFrame, selected: null, candidates: [], isGenerating: false },
            };
      }),
    );
  };

  const handleRemoveIngredientImage = (sceneIdx: number, imgIdx: number, targetRef?: CinemaFlowMediaRef) => {
    const targetFrame = scenesRef.current[sceneIdx]?.startFrame;
    if (!targetFrame) return;
    const current = resolveIngredientImages(targetFrame);
    const removed = targetRef ?? current[imgIdx];
    if (removed) {
      deletedCandidateIdsRef.current.add(removed.id);
      if (removed.file_path) {
        markDeletedForNode(`start_${sceneIdx}`, removed.file_path);
      }
    }
    const removedPath = removed?.file_path?.trim();
    if (removedPath) {
      const targetNodeKey = `start_${sceneIdx}`;
      setSlotRows((prev) => prev.filter((r) => r.nodeKey !== targetNodeKey || !r.resultRef || r.resultRef.file_path !== removedPath));
    }
    const nextImgs = current.filter((item, i) =>
      removedPath ? item.file_path.trim() !== removedPath : i !== imgIdx,
    );
    setScenes((prev) =>
      prev.map((s, idx) =>
        idx === sceneIdx
          ? {
              ...s,
              startFrame: {
                ...s.startFrame,
                selectedImages: nextImgs,
                selected: nextImgs[0] ?? null,
                candidates: [],
                isExactVisualReuse: false,
                error: null,
              },
            }
          : s,
      ),
    );
  };

  const handleReusePredecessorEnd = (sceneIdx: number) => {
    if (sceneIdx < 2) return;
    const prevEnd = resolveFrameSelected(scenes[sceneIdx - 1]?.endFrame);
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
    const pickedFiles = Array.from(e.target.files ?? []);
    const target = frameUploadTargetRef.current;
    e.target.value = "";
    if (pickedFiles.length === 0 || !target) return;
    const { sceneIndex, frameType } = target;
    const file = pickedFiles[0]!;

    const targetProjectId = project.id;
    const frameKey = `${sceneIndex}_${frameType}`;
    if (manager?.enabled) {
      const upload = { projectId: targetProjectId, frameKey };
      setManagedFrameUpload(upload);
      try {
        const res = await uploadGatewayFile({ recipient: "owner", threadId: targetProjectId, file });
        if (!isMountedRef.current || activeProjectIdRef.current !== targetProjectId) return;
        if (res.error || !res.file_path) {
          toast(t("common.errorPrefix", { err: res.error || tNow("api.failed") }));
          return;
        }
        const node = frameType === "start" ? "startFrame" : "endFrame";
        const result = await approveCinemaResource(targetProjectId, `${sceneIndex}:${node}`, res.file_path, true);
        if (!isMountedRef.current || activeProjectIdRef.current !== targetProjectId) return;
        if (result.error) {
          toast(t("common.errorPrefix", { err: result.error }));
          return;
        }
        await refreshManagedApproval(targetProjectId);
      } finally {
        setManagedFrameUpload(current => current === upload ? null : current);
      }
      return;
    }

    if (isIngredients && frameType === "start") {
      const filesToUpload = pickedFiles;
      setScenes((prev) =>
        prev.map((s, idx) =>
          idx === sceneIndex
            ? { ...s, startFrame: { ...s.startFrame, isUploading: true, error: null } }
            : s,
        ),
      );
      const uploadedRefs: CinemaFlowMediaRef[] = [];
      let lastUploadErr: string | null = null;
      for (const f of filesToUpload) {
        const res = await uploadGatewayFile({
          recipient: "owner",
          threadId: targetProjectId,
          file: f,
        });
        if (!isMountedRef.current || activeProjectIdRef.current !== targetProjectId) return;
        if (res.error || !res.file_path) {
          lastUploadErr = res.error || tNow("api.failed");
          toast(lastUploadErr);
          continue;
        }
        uploadedRefs.push({
          id: newUuid(),
          file_path: res.file_path,
          muse_name: "Upload",
          created_at: new Date().toISOString(),
        });
      }
      setScenes((prev) =>
        prev.map((s, idx) => {
          if (idx !== sceneIndex) return s;
          const base = s.startFrame;
          const nextImgs = dedupeMediaRefs([
            ...resolveIngredientImages(base),
            ...uploadedRefs,
          ]);
          return {
            ...s,
            startFrame: {
              ...base,
              isUploading: false,
              error: uploadedRefs.length === 0 ? lastUploadErr : null,
              selectedImages: nextImgs,
              selected: nextImgs[0] ?? null,
              candidates: [],
              isExactVisualReuse: false,
            },
          };
        }),
      );
      return;
    }

    genTokenRef.current[frameKey] = (genTokenRef.current[frameKey] ?? 0) + 1;
    genAbortRef.current[frameKey]?.abort();
    delete genAbortRef.current[frameKey];
    cancelNodeJob("frame", frameKey);

    setScenes((prev) =>
      prev.map((s, idx) => {
        if (idx !== sceneIndex) return s;
        const base = frameType === "start" ? s.startFrame : s.endFrame;
        return frameType === "start"
          ? { ...s, startFrame: { ...base, isUploading: true, isGenerating: false, error: null } }
          : { ...s, endFrame: { ...base, isUploading: true, isGenerating: false, error: null } };
      }),
    );

    const res = await uploadGatewayFile({
      recipient: "owner",
      threadId: targetProjectId,
      file,
    });
    if (!isMountedRef.current || activeProjectIdRef.current !== targetProjectId) return;

    if (res.error || !res.file_path) {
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
      file_path: res.file_path,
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

  // Render Video (supports x1..x4 multi-candidate streaming)
  const handleRenderVideo = useCallback(
    async (
      sceneIdx: number,
      completedVideoOverrides?: ReadonlyMap<number, string>,
    ): Promise<string | null> => {
      if (productionUnavailable) {
        toast(productionUnavailable);
        return null;
      }
      const scene = scenesRef.current[sceneIdx];
      if (!scene || videoUploadsRef.current.has(JSON.stringify([project.id, scene.plan.id]))) return null;
      if (scene.video.locked) {
        toast(tNow("cf.nodeLockedHint"));
        return null;
      }
      const vidStatus = getVideoDependencyStatus(
        sceneIdx,
        scenesRef.current,
        videoEdgesRef.current,
        completedVideoOverrides,
      );
      if (
        !vidStatus.canRender ||
        (isIngredients
          ? vidStatus.ingredientImages.length === 0 ||
            vidStatus.ingredientImages.length > MAX_INGREDIENTS_IMAGES
          : !vidStatus.startSel || !vidStatus.endSel)
      ) {
        if (vidStatus.missingRefsReason) toast(vidStatus.missingRefsReason);
        return null;
      }

      const duration = clampDuration(scene.plan.durationSeconds, defaultVideoDuration);
      const prompt = (scene.video.customVideoPrompt ?? scene.plan.videoPrompt).trim();
      if (!prompt) {
        toast("Video prompt cannot be empty");
        return null;
      }

      const vidKey = `video_${sceneIdx}`;
      const refPaths: string[] = [];
      const sourceFramePaths = isIngredients
        ? vidStatus.ingredientImages.map((img) => img.file_path)
        : [vidStatus.startSel!.file_path, vidStatus.endSel!.file_path];
      const charVidRefs = resolveCharacterRefPathsForTarget(
        charactersRef.current,
        characterEdgesRef.current,
        vidKey,
        assetsRef.current,
      );
      const assetVidRefs = resolveAssetRefPathsForTarget(
        assetsRef.current,
        imageEdgesRef.current,
        videoEdgesRef.current,
        vidKey,
      );
      for (const p of [...sourceFramePaths, ...charVidRefs, ...assetVidRefs, ...vidStatus.refVideoPaths]) {
        if (p && !refPaths.includes(p)) {
          refPaths.push(p);
        }
      }
      const vidRefCheck = validateReferenceLimit(refPaths, MAX_VIDEO_REF_PATHS);
      if (!vidRefCheck.ok) {
        setScenes((prev) =>
          prev.map((s, idx) =>
            idx === sceneIdx
              ? { ...s, video: { ...s.video, isRendering: false, error: vidRefCheck.message } }
              : s,
          ),
        );
        toast(vidRefCheck.message);
        return null;
      }

      const count = videoGenCountRef.current;
      if (!count) return null;

      cancelNodeJob("video", vidKey);
      vidAbortRef.current[vidKey]?.abort();
      const ctrl = new AbortController();
      vidAbortRef.current[vidKey] = ctrl;
      const runToken = (vidTokenRef.current[vidKey] ?? 0) + 1;
      vidTokenRef.current[vidKey] = runToken;

      if (scene.video.file_path) {
        markDeletedForNode(vidKey, scene.video.file_path);
      }
      for (const c of scene.video.candidates ?? []) {
        deletedCandidateIdsRef.current.add(c.id);
        if (c.file_path) {
          markDeletedForNode(vidKey, c.file_path);
        }
      }

      setVideoTotalMap((prev) => ({ ...prev, [vidKey]: count }));
      setSlotRows((prev) => [
        ...prev.filter((r) => r.nodeKey !== vidKey),
        ...createPendingSlotRows(vidKey, runToken, count),
      ]);

      const nextScenesForFlush = scenesRef.current.map((s, idx) =>
        idx === sceneIdx
          ? {
              ...s,
              video: {
                ...s.video,
                file_path: null,
                candidates: [],
                muse_recipient: undefined,
                muse_name: undefined,
                isRendering: true,
                error: null,
              },
            }
          : s,
      );
      scenesRef.current = nextScenesForFlush;
      setScenes(nextScenesForFlush);

      const targetProjectId = project.id;
      const flushSnapshot = buildPersistableSnapshot({
        ...persistableSnapshotRef.current,
        scenes: nextScenesForFlush,
      });
      const flushJson = JSON.stringify(flushSnapshot);
      if (flushJson !== lastSavedSnapshotRef.current) {
        const saved = await saveSnapshotNow(flushSnapshot, flushJson);
        if (
          !isMountedRef.current ||
          activeProjectIdRef.current !== targetProjectId ||
          vidTokenRef.current[vidKey] !== runToken
        ) {
          if (vidAbortRef.current[vidKey] === ctrl) {
            delete vidAbortRef.current[vidKey];
          }
          return null;
        }
        if (!saved.project) {
          if (vidAbortRef.current[vidKey] === ctrl) {
            delete vidAbortRef.current[vidKey];
          }
          const errMsg = saved.error || tNow("api.failed");
          const abortedScenes = scenesRef.current.map((s, idx) =>
            idx === sceneIdx
              ? { ...s, video: { ...s.video, isRendering: false, error: errMsg } }
              : s,
          );
          scenesRef.current = abortedScenes;
          setScenes(abortedScenes);
          setSlotRows((prev) =>
            prev.filter((r) => !(r.nodeKey === vidKey && r.runToken === runToken)),
          );
          toast(errMsg);
          return null;
        }
      }

      const streamedRefs: CinemaFlowMediaRef[] = [];
      const seenPaths = new Set<string>();
      const batchSlotByPath = new Map<string, number>();
      let startedJobId: string | undefined;
      let res: Awaited<ReturnType<typeof generateToolMediaStream>>;
      try {
        res = await generateToolMediaStream(
          targetProjectId,
          {
            kind: "video",
            prompt,
            aspect_ratio: videoAspectRatioRef.current,
            count,
            duration_seconds: duration,
            target: { scene_index: sceneIdx, node_type: "video" },
            reference_file_paths: vidRefCheck.refs,
          },
          {
            signal: ctrl.signal,
            onStarted: (jobs, jobId) => {
              if (
                !isMountedRef.current ||
                activeProjectIdRef.current !== targetProjectId ||
                vidTokenRef.current[vidKey] !== runToken
              ) {
                return;
              }
              if (jobId) {
                startedJobId = jobId;
                vidJobIdRef.current[vidKey] = jobId;
                jobMetaRef.current[jobId] = {
                  kind: "video",
                  scene_index: sceneIdx,
                  node_type: "video",
                };
                sseOwnedJobIdsRef.current.add(jobId);
                if (trackedJobIdsRef.current.delete(jobId)) {
                  syncTrackedJobs();
                }
                setSlotRows((prev) => {
                  const bound = bindStartedJobToRows(
                    prev,
                    vidKey,
                    runToken,
                    jobId,
                    jobs,
                    locallyCancelledSlotKeysRef.current,
                  );
                  for (const idx of bound.cancelledIndicesToNotify) {
                    const pendingKey = pendingSlotIdentityKey(vidKey, runToken, idx);
                    locallyCancelledSlotKeysRef.current.add(slotIdentityKey(jobId, idx));
                    if (remoteCancelPendingKeysRef.current.delete(pendingKey)) {
                      void cancelToolProjectJobSlot(targetProjectId, jobId, idx);
                    } else {
                      void stopTrackingAndSyncRace(
                        targetProjectId,
                        jobId,
                        idx,
                        vidKey,
                        pendingKey,
                      );
                    }
                  }
                  return bound.rows;
                });
              }
              if (jobs.length > 0) {
                setVideoTotalMap((prev) => ({ ...prev, [vidKey]: jobs.length }));
              }
              setVideoCompletedMap((prev) => ({ ...prev, [vidKey]: 0 }));
            },
            onSlotStatus: (ev) => {
              if (
                !isMountedRef.current ||
                activeProjectIdRef.current !== targetProjectId ||
                vidTokenRef.current[vidKey] !== runToken
              ) {
                return;
              }
              const effectiveJobId = ev.job_id ?? startedJobId;
              if (!effectiveJobId) return;
              setSlotRows((prev) =>
                applySlotStatusToRows(
                  prev,
                  effectiveJobId,
                  ev.index,
                  {
                    m4aJobId: ev.m4a_job_id,
                    status: ev.status,
                    error: ev.error,
                  },
                  locallyCancelledSlotKeysRef.current,
                ),
              );
            },
            onResult: (item) => {
              if (
                !isMountedRef.current ||
                activeProjectIdRef.current !== targetProjectId ||
                vidTokenRef.current[vidKey] !== runToken
              ) {
                return;
              }
              if (
                startedJobId &&
                locallyCancelledSlotKeysRef.current.has(slotIdentityKey(startedJobId, item.index))
              ) {
                return;
              }
              syncProjectCursor(item.updated_at, item.state_revision);
              setVideoCompletedMap((prev) => ({
                ...prev,
                [vidKey]: (prev[vidKey] ?? 0) + 1,
              }));
              const nowIso = new Date().toISOString();
              const newlyArrived: CinemaFlowMediaRef[] = [];
              for (const p of item.file_paths) {
                if (seenPaths.has(p)) continue;
                seenPaths.add(p);
                if (isDeletedForNode(vidKey, p)) continue;
                const ref: CinemaFlowMediaRef = {
                  id: newUuid(),
                  file_path: p,
                  muse_recipient: item.recipient || undefined,
                  muse_name: item.muse_name || undefined,
                  created_at: nowIso,
                };
                streamedRefs.push(ref);
                newlyArrived.push(ref);
                batchSlotByPath.set(p, item.index);
              }
              if (startedJobId) {
                setSlotRows((prev) =>
                  applySlotResultToRows(
                    prev,
                    startedJobId!,
                    item.index,
                    newlyArrived[0] ?? null,
                    locallyCancelledSlotKeysRef.current,
                  ),
                );
              }
              if (newlyArrived.length === 0) return;

              setScenes((prev) =>
                prev.map((s, idx) => {
                  if (idx !== sceneIdx) return s;
                  // User already committed a milestone early — never overwrite file_path
                  if (s.video.file_path) return s;
                  const first = newlyArrived[0]!;
                  const nextVideo =
                    count === 1
                      ? {
                          ...s.video,
                          file_path: first.file_path,
                          muse_recipient: first.muse_recipient,
                          muse_name: first.muse_name,
                          candidates: [],
                          lastRenderDuration: duration,
                          error: null,
                        }
                      : {
                          ...s.video,
                          candidates: mergeRefsInBatchSlotOrder(
                            s.video.candidates ?? [],
                            newlyArrived,
                            batchSlotByPath,
                          ),
                          error: null,
                        };
                  return { ...s, video: nextVideo };
                }),
              );
            },
            onDone: (meta) => {
              if (
                !isMountedRef.current ||
                activeProjectIdRef.current !== targetProjectId ||
                vidTokenRef.current[vidKey] !== runToken
              ) {
                return;
              }
              syncProjectCursor(meta.updated_at, meta.state_revision);
            },
          },
        );
      } catch (err) {
        res = {
          items: [],
          file_paths: [],
          error: err instanceof Error ? err.message : tNow("api.failed"),
        };
      }

      if (vidAbortRef.current[vidKey] === ctrl) {
        delete vidAbortRef.current[vidKey];
      }
      const finishedJobId = res.job_id ?? startedJobId;
      if (finishedJobId) {
        sseOwnedJobIdsRef.current.delete(finishedJobId);
      }
      if (
        !isMountedRef.current ||
        activeProjectIdRef.current !== targetProjectId ||
        vidTokenRef.current[vidKey] !== runToken
      ) {
        return null;
      }
      if (!finishedJobId && res.error && res.items.length === 0) {
        setSlotRows((prev) =>
          prev.filter((r) => !(r.nodeKey === vidKey && r.runToken === runToken)),
        );
        if (scene.video.file_path) unmarkDeletedForNode(vidKey, scene.video.file_path);
        for (const candidate of scene.video.candidates ?? []) {
          deletedCandidateIdsRef.current.delete(candidate.id);
          unmarkDeletedForNode(vidKey, candidate.file_path);
        }
        const restored = scenesRef.current.map((current, idx) => idx !== sceneIdx ? current : {
          ...current,
          video: {
            ...current.video, file_path: scene.video.file_path, candidates: scene.video.candidates,
            muse_recipient: scene.video.muse_recipient, muse_name: scene.video.muse_name,
            isRendering: false, error: res.error,
          },
        });
        scenesRef.current = restored;
        setScenes(restored);
        toast(res.error);
        return null;
      }
      syncProjectCursor(res.updated_at, res.state_revision);
      if (res.stream_incomplete && finishedJobId && !ctrl.signal.aborted) {
        vidJobIdRef.current[vidKey] = finishedJobId;
        trackedJobIdsRef.current.add(finishedJobId);
        syncTrackedJobs();
        return null;
      }
      if (finishedJobId) {
        processedTerminalJobIdsRef.current.add(finishedJobId);
        if (vidJobIdRef.current[vidKey] === finishedJobId) {
          delete vidJobIdRef.current[vidKey];
        }
        setSlotRows((prev) =>
          prev.filter((r) => r.jobId !== finishedJobId || r.status === "needs_review"),
        );
      } else {
        setSlotRows((prev) =>
          prev.filter((r) => !(r.nodeKey === vidKey && r.runToken === runToken)),
        );
      }
      setVideoTotalMap((prev) => {
        if (!(vidKey in prev)) return prev;
        const next = { ...prev };
        delete next[vidKey];
        return next;
      });
      setVideoCompletedMap((prev) => {
        if (!(vidKey in prev)) return prev;
        const next = { ...prev };
        delete next[vidKey];
        return next;
      });

      // Reconcile any items returned via non-streaming JSON fallback
      const nowIso = new Date().toISOString();
      const fallbackRefs: CinemaFlowMediaRef[] = [];
      for (const item of res.items) {
        if (seenPaths.has(item.file_path)) continue;
        seenPaths.add(item.file_path);
        const ref: CinemaFlowMediaRef = {
          id: newUuid(),
          file_path: item.file_path,
          muse_recipient: item.muse_recipient ?? res.muse_recipient,
          muse_name: item.muse_name ?? res.muse_name,
          created_at: nowIso,
        };
        streamedRefs.push(ref);
        fallbackRefs.push(ref);
      }

      const curVideo = scenesRef.current[sceneIdx]?.video;
      if (curVideo?.file_path) {
        setScenes((prev) =>
          prev.map((s, idx) =>
            idx === sceneIdx
              ? {
                  ...s,
                  video: {
                    ...s.video,
                    isRendering: false,
                    error: null,
                    lastRenderDuration: duration,
                  },
                }
              : s,
          ),
        );
        return curVideo.file_path;
      }

      const survivingRefs = streamedRefs.filter(
        (ref) =>
          !deletedCandidateIdsRef.current.has(ref.id) &&
          !isDeletedForNode(vidKey, ref.file_path),
      );
      const survivingFallback = fallbackRefs.filter(
        (ref) =>
          !deletedCandidateIdsRef.current.has(ref.id) &&
          !isDeletedForNode(vidKey, ref.file_path),
      );

      if (res.notes && survivingRefs.length > 0) {
        toast(res.notes);
      }

      const preExistingVidCands = (curVideo?.candidates ?? []).filter(
        (c) =>
          !deletedCandidateIdsRef.current.has(c.id) &&
          !isDeletedForNode(vidKey, c.file_path),
      );
      if (survivingRefs.length === 0 && preExistingVidCands.length === 0) {
        const errMsg =
          streamedRefs.length === 0
            ? res.error || res.notes || tNow("api.failed")
            : res.error || res.notes || null;
        setScenes((prev) =>
          prev.map((s, idx) =>
            idx === sceneIdx
              ? {
                  ...s,
                  video: {
                    ...s.video,
                    candidates: [],
                    isRendering: false,
                    error: s.video.file_path ? null : errMsg,
                  },
                }
              : s,
          ),
        );
        return null;
      }

      setScenes((prev) =>
        prev.map((s, idx) => {
          if (idx !== sceneIdx) return s;
          if (s.video.file_path) {
            return {
              ...s,
              video: { ...s.video, isRendering: false, error: null, lastRenderDuration: duration },
            };
          }
          const baseCands = s.video.candidates ?? [];
          const combined = (
            survivingFallback.length > 0 ? [...baseCands, ...survivingFallback] : baseCands
          ).filter(
            (c) =>
              !deletedCandidateIdsRef.current.has(c.id) &&
              !isDeletedForNode(vidKey, c.file_path),
          );
          if (combined.length === 0) {
            return {
              ...s,
              video: {
                ...s.video,
                file_path: null,
                candidates: [],
                isRendering: false,
                error: streamedRefs.length === 0 ? res.error || res.notes || null : null,
              },
            };
          }
          if (combined.length === 1 && (count === 1 || streamedRefs.length <= 1)) {
            const sole = combined[0]!;
            return {
              ...s,
              video: {
                ...s.video,
                file_path: sole.file_path,
                muse_recipient: sole.muse_recipient ?? res.muse_recipient,
                muse_name: sole.muse_name ?? res.muse_name,
                candidates: [],
                isRendering: false,
                error: null,
                lastRenderDuration: duration,
              },
            };
          }
          return {
            ...s,
            video: {
              ...s.video,
              file_path: null,
              candidates: combined,
              isRendering: false,
              error: null,
              lastRenderDuration: duration,
            },
          };
        }),
      );

      return survivingRefs.length === 1 ? survivingRefs[0]!.file_path : null;
    },
    [
      cancelNodeJob,
      defaultVideoDuration,
      getVideoDependencyStatus,
      productionUnavailable,
      project.id,
      saveSnapshotNow,
      syncProjectCursor,
      syncTrackedJobs,
    ],
  );

  const handleSelectVideoCandidate = (
    sceneIdx: number,
    candidate: CinemaFlowMediaRef,
    uploadedSceneId?: string,
  ) => {
    const vidKey = `video_${sceneIdx}`;
    const wasRendering = Boolean(
      scenesRef.current[sceneIdx]?.video.isRendering ||
        vidJobIdRef.current[vidKey] ||
        vidAbortRef.current[vidKey],
    );
    vidTokenRef.current[vidKey] = (vidTokenRef.current[vidKey] ?? 0) + 1;
    vidAbortRef.current[vidKey]?.abort();
    delete vidAbortRef.current[vidKey];
    const cancelled = cancelNodeJob("video", vidKey);

    setScenes((prev) =>
      prev.map((s, idx) =>
        (uploadedSceneId === undefined ? idx === sceneIdx : s.plan.id === uploadedSceneId)
          ? {
              ...s,
              video: {
                ...s.video,
                file_path: candidate.file_path,
                muse_recipient: candidate.muse_recipient,
                muse_name: candidate.muse_name,
                candidates: [],
                isRendering: false,
                error: null,
                ...(uploadedSceneId !== undefined ? { lastRenderDuration: undefined } : {}),
              },
            }
          : s,
      ),
    );
    if (uploadedSceneId === undefined) setCandidateModal(null);
    if (wasRendering || cancelled) {
      toast(t("cf.earlyApprovedToast"));
    }
  };

  const handleVideoFileChange = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    const target = videoUploadTargetRef.current;
    event.target.value = "";
    videoUploadTargetRef.current = null;
    if (!file || !target || activeProjectIdRef.current !== target.projectId) return;

    if (!/\.(mp4|webm|mov)$/i.test(file.name)) {
      toast(t("cf.videoUploadFormat"));
      return;
    }

    const uploadKey = JSON.stringify([target.projectId, target.sceneId]);
    const sceneIdx = scenesRef.current.findIndex((scene) => scene.plan.id === target.sceneId);
    const scene = scenesRef.current[sceneIdx];
    if (!scene || scene.video.isRendering || isBatchRendering || videoUploadsRef.current.has(uploadKey)) return;

    const vidKey = `video_${sceneIdx}`;
    const token = vidTokenRef.current[vidKey];
    videoUploadsRef.current.add(uploadKey);
    setVideoUploads(new Set(videoUploadsRef.current));
    try {
      const uploaded = await uploadGatewayFile({
        recipient: "owner",
        threadId: target.projectId,
        file,
      });
      if (!isMountedRef.current || activeProjectIdRef.current !== target.projectId) return;
      const currentIdx = scenesRef.current.findIndex((item) => item.plan.id === target.sceneId);
      const current = scenesRef.current[currentIdx];
      if (!current || vidTokenRef.current[vidKey] !== token ||
          current.video.isRendering || current.video.file_path !== scene.video.file_path) return;

      if (!uploaded.file_path || !uploaded.mime_type?.startsWith("video/")) {
        toast(t("res.uploadErr", { name: file.name, err: uploaded.error || t("cf.videoUploadFormat") }));
        return;
      }

      handleSelectVideoCandidate(currentIdx, {
        id: newUuid(),
        file_path: uploaded.file_path,
        muse_name: t("cf.videoUploadSource"),
        created_at: new Date().toISOString(),
      }, target.sceneId);
    } finally {
      videoUploadsRef.current.delete(uploadKey);
      if (isMountedRef.current) setVideoUploads(new Set(videoUploadsRef.current));
    }
  };

  const handleDeleteVideoCandidate = (sceneIdx: number, candIdx: number) => {
    if (manager?.enabled) return;
    const targetVideo = scenesRef.current[sceneIdx]?.video;
    if (!targetVideo || targetVideo.locked || targetVideo.file_path) return;
    const removed = targetVideo.candidates?.[candIdx];
    if (!removed) return;
    deletedCandidateIdsRef.current.add(removed.id);
    if (removed.file_path) {
      const targetNodeKey = `video_${sceneIdx}`;
      markDeletedForNode(targetNodeKey, removed.file_path);
      setSlotRows((prev) => prev.filter((r) => r.nodeKey !== targetNodeKey || !r.resultRef || r.resultRef.file_path !== removed.file_path));
    }
    const remaining = (targetVideo.candidates ?? []).filter(
      (item, i) => i !== candIdx && (item.id !== removed.id || item.file_path !== removed.file_path),
    );
    const vidKey = `video_${sceneIdx}`;
    const isVideoJobRunning = Boolean(vidJobIdRef.current[vidKey] || vidAbortRef.current[vidKey]);
    if (remaining.length === 0 && !isVideoJobRunning) {
      setVideoTotalMap((prev) => {
        if (!(vidKey in prev)) return prev;
        const next = { ...prev };
        delete next[vidKey];
        return next;
      });
      setVideoCompletedMap((prev) => {
        if (!(vidKey in prev)) return prev;
        const next = { ...prev };
        delete next[vidKey];
        return next;
      });
    }
    setScenes((prev) =>
      prev.map((s, idx) => {
        if (idx !== sceneIdx || s.video.file_path) return s;
        const curRemaining = (s.video.candidates ?? []).filter(
          (item) => item.id !== removed.id || item.file_path !== removed.file_path,
        );
        return {
          ...s,
          video: {
            ...s.video,
            candidates: curRemaining,
            ...(curRemaining.length === 0 && !isVideoJobRunning ? { isRendering: false } : {}),
          },
        };
      }),
    );
    setCandidateModal((current) => {
      if (!current || current.kind !== "video" || current.sceneIndex !== sceneIdx) {
        return current;
      }
      if (current.candidate.id !== removed.id && current.candidateIndex !== candIdx) {
        return current;
      }
      const nextIdx = candidateIndexAfterDeletion(remaining, candIdx);
      const nextCand = remaining[nextIdx];
      return nextCand
        ? { kind: "video", sceneIndex: sceneIdx, candidateIndex: nextIdx, candidate: nextCand }
        : null;
    });
  };

  const handleDeleteVideo = (sceneIdx: number) => {
    const targetVideo = scenesRef.current[sceneIdx]?.video;
    if (targetVideo?.locked) return;
    const vidKey = `video_${sceneIdx}`;
    vidTokenRef.current[vidKey] = (vidTokenRef.current[vidKey] ?? 0) + 1;
    vidAbortRef.current[vidKey]?.abort();
    delete vidAbortRef.current[vidKey];
    cancelNodeJob("video", vidKey);

    if (targetVideo?.file_path) {
      markDeletedForNode(`video_${sceneIdx}`, targetVideo.file_path);
    }
    for (const c of targetVideo?.candidates ?? []) {
      deletedCandidateIdsRef.current.add(c.id);
      if (c.file_path) {
        markDeletedForNode(`video_${sceneIdx}`, c.file_path);
      }
    }

    setScenes((prev) =>
      prev.map((s, idx) =>
        idx === sceneIdx
          ? {
              ...s,
              video: {
                ...s.video,
                file_path: null,
                candidates: [],
                muse_recipient: undefined,
                muse_name: undefined,
                isRendering: false,
                error: null,
              },
            }
          : s,
      ),
    );
    setCandidateModal((cur) =>
      cur?.kind === "video" && cur.sceneIndex === sceneIdx ? null : cur,
    );
  };

  const handleRenderAllVideos = async () => {
    if (productionUnavailable) {
      toast(productionUnavailable);
      return;
    }
    cancelBatchVideoRef.current = false;
    const runId = ++batchRunIdRef.current;
    setIsBatchRendering(true);
    const completedVideos = new Map<number, string>();
    for (let i = 0; i < scenesRef.current.length; i++) {
      const p = resolveVideoSelectedPath(scenesRef.current[i]?.video);
      if (p) completedVideos.set(i, p);
    }
    try {
      let madeProgress = true;
      while (
        madeProgress &&
        !cancelBatchVideoRef.current &&
        batchRunIdRef.current === runId
      ) {
        madeProgress = false;
        for (let i = 0; i < scenesRef.current.length; i++) {
          if (cancelBatchVideoRef.current || batchRunIdRef.current !== runId) break;
          const sc = scenesRef.current[i];
          if (
            !sc ||
            completedVideos.has(i) ||
            resolveVideoSelectedPath(sc.video) ||
            sc.video.isRendering ||
            (sc.video.candidates?.length ?? 0) > 0
          ) {
            continue;
          }
          const vidStatus = getVideoDependencyStatus(
            i,
            scenesRef.current,
            videoEdgesRef.current,
            completedVideos,
          );
          if (!vidStatus.canRender) continue;
          const renderedPath = await handleRenderVideo(i, completedVideos);
          if (cancelBatchVideoRef.current || batchRunIdRef.current !== runId) break;
          const resolved = renderedPath ?? resolveVideoSelectedPath(scenesRef.current[i]?.video);
          if (resolved) {
            completedVideos.set(i, resolved);
            madeProgress = true;
            await new Promise((r) => setTimeout(r, 60));
          }
        }
      }
    } finally {
      if (batchRunIdRef.current === runId) {
        setIsBatchRendering(false);
      }
    }
  };

  // JSON Import / Export
  const handleImportJsonFile = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    const importProjectId = project.id;
    const reader = new FileReader();
    reader.onload = () => {
      void (async () => {
        try {
          const document = JSON.parse(String(reader.result ?? ""));
          if (
            document?.format === "cinemaflow-canvas-v2" ||
            document?.format === "cinemaflow-canvas-v1"
          ) {
            const state =
              document.format === "cinemaflow-canvas-v2"
                ? parseCanvasImportV2(document, importProjectId, isIngredients)
                : document.canvas;
            if (
              !state ||
              !Array.isArray(state.scenes) ||
              !state.scenes.every(
                (scene: unknown) =>
                  scene &&
                  typeof scene === "object" &&
                  "plan" in scene &&
                  "startFrame" in scene &&
                  "endFrame" in scene &&
                  "video" in scene,
              )
            ) {
              throw new Error("Invalid CinemaFlow canvas backup");
            }
            if (
              !isMountedRef.current ||
              activeProjectIdRef.current !== importProjectId ||
              managerRunning ||
              isAutoGenerating ||
              isBatchRendering
            ) {
              throw new Error("Stop production before importing a canvas backup");
            }
            const next = hydrateState(state, isIngredients);
            const snapshot = buildPersistableSnapshot(next);
            const saved = await saveSnapshotNow(snapshot, JSON.stringify(snapshot));
            if (!isMountedRef.current || activeProjectIdRef.current !== importProjectId) return;
            if (!saved.project) throw new Error(saved.error || tNow("api.failed"));
            const restored = hydrateState(saved.project.state, isIngredients);
            setTopicInput(restored.topicInput);
            setSceneCount(restored.sceneCount);
            setAspectRatio(restored.aspectRatio);
            setGenCountPerNode(restored.genCountPerNode);
            setVideoAspectRatio(restored.videoAspectRatio ?? "9:16");
            setVideoGenCountPerNode(restored.videoGenCountPerNode ?? 1);
            setDefaultVideoDuration(restored.defaultVideoDuration);
            setAutoSequential(restored.autoSequential);
            setAutoReuseImages(restored.autoReuseImages);
            setDeskQualityTier(restored.deskQualityTier);
            setDeskQaMode(restored.deskQaMode);
            setCharacters(restored.characters ?? []);
            setCharacterEdges(restored.characterEdges ?? []);
            setStoryboard(restored.storyboard);
            scenesRef.current = restored.scenes;
            setScenes(restored.scenes);
            setNodePositions(restored.nodePositions);
            setImageEdges(restored.imageEdges ?? []);
            setVideoEdges(restored.videoEdges ?? []);
            setReleaseNode(restored.release ?? null);
            setTimelinePreviewNode(restored.timelinePreview ?? null);
            setPreviewMedia(null);
            setCandidateModal(null);
            setPendingConnectFrom(null);
            setConnecting(null);
            window.setTimeout(() => fitView(), 120);
            setJsonStatus({ type: "ok", text: `Imported ${next.scenes.length} scenes with resource paths.` });
            return;
          }
          const parsed: unknown = document;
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
                  item.imagePrompt ??
                  item.image_prompt ??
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
          await applyStoryboardPlans({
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
      })();
    };
    reader.readAsText(file);
  };

  const handleExportJson = () => {
    if (scenes.length === 0 && characters.every((c) => c.images.length === 0) && assets.length === 0) {
      setJsonStatus({ type: "err", text: "No scenes to export yet." });
      return;
    }
    const rawState = (project.state ?? {}) as Record<string, unknown>;
    const payload = buildCanvasExportPayload({
      projectId: project.id,
      projectName: project.name,
      toolId: project.tool_id,
      isIngredients,
      snapshot: persistableSnapshot,
      extraSettings: {
        ...(typeof rawState.managerTimeoutSeconds === "number"
          ? { managerTimeoutSeconds: rawState.managerTimeoutSeconds }
          : {}),
        ...(typeof rawState.qaPassScore === "number" ? { qaPassScore: rawState.qaPassScore } : {}),
        ...(typeof rawState.maxQaFails === "number" ? { maxQaFails: rawState.maxQaFails } : {}),
        ...(typeof rawState.imageQaFailsBeforeFallback === "number"
          ? { imageQaFailsBeforeFallback: rawState.imageQaFailsBeforeFallback }
          : {}),
      },
    });
    triggerJsonDownload(payload, `${project.name.replace(/[^a-zA-Z0-9_-]+/g, "_")}_canvas.json`);
    setJsonStatus({ type: "ok", text: `Exported ${scenes.length} scenes.` });
  };

  const getFallbackNodePos = useCallback((nodeKey: string): CinemaFlowNodePosition => {
    const a = computeLayoutAnchors(scenesRef.current.length || 1, isIngredients);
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
  }, [isIngredients]);

  const getNodePos = useCallback(
    (nodeKey: string): CinemaFlowNodePosition =>
      nodePositions[nodeKey] ?? getFallbackNodePos(nodeKey),
    [getFallbackNodePos, nodePositions],
  );

  const getPortWorldPos = useCallback(
    (nodeKey: string, side: "in" | "out", targetKey?: string): CinemaFlowNodePosition => {
      const pos = getNodePos(nodeKey);
      if (side === "in" && nodeKey === "root") {
        return getTopPortWorldPos(pos, ROOT_WIDTH);
      }
      if (side === "out" && nodeKey === "root") {
        return getBottomPortWorldPos(pos, ROOT_WIDTH, rootMeasuredHeight);
      }
      if (side === "in" && isBranchNodeKey(nodeKey)) {
        return {
          x: pos.x + Math.round(CARD_WIDTH / 2),
          y: pos.y,
        };
      }
      if (side === "out" && (isCharacterNodeKey(nodeKey) || isAssetNodeKey(nodeKey))) {
        const fallbackH = isAssetNodeKey(nodeKey) ? 276 : ROOT_HEIGHT;
        const measuredH = containerRef.current
          ? measureCanvasNodeSizes(containerRef.current)[nodeKey]?.height
          : undefined;
        const h = measuredH && measuredH > 80 ? measuredH : fallbackH;
        return {
          x: pos.x + Math.round(CARD_WIDTH / 2),
          y: pos.y + h,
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
          x: pos.x + Math.round((timelinePreviewNode?.width ?? TIMELINE_CARD_WIDTH) / 2),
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
    [getNodePos, rootMeasuredHeight],
  );

  const tryAddEdge = useCallback(
    (fromKey: string, toKey: string, outSide?: "right" | "bottom") => {
      if (fromKey === toKey) {
        toast(tNow("cf.edgeIncompatible"));
        return;
      }
      if (isCharacterNodeKey(fromKey)) {
        const normalizedFrom = normalizeCharacterNodeKey(fromKey);
        if (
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
        return;
      }
      const isAssetSource = isAssetNodeKey(fromKey);
      const assetToFrame = isAssetSource && isFrameNodeKey(toKey);
      const assetToVideo = isAssetSource && isVideoNodeKey(toKey);
      const assetToRoot = isAssetSource && toKey === "root";
      const assetToBranch = isAssetSource && isBranchNodeKey(toKey);
      const videoToRelease = isVideoNodeKey(fromKey) && isReleaseNodeKey(toKey);
      const videoToTimeline = isVideoNodeKey(fromKey) && isTimelineNodeKey(toKey);
      const isDeliveryTarget = videoToRelease || videoToTimeline;
      if (outSide === "right" && isDeliveryTarget) {
        toast(tNow("cf.edgeIncompatible"));
        return;
      }
      if (outSide === "bottom" && !isDeliveryTarget && !isAssetSource) {
        toast(tNow("cf.edgeIncompatible"));
        return;
      }
      const bothFrame = (isFrameNodeKey(fromKey) && isFrameNodeKey(toKey)) || assetToFrame || assetToRoot || assetToBranch;
      const bothVideo =
        (isVideoNodeKey(fromKey) && isVideoNodeKey(toKey)) || assetToVideo || isDeliveryTarget;
    if (!bothFrame && !bothVideo) {
      toast(tNow("cf.edgeIncompatible"));
      return;
    }
    if (bothFrame) {
      const current = imageEdgesRef.current;
      if (current.some((e) => e.from === fromKey && e.to === toKey)) {
        toast(tNow("cf.edgeAlreadyExists"));
        return;
      }
      if (canReach(toKey, fromKey, current)) {
        toast(tNow("cf.edgeCycle"));
        return;
      }
      setImageEdges((prev) => [...prev, { id: newUuid(), from: fromKey, to: toKey }]);
    } else {
      const current = videoEdgesRef.current;
      if (current.some((e) => e.from === fromKey && e.to === toKey)) {
        toast(tNow("cf.edgeAlreadyExists"));
        return;
      }
      if (canReach(toKey, fromKey, current)) {
        toast(tNow("cf.edgeCycle"));
        return;
      }
      const incomingCount = current.filter((e) => e.to === toKey).length + 1;
      const scopedCharCount = resolveCharacterRefPathsForTarget(
        charactersRef.current,
        characterEdgesRef.current,
        toKey,
        assetsRef.current,
      ).length;
      if (
        !videoToRelease &&
        !videoToTimeline &&
        incomingCount + scopedCharCount + (isIngredients ? 1 : 2) > MAX_VIDEO_REF_PATHS
      ) {
        toast(tNow("cf.edgeMaxRefsWarn", { max: MAX_VIDEO_REF_PATHS }));
      }
      setVideoEdges((prev) => [...prev, { id: newUuid(), from: fromKey, to: toKey }]);
    }
  }, [isIngredients]);

  const handleDeleteEdge = useCallback((kind: "frame" | "video" | "character", edgeId: string) => {
    if (kind === "character") {
      setCharacterEdges((prev) => prev.filter((e) => e.id !== edgeId));
    } else if (kind === "frame") {
      setImageEdges((prev) => prev.filter((e) => e.id !== edgeId));
    } else {
      setVideoEdges((prev) => prev.filter((e) => e.id !== edgeId));
    }
  }, []);

  const handleOutputPortMouseDown = (
    e: ReactMouseEvent<HTMLButtonElement>,
    nodeKey: string,
    outSide: "right" | "bottom" = "right",
  ) => {
    e.stopPropagation();
    e.preventDefault();
    const startPos = getPortWorldPos(
      nodeKey,
      "out",
      outSide === "bottom" ? TIMELINE_NODE_KEY : undefined,
    );
    setConnecting({
      fromKey: nodeKey,
      kind: isCharacterNodeKey(nodeKey) ? "character" : isVideoNodeKey(nodeKey) ? "video" : "frame",
      outSide,
      startX: startPos.x,
      startY: startPos.y,
      curX: startPos.x,
      curY: startPos.y,
      startClientX: e.clientX,
      startClientY: e.clientY,
    });
  };

  const handleInputPortClick = (e: ReactMouseEvent<HTMLButtonElement>, nodeKey: string) => {
    e.stopPropagation();
    if (!pendingConnectFrom) return;
    tryAddEdge(pendingConnectFrom, nodeKey, pendingConnectOutSide);
    setPendingConnectFrom(null);
  };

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

  const candidateApprovedManaged = Boolean(
    candidateModal &&
      manager?.enabled &&
      (candidateModal.kind === "video"
        ? scenes[candidateModal.sceneIndex]?.video.file_path
        : !(isIngredients && candidateModal.frameType === "start") &&
          scenes[candidateModal.sceneIndex]?.[
            candidateModal.frameType === "start" ? "startFrame" : "endFrame"
          ].selected),
  );
  const canApproveCandidate =
    Boolean(candidateModal) &&
    !candidateApprovalBusy &&
    !llmImageBusy &&
    !candidateApprovedManaged;
  const isCandidateTargetLocked = Boolean(
    candidateModal &&
      (candidateModal.kind === "video"
        ? scenes[candidateModal.sceneIndex]?.video?.locked
        : scenes[candidateModal.sceneIndex]?.[
            candidateModal.frameType === "start" ? "startFrame" : "endFrame"
          ]?.locked),
  );
  const canDeleteCandidate =
    Boolean(candidateModal) &&
    !isCandidateTargetLocked &&
    !candidateApprovalBusy &&
    !llmImageBusy &&
    !candidateApprovedManaged &&
    (candidateModal?.kind === "video" ? !manager?.enabled : !managerRunning);

  const handleApproveCurrentCandidate = () => {
    if (!candidateModal || !canApproveCandidate) return;
    if (manager?.enabled) {
      void approveManagedCandidate(candidateModal);
    } else if (candidateModal.kind === "video") {
      handleSelectVideoCandidate(candidateModal.sceneIndex, candidateModal.candidate);
    } else {
      handleSelectCandidate(
        candidateModal.sceneIndex,
        candidateModal.frameType,
        candidateModal.candidate,
      );
    }
  };

  const handleDeleteCurrentCandidate = () => {
    if (!candidateModal || !canDeleteCandidate) return;
    if (candidateModal.kind === "video") {
      handleDeleteVideoCandidate(candidateModal.sceneIndex, candidateModal.candidateIndex);
    } else {
      handleDeleteCandidate(candidateModal);
    }
  };

  const isPreviewTargetLocked = Boolean(
    previewMedia?.nodeKey &&
      (() => {
        const fm = /^(start|end)_(\d+)$/.exec(previewMedia.nodeKey);
        if (fm) {
          const fKey = fm[1] === "start" ? "startFrame" : "endFrame";
          return scenes[Number(fm[2])]?.[fKey]?.locked;
        }
        if (previewMedia.nodeKey.startsWith("video_")) {
          return scenes[Number(previewMedia.nodeKey.slice(6))]?.video?.locked;
        }
        return false;
      })(),
  );
  const canDeletePreviewMedia = Boolean(
    previewMedia &&
      previewMedia.type === "image" &&
      !isPreviewTargetLocked &&
      !managerRunning &&
      !candidateApprovalBusy &&
      !llmImageBusy,
  );

  const toggleFrameLock = useCallback((sceneIdx: number, frameType: "start" | "end") => {
    const fKey = frameType === "start" ? "startFrame" : "endFrame";
    setScenes((prev) =>
      prev.map((s, idx) =>
        idx === sceneIdx
          ? { ...s, [fKey]: { ...s[fKey], locked: !s[fKey].locked } }
          : s,
      ),
    );
  }, []);

  const toggleVideoLock = useCallback((sceneIdx: number) => {
    setScenes((prev) =>
      prev.map((s, idx) =>
        idx === sceneIdx
          ? { ...s, video: { ...s.video, locked: !s.video.locked } }
          : s,
      ),
    );
  }, []);

  useEffect(() => {
    if (!activePreview) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key !== "Delete" || ev.repeat) return;
      const target = ev.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (candidateModal) {
        if (!canDeleteCandidate) return;
        ev.preventDefault();
        handleDeleteCurrentCandidate();
      } else if (previewMedia?.type === "image") {
        if (!canDeletePreviewMedia) return;
        ev.preventDefault();
        handleDeletePreviewMedia();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    activePreview,
    candidateModal,
    canDeleteCandidate,
    previewMedia,
    canDeletePreviewMedia,
  ]);

  const handleDeletePreviewMedia = () => {
    if (!previewMedia || previewMedia.type !== "image" || !canDeletePreviewMedia) return;
    const nk = previewMedia.nodeKey ?? "";
    const targetPath = previewMedia.file_path;

    const assetIdx = parseAssetNodeKey(nk);
    if (assetIdx !== null) {
      const targetAsset = assetsRef.current[assetIdx];
      if (targetAsset) {
        const { nextAsset, removedIds } = removeImageFromAsset(targetAsset, targetPath);
        for (const id of removedIds) deletedCandidateIdsRef.current.add(id);
        if (removedIds.length > 0 || targetAsset.selected?.file_path === targetPath) {
          markDeletedForNode(`asset_${assetIdx}`, targetPath);
          setSlotRows((prev) => prev.filter((r) => r.nodeKey !== `asset_${assetIdx}` || !r.resultRef || r.resultRef.file_path !== targetPath));
          setAssets((prev) => prev.map((a, i) => (i === assetIdx ? nextAsset : a)));
        }
      }
      setPreviewMedia(null);
      return;
    }

    if (isCharacterNodeKey(nk)) {
      const charId = normalizeCharacterNodeKey(nk);
      setCharacters((prev) =>
        prev.map((c) =>
          c.id === charId
            ? { ...c, images: c.images.filter((img) => img.file_path !== targetPath) }
            : c,
        ),
      );
      setPreviewMedia(null);
      return;
    }

    const frameMatch = /^(start|end)_(\d+)$/.exec(nk);
    if (frameMatch) {
      const frameType = frameMatch[1] as "start" | "end";
      const sceneIdx = Number(frameMatch[2]);
      if (isIngredients && frameType === "start") {
        const targetFrame = scenesRef.current[sceneIdx]?.startFrame;
        const currentImgs = resolveIngredientImages(targetFrame);
        const matchIdx = currentImgs.findIndex((img) => img.file_path === targetPath);
        const matched = matchIdx >= 0 ? currentImgs[matchIdx] : { id: "", file_path: targetPath, created_at: "" };
        handleRemoveIngredientImage(sceneIdx, matchIdx, matched);
        const remaining = currentImgs.filter((img) => img.file_path !== targetPath);
        const nextIdx = candidateIndexAfterDeletion(remaining, Math.max(0, matchIdx));
        const nextImg = remaining[nextIdx];
        setPreviewMedia(
          nextImg
            ? {
                ...previewMedia,
                file_path: nextImg.file_path,
                museName: nextImg.muse_name,
              }
            : null,
        );
      } else {
        const targetFrame =
          frameType === "start"
            ? scenesRef.current[sceneIdx]?.startFrame
            : scenesRef.current[sceneIdx]?.endFrame;
        if (targetFrame) {
          const targetNodeKey = `${frameType}_${sceneIdx}`;
          const { nextFrame, removedIds } = removeImageFromFrame(targetFrame, targetPath);
          for (const id of removedIds) deletedCandidateIdsRef.current.add(id);
          markDeletedForNode(targetNodeKey, targetPath);
          setSlotRows((prev) => prev.filter((r) => r.nodeKey !== targetNodeKey || !r.resultRef || r.resultRef.file_path !== targetPath));
          setScenes((prev) =>
            prev.map((s, idx) =>
              idx === sceneIdx
                ? frameType === "start"
                  ? { ...s, startFrame: nextFrame }
                  : { ...s, endFrame: nextFrame }
                : s,
            ),
          );
        }
        setPreviewMedia(null);
      }
    }
  };

  useEffect(() => {
    if (candidateModal && !activePreview) {
      setCandidateModal(null);
    }
  }, [candidateModal, activePreview]);

  useCandidateModalShortcuts({
    open: Boolean(candidateModal && activePreview),
    canApprove: canApproveCandidate,
    canDelete: canDeleteCandidate,
    onApprove: handleApproveCurrentCandidate,
    onDelete: handleDeleteCurrentCandidate,
  });

  // Mouse pan / node drag / port connect / wheel zoom handlers
  const handleMouseDownCanvas = (e: ReactMouseEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;
    if (target.closest("[data-port-out]") || target.closest("[data-port-in]")) {
      return;
    }
    if (pendingConnectFrom) {
      setPendingConnectFrom(null);
    }
    const dragHandle = target.closest("[data-drag-node]") as HTMLElement | null;
    if (dragHandle) {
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
    roundNodePos: true,
    onClearPendingConnect: () => {
      if (pendingConnectFrom) setPendingConnectFrom(null);
    },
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
          : isAssetNodeKey(connecting.fromKey)
            ? (candidateTo === "root" ||
                isBranchNodeKey(candidateTo) ||
                (isIngredients ? parseFrameNodeKey(candidateTo)?.type === "start" : isFrameNodeKey(candidateTo)) ||
                isVideoNodeKey(candidateTo))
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
        tryAddEdge(connecting.fromKey, toKey, connecting.outSide);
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

  // Edge geometry & rendering helpers
  const computeBezierWithMidpoint = (
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    outDir: "right" | "bottom" = "right",
    inDir: "left" | "top" = "left",
  ): { d: string; midX: number; midY: number } =>
    computeDirectionalBezier(x1, y1, x2, y2, outDir, inDir);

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
    const p1 = getBottomPortWorldPos(fromPos, fromW, fromH);
    const p2 = getTopPortWorldPos(toPos, toW);
    const { d } = computeDirectionalBezier(p1.x, p1.y, p2.x, p2.y, "bottom", "top");
    return (
      <FlowGradientEdge
        key={key}
        id={key}
        d={d}
        x1={p1.x}
        y1={p1.y}
        x2={p2.x}
        y2={p2.y}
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
        const inDir = edge.to === "root" || isBranchNodeKey(edge.to) ? "top" : "left";
        const geom = computeBezierWithMidpoint(p1.x, p1.y, p2.x, p2.y, "bottom", inDir);
        const toAssetIdx = parseAssetNodeKey(edge.to);
        const toBranch = parseBranchNodeKey(edge.to);
        const toLabel =
          edge.to === "root"
            ? t("cf.rootTitle")
            : toAssetIdx !== null
              ? assets[toAssetIdx]?.nameVi ?? edge.to
              : toBranch !== null
                ? `${scenes[toBranch.index]?.plan.id ?? `S${String(toBranch.index + 1).padStart(2, "0")}`} Branch`
                : formatNodeLabel(edge.to, scenes, isIngredients);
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

  const editableImageEdgeGeoms = useMemo(
    () =>
      imageEdges
        .filter((edge) =>
          isRenderableImageEdge(edge, {
            assetCount: assets.length,
            sceneCount: scenes.length,
            isIngredients,
          }),
        )
        .map((edge) => {
          const fromAsset = parseAssetNodeKey(edge.from);
          const f = parseFrameNodeKey(edge.from);
          const tNode = parseFrameNodeKey(edge.to);
          const fromPos = getNodePos(edge.from);
          const toPos = getNodePos(edge.to);
          const isDirectDownward =
            Boolean(f) &&
            Math.abs(fromPos.x - toPos.x) < 120 &&
            toPos.y >= fromPos.y + FRAME_HEIGHT - 20;

          let p1: CinemaFlowNodePosition;
          let p2: CinemaFlowNodePosition;
          let geom: { d: string; midX: number; midY: number };

          if (isDirectDownward) {
            p1 = { x: fromPos.x + CARD_WIDTH / 2, y: fromPos.y + FRAME_HEIGHT };
            p2 = { x: toPos.x + CARD_WIDTH / 2, y: toPos.y };
            const dy = Math.max(30, Math.abs(p2.y - p1.y) * 0.5);
            geom = {
              d: `M ${p1.x} ${p1.y} C ${p1.x} ${p1.y + dy}, ${p2.x} ${p2.y - dy}, ${p2.x} ${p2.y}`,
              midX: (p1.x + p2.x) / 2,
              midY: (p1.y + p2.y) / 2,
            };
          } else {
            p1 = getPortWorldPos(edge.from, "out");
            p2 = getPortWorldPos(edge.to, "in");
            const outDir = fromAsset !== null ? "bottom" : "right";
            const inDir = edge.to === "root" || isBranchNodeKey(edge.to) ? "top" : "left";
            geom = computeBezierWithMidpoint(p1.x, p1.y, p2.x, p2.y, outDir, inDir);
          }

          const isSameColStartEnd =
            Boolean(f && tNode && f.index === tNode.index && f.type === "start" && tNode.type === "end");
          return {
            edge,
            ...geom,
            p1,
            p2,
            color: fromAsset !== null ? "#14b8a6" : isSameColStartEnd ? "#a855f7" : "var(--color-ok)",
            arrowId: fromAsset !== null ? "teal" : isSameColStartEnd ? "purple" : "ok",
            fromLabel:
              fromAsset !== null
                ? assets[fromAsset]?.nameVi ?? edge.from
                : formatNodeLabel(edge.from, scenes, isIngredients),
            toLabel: formatNodeLabel(edge.to, scenes, isIngredients),
          };
        }),
    [assets, getNodePos, getPortWorldPos, imageEdges, isIngredients, scenes],
  );

  const editableVideoEdgeGeoms = useMemo(
    () =>
      videoEdges
        .filter((edge) =>
          isRenderableVideoEdge(edge, {
            assetCount: assets.length,
            sceneCount: scenes.length,
            hasReleaseNode: Boolean(releaseNode),
            hasTimelineNode: Boolean(timelinePreviewNode),
          }),
        )
        .map((edge) => {
          const fromAsset = parseAssetNodeKey(edge.from);
          const isTimeline = isTimelineNodeKey(edge.to);
          const isRelease = isReleaseNodeKey(edge.to);
          const isDelivery = isTimeline || isRelease;
          const p1 = getPortWorldPos(edge.from, "out", edge.to);
          const p2 = getPortWorldPos(edge.to, "in");
          const outDir = fromAsset !== null || isDelivery ? "bottom" : "right";
          const inDir = isDelivery ? "top" : "left";
          const geom = computeBezierWithMidpoint(p1.x, p1.y, p2.x, p2.y, outDir, inDir);
          return {
            edge,
            ...geom,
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
            fromLabel:
              fromAsset !== null
                ? assets[fromAsset]?.nameVi ?? edge.from
                : formatNodeLabel(edge.from, scenes, isIngredients),
            toLabel: formatNodeLabel(edge.to, scenes, isIngredients),
          };
        }),
    [assets, getPortWorldPos, isIngredients, releaseNode, scenes, timelinePreviewNode, videoEdges],
  );

  const canBatchRenderAnyVideo = useMemo(
    () =>
      videoMuses.length > 0 &&
      scenes.some((sc, idx) => {
        if (
          resolveVideoSelectedPath(sc.video) ||
          sc.video.isRendering ||
          (sc.video.candidates?.length ?? 0) > 0
        ) {
          return false;
        }
        return getVideoDependencyStatus(idx, scenes, videoEdges).canRender;
      }),
    [getVideoDependencyStatus, scenes, videoEdges, videoMuses.length],
  );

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
        multiple={isIngredients}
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
        onAddTimeline={timelinePreviewNode ? undefined : handleAddTimelinePreviewNode}
        onAddRelease={releaseNode ? undefined : handleAddReleaseNode}
        doneAction={<ProjectDoneButton project={project} onUpdated={props.onProjectUpdated} />}
        agentName={isDesk
          ? formatDeskOperator(project)
          : selectedController?.name ?? (assignedOpenai ? `${assignedOpenai.name} (${assignedOpenai.model})` : t("studio.missingAgent"))}
        isDesk={isDesk}
        deskProductionStatus={props.deskControls?.status}
        deskQualityTier={deskQualityTier}
        imageWorkers={imageMuses.length}
        videoWorkers={videoMuses.length}
        onEditAgents={onEditAgents}
        onShowRules={() => setShowKnowledgeModal(true)}
        onShowGuide={() => setShowGuideModal(true)}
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
        onMouseLeave={() => handleMouseUpCanvas()}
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
          onAutoArrange={handleAutoArrange}
          stats={scenes.length > 0 && (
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
        />
        <div
          className="cf-world"
          style={{
            transform: `translate(${transform.x}px, ${transform.y}px) scale(${transform.zoom})`,
          }}
        >
          {/* SVG Edges */}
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
                { id: "teal", color: "#14b8a6" },
                { id: "pink", color: "#ec4899" },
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

            {/* Editable Character Reference Edges */}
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

            {/* Scene Structural Column Edges (Root -> Branch -> Start; End/Start -> Video) */}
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
                    rootMeasuredHeight,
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
                    isIngredients ? startPos : endPos,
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

            {/* Editable Image Reference Edges */}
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

            {/* Editable Video Reference Edges */}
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

            {/* Live Drag-Preview Connection Curve */}
            {connecting && (
              <FlowGradientEdge
                id="live-connecting"
                d={
                  computeBezierWithMidpoint(
                    connecting.startX,
                    connecting.startY,
                    connecting.curX,
                    connecting.curY,
                    connecting.outSide,
                    connecting.outSide === "bottom" && connecting.kind === "video" ? "top" : "left",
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

          {/* Interactive Delete Edge Buttons (HTML overlay in .cf-world) */}
          {editableCharacterEdgeGeoms.map(({ edge, midX, midY, fromLabel, toLabel }) => (
            <button
              key={`del-char-${edge.id}`}
              type="button"
              className="cf-edge-del-btn char nodrag"
              style={{ left: midX, top: midY }}
              onMouseDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                handleDeleteEdge("character", edge.id);
              }}
              aria-label={t("cf.deleteEdgeAria", { from: fromLabel, to: toLabel })}
              title={t("cf.deleteEdgeAria", { from: fromLabel, to: toLabel })}
            >
              <XIcon size={10} />
            </button>
          ))}
          {editableImageEdgeGeoms.map(({ edge, midX, midY, arrowId, fromLabel, toLabel }) => (
            <button
              key={`del-img-${edge.id}`}
              type="button"
              className={`cf-edge-del-btn${arrowId === "purple" ? " video" : ""} nodrag`}
              style={{ left: midX, top: midY }}
              onMouseDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                handleDeleteEdge("frame", edge.id);
              }}
              aria-label={t("cf.deleteEdgeAria", { from: fromLabel, to: toLabel })}
              title={t("cf.deleteEdgeAria", { from: fromLabel, to: toLabel })}
            >
              <XIcon size={10} />
            </button>
          ))}

          {editableVideoEdgeGeoms.map(({ edge, midX, midY, fromLabel, toLabel }) => (
            <button
              key={`del-vid-${edge.id}`}
              type="button"
              className="cf-edge-del-btn video nodrag"
              style={{ left: midX, top: midY }}
              onMouseDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                handleDeleteEdge("video", edge.id);
              }}
              aria-label={t("cf.deleteEdgeAria", { from: fromLabel, to: toLabel })}
              title={t("cf.deleteEdgeAria", { from: fromLabel, to: toLabel })}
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
                (connecting && connecting.outSide === "bottom") ||
                  (pendingConnectFrom &&
                    isVideoNodeKey(pendingConnectFrom) &&
                    pendingConnectOutSide === "bottom"),
              )}
              isPortHovered={hoveredInPort === RELEASE_NODE_KEY}
              isDownloadingZip={isDownloadingReleaseZip}
              isRefreshing={isRefreshingDeliveryNodes}
              refreshError={deliveryRefreshError}
              onInputPortClick={(e) => handleInputPortClick(e, RELEASE_NODE_KEY)}
              onConnectAllVideos={handleConnectAllVideosToRelease}
              onDownloadZip={() => void handleDownloadReleaseZip()}
              onTransferToCalendar={() => setShowCalendarModal(true)}
              onRefresh={() => void handleRefreshDeliveryNodes()}
              onDelete={handleDeleteReleaseNode}
            />
          )}

          {timelinePreviewNode && (
            <TimelinePreviewNodeCard
              projectId={project.id}
              position={getNodePos(TIMELINE_NODE_KEY)}
              width={timelinePreviewNode.width ?? TIMELINE_CARD_WIDTH}
              zoom={transform.zoom}
              portInYOffset={PORT_IN_Y_OFFSET}
              scenes={scenes}
              videoEdges={videoEdges}
              isPortCompatible={Boolean(
                (connecting && connecting.outSide === "bottom") ||
                  (pendingConnectFrom &&
                    isVideoNodeKey(pendingConnectFrom) &&
                    pendingConnectOutSide === "bottom"),
              )}
              isPortHovered={hoveredInPort === TIMELINE_NODE_KEY}
              isRefreshing={isRefreshingDeliveryNodes}
              refreshError={deliveryRefreshError}
              refreshSignal={timelineRefreshSignal}
              onInputPortClick={(e) => handleInputPortClick(e, TIMELINE_NODE_KEY)}
              onConnectAllVideos={handleConnectAllVideosToTimeline}
              onRefresh={() => void handleRefreshDeliveryNodes()}
              onDelete={handleDeleteTimelinePreviewNode}
              onResizeWidth={(nextWidth) =>
                setTimelinePreviewNode((prev) =>
                  prev ? { ...prev, width: nextWidth } : { createdAt: Date.now(), width: nextWidth },
                )
              }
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
                <button
                  type="button"
                  className={`cf-port cf-port-out-bottom cf-port-char${isOutActive ? " active" : ""}`}
                  data-port-out={char.id}
                  onMouseDown={(e) => handleOutputPortMouseDown(e, char.id, "bottom")}
                  title={t("cf.charPortOutTitle")}
                  aria-label={t("cf.charPortOutTitle")}
                />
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
                    {!managerRunning && (
                      <button
                        type="button"
                        className="btn-ghost btn-sm"
                        onClick={(e) => {
                          e.stopPropagation();
                          handleDeleteCharacter(char.id);
                        }}
                        title={t("cf.deleteCharacterTitle")}
                        aria-label={t("cf.deleteCharacterTitle")}
                      >
                        ✕
                      </button>
                    )}
                  </div>
                </div>

                <div className="cf-node-body nodrag">
                  <p className="cf-node-hint">{t("cf.charDesc")}</p>

                  <div className="cf-char-gallery nowheel">
                    {char.images.length === 0 ? (
                      <div className="cf-char-empty">
                        <ImageIcon size={22} />
                        <span>{t("cf.charEmpty")}</span>
                      </div>
                    ) : (
                      <CanvasCandidateGrid
                        items={char.images}
                        renderItem={(img, idx) => (
                          <div key={img.id} className="cf-char-tile">
                            <ResourceThumbImage
                              path={img.file_path}
                              alt={`${char.nameVi} ${idx + 1}`}
                            />
                            <span className="cf-char-tag">NV #{idx + 1}</span>
                            <div className="cf-char-tile-actions">
                              <button
                                type="button"
                                onClick={() =>
                                  setPreviewMedia({
                                    file_path: img.file_path,
                                    type: "image",
                                    nodeKey: char.id,
                                    title: `${char.nameVi} #${idx + 1}`,
                                  })
                                }
                                title="Preview"
                                aria-label="Preview"
                              >
                                <EyeIcon size={12} />
                              </button>
                              <button
                                type="button"
                                onClick={() =>
                                  setCharacters((prev) =>
                                    prev.map((c) =>
                                      c.id === char.id
                                        ? { ...c, images: c.images.filter((_, i) => i !== idx) }
                                        : c,
                                    ),
                                  )
                                }
                                disabled={llmImageBusy || managerRunning}
                                title="Remove"
                                aria-label="Remove"
                              >
                                <TrashIcon size={12} />
                              </button>
                            </div>
                          </div>
                        )}
                      />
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
                      className="btn-ghost btn-sm"
                      disabled={isCharUp || llmImageBusy || isCharGen || managerRunning}
                      title={t("cf.charPickKocBtn")}
                      aria-label={t("cf.charPickKocBtn")}
                      onClick={() => setKocPickerCharId(char.id)}
                    >
                      <UsersIcon size={13} />
                      <span>KOC</span>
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
                        disabled={llmImageBusy || isCharGen || managerRunning}
                        title={t("cf.charClearAll")}
                        aria-label={t("cf.charClearAll")}
                        onClick={() =>
                          setCharacters((prev) =>
                            prev.map((c) => (c.id === char.id ? { ...c, images: [] } : c)),
                          )
                        }
                      >
                        <TrashIcon size={13} />
                      </button>
                    )}
                  </div>
                </div>
              </div>
            );
          })}

          {/* 3. ROOT NODE */}
          <div
            ref={rootNodeRef}
            className="cf-node cf-node-root"
            style={{ left: rootPos.x, top: rootPos.y, width: ROOT_WIDTH, minHeight: ROOT_HEIGHT }}
          >
            <span
              className="cf-port cf-port-out-bottom cf-port-root cf-port-structural"
              aria-hidden="true"
            />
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
              onClick={(e) => handleInputPortClick(e, "root")}
              title={t("cf.charPortInRootTitle")}
              aria-label={t("cf.charPortInRootTitle")}
            />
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
                      onChange={setGenCountPerNode}
                    />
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
                            stopSequentialPipeline();
                          }
                        }}
                      />
                    </label>
                    {!isIngredients && (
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
                    )}
                    {scenes.length > 0 && (
                      <div className="cf-node-actions">
                        {isAutoGenerating ? (
                          <button
                            type="button"
                            className="btn btn-danger btn-sm cf-full-btn"
                            onClick={stopSequentialPipeline}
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
                      onChange={setVideoGenCountPerNode}
                    />
                    {scenes.length > 0 && (
                      <div className="cf-node-actions">
                        {isBatchRendering ? (
                          <button
                            type="button"
                            className="btn btn-danger btn-sm cf-full-btn"
                            onClick={cancelBatchVideo}
                          >
                            <XIcon size={13} />
                            <span>{t("cf.vidStopAllBtn")}</span>
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="btn btn-sm cf-full-btn"
                            disabled={!canBatchRenderAnyVideo}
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

                <div className="cf-root-col-main">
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
                  min={2}
                  max={50}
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

              {planningError && <div className="cf-error-banner">{planningError}</div>}

              {props.deskControls && (
                <DeskProductionControls project={project} beforeResume={saveBeforeDeskResume} {...props.deskControls} />
              )}

              {(!isDesk || !project.desk_production?.conversation_id) && (manager?.enabled || (manager?.chat_project_id && manager?.conversation_id)) ? (
                <div className="cf-field">
                  {manager?.enabled ? (
                    <button type="button" className="btn cf-full-btn" disabled={managerBusy || (!managerRunning && (!storyboard || saveStatus !== "saved"))}
                      onClick={() => {
                        setManagerBusy(true);
                        void controlCinemaManager(project.id, managerRunning ? "stop" : "start").then(result => {
                          if (result.error) toast(result.error);
                          else setManager(result.manager);
                        }).finally(() => setManagerBusy(false));
                      }}>
                      <BotIcon size={14} />
                      <span>{managerRunning ? (lang === "vi" ? "Dừng LLM" : "Stop LLM") : (lang === "vi" ? "Giao việc cho LLM" : "Assign to LLM")}</span>
                    </button>
                  ) : null}
                  {manager?.chat_project_id && manager?.conversation_id ? (
                    <NavigationLink
                      room={{
                        kind: "conversation",
                        projectId: manager.chat_project_id,
                        conversationId: manager.conversation_id,
                      }}
                      className="btn-ghost btn-sm"
                    >
                      {lang === "vi" ? "Lịch sử điều phối" : "Production conversation"}
                      {manager.enabled ? ` · ${manager.status}` : ""}
                    </NavigationLink>
                  ) : null}
                </div>
              ) : null}

              <div className="cf-root-io">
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
                  {isIngredients && scenes.length > 0 && (
                    <button
                      type="button"
                      className="btn-ghost btn-sm"
                      disabled={
                        generatingAllObjectives ||
                        Boolean(productionUnavailable) ||
                        scenes.every(
                          (s) =>
                            !s.startFrame.prompt.trim() &&
                            !(s.video.customVideoPrompt ?? s.plan.videoPrompt).trim(),
                        )
                      }
                      title={productionUnavailable ?? t("cf.genAllObjectivesBtn")}
                      onClick={() => void handleGenerateAllObjectives()}
                    >
                      <WandIcon size={12} />
                      <span>
                        {generatingAllObjectives && objectivesProgress
                          ? t("cf.genAllObjectivesRunning", objectivesProgress)
                          : t("cf.genAllObjectivesBtn")}
                      </span>
                    </button>
                  )}
                </div>

                {jsonStatus && (
                  <div className={`cf-status-msg ${jsonStatus.type}`}>{jsonStatus.text}</div>
                )}
                </div>
              </div>
            </div>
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
              <p>{t(isIngredients ? "cf.ingredientsEmptyTreeBody" : "cf.emptyTreeBody")}</p>
            </div>
          )}

          {/* ASSET NODES */}
          {assets.map((asset, idx) => {
            const nodeKey = `asset_${idx}`;
            const pos = getNodePos(nodeKey);
            const isOutActive = pendingConnectFrom === nodeKey || connecting?.fromKey === nodeKey;
            const scopedChars = resolveScopedCharactersForTarget(
              characters,
              characterEdges,
              nodeKey,
              assets,
            );
            return (
              <div
                key={`${asset.id}-${idx}`}
                className="cf-node cf-node-asset"
                style={{ left: pos.x, top: pos.y, width: CARD_WIDTH }}
              >
                <button
                  type="button"
                  className={`cf-port cf-port-out-bottom cf-port-asset${isOutActive ? " active" : ""}`}
                  data-port-out={nodeKey}
                  onMouseDown={(e) => handleOutputPortMouseDown(e, nodeKey, "bottom")}
                  title={t("cf.portOutTitle")}
                  aria-label={t("cf.portOutTitle")}
                />
                <div className="cf-node-head" data-drag-node={nodeKey}>
                  <span className="cf-node-title" style={{ flex: 1, minWidth: 0 }} title={asset.nameVi}>
                    <input
                      type="text"
                      className="cf-char-title-input nodrag"
                      value={asset.nameVi}
                      disabled={managerRunning}
                      aria-label={t("cf.assetTitle")}
                      onMouseDown={(e) => e.stopPropagation()}
                      onChange={(e) => {
                        const val = e.target.value;
                        setAssets((prev) =>
                          prev.map((a, aIdx) => (aIdx === idx ? { ...a, nameVi: val } : a)),
                        );
                      }}
                    />
                  </span>
                  <div className="cf-row-actions">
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
                  {(() => {
                    const assetDeps = buildNodeDependencyBadges({ scopedCharacters: scopedChars });
                    if (assetDeps.length === 0) return null;
                    const title = assetDeps.map((d) => d.label).join(", ");
                    return (
                      <div className="cf-dep-row" title={title}>
                        {assetDeps.map((dep) => (
                          <span key={dep.key} className={`cf-dep-badge kind-${dep.kind}`} title={dep.label}>
                            {dep.label}
                          </span>
                        ))}
                      </div>
                    );
                  })()}
                  {asset.selected ? (
                    <div
                      className="cf-selected-media"
                      onClick={() =>
                        setPreviewMedia({
                          file_path: asset.selected!.file_path,
                          type: "image",
                          nodeKey,
                          title: asset.nameVi,
                          museName: asset.selected?.muse_name,
                        })
                      }
                    >
                      <ResourceThumbImage path={asset.selected.file_path} alt={asset.nameVi} />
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
                            setAssets((prev) =>
                              prev.map((a, i) => (i === idx ? { ...a, selected: cand } : a)),
                            )
                          }
                        >
                          <ResourceThumbImage path={cand.file_path} alt={`${asset.nameVi} #${cIdx + 1}`} />
                        </div>
                      )}
                    />
                  ) : null}
                  {asset.error && <div className="cf-node-error">{asset.error}</div>}
                  <textarea
                    className="cf-textarea"
                    rows={2}
                    placeholder="Mô tả tài sản để tạo ảnh..."
                    value={asset.prompt}
                    disabled={managerRunning || asset.isGenerating}
                    onChange={(e) => {
                      const val = e.target.value;
                      setAssets((prev) => prev.map((a, i) => (i === idx ? { ...a, prompt: val } : a)));
                    }}
                  />
                  <div className="cf-asset-actions">
                    <label
                      className="btn-ghost btn-sm cf-asset-action-btn"
                      aria-label={t("cf.uploadFrameBtn")}
                    >
                      <UploadIcon size={12} />
                      <span>Tải ảnh lên</span>
                      <input
                        type="file"
                        accept="image/*"
                        className="cf-hidden-input"
                        disabled={managerRunning}
                        onChange={(e) => {
                          const file = e.target.files?.[0];
                          e.target.value = "";
                          if (!file) return;
                          void (async () => {
                            try {
                              const recipient = imageMuses[0]?.recipient ?? "";
                              const uploaded = await uploadGatewayFile({ recipient, file });
                              if (!uploaded.file_path) throw new Error(t("api.failed"));
                              const ref: CinemaFlowMediaRef = {
                                id: `asset_up_${Date.now()}`,
                                file_path: uploaded.file_path,
                                muse_name: "Upload",
                              };
                              setAssets((prev) =>
                                prev.map((a, i) =>
                                  i === idx
                                    ? { ...a, candidates: [...a.candidates, ref], selected: ref, error: null }
                                    : a,
                                ),
                              );
                            } catch (err) {
                              toast(err instanceof Error ? err.message : t("api.failed"));
                            }
                          })();
                        }}
                      />
                    </label>
                    <button
                      type="button"
                      className="btn btn-sm cf-asset-action-btn"
                      disabled={managerRunning || asset.isGenerating || !asset.prompt.trim()}
                      onClick={() => void handleGenerateAssetImages(idx)}
                      aria-label={asset.isGenerating ? "Đang tạo..." : "Tạo ảnh"}
                    >
                      <WandIcon size={12} />
                      <span>{asset.isGenerating ? "Đang tạo..." : "Tạo ảnh"}</span>
                    </button>
                  </div>
                </div>
              </div>
            );
          })}

          {scenes.map((scene, idx) => {
            const branchPos = getNodePos(`branch_${idx}`);
            const startPos = getNodePos(`start_${idx}`);
            const endPos = getNodePos(`end_${idx}`);
            const videoPos = getNodePos(`video_${idx}`);

            const startStatus = getFrameDependencyStatus(idx, "start", scenes, imageEdges);
            const endStatus = getFrameDependencyStatus(idx, "end", scenes, imageEdges);
            const vidStatus = getVideoDependencyStatus(idx, scenes, videoEdges);
            const hasStart = Boolean(vidStatus.startSel);
            const hasEnd = Boolean(vidStatus.endSel);

            const renderNodePorts = (nodeKey: string, portKind: "frame" | "video") => {
              const isOutActive =
                (connecting?.fromKey === nodeKey && connecting.outSide === "right") ||
                (pendingConnectFrom === nodeKey && pendingConnectOutSide === "right");
              const isBottomOutActive =
                (connecting?.fromKey === nodeKey && connecting.outSide === "bottom") ||
                (pendingConnectFrom === nodeKey && pendingConnectOutSide === "bottom");
              const isInCompatible =
                (connecting &&
                  connecting.outSide !== "bottom" &&
                  connecting.fromKey !== nodeKey &&
                  (connecting.kind === "character" || connecting.kind === portKind)) ||
                (pendingConnectFrom !== null &&
                  pendingConnectFrom !== nodeKey &&
                  (isCharacterNodeKey(pendingConnectFrom) ||
                    isAssetNodeKey(pendingConnectFrom) ||
                    (pendingConnectOutSide !== "bottom" &&
                      (portKind === "video"
                        ? isVideoNodeKey(pendingConnectFrom)
                        : isFrameNodeKey(pendingConnectFrom)))));
              const isInHovered = hoveredInPort === nodeKey;
              return (
                <>
                  <button
                    type="button"
                    className={`cf-port cf-port-in cf-port-${portKind}${isInCompatible ? " compatible" : ""}${isInHovered ? " hovered" : ""}`}
                    style={{ top: PORT_IN_Y_OFFSET }}
                    data-port-in={nodeKey}
                    onMouseDown={(e) => e.stopPropagation()}
                    onClick={(e) => handleInputPortClick(e, nodeKey)}
                    title={t("cf.portInTitle")}
                    aria-label={t("cf.portInTitle")}
                  />
                  <button
                    type="button"
                    className={`cf-port cf-port-out cf-port-${portKind}${isOutActive ? " active" : ""}`}
                    style={{ top: PORT_OUT_Y_OFFSET }}
                    data-port-out={nodeKey}
                    onMouseDown={(e) => handleOutputPortMouseDown(e, nodeKey, "right")}
                    title={
                      portKind === "video"
                        ? "Nối tham chiếu sang node Video khác"
                        : t("cf.portOutTitle")
                    }
                    aria-label={
                      portKind === "video"
                        ? "Cổng ra tham chiếu node Video"
                        : t("cf.portOutTitle")
                    }
                  />
                  {portKind === "video" && (
                    <button
                      type="button"
                      className={`cf-port cf-port-out-bottom cf-port-timeline${isBottomOutActive ? " active" : ""}`}
                      data-port-out={nodeKey}
                      data-port-out-side="bottom"
                      onMouseDown={(e) => handleOutputPortMouseDown(e, nodeKey, "bottom")}
                      title="Nối video tới Preview Timeline hoặc Release"
                      aria-label="Cổng dưới node Video nối Timeline hoặc Release"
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
              const isIngNode = isIngredients && frameType === "start";
              const ingredientImages = isIngNode ? resolveIngredientImages(frame) : [];
              const ingredientCount = ingredientImages.length;
              const isManagedUploading = managedFrameUpload?.projectId === project.id;
              const isUploading = frame.isUploading
                || (isManagedUploading && managedFrameUpload.frameKey === `${idx}_${frameType}`);
              const label = isIngNode
                ? `${scene.plan.id}_IMAGES`
                : `${scene.plan.id}_${frameType.toUpperCase()}`;
              const frameProgress = computeNodeCandidateProgress({
                readyCount: isIngNode ? ingredientImages.length : frame.candidates.length,
                expectedTotal: frameTotalMap[nodeKey] ?? imageCount,
                completedCount: frameCompletedMap[nodeKey],
              });
              const totalExpected = frameProgress.total;
              const frameGridItems = buildNodeGridItems(
                slotRowsByNodeKey[nodeKey] ?? [],
                isIngNode ? ingredientImages : frame.candidates,
                mergedNodeDeletedSet(deletedCandidatePathsRef.current, deletedNodePathsRef.current, nodeKey),
              );
              return (
                <div
                  className={`cf-node cf-node-frame frame-${frameType}`}
                  style={{ left: pos.x, top: pos.y, width: CARD_WIDTH, minHeight: FRAME_HEIGHT }}
                >
                  {renderNodePorts(nodeKey, "frame")}
                  <div className="cf-node-head" data-drag-node={nodeKey}>
                    <span className="cf-node-title">
                      <ImageIcon size={13} />
                      <span>{label}</span>
                    </span>
                    <button
                      type="button"
                      className={`btn-ghost btn-icon-only cf-node-lock-btn${frame.locked ? " is-locked" : ""}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        toggleFrameLock(idx, frameType);
                      }}
                      title={frame.locked ? t("cf.unlockNodeBtn") : t("cf.lockNodeBtn")}
                      aria-label={frame.locked ? t("cf.unlockNodeBtn") : t("cf.lockNodeBtn")}
                      aria-pressed={Boolean(frame.locked)}
                    >
                      {frame.locked ? <LockIcon size={12} /> : <UnlockIcon size={12} />}
                    </button>
                    {isIngNode ? (
                      <div className="cf-row-actions">
                        {frame.isGenerating && (
                          <span className="cf-node-badge cyan">
                            {t("cf.generatingStreamingBadge", {
                              ready: frame.candidates.length,
                              total: totalExpected,
                            })}
                          </span>
                        )}
                        <span
                          className={`cf-node-badge ${
                            ingredientCount > MAX_INGREDIENTS_IMAGES
                              ? "err"
                              : ingredientCount >= 1
                                ? "ok"
                                : ""
                          }`}
                        >
                          {ingredientCount}/{MAX_INGREDIENTS_IMAGES}
                        </span>
                      </div>
                    ) : frame.selected ? (
                      <span className="cf-node-badge ok">
                        <CheckIcon size={11} />
                        <span>
                          {frame.isExactVisualReuse ? t("cf.reusedBadge") : t("cf.selectedBadge")}
                        </span>
                      </span>
                    ) : frame.isGenerating ? (
                      <span className="cf-node-badge cyan">
                        {t("cf.generatingStreamingBadge", {
                          ready: frame.candidates.length,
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
                    {isIngNode ? (
                      <button
                        type="button"
                        className="btn-ghost btn-sm cf-full-btn"
                        disabled={
                          Boolean(frame.locked) ||
                          Boolean(isUploading) ||
                          isManagedUploading
                        }
                        onClick={() => handleTriggerFrameUpload(idx, frameType)}
                      >
                        {isUploading ? (
                          <span className="cf-spinner sm" aria-hidden="true" />
                        ) : (
                          <UploadIcon size={12} />
                        )}
                        <span>
                          {isUploading ? t("cf.uploadingFrame") : t("cf.ingredientsAddBtn")}
                        </span>
                      </button>
                    ) : (
                      <CanvasImageUploadButton
                        busy={Boolean(isUploading)}
                        disabled={Boolean(frame.locked) || isManagedUploading}
                        onClick={() => handleTriggerFrameUpload(idx, frameType)}
                      />
                    )}
                    {(() => {
                      const scopedChars = resolveScopedCharactersForTarget(
                        characters,
                        characterEdges,
                        nodeKey,
                        assets,
                      );
                      const scopedAssets = resolveScopedAssetsForTarget(
                        assets,
                        imageEdges,
                        videoEdges,
                        nodeKey,
                      );
                      const frameDeps = buildNodeDependencyBadges({
                        predecessorLabels: [status.predecessorLabel],
                        scopedCharacters: scopedChars,
                        scopedAssets,
                      });
                      if (frameDeps.length === 0) return null;
                      const title = frameDeps.map((d) => d.label).join(", ");
                      return (
                        <div className="cf-dep-row" title={title}>
                          {frameDeps.map((dep) => (
                            <span key={dep.key} className={`cf-dep-badge kind-${dep.kind}`} title={dep.label}>
                              {dep.label}
                            </span>
                          ))}
                        </div>
                      );
                    })()}

                    {isIngNode && ingredientCount > MAX_INGREDIENTS_IMAGES && (
                      <div className="cf-dep-bar cf-dep-bar-warn" title={t("cf.ingredientsTooManyHint", { count: ingredientCount })}>
                        <span>{t("cf.ingredientsTooManyHint", { count: ingredientCount })}</span>
                      </div>
                    )}

                    <div className="cf-frame-stage">
                      {isIngNode ? (
                        frameGridItems.length > 0 ? (
                          <CanvasCandidateGrid
                            items={frameGridItems}
                            renderItem={(item, gridIdx) => {
                              if (item.kind === "placeholder") {
                                return (
                                  <CanvasJobPlaceholderCard
                                    key={item.key}
                                    row={item.slotRow}
                                    onStopTracking={handleStopTrackingSlot}
                                    onResubmit={handleResubmitSlot}
                                    onCancelRemote={handleCancelRemoteSlot}
                                  />
                                );
                              }
                              const cand = item.candidate;
                              const cIdx = item.candidateIndex >= 0 ? item.candidateIndex : gridIdx;
                              const openIngImg = () =>
                                setPreviewMedia({
                                  file_path: cand.file_path,
                                  type: "image",
                                  nodeKey: `start_${idx}`,
                                  title: `${label} #${cIdx + 1}`,
                                  museName: cand.muse_name,
                                });
                              return (
                                <div
                                  key={cand.id || cand.file_path}
                                  role="button"
                                  tabIndex={0}
                                  className="cf-cand-tile"
                                  onClick={openIngImg}
                                  onKeyDown={(e) => {
                                    if (e.key === "Enter" || e.key === " ") {
                                      e.preventDefault();
                                      e.stopPropagation();
                                      openIngImg();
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
                                  {!managerRunning && !frame.locked && (
                                    <button
                                      type="button"
                                      className="cf-cand-del"
                                      disabled={candidateApprovalBusy || llmImageBusy}
                                      aria-label={t("common.delete")}
                                      title={t("common.delete")}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        handleRemoveIngredientImage(idx, cIdx, cand);
                                      }}
                                    >
                                      <XIcon size={11} />
                                    </button>
                                  )}
                                </div>
                              );
                            }}
                            progress={
                              frame.isGenerating && (
                                <>
                                  <span className="cf-spinner sm" aria-hidden="true" />
                                  <span>
                                    {t("cf.generatingProgress", {
                                      ready: frameProgress.ready,
                                      total: totalExpected,
                                    })}
                                  </span>
                                </>
                              )
                            }
                          />
                        ) : frame.isGenerating && (slotRowsByNodeKey[nodeKey]?.length ?? 0) === 0 ? (
                          <div className="cf-media-placeholder">
                            <span className="cf-spinner" aria-hidden="true" />
                            <span>
                              {t("cf.generatingProgress", { ready: frameProgress.ready, total: totalExpected })}
                            </span>
                          </div>
                        ) : frame.isGenerating ? null : isUploading ? (
                          <div className="cf-media-placeholder">
                            <span className="cf-spinner" aria-hidden="true" />
                            <span>{t("cf.uploadingFrame")}</span>
                          </div>
                        ) : (
                          <div className="cf-media-placeholder">
                            {!status.canGenerate && status.reason ? (
                              <span className="cf-lock-msg">{status.reason}</span>
                            ) : (
                              <span>{t("cf.ingredientsEmptyHint")}</span>
                            )}
                          </div>
                        )
                      ) : frame.selected ? (
                        <div className="cf-selected-media">
                          <ResourceThumbImage
                            path={frame.selected.file_path}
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
                                  file_path: frame.selected!.file_path,
                                  type: "image",
                                  nodeKey: `${frameType}_${idx}`,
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
                                void downloadGatewayFile(
                                  frame.selected!.file_path,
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
                              disabled={Boolean(frame.locked)}
                              onClick={() => {
                                if (frame.locked) return;
                                handleClearSelectedFrame(idx, frameType);
                              }}
                              title="Clear"
                            >
                              <TrashIcon size={13} />
                            </button>
                          </div>
                        </div>
                      ) : frameGridItems.length > 0 ? (
                        <CanvasCandidateGrid
                          items={frameGridItems}
                          renderItem={(item, gridIdx) => {
                            if (item.kind === "placeholder") {
                              return (
                                <CanvasJobPlaceholderCard
                                  key={item.key}
                                  row={item.slotRow}
                                  onStopTracking={handleStopTrackingSlot}
                                  onResubmit={handleResubmitSlot}
                                  onCancelRemote={handleCancelRemoteSlot}
                                />
                              );
                            }
                            const cand = item.candidate;
                            const cIdx = item.candidateIndex >= 0 ? item.candidateIndex : gridIdx;
                            const openCand = () =>
                              setCandidateModal({
                                kind: "frame",
                                sceneIndex: idx,
                                frameType,
                                candidateIndex: cIdx,
                                candidate: cand,
                              });
                            return (
                              <div
                                key={cand.id}
                                role="button"
                                tabIndex={0}
                                className="cf-cand-tile"
                                onClick={openCand}
                                onKeyDown={(e) => {
                                  if (e.key === "Enter" || e.key === " ") {
                                    e.preventDefault();
                                    e.stopPropagation();
                                    openCand();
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
                                {!managerRunning && !frame.locked && item.candidateIndex >= 0 && (
                                  <button
                                    type="button"
                                    className="cf-cand-del"
                                    disabled={candidateApprovalBusy || llmImageBusy}
                                    aria-label={t("cf.candidateDeleteBtn")}
                                    title={t("cf.candidateDeleteBtn")}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      handleDeleteCandidate({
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
                            );
                          }}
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
                      ) : frame.isGenerating && (slotRowsByNodeKey[nodeKey]?.length ?? 0) === 0 ? (
                        <div className="cf-media-placeholder">
                          <span className="cf-spinner" aria-hidden="true" />
                          <span>
                            {t("cf.generatingProgress", { ready: frameProgress.ready, total: totalExpected })}
                          </span>
                        </div>
                      ) : frame.isGenerating ? null : isUploading ? (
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
                          Boolean(frame.locked) ||
                          !status.canGenerate ||
                          Boolean(frame.isGenerating) ||
                          isAutoGenerating ||
                          imageMuses.length === 0
                        }
                        onClick={() => void handleGenerateCandidates(idx, frameType)}
                      >
                        <WandIcon size={12} />
                        <span>{t("cf.genImagesBtn", { count: imageCount })}</span>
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

                    </div>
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
                    (connecting && (connecting.kind === "character" || isAssetNodeKey(connecting.fromKey))) ||
                      (pendingConnectFrom && (isCharacterNodeKey(pendingConnectFrom) || isAssetNodeKey(pendingConnectFrom))),
                  );
                  const isBranchHovered = hoveredInPort === branchKey;
                  const branchChars = resolveScopedCharactersForTarget(
                    characters,
                    characterEdges,
                    branchKey,
                    assets,
                  );
                  const branchAssets = resolveScopedAssetsForTarget(
                    assets,
                    imageEdges,
                    videoEdges,
                    branchKey,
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
                      <button
                        type="button"
                        className={`cf-port cf-port-in-top cf-port-char${isBranchInCompatible ? " compatible" : ""}${isBranchHovered ? " hovered" : ""}`}
                        data-port-in={branchKey}
                        onMouseDown={(e) => e.stopPropagation()}
                        onClick={(e) => handleInputPortClick(e, branchKey)}
                        title={t("cf.charPortInBranchTitle")}
                        aria-label={t("cf.charPortInBranchTitle")}
                      />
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
                        {(() => {
                          const branchDeps = buildNodeDependencyBadges({
                            scopedCharacters: branchChars,
                            scopedAssets: branchAssets,
                          });
                          if (branchDeps.length === 0) return null;
                          const title = branchDeps.map((d) => d.label).join(", ");
                          return (
                            <div className="cf-dep-row" title={title}>
                              {branchDeps.map((dep) => (
                                <span key={dep.key} className={`cf-dep-badge kind-${dep.kind}`} title={dep.label}>
                                  {dep.label}
                                </span>
                              ))}
                            </div>
                          );
                        })()}
                        <div className="cf-branch-meta nowheel">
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
                              unavailableReason={productionUnavailable}
                              beforeDescribe={saveBeforeDeskResume}
                            />
                            <MediaObjective
                              projectId={project.id}
                              mediaKey={JSON.stringify(["video", "video", scene.plan.id])}
                              prompt={scene.video.customVideoPrompt ?? scene.plan.videoPrompt}
                              kind="video"
                              hasCharacterReference={resolveCharacterRefPathsForTarget(characters, characterEdges, `video_${idx}`, assets).length > 0}
                              manualGen
                              unavailableReason={productionUnavailable}
                              beforeDescribe={saveBeforeDeskResume}
                            />
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })()}

                {/* Tier 2: START / INGREDIENTS Frame */}
                {renderFrameNode("start", startPos, startStatus)}

                {/* Tier 3: END Frame (Start-End Frames only) */}
                {!isIngredients && renderFrameNode("end", endPos, endStatus)}

                {/* Tier 4: VIDEO */}
                {(() => {
                  const isUploadingVideo = videoUploads.has(JSON.stringify([project.id, scene.plan.id]));
                  const vidCandidates = scene.video.candidates ?? [];
                  const vidProgress = computeNodeCandidateProgress({
                    readyCount: vidCandidates.length,
                    expectedTotal: videoTotalMap[`video_${idx}`] ?? videoCount,
                    completedCount: videoCompletedMap[`video_${idx}`],
                  });
                  const vidTotalExpected = vidProgress.total;
                  const vidGridItems = buildNodeGridItems(
                    slotRowsByNodeKey[`video_${idx}`] ?? [],
                    vidCandidates,
                    mergedNodeDeletedSet(deletedCandidatePathsRef.current, deletedNodePathsRef.current, `video_${idx}`),
                  );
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
                      {renderNodePorts(`video_${idx}`, "video")}
                      <div className="cf-node-head" data-drag-node={`video_${idx}`}>
                        <span className="cf-node-title">
                          <VideoIcon size={13} />
                          <span>{scene.plan.id}_VIDEO</span>
                        </span>
                        <button
                          type="button"
                          className={`btn-ghost btn-icon-only cf-node-lock-btn${scene.video.locked ? " is-locked" : ""}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            toggleVideoLock(idx);
                          }}
                          title={scene.video.locked ? t("cf.unlockNodeBtn") : t("cf.lockNodeBtn")}
                          aria-label={scene.video.locked ? t("cf.unlockNodeBtn") : t("cf.lockNodeBtn")}
                          aria-pressed={Boolean(scene.video.locked)}
                        >
                          {scene.video.locked ? <LockIcon size={12} /> : <UnlockIcon size={12} />}
                        </button>
                        <div className="cf-row-actions">
                          {scene.video.isRendering && vidTotalExpected > 1 ? (
                            <span className="cf-node-badge cyan">
                              {t("cf.generatingStreamingBadge", {
                                ready: vidCandidates.length,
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
                          const vidNodeKey = `video_${idx}`;
                          const vidChars = resolveScopedCharactersForTarget(
                            characters,
                            characterEdges,
                            vidNodeKey,
                            assets,
                          );
                          const vidAssets = resolveScopedAssetsForTarget(
                            assets,
                            imageEdges,
                            videoEdges,
                            vidNodeKey,
                          );
                          const vidDeps = buildNodeDependencyBadges({
                            predecessorLabels: vidStatus.refLabels,
                            scopedCharacters: vidChars,
                            scopedAssets: vidAssets,
                          });
                          if (vidDeps.length === 0) return null;
                          const title = vidDeps.map((d) => d.label).join(", ");
                          return (
                            <div className="cf-dep-row" title={title}>
                              {vidDeps.map((dep) => (
                                <span key={dep.key} className={`cf-dep-badge kind-${dep.kind}`} title={dep.label}>
                                  {dep.label}
                                </span>
                              ))}
                            </div>
                          );
                        })()}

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
                                  onClick={() =>
                                    setPreviewMedia({
                                      file_path: scene.video.file_path!,
                                      type: "video",
                                      nodeKey: `video_${idx}`,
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
                                    void downloadGatewayFile(
                                      scene.video.file_path!,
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
                                  disabled={Boolean(scene.video.locked)}
                                  onClick={() => {
                                    if (scene.video.locked) return;
                                    handleDeleteVideo(idx);
                                  }}
                                  title="Delete"
                                >
                                  <TrashIcon size={13} />
                                </button>
                              </div>
                            </div>
                          ) : vidGridItems.length > 0 ? (
                            <CanvasCandidateGrid
                              items={vidGridItems}
                              renderItem={(item, gridIdx) => {
                                if (item.kind === "placeholder") {
                                  return (
                                    <CanvasJobPlaceholderCard
                                      key={item.key}
                                      row={item.slotRow}
                                      onStopTracking={handleStopTrackingSlot}
                                      onResubmit={handleResubmitSlot}
                                      onCancelRemote={handleCancelRemoteSlot}
                                    />
                                  );
                                }
                                const cand = item.candidate;
                                const cIdx = item.candidateIndex >= 0 ? item.candidateIndex : gridIdx;
                                const openVid = () =>
                                  setCandidateModal({
                                    kind: "video",
                                    sceneIndex: idx,
                                    candidateIndex: cIdx,
                                    candidate: cand,
                                  });
                                return (
                                  <div
                                    key={cand.id}
                                    role="button"
                                    tabIndex={0}
                                    className="cf-cand-tile"
                                    onClick={openVid}
                                    onKeyDown={(e) => {
                                      if (e.key === "Enter" || e.key === " ") {
                                        e.preventDefault();
                                        e.stopPropagation();
                                        openVid();
                                      }
                                    }}
                                  >
                                    <ResourceVideoPlayer path={cand.file_path} preview />
                                    {cand.muse_name && (
                                      <span className="cf-muse-pill sm">{cand.muse_name}</span>
                                    )}
                                    <span className="cf-cand-idx">#{cIdx + 1}</span>
                                    {!manager?.enabled && item.candidateIndex >= 0 && (
                                      <button
                                        type="button"
                                        className="cf-cand-del"
                                        disabled={candidateApprovalBusy || llmImageBusy}
                                        aria-label={t("cf.candidateDeleteBtn")}
                                        title={t("cf.candidateDeleteBtn")}
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          handleDeleteVideoCandidate(idx, cIdx);
                                        }}
                                      >
                                        <XIcon size={11} />
                                      </button>
                                    )}
                                  </div>
                                );
                              }}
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
                          ) : scene.video.isRendering && (slotRowsByNodeKey[`video_${idx}`]?.length ?? 0) === 0 ? (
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
                          ) : scene.video.isRendering ? null : vidStatus.canRender ? (
                            <div className="cf-media-placeholder ok">
                              <CheckIcon size={18} />
                              <span>
                                {isIngredients
                                  ? t("cf.ingredientsReadyHint", { count: vidStatus.ingredientCount })
                                  : vidStatus.refLabels.length > 0
                                    ? t("cf.videoRefReady")
                                    : t("cf.videoReadyHint")}
                              </span>
                            </div>
                          ) : (
                            <div className="cf-media-placeholder">
                              <LockIcon size={16} />
                              <span>
                                {vidStatus.missingRefsReason ??
                                  (isIngredients
                                    ? t("cf.ingredientsLockedHint", { id: scene.plan.id })
                                    : t("cf.videoLockedHint"))}
                              </span>
                              <div className="cf-check-dots">
                                {isIngredients ? (
                                  <span
                                    className={
                                      vidStatus.ingredientCount > MAX_INGREDIENTS_IMAGES
                                        ? "err"
                                        : vidStatus.ingredientCount > 0
                                          ? "ok"
                                          : ""
                                    }
                                  >
                                    {vidStatus.ingredientCount > MAX_INGREDIENTS_IMAGES
                                      ? `! IMAGES (${vidStatus.ingredientCount}/${MAX_INGREDIENTS_IMAGES} · ${lang === "vi" ? "tối đa 5" : "max 5"})`
                                      : vidStatus.ingredientCount > 0
                                        ? `✓ IMAGES (${vidStatus.ingredientCount}/${MAX_INGREDIENTS_IMAGES})`
                                        : `○ IMAGES (0/${MAX_INGREDIENTS_IMAGES})`}
                                  </span>
                                ) : (
                                  <>
                                    <span className={hasStart ? "ok" : ""}>
                                      {hasStart ? "✓ START" : "○ START"}
                                    </span>
                                    <span className={hasEnd ? "ok" : ""}>
                                      {hasEnd ? "✓ END" : "○ END"}
                                    </span>
                                  </>
                                )}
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
                            <span className="cf-node-badge amber">
                              {scene.plan.durationSeconds}s
                            </span>
                          </div>
                          <input
                            type="range"
                            min={4}
                            max={10}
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

                        <button
                          type="button"
                          className="btn-ghost btn-sm cf-full-btn"
                          disabled={isUploadingVideo || scene.video.isRendering || isBatchRendering}
                          onClick={() => {
                            videoUploadTargetRef.current = { projectId: project.id, sceneId: scene.plan.id };
                            videoFileInputRef.current?.click();
                          }}
                        >
                          {isUploadingVideo
                            ? <span className="cf-spinner sm" aria-hidden="true" />
                            : <UploadIcon size={12} />}
                          <span>{t(isUploadingVideo ? "cf.uploadingFrame" : "cf.videoUploadBtn")}</span>
                        </button>

                        <button
                          type="button"
                          className="btn btn-sm cf-full-btn"
                          disabled={
                            Boolean(scene.video.locked) ||
                            isUploadingVideo ||
                            !vidStatus.canRender ||
                            Boolean(scene.video.isRendering) ||
                            isBatchRendering ||
                            videoMuses.length === 0
                          }
                          onClick={() => void handleRenderVideo(idx)}
                        >
                          <PlayIcon size={12} />
                          <span>
                            {scene.video.isRendering
                              ? t("cf.videoRendering")
                              : scene.video.file_path
                                ? t("cf.videoRerenderBtn", {
                                    count: videoCount,
                                    sec: scene.plan.durationSeconds,
                                  })
                                : t("cf.videoRenderBtn", {
                                    count: videoCount,
                                    sec: scene.plan.durationSeconds,
                                  })}
                          </span>
                        </button>
                      </div>
                    </div>
                  );
                })()}
              </Fragment>
            );
          })}
        </div>
      </div>

      <input
        ref={videoFileInputRef}
        type="file"
        accept=".mp4,.webm,.mov"
        className="cf-hidden-input"
        onChange={(event) => void handleVideoFileChange(event)}
      />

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
          objectiveUnavailableReason={productionUnavailable}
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
          candidateNote={
            candidateModal
              ? manager?.enabled
                ? (lang === "vi" ? "Duyệt tài nguyên này để chốt node." : "Approve this resource to finish the node.")
                : t(candidateModal.kind === "video" ? "cf.vidCandidateModalNote" : "cf.candidateModalNote")
              : null
          }
          onNavigate={navigatePreview}
          onClose={closePreview}
          actions={
            candidateModal ? (
              <div className="actions cf-preview-actions">
                <div className="cf-preview-actions-group">
                  {previewMedia?.type === "image" && (
                    <button
                      type="button"
                      className="btn btn-danger"
                      disabled={!canDeletePreviewMedia}
                      onClick={handleDeletePreviewMedia}
                    >
                      <TrashIcon size={14} />
                      <span>{t("common.delete")}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn"
                    disabled={!canApproveCandidate}
                    onClick={handleApproveCurrentCandidate}
                  >
                    <CheckIcon size={14} />
                    <span>
                      {manager?.enabled && candidateModal.kind === "video"
                        ? lang === "vi"
                          ? "Duyệt tài nguyên"
                          : "Approve resource"
                        : isIngredients && candidateModal.kind === "frame"
                          ? t("cf.ingredientsAddToNode")
                          : t("cf.candidateCommitBtn")}
                    </span>
                  </button>
                  <button
                    type="button"
                    className="btn btn-danger"
                    disabled={!canDeleteCandidate}
                    onClick={handleDeleteCurrentCandidate}
                  >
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
                    disabled={candidateApprovalBusy}
                    onGenerate={(key) => void handleGenerateLlmImageForNode(key)}
                  />
                  <button
                    type="button"
                    className="btn-ghost"
                    onClick={() => setCandidateModal(null)}
                  >
                    {t("common.cancel")}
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
                    disabled={candidateApprovalBusy}
                    onGenerate={(key) => void handleGenerateLlmImageForNode(key)}
                  />
                </div>
                <div className="cf-preview-actions-group">
                  {previewMedia?.type === "image" && (
                    <button
                      type="button"
                      className="btn btn-danger"
                      disabled={!canDeletePreviewMedia}
                      onClick={handleDeletePreviewMedia}
                    >
                      <TrashIcon size={14} />
                      <span>{t("common.delete")}</span>
                    </button>
                  )}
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
          {(() => {
            const sampleData = getSampleCanvasJsonData(isIngredients);
            const sampleJson = JSON.stringify(sampleData, null, 2);
            return (
              <>
                <pre className="cf-sample-pre">{sampleJson}</pre>
                <div className="actions">
                  <button
                    type="button"
                    className="btn-ghost"
                    onClick={() => {
                      void copyText(sampleJson).then((ok) => {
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
                      triggerJsonDownload(
                        sampleData,
                        isIngredients ? "ingredients_sample_v2.json" : "storyboard_sample_v2.json",
                      )
                    }
                  >
                    <DownloadIcon size={14} />
                    <span>{t("cf.downloadSampleBtn")}</span>
                  </button>
                  <button type="button" className="btn-ghost" onClick={() => setShowSampleModal(false)}>
                    {t("common.close")}
                  </button>
                </div>
              </>
            );
          })()}
        </Modal>
      )}

      <KocPickerModal
        open={kocPickerCharId !== null}
        maxSelect={20}
        onClose={() => setKocPickerCharId(null)}
        onConfirm={(refs) => {
          const targetId = kocPickerCharId;
          if (targetId) {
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
      <Modal
        open={showGuideModal}
        onClose={() => setShowGuideModal(false)}
        labelledBy="cf-guide-modal-title"
      >
        <div className="modal-head">
          <h2 id="cf-guide-modal-title">{t("insp.titleStudio")}</h2>
        </div>
        <div className="insp-section">
          <p className="insp-lead">{t("insp.studioStep1Body")}</p>
          <p className="insp-lead">{t("insp.studioStep2Body")}</p>
          <p className="insp-lead">{t("insp.studioStep3Body")}</p>
        </div>
      </Modal>
      <CalendarTransferModal
        open={showCalendarModal}
        projectName={project.name}
        entries={resolveReleaseZipEntries(scenes, videoEdges)}
        onClose={() => setShowCalendarModal(false)}
      />
    </div>
  );
}
