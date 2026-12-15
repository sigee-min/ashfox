import { cell } from '../support/blocks';
import { testSurfaceCatalog } from '../support/look';
import { testStructureCatalog } from '../support/look';
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  compileStructureUnits,
  parseStructureSource,
  type CompiledModel,
  type StructureBakedMesh,
  type StructureGrid,
  type StructureLightingField,
} from '../../src';
import { compileDirectoryWorkspace } from '../support/camera';
import { buildStructureLodLevels } from '../../src/compiler/structure/mesh/lod';
import { publishReadonly } from '../../src/readonlyBuffer';
import type { CardinalFacing, IntVec3 } from '../../src/project/structure/contract';

interface WedgeSpan {
  readonly x0: number;
  readonly x1: number;
  readonly y0: number;
  readonly y1: number;
  readonly z0: number;
  readonly z1: number;
}

const PROP_WS_CONFIG = JSON.stringify({
  format: 'ashfox-workspace',
  version: 1,
  name: 'lod_stair_prop',
  packages: [
    {
      name: 'lod_stair_prop',
      root: 'assets/models',
      manifest: {
        format: 'ashfox-package',
        version: 1,
        dependencies: [],
        entries: [{ name: 'prop', path: 'prop.ashfox' }],
        modules: [],
      },
    },
  ],
  include: ['assets/**/*.ashfox'],
  ignore: [],
  build: { directory: 'dist/build' },
  exports: [],
});

const PROP_MODEL_SRC = `ashfox 1
model prop {
  resource R : rig_contract {
    handedness = right;
    frame { x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); }
    joint root {
      parent = none; role = root;
      frame { x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); }
      channels = rotation; mirror = none;
    }
  }
  skeleton S : R {
    bind root { parent_origin = (0u, 0u, 0u); frame { x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); } }
  }
  resource Skin : surface_contract {
    chart hull { layout = box; coverage = opaque; }
    material = opaque;
  }
  surface coat: Skin {
    material = opaque;
    texture main_tex {
      background = bg; background_alpha = 255;
      palette {
        bg = #101010;
        wood = (#6a4526, #8f5e36, #b07a4c);
      }
      chart hull { layout = box; fill = wood; }
      grain none;
    }
  }
  component Body {
    requires rig skeleton: R;
    requires surface skin: Skin;
    bind bone root to skeleton.root;
    geometry {
      bone root {
        cube block { at = (-2u, 0u, -2u); size = (4u, 4u, 4u); surface = skin.hull; }
      }
    }
  }
  settings { density = 16; forward = north; }
  skeleton = S;
  use body : Body { skeleton = R; skin = coat; }
}`;

const compilePropModel = (): CompiledModel => {
  const res = compileDirectoryWorkspace(PROP_WS_CONFIG, [
    { path: 'assets/models/prop.ashfox', source: PROP_MODEL_SRC },
  ]);
  assert.equal(res.ok, true, res.ok ? '' : JSON.stringify(res.diagnostics));
  if (!res.ok || res.products[0]?.kind !== 'model') {
    throw new Error('Failed to compile inline custom prop model');
  }
  return res.products[0].model;
};

const extractStairWedges = (mesh: StructureBakedMesh, size: IntVec3): WedgeSpan[] => {
  const [w, _h, d] = size;
  const out: WedgeSpan[] = [];
  for (const batch of mesh.batches) {
    const pos = batch.positions;
    const norm = batch.normals;
    for (let v = 0; v < pos.length; v += 12) {
      const [nx, ny, nz] = [Math.abs(norm[v]!), Math.abs(norm[v + 1]!), Math.abs(norm[v + 2]!)];
      if (ny <= 0.5 || (nx <= 0.5 && nz <= 0.5)) continue;
      let [x0, x1] = [Infinity, -Infinity];
      let [y0, y1] = [Infinity, -Infinity];
      let [z0, z1] = [Infinity, -Infinity];
      for (let k = 0; k < 4; k += 1) {
        const x = pos[v + k * 3]! + w / 2;
        const y = pos[v + k * 3 + 1]!;
        const z = pos[v + k * 3 + 2]! + d / 2;
        x0 = Math.min(x0, x);
        x1 = Math.max(x1, x);
        y0 = Math.min(y0, y);
        y1 = Math.max(y1, y);
        z0 = Math.min(z0, z);
        z1 = Math.max(z1, z);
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
  readonly customCells?: readonly {
    readonly pos: IntVec3;
    readonly facing: CardinalFacing;
    readonly alias?: string;
  }[];
  readonly enclosedRooms?: readonly {
    readonly from: IntVec3;
    readonly to: IntVec3;
  }[];
}): {
  readonly grid: StructureGrid;
  readonly lighting: StructureLightingField;
} => {
  const [w, h, d] = opts.size;
  const vol = w * h * d;
  const voxels = new Int32Array(vol);
  const customTags = new Array<string | null>(vol).fill(null);
  const customPlacements: StructureGrid['customPlacements'][number][] = [];
  for (const [x, y, z] of opts.stairs) voxels[(y * d + z) * w + x] = 1;
  for (const c of opts.customCells ?? []) {
    const [x, y, z] = c.pos;
    const alias = c.alias ?? 'prop#a';
    const idx = (y * d + z) * w + x;
    voxels[idx] = 1;
    customTags[idx] = alias;
    customPlacements.push({
      x,
      y,
      z,
      assetAlias: alias,
      fallbackState: opts.stairState,
      facing: c.facing,
    });
  }
  const rooms: StructureGrid['rooms'] = (opts.enclosedRooms ?? []).map((r, i) => ({
    name: `room_${i}`,
    kind: 'living',
    acousticSpace: 'timber_room',
    from: r.from,
    to: r.to,
    enclosed: true,
  }));
  const grid: StructureGrid = {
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
  };
  const sky = new Uint8Array(vol).fill(255);
  return { grid, lighting: { size: opts.size, sky } };
};

const assertNoInstanceOverlap = (
  mesh: StructureBakedMesh,
  size: IntVec3,
  expectedCells: readonly IntVec3[],
): void => {
  const [w, _h, d] = size;
  const wedges = extractStairWedges(mesh, size);
  assert.equal(mesh.instances.length, expectedCells.length);
  for (const inst of mesh.instances) {
    const cell: IntVec3 = [
      Math.round(inst.translation[0] + w / 2 - 0.5),
      Math.round(inst.translation[1]),
      Math.round(inst.translation[2] + d / 2 - 0.5),
    ];
    for (const wedge of wedges) {
      assert.equal(
        wedgeOverlapsCell(wedge, cell),
        false,
        `LOD1 stair wedge ${JSON.stringify(wedge)} overlapped custom instance at ${JSON.stringify(cell)}`,
      );
    }
  }
};

const testCustomTaggedPropStopsRunOnBothAxes = (propModel: CompiledModel): void => {
  // X-axis runs (facing north/south): eligible [1,2], custom at 3, eligible [4,5];
  // plus custom seed at x=1 followed by eligible [2,3].
  for (const facing of ['north', 'south'] as const) {
    const size: IntVec3 = [8, 3, 4];
    const { grid, lighting } = makeStairGrid({
      size,
      stairState: `minecraft:oak_stairs[facing=${facing},half=bottom]`,
      stairs: [
        [1, 1, 1],
        [2, 1, 1],
        [4, 1, 1],
        [5, 1, 1],
        [2, 1, 2],
        [3, 1, 2],
      ],
      customCells: [
        { pos: [3, 1, 1], facing },
        { pos: [1, 1, 2], facing },
      ],
    });
    const lods = buildStructureLodLevels(testSurfaceCatalog, grid, lighting, {
      'prop#a': propModel,
    });
    const expected: WedgeSpan[] = [
      { x0: 1, x1: 3, y0: 1, y1: 2, z0: 1, z1: 2 },
      { x0: 4, x1: 6, y0: 1, y1: 2, z0: 1, z1: 2 },
      { x0: 2, x1: 4, y0: 1, y1: 2, z0: 2, z1: 3 },
    ];
    assert.deepEqual(extractStairWedges(lods.lod1, size), expected, `LOD1 ${facing}`);
    assert.deepEqual(extractStairWedges(lods.lod2, size), expected, `LOD2 ${facing}`);
    assertNoInstanceOverlap(lods.lod1, size, [
      [3, 1, 1],
      [1, 1, 2],
    ]);
    assert.equal(lods.lod2.instances.length, 0);
  }

  // Z-axis runs (facing east/west): eligible [1,2], custom at 3, eligible [4,5];
  // plus custom seed at z=1 followed by eligible [2,3].
  for (const facing of ['east', 'west'] as const) {
    const size: IntVec3 = [4, 3, 8];
    const { grid, lighting } = makeStairGrid({
      size,
      stairState: `minecraft:oak_stairs[facing=${facing},half=bottom]`,
      stairs: [
        [1, 1, 1],
        [1, 1, 2],
        [1, 1, 4],
        [1, 1, 5],
        [2, 1, 2],
        [2, 1, 3],
      ],
      customCells: [
        { pos: [1, 1, 3], facing },
        { pos: [2, 1, 1], facing },
      ],
    });
    const lods = buildStructureLodLevels(testSurfaceCatalog, grid, lighting, {
      'prop#a': propModel,
    });
    const expected: WedgeSpan[] = [
      { x0: 1, x1: 2, y0: 1, y1: 2, z0: 1, z1: 3 },
      { x0: 2, x1: 3, y0: 1, y1: 2, z0: 2, z1: 4 },
      { x0: 1, x1: 2, y0: 1, y1: 2, z0: 4, z1: 6 },
    ];
    assert.deepEqual(extractStairWedges(lods.lod1, size), expected, `LOD1 ${facing}`);
    assert.deepEqual(extractStairWedges(lods.lod2, size), expected, `LOD2 ${facing}`);
    assertNoInstanceOverlap(lods.lod1, size, [
      [1, 1, 3],
      [2, 1, 1],
    ]);
    assert.equal(lods.lod2.instances.length, 0);
  }
};

const testEnclosedRoomStopsRunOnBothAxes = (): void => {
  // X-axis run straddling an enclosed room at x=[3..5]: exterior [1,2] and [6,7] merge separately,
  // while enclosed [3,4,5] receive zero wedge geometry in both LOD1 and LOD2.
  const xSize: IntVec3 = [9, 4, 5];
  const xCase = makeStairGrid({
    size: xSize,
    stairState: 'minecraft:oak_stairs[facing=north,half=bottom]',
    stairs: [
      [1, 1, 2],
      [2, 1, 2],
      [3, 1, 2],
      [4, 1, 2],
      [5, 1, 2],
      [6, 1, 2],
      [7, 1, 2],
    ],
    enclosedRooms: [{ from: [3, 0, 1], to: [5, 3, 3] }],
  });
  const xLods = buildStructureLodLevels(testSurfaceCatalog, xCase.grid, xCase.lighting, {});
  const xExpected: WedgeSpan[] = [
    { x0: 1, x1: 3, y0: 1, y1: 2, z0: 2, z1: 3 },
    { x0: 6, x1: 8, y0: 1, y1: 2, z0: 2, z1: 3 },
  ];
  assert.deepEqual(extractStairWedges(xLods.lod1, xSize), xExpected, 'LOD1 X enclosed split');
  assert.deepEqual(extractStairWedges(xLods.lod2, xSize), xExpected, 'LOD2 X enclosed split');

  // Z-axis run straddling an enclosed room at z=[3..5]: exterior [1,2] and [6,7] merge separately,
  // while enclosed [3,4,5] receive zero wedge geometry in both LOD1 and LOD2.
  const zSize: IntVec3 = [5, 4, 9];
  const zCase = makeStairGrid({
    size: zSize,
    stairState: 'minecraft:oak_stairs[facing=east,half=bottom]',
    stairs: [
      [2, 1, 1],
      [2, 1, 2],
      [2, 1, 3],
      [2, 1, 4],
      [2, 1, 5],
      [2, 1, 6],
      [2, 1, 7],
    ],
    enclosedRooms: [{ from: [1, 0, 3], to: [3, 3, 5] }],
  });
  const zLods = buildStructureLodLevels(testSurfaceCatalog, zCase.grid, zCase.lighting, {});
  const zExpected: WedgeSpan[] = [
    { x0: 2, x1: 3, y0: 1, y1: 2, z0: 1, z1: 3 },
    { x0: 2, x1: 3, y0: 1, y1: 2, z0: 6, z1: 8 },
  ];
  assert.deepEqual(extractStairWedges(zLods.lod1, zSize), zExpected, 'LOD1 Z enclosed split');
  assert.deepEqual(extractStairWedges(zLods.lod2, zSize), zExpected, 'LOD2 Z enclosed split');
};

const testCompileStructureEndToEndAndDeterminism = (propModel: CompiledModel): void => {
  const rel = (owner: string, spec: string): string =>
    path.posix.normalize(path.posix.join(path.posix.dirname(owner), spec));
  const src = `ashfox 1
structure lod_stair_e2e {
  import "./prop.ashfox" as prop;
  size = (11b, 6b, 11b);
  palette {
    stone = stone_bricks;
    plank = oak_planks;
    stair_n = oak_stairs(facing = north, half = bottom);
    stair_e = oak_stairs(facing = east, half = bottom);
    prop_n = asset(prop, oak_stairs(facing = north, half = bottom));
    prop_e = asset(prop, oak_stairs(facing = east, half = bottom));
  }
  floor f0 {
    at = 0b; height = 4b;
    room vault { from = (5b, 5b); size = (5b, 5b); kind = storage; plinth = stone; floor = plank; wall = stone; ceiling = plank; }
  }
  box { from = (1b, 1b, 1b); to = (2b, 1b, 1b); block = stair_n; }
  set { at = (3b, 1b, 1b); block = prop_n; facing = north; }
  box { from = (4b, 1b, 1b); to = (5b, 1b, 1b); block = stair_n; }
  box { from = (1b, 1b, 3b); to = (1b, 1b, 4b); block = stair_e; }
  set { at = (1b, 1b, 5b); block = prop_e; facing = east; }
  box { from = (1b, 1b, 6b); to = (1b, 1b, 7b); block = stair_e; }
  box { from = (3b, 2b, 7b); to = (6b, 2b, 7b); block = stair_n; }
  box { from = (7b, 2b, 3b); to = (7b, 2b, 6b); block = stair_e; }
}`;
  const compile = () =>
    compileStructureUnits(
      testStructureCatalog,
      'lod_stair_e2e.ashfox',
      new Map([['lod_stair_e2e.ashfox', parseStructureSource(src, 'lod_stair_e2e.ashfox')]]),
      { 'lod_stair_e2e.ashfox#prop': propModel },
      rel,
    );
  const built = compile();
  const built2 = compile();
  const size = built.grid.size;
  const lod1 = built.lodLevels!.lod1;
  const lod2 = built.lodLevels!.lod2;

  assertNoInstanceOverlap(lod1, size, [
    [3, 1, 1],
    [1, 1, 5],
  ]);
  const expected: WedgeSpan[] = [
    { x0: 1, x1: 3, y0: 1, y1: 2, z0: 1, z1: 2 },
    { x0: 4, x1: 6, y0: 1, y1: 2, z0: 1, z1: 2 },
    { x0: 1, x1: 2, y0: 1, y1: 2, z0: 3, z1: 5 },
    { x0: 1, x1: 2, y0: 1, y1: 2, z0: 6, z1: 8 },
    { x0: 7, x1: 8, y0: 2, y1: 3, z0: 3, z1: 5 },
    { x0: 3, x1: 5, y0: 2, y1: 3, z0: 7, z1: 8 },
  ];
  assert.deepEqual(extractStairWedges(lod1, size), expected, 'E2E LOD1 wedges');
  assert.deepEqual(extractStairWedges(lod2, size), expected, 'E2E LOD2 wedges');
  assert.deepEqual(lod1.batches, built2.lodLevels!.lod1.batches, 'LOD1 deterministic');
  assert.deepEqual(lod2.batches, built2.lodLevels!.lod2.batches, 'LOD2 deterministic');
};

const propModel = compilePropModel();
testCustomTaggedPropStopsRunOnBothAxes(propModel);
testEnclosedRoomStopsRunOnBothAxes();
testCompileStructureEndToEndAndDeterminism(propModel);
console.log('ashfox lod stair run eligibility tests ok');
