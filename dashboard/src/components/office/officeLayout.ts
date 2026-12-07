/** First two rows reserve the refreshment strip; later rows reclaim one column. */
export function officeDeskGrid(count: number) {
  const columns = count === 0 ? 0 : count <= 2 ? count : count <= 6 ? 3 : count <= 12 ? 4 : Math.min(6, Math.ceil(Math.sqrt(count * 1.35)));
  const frontCapacity = columns * 2;
  const rows = columns === 0 ? 0 : count <= frontCapacity ? Math.ceil(count / columns) : 2 + Math.ceil((count - frontCapacity) / (columns + 1));
  const hasExtendedRows = count > frontCapacity;
  const stepX = 4.2;
  const width = Math.max(14.5, 3.2 + Math.max(0, columns - 1) * stepX + 1.25 + (hasExtendedRows ? stepX + 1 : 3.4));
  const slot = (index: number) => index < frontCapacity
    ? {column: index % columns, row: Math.floor(index / columns)}
    : {column: (index - frontCapacity) % (columns + 1), row: 2 + Math.floor((index - frontCapacity) / (columns + 1))};
  return {columns, rows, width, stepX, slot};
}

export function npcRestroomDelay(base: number, jitter: number, elapsedTrip = 0, random = Math.random()): number {
  // Include the previous round trip so the full visit cycle is doubled.
  return 2 * (base + random * jitter) + elapsedTrip;
}
