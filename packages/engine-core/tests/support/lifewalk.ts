import assert from 'node:assert/strict';

import type { WorldProduct } from '../../src/compiler/world';
import { findBridgeDeckAt } from '../../src/compiler/world/bridgeDeck';
import { isPointInPlacement } from '../../src/compiler/world/footprint';
import type { WorldLifeLoop, WorldLifeState } from '../../src/compiler/world/village/lifeTypes';
import { isWorldPropAsset, propSpecOf } from '../../src/compiler/world/village/propCatalog';
import { MAX_STEP_M, solidSurface } from './ground';

/** Furniture with some height to it; people step through open gates and crops, and over kerbs. */
const obstaclesOf = (s: WorldProduct['settlements'][number]) => [
  ...s.placements,
  ...(s.village?.props ?? []).flatMap((p) => {
    if (!isWorldPropAsset(p.asset) || p.kind === 'gate' || p.kind === 'crop') return [];
    const { half, hangs, underfoot } = propSpecOf(p.asset);
    return hangs || underfoot ? [] : [{ ...p, footprint: [half[0] * 2, half[1] * 2] as const }];
  }),
];

/** Walks a loop in short strides: never through a wall, a fence or a ledge. */
const assertLoopWalkable = (
  label: string,
  w: WorldProduct,
  obstacles: ReturnType<typeof obstaclesOf>,
  levelAt: ReturnType<typeof solidSurface>,
  loop: WorldLifeLoop,
): void => {
  assert.deepEqual(loop.points[0], loop.points[loop.points.length - 1], `${label} returns home`);
  assert.ok(loop.stops.length >= 2, `${label} goes somewhere`);
  for (const stop of loop.stops) {
    assert.ok(stop.dwellS > 0 && loop.points[stop.at], `${label} ${stop.activity}`);
  }
  for (let i = 1; i < loop.points.length; i += 1) {
    const [a, b] = [loop.points[i - 1]!, loop.points[i]!];
    const steps = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[2] - a[2]) * 5));
    assert.ok(Math.abs(b[1] - a[1]) <= MAX_STEP_M, `${label} climbs ${a} > ${b}`);
    for (let k = 0; k <= steps; k += 1) {
      const t = k / steps;
      const [x, z] = [a[0] + (b[0] - a[0]) * t, a[2] + (b[2] - a[2]) * t];
      const hit = obstacles.find((o) => isPointInPlacement(o, x, z));
      assert.ok(!hit, `${label} walks through ${JSON.stringify(hit)}`);
      if (findBridgeDeckAt(w.bridges, x, z)) continue;
      const lift = Math.abs(levelAt(x, z) - (a[1] + (b[1] - a[1]) * t));
      assert.ok(lift <= MAX_STEP_M, `${label} is ${lift}m off the ground at ${x},${z}`);
    }
  }
};

/** Every step of every resident and animal loop stays on real ground in its own settlement. */
export const assertEveryoneWalks = (
  w: WorldProduct,
  life: Pick<WorldLifeState, 'residents' | 'animals'>,
): void => {
  const levelAt = solidSurface(w);
  const obstacles = new Map(w.settlements.map((s) => [s.name, obstaclesOf(s)]));
  for (const { id, settlement, loops } of [...life.residents, ...life.animals]) {
    for (const loop of loops) {
      const label = `${w.id} ${id} ${loop.stages.join('/')}`;
      assertLoopWalkable(label, w, obstacles.get(settlement)!, levelAt, loop);
    }
  }
};
