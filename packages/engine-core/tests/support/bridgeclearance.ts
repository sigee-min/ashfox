import assert from 'node:assert/strict';
import { bridgeDeckHeightAt } from '../../src/compiler/world/bridgeDeck';
import { navSurfaceY, worldGridIndex } from '../../src/compiler/world/walkability';
import type { WorldProduct } from '../../src/compiler/world/contract';
const assertSingleBridgeValid = (prod: WorldProduct, b: WorldProduct['bridges'][number]): void => {
  const hf = prod.heightfield;
  const road = prod.roads.find((r) => r.name === b.roadName);
  assert.ok(road, `bridge ${b.name} road ${b.roadName} missing`);
  let [nearestIdx, bestD] = [0, Infinity];
  for (let i = 0; i < road.points.length; i += 1) {
    const d = Math.hypot(road.points[i]![0] - b.position[0], road.points[i]![2] - b.position[2]);
    if (d < bestD) [bestD, nearestIdx] = [d, i];
  }
  const prev = road.points[Math.max(0, nearestIdx - 1)]!;
  const next = road.points[Math.min(road.points.length - 1, nearestIdx + 1)]!;
  const rLen = Math.max(1e-4, Math.hypot(next[0] - prev[0], next[2] - prev[2]));
  const cross = Math.abs(
    (b.direction[0] * (next[2] - prev[2]) - b.direction[1] * (next[0] - prev[0])) / rLen,
  );
  assert.ok(cross <= 0.28, `bridge ${b.name} tangent cross ${cross} > 0.28`);
  for (const sign of [-1, 1] as const) {
    const ex = b.position[0] + sign * b.direction[0] * (b.span * 0.5);
    const ez = b.position[2] + sign * b.direction[1] * (b.span * 0.5);
    const ox = b.position[0] + sign * b.direction[0] * (b.span * 0.5 + 1.0);
    const oz = b.position[2] + sign * b.direction[1] * (b.span * 0.5 + 1.0);
    const step = Math.abs(bridgeDeckHeightAt(b, ex, ez) - navSurfaceY(prod, ox, oz));
    assert.ok(step <= 1.05, `bridge ${b.name} end step ${step}m > 1.05m`);
  }
  if (b.profile.kit === 'ford') return;
  for (let t = 0; t <= 1; t += 0.05) {
    const along = (t - 0.5) * b.span;
    const [wx, wz] = [
      b.position[0] + b.direction[0] * along,
      b.position[2] + b.direction[1] * along,
    ];
    const idx = worldGridIndex(hf, wx, wz);
    if (hf.riverMask[idx]! <= 0.25 || hf.waterLevel[idx]! <= hf.heights[idx]! + 0.05) continue;
    assert.ok(
      bridgeDeckHeightAt(b, wx, wz) >= hf.waterLevel[idx]! + 1.5 - 0.05,
      `bridge ${b.name} below waterLevel + 1.5m`,
    );
  }
};

export const assertBridgeAlignmentAndClearance = (prod: WorldProduct): void => {
  for (const b of prod.bridges) assertSingleBridgeValid(prod, b);
};
