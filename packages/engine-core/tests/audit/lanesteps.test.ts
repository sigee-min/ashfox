import assert from 'node:assert/strict';
import { collectSettlementHardGates } from '../../src/audit/world/settlementGates';
import type {
  WorldCompiledLane,
  WorldCompiledSettlement,
  WorldProduct,
} from '../../src/compiler/world/contract';
import { sampleVoxelColumnElevation } from '../../src/compiler/world/terrain';
import {
  auditRetainingWallWalkability,
  auditVillageSettlements,
} from '../../src/compiler/world/village';
import { parseWorldSource } from '../../src/project/world';
import { compileWithStdLook } from '../support/look';

type Point3 = readonly [number, number, number];

interface StepCase {
  readonly label: string;
  readonly slopeX: number;
  readonly slopeZ: number;
  readonly points: readonly Point3[];
  readonly expectedDelta: number;
  readonly expectPass: boolean;
}

const BOUNDARY_CASES: readonly StepCase[] = [
  {
    label: 'exact one-step equality ascending (1 cell, delta 1 === gridSteps 1)',
    slopeX: 1,
    slopeZ: 0,
    points: [
      [0, 10, 0],
      [1, 11, 0],
    ],
    expectedDelta: 1,
    expectPass: true,
  },
  {
    label: 'exact one-step equality descending (1 cell, delta 1 === gridSteps 1)',
    slopeX: -1,
    slopeZ: 0,
    points: [
      [0, 10, 0],
      [1, 9, 0],
    ],
    expectedDelta: 1,
    expectPass: true,
  },
  {
    label: 'excessive step failure ascending (1 cell, delta 2 > gridSteps 1)',
    slopeX: 2,
    slopeZ: 0,
    points: [
      [0, 10, 0],
      [1, 12, 0],
    ],
    expectedDelta: 2,
    expectPass: false,
  },
  {
    label: 'excessive step failure descending (1 cell, delta 2 > gridSteps 1)',
    slopeX: -2,
    slopeZ: 0,
    points: [
      [0, 10, 0],
      [1, 8, 0],
    ],
    expectedDelta: 2,
    expectPass: false,
  },
  {
    label: 'diagonal exact Manhattan budget equality (1x1 cell, delta 2 === gridSteps 2)',
    slopeX: 1,
    slopeZ: 1,
    points: [
      [0, 10, 0],
      [1, 12, 1],
    ],
    expectedDelta: 2,
    expectPass: true,
  },
  {
    label: 'diagonal excessive step failure (1x1 cell, delta 3 > gridSteps 2)',
    slopeX: 2,
    slopeZ: 1,
    points: [
      [0, 10, 0],
      [1, 13, 1],
    ],
    expectedDelta: 3,
    expectPass: false,
  },
  {
    label: 'zero-length segment clamps gridSteps to 1',
    slopeX: 4,
    slopeZ: 0,
    points: [
      [0, 10, 0],
      [0, 10, 0],
    ],
    expectedDelta: 0,
    expectPass: true,
  },
];

const baseProduct = (): WorldProduct => {
  const source = parseWorldSource(
    `ashfox 1
world lane_steps {
  terrain { size = 64u; chunk_size = 32u; chunk_quads = 32; seed = 7; hydrology { rivers = 0; lakes = false; } }
  region meadow { landform = continent; at = (0, 0); radius = 40; elevation = 16; climate = temperate; }
}`,
    'lane_steps.ashfox',
  );
  return compileWithStdLook(source);
};

const linearHeights = (gridSize: number, slopeX: number, slopeZ: number): Float32Array =>
  Float32Array.from(
    { length: gridSize * gridSize },
    (_, i) => 10 + slopeX * (i % gridSize) + slopeZ * Math.floor(i / gridSize),
  );

const withLaneFixture = (
  product: WorldProduct,
  heights: Float32Array,
  lanes: readonly WorldCompiledLane[],
): WorldProduct => {
  const settlement: WorldCompiledSettlement = {
    name: 'hamlet',
    at: [0, 0],
    radius: 20,
    safeZone: 24,
    padElevation: 10,
    placements: [],
    village: {
      plan: 'hillside',
      center: 'well',
      dressing: 'low',
      plazaCenter: [0, 0],
      plazaRadius: 4,
      plazaElevation: 10,
      lanes,
      plinths: [],
      props: [],
      exclusionMasks: [],
    },
  };
  return {
    ...product,
    heightfield: { ...product.heightfield, heights },
    settlements: [settlement],
  };
};

const sampleDelta = (product: WorldProduct, a: Point3, b: Point3): number => {
  const { heights, gridSize, size, chunkSize } = product.heightfield;
  const ha = sampleVoxelColumnElevation(heights, gridSize, size, chunkSize, a[0], a[2]);
  const hb = sampleVoxelColumnElevation(heights, gridSize, size, chunkSize, b[0], b[2]);
  return Math.abs(hb - ha);
};

const assertBothGatesMatch = (
  product: WorldProduct,
  laneId: string,
  expectPass: boolean,
  context: string,
): void => {
  const village = auditVillageSettlements(product);
  const stairs = auditRetainingWallWalkability(product);
  const hardGate = collectSettlementHardGates(product).find(
    (g) => g.id === 'retaining_wall_step_walkability',
  )!;
  assert.equal(village.passed, expectPass, `village gate: ${context}`);
  assert.equal(stairs.passed, expectPass, `stair gate: ${context}`);
  assert.equal(hardGate.passed, expectPass, `settlement hard gate: ${context}`);
  assert.deepEqual(
    village.issues,
    expectPass ? [] : [`${laneId}:step`],
    `village diagnostics: ${context}`,
  );
  const expectedStairIssues = expectPass ? [] : [`hamlet.${laneId}:steep_stair`];
  assert.deepEqual(stairs.issues, expectedStairIssues, `stair diagnostics: ${context}`);
  assert.deepEqual(hardGate.targets, expectedStairIssues, `hard gate targets: ${context}`);
};

const testStepBoundaries = (base: WorldProduct): void => {
  const { gridSize, cellSize } = base.heightfield;
  assert.equal(cellSize, 1);
  for (const c of BOUNDARY_CASES) {
    const lane: WorldCompiledLane = { id: 'stair_a', isStepped: true, width: 2, points: c.points };
    const product = withLaneFixture(base, linearHeights(gridSize, c.slopeX, c.slopeZ), [lane]);
    assert.equal(sampleDelta(product, c.points[0]!, c.points[1]!), c.expectedDelta, c.label);
    assertBothGatesMatch(product, lane.id, c.expectPass, c.label);
  }
};

const testMultiSegment = (base: WorldProduct): void => {
  const steepHeights = linearHeights(base.heightfield.gridSize, 2, 0);
  const multiSeg: WorldCompiledLane = {
    id: 'multi_seg',
    isStepped: true,
    width: 2,
    points: [
      [0, 10, 0],
      [0, 10, 1],
      [1, 12, 1],
    ],
  };
  assertBothGatesMatch(
    withLaneFixture(base, steepHeights, [multiSeg]),
    multiSeg.id,
    false,
    'later segment exceeding gridSteps fails both gates',
  );
};

const testSelectionRules = (base: WorldProduct): void => {
  const steepHeights = linearHeights(base.heightfield.gridSize, 2, 0);
  const pts: readonly Point3[] = [
    [0, 10, 0],
    [1, 12, 0],
  ];

  // Target-alias unstepped lane: checked only by auditVillageSettlements, not stair walkability.
  const aliasLane: WorldCompiledLane = {
    id: 'spur_house',
    targetAlias: 'house_1',
    isStepped: false,
    width: 2,
    points: pts,
  };
  const aliasProduct = withLaneFixture(base, steepHeights, [aliasLane]);
  assert.equal(auditVillageSettlements(aliasProduct).passed, false);
  assert.deepEqual(auditVillageSettlements(aliasProduct).issues, ['spur_house:step']);
  assert.equal(auditRetainingWallWalkability(aliasProduct).passed, true);
  assert.deepEqual(auditRetainingWallWalkability(aliasProduct).issues, []);

  // Unstepped lane without targetAlias: skipped by both gates.
  const plainLane: WorldCompiledLane = {
    id: 'plain_road',
    isStepped: false,
    width: 2,
    points: pts,
  };
  assertBothGatesMatch(
    withLaneFixture(base, steepHeights, [plainLane]),
    plainLane.id,
    true,
    'unstepped lane without targetAlias is skipped by both gates',
  );

  // Stepped lane with targetAlias: checked by both gates with their respective diagnostic IDs.
  const steppedAlias: WorldCompiledLane = {
    id: 'stepped_spur',
    targetAlias: 'house_1',
    isStepped: true,
    width: 2,
    points: pts,
  };
  assertBothGatesMatch(
    withLaneFixture(base, steepHeights, [steppedAlias]),
    steppedAlias.id,
    false,
    'stepped lane with targetAlias fails both gates',
  );
};

const base = baseProduct();
testStepBoundaries(base);
testMultiSegment(base);
testSelectionRules(base);
