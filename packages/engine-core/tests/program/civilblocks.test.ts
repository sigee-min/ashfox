import { surfaceWorld } from '../support/worldsurfaces';
import { testBridgeProfiles, testStructureCatalog } from '../support/look';
import { resolveWorldStructures } from '../../src/compiler/directory/world';
import { parseWorldSource } from '../../src/project/world';
import { storefront } from '../support/district';
import { compileWithStdLook } from '../support/look';
import { mock } from 'node:test';
import assert from 'node:assert/strict';
import { compileWorldCivilBlocks } from '../../src/compiler/world/civilBlocks';
import type { WorldCompiledRoad, WorldCompiledSettlement } from '../../src/compiler/world/contract';

const GRID_SIZE = 65;
const WORLD_SIZE = 64;
const CHUNK_SIZE = 32;

const gridIdx = (gx: number, gz: number): number => gz * GRID_SIZE + gx;

/** A curtain-wall rampart whose fort wall columns repeat over Y on the given road cells. */
const rampartSettlement = (
  cols: readonly (readonly [number, number])[],
  z: number,
): WorldCompiledSettlement => ({
  name: `rampart_${z}`,
  at: [0, z],
  radius: 4,
  safeZone: 2,
  padElevation: 20,
  placements: [],
  village: {
    plan: 'plaza_ring',
    center: 'none',
    dressing: 'low',
    plazaCenter: [0, z],
    plazaElevation: 20,
    plazaRadius: 0,
    lanes: [],
    plinths: [],
    exclusionMasks: [],
    props: [],
    fortification: {
      perimeter: [],
      wallSegments: [
        {
          id: `rampart_wall_${z}`,
          start: cols[0]!,
          end: cols[cols.length - 1]!,
          baseY: 1,
          topY: 81,
          thickness: 1,
        },
      ],
      towers: [],
      gatehouses: [],
    },
  },
});

const buildFixture = (includeRoadBlockingPiers: boolean) => {
  const total = GRID_SIZE * GRID_SIZE;
  const heights = new Float32Array(total);
  const baseHeights = new Float32Array(total);
  const roadMask = new Float32Array(total);
  const roadSurface = new Uint8Array(total);
  const riverMask = new Float32Array(total);
  const waterLevel = new Float32Array(total);

  for (let gz = 0; gz < GRID_SIZE; gz += 1) {
    const wz = gz - WORLD_SIZE * 0.5;
    for (let gx = 0; gx < GRID_SIZE; gx += 1) {
      const wx = gx - WORLD_SIZE * 0.5;
      const idx = gridIdx(gx, gz);
      heights[idx] = 10 + (wx + 24) * 0.45;
      baseHeights[idx] = 2;
      if ((wz >= -8 && wz <= -4) || (wz >= 4 && wz <= 8)) {
        roadMask[idx] = 1;
      }
    }
  }

  const roads: readonly WorldCompiledRoad[] = [
    {
      name: 'north_grade',
      kind: 'road',
      surface: 'cobble',
      width: 4,
      maxSlopeLimit: 0.5,
      actualMaxSlope: 0.45,
      points: [
        [-20, 12, -6],
        [20, 30, -6],
      ],
    },
    {
      name: 'south_grade',
      kind: 'road',
      surface: 'cobble',
      width: 4,
      maxSlopeLimit: 0.5,
      actualMaxSlope: 0.45,
      points: [
        [-20, 12, 6],
        [20, 30, 6],
      ],
    },
  ];

  const settlements: readonly WorldCompiledSettlement[] = [
    {
      name: 'west_hold',
      at: [-20, -20],
      radius: 8,
      safeZone: 4,
      padElevation: 48,
      placements: [
        {
          settlement: 'west_hold',
          structure: 'keep_a',
          alias: 'keep_north',
          position: [-20, 48, -20],
          facingDeg: 0,
          footprint: [6, 4],
          padElevation: 48,
          maxClearanceDelta: 1,
        },
      ],
    },
    {
      name: 'east_hold',
      at: [20, 20],
      radius: 8,
      safeZone: 4,
      padElevation: 50,
      placements: [
        {
          settlement: 'east_hold',
          structure: 'keep_b',
          alias: 'keep_south',
          position: [20, 50, 20],
          facingDeg: 90,
          footprint: [6, 4],
          padElevation: 50,
          maxClearanceDelta: 1,
        },
      ],
    },
  ];

  const northPierCols: readonly (readonly [number, number])[] = [
    [-4, -6],
    [-3, -6],
    [-2, -6],
    [-1, -6],
    [0, -6],
    [1, -6],
  ];
  const southPierCols: readonly (readonly [number, number])[] = [
    [-4, 6],
    [-3, 6],
    [-2, 6],
    [-1, 6],
    [0, 6],
    [1, 6],
  ];

  const ramparts = includeRoadBlockingPiers
    ? [rampartSettlement(northPierCols, -6), rampartSettlement(southPierCols, 6)]
    : [];

  return {
    input: {
      roadBindings: testBridgeProfiles.roadBindings,
      rejectFoundation: (actual: string, expected: string): never => {
        throw new RangeError(`${expected}: ${actual}`);
      },
      settlements: [...settlements, ...ramparts],
      structures: {},
      bridges: [],
      roads,
      heights,
      baseHeights,
      roadMask,
      roadSurface,
      riverMask,
      waterLevel,
      seaLevel: 0,
      gridSize: GRID_SIZE,
      size: WORLD_SIZE,
      chunkSize: CHUNK_SIZE,
    },
    pierCols: [...northPierCols, ...southPierCols],
  };
};

const testRepeatedYColumnDeduplicationAndDeterminism = (): void => {
  const { input, pierCols } = buildFixture(true);
  const first = compileWorldCivilBlocks(input);
  const second = compileWorldCivilBlocks(input);

  assert.deepEqual(
    first,
    second,
    'compileWorldCivilBlocks must be byte-stable across repeated runs',
  );

  const preSlopeBlocks = first.civilBlocks.filter(
    (b) => b.kind !== 'road_slope' && !(b.kind === 'staircase' && b.ownerId?.startsWith('road:')),
  );
  const uniquePreSlopeCols = new Set<string>();
  for (const blk of preSlopeBlocks) {
    uniquePreSlopeCols.add(`${blk.x},${blk.z}`);
  }
  assert.ok(
    preSlopeBlocks.length >= 3000,
    `expected repeated-Y stress fixture to emit >=3000 pre-slope blocks, got ${preSlopeBlocks.length}`,
  );
  assert.ok(
    preSlopeBlocks.length >= uniquePreSlopeCols.size * 40,
    `expected heavy vertical repetition (blocks=${preSlopeBlocks.length}, cols=${uniquePreSlopeCols.size})`,
  );

  const pierColKeys = new Set(pierCols.map(([x, z]) => `${x},${z}`));
  const roadSlopeBlocks = first.civilBlocks.filter(
    (b) => b.kind === 'road_slope' || (b.kind === 'staircase' && b.ownerId?.startsWith('road:')),
  );
  assert.ok(
    roadSlopeBlocks.some((b) => b.z < 0),
    'expected road slope blocks on unoccupied north corridor',
  );
  assert.ok(
    roadSlopeBlocks.some((b) => b.z > 0),
    'expected road slope blocks on unoccupied south corridor',
  );
  for (const blk of roadSlopeBlocks) {
    assert.equal(
      pierColKeys.has(`${blk.x},${blk.z}`),
      false,
      `road slope block (${blk.x},${blk.y},${blk.z}) must not overlap repeated-Y rampart column`,
    );
  }

  const baseline = compileWorldCivilBlocks(buildFixture(false).input);
  const baselineOnPierCols = baseline.civilBlocks.filter(
    (b) =>
      (b.kind === 'road_slope' || (b.kind === 'staircase' && b.ownerId?.startsWith('road:'))) &&
      pierColKeys.has(`${b.x},${b.z}`),
  );
  assert.ok(
    baselineOnPierCols.some((b) => b.z < 0) && baselineOnPierCols.some((b) => b.z > 0),
    'control check: both corridors emit road slope blocks on those columns when unoccupied',
  );
};

testRepeatedYColumnDeduplicationAndDeterminism();

const testOccupancyConsumers = (): void => {
  const { input } = buildFixture(false);
  const ferry = { ...input.roads[0]!, routeKind: 'ferry' as const };
  for (const roads of [[], [ferry]]) {
    const spy = mock.method(Set.prototype, 'add');
    try {
      const output = compileWorldCivilBlocks({ ...input, roads });
      assert.ok(output.civilBlocks.length > 1000);
      assert.ok(!spy.mock.calls.some((call) => typeof call.arguments[0] === 'string'));
    } finally {
      spy.mock.restore();
    }
  }
  const fixture = buildFixture(true);
  const rampart = fixture.input.settlements[2]!;
  const road = fixture.input.roads[0]!;
  const lane = {
    id: 'road:' + road.name,
    width: road.width,
    sidewalkWidthM: 0.1,
    points: road.points,
  };
  const withLane = { ...rampart, village: { ...rampart.village!, lanes: [lane] } };
  const settlements = fixture.input.settlements.map((s) => (s === rampart ? withLane : s));
  const onlyLane = compileWorldCivilBlocks({ ...fixture.input, settlements, roads: [] });
  const mixed = compileWorldCivilBlocks({ ...fixture.input, settlements, roads: [ferry] });
  const equivalent = compileWorldCivilBlocks({ ...fixture.input, roads: [road] });
  assert.ok(onlyLane.civilBlocks.some((b) => b.kind === 'road_slope'));
  assert.deepEqual(mixed, equivalent);
  const network = compileWorldCivilBlocks({
    ...fixture.input,
    settlements,
    roads: [fixture.input.roads[1]!],
  });
  const allRoads = compileWorldCivilBlocks({
    ...fixture.input,
    roads: [fixture.input.roads[1]!, road],
  });
  assert.deepEqual(network, allRoads);
  assert.deepEqual(onlyLane, equivalent);
};
testOccupancyConsumers();

const foundationFixture = (depth: number, width: number) => {
  const { input } = buildFixture(false);
  const s = input.settlements[0]!;
  const pad = {
    ...s.placements[0]!,
    position: [0, 0, 0] as const,
    footprint: [width, width] as const,
    padElevation: 0,
  };
  return {
    ...input,
    roads: [],
    settlements: [{ ...s, placements: [pad] }],
    heights: input.heights.fill(-depth),
    baseHeights: input.baseHeights.fill(0),
  };
};
const ordinary = compileWorldCivilBlocks(foundationFixture(3, 2));
assert.deepEqual(
  ordinary.civilBlocks.map((b) => b.y),
  Array(4).fill([-3, -2, -1]).flat(),
);
for (const fixture of [
  foundationFixture(100000000, 2),
  foundationFixture(2 ** 55, 2),
  foundationFixture(512, 48),
]) {
  let emitted = 0;
  const push = Array.prototype.push;
  Array.prototype.push = function (this: unknown[], ...items: unknown[]) {
    const first = items[0];
    if (first && typeof first === 'object' && 'shape' in first) {
      emitted++;
      throw new Error('unexpected voxel emission');
    }
    return push.apply(this, items);
  };
  try {
    assert.throws(() => compileWorldCivilBlocks(fixture), /safe foundation runs/);
  } finally {
    Array.prototype.push = push;
  }
  assert.equal(emitted, 0);
}

const compileStorefronts = (alias: string, custom?: ReturnType<typeof surfaceWorld>) => {
  const file = 'worlds/shops.ashfox';
  const settlement = (name: string, x: number, facing: string, offset: string) => `
    settlement ${name} {
      at = (${x}, 0); radius = 36; center = none; infill = false; dressing = low;
      flatten { elevation = 46; }
      buildings { use shop : ${alias} { offset = (${offset}); facing = ${facing}; } }
    }`;
  const unit = parseWorldSource(
    `ashfox 1
    world shops {
      import "../structures/store.ashfox" as ${alias};
      terrain { size = 192u; chunk_size = 64u; sea_level = 0; seed = 21; hydrology { rivers = 0; lakes = false; } }
      region plain { landform = continent; at = (0, 0); radius = 100; elevation = 46; climate = temperate; }
      ${settlement('west', -48, 'south', '0.5, 0, 16')}
      ${settlement('east', 48, 'east', '16, 0, 0.5')}
    }`,
    file,
  );
  const { structures } = resolveWorldStructures(testStructureCatalog, unit, file, storefront);
  const imports = new Map(structures);
  // Serialization enumerates keys once. Rebuilding a door-step map would scan values per settlement.
  const keys = mock.method(imports, 'keys');
  const values = mock.method(imports, 'values');
  const world = compileWithStdLook(
    unit,
    { file, structures: imports },
    undefined,
    custom?.profiles,
    custom?.surfaces,
  );
  const imported = imports.get(alias)!;
  const { distantProxy, facadeTrim, ...store } = world.structures!.store!;
  assert.equal(store.grid, imported.grid);
  assert.equal(store.blockDescriptors, imported.blockDescriptors);
  assert.deepEqual(store, imported);
  assert.ok(facadeTrim?.length);
  assert.deepEqual(distantProxy, {
    footprint: [9, 10],
    height: 15,
    offset: [0, 0],
    surface: 'spruce_planks',
  });
  for (const owner of ['west.shop', 'east.shop']) {
    const blocks = world.civilBlocks!.filter((b) => b.ownerId === owner);
    assert.ok(
      blocks.some((b) => b.kind === 'foundation' && b.tile !== 'stone_brick'),
      alias + '/' + owner,
    );
    assert.equal(
      blocks.filter((b) => b.kind === 'staircase' && b.shape === 'stair').length,
      1,
      owner,
    );
  }
  return {
    blocks: world.civilBlocks,
    facadeTrim,
    scans: keys.mock.callCount() + values.mock.callCount(),
  };
};
const original = compileStorefronts('store');
const renamed = compileStorefronts('market');
assert.deepEqual(renamed.blocks, original.blocks);
assert.deepEqual(renamed.facadeTrim, original.facadeTrim);
assert.equal(original.scans, 1);
assert.equal(renamed.scans, 1);
const masonry = surfaceWorld('port');
const shops = compileStorefronts('store', masonry);
assert.deepEqual(
  shops.blocks,
  original.blocks!.map((b) => (b.tile === 'bridge_arch' ? { ...b, tile: 'arch_port' } : b)),
);
assert.equal(
  shops.blocks!.filter(
    (b) =>
      b.ownerId?.endsWith('.shop') &&
      b.kind === 'staircase' &&
      b.shape === 'stair' &&
      b.tile === 'arch_port',
  ).length,
  2,
);
const port = rampartSettlement(
  [
    [0, 0],
    [2, 0],
  ],
  0,
);
const walls = compileWorldCivilBlocks({
  ...buildFixture(false).input,
  roads: [],
  roadBindings: masonry.profiles.roadBindings,
  settlements: [
    {
      ...port,
      village: {
        ...port.village!,
        retainingWalls: (['quay', 'masonry'] as const).map((style, z) => ({
          id: style,
          style,
          start: [0, z],
          end: [2, z],
          topY: 5,
          bottomY: 2,
          thickness: 1,
        })),
      },
    },
  ],
});
for (const [id, tile] of [
  ['quay', 'arch_port'],
  ['masonry', masonry.profiles.roadBindings.masonry],
]) {
  const blocks = walls.civilBlocks.filter((b) => b.ownerId === id);
  assert.ok(blocks.length && blocks.every((b) => b.tile === tile));
}
console.log('civilblocks tests ok');
