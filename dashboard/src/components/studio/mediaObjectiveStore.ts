interface ObjectiveCacheEntry {
  description: string;
  promptSha1: string | null;
}

const objectiveCache = new Map<string, ObjectiveCacheEntry>();
const listenersByKey = new Map<string, Set<(description: string | null) => void>>();

function rotl32(value: number, bits: number): number {
  return ((value << bits) | (value >>> (32 - bits))) >>> 0;
}

/** Pure-TS synchronous SHA-1 hex digest (works on HTTP/HTTPS and Node). */
export function sha1Hex(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x67452301;
  let h1 = 0xefcdab89;
  let h2 = 0x98badcfe;
  let h3 = 0x10325476;
  let h4 = 0xc3d2e1f0;
  const w = new Uint32Array(80);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 80; i += 1) {
      w[i] = rotl32(w[i - 3]! ^ w[i - 8]! ^ w[i - 14]! ^ w[i - 16]!, 1);
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    for (let i = 0; i < 80; i += 1) {
      let f: number;
      let k: number;
      if (i < 20) {
        f = (b & c) | (~b & d);
        k = 0x5a827999;
      } else if (i < 40) {
        f = b ^ c ^ d;
        k = 0x6ed9eba1;
      } else if (i < 60) {
        f = (b & c) | (b & d) | (c & d);
        k = 0x8f1bbcdc;
      } else {
        f = b ^ c ^ d;
        k = 0xca62c1d6;
      }
      const temp = (rotl32(a, 5) + f + e + k + w[i]!) >>> 0;
      e = d;
      d = c;
      c = rotl32(b, 30);
      b = a;
      a = temp;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
  }

  return [h0, h1, h2, h3, h4]
    .map((n) => n.toString(16).padStart(8, "0"))
    .join("");
}

export function computeTrimmedPromptSha1(prompt: string): string {
  return sha1Hex(prompt.trim());
}

export function makeObjectiveCacheKey(projectId: string, mediaKey: string): string {
  return `${projectId}:${mediaKey}`;
}

export function getCachedObjective(
  projectId: string,
  mediaKey: string,
  expectedPromptSha1?: string,
): string | undefined {
  const key = makeObjectiveCacheKey(projectId, mediaKey);
  const entry = objectiveCache.get(key);
  if (!entry) return undefined;
  if (
    expectedPromptSha1 !== undefined &&
    entry.promptSha1 !== null &&
    entry.promptSha1 !== expectedPromptSha1
  ) {
    objectiveCache.delete(key);
    return undefined;
  }
  return entry.description;
}

export function setCachedObjective(
  projectId: string,
  mediaKey: string,
  description: string,
  promptSha1: string | null = null,
): void {
  const key = makeObjectiveCacheKey(projectId, mediaKey);
  objectiveCache.set(key, { description, promptSha1 });
  const listeners = listenersByKey.get(key);
  if (!listeners) return;
  for (const listener of listeners) {
    listener(description);
  }
}

export function invalidateCachedObjective(projectId: string, mediaKey: string): void {
  const key = makeObjectiveCacheKey(projectId, mediaKey);
  objectiveCache.delete(key);
  const listeners = listenersByKey.get(key);
  if (!listeners) return;
  for (const listener of listeners) {
    listener(null);
  }
}

export function subscribeObjective(
  projectId: string,
  mediaKey: string,
  listener: (description: string | null) => void,
): () => void {
  const key = makeObjectiveCacheKey(projectId, mediaKey);
  let set = listenersByKey.get(key);
  if (!set) {
    set = new Set();
    listenersByKey.set(key, set);
  }
  set.add(listener);
  return () => {
    const current = listenersByKey.get(key);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) {
      listenersByKey.delete(key);
    }
  };
}

export function clearObjectiveCacheForTests(): void {
  objectiveCache.clear();
  listenersByKey.clear();
}

/**
 * Ensures any dirty Studio snapshot is persisted before dispatching a
 * `POST /media-objective` request, aborting if the save fails or prompt becomes stale.
 */
export async function executeObjectiveDescribeWithSave<T>(params: {
  beforeSave?: () => Promise<string | null>;
  isStale?: () => boolean;
  runPost: () => Promise<T>;
}): Promise<{ ok: true; result: T } | { ok: false; saveError?: string; stale?: true }> {
  if (params.beforeSave) {
    const saveError = await params.beforeSave();
    if (params.isStale?.()) return { ok: false, stale: true };
    if (saveError) return { ok: false, saveError };
  }
  if (params.isStale?.()) return { ok: false, stale: true };
  const result = await params.runPost();
  return { ok: true, result };
}
