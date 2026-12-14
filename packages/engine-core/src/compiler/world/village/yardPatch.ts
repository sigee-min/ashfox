import type { VillageWalk } from './walkGrid';

export const largestYardPatch = (
  walk: Pick<VillageWalk, 'patchFrom'>,
  cells: readonly number[],
): readonly number[] => {
  const inYard = new Set(cells);
  let best: ReadonlySet<number> = new Set();
  // Scan seeds once in reading order. A tie always belongs to the first patch.
  for (const seed of cells) {
    if (inYard.size <= best.size) break;
    if (!inYard.has(seed)) continue;
    const reached = walk.patchFrom(seed, inYard);
    for (const cell of reached) inYard.delete(cell);
    if (reached.size > best.size) best = reached;
  }
  return cells.filter((cell) => best.has(cell));
};
