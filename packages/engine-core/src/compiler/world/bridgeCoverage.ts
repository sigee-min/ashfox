import { WorldBoundsIndex, radiusBounds } from './spatialBins';
import { deckCandidates, isPointOnBridgeDeck } from './bridgeDeck';
import { toDeckFootprints } from './bridgeAlign';
import { type ResolvedBridgePlan } from './bridgeWiden';

export const indexCoverage = (plans: readonly ResolvedBridgePlan[]) => {
  if (!plans.length) return () => false;
  const candidates = deckCandidates(toDeckFootprints(plans), 0);
  return (x: number, z: number) =>
    candidates(x, z).some(({ value }) => isPointOnBridgeDeck(value, x, z));
};

const plansOverlap = (prev: ResolvedBridgePlan, plan: ResolvedBridgePlan): boolean => {
  const [dx, dz] = [plan.at[0] - prev.at[0], plan.at[1] - prev.at[1]];
  const dot = Math.abs(
    prev.direction[0] * plan.direction[0] + prev.direction[1] * plan.direction[1],
  );
  if (dot >= 0.7) {
    const along = Math.abs(dx * prev.direction[0] + dz * prev.direction[1]);
    const across = Math.abs(-dx * prev.direction[1] + dz * prev.direction[0]);
    return (
      along < (prev.span + plan.span) * 0.5 + 2 && across < (prev.width + plan.width) * 0.5 + 3
    );
  }
  // Perpendicular spans need their stamped column bounds, not a centre-distance test.
  return false;
};

// Both axes are cardinal. Expand the query for the two strict separation tests.
const planBounds = (plan: ResolvedBridgePlan, pad: number) => {
  const [x, z] = plan.at;
  const along = plan.span / 2 + pad,
    across = plan.width / 2 + pad;
  return plan.direction[0] ? radiusBounds(x, z, along, across) : radiusBounds(x, z, across, along);
};

export const indexPlanOverlaps = (plans: readonly ResolvedBridgePlan[]) => {
  const bins = new WorldBoundsIndex<number>();
  const record = (i: number) => bins.add(planBounds(plans[i]!, 0), i);
  plans.forEach((_, i) => record(i));
  const first = (plan: ResolvedBridgePlan) => {
    let best = -1;
    // A merged replacement retains its original ordinal, even when its bounds move.
    for (const { value: i } of bins.query(planBounds(plan, 3))) {
      if ((best < 0 || i < best) && plansOverlap(plans[i]!, plan)) best = i;
    }
    return best;
  };
  return { record, first };
};
