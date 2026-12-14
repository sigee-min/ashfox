import { testStructureCatalog } from '../support/look';
import { cell } from '../support/blocks';
import { publishReadonly } from '../../src/readonlyBuffer';
import { computeStructureLighting } from '../../src/compiler/structure/mesh/lighting';
import { describeBlockState } from '../../src/compiler/structure/tiles/blocks';
import assert from 'node:assert/strict';
import {
  evaluateStructureQuality,
  type StructureGrid,
  type StructureProduct,
} from '../../src/index';
type StructureBakedMesh = StructureProduct['bakedMesh'];
const evaluateFixtureQuality = (grid: StructureGrid, uses: number, mesh: StructureBakedMesh) =>
  evaluateStructureQuality(
    grid,
    uses,
    { size: grid.size, sky: new Uint8Array(grid.voxels.length) },
    mesh,
    computeStructureLighting(grid, grid.states.map(describeBlockState), {}).lights,
  );
const makeGrid = (
  size: readonly [number, number, number],
  overrides: Partial<StructureGrid> = {},
): {
  readonly grid: StructureGrid;
  readonly voxels: Int32Array;
  readonly customTags: (string | null)[];
  readonly states: string[];
  readonly set: (x: number, y: number, z: number, state: string) => void;
} => {
  const [w, h, d] = size;
  const voxels = new Int32Array(w * h * d).fill(-1);
  const states = ['minecraft:air'];
  const stateIdx = new Map<string, number>([['minecraft:air', 0]]);
  const customTags = new Array<string | null>(w * h * d).fill(null);
  const set = (x: number, y: number, z: number, state: string): void => {
    let idx = stateIdx.get(state);
    if (idx === undefined) {
      idx = states.length;
      states.push(state);
      stateIdx.set(state, idx);
    }
    voxels[(y * d + z) * w + x] = idx;
  };
  const grid: StructureGrid = {
    id: 'test_struct',
    trim: testStructureCatalog.trim,
    dataVersion: 3955,
    density: 2,
    seed: 1,
    size,
    get states() {
      return states.map(cell);
    },
    voxels: publishReadonly(voxels),
    customTags,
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
    ...overrides,
  };
  return { grid, voxels, customTags, states, set };
};
const emptyMesh: StructureBakedMesh = {
  batches: [],
  textures: {},
  instances: [],
  rawFaceCount: 0,
  mergedQuadCount: 0,
};
const fillBox = (
  set: (x: number, y: number, z: number, state: string) => void,
  from: readonly [number, number, number],
  to: readonly [number, number, number],
  state: string,
): void => {
  for (let y = from[1]; y <= to[1]; y += 1) {
    for (let z = from[2]; z <= to[2]; z += 1) {
      for (let x = from[0]; x <= to[0]; x += 1) set(x, y, z, state);
    }
  }
};

const buildBareBox = (opts: { readonly door?: boolean; readonly roof?: boolean }, height = 4) => {
  const g = makeGrid([9, height + 3, 9]);
  fillBox(g.set, [1, 0, 1], [7, 0, 7], 'minecraft:cobblestone');
  fillBox(g.set, [1, 1, 1], [7, height, 7], 'minecraft:cobblestone');
  fillBox(g.set, [2, 1, 2], [6, height, 6], 'minecraft:air');
  if (opts.roof !== false)
    fillBox(g.set, [1, height + 1, 1], [7, height + 1, 7], 'minecraft:stone');
  if (opts.door !== false) {
    g.set(4, 1, 7, 'minecraft:oak_door[facing=north,half=lower,hinge=left,open=false]');
    g.set(4, 2, 7, 'minecraft:oak_door[facing=north,half=upper,hinge=left,open=false]');
  }
  g.set(4, 1, 4, 'minecraft:torch');
  return g;
};

const gateById = (report: ReturnType<typeof evaluateStructureQuality>, id: string) =>
  report.hardGates.find((gate) => gate.id === id)!;

const testHardGates = (): void => {
  const empty = makeGrid([5, 5, 5]);
  const emptyRep = evaluateFixtureQuality(empty.grid, 0, emptyMesh);
  assert.equal(gateById(emptyRep, 'visible_geometry').passed, false);
  assert.equal(emptyRep.metrics.skyLeakRate, 0);
  assert.ok(emptyRep.score <= 45);

  const floating = buildBareBox({ door: true, roof: true });
  floating.set(4, 3, 4, 'minecraft:stone');
  const floatRep = evaluateFixtureQuality(floating.grid, 0, emptyMesh);
  assert.equal(gateById(floatRep, 'structural_continuity').passed, false);
  assert.ok(floatRep.score <= 45);

  const noDoor = buildBareBox({ door: false, roof: true });
  const sealedRep = evaluateFixtureQuality(noDoor.grid, 0, emptyMesh);
  assert.equal(gateById(sealedRep, 'playable_circulation').passed, false);
  assert.ok(sealedRep.score <= 45);

  for (const height of [2, 4, 6]) {
    for (const rate of [0, 0.25, 1]) {
      const box = buildBareBox({ door: false, roof: rate !== 1 }, height);
      // Solid columns and roof holes over them are excluded from the evaluated footprint.
      fillBox(box.set, [2, 1, 6], [6, height, 6], 'minecraft:stone');
      if (rate === 0.25) fillBox(box.set, [2, height + 1, 5], [6, height + 1, 6], 'minecraft:air');
      const rep = evaluateFixtureQuality(box.grid, 0, emptyMesh);
      assert.equal(rep.metrics.skyLeakRate, rate, `headroom ${height}`);
      assert.equal(gateById(rep, 'weatherproof_enclosure').passed, rate === 0);
      if (rate !== 0) assert.ok(rep.score <= 45);
    }
  }
};

const testBareBoxVsRichBuilding = (): void => {
  const bare = buildBareBox({ door: true, roof: true });
  const bareRep = evaluateFixtureQuality(bare.grid, 0, emptyMesh);
  assert.equal(
    bareRep.hardGates.every((g) => g.passed),
    true,
    JSON.stringify(bareRep.hardGates.filter((g) => !g.passed)),
  );
  assert.ok(bareRep.score < 55, `Expected bare box < 55, got ${bareRep.score}`);
  assert.equal(bareRep.passed, false);
  assert.ok(bareRep.topDeductions.length > 0);

  const rich = makeGrid([13, 14, 13], {
    floors: [
      { name: 'ground', y: 0, height: 4 },
      { name: 'upper', y: 4, height: 4 },
    ],
    rooms: [
      {
        name: 'hall',
        kind: 'living',
        acousticSpace: 'timber_room',
        from: [1, 0, 1],
        to: [11, 4, 11],
        enclosed: true,
      },
      {
        name: 'loft',
        kind: 'bedroom',
        acousticSpace: 'small_chamber',
        from: [1, 4, 1],
        to: [11, 8, 11],
        enclosed: true,
      },
    ],
    openings: [
      {
        kind: 'door',
        room: 'hall',
        wall: 'south',
        from: [6, 1, 11],
        to: [6, 2, 11],
        hinge: 'left',
      },
      { kind: 'window', room: 'hall', wall: 'south', from: [3, 2, 11], to: [3, 3, 11] },
    ],
    hasRoofTrim: true,
    roofCount: 1,
    chimneyCount: 1,
    customPlacements: [
      {
        x: 5,
        y: 1,
        z: 12,
        assetAlias: 's#lantern',
        fallbackState: 'minecraft:lantern[hanging=false]',
        facing: 'south',
      },
      {
        x: 7,
        y: 1,
        z: 12,
        assetAlias: 's#pillar',
        fallbackState: 'minecraft:chiseled_stone_bricks',
        facing: 'south',
      },
    ],
    semanticStats: {
      roomCount: 2,
      facadeCount: 4,
      stairCount: 1,
      weatheringCount: 1,
      rawSetCount: 1,
    },
  });
  fillBox(rich.set, [1, 0, 1], [11, 0, 11], 'minecraft:cobblestone');
  fillBox(rich.set, [2, 0, 2], [10, 0, 10], 'minecraft:oak_planks');
  fillBox(rich.set, [1, 1, 1], [11, 8, 11], 'minecraft:white_terracotta');
  fillBox(rich.set, [2, 1, 2], [10, 3, 10], 'minecraft:air');
  fillBox(rich.set, [1, 4, 1], [11, 4, 11], 'minecraft:spruce_planks');
  fillBox(rich.set, [2, 5, 2], [10, 7, 10], 'minecraft:air');
  fillBox(rich.set, [1, 8, 1], [11, 8, 11], 'minecraft:spruce_planks');
  fillBox(rich.set, [0, 9, 0], [12, 9, 12], 'minecraft:spruce_stairs[facing=north,half=bottom]');
  fillBox(rich.set, [2, 10, 2], [10, 10, 10], 'minecraft:spruce_slab[type=bottom]');
  rich.set(6, 1, 11, 'minecraft:spruce_door[facing=north,half=lower,hinge=left,open=false]');
  rich.set(6, 2, 11, 'minecraft:spruce_door[facing=north,half=upper,hinge=left,open=false]');
  for (const [wx, wz] of [
    ...([3, 9] as const).flatMap((x) => ([1, 11] as const).map((z) => [x, z] as const)),
    ...([1, 11] as const).flatMap((x) => ([4, 8] as const).map((z) => [x, z] as const)),
  ]) {
    for (const wy of [2, 3, 6]) rich.set(wx, wy, wz, 'minecraft:glass_pane');
  }
  for (const [cx, cz] of [
    [1, 1],
    [11, 1],
    [1, 11],
    [11, 11],
  ]) {
    fillBox(rich.set, [cx, 1, cz], [cx, 8, cz], 'minecraft:spruce_log[axis=y]');
  }
  for (const sx of [2, 4, 8, 10]) {
    rich.set(sx, 2, 12, 'minecraft:oak_trapdoor[facing=north,half=bottom,open=true]');
  }
  rich.set(4, 1, 12, 'minecraft:lantern[hanging=false]');
  rich.customTags[(1 * 13 + 12) * 13 + 5] = 's#lantern';
  rich.set(5, 1, 12, 'minecraft:lantern[hanging=false]');
  rich.customTags[(1 * 13 + 12) * 13 + 7] = 's#pillar';
  rich.set(7, 1, 12, 'minecraft:chiseled_stone_bricks');
  for (let i = 0; i < 4; i += 1) {
    if (i > 0) rich.set(3 + i, i, 3, 'minecraft:oak_planks');
    rich.set(3 + i, 1 + i, 3, 'minecraft:oak_stairs[facing=east,half=bottom]');
    rich.set(3 + i, 4, 3, 'minecraft:air');
    if (i > 0) rich.set(3 + i, 5, 3, 'minecraft:air');
  }
  rich.set(8, 1, 8, 'minecraft:red_bed[facing=north,part=head]');
  rich.set(8, 1, 7, 'minecraft:chest[facing=north]');
  rich.set(3, 1, 8, 'minecraft:crafting_table');
  rich.set(3, 1, 9, 'minecraft:bookshelf');
  rich.set(9, 1, 3, 'minecraft:furnace[facing=south,lit=true]');
  rich.set(6, 1, 8, 'minecraft:red_carpet');
  rich.set(6, 3, 6, 'minecraft:lantern[hanging=true]');
  rich.set(6, 7, 6, 'minecraft:lantern[hanging=true]');
  rich.set(8, 5, 8, 'minecraft:blue_bed[facing=north,part=head]');
  rich.set(9, 5, 8, 'minecraft:barrel[facing=up]');
  rich.set(6, 5, 6, 'minecraft:blue_carpet');

  const mesh: StructureBakedMesh = {
    batches: [],
    textures: {},
    instances: [],
    rawFaceCount: 1000,
    mergedQuadCount: 320,
  };
  const richRep = evaluateFixtureQuality(rich.grid, 3, mesh);
  assert.equal(
    richRep.hardGates.every((g) => g.passed),
    true,
    JSON.stringify(richRep.hardGates.filter((g) => !g.passed)),
  );
  assert.equal(
    richRep.pillars.reduce((s, p) => s + p.maxScore, 0),
    100,
  );
  assert.ok(richRep.score >= 85, `Expected rich building >= 85, got ${richRep.score}`);
  assert.equal(richRep.passed, true);
  assert.equal(richRep.grade, 'excellent');

  const richEmptyRep = evaluateFixtureQuality(rich.grid, 3, emptyMesh);
  assert.ok(
    richEmptyRep.score >= 85,
    `Expected rich building with emptyMesh >= 85, got ${richEmptyRep.score}`,
  );
};

const testDualGridMassingAndTrimBonuses = (): void => {
  const buildFixture = (upgraded: boolean) => {
    const g = makeGrid([11, 11, 11], {
      floors: [
        { name: 'ground', y: 0, height: 4 },
        {
          name: 'upper',
          y: 4,
          height: 4,
          ...(upgraded ? { jetty: { south: 1, north: 1 } } : {}),
        },
      ],
      rooms: [
        {
          name: 'hall',
          kind: 'living',
          acousticSpace: 'timber_room',
          from: [1, 0, 1],
          to: [9, 4, 9],
          enclosed: true,
          shape: upgraded ? 'octagon' : 'rect',
        },
      ],
      openings: [
        {
          kind: 'door',
          room: 'hall',
          wall: 'south',
          from: [5, 1, 9],
          to: [5, 2, 9],
          hinge: 'left',
        },
        {
          kind: upgraded ? 'bay_window' : 'window',
          room: 'hall',
          wall: 'east',
          from: [9, 2, 5],
          to: [9, 2, 5],
        },
        ...(upgraded
          ? [
              {
                kind: 'arcade' as const,
                room: 'hall',
                wall: 'west' as const,
                from: [1, 1, 4] as const,
                to: [1, 2, 6] as const,
              },
            ]
          : []),
      ],
      roofCount: upgraded ? 2 : 1,
      semanticStats: {
        roomCount: 1,
        facadeCount: 1,
        stairCount: 0,
        weatheringCount: 0,
        rawSetCount: 2,
      },
    });
    fillBox(g.set, [1, 0, 1], [9, 0, 9], 'minecraft:cobblestone');
    fillBox(g.set, [1, 1, 1], [9, 6, 9], 'minecraft:white_terracotta');
    fillBox(g.set, [2, 1, 2], [8, 5, 8], 'minecraft:air');
    fillBox(g.set, [1, 6, 1], [9, 6, 9], 'minecraft:spruce_planks');
    fillBox(g.set, [1, 7, 1], [9, 7, 9], 'minecraft:stone');
    g.set(5, 1, 9, 'minecraft:spruce_door[facing=north,half=lower,hinge=left,open=false]');
    g.set(5, 2, 9, 'minecraft:spruce_door[facing=north,half=upper,hinge=left,open=false]');
    g.set(5, 2, 1, 'minecraft:glass_pane');
    g.set(5, 3, 1, 'minecraft:glass_pane');
    g.set(5, 1, 5, 'minecraft:lantern[hanging=false]');
    return g;
  };

  const base = buildFixture(false);
  const upg = buildFixture(true);
  const baseMesh: StructureBakedMesh = { ...emptyMesh, rawFaceCount: 500, mergedQuadCount: 340 };
  const trimMesh: StructureBakedMesh = { ...baseMesh, trimCount: 36 };

  const baseRep = evaluateFixtureQuality(base.grid, 1, baseMesh);
  const upgRep = evaluateFixtureQuality(upg.grid, 1, trimMesh);

  const p = (id: string) =>
    upgRep.pillars.find((x) => x.id === id)!.score >
    baseRep.pillars.find((x) => x.id === id)!.score;
  assert.ok(p('architecture'), 'Expected massing variety bonus in architecture pillar');
  assert.ok(p('facade'), 'Expected trim & bay_window/arcade bonus in facade pillar');
  assert.ok(p('craft'), 'Expected trimCount bonus in craft pillar');
  assert.ok(upgRep.score > baseRep.score);
};

const testStairHardGates = (): void => {
  const evalStair = (blockEntry: boolean, blockExit: boolean, sealWall: boolean) => {
    const g = makeGrid([13, 12, 13], {
      floors: [
        { name: 'ground', y: 0, height: 4 },
        { name: 'upper', y: 4, height: 4 },
      ],
      rooms: [
        {
          name: 'hall',
          kind: 'living',
          acousticSpace: 'timber_room',
          from: [1, 0, 1],
          to: [11, 4, 11],
          enclosed: true,
        },
        {
          name: 'loft',
          kind: 'bedroom',
          acousticSpace: 'small_chamber',
          from: [1, 4, 1],
          to: [11, 8, 11],
          enclosed: true,
        },
      ],
      openings: [
        {
          kind: 'door',
          room: 'hall',
          wall: 'south',
          from: [6, 1, 11],
          to: [6, 2, 11],
          hinge: 'left',
        },
      ],
      stairs: [
        {
          id: 'stair_0',
          inRoom: 'hall',
          style: 'straight',
          yFrom: 0,
          yTo: 4,
          facing: 'east',
          exitFacing: 'east',
          stepCells: [0, 1, 2, 3].map((i) => [4 + i, 1 + i, 5] as const),
          entryCells: [
            [3, 1, 5],
            [2, 1, 5],
          ],
          exitCells: [
            [8, 5, 5],
            [9, 5, 5],
          ],
        },
      ],
      hasRoofTrim: true,
      roofCount: 1,
      semanticStats: {
        roomCount: 2,
        facadeCount: 1,
        stairCount: 1,
        weatheringCount: 0,
        rawSetCount: 0,
      },
    });
    const fills: readonly [[number, number, number], [number, number, number], string][] = [
      [[1, 0, 1], [11, 0, 11], 'minecraft:oak_planks'],
      [[1, 1, 1], [11, 8, 11], 'minecraft:white_terracotta'],
      [[2, 1, 2], [10, 3, 10], 'minecraft:air'],
      [[2, 4, 2], [10, 4, 10], 'minecraft:spruce_planks'],
      [[2, 5, 2], [10, 7, 10], 'minecraft:air'],
      [[1, 8, 1], [11, 8, 11], 'minecraft:spruce_planks'],
    ];
    for (const [f, t, m] of fills) fillBox(g.set, f, t, m);
    g.set(6, 1, 11, 'minecraft:spruce_door[facing=north,half=lower,hinge=left,open=false]');
    g.set(6, 2, 11, 'minecraft:spruce_door[facing=north,half=upper,hinge=left,open=false]');
    for (let i = 0; i < 4; i += 1) {
      if (i > 0) g.set(4 + i, i, 5, 'minecraft:oak_planks');
      g.set(4 + i, 1 + i, 5, 'minecraft:oak_stairs[facing=east,half=bottom]');
      g.set(4 + i, 4, 5, 'minecraft:air');
      if (i > 0) g.set(4 + i, 5, 5, 'minecraft:air');
    }
    if (blockEntry) g.set(3, 1, 5, 'minecraft:stone_bricks');
    if (blockExit) g.set(9, 5, 5, 'minecraft:stone_bricks');
    if (sealWall) fillBox(g.set, [2, 1, 7], [10, 3, 7], 'minecraft:stone_bricks');
    return evaluateFixtureQuality(g.grid, 1, emptyMesh);
  };
  const blocked = evalStair(true, true, false);
  const disconn = evalStair(false, false, true);
  const clean = evalStair(false, false, false);
  assert.equal(blocked.passed || disconn.passed, false);
  for (const [rep, id, ok] of [
    [blocked, 'stair_entry_blocked', false],
    [blocked, 'stair_exit_blocked', false],
    [disconn, 'door_to_stair_disconnected', false],
    [clean, 'stair_entry_blocked', true],
    [clean, 'stair_exit_blocked', true],
    [clean, 'door_to_stair_disconnected', true],
  ] as const)
    assert.equal(gateById(rep, id).passed, ok);
};

testHardGates();
testBareBoxVsRichBuilding();
testDualGridMassingAndTrimBonuses();
testStairHardGates();
console.log('ashfox structure 4-pillar audit tests ok');
