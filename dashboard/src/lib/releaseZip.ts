import type {
  CinemaFlowEdge,
  CinemaFlowNodePosition,
  CinemaFlowReleaseState,
  CinemaFlowSceneState,
} from "../types";

export const RELEASE_NODE_KEY = "release";

export function isReleaseNodeKey(key: string | null | undefined): boolean {
  return key === RELEASE_NODE_KEY;
}

/**
 * Compute a clean default position for the `release` node to the right of all video nodes.
 */
export function computeReleaseNodePosition(
  nodePositions: Record<string, CinemaFlowNodePosition>,
  sceneCount: number,
  cardWidth = 300,
  rootWidth = 360,
): CinemaFlowNodePosition {
  let maxX = 40;
  let targetY = 240;
  if (sceneCount > 0) {
    let sumY = 0;
    let count = 0;
    for (let i = 0; i < sceneCount; i++) {
      const vp = nodePositions[`video_${i}`];
      if (vp) {
        if (vp.x > maxX) maxX = vp.x;
        sumY += vp.y;
        count += 1;
      }
    }
    if (count > 0) targetY = Math.round(sumY / count);
  } else {
    const rootPos = nodePositions.root ?? { x: 40, y: 240 };
    maxX = rootPos.x + rootWidth;
    targetY = rootPos.y;
  }
  return {
    x: maxX + cardWidth + 90,
    y: targetY,
  };
}

/**
 * Reconcile Release node state, position, and video edges when a storyboard replaces all scenes.
 * Clears `videoEdges` so index-based `video_i` edges never point to wrong scenes in the new list.
 */
export function reconcileReleaseAfterStoryboardChange(params: {
  release: CinemaFlowReleaseState | null;
  nextPositions: Record<string, CinemaFlowNodePosition>;
  nextSceneCount: number;
  cardWidth?: number;
  rootWidth?: number;
}): {
  release: CinemaFlowReleaseState | null;
  nodePositions: Record<string, CinemaFlowNodePosition>;
  videoEdges: CinemaFlowEdge[];
} {
  const nodePositions = { ...params.nextPositions };
  if (params.release) {
    nodePositions[RELEASE_NODE_KEY] = computeReleaseNodePosition(
      nodePositions,
      params.nextSceneCount,
      params.cardWidth,
      params.rootWidth,
    );
  } else {
    delete nodePositions[RELEASE_NODE_KEY];
  }
  return {
    release: params.release,
    nodePositions,
    videoEdges: [],
  };
}

export interface ReleaseVideoItem {
  sceneIndex: number;
  nodeName: string;
  filePath: string;
  isFinalized: boolean;
}

export interface ResolvedReleaseZipEntry {
  sceneIndex: number;
  nodeName: string;
  filePath: string;
  zipFilename: string;
}

export interface StoreZipInput {
  filename: string;
  data: Uint8Array;
  modifiedAt?: Date;
}

/** Sanitize a base filename for cross-platform ZIP archives. */
export function sanitizeReleaseFilenameBase(name: string): string {
  const cleaned = name
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+|\.+$/g, "");
  return cleaned || "video";
}

/** Extract a file extension (with leading dot) from a media path, defaulting to `.mp4`. */
export function extractFileExtension(filePath: string): string {
  const clean = filePath.split(/[?#]/)[0]?.trim() ?? "";
  const slashIdx = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  const basename = slashIdx >= 0 ? clean.slice(slashIdx + 1) : clean;
  const dotIdx = basename.lastIndexOf(".");
  if (dotIdx > 0 && dotIdx < basename.length - 1) {
    const ext = basename.slice(dotIdx).toLowerCase();
    if (/^\.[a-z0-9]{1,10}$/.test(ext)) return ext;
  }
  return ".mp4";
}

/**
 * Collect video nodes connected into the `release` node, ordered by scene index.
 */
export function getConnectedReleaseVideos(
  scenes: Pick<CinemaFlowSceneState, "plan" | "video">[],
  videoEdges: CinemaFlowEdge[],
): ReleaseVideoItem[] {
  const connectedIndices = new Set<number>();
  for (const edge of videoEdges) {
    if (edge.to !== RELEASE_NODE_KEY) continue;
    const match = /^video_(\d+)$/.exec(edge.from);
    if (!match) continue;
    const idx = Number(match[1]);
    if (Number.isInteger(idx) && idx >= 0 && idx < scenes.length) {
      connectedIndices.add(idx);
    }
  }

  return Array.from(connectedIndices)
    .sort((a, b) => a - b)
    .map((sceneIndex) => {
      const scene = scenes[sceneIndex]!;
      const rawId = scene.plan?.id?.trim();
      const nodeName = `${rawId || `S${sceneIndex + 1}`}_VIDEO`;
      const filePath = typeof scene.video?.file_path === "string" ? scene.video.file_path.trim() : "";
      return {
        sceneIndex,
        nodeName,
        filePath,
        isFinalized: filePath.length > 0,
      };
    });
}

/**
 * Resolve finalized video entries connected to Release with deduplicated filenames.
 */
export function resolveReleaseZipEntries(
  scenes: Pick<CinemaFlowSceneState, "plan" | "video">[],
  videoEdges: CinemaFlowEdge[],
): ResolvedReleaseZipEntry[] {
  const items = getConnectedReleaseVideos(scenes, videoEdges).filter((item) => item.isFinalized);
  const usedNames = new Set<string>();
  const resolved: ResolvedReleaseZipEntry[] = [];

  for (const item of items) {
    const base = sanitizeReleaseFilenameBase(item.nodeName);
    const ext = extractFileExtension(item.filePath);
    let candidate = `${base}${ext}`;
    let suffix = 2;
    while (usedNames.has(candidate.toLowerCase())) {
      candidate = `${base}_${suffix}${ext}`;
      suffix += 1;
    }
    usedNames.add(candidate.toLowerCase());
    resolved.push({
      sceneIndex: item.sceneIndex,
      nodeName: item.nodeName,
      filePath: item.filePath,
      zipFilename: candidate,
    });
  }

  return resolved;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function toDosDateTime(date: Date): { dosTime: number; dosDate: number } {
  const year = Math.max(1980, date.getFullYear());
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const hours = date.getHours();
  const minutes = date.getMinutes();
  const seconds = Math.floor(date.getSeconds() / 2);
  const dosTime = ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | (seconds & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f);
  return { dosTime, dosDate };
}

/**
 * Build an uncompressed (STORE, method 0) ZIP archive in memory.
 * Video files (MP4/MOV/WebM) are already compressed, so STORE avoids CPU/memory overhead.
 */
export function buildStoreZip(entries: StoreZipInput[]): Uint8Array {
  const encoder = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.filename);
    const data = entry.data;
    const crc = crc32(data);
    const { dosTime, dosDate } = toDosDateTime(entry.modifiedAt ?? new Date());

    // Local file header (30 bytes + filename)
    const localHeader = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(localHeader.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true); // version needed to extract (2.0)
    lv.setUint16(6, 0x0800, true); // UTF-8 filename flag
    lv.setUint16(8, 0, true); // compression method: 0 (STORE)
    lv.setUint16(10, dosTime, true);
    lv.setUint16(12, dosDate, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, data.length, true);
    lv.setUint32(22, data.length, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true); // extra field length
    localHeader.set(nameBytes, 30);

    localParts.push(localHeader, data);

    // Central directory header (46 bytes + filename)
    const centralHeader = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(centralHeader.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true); // version made by
    cv.setUint16(6, 20, true); // version needed
    cv.setUint16(8, 0x0800, true); // UTF-8 filename flag
    cv.setUint16(10, 0, true); // compression method: 0 (STORE)
    cv.setUint16(12, dosTime, true);
    cv.setUint16(14, dosDate, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, data.length, true);
    cv.setUint32(24, data.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true); // extra field length
    cv.setUint16(32, 0, true); // file comment length
    cv.setUint16(34, 0, true); // disk number start
    cv.setUint16(36, 0, true); // internal file attributes
    cv.setUint32(38, 0, true); // external file attributes
    cv.setUint32(42, offset, true); // relative offset of local header
    centralHeader.set(nameBytes, 46);

    centralParts.push(centralHeader);
    offset += localHeader.length + data.length;
  }

  let centralSize = 0;
  for (const part of centralParts) centralSize += part.length;

  // End of central directory record (22 bytes)
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);

  const totalLength = offset + centralSize + eocd.length;
  const out = new Uint8Array(totalLength);
  let cursor = 0;
  for (const part of localParts) {
    out.set(part, cursor);
    cursor += part.length;
  }
  for (const part of centralParts) {
    out.set(part, cursor);
    cursor += part.length;
  }
  out.set(eocd, cursor);
  return out;
}
