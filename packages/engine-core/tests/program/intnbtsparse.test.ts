import { compileFurnishedRoom } from '../support/camera';
import { loadStdLibsCached } from '../support/stdlibs';
import { cell } from '../support/blocks';
import { testStructureCatalog } from '../support/look';
import assert from 'node:assert/strict';
import { publishReadonly } from '../../src/readonlyBuffer';
import { createHash } from 'node:crypto';
import { evaluateStructure } from '../../src/compiler/structure/compile';
import { decodeStructureNbt, exportStructureNbt } from '../../src/export/minecraft/nbt';
import { computeValidatedStructureVolume } from '../../src/project/structure/contract';
import { parseStructureSource } from '../../src/index';

// Measure the high-water mark of arrays grown during synchronous encoding.
// Heap samples depend on GC timing and include the required wire buffers.
const checkedEncode = (
  maxEntries: number,
  digest: string,
  grid: Parameters<typeof exportStructureNbt>[0]['grid'],
  gridHooks?: Parameters<typeof exportStructureNbt>[0]['gridHooks'],
): Uint8Array => {
  const push = Array.prototype.push;
  let peak = 0;
  try {
    Array.prototype.push = function (this: unknown[], ...values: unknown[]): number {
      const length = push.apply(this, values);
      peak = Math.max(peak, length);
      return length;
    };
    const bytes = exportStructureNbt({
      blocks: testStructureCatalog.blocks,
      grid,
      gridHooks,
    });
    assert.ok(peak <= maxEntries, `encoder grew an array to ${peak} entries`);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), digest);
    return bytes;
  } finally {
    Array.prototype.push = push;
  }
};

// Axis limit and exact volume limit through the public structure compile + NBT export path:
// shell/clearance evidence stays intact while neither a large empty room nor a sparse
// four-cell platform retains dense records.
const compileMaxVolumeRoom = (
  size: readonly [number, number, number],
  volumes: string,
  tag: string,
) => {
  const [w, h, d] = size;
  const path = `max_sparse_${w}x${h}x${d}_${tag}.ashfox`;
  const unit = parseStructureSource(
    `ashfox 1
structure max_sparse_${tag} {
  size = (${w}b, ${h}b, ${d}b);
  palette {
    oak = oak_planks;
    stone = stone_bricks;
    door = oak_door(facing = north, half = lower, hinge = left, open = false);
  }
  floor f {
    at = 0b; height = ${h - 1}b;
    room hall {
      from = (0b, 0b); size = (${w}b, ${d}b); kind = living;
      floor = oak; wall = stone; ceiling = oak;
      interior {
        dna { arch = rustic; }
        ${volumes}
      }
    }
    facade hall.north { door { at = 0b; size = (1b, 2b); block = door; } }
  }
}`,
    path,
  );
  return evaluateStructure(testStructureCatalog, path, new Map([[path, unit]]), (_f, spec) => spec)
    .grid;
};

for (const size of [
  [96, 14, 96],
  [64, 32, 64],
] as const) {
  const [w, h, d] = size;
  const vol = w * h * d;
  assert.equal(computeValidatedStructureVolume(size), vol);

  const emptyGrid = compileMaxVolumeRoom(size, '', 'empty');
  const empty = emptyGrid.interiors?.[0]?.nbt_lowering;
  assert.ok(empty, `missing empty interior lowering for ${size.join('x')}`);
  assert.deepEqual(empty.size, size);
  assert.equal(
    empty.blocks.filter((b) => b.state !== 'minecraft:lantern[hanging=true]').length,
    0,
    'empty room retains no dense shell or slab records',
  );
  assert.ok(empty.blocks.length <= 4, 'empty room retains only sparse default wall lights');
  assert.equal(empty.clearance.min_headroom_b, h - 2);
  assert.equal(empty.clearance.blocked_opening_count, 0);
  assert.equal(empty.clearance.passed, true);
  assert.ok(
    empty.palette.includes('minecraft:oak_door[facing=north,half=lower,hinge=left,open=false]'),
  );
  assert.ok(empty.palette.includes('minecraft:white_terracotta'));
  const emptyDecoded = decodeStructureNbt(
    exportStructureNbt({
      blocks: testStructureCatalog.blocks,
      grid: emptyGrid,
      gridHooks: undefined,
    }),
  );
  assert.deepEqual(emptyDecoded.size, size);
  assert.equal(emptyDecoded.blocks.length, vol);

  const sparseGrid = compileMaxVolumeRoom(
    size,
    `platform stage { from = (3, 3); size = (2, 2); height = 0.25b; }
     platform blocked { from = (1, 1); size = (1, 1); height = 0.25b; }
     sunken pit { from = (6, 3); size = (2, 2); height = -0.25b; }
     alcove hearth { kind = fireplace; wall = north; at = 5; size = (2, 2); }`,
    'sparse',
  );
  const sparse = sparseGrid.interiors?.[0]?.nbt_lowering;
  assert.ok(sparse, `missing sparse interior lowering for ${size.join('x')}`);
  const slabs = sparse.blocks.filter((b) => b.state === 'minecraft:oak_slab[type=bottom]');
  assert.deepEqual(slabs, [
    { pos: [3, 1, 3], state: 'minecraft:oak_slab[type=bottom]' },
    { pos: [4, 1, 3], state: 'minecraft:oak_slab[type=bottom]' },
    { pos: [3, 1, 4], state: 'minecraft:oak_slab[type=bottom]' },
    { pos: [4, 1, 4], state: 'minecraft:oak_slab[type=bottom]' },
  ]);
  assert.equal(sparse.blocks.length, slabs.length + empty.blocks.length);
  assert.ok(sparse.palette.includes('minecraft:campfire'));
  assert.equal(sparse.clearance.min_headroom_b, h - 2);
  assert.equal(sparse.clearance.blocked_opening_count, 0);
  assert.equal(sparse.clearance.passed, true);

  const sparseDecoded = decodeStructureNbt(
    exportStructureNbt({
      blocks: testStructureCatalog.blocks,
      grid: sparseGrid,
      gridHooks: undefined,
    }),
  );
  assert.deepEqual(sparseDecoded.size, size);
  assert.equal(sparseDecoded.blocks.length, vol);
  const cellNameAt = (x: number, y: number, z: number) => {
    const entry = sparseDecoded.blocks[(y * d + z) * w + x];
    return entry ? sparseDecoded.palette[entry.state]?.Name : undefined;
  };
  for (const [x, y, z] of [
    [3, 1, 3],
    [4, 1, 3],
    [3, 1, 4],
    [4, 1, 4],
  ] as const) {
    assert.equal(cellNameAt(x, y, z), 'minecraft:oak_slab');
  }
  assert.equal(cellNameAt(1, 1, 1), 'minecraft:air', 'door clearance must suppress blocked slab');
  let sparseAdditions = 0;
  for (const {
    pos: [x, y, z],
    state,
  } of sparseDecoded.blocks) {
    if (
      sparseGrid.voxels[(y * d + z) * w + x] === 0 &&
      sparseDecoded.palette[state]?.Name !== 'minecraft:air'
    )
      sparseAdditions += 1;
  }
  assert.equal(sparseAdditions, sparse.blocks.length);
}

const fixture = (shape: 'rect' | 'octagon'): string => `ashfox 1
structure sparse_nbt { import "std/asset/furniture/pendant" as hanging;
  size = (28b, 10b, 18b);
  palette {
    oak = oak_planks;
    stone = stone_bricks;
    door = oak_door(facing = north, half = lower, hinge = left, open = false);
  }
  floor f {
    at = 1b; height = 6b;
    room hall {
      from = (2b, 2b); size = (13b, 13b); kind = living; shape = ${shape};
      floor = oak; wall = stone; ceiling = oak;
      interior {
        dna { arch = rustic; }
        platform stage { from = (6, 6); size = (2, 2); height = 0.25b; }
        place lamp { asset = hanging; }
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
    facade hall.south { door { at = center; size = (1b, 2b); block = door; } }
  }
  set { at = (6b, 2b, 6b); block = stone; }
}`;

// Captured from the dense lowering on main before changing its storage.
const wireDigests = {
  rect: '8b5bd26121bd177fb04544e00813f35bbda8852f51a6f1b2dd271066dbec3618',
  octagon: 'ed4bd1b91b1a1e0b805ec443a100a48dea56a7aa819d0fc94b0c7f4cdaaa4722',
};

for (const shape of ['rect', 'octagon'] as const) {
  const libs = new Map(loadStdLibsCached());
  const key = 'std/asset/furniture/pendant';
  libs.set(
    key,
    libs
      .get(key)!
      .replace('8u, 2u); surface = skin.worn_steel1', '14u, 2u); surface = skin.worn_steel1'),
  );
  const { grid } = compileFurnishedRoom('sparse_nbt', fixture(shape), libs);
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
  palette { oak = oak_planks; stone = stone_bricks; }
  floor f {
    at = 0b; height = 13b;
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
  testStructureCatalog,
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
  palette { reed = stone(weave = braided); }
  set { at = (0b, 0b, 0b); block = reed; }
}`,
  customPath,
);
const customBlocks = new Map(testStructureCatalog.blocks);
const stone = customBlocks.get('stone')!;
customBlocks.set('stone', { ...stone, value: { ...stone.value, keys: ['weave'] } });
const { grid: customGrid } = evaluateStructure(
  { ...testStructureCatalog, blocks: customBlocks },
  customPath,
  new Map([[customPath, customUnit]]),
  (_from, spec) => spec,
);
const customNbt = decodeStructureNbt(
  exportStructureNbt({
    blocks: customBlocks,
    grid: customGrid,
    gridHooks: undefined,
  }),
);
assert.deepEqual(customNbt.palette[customNbt.blocks[0]!.state], {
  Name: blockName,
  Properties: { weave: 'braided' },
});

// Exercise UTF-8 directly at the encoder boundary beyond the ASCII source grammar.
customBlocks.set('stone', { ...stone, value: { ...stone.value, minecraft: 'marsh:reed_tile' } });
const encodeProperty = (key: string, value: string) =>
  exportStructureNbt({
    blocks: customBlocks,
    gridHooks: undefined,
    grid: {
      ...customGrid,
      states: ['minecraft:air', `minecraft:stone[${key}=${value}]`].map(cell),
    },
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
