import assert from 'node:assert/strict';
import {
  compileStructureUnits,
  parseStructureSource,
  type CompiledModel,
  type StructureBakedMesh,
  type StructureGrid,
  type StructureLightingField,
} from '../../src';
import { buildStructureLodLevels } from '../../src/compiler/structure/mesh/greedy';
import { publishReadonly } from '../../src/readonlyBuffer';
import type { CardinalFacing, IntVec3 } from '../../src/project/structure/contract';
import { cell } from '../support/blocks';
import { testStructureCatalog, testSurfaceCatalog } from '../support/look';
import { compileDemoModel, minimalModel } from './asset/fixture';
import { resolveRel } from './structfixture';

type WedgeSpan = {
  readonly x0: number;
  readonly x1: number;
  readonly y0: number;
  readonly y1: number;
  readonly z0: number;
  readonly z1: number;
};

const compilePropModel = (): CompiledModel => {
  const res = compileDemoModel(
    minimalModel({
      contractCharts: 'chart hull { layout = box; coverage = opaque; }',
      textureBody:
        'background = bg; background_alpha = 255; palette { bg = #101010; wood = (#6a4526, #8f5e36, #b07a4c); } chart hull { layout = box; fill = wood; } grain none;',
      geometry: 'cube block { at = (-2u, 0u, -2u); size = (4u, 4u, 4u); surface = skin.hull; }',
    }),
  );
  assert.equal(res.ok, true, res.ok ? '' : JSON.stringify(res.diagnostics));
  if (!res.ok || res.products[0]?.kind !== 'model') throw new Error('Failed to compile prop');
  return res.products[0].model;
};

const extractStairWedges = (mesh: StructureBakedMesh, [w, , d]: IntVec3): WedgeSpan[] => {
  const out: WedgeSpan[] = [];
  for (const { positions: pos, normals: norm } of mesh.batches) {
    for (let v = 0; v < pos.length; v += 12) {
      const [nx, ny, nz] = [Math.abs(norm[v]!), Math.abs(norm[v + 1]!), Math.abs(norm[v + 2]!)];
      if (ny <= 0.5 || (nx <= 0.5 && nz <= 0.5)) continue;
      let [x0, x1, y0, y1, z0, z1] = [
        Infinity,
        -Infinity,
        Infinity,
        -Infinity,
        Infinity,
        -Infinity,
      ];
      for (let k = 0; k < 4; k += 1) {
        const [x, y, z] = [
          pos[v + k * 3]! + w / 2,
          pos[v + k * 3 + 1]!,
          pos[v + k * 3 + 2]! + d / 2,
        ];
        [x0, x1, y0, y1, z0, z1] = [
          Math.min(x0, x),
          Math.max(x1, x),
          Math.min(y0, y),
          Math.max(y1, y),
          Math.min(z0, z),
          Math.max(z1, z),
        ];
      }
      out.push({ x0, x1, y0, y1, z0, z1 });
    }
  }
  return out.sort(
    (a, b) => a.y0 - b.y0 || a.z0 - b.z0 || a.x0 - b.x0 || a.x1 - b.x1 || a.z1 - b.z1,
  );
};

const wedgeOverlapsCell = (w: WedgeSpan, [x, y, z]: IntVec3): boolean =>
  w.x0 < x + 1 && w.x1 > x && w.y0 < y + 1 && w.y1 > y && w.z0 < z + 1 && w.z1 > z;

const makeStairGrid = (opts: {
  readonly size: IntVec3;
  readonly stairState: string;
  readonly stairs: readonly IntVec3[];
  readonly customCells?: readonly { pos: IntVec3; facing: CardinalFacing; alias?: string }[];
  readonly enclosedRooms?: readonly { from: IntVec3; to: IntVec3 }[];
}): { readonly grid: StructureGrid; readonly lighting: StructureLightingField } => {
  const [w, h, d] = opts.size;
  const vol = w * h * d;
  const voxels = new Int32Array(vol);
  const customTags = new Array<string | null>(vol).fill(null);
  const customPlacements: StructureGrid['customPlacements'][number][] = [];
  for (const [x, y, z] of opts.stairs) voxels[(y * d + z) * w + x] = 1;
  for (const {
    pos: [x, y, z],
    facing,
    alias = 'prop#a',
  } of opts.customCells ?? []) {
    const idx = (y * d + z) * w + x;
    voxels[idx] = 1;
    customTags[idx] = alias;
    customPlacements.push({ x, y, z, assetAlias: alias, fallbackState: opts.stairState, facing });
  }
  const rooms: StructureGrid['rooms'] = (opts.enclosedRooms ?? []).map((r, i) => ({
    name: `room_${i}`,
    kind: 'living',
    acousticSpace: 'timber_room',
    from: r.from,
    to: r.to,
    enclosed: true,
  }));
  return {
    grid: {
      id: 'lod_stair_test',
      trim: testStructureCatalog.trim,
      dataVersion: 3955,
      density: 2,
      seed: 7,
      size: opts.size,
      states: ['minecraft:air', opts.stairState].map(cell),
      voxels: publishReadonly(voxels),
      customTags,
      customPlacements,
      floors: [],
      rooms,
      openings: [],
      sockets: [],
      hasRoofTrim: false,
      roofCount: 0,
      dormerCount: 0,
      chimneyCount: 0,
      semanticStats: {
        roomCount: rooms.length,
        facadeCount: 0,
        stairCount: 0,
        weatheringCount: 0,
        rawSetCount: opts.stairs.length + customPlacements.length,
      },
    },
    lighting: { size: opts.size, sky: new Uint8Array(vol).fill(255) },
  };
};

const span = (
  x0: number,
  x1: number,
  y0: number,
  y1: number,
  z0: number,
  z1: number,
): WedgeSpan => ({
  x0,
  x1,
  y0,
  y1,
  z0,
  z1,
});

const assertNoInstanceOverlap = (
  mesh: StructureBakedMesh,
  size: IntVec3,
  expectedCells: readonly IntVec3[],
): void => {
  const [w, , d] = size;
  const wedges = extractStairWedges(mesh, size);
  assert.equal(mesh.instances.length, expectedCells.length);
  for (const inst of mesh.instances) {
    const pos: IntVec3 = [
      Math.round(inst.translation[0] + w / 2 - 0.5),
      Math.round(inst.translation[1]),
      Math.round(inst.translation[2] + d / 2 - 0.5),
    ];
    for (const wedge of wedges) {
      assert.equal(
        wedgeOverlapsCell(wedge, pos),
        false,
        `LOD1 stair wedge ${JSON.stringify(wedge)} overlapped custom instance at ${JSON.stringify(pos)}`,
      );
    }
  }
};

const propModel = compilePropModel();

// 1. Custom-tagged prop stops stair wedge runs on both X (north/south) and Z (east/west) axes.
for (const [facings, size, stairs, custom, expected] of [
  [
    ['north', 'south'] as const,
    [8, 3, 4] as IntVec3,
    [
      [1, 1, 1],
      [2, 1, 1],
      [4, 1, 1],
      [5, 1, 1],
      [2, 1, 2],
      [3, 1, 2],
    ] as IntVec3[],
    [
      [3, 1, 1],
      [1, 1, 2],
    ] as IntVec3[],
    [span(1, 3, 1, 2, 1, 2), span(4, 6, 1, 2, 1, 2), span(2, 4, 1, 2, 2, 3)],
  ],
  [
    ['east', 'west'] as const,
    [4, 3, 8] as IntVec3,
    [
      [1, 1, 1],
      [1, 1, 2],
      [1, 1, 4],
      [1, 1, 5],
      [2, 1, 2],
      [2, 1, 3],
    ] as IntVec3[],
    [
      [1, 1, 3],
      [2, 1, 1],
    ] as IntVec3[],
    [span(1, 2, 1, 2, 1, 3), span(2, 3, 1, 2, 2, 4), span(1, 2, 1, 2, 4, 6)],
  ],
] as const) {
  for (const facing of facings) {
    const { grid, lighting } = makeStairGrid({
      size,
      stairState: `minecraft:oak_stairs[facing=${facing},half=bottom]`,
      stairs,
      customCells: custom.map((pos) => ({ pos, facing })),
    });
    const lods = buildStructureLodLevels(testSurfaceCatalog, grid, lighting, {
      'prop#a': propModel,
    });
    assert.deepEqual(extractStairWedges(lods.lod1, size), expected, `LOD1 ${facing}`);
    assert.deepEqual(extractStairWedges(lods.lod2, size), expected, `LOD2 ${facing}`);
    assertNoInstanceOverlap(lods.lod1, size, custom);
    assert.equal(lods.lod2.instances.length, 0);
  }
}

// 2. Enclosed rooms split stair wedge runs on both X and Z axes with zero interior wedges.
for (const [label, size, facing, stairs, room, expected] of [
  [
    'X',
    [9, 4, 5] as IntVec3,
    'north',
    [1, 2, 3, 4, 5, 6, 7].map((x): IntVec3 => [x, 1, 2]),
    { from: [3, 0, 1] as IntVec3, to: [5, 3, 3] as IntVec3 },
    [span(1, 3, 1, 2, 2, 3), span(6, 8, 1, 2, 2, 3)],
  ],
  [
    'Z',
    [5, 4, 9] as IntVec3,
    'east',
    [1, 2, 3, 4, 5, 6, 7].map((z): IntVec3 => [2, 1, z]),
    { from: [1, 0, 3] as IntVec3, to: [3, 3, 5] as IntVec3 },
    [span(2, 3, 1, 2, 1, 3), span(2, 3, 1, 2, 6, 8)],
  ],
] as const) {
  const { grid, lighting } = makeStairGrid({
    size,
    stairState: `minecraft:oak_stairs[facing=${facing},half=bottom]`,
    stairs,
    enclosedRooms: [room],
  });
  const lods = buildStructureLodLevels(testSurfaceCatalog, grid, lighting, {});
  assert.deepEqual(extractStairWedges(lods.lod1, size), expected, `LOD1 ${label} enclosed split`);
  assert.deepEqual(extractStairWedges(lods.lod2, size), expected, `LOD2 ${label} enclosed split`);
}

// 3. End-to-end compileStructureUnits + determinism.
{
  const src = `ashfox 1
structure lod_stair_e2e {
  import "./prop.ashfox" as prop;
  size = (11b, 6b, 11b);
  palette {
    stone = stone_bricks; plank = oak_planks;
    stair_n = oak_stairs(facing = north, half = bottom); stair_e = oak_stairs(facing = east, half = bottom);
    prop_n = asset(prop, oak_stairs(facing = north, half = bottom)); prop_e = asset(prop, oak_stairs(facing = east, half = bottom));
  }
  floor f0 { at = 0b; height = 4b; room vault { from = (5b, 5b); size = (5b, 5b); kind = storage; plinth = stone; floor = plank; wall = stone; ceiling = plank; } }
  box { from = (1b, 1b, 1b); to = (2b, 1b, 1b); block = stair_n; } set { at = (3b, 1b, 1b); block = prop_n; facing = north; }
  box { from = (4b, 1b, 1b); to = (5b, 1b, 1b); block = stair_n; } box { from = (1b, 1b, 3b); to = (1b, 1b, 4b); block = stair_e; }
  set { at = (1b, 1b, 5b); block = prop_e; facing = east; } box { from = (1b, 1b, 6b); to = (1b, 1b, 7b); block = stair_e; }
  box { from = (3b, 2b, 7b); to = (6b, 2b, 7b); block = stair_n; } box { from = (7b, 2b, 3b); to = (7b, 2b, 6b); block = stair_e; }
}`;
  const compile = () =>
    compileStructureUnits(
      testStructureCatalog,
      'lod_stair_e2e.ashfox',
      new Map([['lod_stair_e2e.ashfox', parseStructureSource(src, 'lod_stair_e2e.ashfox')]]),
      { 'lod_stair_e2e.ashfox#prop': propModel },
      resolveRel,
    );
  const built = compile();
  const built2 = compile();
  const size = built.grid.size;
  const { lod1, lod2 } = built.lodLevels!;
  assertNoInstanceOverlap(lod1, size, [
    [3, 1, 1],
    [1, 1, 5],
  ]);
  const expected = [
    span(1, 3, 1, 2, 1, 2),
    span(4, 6, 1, 2, 1, 2),
    span(1, 2, 1, 2, 3, 5),
    span(1, 2, 1, 2, 6, 8),
    span(7, 8, 2, 3, 3, 5),
    span(3, 5, 2, 3, 7, 8),
  ];
  assert.deepEqual(extractStairWedges(lod1, size), expected, 'E2E LOD1 wedges');
  assert.deepEqual(extractStairWedges(lod2, size), expected, 'E2E LOD2 wedges');
  assert.deepEqual(lod1.batches, built2.lodLevels!.lod1.batches, 'LOD1 deterministic');
  assert.deepEqual(lod2.batches, built2.lodLevels!.lod2.batches, 'LOD2 deterministic');
}

console.log('ashfox lod stair run eligibility tests ok');
