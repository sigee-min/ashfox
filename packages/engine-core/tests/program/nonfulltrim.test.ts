import assert from 'node:assert/strict';
import {
  buildStructureBakedMesh,
  compileStructureUnits,
  parseStructureSource,
  type StructureSourceUnit,
} from '../../src/index';
import { publishReadonly } from '../../src/readonlyBuffer';
import type { StructureGrid, StructureLightingField } from '../../src/compiler/structure/contract';
import { shapeRecipeRequirements } from '../../src/compiler/structure/mesh/shapes';
import { describeBlockState } from '../../src/compiler/structure/tiles/blocks';
import {
  resolveRoomTrimProfile,
  resolveStructureTrimProfile,
  resolveTrimProfileAt,
} from '../../src/compiler/structure/trim/trimProfile';

const relPosix = (_owner: string, spec: string): string => spec;

const compileOne = (src: string, file = 'nonfulltrim.ashfox') => {
  const units = new Map<string, StructureSourceUnit>([[file, parseStructureSource(src, file)]]);
  return compileStructureUnits(file, units, {}, relPosix);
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
  assert.deepEqual(shapeRecipeRequirements(describeBlockState('minecraft:glass_pane')), {
    needsTrim: true,
    needsGlow: true,
  });
  for (const state of [
    'minecraft:oak_door[facing=north,half=lower,hinge=left,open=false]',
    'minecraft:red_bed[facing=north,part=head]',
    'minecraft:smithing_table',
  ]) {
    assert.deepEqual(shapeRecipeRequirements(describeBlockState(state)), {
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
    assert.deepEqual(shapeRecipeRequirements(describeBlockState(state)), {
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
    ],
    voxels: publishReadonly(voxels),
    customTags: new Array(w * h * d).fill(null),
    rooms: [],
    floors: [],
    openings: [],
    interiors,
  };
  const mesh = buildStructureBakedMesh(grid, lighting, {});
  assert.ok(mesh.rawFaceCount > 0, 'non-trim shapes must still emit geometry');
  assert.deepEqual(
    archReads,
    [1, 0],
    'non-trim shapes must skip per-room trim resolution (only structure base reads room 0)',
  );
};

const testPerRoomTrimProfileCachingAndMultiRoomGeometry = (): void => {
  const built = compileOne(MULTI_ROOM_SOURCE);
  assert.ok(built.grid.interiors && built.grid.interiors.length === 2);
  testNonTrimShapesSkipRoomProfileScans(built.grid, built.grid.interiors, built.lighting);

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
  const rebuilt = buildStructureBakedMesh(spiedGrid, built.lighting, {});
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

testShapeRecipeRequirements();
testPerRoomTrimProfileCachingAndMultiRoomGeometry();
console.log('ashfox non-full shape trim dispatch tests ok');
