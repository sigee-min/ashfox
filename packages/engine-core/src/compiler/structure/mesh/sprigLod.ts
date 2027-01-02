import { CUBE_FACE_FRAMES } from '../../../model/scene';
import type { Vec3 } from '../../../model/identity';
import { DIRS6 } from '../spatial';
import { emitCrownSprigs } from './sprigs';

// Rank each fold once in cell space before either consumer transforms it.
export function emitRankedSprigs(
  ...[pos, originY, canopy, solid, mask, write, finish]: Parameters<typeof emitCrownSprigs>
) {
  const tips: Vec3[] = [];
  const tiers: number[] = [];
  emitCrownSprigs(
    pos,
    originY,
    canopy,
    solid,
    mask,
    (x, y, z, n, u, v, light) => {
      if (v === 0 && u === 0.5 && tiers.length % 2 === 0) tips.push([x, y, z]);
      write(x, y, z, n, u, v, light);
    },
    () => {
      tiers.push(0);
      finish();
    },
  );

  // Keep the outer envelope of the exposed faces and the sunlit tips.
  // Tangential reach matters at a corner where two faces meet.
  const open = DIRS6.filter((dir) => mask & CUBE_FACE_FRAMES[dir].bit);
  // A free cell has no closed backing. Preserve two more layers of the
  // same fan to cover the centre when viewed through the outermost tips.
  const layers = open.length === DIRS6.length ? 3 : 1;
  for (const dir of open) {
    const {
      axes: [axis, u, v],
      normalSign,
    } = CUBE_FACE_FRAMES[dir];
    const reach = (tip: Vec3) => normalSign * tip[axis] + 0.12 * tip[1];
    const order = tips.map((_, i) => i).sort((a, b) => reach(tips[b]!) - reach(tips[a]!));
    const best = tips[order[0]!]!;
    const spread = (tip: Vec3) =>
      reach(tip) + 0.48 * Math.hypot(tip[u] - best[u], tip[v] - best[v]);
    const wide =
      open.length > 1 || dir === 'up'
        ? order.slice(1).sort((a, b) => spread(tips[b]!) - spread(tips[a]!))
        : [];
    for (const [j, i] of [order[0]!, ...wide.slice(0, layers)].entries()) {
      const slot = 2 * i;
      const rank = j < layers && open.length >= 2 && dir !== 'down' ? 2 : 1;
      tiers[slot] = tiers[slot + 1] = Math.max(tiers[slot]!, rank);
    }
  }
  return tiers;
}
