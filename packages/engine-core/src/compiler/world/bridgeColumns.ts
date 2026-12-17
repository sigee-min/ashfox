import { WorldBoundsIndex } from './spatialBins';
import { columnAddress, worldLod0ColumnGrid, type ColumnGrid } from './columnGrid';
import { snapEvenBridgeSpan, type ResolvedBridgePlan } from './bridgeWiden';

const axisOffset = (n: number, i: number) => i - Math.floor(n / 2);

/** Keep one representative per actual column. Derive sides, piers and haunches
 * from the reduced axes so neither end disappears on a coarse grid. */
export const axisOffsets = (grid: ColumnGrid, n: number, center: number, sign: number) => {
  const { step } = worldLod0ColumnGrid(grid);
  const columns = new Map<number, number>();
  for (let i = 0; i < n; i++) {
    const offset = axisOffset(n, i);
    const cell = columnAddress(grid, Math.round(center + sign * offset), step);
    columns.set(cell, offset);
  }
  return [...columns.values()];
};

export const deckGrid = (grid: ColumnGrid) =>
  ({ grid, step: worldLod0ColumnGrid(grid).step }) as const;
export type DeckGrid = ReturnType<typeof deckGrid>;

export const deckBounds = ({ grid, step }: DeckGrid, plan: ResolvedBridgePlan) => {
  const [dx, dz] = plan.direction;
  const extent = (center: number, sign: number, count: number) => {
    const cell = (i: number) => columnAddress(grid, center + sign * axisOffset(count, i), step);
    const first = cell(0);
    const last = cell(count - 1);
    return [Math.min(first, last), Math.max(first, last)] as const;
  };
  const [x0, x1] = extent(plan.at[0], dx || -dz, dx ? plan.span : plan.width);
  const [z0, z1] = extent(plan.at[1], dz || dx, dz ? plan.span : plan.width);
  return { minX: x0, maxX: x1, minZ: z0, maxZ: z1 };
};

// A generated span crossing both edges of an authored deck would split into
// two disconnected approaches. Keep the authored crossing for road alignment.
export const indexAuthoredCrossings = (
  grid: ColumnGrid,
  authored: readonly ResolvedBridgePlan[],
) => {
  const columns = deckGrid(grid);
  const bins = new WorldBoundsIndex<{
    readonly horizontal: boolean;
    readonly bounds: ReturnType<typeof deckBounds>;
  }>();
  for (const deck of authored) {
    const bounds = deckBounds(columns, deck);
    bins.add(bounds, { horizontal: Boolean(deck.direction[0]), bounds });
  }
  return (plan: ResolvedBridgePlan) => {
    if (!authored.length) return false;
    const a = deckBounds(columns, plan);
    const alongX = Boolean(plan.direction[0]);
    return bins.some(a, ({ horizontal, bounds: b }) => {
      if (alongX === horizontal) return false;
      return alongX
        ? a.minX < b.minX && a.maxX > b.maxX && a.minZ >= b.minZ && a.maxZ <= b.maxZ
        : a.minZ < b.minZ && a.maxZ > b.maxZ && a.minX >= b.minX && a.maxX <= b.maxX;
    });
  };
};

/** At a bend, shorten the generated approach in even increments. For an odd
 * overlap, trim one cell at the far bank to avoid a gap at the crossing. */
export const fitBridgeBends = (grid: ColumnGrid, plans: ResolvedBridgePlan[]) => {
  const columns = deckGrid(grid);
  const reserved = new WorldBoundsIndex<ResolvedBridgePlan>();
  for (const p of plans) if (!p.auto) reserved.add(deckBounds(columns, p), p);
  for (const [index, plan] of plans.entries()) {
    if (!plan.auto) continue;
    const [dx, dz] = plan.direction;
    const fits = (candidate: ResolvedBridgePlan) => {
      const a = deckBounds(columns, candidate);
      return !reserved.some(a, () => true);
    };
    if (!fits(plan)) {
      for (let shift = 1; shift <= plan.span / 2; shift++) {
        const span = snapEvenBridgeSpan(plan.span - 2 * shift);
        const candidate = [shift - 1, 1 - shift, shift, -shift]
          .map((d): ResolvedBridgePlan => ({
            ...plan,
            span,
            at: [plan.at[0] + dx * d, plan.at[1] + dz * d],
          }))
          .find(fits);
        if (!candidate) continue;
        plans[index] = candidate;
        break;
      }
    }
    // Leave an unresolved conflict visible to final placement validation.
    reserved.add(deckBounds(columns, plans[index]!), plans[index]!);
  }
};
