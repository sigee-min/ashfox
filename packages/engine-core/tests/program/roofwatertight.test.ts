import assert from 'node:assert/strict';
import { stairBoxes } from '../../src/compiler/structure/mesh/subvoxel';
import { emitHipPyramid } from '../../src/compiler/structure/ops/octagon';
import { emitRoof } from '../../src/compiler/structure/roof/roof';
import {
  compileStructureUnits,
  exportStructureGltfResolved,
  parseStructureSource,
  type StructureSourceUnit,
} from '../../src/index';
import type { IntVec3 } from '../../src/project/structure/contract';
import { asState, literal } from '../support/blocks';
import { testStructureCatalog } from '../support/look';
import { registerTest } from '../support/pending';
import { testStructureSource } from '../support/structuresource';
import { compileOne } from '../support/trimfixture';
import { assertGlbWindingMatchesNormals } from '../support/winding';
import { resolveRel } from './structfixture';

const validator = require('gltf-validator');
const resolveBlock = (state: string) => ({
  state: asState(state),
  assetAlias: null,
  definition: testStructureCatalog.blocks.get(state.replace('minecraft:', '').split('[')[0]!)
    ?.value,
});

const lWingSource = (reverseOrder: boolean) => {
  const roofA =
    'roof { on = hall; style = gable; axis = x; overhang = 1b; pitch = standard; stair = stair; ridge = ridge; gable = wall; under_eave = true; }';
  const roofB =
    'roof { on = wing; style = gable; axis = z; overhang = 1b; pitch = standard; stair = stair; ridge = ridge; gable = wall; under_eave = true; dormer { wall = south; offset = 0b; size = (3b, 3b); window = glass; } }';
  return `ashfox 1\nstructure l_wing { import "std/asset/furniture/pendant" as hanging; size = (17b, 17b, 17b); palette { wall = white_terracotta; stone = stone_bricks; floor = oak_planks; stair = dark_oak_stairs; ridge = dark_oak_slab(type = bottom); glass = glass_pane; door = oak_door(facing = north, half = lower, hinge = left, open = false); } floor f0 { at = 0b; height = 5b; room hall { from = (2b, 2b); size = (13b, 7b); kind = living; plinth = stone; floor = floor; wall = wall; ceiling = floor; interior { dna { arch = rustic; } place room_lamp { asset = hanging; } } } room wing { from = (6b, 8b); size = (7b, 6b); kind = bedroom; plinth = stone; floor = floor; wall = wall; ceiling = floor; interior { dna { arch = rustic; } place room_lamp { asset = hanging; } } } facade wing.south { door { at = center; size = (1b, 2b); block = door; } } facade hall.south { arch { at = 6b; size = (2b, 3b); } } facade hall.north { window { at = center; size = (2b, 2b); y_offset = 1b; glass = glass; } } } ${reverseOrder ? `${roofB} ${roofA}` : `${roofA} ${roofB}`} }`;
};

registerTest(
  (async () => {
    // 1. Dormer ridge/glass columns across walls & widths
    for (const wall of ['north', 'south', 'west', 'east'] as const) {
      const alongX = wall === 'north' || wall === 'south';
      const depth = wall === 'north' || wall === 'west' ? 1 : 11;
      for (const expected of [[7], [6, 7], [6, 7, 8], [5, 6, 7, 8]]) {
        const width = expected.length,
          ridge: number[] = [],
          windows: number[] = [];
        emitRoof(
          {
            style: 'gable',
            axis: alongX ? 'x' : 'z',
            from: [0, 0, 0],
            to: [12, 6, 12],
            overhang: 1,
            pitch: 'standard',
            stair: 'stair',
            ridge: 'ridge',
            gable: 'wall',
            blocks: testStructureCatalog.blocks,
            access: {
              blocks: testStructureCatalog.blocks,
              canPlace: () => false,
              inBounds: () => true,
              isInsideRoom: () => false,
              readVoxel: () => null,
              forcePut: () => {},
              prevRoofMaxY: () => -Infinity,
            },
            dormers: [{ wall, offset: 1, width, height: 2, windowBlock: 'glass' }],
          },
          new Map(),
          (x, y, z, state) => {
            if ((alongX ? z : x) !== depth) return;
            const u = alongX ? x : z;
            if (y === 2 && state.block === 'ridge') ridge.push(u);
            if (y === 1 && state.block === 'glass') windows.push(u);
          },
          () => {},
          resolveBlock,
          'roof',
        );
        assert.deepEqual(ridge, expected, `${wall} ridge width ${width}`);
        assert.deepEqual(
          windows,
          width < 3 ? expected : expected.slice(1, -1),
          `${wall} glass width ${width}`,
        );
      }
    }

    // 2. Stair subvoxel boxes: non-degenerate, watertight 4-slice cap
    for (const shape of [
      'straight',
      'inner_left',
      'inner_right',
      'outer_left',
      'outer_right',
    ] as const) {
      for (const half of ['bottom', 'top'] as const) {
        for (const facing of ['north', 'east', 'south', 'west'] as const) {
          const boxes = stairBoxes({ shape, half }, facing);
          assert.ok(boxes.length >= 4);
          const ySlices = new Set<number>();
          for (const b of boxes) {
            assert.ok(b.from[0] < b.to[0] && b.from[1] < b.to[1] && b.from[2] < b.to[2]);
            assert.ok(
              b.from[0] >= 0 &&
                b.to[0] <= 16 &&
                b.from[1] >= 0 &&
                b.to[1] <= 16 &&
                b.from[2] >= 0 &&
                b.to[2] <= 16,
            );
            ySlices.add(b.from[1]);
          }
          assert.deepEqual(
            [...ySlices].sort((a, b) => a - b),
            [0, 4, 8, 12],
          );
          const capY = half === 'top' ? 12 : 0;
          const caps = boxes.filter((b) => b.from[1] === capY);
          assert.deepEqual(
            [caps.length, caps[0]!.from, caps[0]!.to],
            [1, [0, capY, 0], [16, capY + 4, 16]],
          );
        }
      }
    }

    // 3. Intersecting valleys, rake soffits & GLB winding validation
    for (const reverse of [false, true]) {
      const built = compileOne(lWingSource(reverse), `lwing_${reverse}.ashfox`);
      assert.deepEqual(
        built.audit.hardGates.filter((g) => !g.passed),
        [],
      );
      const stairs = built.grid.states.map(literal).filter((s) => s.includes('_stairs'));
      assert.ok(
        stairs.some((s) => s.includes('shape=inner_left')) &&
          stairs.some((s) => s.includes('shape=inner_right')) &&
          stairs.some((s) => s.includes('half=top')),
      );
      const [w, , d] = built.grid.size;
      assert.equal(
        literal(built.grid.states[built.grid.voxels[(6 * d + 5) * w + 2]!]!),
        'minecraft:white_terracotta',
      );
      const rake = literal(built.grid.states[built.grid.voxels[(6 * d + 3) * w + 1]!]!);
      assert.ok(rake.includes('half=top') && rake.includes('facing=north'));
      const glb = (
        await exportStructureGltfResolved(built, `lwing_${reverse}`, testStructureSource('lwing'))
      ).files.find((f) => f.path.endsWith('.glb'));
      assert.ok(glb?.kind === 'binary');
      const rep = await validator.validateBytes(glb.data, {
        externalResourceFunction: async () => {
          throw new Error('GLB must be self-contained');
        },
      });
      assert.ok(
        rep.issues.numErrors === 0 && assertGlbWindingMatchesNormals(glb.data, glb.path) > 0,
      );
    }

    // 4. Hip outer corners, ridge spans & contrasting trim valley isolation
    const hip = compileOne(
      'ashfox 1\nstructure hip_hut { import "std/asset/furniture/pendant" as hanging; size = (13b, 12b, 13b); palette { wall = stone_bricks; floor = oak_planks; stair = spruce_stairs; ridge = spruce_slab(type = bottom); door = oak_door(facing = north, half = lower, hinge = left, open = false); } floor f0 { at = 0b; height = 5b; room hall { from = (2b, 2b); size = (9b, 9b); kind = living; plinth = wall; floor = floor; wall = wall; ceiling = floor; interior { dna { arch = rustic; } place room_lamp { asset = hanging; } } } facade hall.south { door { at = center; size = (1b, 2b); block = door; } } } roof { on = hall; style = hip; axis = x; overhang = 1b; pitch = standard; stair = stair; ridge = ridge; under_eave = true; } }',
      'hip.ashfox',
    );
    assert.deepEqual(
      hip.audit.hardGates.filter((g) => !g.passed),
      [],
    );
    assert.ok(
      hip.grid.states
        .map(literal)
        .some(
          (s) =>
            s.includes('_stairs') &&
            (s.includes('shape=outer_left') || s.includes('shape=outer_right')),
        ),
    );

    for (const [w, d, crest, maxY] of [
      [
        7,
        5,
        [
          [2, 2, 2],
          [3, 2, 2],
          [4, 2, 2],
        ],
        2,
      ],
      [
        5,
        7,
        [
          [2, 2, 2],
          [2, 2, 3],
          [2, 2, 4],
        ],
        2,
      ],
      [5, 5, [[2, 2, 2]], 2],
      [4, 7, [], 2],
      [5, 7, [], 1],
    ] as [number, number, IntVec3[], number][]) {
      const writes: IntVec3[] = [],
        ridges: IntVec3[] = [];
      emitHipPyramid(
        'standard',
        'minecraft:oak_stairs',
        'minecraft:stone',
        [0, 0, 0],
        [w - 1, maxY, d - 1],
        (x, y, z, st) => {
          writes.push([x, y, z]);
          if (literal(st) === 'minecraft:stone') ridges.push([x, y, z]);
          else assert.ok(literal(st).startsWith('minecraft:oak_stairs'));
        },
        resolveBlock,
        'hip.ashfox',
      );
      assert.deepEqual(ridges, [...crest.map(([x, y, z]) => [x, y - 1, z]), ...crest]);
      assert.deepEqual(
        writes.filter(([, y]) => y === 2),
        crest,
      );
    }

    const trim = compileOne(
      'ashfox 1\nstructure contrasting_trim { import "std/asset/furniture/pendant" as hanging; size = (17b, 17b, 17b); palette { wall = white_terracotta; stone = stone_bricks; floor = oak_planks; stair = deepslate_tile_stairs; trim = spruce_stairs; ridge = deepslate_tile_slab(type = bottom); door = oak_door(facing = north, half = lower, hinge = left, open = false); glass = glass_pane; } floor f0 { at = 0b; height = 5b; room hall { from = (1b, 2b); size = (7b, 11b); kind = living; plinth = stone; floor = floor; wall = wall; ceiling = floor; interior { dna { arch = rustic; } place room_lamp { asset = hanging; } } } room loft { from = (7b, 2b); size = (7b, 9b); kind = bedroom; plinth = stone; floor = floor; wall = wall; ceiling = floor; interior { dna { arch = rustic; } place room_lamp { asset = hanging; } } } facade hall.south { arch { at = 3b; size = (2b, 3b); } } facade hall.north { window { at = center; size = (2b, 2b); y_offset = 1b; glass = glass; } } facade hall.west { window { at = center; size = (2b, 2b); y_offset = 1b; glass = glass; } } facade loft.north { window { at = center; size = (2b, 2b); y_offset = 1b; glass = glass; } } facade loft.south { door { at = center; size = (1b, 2b); block = door; } } } roof { from = (0b, 5b, 1b); to = (7b, 13b, 13b); style = gable; axis = x; overhang = 0b; pitch = standard; stair = stair; trim = trim; ridge = ridge; gable = wall; under_eave = true; } roof { on = loft; style = gable; axis = z; overhang = 1b; pitch = standard; stair = stair; trim = trim; ridge = ridge; gable = wall; under_eave = true; } }',
      'trim_valley.ashfox',
    );
    assert.deepEqual(
      trim.audit.hardGates.filter((g) => !g.passed),
      [],
    );
    assert.ok(
      trim.grid.states
        .map(literal)
        .filter((s) => s.includes('spruce_stairs'))
        .every((s) => !s.includes('inner_left') && !s.includes('inner_right')),
    );

    // 5. Narrow dormer, quartz/purpur backing, shallow y=0 rake, parallel outer corner & translated prefab valleys
    assert.ok(
      compileOne(
        'ashfox 1\nstructure narrow_dormer { size = (5b, 10b, 3b); palette { wall = stone_bricks; stair = spruce_stairs; ridge = spruce_slab(type = bottom); glass = glass_pane; } roof { from = (0b, 2b, 0b); to = (4b, 8b, 2b); style = gable; axis = x; overhang = 0b; pitch = standard; stair = stair; ridge = ridge; gable = wall; dormer { wall = north; offset = 0b; size = (3b, 3b); window = glass; } } }',
        'narrow_dormer.ashfox',
      ).grid.voxels.some((v) => v > 0),
    );
    const qStates = compileOne(
      'ashfox 1\nstructure quartz_valleys { import "std/asset/furniture/pendant" as hanging; size = (17b, 17b, 17b); palette { wall = quartz_block; floor = oak_planks; stair = quartz_stairs; ridge = quartz_slab(type = bottom); purpur_stair = purpur_stairs; purpur_ridge = purpur_slab(type = bottom); door = oak_door(facing = north, half = lower, hinge = left, open = false); } floor f0 { at = 0b; height = 5b; room hall { from = (2b, 2b); size = (13b, 7b); kind = living; plinth = wall; floor = floor; wall = wall; ceiling = floor; interior { dna { arch = rustic; } place room_lamp { asset = hanging; } } } room wing { from = (6b, 8b); size = (7b, 6b); kind = bedroom; plinth = wall; floor = floor; wall = wall; ceiling = floor; interior { dna { arch = rustic; } place room_lamp { asset = hanging; } } } facade wing.south { door { at = center; size = (1b, 2b); block = door; } } facade hall.south { arch { at = 6b; size = (2b, 3b); } } } roof { on = hall; style = gable; axis = x; overhang = 1b; pitch = standard; stair = stair; ridge = ridge; gable = wall; } roof { on = wing; style = gable; axis = z; overhang = 1b; pitch = standard; stair = purpur_stair; ridge = purpur_ridge; gable = wall; } }',
      'quartz_valleys.ashfox',
    ).grid.states.map(literal);
    assert.ok(!qStates.includes('minecraft:quartz') && !qStates.includes('minecraft:purpur'));
    assert.ok(
      compileOne(
        'ashfox 1\nstructure shallow_y0 { size = (7b, 8b, 7b); palette { wall = stone_bricks; stair = spruce_stairs; ridge = spruce_slab(type = bottom); } roof { from = (1b, 0b, 1b); to = (5b, 6b, 5b); style = gable; axis = x; overhang = 1b; pitch = shallow; stair = stair; ridge = ridge; gable = wall; under_eave = true; } }',
        'shallow_y0.ashfox',
      ).grid.voxels.some((v) => v > 0),
    );
    const outer = compileOne(
      'ashfox 1\nstructure parallel_outer { size = (5b, 4b, 5b); palette { stair_n = spruce_stairs(facing = north, half = bottom); stair_e = spruce_stairs(facing = east, half = bottom); } set { at = (2b, 1b, 2b); block = stair_n; } set { at = (2b, 1b, 1b); block = stair_e; } set { at = (2b, 1b, 3b); block = stair_n; } }',
      'parallel_outer.ashfox',
    );
    assert.ok(
      literal(
        outer.grid.states[
          outer.grid.voxels[(1 * outer.grid.size[2] + 2) * outer.grid.size[0] + 2]!
        ]!,
      ).includes('shape=outer_right'),
    );

    const modSrc =
      'ashfox 1\nmodule roof_mod { palette { wall = stone_bricks; stair = spruce_stairs; ridge = spruce_slab(type = bottom); } export prefab RaisedRoofs { roof { from = (1b, 1b, 1b); to = (9b, 5b, 7b); style = gable; axis = x; overhang = 0b; pitch = standard; stair = stair; ridge = ridge; gable = wall; } roof { from = (3b, 1b, 3b); to = (7b, 5b, 11b); style = gable; axis = z; overhang = 0b; pitch = standard; stair = stair; ridge = ridge; gable = wall; } } }';
    const pref = compileStructureUnits(
      testStructureCatalog,
      'translated_prefab.ashfox',
      new Map<string, StructureSourceUnit>([
        ['roof_mod.ashfox', parseStructureSource(modSrc, 'roof_mod.ashfox')],
        [
          'translated_prefab.ashfox',
          parseStructureSource(
            'ashfox 1\nstructure translated_prefab { import "./roof_mod.ashfox" as rm; size = (12b, 18b, 13b); place rm.RaisedRoofs { at = (0b, 10b, 0b); rotate = 0; } }',
            'translated_prefab.ashfox',
          ),
        ],
      ]),
      {},
      resolveRel,
    );
    const pStairs = pref.grid.states.map(literal).filter((s) => s.includes('_stairs'));
    assert.ok(
      pStairs.some((s) => s.includes('shape=inner_left')) &&
        pStairs.some((s) => s.includes('shape=inner_right')),
    );
    assert.equal(
      literal(
        pref.grid.states[pref.grid.voxels[(13 * pref.grid.size[2] + 10) * pref.grid.size[0] + 5]!]!,
      ),
      'minecraft:spruce_slab[type=bottom]',
    );
    console.log('ashfox roof watertightness, valley miter, and rake soffit tests ok');
  })(),
);
