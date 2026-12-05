import assert from 'node:assert/strict';
import path from 'node:path';
import { compileStructureUnits, parseStructureSource } from '../../src/index';
import { evaluateInteriorCirculationGates } from '../../src/compiler/structure/interior/circulation';
import type {
  InteriorRoomInput,
  InteriorSubVoxelIR,
} from '../../src/compiler/structure/interior/contract';

const rel = (owner: string, spec: string): string =>
  path.posix.normalize(path.posix.join(path.posix.dirname(owner), spec));

const compileInline = (src: string) =>
  compileStructureUnits(
    'circ_test.ashfox',
    new Map([['circ_test.ashfox', parseStructureSource(src, 'circ_test.ashfox')]]),
    {},
    rel,
  );

const testCirculationSpineAndSubzoneOrder = (): void => {
  const src = `ashfox 1 structure circ_room {
    size = (15b, 12b, 15b);
    palette {
      oak = "minecraft:oak_planks";
      stone = "minecraft:stone_bricks";
      stair = "minecraft:oak_stairs";
      rail = "minecraft:oak_fence";
      lantern = "minecraft:lantern[hanging=true]";
      door = "minecraft:oak_door[facing=north,half=lower,hinge=left,open=false]";
    }
    floor g {
      y = 0b; height = 5b;
      room hall {
        from = (1b, 1b); size = (11b, 11b); kind = tavern; floor = oak; wall = stone; ceiling = oak;
        interior {
          dna { arch = rustic; organic = 0; }
          architecture { floor_pattern = herringbone; baseboard = trim; wainscot = paneled; ceiling = beamed; }
          wall_line { on = west; cabinet { size = (2, 1); } shelving { size = (2, 1); } }
          centerpiece { on = south; dining_set feast { size = (2, 1); seats = 2; } story tavern_meal { on = feast; } }
        }
      }
      facade hall.south { door { at = center; width = 1b; height = 2b; block = door; } }
      facade hall.east { arch { at = center; width = 2b; height = 3b; frame = stone; lintel = oak; } }
    }
    floor u {
      y = 5b; height = 4b;
      room loft { from = (1b, 1b); size = (11b, 11b); kind = bedroom; floor = oak; wall = stone; ceiling = oak; }
    }
    staircase { in_room = hall; style = u_turn; at = (7b, 3b); y_from = 0b; y_to = 5b; facing = east; width = 1b; stair = stair; landing = oak; rail = rail; headroom = 3b; }
    furnish hall { hang { block = lantern; at = ceiling_center; drop = 1b; } }
  }`;
  const prod = compileInline(src);
  const hall = prod.grid.interiors!.find((r) => r.room_id === 'hall')!;
  const clearSet = new Set(hall.ir.clear_path_cells.map(([x, , z]) => `${x},${z}`));
  // South door at x=6, z=11 -> 2 blocks inward (6,10) & (6,9)
  assert.ok(clearSet.has('6,10') && clearSet.has('6,9'), 'Doorway 2-block clear zone missing');
  // East arch at z=5..6, x=11 -> 2 blocks inward (10,5..6) & (9,5..6)
  assert.ok(clearSet.has('10,5') && clearSet.has('9,5'), 'Arch 2-block clear zone missing');
  // Stair entry (east at (7,3) -> -east is west -> (6,1,3) and (5,1,3))
  assert.ok(clearSet.has('6,3') && clearSet.has('5,3'), 'Stair 2-block entry clear zone missing');

  const propBoxes = hall.ir.boxes.filter((b) => (b.semantic_tag ?? '').startsWith('prop:'));
  for (const key of ['6,10', '6,9', '6,3', '5,3']) {
    const [kx, kz] = key.split(',').map(Number);
    const hit = propBoxes.some(
      (b) =>
        b.from_16[1] < 40 &&
        b.from_16[0] < (kx! + 1) * 16 &&
        b.to_16[0] > kx! * 16 &&
        b.from_16[2] < (kz! + 1) * 16 &&
        b.to_16[2] > kz! * 16,
    );
    assert.equal(hit, false, `Floor prop collided with circulation spine cell ${key}`);
  }
  const clutterBoxes = hall.ir.boxes.filter((b) => (b.semantic_tag ?? '').startsWith('clutter:'));
  for (const cb of clutterBoxes) {
    assert.ok(cb.from_16[1] > 16, `Tabletop clutter ${cb.id} must be elevated above floor`);
  }
  assert.equal(
    hall.audit.hard_gates.every((g) => g.passed),
    true,
    JSON.stringify(hall.audit.hard_gates.filter((g) => !g.passed)),
  );
};

const testInteriorCirculationHardGates = (): void => {
  const baseRoom: InteriorRoomInput = {
    room_id: 'r1',
    kind: 'hall',
    bounds_from: [0, 0, 0],
    bounds_to: [10, 5, 10],
    seed: 1,
    style_dna: { arch: 'rustic', mood: 'warm_hearth', furn: 'rustic', organic: 0 },
    architecture: {
      floor_pattern: 'plank',
      baseboard: 'none',
      wainscot: 'none',
      molding: 'none',
      ceiling: 'flat',
    },
    openings: [{ id: 'd0', kind: 'door', wall: 'south', from: [5, 1, 10], to: [5, 2, 10] }],
    stairs: [
      {
        id: 'stair_0',
        style: 'straight',
        y_from: 0,
        y_to: 5,
        facing: 'east',
        exit_facing: 'east',
        step_cells: [[4, 1, 3]],
        entry_cells: [
          [3, 1, 3],
          [2, 1, 3],
        ],
        exit_cells: [
          [9, 6, 3],
          [10, 6, 3],
        ],
      },
    ],
    volumes: [],
    props: [],
    stories: [],
    draperies: [],
  };
  const blkBox = (id: string, x: number, y: number, z: number) => ({
    id,
    from_16: [x * 16, y * 16, z * 16] as const,
    to_16: [(x + 1) * 16, (y + 2) * 16, (z + 1) * 16] as const,
    tile_id: 'stone_bricks',
    layer: 'opaque' as const,
    semantic_tag: `prop:${id}`,
  });
  const makeIr = (boxes: InteriorSubVoxelIR['boxes']): InteriorSubVoxelIR => ({
    room_id: 'r1',
    units_per_block: 16,
    boxes,
    clear_path_cells: [],
    corbel_blocked_cells: [],
  });
  const blockedEntry = evaluateInteriorCirculationGates(
    baseRoom,
    makeIr([blkBox('b1', 3, 1, 3), blkBox('b2', 2, 1, 3)]),
  );
  assert.equal(blockedEntry.find((g) => g.id === 'stair_entry_blocked')?.passed, false);

  const sealed = evaluateInteriorCirculationGates(
    baseRoom,
    makeIr(Array.from({ length: 9 }, (_, i) => blkBox(`w_${i}`, i + 1, 1, 5))),
  );
  assert.equal(sealed.find((g) => g.id === 'door_to_stair_disconnected')?.passed, false);

  const openExitRoom: InteriorRoomInput = {
    ...baseRoom,
    bounds_from: [0, 5, 0],
    bounds_to: [10, 10, 10],
    stairs: [
      {
        ...baseRoom.stairs![0]!,
        exit_cells: [
          [8, 6, 3],
          [9, 6, 3],
        ],
      },
    ],
  };
  const blockedExit = evaluateInteriorCirculationGates(
    openExitRoom,
    makeIr([blkBox('bx', 8, 6, 3)]),
  );
  assert.equal(blockedExit.find((g) => g.id === 'stair_exit_blocked')?.passed, false);

  const clearPass = evaluateInteriorCirculationGates(baseRoom, makeIr([]));
  assert.equal(
    clearPass.every((g) => g.passed),
    true,
  );
};

testCirculationSpineAndSubzoneOrder();
testInteriorCirculationHardGates();
console.log('ashfox interior circulation spine tests ok');
