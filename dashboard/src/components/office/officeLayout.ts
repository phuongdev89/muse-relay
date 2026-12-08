/** Fit active workstations around the two side aisles. */
export function officeDeskGrid(count: number) {
  const columns = Math.min(6, Math.ceil(Math.sqrt(count)));
  const rows = columns === 0 ? 0 : Math.ceil(count / columns);
  const stepX = 3.65;
  const width = Math.max(9, 2.8 + Math.max(0, columns - 1) * stepX + 1.25 + 1.3);
  const slot = (index: number) => ({ column: index % columns, row: Math.floor(index / columns) });
  return { columns, rows, width, stepX, slot };
}

export function npcRestroomDelay(base: number, jitter: number, elapsedTrip = 0, random = Math.random()): number {
  // Include the previous round trip so the full visit cycle is doubled.
  return 2 * (base + random * jitter) + elapsedTrip;
}
