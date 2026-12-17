import { boxProfile } from '../support/interior';
import assert from 'node:assert/strict';
import type { CardinalFacing } from '../../src/project/structure/contract';
import type { InteriorPropSpec } from '../../src/compiler/structure/interior/contract';
import { compileInteriorProps } from '../../src/compiler/structure/interior/props';
import { NO_JOINS } from '../../src/compiler/structure/interior/joins';
import type { JoinEdges } from '../../src/compiler/structure/interior/contract';

const resolveInteriorPropJoins = (specs: readonly InteriorPropSpec[]): readonly JoinEdges[] =>
  compileInteriorProps(specs).custom_mounts.map((m) => m.joins ?? NO_JOINS);

const mkProp = (
  id: string,
  asset: string,
  at: InteriorPropSpec['at'],
  size: readonly [number, number],
  facing: CardinalFacing,
  extra?: Partial<InteriorPropSpec>,
): InteriorPropSpec => ({
  id,
  at,
  size,
  facing,
  asset_alias: asset,
  material: 'wood',
  profile: {
    ...boxProfile(size[0], 1, size[1]),
    id: asset,
    join: asset === 'grid' ? 'corner' : 'run',
  },
  ...extra,
});
const withEdge = (side: keyof JoinEdges): JoinEdges => ({ ...NO_JOINS, [side]: true });

const assertUnequalWidthTablesByFacing = (
  facing: CardinalFacing,
  posA: readonly [number, number, number],
  posB: readonly [number, number, number],
  expectedA: JoinEdges,
  expectedB: JoinEdges,
  axis: 0 | 2,
  seamCoord: number,
): void => {
  const a = mkProp('ta', 'table', posA, [2, 1], facing);
  const b = mkProp('tb', 'table', posB, [1, 1], facing);
  assert.deepEqual(resolveInteriorPropJoins([a, b]), [expectedA, expectedB], facing);
  assert.deepEqual(resolveInteriorPropJoins([b, a]), [expectedB, expectedA], `${facing} rev`);
  const [left, right] = compileInteriorProps([a, b]).custom_mounts;
  assert.deepEqual(left!.joins, expectedA);
  assert.deepEqual(right!.joins, expectedB);
  assert.equal(left!.colliders[0]!.to[axis], seamCoord);
  assert.equal(right!.colliders[0]!.from[axis], seamCoord);
};
const testUnequalWidthTablesAllFourFacings = (): void => {
  assertUnequalWidthTablesByFacing(
    'north',
    [2, 1, 2],
    [4, 1, 2],
    withEdge('right'),
    withEdge('left'),
    0,
    4,
  );
  assertUnequalWidthTablesByFacing(
    'south',
    [2, 1, 2],
    [4, 1, 2],
    withEdge('left'),
    withEdge('right'),
    0,
    4,
  );
  assertUnequalWidthTablesByFacing(
    'east',
    [2, 1, 2],
    [2, 1, 4],
    withEdge('right'),
    withEdge('left'),
    2,
    4,
  );
  assertUnequalWidthTablesByFacing(
    'west',
    [2, 1, 2],
    [2, 1, 4],
    withEdge('left'),
    withEdge('right'),
    2,
    4,
  );
};

const testContactModes = () => {
  for (const facing of ['north', 'east', 'south', 'west'] as const) {
    const vertical = facing === 'north' || facing === 'south';
    const next = vertical ? ([2, 1, 3] as const) : ([3, 1, 2] as const);
    for (const asset of ['grid', 'run']) {
      const a = mkProp('a', asset, [2, 1, 2], [1, 1], facing);
      const b = mkProp('b', asset, next, [1, 1], facing);
      const forward = facing === 'east' || facing === 'south';
      const expected =
        asset === 'run'
          ? [NO_JOINS, NO_JOINS]
          : [withEdge(forward ? 'front' : 'back'), withEdge(forward ? 'back' : 'front')];
      assert.deepEqual(resolveInteriorPropJoins([a, b]), expected);
      assert.deepEqual(resolveInteriorPropJoins([b, a]), expected.reverse());
    }
  }
};
const assertNoJoinPair = (label: string, specs: readonly InteriorPropSpec[]) => {
  assert.deepEqual(resolveInteriorPropJoins(specs), [NO_JOINS, NO_JOINS], label);
  for (const mount of compileInteriorProps(specs).custom_mounts)
    assert.equal(mount.joins, undefined, label);
};
const testNonContactingAndIncompatiblePairs = (): void => {
  const gapPair = [
    mkProp('fg1', 'table', [2, 1, 2], [1, 1], 'north'),
    mkProp('fg2', 'table', [2, 1, 3.02], [1, 1], 'north'),
  ];
  assertNoJoinPair('0.02-block front/back gap', gapPair);
  assertNoJoinPair('0.02-block side gap', [
    mkProp('sg1', 'table', [2, 1, 2], [1, 1], 'north'),
    mkProp('sg2', 'table', [3.02, 1, 2], [1, 1], 'north'),
  ]);
  assertNoJoinPair('0.001-block front/back gap', [
    mkProp('tg1', 'table', [2, 1, 2], [1, 1], 'north'),
    mkProp('tg2', 'table', [2, 1, 3.001], [1, 1], 'north'),
  ]);
  assertNoJoinPair('0.25-block gap', [
    mkProp('g1', 'table', [2, 1, 2], [2, 1], 'north'),
    mkProp('g2', 'table', [4.25, 1, 2], [1, 1], 'north'),
  ]);
  assertNoJoinPair('1-block gap', [
    mkProp('h1', 'table', [2, 1, 2], [2, 1], 'east'),
    mkProp('h2', 'table', [2, 1, 5], [1, 1], 'east'),
  ]);
  assertNoJoinPair('opposite-facing tables', [
    mkProp('o1', 'table', [2, 1, 2], [2, 1], 'north'),
    mkProp('o2', 'table', [4, 1, 2], [1, 1], 'south'),
  ]);
  assertNoJoinPair('perpendicular-facing tables', [
    mkProp('p1', 'table', [2, 1, 2], [1, 1], 'north'),
    mkProp('p2', 'table', [3, 1, 2], [1, 1], 'east'),
  ]);
  assertNoJoinPair('opposite-facing sofas', [
    mkProp('sf1', 'sofa', [2, 1, 2], [2, 1], 'north'),
    mkProp('sf2', 'sofa', [4, 1, 2], [1, 1], 'south'),
  ]);
  assertNoJoinPair('mismatched edge span', [
    mkProp('m1', 'table', [2, 1, 2], [2, 2], 'north'),
    mkProp('m2', 'table', [4, 1, 2], [1, 1], 'north'),
  ]);
  assertNoJoinPair('staggered front/back overlap', [
    mkProp('st1', 'table', [2, 1, 2], [2, 1], 'north'),
    mkProp('st2', 'table', [3, 1, 3], [2, 1], 'north'),
  ]);
  assertNoJoinPair('different elevations', [
    mkProp('y1', 'table', [2, 1, 2], [2, 1], 'north'),
    mkProp('y2', 'table', [4, 1.25, 2], [1, 1], 'north'),
  ]);
  assertNoJoinPair('different join groups', [
    mkProp('dg1', 'table', [2, 1, 2], [2, 1], 'north'),
    mkProp('dg2', 'sofa', [4, 1, 2], [1, 1], 'north'),
  ]);
  assertNoJoinPair('profile opts out of joining', [
    mkProp('a', 'run', [2, 1, 2], [1, 1], 'north'),
    mkProp('b', 'run', [3, 1, 2], [1, 1], 'north', {
      profile: { ...boxProfile(), id: 'run', join: 'none' },
    }),
  ]);
};

const testFractionalSubvoxelAndCardinalRotationBoundaries = (): void => {
  const fracSpecs = [
    mkProp('fr1', 'table', [37.5 / 16 - 1e-6, 18.5 / 16 - 1e-6, 37.5 / 16 - 1e-6], [2, 1], 'north'),
    mkProp('fr2', 'table', [69.5 / 16 + 1e-6, 18.5 / 16 + 1e-6, 37.5 / 16 + 1e-6], [1, 1], 'north'),
  ];
  assert.deepEqual(resolveInteriorPropJoins(fracSpecs), [withEdge('right'), withEdge('left')]);
  assert.deepEqual(resolveInteriorPropJoins([fracSpecs[1]!, fracSpecs[0]!]), [
    withEdge('left'),
    withEdge('right'),
  ]);

  const rotSpecs = [
    mkProp('rt1', 'table', [2, 1, 2], [1, 1], 'north', { rotation_deg: 90 }),
    mkProp('rt2', 'table', [2, 1, 3], [1, 1], 'east'),
  ];
  assert.deepEqual(resolveInteriorPropJoins(rotSpecs), [withEdge('right'), withEdge('left')]);
};

const testIndexedScaleReciprocity = (): void => {
  const cols = 300;
  const specs: InteriorPropSpec[] = [];
  for (let row = 0; row < 2; row += 1) {
    for (let col = 0; col < cols; col += 1) {
      specs.push(mkProp(`t_${row}_${col}`, 'grid', [col * 2, 1, row], [2, 1], 'north'));
    }
  }
  const t0 = performance.now();
  const joins = resolveInteriorPropJoins(specs);
  const elapsedMs = performance.now() - t0;
  assert.ok(
    elapsedMs < 500,
    `indexed join resolution for ${specs.length} props took ${elapsedMs}ms`,
  );
  for (let row = 0; row < 2; row += 1) {
    for (let col = 0; col < cols; col += 1) {
      assert.deepEqual(joins[row * cols + col], {
        left: col > 0,
        right: col < cols - 1,
        front: row === 1,
        back: row === 0,
      });
    }
  }
};

testUnequalWidthTablesAllFourFacings();
testContactModes();
testNonContactingAndIncompatiblePairs();
testFractionalSubvoxelAndCardinalRotationBoundaries();
testIndexedScaleReciprocity();
console.log('ashfox interior prop neighbor join tests ok');
