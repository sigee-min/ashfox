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

const deckBounds = (grid: ColumnGrid, plan: ResolvedBridgePlan) => {
  const { step } = worldLod0ColumnGrid(grid);
  const [dx, dz] = plan.direction;
  const extent = (center: number, sign: number, count: number) => {
    const cell = (i: number) => columnAddress(grid, center + sign * axisOffset(count, i), step);
    const first = cell(0);
    const last = cell(count - 1);
    return [Math.min(first, last), Math.max(first, last)] as const;
  };
  const [x0, x1] = extent(plan.at[0], dx || -dz, dx ? plan.span : plan.width);
  const [z0, z1] = extent(plan.at[1], dz || dx, dz ? plan.span : plan.width);
  return { x0, x1, z0, z1 };
};

// A generated span crossing both edges of an authored deck would split into
// two disconnected approaches. Keep the authored crossing for road alignment.
export const crossesAuthoredDeck = (
  grid: ColumnGrid,
  plan: ResolvedBridgePlan,
  authored: readonly ResolvedBridgePlan[],
) => {
  if (!authored.length) return false;
  const a = deckBounds(grid, plan);
  return authored.some((deck) => {
    if (Math.abs(plan.direction[0]) === Math.abs(deck.direction[0])) return false;
    const b = deckBounds(grid, deck);
    return plan.direction[0]
      ? a.x0 < b.x0 && a.x1 > b.x1 && a.z0 >= b.z0 && a.z1 <= b.z1
      : a.z0 < b.z0 && a.z1 > b.z1 && a.x0 >= b.x0 && a.x1 <= b.x1;
  });
};

/** At a bend, shorten the generated approach in even increments. For an odd
 * overlap, trim one cell at the far bank to avoid a gap at the crossing. */
export const fitBridgeBends = (grid: ColumnGrid, plans: ResolvedBridgePlan[]) => {
  const reserved = plans.filter((p) => !p.auto).map((p) => deckBounds(grid, p));
  for (const [index, plan] of plans.entries()) {
    if (!plan.auto) continue;
    const [dx, dz] = plan.direction;
    const fits = (candidate: ResolvedBridgePlan) => {
      const a = deckBounds(grid, candidate);
      return reserved.every((b) => a.x1 < b.x0 || b.x1 < a.x0 || a.z1 < b.z0 || b.z1 < a.z0);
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
    reserved.push(deckBounds(grid, plans[index]!));
  }
};
