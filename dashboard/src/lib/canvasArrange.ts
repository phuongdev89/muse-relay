import type {
  CinemaFlowAssetState,
  CinemaFlowEdge,
  CinemaFlowFrameState,
  CinemaFlowMediaRef,
  CinemaFlowNodePosition,
  CinemaFlowProjectState,
  CinemaFlowSceneState,
} from "../types";
import { RELEASE_NODE_KEY } from "./releaseZip";
import { TIMELINE_NODE_KEY } from "./timelinePreview";

export interface NodeRectSize {
  width: number;
  height: number;
}

export interface AutoArrangeDefaults {
  cardWidth?: number;
  timelineCardWidth?: number;
  rootWidth?: number;
  rootHeight?: number;
  assetHeight?: number;
  branchHeight?: number;
  frameHeight?: number;
  videoHeight?: number;
  releaseHeight?: number;
  timelineHeight?: number;
  colGap?: number;
  rowGap?: number;
  originX?: number;
  originY?: number;
}

export interface AutoArrangeParams {
  sceneCount: number;
  assetCount: number;
  isIngredients?: boolean;
  hasRelease?: boolean;
  hasTimelinePreview?: boolean;
  nodeSizes?: Record<string, NodeRectSize>;
  defaults?: AutoArrangeDefaults;
}

const DEFAULT_RECTS = {
  cardWidth: 320,
  timelineCardWidth: 420,
  rootWidth: 660,
  rootHeight: 420,
  configHeight: 280,
  assetHeight: 276,
  branchHeight: 156,
  frameHeight: 400,
  videoHeight: 480,
  releaseHeight: 260,
  timelineHeight: 440,
  colGap: 70,
  rowGap: 88,
  originX: 60,
  originY: 50,
} as const;

function resolveNodeSize(
  nodeSizes: Record<string, NodeRectSize> | undefined,
  key: string,
  fallbackW: number,
  fallbackH: number,
): NodeRectSize {
  const measured = nodeSizes?.[key];
  const width =
    measured && Number.isFinite(measured.width) && measured.width >= 120
      ? Math.round(measured.width)
      : fallbackW;
  const height =
    measured && Number.isFinite(measured.height) && measured.height >= 80
      ? Math.round(measured.height)
      : fallbackH;
  return { width, height };
}

/**
 * Deterministically arranges all active canvas nodes from source tiers down to
 * output delivery nodes (`timeline_preview` / `release`), preserving scene order,
 * respecting per-card dimensions, and preventing overlaps or large gaps.
 */
export function computeAutoArrangeLayout(
  params: AutoArrangeParams,
): Record<string, CinemaFlowNodePosition> {
  const {
    sceneCount,
    assetCount,
    isIngredients = false,
    hasRelease = false,
    hasTimelinePreview = false,
    nodeSizes,
    defaults,
  } = params;

  const cardWidth = defaults?.cardWidth ?? DEFAULT_RECTS.cardWidth;
  const timelineCardWidth = defaults?.timelineCardWidth ?? DEFAULT_RECTS.timelineCardWidth;
  const rootWidth = defaults?.rootWidth ?? DEFAULT_RECTS.rootWidth;
  const rootHeight = defaults?.rootHeight ?? DEFAULT_RECTS.rootHeight;
  const assetHeight = defaults?.assetHeight ?? DEFAULT_RECTS.assetHeight;
  const branchHeight = defaults?.branchHeight ?? DEFAULT_RECTS.branchHeight;
  const frameHeight = defaults?.frameHeight ?? DEFAULT_RECTS.frameHeight;
  const videoHeight = defaults?.videoHeight ?? DEFAULT_RECTS.videoHeight;
  const releaseHeight = defaults?.releaseHeight ?? DEFAULT_RECTS.releaseHeight;
  const timelineHeight = defaults?.timelineHeight ?? DEFAULT_RECTS.timelineHeight;
  const colGap = defaults?.colGap ?? DEFAULT_RECTS.colGap;
  const rowGap = defaults?.rowGap ?? DEFAULT_RECTS.rowGap;
  const originX = defaults?.originX ?? DEFAULT_RECTS.originX;
  const originY = defaults?.originY ?? DEFAULT_RECTS.originY;

  const charSize = resolveNodeSize(nodeSizes, "character", cardWidth, rootHeight);
  const rootSize = resolveNodeSize(nodeSizes, "root", rootWidth, rootHeight);

  const assetSizes = Array.from({ length: Math.max(0, assetCount) }, (_, idx) =>
    resolveNodeSize(nodeSizes, `asset_${idx}`, cardWidth, assetHeight),
  );
  const assetsRowWidth =
    assetSizes.length > 0
      ? assetSizes.reduce((sum, s) => sum + s.width, 0) + (assetSizes.length - 1) * colGap
      : 0;

  const sceneCols = Array.from({ length: Math.max(0, sceneCount) }, (_, i) => {
    const branch = resolveNodeSize(nodeSizes, `branch_${i}`, cardWidth, branchHeight);
    const start = resolveNodeSize(nodeSizes, `start_${i}`, cardWidth, frameHeight);
    const end = isIngredients
      ? null
      : resolveNodeSize(nodeSizes, `end_${i}`, cardWidth, frameHeight);
    const video = resolveNodeSize(nodeSizes, `video_${i}`, cardWidth, videoHeight);
    const colWidth = Math.max(
      branch.width,
      start.width,
      end ? end.width : 0,
      video.width,
    );
    return { branch, start, end, video, colWidth };
  });
  const totalScenesWidth =
    sceneCols.length > 0
      ? sceneCols.reduce((sum, col) => sum + col.colWidth, 0) + (sceneCols.length - 1) * colGap
      : 0;

  const outputEntries: Array<{ key: string; size: NodeRectSize }> = [];
  if (hasTimelinePreview) {
    outputEntries.push({
      key: TIMELINE_NODE_KEY,
      size: resolveNodeSize(nodeSizes, TIMELINE_NODE_KEY, timelineCardWidth, timelineHeight),
    });
  }
  if (hasRelease) {
    outputEntries.push({
      key: RELEASE_NODE_KEY,
      size: resolveNodeSize(nodeSizes, RELEASE_NODE_KEY, cardWidth, releaseHeight),
    });
  }
  const outputRowWidth =
    outputEntries.length > 0
      ? outputEntries.reduce((sum, item) => sum + item.size.width, 0) +
        (outputEntries.length - 1) * colGap
      : 0;

  const maxRowWidth = Math.max(
    charSize.width,
    rootSize.width,
    assetsRowWidth,
    totalScenesWidth,
    outputRowWidth,
  );
  const centerX = originX + maxRowWidth / 2;

  const positions: Record<string, CinemaFlowNodePosition> = {};
  let cursorY = originY;

  // Tier 0: Asset reference nodes (above Character)
  if (assetSizes.length > 0) {
    let cursorX = Math.round(centerX - assetsRowWidth / 2);
    let maxAssetH = 0;
    for (let i = 0; i < assetSizes.length; i++) {
      const size = assetSizes[i]!;
      positions[`asset_${i}`] = { x: cursorX, y: cursorY };
      cursorX += size.width + colGap;
      if (size.height > maxAssetH) maxAssetH = size.height;
    }
    cursorY += maxAssetH + rowGap;
  }

  // Tier 1: Character reference source node
  positions.character = {
    x: Math.round(centerX - charSize.width / 2),
    y: cursorY,
  };
  cursorY += charSize.height + rowGap;

  // Tier 2: Storyboard Root (merged with Image & Video Config)
  positions.root = {
    x: Math.round(centerX - rootSize.width / 2),
    y: cursorY,
  };
  let bottomY = cursorY + rootSize.height;

  // Tier 3..6: Scene columns in ascending scene order
  if (sceneCols.length > 0) {
    const tierBranchY = bottomY + rowGap;
    const maxBranchH = sceneCols.reduce((max, c) => Math.max(max, c.branch.height), 0);
    const tierStartY = tierBranchY + maxBranchH + rowGap;
    const maxStartH = sceneCols.reduce((max, c) => Math.max(max, c.start.height), 0);
    const tierEndY = tierStartY + maxStartH + rowGap;
    const maxEndH = isIngredients
      ? 0
      : sceneCols.reduce((max, c) => Math.max(max, c.end?.height ?? 0), 0);
    const tierVideoY = isIngredients
      ? tierStartY + maxStartH + rowGap
      : tierEndY + maxEndH + rowGap;
    const maxVideoH = sceneCols.reduce((max, c) => Math.max(max, c.video.height), 0);

    let colStartX = Math.round(centerX - totalScenesWidth / 2);
    for (let i = 0; i < sceneCols.length; i++) {
      const col = sceneCols[i]!;
      positions[`branch_${i}`] = {
        x: colStartX + Math.round((col.colWidth - col.branch.width) / 2),
        y: tierBranchY,
      };
      positions[`start_${i}`] = {
        x: colStartX + Math.round((col.colWidth - col.start.width) / 2),
        y: tierStartY,
      };
      if (!isIngredients && col.end) {
        positions[`end_${i}`] = {
          x: colStartX + Math.round((col.colWidth - col.end.width) / 2),
          y: tierEndY,
        };
      }
      positions[`video_${i}`] = {
        x: colStartX + Math.round((col.colWidth - col.video.width) / 2),
        y: tierVideoY,
      };
      colStartX += col.colWidth + colGap;
    }
    bottomY = tierVideoY + maxVideoH;
  }

  // Tier 7: Output nodes (`timeline_preview` and/or `release`) below video outputs
  if (outputEntries.length > 0) {
    const tierOutputY = bottomY + rowGap;
    let cursorX = Math.round(centerX - outputRowWidth / 2);
    for (const entry of outputEntries) {
      positions[entry.key] = { x: cursorX, y: tierOutputY };
      cursorX += entry.size.width + colGap;
    }
  }

  return positions;
}

/**
 * Measures live world-space card dimensions from the canvas DOM. Because
 * `offsetWidth` / `offsetHeight` ignore CSS `transform: scale(...)`, values
 * remain accurate at any zoom level.
 */
export function measureCanvasNodeSizes(
  container: HTMLElement | null,
): Record<string, NodeRectSize> {
  if (!container) return {};
  const sizes: Record<string, NodeRectSize> = {};
  const handles = container.querySelectorAll<HTMLElement>("[data-drag-node]");
  handles.forEach((handle) => {
    const key = handle.getAttribute("data-drag-node")?.trim();
    const card = handle.closest<HTMLElement>(".cf-node");
    if (!key || !card) return;
    const width = Math.round(card.offsetWidth);
    const height = Math.round(card.offsetHeight);
    if (width > 0 && height > 0) {
      sizes[key] = { width, height };
    }
  });
  return sizes;
}

/**
 * Computes pan & zoom transform to frame all active nodes (falling back to
 * legacy content bounds when positions are empty).
 */
export function computeFitViewTransform(params: {
  containerWidth: number;
  containerHeight: number;
  nodePositions: Record<string, CinemaFlowNodePosition>;
  nodeSizes?: Record<string, NodeRectSize>;
  activeKeys?: ReadonlyArray<string>;
  fallbackWidth: number;
  fallbackHeight: number;
  defaultCardWidth?: number;
  timelineCardWidth?: number;
  rootWidth?: number;
}): { x: number; y: number; zoom: number } {
  const {
    containerWidth,
    containerHeight,
    nodePositions,
    nodeSizes,
    activeKeys,
    fallbackWidth,
    fallbackHeight,
    defaultCardWidth = DEFAULT_RECTS.cardWidth,
    timelineCardWidth = DEFAULT_RECTS.timelineCardWidth,
    rootWidth = DEFAULT_RECTS.rootWidth,
  } = params;

  const keys = activeKeys ?? Object.keys(nodePositions);
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;

  for (const key of keys) {
    const pos = nodePositions[key];
    if (!pos) continue;
    const defaultW =
      key === "root"
        ? rootWidth
        : key === TIMELINE_NODE_KEY
          ? timelineCardWidth
          : defaultCardWidth;
    const defaultH =
      key === "root" || key === "character"
        ? DEFAULT_RECTS.rootHeight
        : key.startsWith("branch_")
          ? DEFAULT_RECTS.branchHeight
          : key.startsWith("video_")
            ? DEFAULT_RECTS.videoHeight
            : key === TIMELINE_NODE_KEY
              ? DEFAULT_RECTS.timelineHeight
              : key === RELEASE_NODE_KEY
                ? DEFAULT_RECTS.releaseHeight
                : key.startsWith("asset_")
                  ? DEFAULT_RECTS.assetHeight
                  : DEFAULT_RECTS.frameHeight;
    const size = resolveNodeSize(nodeSizes, key, defaultW, defaultH);
    if (pos.x < minX) minX = pos.x;
    if (pos.y < minY) minY = pos.y;
    if (pos.x + size.width > maxX) maxX = pos.x + size.width;
    if (pos.y + size.height > maxY) maxY = pos.y + size.height;
  }

  const padding = 40;
  if (!Number.isFinite(minX) || !Number.isFinite(minY)) {
    const scaleX = (containerWidth - padding * 2) / fallbackWidth;
    const scaleY = (containerHeight - padding * 2) / fallbackHeight;
    const zoom = Math.min(1.0, Math.max(0.2, Math.min(scaleX, scaleY)));
    const x = Math.max(20, (containerWidth - fallbackWidth * zoom) / 2);
    return { x, y: 24, zoom };
  }

  const contentW = Math.max(1, maxX - minX);
  const contentH = Math.max(1, maxY - minY);
  const scaleX = (containerWidth - padding * 2) / contentW;
  const scaleY = (containerHeight - padding * 2) / contentH;
  const zoom = Math.min(1.0, Math.max(0.2, Math.min(scaleX, scaleY)));
  const x = Math.round((containerWidth - contentW * zoom) / 2 - minX * zoom);
  const y = Math.round(Math.max(padding, (containerHeight - contentH * zoom) / 2) - minY * zoom);
  return { x, y, zoom };
}

/**
 * Builds deduplicated `video_{i} -> targetKey` edges in ascending scene order,
 * preserving all existing edges.
 */
export function buildAutoVideoTargetEdges(params: {
  sceneCount: number;
  targetKey: string;
  existingEdges: ReadonlyArray<CinemaFlowEdge>;
  createId: () => string;
}): CinemaFlowEdge[] {
  const { sceneCount, targetKey, existingEdges, createId } = params;
  const existingSources = new Set(
    existingEdges.filter((edge) => edge.to === targetKey).map((edge) => edge.from),
  );
  const additions: CinemaFlowEdge[] = [];
  for (let i = 0; i < sceneCount; i++) {
    const fromKey = `video_${i}`;
    if (!existingSources.has(fromKey)) {
      existingSources.add(fromKey);
      additions.push({ id: createId(), from: fromKey, to: targetKey });
    }
  }
  return additions.length > 0 ? [...existingEdges, ...additions] : [...existingEdges];
}

function mergeCandidatesByDeleted(
  localCandidates: CinemaFlowMediaRef[],
  serverCandidates: CinemaFlowMediaRef[],
  deletedPaths: ReadonlySet<string>,
): CinemaFlowMediaRef[] {
  const seen = new Set<string>();
  const merged: CinemaFlowMediaRef[] = [];
  for (const item of [...localCandidates, ...serverCandidates]) {
    const filePath = item.file_path?.trim();
    if (!filePath || deletedPaths.has(filePath) || seen.has(filePath)) continue;
    seen.add(filePath);
    merged.push(item);
  }
  return merged;
}

function toPersistedFrame(frame: CinemaFlowFrameState): CinemaFlowFrameState {
  return {
    prompt: frame.prompt,
    selected: frame.selected,
    selectedImages: frame.selectedImages,
    candidates: frame.candidates,
    isGenerating: false,
    error: frame.error ?? null,
    ...(frame.isExactVisualReuse ? { isExactVisualReuse: true } : {}),
  };
}

/**
 * Merges fresh server video/frame/asset media outputs onto current canvas state
 * for Timeline & Release Refresh while strictly preserving edges, scene order,
 * node positions, local selections, and unsaved local edits.
 */
export function mergeRefreshedProjectMedia(params: {
  prevScenes: CinemaFlowSceneState[];
  prevAssets: CinemaFlowAssetState[];
  serverScenes: CinemaFlowSceneState[];
  serverAssets: CinemaFlowAssetState[];
  lastSavedSnapshotObj: CinemaFlowProjectState;
  deletedPaths: ReadonlySet<string>;
  deletedAssetIds?: ReadonlySet<string>;
  activeTargets?: ReadonlySet<string>;
}): {
  scenes: CinemaFlowSceneState[];
  assets: CinemaFlowAssetState[];
  scenesChanged: boolean;
  assetsChanged: boolean;
  nextSavedSnapshotObj: CinemaFlowProjectState;
  savedSnapshotChanged: boolean;
} {
  const {
    prevScenes,
    prevAssets,
    serverScenes,
    serverAssets,
    lastSavedSnapshotObj,
    deletedPaths,
    deletedAssetIds,
    activeTargets,
  } = params;

  const serverSceneById = new Map<string, { scene: CinemaFlowSceneState; idx: number }>();
  serverScenes.forEach((scene, idx) => {
    const id = scene.plan?.id?.trim();
    if (id && !serverSceneById.has(id)) {
      serverSceneById.set(id, { scene, idx });
    }
  });
  const savedSceneById = new Map<string, CinemaFlowSceneState>();
  (lastSavedSnapshotObj.scenes ?? []).forEach((scene) => {
    const id = scene.plan?.id?.trim();
    if (id && !savedSceneById.has(id)) {
      savedSceneById.set(id, scene);
    }
  });

  let scenesChanged = false;
  let savedSnapshotChanged = false;
  const nextSavedScenes = (lastSavedSnapshotObj.scenes ?? []).map((s) => ({ ...s }));

  const nextScenes = prevScenes.map((localScene, i) => {
    const localId = localScene.plan?.id?.trim();
    const matched = (localId ? serverSceneById.get(localId) : undefined) ??
      (serverScenes[i] ? { scene: serverScenes[i]!, idx: i } : undefined);
    if (!matched) return localScene;

    const srvScene = matched.scene;
    const srvIdx = matched.idx;
    const savedScene = (localId ? savedSceneById.get(localId) : undefined) ?? nextSavedScenes[i];

    const mergeFrame = (
      localFrame: CinemaFlowFrameState,
      srvFrame: CinemaFlowFrameState,
      savedFrame: CinemaFlowFrameState | undefined,
      nodeTargetKey: string,
    ): { frame: CinemaFlowFrameState; changed: boolean } => {
      const mergedCandidates = mergeCandidatesByDeleted(
        localFrame.candidates ?? [],
        srvFrame.candidates ?? [],
        deletedPaths,
      );
      const srvSel =
        srvFrame.selected && !deletedPaths.has(srvFrame.selected.file_path)
          ? srvFrame.selected
          : null;
      const localSelPath = localFrame.selected?.file_path ?? null;
      const savedSelPath = savedFrame?.selected?.file_path ?? null;
      const localSelectionDirty = localSelPath !== savedSelPath;

      let nextSelected = localFrame.selected;
      if (!localSelectionDirty && srvSel && srvSel.file_path !== localSelPath) {
        nextSelected = srvSel;
      } else if (!localFrame.selected && srvSel) {
        nextSelected = srvSel;
      }

      const nextIsGenerating = Boolean(
        srvFrame.isGenerating || activeTargets?.has(nodeTargetKey),
      );
      const nextError = nextSelected ? null : (srvFrame.error ?? localFrame.error ?? null);

      const candidatesChanged =
        mergedCandidates.length !== localFrame.candidates.length ||
        mergedCandidates.some((c, idx) => c.file_path !== localFrame.candidates[idx]?.file_path);
      const selectedChanged =
        (nextSelected?.file_path ?? null) !== (localFrame.selected?.file_path ?? null);
      const statusChanged =
        Boolean(localFrame.isGenerating) !== nextIsGenerating ||
        (localFrame.error ?? null) !== nextError;

      if (!candidatesChanged && !selectedChanged && !statusChanged) {
        return { frame: localFrame, changed: false };
      }

      return {
        frame: {
          ...localFrame,
          candidates: mergedCandidates,
          selected: nextSelected,
          isGenerating: nextIsGenerating,
          error: nextError,
        },
        changed: true,
      };
    };

    const startMerged = mergeFrame(
      localScene.startFrame,
      srvScene.startFrame,
      savedScene?.startFrame,
      `${srvIdx}:startFrame`,
    );
    const endMerged = mergeFrame(
      localScene.endFrame,
      srvScene.endFrame,
      savedScene?.endFrame,
      `${srvIdx}:endFrame`,
    );

    // Video node refresh: update candidates + latest finalized video if not locally overridden
    const localVideo = localScene.video;
    const srvVideo = srvScene.video;
    const mergedVideoCandidates = mergeCandidatesByDeleted(
      localVideo.candidates ?? [],
      srvVideo.candidates ?? [],
      deletedPaths,
    );
    const localVidPath = localVideo.file_path?.trim() || null;
    const savedVidPath = savedScene?.video?.file_path?.trim() || null;
    const srvVidPath =
      srvVideo.file_path?.trim() && !deletedPaths.has(srvVideo.file_path.trim())
        ? srvVideo.file_path.trim()
        : null;
    const localVideoDirty = localVidPath !== savedVidPath;

    let nextVideoPath = localVideo.file_path;
    let nextMuseRecipient = localVideo.muse_recipient;
    let nextMuseName = localVideo.muse_name;

    if (srvVidPath && (!localVidPath || (!localVideoDirty && srvVidPath !== localVidPath))) {
      nextVideoPath = srvVidPath;
      nextMuseRecipient = srvVideo.muse_recipient ?? localVideo.muse_recipient;
      nextMuseName = srvVideo.muse_name ?? localVideo.muse_name;
    }

    const nextVideoRendering = Boolean(
      srvVideo.isRendering || activeTargets?.has(`${srvIdx}:video`),
    );
    const nextVideoError = nextVideoPath ? null : (srvVideo.error ?? localVideo.error ?? null);

    const videoCandidatesChanged =
      mergedVideoCandidates.length !== (localVideo.candidates ?? []).length ||
      mergedVideoCandidates.some(
        (c, idx) => c.file_path !== localVideo.candidates?.[idx]?.file_path,
      );
    const videoFieldsChanged =
      (nextVideoPath ?? null) !== (localVideo.file_path ?? null) ||
      (nextMuseName ?? null) !== (localVideo.muse_name ?? null) ||
      Boolean(localVideo.isRendering) !== nextVideoRendering ||
      (localVideo.error ?? null) !== nextVideoError;

    const videoChanged = videoCandidatesChanged || videoFieldsChanged;

    if (savedScene && nextSavedScenes[i]) {
      const updatedSavedScene: CinemaFlowSceneState = {
        ...savedScene,
        startFrame: toPersistedFrame(srvScene.startFrame),
        endFrame: toPersistedFrame(srvScene.endFrame),
        video: {
          ...savedScene.video,
          file_path: srvVidPath,
          muse_recipient: srvVideo.muse_recipient ?? savedScene.video.muse_recipient,
          muse_name: srvVideo.muse_name ?? savedScene.video.muse_name,
          candidates: (srvVideo.candidates ?? []).filter(
            (c) => c.file_path && !deletedPaths.has(c.file_path),
          ),
          isRendering: false,
          error: srvVideo.error ?? null,
        },
      };
      // Preserve local prompt strings inside savedScene if prompt wasn't dirty
      updatedSavedScene.startFrame.prompt = savedScene.startFrame.prompt;
      updatedSavedScene.endFrame.prompt = savedScene.endFrame.prompt;
      if (JSON.stringify(savedScene) !== JSON.stringify(updatedSavedScene)) {
        nextSavedScenes[i] = updatedSavedScene;
        savedSnapshotChanged = true;
      }
    }

    if (!startMerged.changed && !endMerged.changed && !videoChanged) {
      return localScene;
    }

    scenesChanged = true;
    return {
      ...localScene,
      startFrame: startMerged.frame,
      endFrame: endMerged.frame,
      video: videoChanged
        ? {
            ...localVideo,
            file_path: nextVideoPath,
            muse_recipient: nextMuseRecipient,
            muse_name: nextMuseName,
            candidates: mergedVideoCandidates,
            isRendering: nextVideoRendering,
            error: nextVideoError,
          }
        : localVideo,
    };
  });

  // Merge asset media + metadata updates while keeping unsaved local edits
  const serverAssetById = new Map(serverAssets.map((a) => [a.id, a]));
  const savedAssetById = new Map((lastSavedSnapshotObj.assets ?? []).map((a) => [a.id, a]));
  let assetsChanged = false;
  const nextSavedAssets: CinemaFlowAssetState[] = serverAssets.map((srvAsset) => ({
    ...srvAsset,
    selected:
      srvAsset.selected && !deletedPaths.has(srvAsset.selected.file_path)
        ? srvAsset.selected
        : null,
    candidates: (srvAsset.candidates ?? []).filter(
      (c) => c.file_path && !deletedPaths.has(c.file_path),
    ),
    isGenerating: false,
    error: srvAsset.error ?? null,
  }));
  if (
    JSON.stringify(lastSavedSnapshotObj.assets ?? []) !== JSON.stringify(nextSavedAssets)
  ) {
    savedSnapshotChanged = true;
  }

  const seenAssetIds = new Set<string>();
  const nextAssets: CinemaFlowAssetState[] = [];
  for (let idx = 0; idx < prevAssets.length; idx += 1) {
    const localAsset = prevAssets[idx]!;
    const srvAsset = serverAssetById.get(localAsset.id);
    const savedAsset = savedAssetById.get(localAsset.id);
    if (!srvAsset) {
      // Removed on server: drop if it existed in last saved snapshot and wasn't locally modified
      const localEdited =
        !savedAsset ||
        localAsset.nameVi !== savedAsset.nameVi ||
        localAsset.prompt !== savedAsset.prompt ||
        localAsset.kind !== savedAsset.kind ||
        (localAsset.selected?.file_path ?? null) !== (savedAsset.selected?.file_path ?? null);
      if (savedAsset && !localEdited) {
        assetsChanged = true;
        continue;
      }
      seenAssetIds.add(localAsset.id);
      nextAssets.push(localAsset);
      continue;
    }
    seenAssetIds.add(localAsset.id);
    const mergedCandidates = mergeCandidatesByDeleted(
      localAsset.candidates ?? [],
      srvAsset.candidates ?? [],
      deletedPaths,
    );
    const srvSel =
      srvAsset.selected && !deletedPaths.has(srvAsset.selected.file_path)
        ? srvAsset.selected
        : null;
    const localSelPath = localAsset.selected?.file_path ?? null;
    const savedSelPath = savedAsset?.selected?.file_path ?? null;
    const localDirty = localSelPath !== savedSelPath;
    const nextSelected =
      !localDirty && srvSel?.file_path !== localSelPath
        ? srvSel
        : (!localAsset.selected && srvSel ? srvSel : localAsset.selected);
    const nextNameVi =
      savedAsset && localAsset.nameVi === savedAsset.nameVi && srvAsset.nameVi !== localAsset.nameVi
        ? srvAsset.nameVi
        : localAsset.nameVi;
    const nextKind =
      savedAsset && localAsset.kind === savedAsset.kind && srvAsset.kind !== localAsset.kind
        ? srvAsset.kind
        : localAsset.kind;
    const nextPrompt =
      savedAsset && localAsset.prompt === savedAsset.prompt && srvAsset.prompt !== localAsset.prompt
        ? srvAsset.prompt
        : localAsset.prompt;
    const nextError = nextSelected ? null : (srvAsset.error ?? localAsset.error ?? null);

    const candsChanged =
      mergedCandidates.length !== (localAsset.candidates ?? []).length ||
      mergedCandidates.some((c, i) => c.file_path !== localAsset.candidates?.[i]?.file_path);
    const selChanged = (nextSelected?.file_path ?? null) !== localSelPath;
    const metaChanged =
      nextNameVi !== localAsset.nameVi ||
      nextKind !== localAsset.kind ||
      nextPrompt !== localAsset.prompt;
    const errChanged = (localAsset.error ?? null) !== nextError;
    if (!candsChanged && !selChanged && !metaChanged && !errChanged) {
      nextAssets.push(localAsset);
      continue;
    }

    assetsChanged = true;
    nextAssets.push({
      ...localAsset,
      nameVi: nextNameVi,
      kind: nextKind,
      prompt: nextPrompt,
      candidates: mergedCandidates,
      selected: nextSelected,
      error: nextError,
    });
  }

  for (const srvAsset of serverAssets) {
    if (seenAssetIds.has(srvAsset.id) || deletedAssetIds?.has(srvAsset.id)) continue;
    assetsChanged = true;
    nextAssets.push({
      ...srvAsset,
      selected:
        srvAsset.selected && !deletedPaths.has(srvAsset.selected.file_path)
          ? srvAsset.selected
          : null,
      candidates: (srvAsset.candidates ?? []).filter(
        (c) => c.file_path && !deletedPaths.has(c.file_path),
      ),
      isGenerating: false,
      error: srvAsset.error ?? null,
    });
  }

  return {
    scenes: nextScenes,
    assets: nextAssets,
    scenesChanged,
    assetsChanged,
    nextSavedSnapshotObj: savedSnapshotChanged
      ? {
          ...lastSavedSnapshotObj,
          scenes: nextSavedScenes,
          ...(lastSavedSnapshotObj.assets || nextSavedAssets.length > 0
            ? { assets: nextSavedAssets }
            : {}),
        }
      : lastSavedSnapshotObj,
    savedSnapshotChanged,
  };
}
