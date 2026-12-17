import assert from 'node:assert/strict';
import type { CirculationResult } from '../../src/audit/structure/circulation';
import { evaluateCraftPillar } from '../../src/audit/structure/craftScore';
import { analyzeEnclosure } from '../../src/audit/structure/enclosure';
import {
  analyzeFacade,
  evaluateArchitecture,
  evaluateFacade,
} from '../../src/audit/structure/facadeScore';
import { evaluateInteriorPillar } from '../../src/audit/structure/interiorScore';
import { buildPaletteMeta } from '../../src/audit/structure/paletteMeta';
import { scoreStructureSpecs, structureScoreSpec } from '../../src/audit/structure/scoreSpec';
import type {
  StructureAuditMetrics,
  StructureGrid,
  StructureOpeningMeta,
} from '../../src/compiler/structure/contract';
import { publishReadonly } from '../../src/readonlyBuffer';
import { cell } from '../support/blocks';
import { makeStructureGrid } from './harness';

const grid = makeStructureGrid([5, 10, 7], { id: 'score_fixture' }).grid;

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

const testFacadeOpeningRatios = (): void => {
  const baseGrid = makeStructureGrid([1, 1, 1], { id: 'facade_opening_fixture' }).grid;
  const inspectFacade = (fixture: StructureGrid) => {
    const palette = buildPaletteMeta(fixture.states);
    return analyzeFacade(fixture, palette, analyzeEnclosure(fixture, palette));
  };
  const facadeFixture = (
    padding: number,
    layout: 'exterior' | 'shared' | 'adjacent',
  ): StructureGrid => {
    const right = layout === 'adjacent' ? 4 : 3;
    const [w, h, d] = [right + 4 + 2 * padding, 5, 5 + 2 * padding] as const;
    const voxels = new Int32Array(w * h * d).fill(-1);
    const offset = ([x, y, z]: StructureOpeningMeta['from']) =>
      [x + padding, y, z + padding] as const;
    const set = (x: number, y: number, z: number, state: number) =>
      (voxels[(y * d + z + padding) * w + x + padding] = state);
    for (let y = 0; y < h; y += 1)
      for (let z = 0; z < 5; z += 1)
        for (let x = 0; x <= right + 3; x += 1) {
          const shell = y === 0 || y === 4 || z === 0 || z === 4 || x === 0 || x === right + 3;
          set(x, y, z, shell || x === 3 || x === right ? 1 : 0);
        }
    const openings: StructureOpeningMeta[] = [];
    const addOpening = (
      kind: StructureOpeningMeta['kind'],
      wall: StructureOpeningMeta['wall'],
      from: StructureOpeningMeta['from'],
      to: StructureOpeningMeta['to'],
      state?: number,
    ): void => {
      openings.push({
        kind,
        room: from[0] > 3 ? 'right' : 'left',
        wall,
        from: offset(from),
        to: offset(to),
      });
      if (state === undefined) return;
      for (let y = from[1]; y <= to[1]; y += 1)
        for (let z = from[2]; z <= to[2]; z += 1)
          for (let x = from[0]; x <= to[0]; x += 1) set(x, y, z, state);
    };
    if (layout === 'adjacent') {
      addOpening('arch', 'east', [3, 1, 2], [3, 2, 2], 0);
      for (const y of [1, 2]) set(4, y, 2, 0);
    } else {
      addOpening('window', 'north', [1, 2, 0], [1, 3, 0], 2);
      addOpening('door', 'east', [6, 1, 2], [6, 2, 2], 3);
      addOpening('arch', 'west', [0, 1, 2], [0, 3, 2], 0);
      addOpening('arcade', 'south', [4, 1, 4], [5, 3, 4], 0);
      for (const x of [4, 5]) set(x, 3, 4, 4);
    }
    if (layout === 'shared') {
      addOpening('door', 'east', [3, 1, 1], [3, 2, 1], 3);
      addOpening('arch', 'east', [3, 1, 2], [3, 2, 2], 0);
      addOpening('window', 'east', [3, 1, 3], [3, 2, 3], 2);
      for (let i = 0; i < 64; i += 1) addOpening('arch', 'north', [2, 1, 0], [2, 2, 0]);
      openings.push(openings[2]!);
    }
    const rooms = [0, right].map((x, i): StructureGrid['rooms'][number] => ({
      name: i === 0 ? 'left' : 'right',
      kind: 'living',
      acousticSpace: 'timber_room',
      enclosed: true,
      from: offset([x, 0, 0]),
      to: offset([x + 3, 4, 4]),
    }));
    return {
      ...baseGrid,
      size: [w, h, d],
      states: ['air', 'stone_bricks', 'glass_pane', 'oak_door', 'stone_brick_stairs'].map(cell),
      voxels: publishReadonly(voxels),
      customTags: new Array<string | null>(voxels.length).fill(null),
      rooms,
      openings:
        layout === 'adjacent'
          ? openings.map((o) => ({ ...o, connectsRooms: ['left', 'right'] as const }))
          : openings,
    };
  };

  for (const padding of [0, 1]) {
    for (const layout of ['exterior', 'shared'] as const) {
      const fixture = facadeFixture(padding, layout);
      const stats = inspectFacade(fixture);
      assert.equal(stats.openingRatio, 11 / 80);
      const metric = evaluateFacade(fixture, 1, stats).metrics.find(
        (m) => m.id === 'facade.openings',
      );
      assert.equal(metric?.value, 11 / 80);
      assert.equal(metric?.detail, '14% openings, 1 doorway(s)');
    }
    const adjacent = facadeFixture(padding, 'adjacent');
    assert.deepEqual(adjacent.openings[0]?.connectsRooms, ['left', 'right']);
    assert.equal(inspectFacade(adjacent).openingRatio, 0);
  }

  for (const roofed of [false, true]) {
    const [w, h, d] = [7, 3, 7];
    const voxels = new Int32Array(w * h * d);
    voxels.fill(1, 0, w * d);
    for (let z = 0; z < d; z += 1)
      for (let x = 0; x < w; x += 1)
        if (x < 2 || x >= w - 2 || z < 2 || z >= d - 2) voxels[(d + z) * w + x] = 1;
    voxels[(d + 3) * w + 1] = 2;
    if (roofed) voxels.fill(1, 2 * w * d);
    const fixture: StructureGrid = {
      ...baseGrid,
      size: [w, h, d],
      states: ['minecraft:air', 'minecraft:stone_bricks', 'minecraft:glass_pane'].map(cell),
      voxels: publishReadonly(voxels),
      customTags: new Array<string | null>(voxels.length).fill(null),
    };
    assert.equal(inspectFacade(fixture).openingRatio, roofed ? 0 : 0.0278);
  }

  for (const state of [-1, 0, 1, 2]) {
    const fixture: StructureGrid = {
      ...baseGrid,
      size: [1, 2, 1],
      states: ['minecraft:air', 'minecraft:glass_pane', 'minecraft:stone_bricks'].map(cell),
      voxels: publishReadonly(new Int32Array([-1, state])),
      customTags: [null, null],
      openings: [{ kind: 'arch', room: 'open', wall: 'west', from: [0, 1, 0], to: [0, 1, 0] }],
    };
    assert.equal(inspectFacade(fixture).openingRatio, state === 0 || state === 1 ? 1 : 0);
  }
};

testCutoffAndRounding();
testFacadeOpeningRatios();

console.log('ashfox structure score specs and facade opening ratio tests ok');
