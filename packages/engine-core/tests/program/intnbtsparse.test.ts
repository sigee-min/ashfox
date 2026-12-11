import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { evaluateStructure } from '../../src/compiler/structure/eval';
import { lowerInteriorToVanillaNbt } from '../../src/compiler/structure/interior/nbtLower';
import {
  SUBVOXEL_UNITS_PER_BLOCK,
  type InteriorRoomInput,
} from '../../src/compiler/structure/interior/contract';
import { decodeStructureNbt, encodeStructureNbt } from '../../src/compiler/structure/meta/nbt';
import {
  computeValidatedStructureVolume,
  type IntVec3,
} from '../../src/project/structure/contract';
import { parseStructureSource } from '../../src/index';

const largeRoom = (size: IntVec3): InteriorRoomInput => ({
  room_id: 'large',
  kind: 'living',
  style_dna: { arch: 'rustic', furn: 'rustic', mood: 'warm_hearth', organic: 0 },
  architecture: {
    floor_pattern: 'plank',
    baseboard: 'trim',
    wainscot: 'paneled',
    ceiling: 'flat',
  },
  bounds_from: [0, 0, 0],
  bounds_to: [size[0] - 1, size[1] - 1, size[2] - 1],
  openings: [{ id: 'door', kind: 'door', wall: 'north', from: [1, 1, 0], to: [1, 2, 0] }],
  volumes: [],
  seed: 42,
});

// Axis limit and exact volume limit: shell/clearance evidence stays intact but
// neither a large empty room nor a sparse four-cell platform retains dense records.
for (const size of [
  [96, 14, 96],
  [64, 32, 64],
] as const) {
  assert.equal(computeValidatedStructureVolume(size), size[0] * size[1] * size[2]);
  const room = largeRoom(size);
  const empty = lowerInteriorToVanillaNbt(room);
  assert.equal(empty.blocks.length, 0);
  assert.deepEqual(empty.size, size);
  assert.equal(empty.clearance.min_headroom_b, size[1] - 2);
  assert.equal(empty.clearance.blocked_opening_count, 0);
  assert.equal(empty.clearance.passed, true);
  assert.ok(
    empty.palette.includes('minecraft:oak_door[facing=north,half=lower,hinge=left,open=false]'),
  );
  assert.ok(empty.palette.includes('minecraft:white_terracotta'));

  const sparse = lowerInteriorToVanillaNbt(
    {
      ...room,
      volumes: [
        {
          kind: 'platform',
          id: 'stage',
          from: [3, 3],
          size: [2, 2],
          height_16: 4,
          edge_plan: { step: 'south', rail: 'south' },
        },
        {
          kind: 'platform',
          id: 'blocked',
          from: [1, 1],
          size: [1, 1],
          height_16: 4,
          edge_plan: { step: 'south', rail: 'south' },
        },
        {
          kind: 'sunken',
          id: 'pit',
          from: [6, 3],
          size: [2, 2],
          height_16: -4,
          edge_plan: { step: 'south', rail: 'south' },
        },
        {
          kind: 'alcove',
          id: 'hearth',
          alcove_kind: 'fireplace',
          wall: 'north',
          at_u: 5,
          width_b: 2,
          height_b: 2,
        },
      ],
    },
    {
      room_id: room.room_id,
      units_per_block: SUBVOXEL_UNITS_PER_BLOCK,
      boxes: [
        {
          id: 'floating_light',
          from_16: [160, 80, 160],
          to_16: [168, 88, 168],
          tile_id: 'light',
          layer: 'emissive',
        },
      ],
      clear_path_cells: [],
      corbel_blocked_cells: [],
    },
  );
  assert.equal(sparse.blocks.length, 4);
  assert.deepEqual(sparse.blocks, [
    { pos: [3, 1, 3], state: 'minecraft:oak_slab[type=bottom]' },
    { pos: [4, 1, 3], state: 'minecraft:oak_slab[type=bottom]' },
    { pos: [3, 1, 4], state: 'minecraft:oak_slab[type=bottom]' },
    { pos: [4, 1, 4], state: 'minecraft:oak_slab[type=bottom]' },
  ]);
  assert.ok(sparse.palette.includes('minecraft:campfire'));
  assert.ok(!sparse.palette.includes('minecraft:lantern[hanging=true]'));
  assert.equal(sparse.clearance.passed, true);
}

const fixture = (shape: 'rect' | 'octagon'): string => `ashfox 1
structure sparse_nbt {
  size = (28b, 10b, 18b);
  palette {
    oak = "minecraft:oak_planks";
    stone = "minecraft:stone_bricks";
    door = "minecraft:oak_door[facing=north,half=lower,hinge=left,open=false]";
  }
  floor f {
    y = 1b; height = 6b;
    room hall {
      from = (2b, 2b); size = (13b, 13b); kind = living; shape = ${shape};
      floor = oak; wall = stone; ceiling = oak;
      interior {
        dna { arch = rustic; }
        platform stage { from = (6, 6); size = (2, 2); height = 0.25b; }
        pendant lamp { on = center; drop = 1.5; }
      }
    }
    room side {
      from = (16b, 2b); size = (9b, 9b); kind = living;
      floor = oak; wall = stone; ceiling = oak;
      interior {
        dna { arch = modern; }
        platform stage { from = (18, 4); size = (2, 2); height = 0.25b; }
      }
    }
    facade hall.south { door { at = center; width = 1b; height = 2b; block = door; } }
  }
  set { at = (6b, 2b, 6b); block = stone; }
}`;

// Captured from the dense lowering on main before changing its storage.
const wireDigests = {
  rect: '8b5bd26121bd177fb04544e00813f35bbda8852f51a6f1b2dd271066dbec3618',
  octagon: 'ed4bd1b91b1a1e0b805ec443a100a48dea56a7aa819d0fc94b0c7f4cdaaa4722',
};

for (const shape of ['rect', 'octagon'] as const) {
  const path = `sparse_${shape}.ashfox`;
  const unit = parseStructureSource(fixture(shape), path);
  const { grid } = evaluateStructure(path, new Map([[path, unit]]), (_from, spec) => spec);
  const nbt = encodeStructureNbt(grid);
  const decoded = decodeStructureNbt(nbt);
  const byPos = new Map(
    decoded.blocks.map((b) => [b.pos.join(','), decoded.palette[b.state]?.Name]),
  );
  // Two offset rooms, canonical solid precedence, explicit carved air, and
  // untouched cells (including the octagon's chamfer) must preserve wire behavior.
  assert.equal(grid.interiors?.length, 2);
  for (const room of grid.interiors ?? []) {
    const [w, h, d] = room.nbt_lowering.size;
    assert.ok(room.nbt_lowering.blocks.length > 0 && room.nbt_lowering.blocks.length < 12);
    assert.ok(
      room.nbt_lowering.blocks.every(
        ({ pos: [x, y, z], state }) =>
          x > 0 &&
          x < w - 1 &&
          y > 0 &&
          y < h - 1 &&
          z > 0 &&
          z < d - 1 &&
          state !== 'minecraft:air',
      ),
    );
  }
  assert.equal(byPos.get('6,2,6'), 'minecraft:stone_bricks');
  assert.equal(byPos.get('7,2,6'), 'minecraft:oak_slab');
  assert.equal(byPos.get('18,2,4'), 'minecraft:smooth_stone_slab');
  assert.equal(byPos.get('4,2,6'), 'minecraft:air');
  assert.equal(byPos.get('0,2,0'), undefined);
  assert.equal(byPos.get('3,2,3'), 'minecraft:air');
  assert.equal(byPos.get('8,2,14'), 'minecraft:oak_door');
  const [w, , d] = grid.size;
  assert.equal(grid.voxels[(2 * d + 3) * w + 3], shape === 'octagon' ? -1 : 0);
  assert.equal(createHash('sha256').update(nbt).digest('hex'), wireDigests[shape]);
}

// Run a legal axis-limit room through the actual room compiler and NBT sink.
// All canonical room air remains explicit in the file, but only the four
// platform slabs and four default wall lights change the canonical voxel output.
const maximumPath = 'maximum_sparse_room.ashfox';
const maximumUnit = parseStructureSource(
  `ashfox 1
structure maximum_sparse_room {
  size = (96b, 14b, 96b);
  palette { oak = "minecraft:oak_planks"; stone = "minecraft:stone_bricks"; }
  floor f {
    y = 0b; height = 13b;
    room hall {
      from = (0b, 0b); size = (96b, 96b); kind = living;
      floor = oak; wall = stone; ceiling = oak;
      interior {
        dna { arch = rustic; }
        platform stage { from = (3, 3); size = (2, 2); height = 0.25b; }
      }
    }
  }
}`,
  maximumPath,
);
const { grid: maximumGrid } = evaluateStructure(
  maximumPath,
  new Map([[maximumPath, maximumUnit]]),
  (_from, spec) => spec,
);
const maximumDelta = maximumGrid.interiors?.[0]?.nbt_lowering.blocks ?? [];
assert.equal(maximumDelta.length, 8);
assert.equal(
  maximumDelta.filter((cell) => cell.state === 'minecraft:oak_slab[type=bottom]').length,
  4,
);
const maximumNbt = decodeStructureNbt(encodeStructureNbt(maximumGrid));
assert.equal(maximumNbt.blocks.length, 96 * 14 * 96);
let additions = 0;
for (const {
  pos: [x, y, z],
  state,
} of maximumNbt.blocks) {
  const canonical = maximumGrid.voxels[(y * 96 + z) * 96 + x];
  if (canonical === 0 && maximumNbt.palette[state]?.Name !== 'minecraft:air') additions += 1;
}
assert.equal(additions, 8);
