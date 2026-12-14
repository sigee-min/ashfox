import { testStructureCatalog } from '../support/look';
import { cell } from '../support/blocks';
import assert from 'node:assert/strict';
import { evaluateCraftPillar } from '../../src/audit/structure/craftScore';
import { evaluateArchitecture, evaluateFacade } from '../../src/audit/structure/facadeScore';
import { evaluateInteriorPillar } from '../../src/audit/structure/interiorScore';
import { scoreStructureSpecs, structureScoreSpec } from '../../src/audit/structure/scoreSpec';
import type { CirculationResult } from '../../src/audit/structure/circulation';
import type { StructureAuditMetrics, StructureGrid } from '../../src/compiler/structure/contract';
import { publishReadonly } from '../../src/readonlyBuffer';

const grid: StructureGrid = {
  id: 'score_fixture',
  trim: testStructureCatalog.trim,
  dataVersion: 3955,
  density: 2,
  seed: 1,
  size: [5, 10, 7],
  states: ['minecraft:air'].map(cell),
  voxels: publishReadonly(new Int32Array(350).fill(-1)),
  customTags: new Array<string | null>(350).fill(null),
  customPlacements: [],
  floors: [],
  rooms: [],
  openings: [],
  sockets: [],
  hasRoofTrim: false,
  roofCount: 0,
  dormerCount: 0,
  chimneyCount: 0,
  semanticStats: {
    roomCount: 0,
    facadeCount: 0,
    stairCount: 0,
    weatheringCount: 0,
    rawSetCount: 0,
  },
};

const facade: Parameters<typeof evaluateArchitecture>[5] = {
  facadeReliefRatio: 0.05,
  openingRatio: 0.04,
  roofShapeBlocks: 5,
  footprintCols: 35,
  heightVariance: 0.65,
  exteriorAccents: 2,
  framingBlocks: 4,
  blankWall: {
    exceeded: false,
    area: 0,
    rectArea: 0,
    rectW: 0,
    rectH: 0,
    direction: 'north',
    material: '',
    isLightMonotone: false,
  },
};

const circ: CirculationResult = {
  walkableCells: 24,
  reachableCells: 20,
  walkableReachRatio: 20 / 24,
  avgInteriorHeadroom: 2.5,
  accessibleDoorways: 1,
  accessibleDoorwayIds: ['door(2,1,0)'],
  declaredDoorways: 1,
  unreachableRooms: [],
  unreachableFloors: [],
  verticalConnectors: 0,
  stairEntryBlocked: [],
  stairExitBlocked: [],
  doorToStairDisconnected: [],
};

const metrics: StructureAuditMetrics = {
  blockCount: 100,
  interiorCells: 40,
  walkableCells: circ.walkableCells,
  walkableReachRatio: circ.walkableReachRatio,
  avgInteriorHeadroom: circ.avgInteriorHeadroom,
  skyLeakRate: 0,
  litInteriorRatio: 0.6,
  facadeReliefRatio: facade.facadeReliefRatio,
  openingRatio: facade.openingRatio,
  accessibleDoorways: circ.accessibleDoorways,
  lightSources: 2,
  furnitureCount: 4,
  distinctMaterials: 5,
  shapeKinds: 3,
  prefabUses: 1,
  customAssetCount: 0,
  greedyCompressionRatio: 0.5,
  semanticRatio: 0.5,
};

const scores = {
  architecture: evaluateArchitecture(grid, 100, 3, 40, 1, facade),
  facade: evaluateFacade(grid, 1, facade),
  interior: evaluateInteriorPillar(grid, circ, 0.6, 2, 4, 3),
  craft: evaluateCraftPillar(grid, metrics),
};

type ExpectedMetric = readonly [
  id: string,
  label: string,
  score: number,
  maxScore: number,
  value: number,
  target: number,
  detail: string,
  lostPoints: number,
  fix: string,
];

// These expectations pin the original ordinary-pillar receipts, including deduction order.
const assertPillar = (
  pillar: keyof typeof scores,
  expectedScore: number,
  expected: readonly ExpectedMetric[],
): void => {
  assert.deepEqual(scores[pillar], {
    score: expectedScore,
    metrics: expected.map(([id, label, score, maxScore, value, target, detail]) => ({
      id,
      label,
      score,
      maxScore,
      value,
      target,
      detail,
    })),
    deductions: expected.map(([id, label, , , , , detail, lostPoints, fix]) => ({
      metricId: id,
      pillar,
      lostPoints,
      summary: `${label}: ${detail}`,
      targets: [],
      fix,
    })),
  });
};

assertPillar('architecture', 5.87, [
  [
    'arch.footprint',
    'Structural Massing & Scale',
    1.28,
    7,
    100,
    200,
    '100 blocks across 5x10x7',
    5.72,
    'Expand structural footprint and vertical massing.',
  ],
  [
    'arch.roof_craft',
    'Roof Form & Silhouette',
    0.44,
    9,
    5,
    20,
    '5 roof slope/trim blocks, variance 0.65',
    8.56,
    'Add pitched stair/slab roof, overhang trim, dormers, or chimney silhouette.',
  ],
  [
    'arch.form_variety',
    'Form & Shape Variety',
    1.86,
    8,
    3,
    6,
    '3 distinct block shapes',
    6.14,
    'Combine stairs, slabs, walls, fences, and trims for richer form contrast.',
  ],
  [
    'arch.composition',
    'Spatial Composition',
    2.29,
    6,
    0,
    3,
    '0 declared rooms, 40 interior cells',
    3.71,
    'Organize multi-room or multi-floor layouts with clear entrances.',
  ],
]);

assertPillar('facade', 7.41, [
  [
    'facade.relief',
    'Facade Relief & Depth',
    1.93,
    9,
    0.05,
    0.16,
    '5% exterior relief elements',
    7.07,
    'Break flat walls with recessed windows, shutters, sills, lintels, and pilasters.',
  ],
  [
    'facade.openings',
    'Openings & Fenestration Rhythm',
    3.97,
    7,
    0.04,
    0.1,
    '4% openings, 1 doorway(s)',
    3.03,
    'Add framed windows and doors across primary elevations.',
  ],
  [
    'facade.framing',
    'Timber/Stone Structural Framing',
    0.71,
    5,
    4,
    16,
    '4 framing/column elements',
    4.29,
    'Add corner posts, horizontal timber beams, or plinth stone trims.',
  ],
  [
    'facade.accents',
    'Exterior Lanterns & Trim Accents',
    0.8,
    4,
    2,
    6,
    '2 exterior accent blocks',
    3.2,
    'Mount exterior wall lanterns, shutters, flower boxes, or porch railings.',
  ],
]);

assertPillar('interior', 12.39, [
  [
    'interior.space',
    'Walkable Area & Headroom',
    3.33,
    6,
    24,
    48,
    '24 walkable cells, 2.5m avg headroom',
    2.67,
    'Provide >= 2.5m headroom and generous walkable room footprints.',
  ],
  [
    'interior.circulation',
    'Capsule Connectivity & Doors',
    3.5,
    6,
    0.8333,
    1,
    '83% reachable, 1 doorway(s)',
    2.5,
    'Connect all rooms and upper floors via doors and navigable stairs.',
  ],
  [
    'interior.lighting',
    'Warm Interior Lighting',
    2.8,
    7,
    0.6,
    0.85,
    '60% lit interior, 2 light source(s)',
    4.2,
    'Place lanterns, torches, or lit hearths across dark room corners.',
  ],
  [
    'interior.furnishing',
    'Interior Furnishing & Props',
    2.76,
    6,
    4,
    8,
    '4 furniture blocks across 3 types',
    3.24,
    'Furnish rooms with properly oriented beds, chests, hearths, tables, bookshelves, and rugs.',
  ],
]);

assertPillar('craft', 7.67, [
  [
    'craft.palette',
    'Material Palette Richness',
    2,
    7,
    5,
    10,
    '5 distinct block materials',
    5,
    'Mix complementary stone, timber, trim, glass, and accent block materials.',
  ],
  [
    'craft.modularity',
    'Modular Prefabs & Semantic DSL',
    2.67,
    5,
    1,
    3,
    '1 prefab uses, density=2',
    2.33,
    'Reuse modular prefabs/modules and semantic room/facade/roof directives.',
  ],
  [
    'craft.custom_props',
    'Custom .ashfox Props',
    0,
    4,
    0,
    2,
    '0 custom prop types (0 placed)',
    4,
    'Import and place custom .ashfox props such as wall lanterns or carved pillars.',
  ],
  [
    'craft.optimization',
    'Greedy Mesh Optimization',
    3,
    4,
    0.5,
    0.4,
    'Greedy stats deferred',
    1,
    'Use cohesive wall/floor planes so greedy meshing merges coplanar quads.',
  ],
]);

const testCutoffAndRounding = (): void => {
  const cases = [
    // Metric rounding can move a deduction to either side of the cutoff.
    ['below', 0.764, 1, 0.76],
    ['exact', 0.75, 1, 0.75],
    ['above', 0.744, 1, 0.74],
    ['roundsToCutoff', 0.75, 1.004, 0.75],
    ['roundsPastCutoff', 0.75, 1.006, 0.75],
    ['clampedFull', 1.2, 1, 1],
    ['clampedZero', -0.1, 1, 0],
  ] as const;
  const specs = cases.map(([id, ratio, maxScore]) =>
    structureScoreSpec(id, id, ratio, maxScore, 0.123456, 0.987654, `detail ${id}`, `fix ${id}`),
  );
  const expectedMetrics = cases.map(([id, , maxScore, score]) => ({
    id,
    label: id,
    score,
    maxScore,
    value: 0.1235,
    target: 0.987654,
    detail: `detail ${id}`,
  }));
  const lost = [
    ['above', 0.26],
    ['roundsPastCutoff', 0.26],
    ['clampedZero', 1],
  ] as const;
  for (const pillar of ['architecture', 'facade', 'interior', 'craft'] as const) {
    assert.deepEqual(scoreStructureSpecs(pillar, specs), {
      score: 4.75,
      metrics: expectedMetrics,
      deductions: lost.map(([id, lostPoints]) => ({
        metricId: id,
        pillar,
        lostPoints,
        summary: `${id}: detail ${id}`,
        targets: [],
        fix: `fix ${id}`,
      })),
    });
    assert.equal(
      scoreStructureSpecs(pillar, [
        structureScoreSpec('a', 'A', 0.1, 1, 0, 1, '', ''),
        structureScoreSpec('b', 'B', 0.2, 1, 0, 1, '', ''),
      ]).score,
      0.3,
    );
    assert.deepEqual(scoreStructureSpecs(pillar, []), {
      score: 0,
      metrics: [],
      deductions: [],
    });
  }
};

testCutoffAndRounding();

console.log('ashfox ordinary structure score specs tests ok');
