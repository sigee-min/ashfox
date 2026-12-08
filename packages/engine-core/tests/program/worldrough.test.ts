import assert from 'node:assert/strict';

import { evaluateWorldAudit } from '../../src/audit/world/evaluate';
import type { WorldProduct } from '../../src/compiler/world';
import { distToPlacementBox } from '../../src/compiler/world/footprint';
import { distToPolyline2d } from '../../src/compiler/world/landUse';
import { sampleVoxelColumnElevation } from '../../src/compiler/world/noise';
import { parseWorldSource } from '../../src/project/world';
import { TOWN_SRC, WALLED_CITY_WORLD } from '../support/towns';
import { compileTestWorld } from '../support/world';

type Xz = readonly [number, number];
type LevelAt = (x: number, z: number) => number;
type Settlement = WorldProduct['settlements'][number];

const MAX_STEP_M = 1.05;

/** Top of everything a walker can bump into: terrain, walls, stairs, shoulders and slabs. */
const solidSurface = (w: WorldProduct): LevelAt => {
  const tops = new Map<string, number>();
  for (const b of w.civilBlocks ?? []) {
    if (b.kind === 'foundation') continue;
    const low = b.shape === 'stair' || (b.shape === 'slab' && b.half !== 'top');
    const key = `${b.x},${b.z}`;
    tops.set(key, Math.max(tops.get(key) ?? -Infinity, b.y + (low ? 0.5 : 1)));
  }
  const { heights, gridSize, size, chunkSize } = w.heightfield;
  return (x, z) =>
    Math.max(
      sampleVoxelColumnElevation(heights, gridSize, size, chunkSize, x, z),
      tops.get(`${Math.floor(x)},${Math.floor(z)}`) ?? -Infinity,
    );
};

const laneSamples = (points: readonly (readonly number[])[]): readonly Xz[] =>
  points.flatMap((b, i): readonly Xz[] => {
    const a = points[i - 1];
    if (!a) return [[b[0]!, b[2]!]];
    const n = Math.max(1, Math.ceil(Math.hypot(b[0]! - a[0]!, b[2]! - a[2]!)));
    return Array.from({ length: n }, (_, k): Xz => {
      const t = (k + 1) / n;
      return [a[0]! + (b[0]! - a[0]!) * t, a[2]! + (b[2]! - a[2]!) * t];
    });
  });

const tallLaneSteps = (s: Settlement, levelAt: LevelAt): readonly string[] =>
  (s.village?.lanes ?? []).flatMap((lane) => {
    const ys = laneSamples(lane.points).map(([x, z]) => levelAt(x, z));
    return ys.flatMap((y, i) =>
      i > 0 && Math.abs(y - ys[i - 1]!) > MAX_STEP_M ? [`${lane.id}@${i}:${ys[i - 1]}>${y}`] : [],
    );
  });

const isOnStreet = (s: Settlement, [x, z]: Xz): boolean => {
  const v = s.village!;
  return (
    Math.hypot(x - v.plazaCenter[0], z - v.plazaCenter[1]) < v.plazaRadius ||
    v.lanes.some((l) => !l.targetAlias && distToPolyline2d(x, z, l.points) <= l.width * 0.5)
  );
};

/** Walks out of a door one block at a time until it stands on a street. */
const reachesStreet = (s: Settlement, door: Xz, levelAt: LevelAt): boolean => {
  const queue: Xz[] = [[Math.floor(door[0]) + 0.5, Math.floor(door[1]) + 0.5]];
  const seen = new Set(queue.map(String));
  for (let i = 0; i < queue.length && i < 3000; i += 1) {
    const [x, z] = queue[i]!;
    if (isOnStreet(s, [x, z])) return true;
    const steps: readonly Xz[] = [
      [x + 1, z],
      [x - 1, z],
      [x, z + 1],
      [x, z - 1],
    ];
    for (const next of steps) {
      if (seen.has(String(next))) continue;
      if (Math.abs(levelAt(...next) - levelAt(x, z)) > MAX_STEP_M) continue;
      if (s.placements.some((p) => distToPlacementBox(p, ...next) < 0.05)) continue;
      seen.add(String(next));
      queue.push(next);
    }
  }
  return false;
};

const assertWalkable = (label: string, w: WorldProduct): void => {
  const failed = evaluateWorldAudit(w).hardGates.filter((g) => !g.passed);
  assert.deepEqual(
    failed.map((g) => `${g.id}: ${g.targets.join(' ')}`),
    [],
    `${label} audit`,
  );
  const levelAt = solidSurface(w);
  for (const s of w.settlements) {
    assert.deepEqual(tallLaneSteps(s, levelAt), [], `${label} ${s.name} streets`);
    for (const p of s.placements) {
      const door = p.doorThreshold!;
      const step = Math.abs(levelAt(...door) - p.padElevation);
      assert.ok(step <= MAX_STEP_M, `${label} ${p.alias}: ${step}m step at the door`);
      assert.ok(reachesStreet(s, door, levelAt), `${label} ${p.alias}: door is cut off`);
    }
  }
};

const withSeed = (src: string, seed: number): string => src.replace(/seed = \d+/, `seed = ${seed}`);

// Streams through the street plan and slopes past one block per metre; each seed used to leave a
// street, a wall or a stair standing across somebody's way.
for (const seed of [259, 444]) {
  const unit = parseWorldSource(withSeed(TOWN_SRC, seed), 'rough_town.ashfox');
  const roles = { tavern: 'inn', thatch_cottage: 'dwelling' } as const;
  assertWalkable(`town ${seed}`, compileTestWorld(unit, {}, roles));
}

let flights = 0;
// 666 squeezes a house between two party walls on different levels.
for (const seed of [37, 185, 296, 370, 666]) {
  const unit = parseWorldSource(withSeed(WALLED_CITY_WORLD, seed), 'rough_city.ashfox');
  const city = compileTestWorld(
    unit,
    { tavern: [14, 16, 12], stone_chapel: [12, 16, 14], thatch_cottage: [7, 11, 8] },
    { tavern: 'inn', stone_chapel: 'chapel', thatch_cottage: 'row_house' },
  );
  assertWalkable(`city ${seed}`, city);
  flights += (city.civilBlocks ?? []).filter(
    (b) => b.kind === 'staircase' && b.shape === 'stair',
  ).length;
}
assert.ok(flights > 0, 'stepped streets are built with stone treads');
