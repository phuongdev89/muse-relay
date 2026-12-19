const objectiveCache = new Map<string, string>();
const listenersByKey = new Map<string, Set<(description: string) => void>>();

export function makeObjectiveCacheKey(projectId: string, mediaKey: string): string {
  return `${projectId}:${mediaKey}`;
}

export function getCachedObjective(projectId: string, mediaKey: string): string | undefined {
  return objectiveCache.get(makeObjectiveCacheKey(projectId, mediaKey));
}

export function setCachedObjective(
  projectId: string,
  mediaKey: string,
  description: string,
): void {
  const key = makeObjectiveCacheKey(projectId, mediaKey);
  objectiveCache.set(key, description);
  const listeners = listenersByKey.get(key);
  if (!listeners) return;
  for (const listener of listeners) {
    listener(description);
  }
}

export function subscribeObjective(
  projectId: string,
  mediaKey: string,
  listener: (description: string) => void,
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
