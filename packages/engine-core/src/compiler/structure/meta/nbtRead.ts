import { crc32, decodeUtf8 } from '@ashfox/internal-contracts';
import {
  computeValidatedStructureVolume,
  MAX_STRUCTURE_VOLUME,
  type IntVec3,
} from '../../../project/structure/contract';
import type { DecodedStructureNbt } from '../contract';
import { packVoxelKey } from '../tiles/voxelKey';
import { TAG_END, TAG_INT, TAG_STRING, TAG_LIST, TAG_COMPOUND } from './nbtTags';
function requireNbt(condition: unknown, detail: string): asserts condition {
  if (!condition) throw new Error(`Invalid structure NBT: ${detail}`);
}

const gunzipStored = (gz: Uint8Array): Uint8Array => {
  const end = gz.length - 8;
  requireNbt(
    end >= 15 && gz[0] === 31 && gz[1] === 139 && gz[2] === 8 && gz[3] === 0,
    'gzip header',
  );
  const view = new DataView(gz.buffer, gz.byteOffset, gz.byteLength);
  const size = view.getUint32(end + 4, true);
  requireNbt(size <= end - 15, 'gzip size');
  const out = new Uint8Array(size);
  let offset = 10;
  let cursor = 0;
  while (true) {
    requireNbt(offset + 5 <= end, 'truncated stored block');
    const flags = gz[offset]!;
    const len = view.getUint16(offset + 1, true);
    requireNbt(
      (flags & 6) === 0 && view.getUint16(offset + 3, true) === (len ^ 65535),
      'stored block header',
    );
    offset += 5;
    requireNbt(offset + len <= end && cursor + len <= size, 'stored block length');
    out.set(gz.subarray(offset, offset + len), cursor);
    cursor += len;
    offset += len;
    if (flags & 1) break;
  }
  requireNbt(
    offset === end && cursor === size && crc32(out) === view.getUint32(end, true),
    'gzip trailer',
  );
  return out;
};

type PaletteEntry = DecodedStructureNbt['palette'][number];
type Block = DecodedStructureNbt['blocks'][number];
type BlockList = Block[] | ((size: IntVec3) => Block[]);
const resolveBlocks = (records: BlockList, size: IntVec3, states: number): Block[] => {
  const blocks = typeof records === 'function' ? records(size) : records;
  for (const { state } of blocks) requireNbt(state >= 0 && state < states, 'palette index');
  return blocks;
};

// Only the fixed compound paths emitted above are readable. No input tag
// dispatches recursively, even inside block nbt or palette properties.
class NbtReader {
  private readonly view: DataView;
  private pos = 0;

  constructor(private readonly buf: Uint8Array) {
    this.view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  }

  private take(length: number): number {
    const start = this.pos;
    requireNbt(length <= this.buf.length - start, 'truncated payload');
    this.pos += length;
    return start;
  }

  private u8(): number {
    return this.view.getUint8(this.take(1));
  }

  private i32(): number {
    return this.view.getInt32(this.take(4), false);
  }

  private str(): string {
    const len = this.view.getUint16(this.take(2), false);
    const start = this.take(len);
    return decodeUtf8(this.buf.subarray(start, this.pos));
  }

  private compound(read: (name: string, tag: number) => void): void {
    const seen = new Set<string>();
    for (let tag = this.u8(); tag !== TAG_END; tag = this.u8()) {
      const name = this.str();
      requireNbt(!seen.has(name), 'duplicate field');
      seen.add(name);
      read(name, tag);
    }
  }

  private strings(): Record<string, string> {
    const values: Record<string, string> = {};
    this.compound((name, tag) => {
      requireNbt(tag === TAG_STRING, 'expected string');
      Object.defineProperty(values, name, { value: this.str(), enumerable: true });
    });
    return values;
  }

  private vector(): IntVec3 {
    requireNbt(this.u8() === TAG_INT && this.i32() === 3, 'expected three integers');
    return [this.i32(), this.i32(), this.i32()];
  }

  private paletteEntry(): PaletteEntry {
    let Name: string | undefined;
    let Properties: Record<string, string> | undefined;
    this.compound((name, tag) => {
      if (name === 'Name' && tag === TAG_STRING) Name = this.str();
      else if (name === 'Properties' && tag === TAG_COMPOUND) Properties = this.strings();
      else requireNbt(false, 'palette field');
    });
    requireNbt(Name, 'missing palette name');
    return Properties ? { Name, Properties } : { Name };
  }

  private block(): Block {
    let pos: IntVec3 | undefined;
    let state: number | undefined;
    let nbt: Record<string, string> | undefined;
    this.compound((name, tag) => {
      if (name === 'pos' && tag === TAG_LIST) pos = this.vector();
      else if (name === 'state' && tag === TAG_INT) state = this.i32();
      else if (name === 'nbt' && tag === TAG_COMPOUND) nbt = this.strings();
      else requireNbt(false, 'block field');
    });
    requireNbt(pos && state !== undefined, 'incomplete block');
    return { pos, state, ...(nbt && { nbt }) };
  }

  private count(minimumBytes: number): number {
    requireNbt(this.u8() === TAG_COMPOUND, 'expected compound list');
    const count = this.i32();
    requireNbt(
      count >= 0 &&
        count <= MAX_STRUCTURE_VOLUME &&
        count * minimumBytes <= this.buf.length - this.pos,
      'list length',
    );
    return count;
  }

  // When size follows blocks, walk only the wire framing. Decode from the saved
  // offset once the volume is known, without building vectors or block records here.
  private skipString(): void {
    this.take(this.view.getUint16(this.take(2), false));
  }

  private skipBlock(): void {
    for (let tag = this.u8(); tag !== TAG_END; tag = this.u8()) {
      this.skipString();
      if (tag === TAG_INT) this.take(4);
      else if (tag === TAG_LIST) {
        requireNbt(this.u8() === TAG_INT && this.i32() === 3, 'expected three integers');
        this.take(12);
      } else if (tag === TAG_COMPOUND) this.skipProperties();
      else requireNbt(false, 'block field');
    }
  }

  private skipProperties(): void {
    for (let tag = this.u8(); tag !== TAG_END; tag = this.u8()) {
      requireNbt(tag === TAG_STRING, 'expected string');
      this.skipString();
      this.skipString();
    }
  }

  private readBlocks(size: IntVec3, count: number): Block[] {
    const volume = computeValidatedStructureVolume(size);
    requireNbt(volume !== null && count <= volume, 'grid size');
    const [w, h, d] = size;
    const seen = new Set<number>();
    const blocks: Block[] = [];
    for (let i = 0; i < count; i++) {
      const block = this.block();
      const [x, y, z] = block.pos;
      requireNbt(x >= 0 && x < w && y >= 0 && y < h && z >= 0 && z < d, 'block position');
      const key = packVoxelKey(x, y, z);
      requireNbt(!seen.has(key), 'duplicate position');
      seen.add(key);
      blocks.push(block);
    }
    return blocks;
  }

  private blockList(): BlockList {
    const count = this.count(36);
    if (this.size) return this.readBlocks(this.size, count);
    const offset = this.pos;
    for (let i = 0; i < count; i++) this.skipBlock();
    return (size) => {
      this.pos = offset;
      return this.readBlocks(size, count);
    };
  }

  private size: IntVec3 | undefined;
  private dimensions(): IntVec3 {
    requireNbt(this.size, 'missing root fields');
    return this.size;
  }

  read(): DecodedStructureNbt {
    requireNbt(this.u8() === TAG_COMPOUND, 'root tag');
    this.str();
    let dataVersion: number | undefined;
    let palette: PaletteEntry[] | undefined;
    let records: BlockList | undefined;
    this.compound((name, tag) => {
      if (name === 'DataVersion' && tag === TAG_INT) dataVersion = this.i32();
      else if (name === 'size' && tag === TAG_LIST) this.size = this.vector();
      // Minimum wire sizes include the named fields and compound terminator.
      else if (name === 'palette' && tag === TAG_LIST)
        palette = Array.from({ length: this.count(11) }, () => this.paletteEntry());
      else if (name === 'blocks' && tag === TAG_LIST) {
        records = this.blockList();
      } else if (name === 'entities' && tag === TAG_LIST)
        requireNbt(this.u8() === TAG_END && this.i32() === 0, 'entities');
      else requireNbt(false, 'root field');
    });
    requireNbt(this.pos === this.buf.length, 'trailing bytes');
    requireNbt(dataVersion !== undefined && records && palette?.length, 'missing root fields');
    const size = this.dimensions();
    const blocks = resolveBlocks(records, size, palette.length);
    return { dataVersion, size, palette, blocks };
  }
}

export const decodeStructureNbt = (bytes: Uint8Array): DecodedStructureNbt =>
  new NbtReader(gunzipStored(bytes)).read();
