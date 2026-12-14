import { cell } from '../support/blocks';
import { testSurfaceCatalog } from '../support/look';
import { testStructureCatalog } from '../support/look';
import { assertRoomProbes } from '../support/roomprobes';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  buildStructureBakedMesh,
  compileStructureUnits,
  parseStructureSource,
  type StructureSourceUnit,
} from '../../src/index';
import { publishReadonly } from '../../src/readonlyBuffer';
import type { Vec3 } from '../../src/model/identity';
import type {
  StructureBakedBatch,
  StructureBakedMesh,
  StructureGrid,
  StructureLightingField,
} from '../../src/compiler/structure/contract';

import { buildPackedStructureAtlases } from '../../src/compiler/structure/mesh/atlasLayers';
import { shapeRecipeRequirements } from '../../src/compiler/structure/mesh/shapes';
import {
  describeBlockState,
  type BlockRenderLayer,
} from '../../src/compiler/structure/tiles/blocks';

import {
  resolveRoomTrimProfile,
  resolveStructureTrimProfile,
  resolveTrimProfileAt,
} from '../../src/compiler/structure/trim/roomTrim';
const relPosix = (_owner: string, spec: string): string => spec;
const compileOne = (src: string, file = 'nonfulltrim.ashfox') => {
  const units = new Map<string, StructureSourceUnit>([[file, parseStructureSource(src, file)]]);
  return compileStructureUnits(testStructureCatalog, file, units, {}, relPosix);
};
const MULTI_ROOM_SOURCE = `ashfox 1
structure room_trim_dispatch {
  density = 2; seed = 42; size = (16b, 6b, 9b);
  palette {
    wall = "minecraft:stone_bricks";
    floor = "minecraft:oak_planks";
    glass = "minecraft:glass_pane";
    door = "minecraft:oak_door[facing=north,half=lower,hinge=left,open=false]";
    bed = "minecraft:red_bed[facing=north,part=head]";
    tbl = "minecraft:smithing_table";
    torch = "minecraft:torch";
    chain = "minecraft:chain";
    carpet = "minecraft:red_carpet";
  }
  floor f0 {
    y = 0b; height = 5b;
    room a {
      from = (1b, 1b); size = (6b, 6b); kind = living;
      floor = floor; wall = wall; ceiling = floor;
      interior { dna { arch = rustic; } architecture { trim_tile = "polished_andesite"; } }
    }
    room b {
      from = (9b, 1b); size = (6b, 6b); kind = living;
      floor = floor; wall = wall; ceiling = floor;
      interior { dna { arch = industrial; } architecture { trim_tile = "riveted_iron"; } }
    }
    facade a.south { door { at = center; width = 1b; height = 2b; block = door; } }
    facade a.west { window { at = center; width = 1b; height = 2b; y_offset = 1b; glass = glass; } }
    facade b.south { door { at = center; width = 1b; height = 2b; block = door; } }
    facade b.east { window { at = center; width = 1b; height = 2b; y_offset = 1b; glass = glass; } }
  }
  box { from = (3b, 1b, 3b); to = (3b, 1b, 3b); block = bed; }
  box { from = (4b, 1b, 3b); to = (4b, 1b, 3b); block = tbl; }
  box { from = (3b, 1b, 4b); to = (3b, 1b, 4b); block = torch; }
  box { from = (4b, 3b, 4b); to = (4b, 3b, 4b); block = chain; }
  box { from = (11b, 1b, 3b); to = (11b, 1b, 3b); block = bed; }
  box { from = (12b, 1b, 3b); to = (12b, 1b, 3b); block = tbl; }
  box { from = (11b, 1b, 4b); to = (11b, 1b, 4b); block = carpet; }
}`;

type GridInteriors = NonNullable<StructureGrid['interiors']>;

const spyInteriors = (
  interiors: GridInteriors,
  onArchRead: (roomIndex: number) => void,
): GridInteriors =>
  interiors.map((room, index) => {
    const architecture = room.input.architecture;
    const inputCopy = { ...room.input };
    Object.defineProperty(inputCopy, 'architecture', {
      enumerable: true,
      get() {
        onArchRead(index);
        return architecture;
      },
    });
    return { ...room, input: inputCopy };
  });

const testShapeRecipeRequirements = (): void => {
  assert.deepEqual(shapeRecipeRequirements(describeBlockState(cell('minecraft:glass_pane'))), {
    needsTrim: true,
    needsGlow: true,
  });
  for (const state of [
    'minecraft:oak_door[facing=north,half=lower,hinge=left,open=false]',
    'minecraft:red_bed[facing=north,part=head]',
    'minecraft:smithing_table',
  ]) {
    assert.deepEqual(shapeRecipeRequirements(describeBlockState(cell(state))), {
      needsTrim: true,
      needsGlow: false,
    });
  }
  for (const state of [
    'minecraft:torch',
    'minecraft:lantern',
    'minecraft:chain',
    'minecraft:red_carpet',
    'minecraft:flower_pot',
    'minecraft:vine[north=true]',
    'minecraft:anvil',
    'minecraft:oak_trapdoor[facing=north,half=bottom,open=false]',
    'minecraft:iron_bars',
    'minecraft:oak_fence',
    'minecraft:cobblestone_wall',
    'minecraft:campfire',
    'minecraft:chest',
    'minecraft:ladder',
    'minecraft:oak_stairs',
    'minecraft:oak_slab',
  ]) {
    assert.deepEqual(shapeRecipeRequirements(describeBlockState(cell(state))), {
      needsTrim: false,
      needsGlow: false,
    });
  }
};

const testNonTrimShapesSkipRoomProfileScans = (
  baseGrid: StructureGrid,
  sourceInteriors: GridInteriors,
  lighting: StructureLightingField,
): void => {
  const archReads = [0, 0];
  const interiors = spyInteriors(sourceInteriors, (roomIndex) => {
    archReads[roomIndex] = (archReads[roomIndex] ?? 0) + 1;
  });
  const [w, h, d] = baseGrid.size;
  const voxels = new Int32Array(w * h * d);
  const placements: readonly (readonly [number, number, number, number])[] = [
    [3, 1, 3, 1],
    [4, 2, 3, 2],
    [3, 1, 4, 3],
    [4, 1, 4, 4],
    [11, 1, 3, 5],
    [12, 1, 3, 6],
    [11, 1, 4, 7],
  ];
  for (const [x, y, z, id] of placements) voxels[(y * d + z) * w + x] = id;
  const grid: StructureGrid = {
    ...baseGrid,
    states: [
      'minecraft:air',
      'minecraft:torch',
      'minecraft:chain',
      'minecraft:red_carpet',
      'minecraft:iron_bars',
      'minecraft:flower_pot',
      'minecraft:anvil',
      'minecraft:oak_trapdoor[facing=north,half=bottom,open=false]',
    ].map(cell),
    voxels: publishReadonly(voxels),
    customTags: new Array(w * h * d).fill(null),
    rooms: [],
    floors: [],
    openings: [],
    interiors,
  };
  const mesh = buildStructureBakedMesh(testSurfaceCatalog, grid, lighting, {});
  assert.ok(mesh.rawFaceCount > 0, 'non-trim shapes must still emit geometry');
  assert.deepEqual(
    archReads,
    [1, 0],
    'non-trim shapes must skip per-room trim resolution (only structure base reads room 0)',
  );
};

const makeTrimShapeGrid = (baseGrid: StructureGrid): StructureGrid => {
  assert.ok(baseGrid.interiors && baseGrid.interiors.length === 2);
  const [w, h, d] = baseGrid.size;
  const voxels = new Int32Array(w * h * d);
  for (const dx of [0, 8]) {
    for (const [x, y, z, id] of [
      [3, 1, 3, 1],
      [5, 1, 3, 2],
      [3, 1, 5, 3],
      [5, 2, 5, 4],
    ] as const) {
      voxels[(y * d + z) * w + x + dx] = id;
    }
  }
  // Retain both room profiles and the enclosure metadata, but remove all facade
  // and interior-IR geometry. These panes cannot be covered by window_panes:
  // their mullions and glazing must come from the non-full voxel emitter.
  return {
    ...baseGrid,
    states: [
      'minecraft:air',
      'minecraft:red_bed[facing=north,part=head]',
      'minecraft:smithing_table',
      'minecraft:oak_door[facing=north,half=lower,hinge=left,open=false]',
      'minecraft:glass_pane[east=true,west=true]',
    ].map(cell),
    voxels: publishReadonly(voxels),
    customTags: new Array(w * h * d).fill(null),
    floors: [],
    openings: [],
    rooms: baseGrid.rooms.map((room, index) => ({ ...room, enclosed: index === 0 })),
    interiors: baseGrid.interiors.map((room) => ({
      ...room,
      ir: { ...room.ir, boxes: [] },
      window_panes: [],
      custom_mounts: [],
    })),
  };
};

const geometryDigest = (batch: StructureBakedBatch): string =>
  createHash('sha256')
    .update(
      JSON.stringify(
        [batch.positions, batch.normals, batch.uvs, batch.indices].map((values) =>
          Array.from(values),
        ),
      ),
    )
    .digest('hex');

const assertMaterialFace = (
  mesh: StructureBakedMesh,
  grid: StructureGrid,
  atlas: ReturnType<typeof buildPackedStructureAtlases>,
  layer: BlockRenderLayer,
  tileId: string,
  cell: Vec3,
  from: Vec3,
  to: Vec3,
): void => {
  const description = `${layer}:${tileId} at voxel (${cell}) face (${from})..(${to})`;
  const rect = atlas.rects.get(`${layer}:${tileId}`);
  assert.ok(rect, description);
  const batch = mesh.batches.find((b) => b.layer === layer && b.textureId === rect.textureId);
  assert.ok(batch, description);
  const origin = [
    cell[0] - grid.size[0] / 2,
    cell[1] + (grid.originY ?? 0),
    cell[2] - grid.size[2] / 2,
  ];
  for (let vertex = 0; vertex < batch.positions.length / 3; vertex += 4) {
    const positions = batch.positions.slice(vertex * 3, vertex * 3 + 12);
    const hasBounds = [0, 1, 2].every((axis) => {
      const values = positions
        .filter((_value, index) => index % 3 === axis)
        .map((value) => (value - origin[axis]!) * 16);
      return Math.min(...values) === from[axis] && Math.max(...values) === to[axis];
    });
    if (!hasBounds) continue;
    const uvs = batch.uvs.slice(vertex * 2, vertex * 2 + 8);
    if (
      uvs.every((uv, index) =>
        index % 2 === 0
          ? uv >= rect.u0 && uv <= rect.u0 + rect.uSpan
          : uv >= rect.v0 && uv <= rect.v0 + rect.vSpan,
      )
    )
      return;
  }
  assert.fail(`Missing baked quad with ${description}`);
};

const testTrimShapeOutput = (baseGrid: StructureGrid, lighting: StructureLightingField): void => {
  const fixture = makeTrimShapeGrid(baseGrid);
  assert.ok(fixture.interiors);
  const archReads = [0, 0];
  const grid: StructureGrid = {
    ...fixture,
    interiors: spyInteriors(fixture.interiors, (roomIndex) => {
      archReads[roomIndex] = (archReads[roomIndex] ?? 0) + 1;
    }),
  };
  const mesh = buildStructureBakedMesh(testSurfaceCatalog, grid, lighting, {});
  assert.equal(mesh.trimCount, 0, 'no architectural trim can supply the tested faces');
  assert.deepEqual(archReads, [2, 1], 'the trim-dependent voxel recipes must share room profiles');

  // Pack the expected tile sets independently of the emitted batches. Checking
  // the atlas content as well as UV rects rules out a different tile occupying
  // the same rect, even when the number of faces and batches is unchanged.
  const trimTiles = ['polished_andesite', 'riveted_iron'];
  const shell = buildPackedStructureAtlases(
    [
      ...['gold_block', 'oak_planks', ...trimTiles].map((tileId) => ({
        layer: 'opaque' as const,
        tileId,
      })),
      { layer: 'cutout', tileId: 'glass' },
      { layer: 'emissive', tileId: 'window_glow' },
    ],
    testSurfaceCatalog,
  );
  const interior = buildPackedStructureAtlases(
    [
      'bed_red',
      'spruce_planks',
      'plaster_white',
      'dark_oak_planks',
      'iron_block',
      ...trimTiles,
    ].map((tileId) => ({ layer: 'opaque' as const, tileId })),
    testSurfaceCatalog,
    'struct_interior_atlas',
  );
  for (const [id, texture] of Object.entries({ ...shell.textures, ...interior.textures })) {
    assert.equal(mesh.textures[id]?.source.contentHash, texture.source.contentHash, id);
  }

  // The same shapes in each room must use that room's trim. Both uncovered
  // panes have the same geometry; only the enclosed room's glazing is emissive.
  for (const [dx, trim, glazingLayer, glazingTile] of [
    [0, 'polished_andesite', 'emissive', 'window_glow'],
    [8, 'riveted_iron', 'cutout', 'glass'],
  ] as const) {
    assertMaterialFace(mesh, grid, interior, 'opaque', trim, [3 + dx, 1, 3], [0, 3, 2], [1, 4, 2]);
    assertMaterialFace(
      mesh,
      grid,
      interior,
      'opaque',
      trim,
      [5 + dx, 1, 3],
      [2, 3, 4],
      [3.5, 4.5, 4],
    );
    assertMaterialFace(
      mesh,
      grid,
      shell,
      'opaque',
      trim,
      [3 + dx, 1, 5],
      [0, 0, 13],
      [2.5, 16, 13],
    );
    const pane: Vec3 = [5 + dx, 2, 5];
    // The horizontal bar owns the crossing. Four separate panes meet the trim.
    assertMaterialFace(mesh, grid, shell, 'opaque', trim, pane, [0, 7.25, 6.75], [16, 8.75, 6.75]);
    for (const [low, high] of [
      [0, 7.25],
      [8.75, 16],
    ] as const) {
      assertMaterialFace(
        mesh,
        grid,
        shell,
        'opaque',
        trim,
        pane,
        [7.25, low, 6.75],
        [8.75, high, 6.75],
      );
      for (const [left, right] of [
        [0, 7.25],
        [8.75, 16],
      ] as const) {
        assertMaterialFace(
          mesh,
          grid,
          shell,
          glazingLayer,
          glazingTile,
          pane,
          [left, low, 7],
          [right, high, 7],
        );
      }
    }
  }

  // Pin the partitioned quads including positions, normals, winding and atlas coordinates.
  assert.equal(mesh.rawFaceCount, 612);
  assert.equal(mesh.mergedQuadCount, 612);
  assert.deepEqual(
    mesh.batches.map((batch) => [
      batch.textureId,
      batch.layer,
      batch.role ?? 'shell',
      batch.indices.length / 6,
      geometryDigest(batch),
    ]),
    [
      [
        'struct_atlas_cutout',
        'cutout',
        'shell',
        24,
        '92d1e8e8a8433fbccc67932e3752d3adec3f7c878d69b672cbc0ce9e53db58db',
      ],
      [
        'struct_atlas_emissive',
        'emissive',
        'shell',
        24,
        'd81b27562757dcb1da8aa85c2f231171ee6427221ff53d88cfd8b2373fa332ae',
      ],
      [
        'struct_atlas_opaque',
        'opaque',
        'shell',
        156,
        '3c88a83e05095198ba3d1268557982c9d20af3b76b4832225e3045ff5152ddf8',
      ],
      [
        'struct_interior_atlas_opaque',
        'opaque',
        'interior',
        408,
        'ecceb9094b7dae6f1651d257594d43b6af3351359253b449024eaf84c760becb',
      ],
    ],
  );
};

const testPerRoomTrimProfileCachingAndMultiRoomGeometry = (): void => {
  const built = compileOne(MULTI_ROOM_SOURCE);
  assert.ok(built.grid.interiors && built.grid.interiors.length === 2);
  assertRoomProbes(built.grid);
  testNonTrimShapesSkipRoomProfileScans(built.grid, built.grid.interiors, built.lighting);
  testTrimShapeOutput(built.grid, built.lighting);

  const [roomA, roomB] = built.grid.interiors;
  assert.ok(roomA && roomB);
  const [ax0, ay0, az0] = roomA.input.bounds_from;
  const [ax1, ay1, az1] = roomA.input.bounds_to;
  const [bx0, by0, bz0] = roomB.input.bounds_from;
  const [bx1, by1, bz1] = roomB.input.bounds_to;
  const base = resolveStructureTrimProfile(built.grid);
  const a1 = resolveTrimProfileAt(built.grid, ax0, ay0, az0, base);
  const a2 = resolveTrimProfileAt(built.grid, ax1, ay1, az1, base);
  const b1 = resolveTrimProfileAt(built.grid, bx0, by0, bz0, base);
  const b2 = resolveTrimProfileAt(built.grid, bx1, by1, bz1, base);
  assert.equal(a1, a2, 'room a trim profile must not be reallocated per voxel');
  assert.equal(a1, resolveRoomTrimProfile(built.grid, roomA.room_id, base));
  assert.equal(a1.mullionTile, 'polished_andesite');
  assert.equal(b1, b2, 'room b trim profile must not be reallocated per voxel');
  assert.equal(b1, resolveRoomTrimProfile(built.grid, roomB.room_id, base));
  assert.equal(b1.mullionTile, 'riveted_iron');
  assert.equal(resolveTrimProfileAt(built.grid, -2, 0, -2, base), base);

  const archReads = [0, 0];
  const spiedGrid: StructureGrid = {
    ...built.grid,
    interiors: spyInteriors(built.grid.interiors, (roomIndex) => {
      archReads[roomIndex] = (archReads[roomIndex] ?? 0) + 1;
    }),
  };
  const rebuilt = buildStructureBakedMesh(testSurfaceCatalog, spiedGrid, built.lighting, {});
  assert.deepEqual(
    archReads,
    [2, 1],
    'each room trim profile must be resolved once per compile (plus structure base on room 0)',
  );
  assert.equal(rebuilt.rawFaceCount, built.bakedMesh.rawFaceCount);
  assert.equal(rebuilt.mergedQuadCount, built.bakedMesh.mergedQuadCount);
  assert.equal(rebuilt.trimCount, built.bakedMesh.trimCount);
  assert.equal(rebuilt.batches.length, built.bakedMesh.batches.length);
};

const testAdjacentTrim = (): void => {
  const source = MULTI_ROOM_SOURCE.replace('(9b, 1b)', '(7b, 1b)')
    .replaceAll('room a ', 'room quartz ')
    .replaceAll('facade a.', 'facade quartz.')
    .replaceAll('room b ', 'room amber ')
    .replaceAll('facade b.', 'facade amber.');
  const { grid } = compileOne(source);
  assert.ok(grid.interiors);
  const base = resolveStructureTrimProfile(grid, { arch: 'modern' });
  for (const interiors of [grid.interiors, [...grid.interiors].reverse()]) {
    const ordered = { ...grid, interiors };
    const at = (x: number, y: number, z: number) => resolveTrimProfileAt(ordered, x, y, z, base);
    assert.equal(at(7, 1, 3).mullionTile, 'riveted_iron');
    assert.equal(at(6, 1, 3).mullionTile, 'polished_andesite');
    assert.equal(at(6, 1, 0), at(7, 1, 3), 'shared halo uses the lowest room ID');
    assert.equal(at(5, 1, 0), at(6, 1, 3), 'single halo');
    assert.equal(at(6, 1, -1), base);
  }
};

testAdjacentTrim();
testShapeRecipeRequirements();
testPerRoomTrimProfileCachingAndMultiRoomGeometry();
console.log('ashfox non-full shape trim dispatch tests ok');
