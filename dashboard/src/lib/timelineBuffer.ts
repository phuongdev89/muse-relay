export const DEFAULT_TIMELINE_BUFFER_MAX_BYTES = 128 * 1024 * 1024; // 128 MB

export interface BufferPriorityItem {
  index: number;
  filePath: string;
  priority: 0 | 1 | 2;
}

/**
 * Compute pre-buffering priority order around `anchorIndex`:
 * - Priority 0: `anchorIndex` (active / latest scrubbed clip)
 * - Priority 1: `anchorIndex + 1` and `anchorIndex - 1` (immediate neighbors)
 * - Priority 2: remaining clips sorted by distance from `anchorIndex`
 */
export function computeBufferPriorityOrder(
  segmentPaths: string[],
  anchorIndex: number,
): BufferPriorityItem[] {
  if (segmentPaths.length === 0) return [];
  const safeAnchor = Math.min(Math.max(0, anchorIndex), segmentPaths.length - 1);
  const seenPaths = new Set<string>();
  const result: BufferPriorityItem[] = [];

  const pushIfValid = (idx: number, priority: 0 | 1 | 2) => {
    if (idx < 0 || idx >= segmentPaths.length) return;
    const filePath = segmentPaths[idx]!;
    if (!filePath || seenPaths.has(filePath)) return;
    seenPaths.add(filePath);
    result.push({ index: idx, filePath, priority });
  };

  pushIfValid(safeAnchor, 0);
  pushIfValid(safeAnchor + 1, 1);
  pushIfValid(safeAnchor - 1, 1);

  for (let dist = 2; dist < segmentPaths.length; dist++) {
    pushIfValid(safeAnchor + dist, 2);
    pushIfValid(safeAnchor - dist, 2);
  }

  return result;
}

export interface TimelineBlobCacheEntry {
  filePath: string;
  blobUrl: string;
  sizeBytes: number;
  lastUsedAt: number;
}

export interface TimelineBlobCacheStats {
  count: number;
  totalBytes: number;
  maxBytes: number;
}

/**
 * Memory-bounded LRU cache for pre-buffered video `blob:` URLs.
 * Protects the active clip and its immediate neighbors from eviction.
 */
export class TimelineBlobCache {
  private readonly maxBytes: number;
  private readonly entries = new Map<string, TimelineBlobCacheEntry>();
  private totalBytes = 0;
  private clock = 0;
  private readonly createUrl: (blob: Blob) => string;
  private readonly revokeUrl: (url: string) => void;

  constructor(options?: {
    maxBytes?: number;
    createUrl?: (blob: Blob) => string;
    revokeUrl?: (url: string) => void;
  }) {
    this.maxBytes = Math.max(1, options?.maxBytes ?? DEFAULT_TIMELINE_BUFFER_MAX_BYTES);
    this.createUrl = options?.createUrl ?? ((blob) => URL.createObjectURL(blob));
    this.revokeUrl = options?.revokeUrl ?? ((url) => URL.revokeObjectURL(url));
  }

  has(filePath: string): boolean {
    return this.entries.has(filePath);
  }

  get(filePath: string): string | null {
    const entry = this.entries.get(filePath);
    if (!entry) return null;
    entry.lastUsedAt = ++this.clock;
    return entry.blobUrl;
  }

  touch(filePath: string): void {
    const entry = this.entries.get(filePath);
    if (entry) entry.lastUsedAt = ++this.clock;
  }

  set(
    filePath: string,
    blob: Blob,
    protectedPaths: ReadonlySet<string> = new Set(),
  ): { blobUrl: string | null; stored: boolean; evictedPaths: string[] } {
    const sizeBytes = Math.max(0, blob.size);
    if (sizeBytes > this.maxBytes) {
      return { blobUrl: null, stored: false, evictedPaths: [] };
    }

    const existing = this.entries.get(filePath);
    const existingSize = existing ? existing.sizeBytes : 0;
    const baseBytes = this.totalBytes - existingSize;

    const evictable = Array.from(this.entries.values())
      .filter((e) => !protectedPaths.has(e.filePath) && e.filePath !== filePath)
      .sort((a, b) => a.lastUsedAt - b.lastUsedAt);

    let projectedBytes = baseBytes;
    const toEvict: TimelineBlobCacheEntry[] = [];
    if (projectedBytes + sizeBytes > this.maxBytes) {
      for (const candidate of evictable) {
        if (projectedBytes + sizeBytes <= this.maxBytes) break;
        projectedBytes -= candidate.sizeBytes;
        toEvict.push(candidate);
      }
      // If protected entries + new blob still exceed maxBytes, reject without thrashing cache
      if (projectedBytes + sizeBytes > this.maxBytes) {
        return { blobUrl: null, stored: false, evictedPaths: [] };
      }
    }

    if (existing) {
      this.totalBytes -= existing.sizeBytes;
      this.revokeUrl(existing.blobUrl);
      this.entries.delete(filePath);
    }

    const evictedPaths: string[] = [];
    for (const candidate of toEvict) {
      this.entries.delete(candidate.filePath);
      this.totalBytes -= candidate.sizeBytes;
      this.revokeUrl(candidate.blobUrl);
      evictedPaths.push(candidate.filePath);
    }

    const blobUrl = this.createUrl(blob);
    this.entries.set(filePath, {
      filePath,
      blobUrl,
      sizeBytes,
      lastUsedAt: ++this.clock,
    });
    this.totalBytes += sizeBytes;

    return { blobUrl, stored: true, evictedPaths };
  }

  prune(validPaths: ReadonlySet<string>): string[] {
    const removed: string[] = [];
    for (const [filePath, entry] of this.entries.entries()) {
      if (!validPaths.has(filePath)) {
        this.entries.delete(filePath);
        this.totalBytes -= entry.sizeBytes;
        this.revokeUrl(entry.blobUrl);
        removed.push(filePath);
      }
    }
    return removed;
  }

  clear(): void {
    for (const entry of this.entries.values()) {
      this.revokeUrl(entry.blobUrl);
    }
    this.entries.clear();
    this.totalBytes = 0;
  }

  stats(): TimelineBlobCacheStats {
    return {
      count: this.entries.size,
      totalBytes: this.totalBytes,
      maxBytes: this.maxBytes,
    };
  }
}
