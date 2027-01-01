import assert from 'node:assert/strict';
import { gunzipSync } from 'node:zlib';

type Value = number | string | Value[] | Compound;
type Compound = { [name: string]: Value };

const [END, INT, STRING, LIST, COMPOUND] = [0, 3, 8, 9, 10];
const JIGSAW_FIELDS = ['id', 'name', 'target', 'pool', 'final_state', 'joint'];

const compound = (value: Value | undefined): Compound => {
  assert.ok(typeof value === 'object' && !Array.isArray(value), 'NBT compound expected');
  return value;
};

const fields = (value: Value, required: readonly string[], optional?: string): Compound => {
  const record = compound(value);
  for (const name of required) assert.ok(name in record, `NBT field missing: ${name}`);
  for (const name of Object.keys(record))
    assert.ok(required.includes(name) || name === optional, `NBT field unexpected: ${name}`);
  return record;
};

const strings = (value: Value): Record<string, string> => {
  const record = compound(value);
  for (const text of Object.values(record)) assert.ok(typeof text === 'string', 'NBT string');
  return record as Record<string, string>;
};

const list = (value: Value | undefined): Value[] => {
  assert.ok(Array.isArray(value), 'NBT list expected');
  return value;
};

const vector = (value: Value | undefined): number[] => {
  const items = list(value);
  assert.ok(items.length === 3 && items.every((n) => typeof n === 'number'), 'NBT vector');
  return items as number[];
};

const parse = (raw: Buffer): Value => {
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let end = 0;
  const take = (length: number): number => {
    assert.ok(length <= raw.length - end, 'NBT payload truncated');
    end += length;
    return end - length;
  };
  const byte = () => raw.readUInt8(take(1));
  const int = () => raw.readInt32BE(take(4));
  const string = () => {
    const length = raw.readUInt16BE(take(2));
    return text.decode(raw.subarray(take(length), end));
  };
  const value = (tag: number): Value => {
    if (tag === INT) return int();
    if (tag === STRING) return string();
    if (tag === LIST) {
      const [item, count] = [byte(), int()];
      assert.ok(count >= 0 && count <= raw.length - end, 'NBT list length');
      assert.equal(item === END, count === 0, 'NBT list type');
      return Array.from({ length: count }, () => value(item));
    }
    assert.equal(tag, COMPOUND, 'NBT tag');
    const record: Compound = Object.create(null);
    for (let next = byte(); next !== END; next = byte()) {
      const name = string();
      assert.ok(!(name in record), `NBT field repeated: ${name}`);
      record[name] = value(next);
    }
    return record;
  };
  const tag = byte();
  assert.equal(string(), '', 'NBT root name');
  const root = value(tag);
  assert.equal(end, raw.length, 'NBT trailing bytes');
  return root;
};

/** Reads the emitted structure subset from a file, without any help from its writer. */
export const readStructureNbt = (file: Buffer) => {
  const raw = gunzipSync(file, { maxOutputLength: 2 ** 27 });
  assert.equal(file.readUInt32LE(file.length - 4), raw.length, 'gzip size');
  const root = fields(parse(raw), ['DataVersion', 'size', 'palette', 'blocks', 'entities']);
  const size = vector(root.size);
  assert.deepEqual(root.entities, [], 'NBT entities');
  const palette = list(root.palette).map((item) => {
    const { Name, Properties } = fields(item, ['Name'], 'Properties');
    assert.ok(typeof Name === 'string' && Name, 'NBT palette name');
    return { Name, Properties: strings(Properties ?? {}) };
  });
  const seen = new Set<string>();
  const blocks = list(root.blocks).map((item) => {
    const { pos: at, state, nbt } = fields(item, ['pos', 'state'], 'nbt');
    const pos = vector(at);
    assert.ok(
      pos.every((n, axis) => n >= 0 && n < size[axis]!),
      `NBT position ${pos}`,
    );
    assert.ok(!seen.has(pos.join()), `NBT position repeated: ${pos}`);
    seen.add(pos.join());
    assert.ok(typeof state === 'number' && palette[state], `NBT palette reference ${state}`);
    if (nbt !== undefined) strings(fields(nbt, JIGSAW_FIELDS));
    return { pos, state };
  });
  return { dataVersion: root.DataVersion, size, palette, blocks };
};
