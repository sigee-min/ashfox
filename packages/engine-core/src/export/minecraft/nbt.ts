import { cellIndices, readCell, StructureBudget } from '../../compiler/structure/bricks';
import type { StructureProduct } from '../../compiler/structure/contract';
import { compareText, crc32, encodeUtf8 } from '@ashfox/internal-contracts';
import type { HooksDocument } from '../../hooks/contract';
import { type IntVec2 } from '../../project/structure/contract';
import { formatBlockState, parseBlockState } from '../../project/structure/state';
import type { StructureGrid } from '../../compiler/structure/contract';
import { javaBlockState } from './block';
import { toBlockState, type BlockState } from '../../project/structure/block';
import type { BlockCatalog } from '../../compiler/structure/tiles';

import {
  TAG_END,
  TAG_INT,
  TAG_STRING,
  TAG_LIST,
  TAG_COMPOUND,
} from '../../compiler/structure/meta/nbtRead';

export { decodeStructureNbt } from '../../compiler/structure';
const MAX_STRING_BYTES = 0xffff;

class NbtWriter {
  constructor(private readonly budget: StructureBudget) {}
  private buf = new Uint8Array(4096);
  private view = new DataView(this.buf.buffer);
  private pos = 0;

  private ensure(extra: number): void {
    if (this.pos + extra <= this.buf.length) return;
    let nextCap = this.buf.length * 2;
    while (nextCap < this.pos + extra) nextCap *= 2;
    this.budget.check('NBT emitted bytes', this.pos + extra, 1 << 27);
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

  strField(name: string, value: string): void {
    this.named(TAG_STRING, name);
    this.str(value);
  }

  intField(name: string, value: number): void {
    this.named(TAG_INT, name);
    this.int(value);
  }

  int3List(name: string, x: number, y: number, z: number): void {
    this.named(TAG_LIST, name);
    this.listHeader(TAG_INT, 3);
    this.int(x);
    this.int(y);
    this.int(z);
  }

  named(tag: number, name: string): void {
    this.byte(tag);
    this.str(name);
  }

  listHeader(elemTag: number, count: number): void {
    this.byte(elemTag);
    this.int(count);
  }

  compoundList(write: () => number): void {
    this.byte(TAG_COMPOUND);
    const offset = this.pos;
    this.int(0);
    const count = write();
    // Buffer growth during write may replace the view.
    this.view.setInt32(offset, count, false);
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

const inBounds = (
  [w, h, d]: readonly [number, number, number],
  x: number,
  y: number,
  z: number,
): number => (x < 0 || x >= w || y < 0 || y >= h || z < 0 || z >= d ? -1 : (y * d + z) * w + x);

const reconcileSuspensions = (
  grid: StructureGrid,
  overrides: Map<number, string>,
  blocks: BlockCatalog,
): void => {
  const step = grid.size[0] * grid.size[2];
  for (const { light, ceiling, trussState } of grid.nbtSuspensions ?? []) {
    const lamp = overrides.get(light);
    if (!lamp || !lamp.includes('hanging=true')) continue;
    const occupied = readCell(grid.voxels, ceiling) > 0;
    const support = grid.states[occupied ? readCell(grid.voxels, ceiling) : (trussState ?? 0)];
    if (
      !overrides.has(ceiling) &&
      support?.descriptor.shape === 'full' &&
      support.descriptor.solidOpaque
    ) {
      if (!occupied) overrides.set(ceiling, formatBlockState(javaBlockState(blocks, support)));
      continue;
    }
    overrides.delete(light);
    for (let j = light + step; j < ceiling; j += step) {
      if (overrides.get(j)?.startsWith('minecraft:chain')) overrides.delete(j);
    }
  }
};

interface JigsawBlockEntity {
  readonly stateString: string;
  readonly id: 'minecraft:jigsaw';
  readonly name: string;
  readonly target: string;
  readonly pool: string;
  readonly finalState: BlockState;
  readonly joint: 'rollable' | 'aligned';
}

const resourceLocation = (raw: string): string => {
  const clean = raw.toLowerCase().replace(/[^a-z0-9_.:/-]/gu, '_');
  return clean.includes(':') ? clean : `ashfox:${clean}`;
};

const collectOverrides = (
  grid: StructureGrid,
  blocks: BlockCatalog,
  hooks?: HooksDocument,
): {
  readonly overrides: ReadonlyMap<number, string>;
  readonly jigsaws: ReadonlyMap<number, JigsawBlockEntity>;
} => {
  const overrides = new Map<number, string>();
  const jigsaws = new Map<number, JigsawBlockEntity>();
  const roomStateCache = new Map<string, string>();
  for (const room of grid.interiors ?? []) {
    const [ox, oy, oz] = room.input.bounds_from;
    for (const cell of room.nbt_lowering.blocks) {
      const idx = inBounds(grid.size, ox + cell.pos[0], oy + cell.pos[1], oz + cell.pos[2]);
      if (idx < 0 || readCell(grid.voxels, idx) > 0) continue;
      let resolved = roomStateCache.get(cell.state);
      if (resolved === undefined) {
        resolved = formatBlockState(
          javaBlockState(blocks, toBlockState(parseBlockState(cell.state))),
        );
        roomStateCache.set(cell.state, resolved);
      }
      overrides.set(idx, resolved);
    }
  }
  for (const socket of grid.sockets) {
    const idx = inBounds(
      grid.size,
      Math.floor(socket.position[0]),
      Math.floor(socket.position[1]),
      Math.floor(socket.position[2]),
    );
    if (idx < 0) continue;
    const stateString = `minecraft:jigsaw[orientation=${socket.normal}_up]`;
    overrides.set(idx, stateString);
    jigsaws.set(idx, {
      stateString,
      id: 'minecraft:jigsaw',
      name: resourceLocation(socket.id),
      target: socket.target ? resourceLocation(socket.target) : 'minecraft:empty',
      pool: socket.pool ? resourceLocation(socket.pool) : 'minecraft:empty',
      finalState: grid.states[Math.max(0, readCell(grid.voxels, idx))]!,
      joint:
        socket.schema === 'std.road' || socket.schema === 'std.courtyard' ? 'rollable' : 'aligned',
    });
  }
  for (const anchor of hooks?.anchors ?? []) {
    if (!anchor.mcBlock) continue;
    const idx = inBounds(
      grid.size,
      Math.floor(anchor.position[0]),
      Math.floor(anchor.position[1]),
      Math.floor(anchor.position[2]),
    );
    if (idx >= 0) {
      overrides.set(idx, anchor.mcBlock);
      jigsaws.delete(idx);
    }
  }
  reconcileSuspensions(grid, overrides, blocks);
  return { overrides, jigsaws };
};

// Untouched (-1) voxels inside the lowered room previously emitted explicit air,
// unlike untouched exterior voxels. Keep that coverage as row spans, not cell records.
type RoomAirRows = Map<number, IntVec2[]>;

const collectRoomAirRows = (grid: StructureGrid): RoomAirRows => {
  const [w, h, d] = grid.size;
  const rows: RoomAirRows = new Map();
  for (const interior of grid.interiors ?? []) {
    const [ox, oy, oz] = interior.input.bounds_from;
    const [rw, rh, rd] = interior.nbt_lowering.size;
    const span: IntVec2 = [Math.max(0, ox + 1), Math.min(w - 1, ox + rw - 2)];
    if (span[0] > span[1]) continue;
    for (let y = Math.max(0, oy + 1); y <= Math.min(h - 1, oy + rh - 2); y += 1) {
      for (let z = Math.max(0, oz + 1); z <= Math.min(d - 1, oz + rd - 2); z += 1) {
        const row = y * d + z;
        let spans = rows.get(row);
        if (!spans) rows.set(row, (spans = []));
        spans.push(span);
      }
    }
  }
  return rows;
};

function* roomAir(grid: StructureGrid) {
  const rows = collectRoomAirRows(grid);
  for (const row of [...rows.keys()].sort((a, b) => a - b)) {
    let next = 0;
    for (const [lo, hi] of rows.get(row)!.sort(([a], [b]) => a - b)) {
      for (let x = Math.max(next, lo); x <= hi; x++) yield row * grid.size[0] + x;
      next = Math.max(next, hi + 1);
    }
  }
}

function* blockIndices(grid: StructureGrid, overrides: ReadonlyMap<number, string>) {
  const sources = [
    cellIndices(grid.voxels),
    roomAir(grid),
    [...overrides.keys()].sort((a, b) => a - b).values(),
  ];
  const next = sources.map((source) => source.next().value ?? Infinity);
  for (let i = Math.min(...next); i !== Infinity; i = Math.min(...next)) {
    yield i;
    for (let k = 0; k < next.length; k++)
      if (next[k] === i) next[k] = sources[k]!.next().value ?? Infinity;
  }
}

const writeBlocks = (
  blocks: BlockCatalog,
  w: NbtWriter,
  grid: StructureGrid,
  overrides: ReadonlyMap<number, string>,
  jigsaws: ReadonlyMap<number, JigsawBlockEntity>,
  indices: ReadonlyMap<string, number>,
): number => {
  const [width, , depth] = grid.size;
  let count = 0;
  for (const i of blockIndices(grid, overrides)) {
    const x = i % width,
      row = Math.floor(i / width);
    const override = overrides.get(i);
    const state =
      override === undefined ? Math.max(0, readCell(grid.voxels, i)) : indices.get(override)!;
    w.int3List('pos', x, Math.floor(row / depth), row % depth);
    w.intField('state', state);
    const nbt = jigsaws.get(i);
    if (nbt) {
      w.named(TAG_COMPOUND, 'nbt');
      w.strField('id', nbt.id);
      w.strField('name', nbt.name);
      w.strField('target', nbt.target);
      w.strField('pool', nbt.pool);
      w.strField('final_state', formatBlockState(javaBlockState(blocks, nbt.finalState)));
      w.strField('joint', nbt.joint);
      w.byte(TAG_END);
    }
    w.byte(TAG_END);
    count += 1;
  }
  return count;
};

export const exportStructureNbt = ({
  blocks,
  grid,
  gridHooks: hooks,
}: Pick<StructureProduct, 'blocks' | 'grid' | 'gridHooks'>): Uint8Array => {
  const [wDim, hDim, dDim] = grid.size;
  const { overrides, jigsaws } = collectOverrides(grid, blocks, hooks);
  const states = grid.states.map((state) => javaBlockState(blocks, state));
  const indices = new Map(states.map((state, i) => [formatBlockState(state), i]));
  // The palette precedes blocks on the wire. Visit only overrides in voxel order.
  for (const i of [...overrides.keys()].sort((a, b) => a - b)) {
    const state = overrides.get(i)!;
    if (indices.has(state)) continue;
    indices.set(state, states.push(parseBlockState(state)) - 1);
  }
  const w = new NbtWriter(new StructureBudget(grid.id));
  w.named(TAG_COMPOUND, '');
  w.intField('DataVersion', grid.dataVersion);
  w.int3List('size', wDim, hDim, dDim);
  w.named(TAG_LIST, 'palette');
  w.listHeader(TAG_COMPOUND, states.length);
  for (const parsed of states) {
    w.strField('Name', parsed.name);
    const propKeys = Object.keys(parsed.properties).sort(compareText);
    if (propKeys.length > 0) {
      w.named(TAG_COMPOUND, 'Properties');
      for (const k of propKeys) w.strField(k, parsed.properties[k]!);
      w.byte(TAG_END);
    }
    w.byte(TAG_END);
  }
  w.named(TAG_LIST, 'blocks');
  w.compoundList(() => writeBlocks(blocks, w, grid, overrides, jigsaws, indices));
  w.named(TAG_LIST, 'entities');
  w.listHeader(TAG_END, 0);
  w.byte(TAG_END);
  return wrapGzipStored(w.bytes());
};
