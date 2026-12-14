import { readPaletteState as asState } from '../../src/project/structure/block';
import { literal as toLiteral } from '../support/blocks';
import { literal } from '../support/blocks';
import { testStructureCatalog } from '../support/look';
import assert from 'node:assert/strict';
import {
  compileStructureUnits,
  exportStructureGltfResolved,
  parseStructureSource,
  type StructureSourceUnit,
} from '../../src/index';
import { emitRoof } from '../../src/compiler/structure/roof/roof';
import { emitHipPyramid } from '../../src/compiler/structure/ops/octagon';
import type { IntVec3 } from '../../src/project/structure/contract';
import { stairBoxes } from '../../src/compiler/structure/mesh/subvoxel';
import { assertGlbWindingMatchesNormals } from '../support/winding';
import { testStructureSource } from '../support/structuresource';

const validator = require('gltf-validator');
const relPosix = (_owner: string, spec: string): string => spec;

const compileOne = (src: string, file = 'test.ashfox') => {
  const units = new Map<string, StructureSourceUnit>([[file, parseStructureSource(src, file)]]);
  return compileStructureUnits(testStructureCatalog, file, units, {}, relPosix);
};

const testStairBoxesNoDegenerateAndWatertight = (): void => {
  const shapes = ['straight', 'inner_left', 'inner_right', 'outer_left', 'outer_right'] as const;
  const halves = ['bottom', 'top'] as const;
  const facings = ['north', 'east', 'south', 'west'] as const;

  for (const shape of shapes) {
    for (const half of halves) {
      for (const facing of facings) {
        const boxes = stairBoxes({ shape, half }, facing);
        assert.ok(boxes.length >= 4, `${shape}/${half}/${facing} should emit >= 4 boxes`);
        const ySlices = new Set<number>();
        for (const b of boxes) {
          assert.ok(b.from[0] < b.to[0], `degenerate X in ${shape}/${half}/${facing}`);
          assert.ok(b.from[1] < b.to[1], `degenerate Y in ${shape}/${half}/${facing}`);
          assert.ok(b.from[2] < b.to[2], `degenerate Z in ${shape}/${half}/${facing}`);
          assert.ok(b.from[0] >= 0 && b.to[0] <= 16);
          assert.ok(b.from[1] >= 0 && b.to[1] <= 16);
          assert.ok(b.from[2] >= 0 && b.to[2] <= 16);
          ySlices.add(b.from[1]);
        }
        assert.deepEqual(
          [...ySlices].sort((a, b) => a - b),
          [0, 4, 8, 12],
        );
        const capLayerY = half === 'top' ? 12 : 0;
        const capBoxes = boxes.filter((b) => b.from[1] === capLayerY);
        assert.equal(capBoxes.length, 1, `${shape}/${half} d=16 layer must emit single full box`);
        assert.deepEqual(capBoxes[0]!.from, [0, capLayerY, 0]);
        assert.deepEqual(capBoxes[0]!.to, [16, capLayerY + 4, 16]);
      }
    }
  }
};

const makeIntersectingRoofsSource = (reverseOrder: boolean): string => {
  const roofA = `roof { on = hall; style = gable; axis = x; overhang = 1b; pitch = standard; stair = stair; ridge = ridge; gable = wall; under_eave = true; }`;
  const roofB = `roof { on = wing; style = gable; axis = z; overhang = 1b; pitch = standard; stair = stair; ridge = ridge; gable = wall; under_eave = true; dormer { wall = south; offset = 0b; width = 3b; height = 3b; window = glass; } }`;
  return `ashfox 1
structure l_wing {
  size = (17b, 17b, 17b);
  palette {
    wall = "minecraft:white_terracotta";
    stone = "minecraft:stone_bricks";
    floor = "minecraft:oak_planks";
    stair = "minecraft:dark_oak_stairs";
    ridge = "minecraft:dark_oak_slab[type=bottom]";
    glass = "minecraft:glass_pane";
    door = "minecraft:oak_door[facing=north,half=lower,hinge=left,open=false]";
  }
  floor f0 {
    y = 0b; height = 5b;
    room hall { from = (2b, 2b); size = (13b, 7b); kind = living; plinth = stone; floor = floor; wall = wall; ceiling = floor; interior { dna { arch = rustic; } pendant room_lamp { on = center; drop = 0.75; } } }
    room wing { from = (6b, 8b); size = (7b, 6b); kind = bedroom; plinth = stone; floor = floor; wall = wall; ceiling = floor; interior { dna { arch = rustic; } pendant room_lamp { on = center; drop = 0.75; } } }
    facade wing.south { door { at = center; width = 1b; height = 2b; block = door; } }
    facade hall.south { arch { at = 6b; width = 2b; height = 3b; } }
    facade hall.north { window { at = center; width = 2b; height = 2b; y_offset = 1b; glass = glass; } }
  }
  ${reverseOrder ? `${roofB}\n  ${roofA}` : `${roofA}\n  ${roofB}`}
}`;
};

const testIntersectingValleysAndRakeSoffits = async (): Promise<void> => {
  for (const reverse of [false, true]) {
    const built = compileOne(makeIntersectingRoofsSource(reverse), `lwing_${reverse}.ashfox`);
    const failed = built.audit.hardGates.filter((g) => !g.passed);
    assert.equal(failed.length, 0, `reverse=${reverse} failed gates: ${JSON.stringify(failed)}`);
    const stairs = built.grid.states.map(literal).filter((s) => s.includes('_stairs'));
    assert.ok(
      stairs.some((s) => s.includes('shape=inner_left')) &&
        stairs.some((s) => s.includes('shape=inner_right')),
      `reverse=${reverse} must promote valley miters`,
    );
    assert.ok(
      stairs.some((s) => s.includes('half=top')),
      `reverse=${reverse} must emit half=top under-rake soffit stairs`,
    );
    const [w, _h, d] = built.grid.size;
    // Hall west gable wall should sit on x=2 (min[0] + overhang=1), with rake soffits on x=1 under slope stairs.
    const gableWallState = literal(built.grid.states[built.grid.voxels[(6 * d + 5) * w + 2]!]!);
    assert.equal(gableWallState, 'minecraft:white_terracotta');
    const rakeSoffitState = literal(built.grid.states[built.grid.voxels[(6 * d + 3) * w + 1]!]!);
    assert.ok(
      rakeSoffitState.includes('half=top') && rakeSoffitState.includes('facing=north'),
      `expected half=top rake soffit at west overhang (1,6,3), got ${rakeSoffitState}`,
    );

    const bundle = await exportStructureGltfResolved(
      built,
      `lwing_${reverse}`,
      testStructureSource('lwing'),
    );
    const glb = bundle.files.find((f) => f.path.endsWith('.glb'));
    assert.ok(glb?.kind === 'binary');
    const rep = await validator.validateBytes(glb.data, {
      externalResourceFunction: async () => {
        throw new Error('GLB must be self-contained');
      },
    });
    assert.equal(rep.issues.numErrors, 0, JSON.stringify(rep.issues));
    assert.ok(assertGlbWindingMatchesNormals(glb.data, glb.path) > 0);
  }
};

const testHipOuterCornersRemainIntact = (): void => {
  const src = `ashfox 1
structure hip_hut {
  size = (13b, 12b, 13b);
  palette {
    wall = "minecraft:stone_bricks";
    floor = "minecraft:oak_planks";
    stair = "minecraft:spruce_stairs";
    ridge = "minecraft:spruce_slab[type=bottom]";
    door = "minecraft:oak_door[facing=north,half=lower,hinge=left,open=false]";
  }
  floor f0 {
    y = 0b; height = 5b;
    room hall { from = (2b, 2b); size = (9b, 9b); kind = living; plinth = wall; floor = floor; wall = wall; ceiling = floor; interior { dna { arch = rustic; } pendant room_lamp { on = center; drop = 0.75; } } }
    facade hall.south { door { at = center; width = 1b; height = 2b; block = door; } }
  }
  roof { on = hall; style = hip; axis = x; overhang = 1b; pitch = standard; stair = stair; ridge = ridge; under_eave = true; }
}`;
  const built = compileOne(src, 'hip.ashfox');
  const failed = built.audit.hardGates.filter((g) => !g.passed);
  assert.equal(failed.length, 0, JSON.stringify(failed));
  const stairs = built.grid.states.map(literal).filter((s) => s.includes('_stairs'));
  assert.ok(
    stairs.some((s) => s.includes('shape=outer_left') || s.includes('shape=outer_right')),
    'hip roof corners must resolve to outer_left/outer_right',
  );
};

const testTrimDoesNotPolluteValley = (): void => {
  const src = `ashfox 1
structure contrasting_trim {
  size = (17b, 17b, 17b);
  palette {
    wall = "minecraft:white_terracotta";
    stone = "minecraft:stone_bricks";
    floor = "minecraft:oak_planks";
    stair = "minecraft:deepslate_tile_stairs";
    trim = "minecraft:spruce_stairs";
    ridge = "minecraft:deepslate_tile_slab[type=bottom]";
    door = "minecraft:oak_door[facing=north,half=lower,hinge=left,open=false]";
    glass = "minecraft:glass_pane";
  }
  floor f0 {
    y = 0b; height = 5b;
    room hall { from = (1b, 2b); size = (7b, 11b); kind = living; plinth = stone; floor = floor; wall = wall; ceiling = floor; interior { dna { arch = rustic; } pendant room_lamp { on = center; drop = 0.75; } } }
    room loft { from = (7b, 2b); size = (7b, 9b); kind = bedroom; plinth = stone; floor = floor; wall = wall; ceiling = floor; interior { dna { arch = rustic; } pendant room_lamp { on = center; drop = 0.75; } } }
    facade hall.south { arch { at = 3b; width = 2b; height = 3b; } }
    facade hall.north { window { at = center; width = 2b; height = 2b; y_offset = 1b; glass = glass; } }
    facade hall.west { window { at = center; width = 2b; height = 2b; y_offset = 1b; glass = glass; } }
    facade loft.north { window { at = center; width = 2b; height = 2b; y_offset = 1b; glass = glass; } }
    facade loft.south { door { at = center; width = 1b; height = 2b; block = door; } }
  }
  roof { from = (0b, 5b, 1b); to = (7b, 13b, 13b); style = gable; axis = x; overhang = 0b; pitch = standard; stair = stair; trim = trim; ridge = ridge; gable = wall; under_eave = true; }
  roof { on = loft; style = gable; axis = z; overhang = 1b; pitch = standard; stair = stair; trim = trim; ridge = ridge; gable = wall; under_eave = true; }
}`;
  const built = compileOne(src, 'trim_valley.ashfox');
  const failed = built.audit.hardGates.filter((g) => !g.passed);
  assert.equal(failed.length, 0, JSON.stringify(failed));
  const stairs = built.grid.states.map(literal).filter((s) => s.includes('spruce_stairs'));
  assert.ok(
    stairs.every((s) => !s.includes('inner_left') && !s.includes('inner_right')),
    `contrasting trim_stair must not become an inner valley corner: ${JSON.stringify(stairs)}`,
  );
};

const testNarrowDormerAndQuartzBacking = (): void => {
  const narrowSrc = `ashfox 1
structure narrow_dormer {
  size = (5b, 10b, 3b);
  palette {
    wall = "minecraft:stone_bricks";
    stair = "minecraft:spruce_stairs";
    ridge = "minecraft:spruce_slab[type=bottom]";
    glass = "minecraft:glass_pane";
  }
  roof {
    from = (0b, 2b, 0b); to = (4b, 8b, 2b); style = gable; axis = x; overhang = 0b; pitch = standard; stair = stair; ridge = ridge; gable = wall;
    dormer { wall = north; offset = 0b; width = 3b; height = 3b; window = glass; }
  }
}`;
  const narrow = compileOne(narrowSrc, 'narrow_dormer.ashfox');
  assert.ok(narrow.grid.voxels.some((v) => v > 0));

  const quartzSrc = `ashfox 1
structure quartz_valleys {
  size = (17b, 17b, 17b);
  palette {
    wall = "minecraft:quartz_block";
    floor = "minecraft:oak_planks";
    stair = "minecraft:quartz_stairs";
    ridge = "minecraft:quartz_slab[type=bottom]";
    purpur_stair = "minecraft:purpur_stairs";
    purpur_ridge = "minecraft:purpur_slab[type=bottom]";
    door = "minecraft:oak_door[facing=north,half=lower,hinge=left,open=false]";
  }
  floor f0 {
    y = 0b; height = 5b;
    room hall { from = (2b, 2b); size = (13b, 7b); kind = living; plinth = wall; floor = floor; wall = wall; ceiling = floor; interior { dna { arch = rustic; } pendant room_lamp { on = center; drop = 0.75; } } }
    room wing { from = (6b, 8b); size = (7b, 6b); kind = bedroom; plinth = wall; floor = floor; wall = wall; ceiling = floor; interior { dna { arch = rustic; } pendant room_lamp { on = center; drop = 0.75; } } }
    facade wing.south { door { at = center; width = 1b; height = 2b; block = door; } }
    facade hall.south { arch { at = 6b; width = 2b; height = 3b; } }
  }
  roof { on = hall; style = gable; axis = x; overhang = 1b; pitch = standard; stair = stair; ridge = ridge; gable = wall; }
  roof { on = wing; style = gable; axis = z; overhang = 1b; pitch = standard; stair = purpur_stair; ridge = purpur_ridge; gable = wall; }
}`;
  const quartz = compileOne(quartzSrc, 'quartz_valleys.ashfox');
  assert.ok(
    !quartz.grid.states.map(literal).includes('minecraft:quartz'),
    'quartz_stairs must map to quartz_block',
  );
  assert.ok(
    !quartz.grid.states.map(literal).includes('minecraft:purpur'),
    'purpur_stairs must map to purpur_block',
  );
};

const testShallowBottomRakeAndParallelOuterCorner = (): void => {
  const shallowSrc = `ashfox 1
structure shallow_y0 {
  size = (7b, 8b, 7b);
  palette {
    wall = "minecraft:stone_bricks";
    stair = "minecraft:spruce_stairs";
    ridge = "minecraft:spruce_slab[type=bottom]";
  }
  roof { from = (1b, 0b, 1b); to = (5b, 6b, 5b); style = gable; axis = x; overhang = 1b; pitch = shallow; stair = stair; ridge = ridge; gable = wall; under_eave = true; }
}`;
  const shallow = compileOne(shallowSrc, 'shallow_y0.ashfox');
  assert.ok(shallow.grid.voxels.some((v) => v > 0));

  const outerSrc = `ashfox 1
structure parallel_outer {
  size = (5b, 4b, 5b);
  palette {
    stair_n = "minecraft:spruce_stairs[facing=north,half=bottom]";
    stair_e = "minecraft:spruce_stairs[facing=east,half=bottom]";
  }
  set { at = (2b, 1b, 2b); block = stair_n; }
  set { at = (2b, 1b, 1b); block = stair_e; }
  set { at = (2b, 1b, 3b); block = stair_n; }
}`;
  const outer = compileOne(outerSrc, 'parallel_outer.ashfox');
  const [w, _h, d] = outer.grid.size;
  const centerState = literal(outer.grid.states[outer.grid.voxels[(1 * d + 2) * w + 2]!]!);
  assert.ok(
    centerState.includes('shape=outer_right'),
    `expected outer_right with parallel rear stair, got ${centerState}`,
  );
};

const testTranslatedPrefabIntersectingRoofs = (): void => {
  const modSrc = `ashfox 1
module roof_mod {
  palette {
    wall = "minecraft:stone_bricks";
    stair = "minecraft:spruce_stairs";
    ridge = "minecraft:spruce_slab[type=bottom]";
  }
  export prefab RaisedRoofs {
    roof { from = (1b, 1b, 1b); to = (9b, 5b, 7b); style = gable; axis = x; overhang = 0b; pitch = standard; stair = stair; ridge = ridge; gable = wall; }
    roof { from = (3b, 1b, 3b); to = (7b, 5b, 11b); style = gable; axis = z; overhang = 0b; pitch = standard; stair = stair; ridge = ridge; gable = wall; }
  }
}`;
  const rootSrc = `ashfox 1
structure translated_prefab {
  import "./roof_mod.ashfox" as rm;
  size = (12b, 18b, 13b);
  place rm.RaisedRoofs { at = (0b, 10b, 0b); rotate = 0; }
}`;
  const units = new Map<string, StructureSourceUnit>([
    ['./roof_mod.ashfox', parseStructureSource(modSrc, './roof_mod.ashfox')],
    ['translated_prefab.ashfox', parseStructureSource(rootSrc, 'translated_prefab.ashfox')],
  ]);
  const built = compileStructureUnits(
    testStructureCatalog,
    'translated_prefab.ashfox',
    units,
    {},
    relPosix,
  );
  const stairs = built.grid.states.map(literal).filter((s) => s.includes('_stairs'));
  assert.ok(
    stairs.some((s) => s.includes('shape=inner_left')) &&
      stairs.some((s) => s.includes('shape=inner_right')),
    `translated prefab roofs must preserve valley miters: ${JSON.stringify(stairs)}`,
  );
  const [w, _h, d] = built.grid.size;
  const ridgeState = literal(built.grid.states[built.grid.voxels[(13 * d + 10) * w + 5]!]!);
  assert.equal(
    ridgeState,
    'minecraft:spruce_slab[type=bottom]',
    `expected ridge at y=13, got ${ridgeState}`,
  );
};

const testHipRidgeSpans = (): void => {
  const ridge = 'minecraft:stone';
  const stair = 'minecraft:oak_stairs';
  const check = (width: number, depth: number, crest: IntVec3[], maxY = 2): void => {
    const writes: IntVec3[] = [];
    const ridges: IntVec3[] = [];
    emitHipPyramid(
      'standard',
      stair,
      ridge,
      [0, 0, 0],
      [width - 1, maxY, depth - 1],
      (x, y, z, state) => {
        writes.push([x, y, z]);
        if (toLiteral(state) === ridge) ridges.push([x, y, z]);
        else assert.ok(toLiteral(state).startsWith(stair));
      },
      (state) => ({
        state: asState(state),
        assetAlias: null,
        definition: testStructureCatalog.blocks.get(state.replace('minecraft:', '').split('[')[0]!)
          ?.value,
      }),
      'hip.ashfox',
    );
    const backing = crest.map(([x, y, z]) => [x, y - 1, z]);
    assert.deepEqual(ridges, [...backing, ...crest], `${width}x${depth} ridge and backing`);
    assert.deepEqual(
      writes.filter(([, y]) => y === 2),
      crest,
    );
  };
  check(7, 5, [
    [2, 2, 2],
    [3, 2, 2],
    [4, 2, 2],
  ]);
  check(5, 7, [
    [2, 2, 2],
    [2, 2, 3],
    [2, 2, 4],
  ]);
  check(5, 5, [[2, 2, 2]]);
  check(4, 7, []);
  check(5, 7, [], 1);
};

const testDormerColumns = (): void => {
  const spans = [[7], [6, 7], [6, 7, 8], [5, 6, 7, 8]];
  for (const wall of ['north', 'south', 'west', 'east'] as const) {
    const alongX = wall === 'north' || wall === 'south';
    const depth = wall === 'north' || wall === 'west' ? 1 : 11;
    for (const expected of spans) {
      const width = expected.length;
      const ridge: number[] = [];
      const windows: number[] = [];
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
        (state) => ({
          state: asState(state),
          assetAlias: null,
          definition: testStructureCatalog.blocks.get(
            state.replace('minecraft:', '').split('[')[0]!,
          )?.value,
        }),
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
};

const main = async (): Promise<void> => {
  testDormerColumns();
  testStairBoxesNoDegenerateAndWatertight();
  await testIntersectingValleysAndRakeSoffits();
  testHipOuterCornersRemainIntact();
  testHipRidgeSpans();
  testTrimDoesNotPolluteValley();
  testNarrowDormerAndQuartzBacking();
  testShallowBottomRakeAndParallelOuterCorner();
  testTranslatedPrefabIntersectingRoofs();
  console.log('ashfox roof watertightness, valley miter, and rake soffit tests ok');
};

const pending = main().catch((err) => {
  console.error(err);
  process.exit(1);
});
const bucket = (globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] })
  .__ashfoxEngineTestPromises;
if (Array.isArray(bucket)) bucket.push(pending);
