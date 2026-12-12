import assert from 'node:assert/strict';
import { publishReadonly } from '../../src/readonlyBuffer';
import { gzipSync } from 'node:zlib';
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

// Measure the high-water mark of arrays grown during synchronous encoding.
// Heap samples depend on GC timing and include the required wire buffers.
const checkedEncode = (
  maxEntries: number,
  digest: string,
  ...args: Parameters<typeof encodeStructureNbt>
): Uint8Array => {
  const push = Array.prototype.push;
  let peak = 0;
  try {
    Array.prototype.push = function (this: unknown[], ...values: unknown[]): number {
      const length = push.apply(this, values);
      peak = Math.max(peak, length);
      return length;
    };
    const bytes = encodeStructureNbt(...args);
    assert.ok(peak <= maxEntries, `encoder grew an array to ${peak} entries`);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), digest);
    return bytes;
  } finally {
    Array.prototype.push = push;
  }
};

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
  const nbt = checkedEncode(9, wireDigests[shape], grid);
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
const maximumNbt = decodeStructureNbt(
  checkedEncode(5, '6cd951195451385b148c1530023d8b0cafb950fd429507cc85b358f9dca08399', maximumGrid),
);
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

const customPath = 'custom_nbt.ashfox';
const blockName = 'minecraft:stone';
const asciiLimit = 'a'.repeat(65535);
const customUnit = parseStructureSource(
  `ashfox 1
structure custom_nbt {
  size = (2b, 1b, 1b);
  palette { reed = "${blockName}[weave=braided]"; }
  set { at = (0b, 0b, 0b); block = reed; }
}`,
  customPath,
);
const { grid: customGrid } = evaluateStructure(
  customPath,
  new Map([[customPath, customUnit]]),
  (_from, spec) => spec,
);
const customNbt = decodeStructureNbt(encodeStructureNbt(customGrid));
assert.deepEqual(customNbt.palette[customNbt.blocks[0]!.state], {
  Name: blockName,
  Properties: { weave: 'braided' },
});

// Exercise UTF-8 directly at the encoder boundary beyond the ASCII source grammar.
const encodeProperty = (key: string, value: string) =>
  encodeStructureNbt({
    ...customGrid,
    states: ['minecraft:air', `marsh:reed_tile[${key}=${value}]`],
  });
for (const limit of [asciiLimit, '界'.repeat(21845)]) {
  assert.equal(Buffer.byteLength(limit), 65535);
  const decoded = decodeStructureNbt(encodeProperty(limit, limit));
  assert.deepEqual(decoded.palette[1], {
    Name: 'marsh:reed_tile',
    Properties: { [limit]: limit },
  });
  assert.throws(() => encodeProperty(limit + 'a', 'x'), /NBT string exceeds 65535 UTF-8 bytes/);
  assert.throws(() => encodeProperty('weave', limit + 'a'), /NBT string exceeds 65535 UTF-8 bytes/);
}

// Build independent stored envelopes so corrupt payloads reach the NBT reader.
const int = (n: number) => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const str = (value: string) => [0, value.length, ...Buffer.from(value)];
const field = (tag: number, name: string, ...value: number[]) => [tag, ...str(name), ...value];
const list = (name: string, tag: number, count: number, ...payload: number[]) =>
  field(9, name, tag, ...int(count), ...payload);
const vector = (name: string, ...values: number[]) =>
  list(name, 3, values.length, ...values.flatMap(int));
const envelope = (raw: number[]) => gzipSync(Uint8Array.from(raw), { level: 0 });
const root = (...fields: number[][]) => envelope(field(10, '', ...fields.flat(), 0));
const version = field(3, 'DataVersion', ...int(3955));
const size = vector('size', 2, 1, 1);
const palette = list('palette', 10, 1, ...field(8, 'Name', ...str('minecraft:air')), 0);
const blocks = (x: number, state: number) =>
  list('blocks', 10, 1, ...vector('pos', x, 0, 0), ...field(3, 'state', ...int(state)), 0);
const valid = root(version, size, palette, blocks(1, 0), list('entities', 0, 0));
assert.deepEqual(decodeStructureNbt(valid).blocks, [{ pos: [1, 0, 0], state: 0 }]);
const emptyBlocks = list('blocks', 10, 0);
const withProperties = list(
  'palette',
  10,
  1,
  ...field(8, 'Name', ...str('minecraft:oak_log')),
  ...field(10, 'Properties', ...field(8, 'axis', ...str('x')), 0),
  0,
);
const empty = decodeStructureNbt(root(emptyBlocks, withProperties, size, version));
assert.deepEqual(empty.palette, [{ Name: 'minecraft:oak_log', Properties: { axis: 'x' } }]);
assert.deepEqual(empty.blocks, []);
const badCrc = valid.slice().map((byte, i) => (i === valid.length - 8 ? byte ^ 1 : byte));
const repeated = [...vector('pos', 0, 0, 0), ...field(3, 'state', ...int(0)), 0];
const pair = list('blocks', 10, 2, ...repeated, ...repeated);
const one = vector('size', 1, 1, 1);
const outside = [...vector('pos', 2, 0, 0), ...field(3, 'state', ...int(0)), 0];
const invalidFirst = list('blocks', 10, 2, ...outside, ...repeated);
const assertEarlyFailure = (bytes: Uint8Array, reason: RegExp) => {
  const push = Array.prototype.push;
  let materialized = 0;
  try {
    Array.prototype.push = function (...items: unknown[]) {
      for (const item of items)
        if (item && typeof item === 'object' && 'pos' in item && 'state' in item) materialized++;
      return push.apply(this, items);
    };
    assert.throws(() => decodeStructureNbt(bytes), reason);
  } finally {
    Array.prototype.push = push;
  }
  assert.equal(materialized, 0);
};
for (const reversed of [false, true]) {
  const wire = (dimensions: number[], records: number[]) =>
    root(version, palette, ...(reversed ? [records, dimensions] : [dimensions, records]));
  assertEarlyFailure(wire(one, pair), /grid size/);
  assertEarlyFailure(wire(size, invalidFirst), /block position/);
  assert.deepEqual(decodeStructureNbt(wire(size, blocks(1, 0))).blocks, [
    { pos: [1, 0, 0], state: 0 },
  ]);
}
const deep = Array.from({ length: 1024 }, () => field(10, 'nested')).flat();
for (const malformed of [
  root(),
  badCrc,
  envelope(field(10, '', ...field(3, 'DataVersion', 0, 1))),
  envelope([...field(10, '', ...version, ...size, ...palette, ...emptyBlocks, 0), 1]),
  root(version, size, palette, list('blocks', 10, 2, ...repeated, ...repeated)),
  root(
    version,
    size,
    palette,
    list('blocks', 10, 1, ...vector('pos', 0, 0, 0), ...field(8, 'state', ...str('invalid')), 0),
  ),
  root(
    version,
    size,
    list(
      'palette',
      10,
      1,
      ...field(8, 'Name', ...str('a')),
      ...field(10, 'Properties', ...field(3, 'axis', ...int(1)), 0),
      0,
    ),
    emptyBlocks,
  ),
  root(size, palette, blocks(1, 0)),
  root(version, size, palette),
  root(version, size, blocks(1, 0)),
  root(version, version, size, palette, blocks(1, 0)),
  root(field(8, 'DataVersion', ...str('1')), size, palette, blocks(1, 0)),
  root(version, vector('size', 1, 1), palette, blocks(1, 0)),
  root(version, vector('size', 0, 1, 1), palette, blocks(1, 0)),
  root(version, vector('size', 97, 1, 1), palette, blocks(1, 0)),
  root(version, vector('size', 64, 33, 64), palette, blocks(1, 0)),
  root(version, size, list('palette', 10, 1, 0), blocks(1, 0)),
  root(version, size, palette, list('blocks', 10, -1)),
  root(version, size, palette, list('blocks', 10, 0x7fffffff)),
  root(version, size, palette, list('blocks', 10, 1, 9, 0, 3)),
  root(version, size, palette, list('blocks', 3, 0)),
  root(version, size, palette, blocks(-1, 0)),
  root(version, size, palette, blocks(2, 0)),
  root(version, size, palette, blocks(1, -1)),
  root(version, size, palette, blocks(1, 1)),
  root(version, size, palette, blocks(1, 0), [...deep, ...Array(1024).fill(0)]),
  envelope([10, 0, 0, 3, 0, 1, 65, 0]),
  envelope([10, 0, 0, 8, 255, 255]),
  envelope([10, 0, 0]),
  envelope([3, 0, 0, 0, 0, 0, 1]),
  valid.subarray(0, valid.length - 1),
])
  assert.throws(() => decodeStructureNbt(malformed), /Invalid structure NBT/);

const fullSize = [64, 32, 64] as const;
const volume = computeValidatedStructureVolume(fullSize);
assert.ok(volume);
const fullGrid = {
  ...maximumGrid,
  size: fullSize,
  interiors: [],
  voxels: publishReadonly(new Int32Array(volume)),
};
const full = decodeStructureNbt(
  checkedEncode(0, '64c33f30cdfa3ff7f72f5ce0620163f963e8476564bf403d0603eaa246fce03d', fullGrid),
);
assert.deepEqual(full.size, fullSize);
assert.equal(full.blocks.length, volume);
assert.deepEqual(full.blocks.at(-1)?.pos, [63, 31, 63]);

const untouched = {
  ...fullGrid,
  voxels: publishReadonly(new Int32Array(volume).fill(-1)),
};
assert.deepEqual(
  decodeStructureNbt(
    checkedEncode(0, '0bcfd37a89753cdb72fc5763ce8c965c72ebacfcd9ed09b3811a9b76ff036a40', untouched),
  ).blocks,
  [],
);

// Reverse declaration order and collide with two interior slabs. The hook
// suppresses the west jigsaw entirely, including its palette entry.
const socket = (id: string, x: number, normal: 'east' | 'west') => ({
  id,
  schema: 'std.road',
  position: [x, 1, 3] as const,
  normal,
});
const mixed = {
  ...maximumGrid,
  sockets: [socket('covered', 4, 'west'), socket('visible', 3, 'east')],
};
const anchor = (x: number, mcBlock: string) => ({
  id: String(x),
  schema: 'std.road',
  position: [x, 1, 3] as const,
  normal: [1, 0, 0] as const,
  rotation: [0, 0, 0] as const,
  space: '3d' as const,
  props: {},
  mcBlock,
});
const overrides = decodeStructureNbt(
  checkedEncode(7, '9eeaffa67dde3182e0956f51c80aa3a349785897857ef09a541a9e35ecb0b7e0', mixed, {
    schemaVersion: 1,
    assetId: 'maximum_sparse_room',
    schemas: [],
    volumes: [],
    cues: [],
    meta: [],
    zones: [],
    anchors: [
      anchor(96, 'minecraft:dirt'),
      anchor(4, 'minecraft:stone'),
      anchor(4.5, 'minecraft:gold_block'),
    ],
  }),
);
const first = (96 + 3) * 96 + 3;
const visible = overrides.blocks[first]!;
assert.ok('nbt' in visible);
assert.deepEqual(visible.nbt, {
  id: 'minecraft:jigsaw',
  name: 'ashfox:visible',
  target: 'minecraft:empty',
  pool: 'minecraft:empty',
  final_state: 'minecraft:air',
  joint: 'rollable',
});
assert.ok(!('nbt' in overrides.blocks[first + 1]!));
assert.equal(overrides.palette[overrides.blocks[first + 1]!.state]?.Name, 'minecraft:gold_block');
assert.equal(overrides.palette[overrides.blocks[first + 96]!.state]?.Name, 'minecraft:oak_slab');
