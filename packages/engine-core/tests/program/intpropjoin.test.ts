import assert from 'node:assert/strict';
import type { CardinalFacing } from '../../src/project/structure/contract';
import type {
  InteriorPropSpec,
  StyleDna,
  SubVoxelBoxIR,
} from '../../src/compiler/structure/interior/contract';
import {
  compileInteriorProps,
  resolveInteriorPropJoins,
} from '../../src/compiler/structure/interior/props';
import { NO_JOINS, type JoinEdges } from '../../src/compiler/structure/interior/propsGeo';

const RUSTIC_DNA: StyleDna = {
  arch: 'rustic',
  furn: 'rustic',
  mood: 'warm_hearth',
  organic: 0,
};

const SCIFI_DNA: StyleDna = {
  arch: 'scifi',
  furn: 'scifi',
  mood: 'cyber_neon',
  organic: 0,
};

const legsOf = (boxes: readonly SubVoxelBoxIR[], propId: string): readonly SubVoxelBoxIR[] =>
  boxes.filter((b) => b.id.startsWith(`${propId}:leg:`));

const sideArmsOf = (boxes: readonly SubVoxelBoxIR[], propId: string): readonly SubVoxelBoxIR[] =>
  boxes.filter((b) => b.id.startsWith(`${propId}:arm_l:`) || b.id.startsWith(`${propId}:arm_r:`));

const boxCenterAxis = (box: SubVoxelBoxIR, axis: 0 | 2): number =>
  (box.from_16[axis] + box.to_16[axis]) / 32;

const assertUnequalWidthTablesByFacing = (
  facing: CardinalFacing,
  posA: readonly [number, number, number],
  posB: readonly [number, number, number],
  expectedA: JoinEdges,
  expectedB: JoinEdges,
  axis: 0 | 2,
  seamCoord: number,
): void => {
  const a: InteriorPropSpec = { id: 'ta', kind: 'table', at: posA, size: [2, 1], facing };
  const b: InteriorPropSpec = { id: 'tb', kind: 'table', at: posB, size: [1, 1], facing };
  const [joinsA, joinsB] = resolveInteriorPropJoins([a, b]);
  assert.deepEqual(joinsA, expectedA, `${facing}: A join flags`);
  assert.deepEqual(joinsB, expectedB, `${facing}: B join flags`);

  // Order-invariance: reversing input specs must yield identical flags for each prop.
  const [revB, revA] = resolveInteriorPropJoins([b, a]);
  assert.deepEqual(revA, expectedA, `${facing}: reversed A join flags`);
  assert.deepEqual(revB, expectedB, `${facing}: reversed B join flags`);

  const compiled = compileInteriorProps([a, b], RUSTIC_DNA, 17);
  const legsA = legsOf(compiled.boxes, 'ta');
  const legsB = legsOf(compiled.boxes, 'tb');
  assert.equal(legsA.length, 2, `${facing}: A keeps 2 outer legs`);
  assert.equal(legsB.length, 2, `${facing}: B keeps 2 outer legs`);
  for (const leg of legsA) {
    assert.ok(boxCenterAxis(leg, axis) < seamCoord - 0.5, `${facing}: A leg stays away from seam`);
  }
  for (const leg of legsB) {
    assert.ok(boxCenterAxis(leg, axis) > seamCoord + 0.5, `${facing}: B leg stays away from seam`);
  }
};

const testUnequalWidthTablesAllFourFacings = (): void => {
  assertUnequalWidthTablesByFacing(
    'north',
    [2, 1, 2],
    [4, 1, 2],
    { ...NO_JOINS, right: true },
    { ...NO_JOINS, left: true },
    0,
    4,
  );
  assertUnequalWidthTablesByFacing(
    'south',
    [2, 1, 2],
    [4, 1, 2],
    { ...NO_JOINS, left: true },
    { ...NO_JOINS, right: true },
    0,
    4,
  );
  assertUnequalWidthTablesByFacing(
    'east',
    [2, 1, 2],
    [2, 1, 4],
    { ...NO_JOINS, right: true },
    { ...NO_JOINS, left: true },
    2,
    4,
  );
  assertUnequalWidthTablesByFacing(
    'west',
    [2, 1, 2],
    [2, 1, 4],
    { ...NO_JOINS, left: true },
    { ...NO_JOINS, right: true },
    2,
    4,
  );
};

const testFrontBackTablesAndGeometry = (): void => {
  const cases: readonly {
    facing: CardinalFacing;
    posA: readonly [number, number, number];
    posB: readonly [number, number, number];
    expA: JoinEdges;
    expB: JoinEdges;
  }[] = [
    {
      facing: 'north',
      posA: [2, 1, 2],
      posB: [2, 1, 3],
      expA: { ...NO_JOINS, back: true },
      expB: { ...NO_JOINS, front: true },
    },
    {
      facing: 'south',
      posA: [2, 1, 2],
      posB: [2, 1, 3],
      expA: { ...NO_JOINS, front: true },
      expB: { ...NO_JOINS, back: true },
    },
    {
      facing: 'east',
      posA: [2, 1, 2],
      posB: [3, 1, 2],
      expA: { ...NO_JOINS, front: true },
      expB: { ...NO_JOINS, back: true },
    },
    {
      facing: 'west',
      posA: [2, 1, 2],
      posB: [3, 1, 2],
      expA: { ...NO_JOINS, back: true },
      expB: { ...NO_JOINS, front: true },
    },
  ];
  for (const c of cases) {
    const a: InteriorPropSpec = {
      id: 'fa',
      kind: 'table',
      at: c.posA,
      size: [2, 1],
      facing: c.facing,
    };
    const b: InteriorPropSpec = {
      id: 'fb',
      kind: 'table',
      at: c.posB,
      size: [2, 2],
      facing: c.facing,
    };
    const [ja, jb] = resolveInteriorPropJoins([a, b]);
    assert.deepEqual(ja, c.expA, `front/back ${c.facing} A`);
    assert.deepEqual(jb, c.expB, `front/back ${c.facing} B`);
    const rustic = compileInteriorProps([a, b], RUSTIC_DNA, 5);
    assert.equal(legsOf(rustic.boxes, 'fa').length, 2);
    assert.equal(legsOf(rustic.boxes, 'fb').length, 2);
    assert.equal(
      rustic.boxes.some((box) => box.id.includes(':stretcher_')),
      false,
      `front/back joined ${c.facing} tables must not emit dangling stretchers`,
    );
  }
  const scifiJoined = compileInteriorProps(
    [
      { id: 'sa', kind: 'table', at: [2, 1, 2], size: [2, 1], facing: 'north' },
      { id: 'sb', kind: 'table', at: [2, 1, 3], size: [2, 1], facing: 'north' },
    ],
    SCIFI_DNA,
    5,
  );
  assert.equal(
    scifiJoined.boxes.some((b) => b.id.startsWith('sb:trim_glow:')),
    false,
    'front-joined scifi table omits internal seam trim_glow',
  );
};

const testSofaAndTerminalOrientedJoins = (): void => {
  const sofaCases: readonly {
    facing: CardinalFacing;
    posB: readonly [number, number, number];
    expA: JoinEdges;
    expB: JoinEdges;
  }[] = [
    {
      facing: 'north',
      posB: [4, 1, 2],
      expA: { ...NO_JOINS, right: true },
      expB: { ...NO_JOINS, left: true },
    },
    {
      facing: 'south',
      posB: [4, 1, 2],
      expA: { ...NO_JOINS, left: true },
      expB: { ...NO_JOINS, right: true },
    },
    {
      facing: 'east',
      posB: [2, 1, 4],
      expA: { ...NO_JOINS, right: true },
      expB: { ...NO_JOINS, left: true },
    },
    {
      facing: 'west',
      posB: [2, 1, 4],
      expA: { ...NO_JOINS, left: true },
      expB: { ...NO_JOINS, right: true },
    },
  ];
  for (const c of sofaCases) {
    const a: InteriorPropSpec = {
      id: 's1',
      kind: 'sofa',
      at: [2, 1, 2],
      size: [2, 1],
      facing: c.facing,
    };
    const b: InteriorPropSpec = {
      id: 's2',
      kind: 'sofa',
      at: c.posB,
      size: [1, 1],
      facing: c.facing,
    };
    const [ja, jb] = resolveInteriorPropJoins([a, b]);
    assert.deepEqual(ja, c.expA, `sofa ${c.facing} A`);
    assert.deepEqual(jb, c.expB, `sofa ${c.facing} B`);
    const compiled = compileInteriorProps([a, b], RUSTIC_DNA, 9);
    assert.equal(sideArmsOf(compiled.boxes, 's1').length, 1);
    assert.equal(sideArmsOf(compiled.boxes, 's2').length, 1);
  }
  // Sofas touching front-to-back must never join.
  const frontBackSofas: readonly InteriorPropSpec[] = [
    { id: 'sb1', kind: 'sofa', at: [2, 1, 2], size: [2, 1], facing: 'east' },
    { id: 'sb2', kind: 'sofa', at: [3, 1, 2], size: [2, 1], facing: 'east' },
  ];
  assert.deepEqual(resolveInteriorPropJoins(frontBackSofas), [NO_JOINS, NO_JOINS]);
  const fbCompiled = compileInteriorProps(frontBackSofas, RUSTIC_DNA, 9);
  assert.equal(sideArmsOf(fbCompiled.boxes, 'sb1').length, 2);
  assert.equal(sideArmsOf(fbCompiled.boxes, 'sb2').length, 2);

  // South-facing unequal-width terminal + console_terminal join reciprocally.
  const terms: readonly InteriorPropSpec[] = [
    { id: 't1', kind: 'terminal', at: [2, 1, 2], size: [1, 1], facing: 'south' },
    { id: 't2', kind: 'console_terminal', at: [3, 1, 2], size: [3, 1], facing: 'south' },
  ];
  assert.deepEqual(resolveInteriorPropJoins(terms), [
    { ...NO_JOINS, left: true },
    { ...NO_JOINS, right: true },
  ]);
  const termCompiled = compileInteriorProps(terms, SCIFI_DNA, 3);
  assert.equal(termCompiled.boxes.find((b) => b.id === 't1:pedestal_l:0')?.to_16[0], 47.4);
  assert.equal(termCompiled.boxes.find((b) => b.id === 't2:pedestal_r:1')?.from_16[0], 48.6);
};

const assertNoJoinPair = (label: string, specs: readonly InteriorPropSpec[]): void => {
  assert.deepEqual(resolveInteriorPropJoins(specs), [NO_JOINS, NO_JOINS], `${label}: flags`);
  const compiled = compileInteriorProps(specs, RUSTIC_DNA, 11);
  for (const spec of specs) {
    if (spec.kind === 'table') {
      assert.equal(legsOf(compiled.boxes, spec.id).length, 4, `${label}: ${spec.id} keeps 4 legs`);
    } else if (spec.kind === 'sofa') {
      assert.equal(
        sideArmsOf(compiled.boxes, spec.id).length,
        2,
        `${label}: ${spec.id} keeps 2 arms`,
      );
    }
  }
};

const testNonContactingAndIncompatiblePairs = (): void => {
  assertNoJoinPair('0.25-block gap', [
    { id: 'g1', kind: 'table', at: [2, 1, 2], size: [2, 1], facing: 'north' },
    { id: 'g2', kind: 'table', at: [4.25, 1, 2], size: [1, 1], facing: 'north' },
  ]);
  assertNoJoinPair('1-block gap', [
    { id: 'h1', kind: 'table', at: [2, 1, 2], size: [2, 1], facing: 'east' },
    { id: 'h2', kind: 'table', at: [2, 1, 5], size: [1, 1], facing: 'east' },
  ]);
  assertNoJoinPair('opposite-facing tables', [
    { id: 'o1', kind: 'table', at: [2, 1, 2], size: [2, 1], facing: 'north' },
    { id: 'o2', kind: 'table', at: [4, 1, 2], size: [1, 1], facing: 'south' },
  ]);
  assertNoJoinPair('perpendicular-facing tables', [
    { id: 'p1', kind: 'table', at: [2, 1, 2], size: [1, 1], facing: 'north' },
    { id: 'p2', kind: 'table', at: [3, 1, 2], size: [1, 1], facing: 'east' },
  ]);
  assertNoJoinPair('opposite-facing sofas', [
    { id: 'sf1', kind: 'sofa', at: [2, 1, 2], size: [2, 1], facing: 'north' },
    { id: 'sf2', kind: 'sofa', at: [4, 1, 2], size: [1, 1], facing: 'south' },
  ]);
  assertNoJoinPair('mismatched edge span', [
    { id: 'm1', kind: 'table', at: [2, 1, 2], size: [2, 2], facing: 'north' },
    { id: 'm2', kind: 'table', at: [4, 1, 2], size: [1, 1], facing: 'north' },
  ]);
  assertNoJoinPair('staggered front/back overlap', [
    { id: 'st1', kind: 'table', at: [2, 1, 2], size: [2, 1], facing: 'north' },
    { id: 'st2', kind: 'table', at: [3, 1, 3], size: [2, 1], facing: 'north' },
  ]);
  assertNoJoinPair('different elevations', [
    { id: 'y1', kind: 'table', at: [2, 1, 2], size: [2, 1], facing: 'north' },
    { id: 'y2', kind: 'table', at: [4, 1.25, 2], size: [1, 1], facing: 'north' },
  ]);
  assertNoJoinPair('different join groups', [
    { id: 'dg1', kind: 'table', at: [2, 1, 2], size: [2, 1], facing: 'north' },
    { id: 'dg2', kind: 'sofa', at: [4, 1, 2], size: [1, 1], facing: 'north' },
  ]);
  assertNoJoinPair('diagonal rotation_deg', [
    { id: 'r1', kind: 'table', at: [2, 1, 2], size: [1, 1], facing: 'north', rotation_deg: 30 },
    { id: 'r2', kind: 'table', at: [3, 1, 2], size: [1, 1], facing: 'north' },
  ]);
  assertNoJoinPair('auto_join false on one side', [
    { id: 'aj1', kind: 'table', at: [2, 1, 2], size: [2, 1], facing: 'north' },
    { id: 'aj2', kind: 'table', at: [4, 1, 2], size: [1, 1], facing: 'north', auto_join: false },
  ]);
};

const testFractionalSubvoxelAndCardinalRotationBoundaries = (): void => {
  // Fractional coordinates straddling sub-voxel rounding boundaries must still join reciprocally.
  const fracSpecs: readonly InteriorPropSpec[] = [
    { id: 'fr1', kind: 'table', at: [2.3437, 1.1562, 2.3437], size: [2, 1], facing: 'north' },
    { id: 'fr2', kind: 'table', at: [4.344, 1.1565, 2.344], size: [1, 1], facing: 'north' },
  ];
  assert.deepEqual(resolveInteriorPropJoins(fracSpecs), [
    { ...NO_JOINS, right: true },
    { ...NO_JOINS, left: true },
  ]);

  // Exact 90-deg rotation_deg snaps to effective east facing and joins an east-facing neighbor.
  const rotSpecs: readonly InteriorPropSpec[] = [
    { id: 'rt1', kind: 'table', at: [2, 1, 2], size: [1, 1], facing: 'north', rotation_deg: 90 },
    { id: 'rt2', kind: 'table', at: [2, 1, 3], size: [1, 1], facing: 'east' },
  ];
  assert.deepEqual(resolveInteriorPropJoins(rotSpecs), [
    { ...NO_JOINS, right: true },
    { ...NO_JOINS, left: true },
  ]);
};

const testIndexedScaleReciprocity = (): void => {
  const cols = 300;
  const specs: InteriorPropSpec[] = [];
  for (let row = 0; row < 2; row += 1) {
    for (let col = 0; col < cols; col += 1) {
      specs.push({
        id: `t_${row}_${col}`,
        kind: 'table',
        at: [col * 2, 1, row],
        size: [2, 1],
        facing: 'north',
      });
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
      const idx = row * cols + col;
      assert.deepEqual(joins[idx], {
        left: col > 0,
        right: col < cols - 1,
        front: row === 1,
        back: row === 0,
      });
    }
  }
};

testUnequalWidthTablesAllFourFacings();
testFrontBackTablesAndGeometry();
testSofaAndTerminalOrientedJoins();
testNonContactingAndIncompatiblePairs();
testFractionalSubvoxelAndCardinalRotationBoundaries();
testIndexedScaleReciprocity();
console.log('ashfox interior prop neighbor join tests ok');
