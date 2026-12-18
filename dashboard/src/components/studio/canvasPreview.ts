import type {
  CinemaFlowAssetState,
  CinemaFlowCharacterState,
  CinemaFlowEdge,
  CinemaFlowMediaRef,
  CinemaFlowSceneState,
} from "../../types";

export interface CanvasPreviewMedia {
  file_path: string;
  type: "image" | "video";
  title: string;
  museName?: string;
  nodeKey?: string;
  nodeLabel?: string;
  isCandidate?: boolean;
}

function isCharacterStateList(
  items: ReadonlyArray<CinemaFlowMediaRef | CinemaFlowCharacterState>,
): items is CinemaFlowCharacterState[] {
  return items.length > 0 && "images" in items[0]! && Array.isArray(items[0]!.images);
}

export function canvasPreviewImages(
  characters: CinemaFlowMediaRef[] | CinemaFlowCharacterState[],
  scenes: CinemaFlowSceneState[],
  assets: CinemaFlowAssetState[] = [],
  opts?: { isIngredients?: boolean },
): CanvasPreviewMedia[] {
  const images: CanvasPreviewMedia[] = [];
  const add = (
    nodeKey: string,
    nodeLabel: string,
    selectedMedia: (CinemaFlowMediaRef | null | undefined)[],
    candidateMedia: (CinemaFlowMediaRef | null | undefined)[],
    getTitle: (index: number, isCand: boolean) => string,
  ) => {
    const seen = new Set<string>();
    let count = 0;
    const pushItem = (item: CinemaFlowMediaRef | null | undefined, isCandidate: boolean) => {
      if (!item?.file_path?.trim() || seen.has(item.file_path)) return;
      seen.add(item.file_path);
      images.push({
        file_path: item.file_path,
        type: "image",
        title: getTitle(count, isCandidate),
        museName: item.muse_name,
        nodeKey,
        nodeLabel,
        isCandidate,
      });
      count += 1;
    };
    selectedMedia.forEach((item) => pushItem(item, false));
    candidateMedia.forEach((item) => pushItem(item, true));
  };
  if (isCharacterStateList(characters)) {
    characters.forEach((char) =>
      add(char.id, char.nameVi, char.images, [], (index) => `${char.nameVi} #${index + 1}`),
    );
  } else {
    add("characters", "Characters", characters, [], (index) => `Character #${index + 1}`);
  }
  assets.forEach((asset, index) =>
    add(
      `asset_${index}`,
      asset.nameVi,
      [asset.selected],
      asset.candidates,
      (n, isCand) => (!isCand && n === 0 ? asset.nameVi : `${asset.nameVi} #${n}`),
    ),
  );
  const frameTypes = opts?.isIngredients ? (["start"] as const) : (["start", "end"] as const);
  scenes.forEach((scene, index) => {
    for (const frameType of frameTypes) {
      const frame = frameType === "start" ? scene.startFrame : scene.endFrame;
      const label =
        opts?.isIngredients && frameType === "start"
          ? `${scene.plan.id}_IMAGES`
          : `${scene.plan.id}_${frameType.toUpperCase()}`;
      const selectedMedia =
        frameType === "start" && Array.isArray(frame.selectedImages) && frame.selectedImages.length > 0
          ? frame.selectedImages
          : [frame.selected];
      add(
        `${frameType}_${index}`,
        label,
        selectedMedia,
        frame.candidates,
        (n, isCand) => {
          if (!isCand) {
            return selectedMedia.length > 1 ? `${label} #${n + 1}` : label;
          }
          return `${label} #${n === 0 ? 1 : n}`;
        },
      );
    }
  });
  return images;
}

export function canvasPreviewVideos(scenes: CinemaFlowSceneState[]): CanvasPreviewMedia[] {
  const videos: CanvasPreviewMedia[] = [];
  scenes.forEach((scene, index) => {
    const nodeKey = `video_${index}`;
    const nodeLabel = `${scene.plan.id}_VIDEO`;
    const selected: CinemaFlowMediaRef | null = scene.video.file_path?.trim()
      ? {
          id: `selected_video_${index}`,
          file_path: scene.video.file_path,
          muse_recipient: scene.video.muse_recipient,
          muse_name: scene.video.muse_name,
        }
      : null;
    const media = [selected, ...(scene.video.candidates ?? [])];
    const seen = new Set<string>();
    media.forEach((item, mediaIndex) => {
      if (!item?.file_path?.trim() || seen.has(item.file_path)) return;
      seen.add(item.file_path);
      videos.push({
        file_path: item.file_path,
        type: "video",
        title: mediaIndex === 0 ? `${scene.plan.id} Video` : `${nodeLabel} #${mediaIndex}`,
        museName: item.muse_name,
        nodeKey,
        nodeLabel,
        isCandidate: mediaIndex > 0,
      });
    });
  });
  return videos;
}

function buildPreviewGallery(
  items: CanvasPreviewMedia[],
  current: CanvasPreviewMedia,
  mediaType: "image" | "video",
  opts?: { wrap?: boolean },
) {
  const wrap = opts?.wrap ?? true;
  const matches = (item: CanvasPreviewMedia) => item.file_path === current.file_path &&
    (current.nodeKey === undefined || item.nodeKey === current.nodeKey);
  let index = items.findIndex(item => matches(item) && item.title === current.title);
  if (index < 0) index = items.findIndex(matches);
  const gallery = current.type !== mediaType ? [] : index < 0 ? [current, ...items] : items;
  index = current.type === mediaType ? Math.max(0, index) : -1;

  const groups = new Map<string, {key: string; label: string; first: CanvasPreviewMedia; count: number}>();
  let imageIndex = 0;
  let activeKey: string | undefined;
  gallery.forEach((item, position) => {
    const key = item.nodeKey ?? `${mediaType}-${position}`;
    const node = groups.get(key) ?? {key, label: item.nodeLabel ?? item.title, first: item, count: 0};
    if (position === index) {
      activeKey = key;
      imageIndex = node.count;
    }
    node.count += 1;
    groups.set(key, node);
  });
  const nodes = [...groups.values()];
  const previous = wrap
    ? (gallery.length > 1 ? gallery[(index + gallery.length - 1) % gallery.length] : undefined)
    : (index > 0 ? gallery[index - 1] : undefined);
  const next = wrap
    ? (gallery.length > 1 ? gallery[(index + 1) % gallery.length] : undefined)
    : (index >= 0 && index < gallery.length - 1 ? gallery[index + 1] : undefined);
  return {
    items: gallery, index, nodes, activeKey, imageIndex, imageCount: activeKey ? groups.get(activeKey)?.count : 0,
    previous,
    next,
  };
}

export function previewImageGallery(
  items: CanvasPreviewMedia[],
  current: CanvasPreviewMedia,
  opts?: { wrap?: boolean },
) {
  return buildPreviewGallery(items, current, "image", opts);
}

/**
 * Returns the full display label for an adjacent Ingredients preview item:
 * image title when sharing the same node, or full node name when from another node.
 */
export function getPreviewNeighborLabel(
  neighbor: CanvasPreviewMedia,
  current: CanvasPreviewMedia,
): string {
  const isSameNode = Boolean(
    neighbor.nodeKey && current.nodeKey && neighbor.nodeKey === current.nodeKey,
  );
  return isSameNode ? neighbor.title : (neighbor.nodeLabel ?? neighbor.title);
}

export function previewVideoGallery(items: CanvasPreviewMedia[], current: CanvasPreviewMedia) {
  return buildPreviewGallery(items, current, "video");
}

export function candidateIndexAfterDeletion(remaining: CinemaFlowMediaRef[], deletedIndex: number): number {
  const next = remaining.findIndex((candidate, index) => index >= deletedIndex && candidate.file_path?.trim());
  if (next >= 0) return next;
  for (let index = remaining.length - 1; index >= 0; index--) {
    if (remaining[index]?.file_path?.trim()) return index;
  }
  return -1;
}

export type ImageCandidateTarget =
  | {kind: "frame"; sceneIndex: number; frameType: "start" | "end"; candidateIndex: number}
  | {kind: "asset"; assetIndex: number; candidateIndex: number};

export function candidateImageTitle(target: ImageCandidateTarget): string {
  const label = target.kind === "asset" ? `Asset ${target.assetIndex + 1}` : `S${String(target.sceneIndex + 1).padStart(2, "0")}_${target.frameType.toUpperCase()}`;
  return `${label} #${target.candidateIndex + 1}`;
}

export function canvasFrameCandidatePreviews(
  scenes: CinemaFlowSceneState[],
  opts?: { isIngredients?: boolean },
) {
  const frameTypes = opts?.isIngredients ? (["start"] as const) : (["start", "end"] as const);
  return scenes.flatMap((scene, sceneIndex) => frameTypes.flatMap(frameType => {
    const nodeLabel =
      opts?.isIngredients && frameType === "start"
        ? `${scene.plan.id}_IMAGES`
        : `${scene.plan.id}_${frameType.toUpperCase()}`;
    return scene[frameType === "start" ? "startFrame" : "endFrame"].candidates.map((candidate, candidateIndex) => {
      const target = {kind: "frame" as const, sceneIndex, frameType, candidateIndex, candidate};
      return {...target, file_path: candidate.file_path, type: "image" as const, title: candidateImageTitle(target), museName: candidate.muse_name, nodeKey: `${frameType}_${sceneIndex}`, nodeLabel};
    }).filter(item => item.file_path?.trim());
  }));
}

export function canvasVideoCandidatePreviews(scenes: CinemaFlowSceneState[]) {
  return scenes.flatMap((scene, sceneIndex) =>
    (scene.video.candidates ?? []).map((candidate, candidateIndex) => {
      const nodeLabel = `${scene.plan.id}_VIDEO`;
      return {
        kind: "video" as const,
        sceneIndex,
        candidateIndex,
        candidate,
        file_path: candidate.file_path,
        type: "video" as const,
        title: `${nodeLabel} #${candidateIndex + 1}`,
        museName: candidate.muse_name,
        nodeKey: `video_${sceneIndex}`,
        nodeLabel,
      };
    }).filter(item => item.file_path?.trim()),
  );
}

export function canvasAssetCandidatePreviews(assets: CinemaFlowAssetState[]) {
  return assets.flatMap((asset, assetIndex) => asset.candidates.map((candidate, candidateIndex) => {
    const target = {kind: "asset" as const, assetIndex, candidateIndex, candidate};
    return {...target, file_path: candidate.file_path, type: "image" as const, title: candidateImageTitle(target), museName: candidate.muse_name, nodeKey: `asset_${assetIndex}`, nodeLabel: asset.nameVi};
  }).filter(item => item.file_path?.trim()));
}

export function canvasPreviewObjective(
  media: CanvasPreviewMedia,
  scenes: CinemaFlowSceneState[],
  assets: CinemaFlowAssetState[] = [],
  characters: CinemaFlowCharacterState[] = [],
) {
  if (media.nodeKey && /^character(?:_\d+|_[A-Za-z0-9-]+)?$/.test(media.nodeKey)) {
    const char = characters.find((c) => c.id === media.nodeKey);
    const prompt = char?.prompt?.trim() ?? "";
    return {
      prompt,
      mediaKey: JSON.stringify(
        char ? [media.type, "character", char.id] : [media.type, "character", null, media.file_path],
      ),
    };
  }
  const [nodeType, index] = media.nodeKey?.split("_") ?? [];
  const scene = scenes[Number(index)];
  const asset = nodeType === "asset" ? assets[Number(index)] : undefined;

  let prompt = asset?.prompt ?? "";
  if (scene) {
    if (nodeType === "start") prompt = scene.startFrame.prompt;
    if (nodeType === "end") prompt = scene.endFrame.prompt;
    if (nodeType === "video") prompt = scene.video.customVideoPrompt ?? scene.plan.videoPrompt;
  }
  const nodeId = asset?.id ?? scene?.plan.id;
  return {
    prompt: prompt.trim(),
    mediaKey: JSON.stringify(nodeId
      ? [media.type, nodeType, nodeId]
      : [media.type, nodeType, null, media.file_path]),
  };
}

/** Returns `nodeKey` (`character_*`, `asset_N`, `start_N`, or `end_N`) when `media` is an image on an unapproved node, else null. */
export function getUnapprovedImageNodeKey(
  media: CanvasPreviewMedia | null | undefined,
  scenes: CinemaFlowSceneState[],
  assets: CinemaFlowAssetState[] = [],
): string | null {
  if (!media || media.type !== "image" || !media.nodeKey) return null;
  if (media.nodeKey === "characters" || media.nodeKey === "character") {
    return "character";
  }
  if (/^character(?:_\d+|_[A-Za-z0-9-]+)$/.test(media.nodeKey)) {
    return media.nodeKey;
  }
  const match = /^(asset|start|end)_(\d+)$/.exec(media.nodeKey);
  if (!match) return null;
  const kind = match[1];
  const index = Number(match[2]);
  if (!Number.isInteger(index) || index < 0) return null;
  if (kind === "asset") {
    const asset = assets[index];
    if (!asset) return null;
    return asset.selected?.file_path?.trim() ? null : media.nodeKey;
  }
  const scene = scenes[index];
  if (!scene) return null;
  const frame = kind === "start" ? scene.startFrame : scene.endFrame;
  return frame.selected?.file_path?.trim() ? null : media.nodeKey;
}

/** Appends a newly generated candidate to the end of `existing`, deduplicating only by candidate id. */
export function appendCandidateToNode(
  existing: CinemaFlowMediaRef[],
  incoming: CinemaFlowMediaRef,
): CinemaFlowMediaRef[] {
  if (incoming.id && existing.some((c) => c.id === incoming.id)) {
    return existing;
  }
  return [...existing, incoming];
}

export interface PreviousFrameNodePreview {
  nodeKey: string;
  nodeLabel: string;
  file_path: string | null;
  museName?: string;
  isApproved: boolean;
}

/**
 * Resolves the previous shot-frame node's image for side-by-side comparison in an image preview modal.
 * Returns null for Shot 1 Start (`start_0`), non-frame nodes (`characters`, `asset_*`), and non-image previews.
 */
export function getPreviousFrameNodePreview(
  media: CanvasPreviewMedia | null | undefined,
  scenes: CinemaFlowSceneState[],
  imageEdges: CinemaFlowEdge[] = [],
  opts?: { isIngredients?: boolean },
): PreviousFrameNodePreview | null {
  if (!media || media.type !== "image" || !media.nodeKey) return null;
  const match = /^(start|end)_(\d+)$/.exec(media.nodeKey);
  if (!match) return null;
  const frameType = match[1] as "start" | "end";
  const sceneIndex = Number(match[2]);
  if (!Number.isInteger(sceneIndex) || sceneIndex < 0 || !scenes[sceneIndex]) return null;
  if (opts?.isIngredients) {
    if (frameType === "end") return null;
    const incomingStartKeys = imageEdges
      .filter((edge) => edge.to === media.nodeKey && edge.from !== media.nodeKey)
      .map((edge) => edge.from)
      .filter((fromKey) => {
        const m = /^start_(\d+)$/.exec(fromKey);
        return Boolean(m && scenes[Number(m[1])]);
      });
    const prevKey = incomingStartKeys[0];
    if (!prevKey) return null;
    const prevMatch = /^start_(\d+)$/.exec(prevKey);
    if (!prevMatch) return null;
    const prevScene = scenes[Number(prevMatch[1])];
    if (!prevScene) return null;
    const prevFrame = prevScene.startFrame;
    const selected =
      (Array.isArray(prevFrame.selectedImages) && prevFrame.selectedImages.find((c) => c.file_path?.trim())) ||
      (prevFrame.selected?.file_path?.trim() ? prevFrame.selected : null);
    const fallbackCandidate = selected ? null : (prevFrame.candidates.find((c) => c.file_path?.trim()) ?? null);
    const resolved = selected ?? fallbackCandidate;
    return {
      nodeKey: prevKey,
      nodeLabel: `${prevScene.plan.id}_IMAGES`,
      file_path: resolved?.file_path ?? null,
      museName: resolved?.muse_name,
      isApproved: Boolean(selected),
    };
  }
  if (sceneIndex === 0 && frameType === "start") return null;

  const fallbackKey = frameType === "end" ? `start_${sceneIndex}` : `end_${sceneIndex - 1}`;
  const incomingFrameKeys = imageEdges
    .filter((edge) => edge.to === media.nodeKey && edge.from !== media.nodeKey)
    .map((edge) => edge.from)
    .filter((fromKey) => {
      const m = /^(start|end)_(\d+)$/.exec(fromKey);
      return Boolean(m && scenes[Number(m[2])]);
    });

  const prevKey = incomingFrameKeys.includes(fallbackKey)
    ? fallbackKey
    : (incomingFrameKeys[0] ?? fallbackKey);
  const prevMatch = /^(start|end)_(\d+)$/.exec(prevKey);
  if (!prevMatch) return null;
  const prevType = prevMatch[1] as "start" | "end";
  const prevIndex = Number(prevMatch[2]);
  const prevScene = scenes[prevIndex];
  if (!prevScene) return null;

  const prevFrame = prevType === "start" ? prevScene.startFrame : prevScene.endFrame;
  const selected = prevFrame.selected?.file_path?.trim() ? prevFrame.selected : null;
  const fallbackCandidate = selected ? null : (prevFrame.candidates.find((c) => c.file_path?.trim()) ?? null);
  const resolved = selected ?? fallbackCandidate;

  return {
    nodeKey: prevKey,
    nodeLabel: `${prevScene.plan.id}_${prevType.toUpperCase()}`,
    file_path: resolved?.file_path ?? null,
    museName: resolved?.muse_name,
    isApproved: Boolean(selected),
  };
}

export type MediaOrientation = "landscape" | "portrait" | "square";

export interface MediaDimensions {
  width: number;
  height: number;
}

export interface PreviewStageLayout {
  width: number;
  height: number;
  orientation: MediaOrientation;
  aspectW: number;
  aspectH: number;
  sideBySideObjective: boolean;
  arrowMode: "outside" | "overlay";
  dialogWidth: number | null;
}

const DEFAULT_FALLBACK_DIMS: MediaDimensions = { width: 16, height: 9 };

function isValidDimensions(dims: MediaDimensions | null | undefined): dims is MediaDimensions {
  return Boolean(
    dims &&
      Number.isFinite(dims.width) &&
      Number.isFinite(dims.height) &&
      dims.width > 0 &&
      dims.height > 0,
  );
}

/** Classifies natural media dimensions as landscape, portrait, or square. */
export function detectMediaOrientation(dims: MediaDimensions | null | undefined): MediaOrientation {
  if (!isValidDimensions(dims)) return "landscape";
  const ratio = dims.width / dims.height;
  if (ratio >= 0.92 && ratio <= 1.08) return "square";
  return ratio > 1.08 ? "landscape" : "portrait";
}

/** Parses aspect strings such as "9:16", "16:9", "1:1", or "4:5" into dimensions. */
export function parseAspectRatioDimensions(aspectRatio: string | null | undefined): MediaDimensions | null {
  if (!aspectRatio) return null;
  const match = /^\s*(\d+(?:\.\d+)?)\s*[:/x]\s*(\d+(?:\.\d+)?)\s*$/i.exec(aspectRatio);
  if (!match) return null;
  const width = Number(match[1]);
  const height = Number(match[2]);
  return isValidDimensions({ width, height }) ? { width, height } : null;
}

/**
 * Computes exact aspect-matched media frame dimensions and dialog width for the
 * CinemaFlow preview dialog across desktop and mobile viewports.
 */
export function computePreviewStageFrame(opts: {
  naturalDims: MediaDimensions | null | undefined;
  fallbackAspectRatio?: string | null;
  viewportWidth: number;
  viewportHeight: number;
  hasObjective: boolean;
  hasPrevNodeOpen: boolean;
  hasSideArrows?: boolean;
  navItemCount?: number;
}): PreviewStageLayout {
  const vw = Math.max(320, Math.round(opts.viewportWidth || 1280));
  const vh = Math.max(460, Math.round(opts.viewportHeight || 800));
  const isDesktop = vw >= 860;

  const dims = isValidDimensions(opts.naturalDims)
    ? opts.naturalDims
    : (parseAspectRatioDimensions(opts.fallbackAspectRatio) ?? DEFAULT_FALLBACK_DIMS);
  const ratio = dims.width / dims.height;
  const orientation = detectMediaOrientation(dims);

  const hasArrows = Boolean(opts.hasSideArrows);
  const arrowMode: "outside" | "overlay" =
    isDesktop || orientation !== "landscape" ? "outside" : "overlay";
  const arrowGutter = hasArrows && arrowMode === "outside" ? (isDesktop ? 76 : 68) : 0;

  const navCount = Math.max(0, opts.navItemCount ?? 0);
  const itemsPerRow = isDesktop ? 8 : 4;
  const estimatedNavRows = navCount >= 2 ? Math.max(1, Math.ceil(navCount / itemsPerRow)) : 0;
  const navExtraHeight = Math.max(0, estimatedNavRows - 1) * (isDesktop ? 32 : 28);

  const dialogPadX = isDesktop ? 28 : 20;
  const prevPaneW =
    isDesktop && opts.hasPrevNodeOpen
      ? Math.round(Math.min(260, Math.max(190, vw * 0.19)))
      : 0;
  const prevGap = prevPaneW > 0 ? 12 : 0;

  // Desktop portrait & square place Objective beside the image to avoid tall vertical stacking.
  let sideBySideObjective =
    isDesktop && opts.hasObjective && (orientation === "portrait" || orientation === "square");
  let objColW = sideBySideObjective
    ? Math.round(
        prevPaneW > 0
          ? Math.min(350, Math.max(250, vw * 0.24))
          : Math.min(400, Math.max(290, vw * 0.27)),
      )
    : 0;
  let objGap = sideBySideObjective ? 12 : 0;

  const maxDesktopDialogW = Math.round(Math.min(vw * 0.94, 1180));
  if (
    sideBySideObjective &&
    maxDesktopDialogW - dialogPadX - prevPaneW - prevGap - arrowGutter - objGap - objColW < 220
  ) {
    sideBySideObjective = false;
    objColW = 0;
    objGap = 0;
  }

  let maxStageW: number;
  let maxStageH: number;
  if (isDesktop) {
    const horizontalUsed = dialogPadX + prevPaneW + prevGap + arrowGutter + objGap + objColW;
    const rawAvailW = maxDesktopDialogW - horizontalUsed;
    maxStageW =
      orientation === "landscape" && !opts.hasPrevNodeOpen
        ? Math.min(rawAvailW, 780)
        : rawAvailW;
    maxStageW = Math.max(200, maxStageW);

    if (sideBySideObjective) {
      const capH = orientation === "square" ? 480 : 560;
      maxStageH = Math.max(220, Math.min(vh * 0.64, vh - 220 - navExtraHeight, capH));
    } else {
      const reservedVertical = (opts.hasObjective ? 320 : 210) + navExtraHeight;
      maxStageH = Math.max(190, Math.min(vh * 0.56, vh - reservedVertical));
    }
  } else {
    const mobileDialogW = Math.min(vw - 16, 720);
    maxStageW = Math.max(160, mobileDialogW - dialogPadX - arrowGutter);
    if (orientation === "portrait") {
      maxStageH = Math.max(175, Math.min(vh * 0.36, 300) - Math.min(36, navExtraHeight * 0.4));
    } else if (orientation === "square") {
      maxStageH = Math.max(175, Math.min(vh * 0.37, 300));
    } else {
      maxStageH = Math.max(150, Math.min(vh * 0.34, 280));
    }
  }

  let width = maxStageW;
  let height = width / ratio;
  if (height > maxStageH) {
    height = maxStageH;
    width = height * ratio;
  }
  if (width > maxStageW) {
    width = maxStageW;
    height = width / ratio;
  }

  const fittedW = Math.max(1, Math.round(width));
  const fittedH = Math.max(1, Math.round(height));

  let dialogWidth: number | null = null;
  if (isDesktop) {
    const stageTotalW = fittedW + arrowGutter;
    const contentW = sideBySideObjective
      ? prevPaneW + prevGap + stageTotalW + objGap + objColW
      : Math.max(opts.hasObjective ? 460 : 380, prevPaneW + prevGap + stageTotalW);
    dialogWidth = Math.min(maxDesktopDialogW, Math.max(380, dialogPadX + contentW));
  }

  return {
    width: fittedW,
    height: fittedH,
    orientation,
    aspectW: dims.width,
    aspectH: dims.height,
    sideBySideObjective,
    arrowMode,
    dialogWidth,
  };
}

/**
 * Computes candidate progress counts (`ready / total`) so deleting received
 * candidates while agents are still submitting preserves the true pending count.
 */
export function computeNodeCandidateProgress(opts: {
  readyCount: number;
  expectedTotal: number;
  completedCount?: number;
}): { ready: number; total: number; pending: number } {
  const ready = Math.max(0, Math.floor(opts.readyCount));
  const expected = Math.max(1, Math.floor(opts.expectedTotal));
  const completed =
    opts.completedCount !== undefined && Number.isFinite(opts.completedCount)
      ? Math.max(0, Math.floor(opts.completedCount))
      : ready;
  const pending = Math.max(0, expected - completed);
  const total = Math.max(ready, ready + pending);
  return { ready, total, pending };
}

/** Filters out candidates explicitly deleted by the user (by id or file_path). */
export function filterDeletedMediaRefs(
  items: CinemaFlowMediaRef[],
  deletedIds?: ReadonlySet<string>,
  deletedPaths?: ReadonlySet<string>,
): CinemaFlowMediaRef[] {
  if ((!deletedIds || deletedIds.size === 0) && (!deletedPaths || deletedPaths.size === 0)) {
    return items;
  }
  return items.filter(
    (item) =>
      (!deletedIds || !deletedIds.has(item.id)) &&
      (!deletedPaths || !item.file_path || !deletedPaths.has(item.file_path)),
  );
}
