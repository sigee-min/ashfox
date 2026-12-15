import assert from 'node:assert/strict';
import { gridCellIndex } from '../../src/compiler/world/village/contract';
import { compileVillageLanes } from '../../src/compiler/world/village/lanes';
import { makeEnv, makeFixtureVillage } from '../support/worldpaving';

const grades = (padElevation: number, wet = false) => {
  const { village } = makeFixtureVillage('medieval_town', 0, 0);
  const entry = village.entries[0]!;
  const env = makeEnv(65, 64);
  const door = gridCellIndex(env, ...entry.doorThreshold);
  // Keep terrain at 12 so a missing endpoint lock cannot pass by sampling the pad.
  env.lockedPads[door] = 1;
  if (wet) env.waterLevel[door] = 20;
  const entries = [{ ...entry, placement: { ...entry.placement, padElevation } }];
  const { lanes } = compileVillageLanes({ ...village, entries }, env, 'village.ashfox');
  const street = lanes.find((l) => l.id === 'ns_s')!;
  assert.deepEqual(
    street.points.map((p) => p[1]),
    [12, 12],
  );
  return lanes.find((l) => l.targetAlias === 'hall')?.points.map((p) => p[1]);
};

assert.deepEqual(grades(0), [10, 9, 8, 7, 6, 5, 4, 3, 2, 1, 0]);
assert.deepEqual(grades(10.6), [...Array(10).fill(12), 11]);
assert.deepEqual(grades(14), [...Array(9).fill(12), 13, 14]);
assert.equal(grades(0, true), undefined);
