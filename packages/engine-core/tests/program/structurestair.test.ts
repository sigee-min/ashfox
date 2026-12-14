import { testSurfaces } from '../support/look';
import assert from 'node:assert/strict';
import path from 'node:path';
import { StructureInputError, compileStructureUnits, parseStructureSource } from '../../src/index';
import { parseBlockState } from '../../src/project/structure/state';
import { voxelAt } from '../../src/compiler/structure/gridQuery';
import { describeBlockState } from '../../src/compiler/structure/tiles/blocks';
import type { IntVec3 } from '../../src/project/structure/contract';
import { emitStaircase } from '../../src/compiler/structure/ops/staircase';

const rel = (owner: string, spec: string): string =>
  path.posix.normalize(path.posix.join(path.posix.dirname(owner), spec));

const compileInline = (src: string) =>
  compileStructureUnits(
    testSurfaces,
    'stair_test.ashfox',
    new Map([['stair_test.ashfox', parseStructureSource(src, 'stair_test.ashfox')]]),
    {},
    rel,
  );

const makeTwoStorySrc = (opts: {
  readonly stairLine: string;
  readonly upperSize?: readonly [number, number];
  readonly interiorBlock?: string;
}): string => {
  const [uw, ud] = opts.upperSize ?? [11, 11];
  return `ashfox 1 structure stair_qa {
    size = (15b, 14b, 15b);
    palette {
      oak = "minecraft:oak_planks";
      stone = "minecraft:stone_bricks";
      stair = "minecraft:oak_stairs";
      rail = "minecraft:oak_fence";
      door = "minecraft:oak_door[facing=north,half=lower,hinge=left,open=false]";
    }
    floor g {
      y = 0b; height = 5b;
      room hall {
        from = (1b, 1b); size = (11b, 11b); kind = living; floor = oak; wall = stone; ceiling = oak;
        ${opts.interiorBlock ?? ''}
      }
      facade hall.south { door { at = center; width = 1b; height = 2b; block = door; } }
    }
    floor u {
      y = 5b; height = 4b;
      room loft { from = (1b, 1b); size = (${uw}b, ${ud}b); kind = bedroom; floor = oak; wall = stone; ceiling = oak; }
    }
    ${opts.stairLine}
  }`;
};

const testStairEntryExitCompileErrors = (): void => {
  const badEntry = makeTwoStorySrc({
    stairLine:
      'staircase { in_room = hall; style = straight; at = (6b, 2b); y_from = 0b; y_to = 5b; facing = south; width = 1b; stair = stair; landing = oak; rail = rail; headroom = 3b; }',
  });
  assert.throws(
    () => compileInline(badEntry),
    (e: unknown) =>
      e instanceof StructureInputError && e.detail.code === 'structure.stair-entry-blocked',
  );

  const badExitStraight = makeTwoStorySrc({
    stairLine:
      'staircase { in_room = hall; style = straight; at = (6b, 6b); y_from = 0b; y_to = 5b; facing = south; width = 1b; stair = stair; landing = oak; rail = rail; headroom = 3b; }',
  });
  assert.throws(
    () => compileInline(badExitStraight),
    (e: unknown) =>
      e instanceof StructureInputError && e.detail.code === 'structure.stair-exit-blocked',
  );

  const badUpperRoomExit = makeTwoStorySrc({
    upperSize: [4, 5],
    stairLine:
      'staircase { in_room = hall; style = u_turn; at = (7b, 4b); y_from = 0b; y_to = 5b; facing = east; width = 1b; stair = stair; landing = oak; rail = rail; headroom = 3b; }',
  });
  assert.throws(
    () => compileInline(badUpperRoomExit),
    (e: unknown) =>
      e instanceof StructureInputError && e.detail.code === 'structure.stair-exit-blocked',
  );

  const cleanUTurn = compileInline(
    makeTwoStorySrc({
      stairLine:
        'staircase { in_room = hall; style = u_turn; at = (7b, 5b); y_from = 0b; y_to = 5b; facing = east; width = 1b; stair = stair; landing = oak; rail = rail; headroom = 3b; }',
    }),
  );
  assert.equal(cleanUTurn.grid.stairs?.length, 1);
  assert.ok((cleanUTurn.grid.stairs?.[0]?.entryCells.length ?? 0) >= 2);
  assert.ok((cleanUTurn.grid.stairs?.[0]?.exitCells.length ?? 0) >= 2);

  // Width-2 staircase flush beside the west room wall keeps entry width on the original +X axis.
  const wideWestWall = compileInline(
    makeTwoStorySrc({
      stairLine:
        'staircase { in_room = hall; style = straight; at = (2b, 8b); y_from = 0b; y_to = 5b; facing = north; width = 2b; stair = stair; landing = oak; rail = rail; headroom = 3b; }',
    }),
  );
  const wideEntryXs = new Set(wideWestWall.grid.stairs?.[0]?.entryCells.map(([x]) => x));
  assert.deepEqual([...wideEntryXs].sort(), [2, 3]);
  const rails = wideWestWall.grid.stairs![0]!.railCells;
  assert.ok(rails && rails.length > 0 && rails.every(([x]) => x === 4));
};

const testCeilingBeamAndFloorTrimStairCutout = (): void => {
  const prod = compileInline(
    makeTwoStorySrc({
      stairLine:
        'staircase { in_room = hall; style = u_turn; at = (7b, 5b); y_from = 0b; y_to = 5b; facing = east; width = 1b; stair = stair; landing = oak; rail = rail; headroom = 3b; }',
      interiorBlock: `interior {
        dna { arch = rustic; organic = 0; }
        architecture { floor_pattern = herringbone; baseboard = trim; wainscot = paneled; ceiling = beamed; }
      }`,
    }),
  );
  const st = prod.grid.stairs![0]!;
  const shaftXZ = new Set(st.stepCells.map(([x, , z]) => `${x},${z}`));
  const lowShaftXZ = new Set(st.stepCells.filter(([, y]) => y <= 3).map(([x, , z]) => `${x},${z}`));
  const hall = prod.grid.interiors!.find((r) => r.room_id === 'hall')!;
  const ceilingBeams = hall.ir.boxes.filter((b) => {
    const tag = b.semantic_tag ?? '';
    return tag.startsWith('ceiling_') || tag.startsWith('arch_ceiling');
  });
  assert.ok(ceilingBeams.length > 0, 'Expected beamed ceiling boxes');
  for (const box of ceilingBeams) {
    const bx0 = Math.floor(box.from_16[0] / 16);
    const bx1 = Math.floor((box.to_16[0] - 0.01) / 16);
    const bz0 = Math.floor(box.from_16[2] / 16);
    const bz1 = Math.floor((box.to_16[2] - 0.01) / 16);
    for (let z = bz0; z <= bz1; z += 1) {
      for (let x = bx0; x <= bx1; x += 1) {
        assert.equal(
          shaftXZ.has(`${x},${z}`),
          false,
          `Beam ${box.id} overlapped stair shaft (${x},${z})`,
        );
      }
    }
  }
  const floorInlays = hall.ir.boxes.filter((b) => (b.semantic_tag ?? '').startsWith('floor_'));
  assert.ok(floorInlays.length > 0, 'Expected floor pattern boxes');
  for (const box of floorInlays) {
    const bx = Math.floor(box.from_16[0] / 16);
    const bz = Math.floor(box.from_16[2] / 16);
    assert.equal(
      lowShaftXZ.has(`${bx},${bz}`),
      false,
      `Floor inlay overlapped low stair cell (${bx},${bz})`,
    );
  }
};

const testRotatedStairMetadata = (): void => {
  const file = 'stair_test.ashfox';
  const source = makeTwoStorySrc({
    stairLine: `prefab Flight {
      staircase {
        in_room = hall; style = u_turn; at = (1b, 2b); y_from = -1b; y_to = 4b;
        facing = north; width = 2b; stair = stair; landing = oak; rail = rail;
      }
    }
    place Flight { at = (8b, 1b, 3b); rotate = 90; }`,
  });
  const unit = parseStructureSource(source, file);
  const prefab = unit.prefabs[0]!;
  const stair = prefab.ops[0]!;
  assert.ok(stair.op === 'staircase');
  // Count placement evaluations without adding instrumentation to the compiler.
  let evaluations = 0;
  const at = new Proxy(stair.at, {
    get(target, key) {
      if (key === '0') evaluations += 1;
      return Reflect.get(target, key);
    },
  });
  const tracked = {
    ...unit,
    prefabs: [{ ...prefab, ops: [{ ...stair, at }] }],
  };
  const { grid } = compileStructureUnits(testSurfaces, file, new Map([[file, tracked]]), {}, rel);
  assert.equal(evaluations, 1);
  const direct = compileInline(
    makeTwoStorySrc({
      stairLine: `staircase {
        in_room = hall; style = u_turn; at = (6b, 4b); y_from = 0b; y_to = 5b;
        facing = east; width = 2b; stair = stair; landing = oak; rail = rail;
      }`,
    }),
  );
  assert.deepEqual(grid.stairs, direct.grid.stairs);
  const rails = grid.stairs?.[0]?.railCells;
  assert.ok(rails, 'expected rail metadata for the rotated staircase');
  assert.equal(rails.length, 8);
  for (const pos of rails) {
    assert.equal(parseBlockState(grid.states[voxelAt(grid, ...pos)]!).name, 'minecraft:oak_fence');
  }
};

const testInvalidStairRise = (): void => {
  const source = makeTwoStorySrc({
    stairLine:
      'staircase { in_room = hall; style = straight; at = (6b, 5b); y_from = 2b; y_to = 2b; facing = east; stair = stair; landing = oak; }',
  });
  assert.throws(
    () => compileInline(source),
    (e: unknown) => e instanceof StructureInputError && e.detail.code === 'structure.invalid-stair',
  );
};

const checkRailWrites = (
  style: 'straight' | 'l_turn' | 'u_turn',
  startX: number,
  occupied: IntVec3,
  expectedCount: number,
): void => {
  const rail = 'minecraft:oak_fence';
  const writes: IntVec3[] = [];
  const blocks = new Map([[occupied.join(','), 'minecraft:stone']]);
  const { railCells } = emitStaircase(
    {
      ownerPath: 'rails.ashfox',
      size: [12, 8, 12],
      room: null,
      openings: [],
      blockAt: (x, y, z) => {
        const state = blocks.get([x, y, z].join(','));
        return state ? describeBlockState(state) : undefined;
      },
      put: (x, y, z, state) => {
        assert.ok(x >= 0 && x < 12 && y >= 0 && y < 8 && z >= 0 && z < 12);
        blocks.set([x, y, z].join(','), state);
        if (state === rail) writes.push([x, y, z]);
        if (y === 2 && state.includes('half=bottom')) {
          assert.ok(writes.length > 0, 'first tread rails precede the second tread');
        }
      },
      carve: (x, y, z) => {
        blocks.delete([x, y, z].join(','));
      },
      resolve: (state) => ({ state, assetAlias: null }),
      fail: (code, message) => assert.fail(code + message),
    },
    {
      style,
      at: [startX, 7],
      yFrom: 0,
      yTo: 4,
      facing: 'north',
      width: 1,
      stair: 'minecraft:oak_stairs',
      rail,
      headroom: 2,
    },
  );
  assert.equal(blocks.get(occupied.join(',')), 'minecraft:stone');
  assert.equal(writes.length, expectedCount);
  assert.deepEqual(railCells, writes);
  for (const cell of railCells) assert.equal(blocks.get(cell.join(',')), rail);
};

checkRailWrites('straight', 0, [1, 2, 7], 7);
checkRailWrites('straight', 4, [3, 1, 7], 15);
checkRailWrites('l_turn', 4, [6, 4, 4], 14);
checkRailWrites('u_turn', 4, [6, 4, 7], 7);
testInvalidStairRise();
testRotatedStairMetadata();
testStairEntryExitCompileErrors();
testCeilingBeamAndFloorTrimStairCutout();
console.log('ashfox staircase compile and trim cutout tests ok');
