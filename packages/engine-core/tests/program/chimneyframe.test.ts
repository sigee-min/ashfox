import assert from 'node:assert/strict';
import { buildFrameRoofOp } from '../../src/compiler/structure/ops/frameOps';
import type { StructureOp } from '../../src/project/structure/contract';

const roof = {
  op: 'roof',
  style: 'gable',
  axis: 'x',
  stair: 'stairs',
  ridge: 'ridge',
  chimneys: [
    { corner: 'center', offset: [2, 0], width: 1, rise: 2, block: 'brick' },
    { corner: 'nw', offset: [1, -2], width: 1, rise: 3, block: 'stone' },
  ],
} as const satisfies StructureOp;

const offset = [31, 6, -17] as const;
for (const [rotate, mirrorX, center, corner, displacement] of [
  [90, false, [0, 2], 'ne', [2, 1]],
  [0, false, [2, 0], 'nw', [1, -2]],
  [0, true, [-2, 0], 'ne', [-1, -2]],
  [90, true, [0, -2], 'se', [2, -1]],
  [180, false, [-2, 0], 'se', [-1, 2]],
  [270, false, [0, -2], 'sw', [-2, -1]],
] as const) {
  const result = buildFrameRoofOp({ ...roof, on: 'hall' }, { rotate, mirrorX, offset });
  assert.deepEqual(result.chimneys, [
    { ...roof.chimneys[0], offset: center },
    { ...roof.chimneys[1], corner, offset: displacement },
  ]);
}

// Explicit bounds stay local until the emitter transforms each voxel.
const local = { ...roof, from: [0, 4, 0], to: [8, 4, 8] } as const;
assert.equal(buildFrameRoofOp(local, { rotate: 90, mirrorX: true, offset }), local);
