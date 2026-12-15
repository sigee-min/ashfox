import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { decodeStructureNbt } from '../../src/compiler/structure/meta/nbtRead';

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

// Prepend an empty, non-final stored block. The payload and trailer are unchanged.
const multi = Buffer.concat([
  valid.subarray(0, 10),
  Buffer.from([0, 0, 0, 255, 255]),
  valid.subarray(10),
]);
assert.deepEqual(decodeStructureNbt(multi), decodeStructureNbt(valid));
for (const [bytes, offset, mask, reason] of [
  [valid, 2, 1, /gzip header/],
  [valid, 3, 1, /gzip header/],
  [multi, 10, 1, /gzip trailer/], // Premature final marker
  [valid, 10, 1, /truncated stored block/], // Missing final marker
  [valid, 10, 2, /stored block header/], // Unsupported block type
  [multi, 18, 1, /stored block header/], // Second block NLEN no longer complements LEN
  [valid, 15, 1, /gzip trailer/], // Invalid root tag must fail CRC before parsing
  [valid, valid.length - 8, 1, /gzip trailer/],
  [valid, valid.length - 1, 1, /gzip size/],
] as const) {
  const corrupt = Buffer.from(bytes);
  corrupt[offset] = corrupt[offset]! ^ mask;
  assertEarlyFailure(corrupt, reason);
}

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

console.log('structure NBT reader tests ok');
