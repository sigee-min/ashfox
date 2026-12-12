import { compareText, crc32, decodeUtf8, encodeUtf8 } from '@ashfox/internal-contracts';
import type { HooksDocument } from '../../../hooks/contract';
import {
  computeValidatedStructureVolume,
  MAX_STRUCTURE_VOLUME,
  type IntVec2,
  type IntVec3,
} from '../../../project/structure/contract';
import {
  formatBlockState,
  parseBlockState,
  type ParsedBlockState,
} from '../../../project/structure/state';
import type { DecodedStructureNbt, StructureGrid } from '../contract';
import { collectJigsawEntities, type JigsawBlockEntity } from '../ops/jigsaw';
import { javaTreeBlockName } from '../tiles/treeBlocks';
import { packVoxelKey } from '../tiles/voxelKey';

const TAG_END = 0;
const TAG_INT = 3;
const TAG_STRING = 8;
const TAG_LIST = 9;
const TAG_COMPOUND = 10;
const MAX_STRING_BYTES = 0xffff;

class NbtWriter {
  private buf = new Uint8Array(4096);
  private view = new DataView(this.buf.buffer);
  private pos = 0;

  private ensure(extra: number): void {
    if (this.pos + extra <= this.buf.length) return;
    let nextCap = this.buf.length * 2;
    while (nextCap < this.pos + extra) nextCap *= 2;
    const next = new Uint8Array(nextCap);
    next.set(this.buf.subarray(0, this.pos));
    this.buf = next;
    this.view = new DataView(this.buf.buffer);
  }

  byte(value: number): void {
    this.ensure(1);
    this.buf[this.pos++] = value & 0xff;
  }

  int(value: number): void {
    this.ensure(4);
    this.view.setInt32(this.pos, value, false);
    this.pos += 4;
  }

  str(value: string): void {
    const bytes = encodeUtf8(value);
    if (bytes.length > MAX_STRING_BYTES) {
      throw new RangeError(`NBT string exceeds ${MAX_STRING_BYTES} UTF-8 bytes`);
    }
    this.ensure(2 + bytes.length);
    this.view.setUint16(this.pos, bytes.length, false);
    this.pos += 2;
    this.buf.set(bytes, this.pos);
    this.pos += bytes.length;
  }

  named(tag: number, name: string): void {
    this.byte(tag);
    this.str(name);
  }

  listHeader(elemTag: number, count: number): void {
    this.byte(elemTag);
    this.int(count);
  }

  bytes(): Uint8Array {
    return this.buf.subarray(0, this.pos);
  }
}

const wrapGzipStored = (raw: Uint8Array): Uint8Array => {
  const blockCount = Math.max(1, Math.ceil(raw.length / 65535));
  const out = new Uint8Array(10 + blockCount * 5 + raw.length + 8);
  const view = new DataView(out.buffer);
  out.set([0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x03], 0);
  let cursor = 10;
  let offset = 0;
  for (let b = 0; b < blockCount; b += 1) {
    const len = Math.min(65535, raw.length - offset);
    out[cursor++] = b === blockCount - 1 ? 0x01 : 0x00;
    view.setUint16(cursor, len, true);
    view.setUint16(cursor + 2, ~len & 0xffff, true);
    cursor += 4;
    out.set(raw.subarray(offset, offset + len), cursor);
    cursor += len;
    offset += len;
  }
  view.setUint32(cursor, crc32(raw), true);
  view.setUint32(cursor + 4, raw.length >>> 0, true);
  return out;
};

const javaBlockState = (state: string): ParsedBlockState => {
  const { name, properties } = parseBlockState(state);
  return { name: javaTreeBlockName(name), properties };
};

const writePalette = (w: NbtWriter, states: readonly string[]): void => {
  w.named(TAG_LIST, 'palette');
  w.listHeader(TAG_COMPOUND, states.length);
  for (const state of states) {
    const parsed = javaBlockState(state);
    w.named(TAG_STRING, 'Name');
    w.str(parsed.name);
    const propKeys = Object.keys(parsed.properties).sort(compareText);
    if (propKeys.length > 0) {
      w.named(TAG_COMPOUND, 'Properties');
      for (const k of propKeys) {
        w.named(TAG_STRING, k);
        w.str(parsed.properties[k]!);
      }
      w.byte(TAG_END);
    }
    w.byte(TAG_END);
  }
};

const writeJigsawCompound = (w: NbtWriter, nbt: JigsawBlockEntity): void => {
  w.named(TAG_COMPOUND, 'nbt');
  const fields: readonly [string, string][] = [
    ['id', nbt.id],
    ['name', nbt.name],
    ['target', nbt.target],
    ['pool', nbt.pool],
    ['final_state', formatBlockState(javaBlockState(nbt.finalState))],
    ['joint', nbt.joint],
  ];
  for (const [k, v] of fields) {
    w.named(TAG_STRING, k);
    w.str(v);
  }
  w.byte(TAG_END);
};

interface NbtBlockEntry {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly state: number;
  readonly nbt?: JigsawBlockEntity;
}

const ensureNbtState = (
  states: string[],
  stateToIdx: Map<string, number>,
  state: string,
): number => {
  const existing = stateToIdx.get(state);
  if (existing !== undefined) return existing;
  const idx = states.length;
  states.push(state);
  stateToIdx.set(state, idx);
  return idx;
};

const collectHookMcBlocks = (
  grid: StructureGrid,
  hooks?: HooksDocument,
): ReadonlyMap<number, string> => {
  const byPos = new Map<number, string>();
  if (!hooks) return byPos;
  const [w, h, d] = grid.size;
  for (const anchor of hooks.anchors) {
    if (!anchor.mcBlock) continue;
    const x = Math.floor(anchor.position[0]);
    const y = Math.floor(anchor.position[1]);
    const z = Math.floor(anchor.position[2]);
    if (x < 0 || x >= w || y < 0 || y >= h || z < 0 || z >= d) continue;
    byPos.set(packVoxelKey(x, y, z), anchor.mcBlock);
  }
  return byPos;
};

const applyRoomNbtAdditions = (
  grid: StructureGrid,
  interior: NonNullable<StructureGrid['interiors']>[number],
  byIndex: Map<number, string>,
): void => {
  const [w, h, d] = grid.size;
  const [ox, oy, oz] = interior.input.bounds_from;
  for (const cell of interior.nbt_lowering.blocks) {
    const [lx, ly, lz] = cell.pos;
    const [wx, wy, wz] = [ox + lx, oy + ly, oz + lz];
    if (wx < 0 || wx >= w || wy < 0 || wy >= h || wz < 0 || wz >= d) continue;
    const index = (wy * d + wz) * w + wx;
    const v = grid.voxels[index]!;
    if (v <= 0 || grid.states[v] === 'minecraft:air') {
      byIndex.set(index, cell.state);
    }
  }
};

// Untouched (-1) voxels inside the lowered room previously emitted explicit air,
// unlike untouched exterior voxels. Keep that coverage as row spans, not cell records.
type RoomAirRows = readonly (readonly IntVec2[] | undefined)[];

const collectRoomAirRows = (grid: StructureGrid): RoomAirRows => {
  const [w, h, d] = grid.size;
  const rows: (IntVec2[] | undefined)[] = [];
  for (const interior of grid.interiors ?? []) {
    const [ox, oy, oz] = interior.input.bounds_from;
    const [rw, rh, rd] = interior.nbt_lowering.size;
    const span: IntVec2 = [Math.max(0, ox + 1), Math.min(w - 1, ox + rw - 2)];
    if (span[0] > span[1]) continue;
    for (let y = Math.max(0, oy + 1); y <= Math.min(h - 1, oy + rh - 2); y += 1) {
      for (let z = Math.max(0, oz + 1); z <= Math.min(d - 1, oz + rd - 2); z += 1) {
        (rows[y * d + z] ??= []).push(span);
      }
    }
  }
  return rows;
};

const hasRoomAir = (spans: readonly IntVec2[] | undefined, x: number): boolean => {
  if (!spans) return false;
  for (const [lo, hi] of spans) if (x >= lo && x <= hi) return true;
  return false;
};

const collectInteriorNbtAdditions = (grid: StructureGrid): ReadonlyMap<number, string> => {
  const byIndex = new Map<number, string>();
  for (const interior of grid.interiors ?? []) applyRoomNbtAdditions(grid, interior, byIndex);
  return byIndex;
};

const collectNbtPaletteAndBlocks = (
  grid: StructureGrid,
  hooks?: HooksDocument,
): { readonly states: readonly string[]; readonly entries: readonly NbtBlockEntry[] } => {
  const [wDim, _hDim, dDim] = grid.size;
  const states = [...grid.states];
  const stateToIdx = new Map<string, number>(states.map((s, i) => [s, i]));
  const jigsaws = collectJigsawEntities(grid);
  const mcBlocks = collectHookMcBlocks(grid, hooks);
  const interiorBlocks = collectInteriorNbtAdditions(grid);
  let roomAirRows: RoomAirRows | undefined;
  const entries: NbtBlockEntry[] = [];
  for (let i = 0; i < grid.voxels.length; i += 1) {
    const x = i % wDim;
    const row = Math.floor(i / wDim);
    const z = row % dDim;
    const y = Math.floor(row / dDim);
    const key = packVoxelKey(x, y, z);
    const jigsaw = jigsaws.get(key);
    const mcBlock = mcBlocks.get(key);
    if (mcBlock) {
      entries.push({ x, y, z, state: ensureNbtState(states, stateToIdx, mcBlock) });
      continue;
    }
    if (jigsaw) {
      entries.push({
        x,
        y,
        z,
        state: ensureNbtState(states, stateToIdx, jigsaw.stateString),
        nbt: jigsaw,
      });
      continue;
    }
    const interiorState = interiorBlocks.get(i);
    if (interiorState) {
      entries.push({ x, y, z, state: ensureNbtState(states, stateToIdx, interiorState) });
      continue;
    }
    const state = grid.voxels[i]!;
    if (state >= 0) entries.push({ x, y, z, state });
    else if (hasRoomAir((roomAirRows ??= collectRoomAirRows(grid))[row], x)) {
      entries.push({ x, y, z, state: 0 });
    }
  }
  return { states, entries };
};

export const encodeStructureNbt = (grid: StructureGrid, hooks?: HooksDocument): Uint8Array => {
  const [wDim, hDim, dDim] = grid.size;
  const { states, entries } = collectNbtPaletteAndBlocks(grid, hooks);
  const w = new NbtWriter();
  w.named(TAG_COMPOUND, '');
  w.named(TAG_INT, 'DataVersion');
  w.int(grid.dataVersion);
  w.named(TAG_LIST, 'size');
  w.listHeader(TAG_INT, 3);
  w.int(wDim);
  w.int(hDim);
  w.int(dDim);
  writePalette(w, states);
  w.named(TAG_LIST, 'blocks');
  w.listHeader(TAG_COMPOUND, entries.length);
  for (const b of entries) {
    w.named(TAG_LIST, 'pos');
    w.listHeader(TAG_INT, 3);
    w.int(b.x);
    w.int(b.y);
    w.int(b.z);
    w.named(TAG_INT, 'state');
    w.int(b.state);
    if (b.nbt) writeJigsawCompound(w, b.nbt);
    w.byte(TAG_END);
  }
  w.named(TAG_LIST, 'entities');
  w.listHeader(TAG_END, 0);
  w.byte(TAG_END);
  return wrapGzipStored(w.bytes());
};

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

  private entries<T>(minimumBytes: number, read: () => T): T[] {
    requireNbt(this.u8() === TAG_COMPOUND, 'expected compound list');
    const count = this.i32();
    requireNbt(
      count >= 0 &&
        count <= MAX_STRUCTURE_VOLUME &&
        count * minimumBytes <= this.buf.length - this.pos,
      'list length',
    );
    const result: T[] = [];
    for (let i = 0; i < count; i++) result.push(read());
    return result;
  }

  read(): DecodedStructureNbt {
    requireNbt(this.u8() === TAG_COMPOUND, 'root tag');
    this.str();
    let dataVersion: number | undefined;
    let size: IntVec3 | undefined;
    let palette: PaletteEntry[] | undefined;
    let blocks: Block[] | undefined;
    this.compound((name, tag) => {
      if (name === 'DataVersion' && tag === TAG_INT) dataVersion = this.i32();
      else if (name === 'size' && tag === TAG_LIST) size = this.vector();
      // Minimum wire sizes include the named fields and compound terminator.
      else if (name === 'palette' && tag === TAG_LIST)
        palette = this.entries(11, () => this.paletteEntry());
      else if (name === 'blocks' && tag === TAG_LIST) blocks = this.entries(36, () => this.block());
      else if (name === 'entities' && tag === TAG_LIST)
        requireNbt(this.u8() === TAG_END && this.i32() === 0, 'entities');
      else requireNbt(false, 'root field');
    });
    requireNbt(this.pos === this.buf.length, 'trailing bytes');
    requireNbt(
      dataVersion !== undefined && size && palette?.length && blocks,
      'missing root fields',
    );
    validateBlocks(size, palette.length, blocks);
    return { dataVersion, size, palette, blocks };
  }
}

const validateBlocks = (size: IntVec3, states: number, blocks: readonly Block[]): void => {
  const volume = computeValidatedStructureVolume(size);
  requireNbt(volume !== null && blocks.length <= volume, 'grid size');
  const [w, h, d] = size;
  const seen = new Set<number>();
  for (const {
    pos: [x, y, z],
    state,
  } of blocks) {
    requireNbt(x >= 0 && x < w && y >= 0 && y < h && z >= 0 && z < d, 'block position');
    requireNbt(state >= 0 && state < states, 'palette index');
    const key = packVoxelKey(x, y, z);
    requireNbt(!seen.has(key), 'duplicate position');
    seen.add(key);
  }
};

export const decodeStructureNbt = (bytes: Uint8Array): DecodedStructureNbt =>
  new NbtReader(gunzipStored(bytes)).read();
