import type { StructureProduct } from '../../compiler/structure/contract';
import { compareText, crc32, encodeUtf8 } from '@ashfox/internal-contracts';
import type { HooksDocument } from '../../hooks/contract';
import { type IntVec2 } from '../../project/structure/contract';
import {
  formatBlockState,
  parseBlockState,
  type ParsedBlockState,
} from '../../project/structure/state';
import type { StructureGrid } from '../../compiler/structure/contract';
import { collectJigsawEntities, type JigsawBlockEntity } from './jigsaw';
import { javaBlockState } from './block';
import { toBlockState } from '../../project/structure/block';
import type { BlockCatalog } from '../../compiler/structure/tiles/catalog';
import { worldBlockHash } from '../../math/blockHash';
import type { TreeLimb } from '../../compiler/tree/treeHierarchy';
import type { CrownLobe } from '../../compiler/tree/crownLobes';

import {
  TAG_END,
  TAG_INT,
  TAG_STRING,
  TAG_LIST,
  TAG_COMPOUND,
} from '../../compiler/structure/meta/nbtTags';

export { decodeStructureNbt } from '../../compiler/structure/meta/nbtRead';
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

const targetState = (blocks: BlockCatalog, state: string): ParsedBlockState => {
  return javaBlockState(blocks, toBlockState(parseBlockState(state)));
};

const writePalette = (w: NbtWriter, states: readonly ParsedBlockState[]): void => {
  w.named(TAG_LIST, 'palette');
  w.listHeader(TAG_COMPOUND, states.length);
  for (const parsed of states) {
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

const writeJigsawCompound = (blocks: BlockCatalog, w: NbtWriter, nbt: JigsawBlockEntity): void => {
  w.named(TAG_COMPOUND, 'nbt');
  const fields: readonly [string, string][] = [
    ['id', nbt.id],
    ['name', nbt.name],
    ['target', nbt.target],
    ['pool', nbt.pool],
    ['final_state', formatBlockState(javaBlockState(blocks, nbt.finalState))],
    ['joint', nbt.joint],
  ];
  for (const [k, v] of fields) {
    w.named(TAG_STRING, k);
    w.str(v);
  }
  w.byte(TAG_END);
};

type Override = string | JigsawBlockEntity | { readonly stateString: string };

const omitSuspension = (
  overrides: Map<number, Override>,
  light: number,
  ceiling: number,
  step: number,
) => {
  overrides.delete(light);
  for (let j = light + step; j < ceiling; j += step) {
    const chain = overrides.get(j);
    if (typeof chain === 'string' && chain.startsWith('minecraft:chain')) overrides.delete(j);
  }
};

const reconcileSuspensions = (
  grid: StructureGrid,
  overrides: Map<number, Override>,
  blocks: BlockCatalog,
): void => {
  const step = grid.size[0] * grid.size[2];
  for (const { light, ceiling, trussState } of grid.nbtSuspensions ?? []) {
    const lamp = overrides.get(light);
    if (typeof lamp !== 'string' || !lamp.includes('hanging=true')) continue;
    const occupied = grid.voxels[ceiling]! > 0;
    const support = grid.states[occupied ? grid.voxels[ceiling]! : (trussState ?? 0)];
    const clear =
      !overrides.has(ceiling) &&
      support?.descriptor.shape === 'full' &&
      support.descriptor.solidOpaque;
    if (clear) {
      if (!occupied)
        overrides.set(ceiling, { stateString: formatBlockState(javaBlockState(blocks, support)) });
      continue;
    }
    omitSuspension(overrides, light, ceiling, step);
  }
};

const dominantLimbAxis = (limb: TreeLimb, idx: number): 'x' | 'y' | 'z' => {
  const prev = limb.samples[Math.max(0, idx - 1)]!.pos;
  const next = limb.samples[Math.min(limb.samples.length - 1, idx + 1)]!.pos;
  const ax = Math.abs(next[0] - prev[0]);
  const ay = Math.abs(next[1] - prev[1]);
  const az = Math.abs(next[2] - prev[2]);
  return ay >= ax && ay >= az ? 'y' : ax >= az ? 'x' : 'z';
};

const stampLimbSlice = (
  grid: StructureGrid,
  bx: number,
  gy: number,
  bz: number,
  dy: number,
  ir: number,
  r2: number,
  stateString: string,
  overrides: Map<number, Override>,
): void => {
  const [w, , d] = grid.size;
  const z0 = Math.max(0, bz - ir);
  const z1 = Math.min(d - 1, bz + ir);
  const x0 = Math.max(0, bx - ir);
  const x1 = Math.min(w - 1, bx + ir);
  for (let gz = z0; gz <= z1; gz += 1) {
    const dz = gz - bz;
    const base = (gy * d + gz) * w;
    for (let gx = x0; gx <= x1; gx += 1) {
      const dx = gx - bx;
      if (ir > 0 && dx * dx + dy * dy + dz * dz > r2) continue;
      const index = base + gx;
      if (grid.voxels[index]! <= 0) overrides.set(index, { stateString });
    }
  }
};

const stampLimbSphere = (
  grid: StructureGrid,
  bx: number,
  by: number,
  bz: number,
  r: number,
  stateString: string,
  overrides: Map<number, Override>,
): void => {
  const [, h] = grid.size;
  const ir = Math.floor(r);
  const r2 = r * r + 0.35;
  const y0 = Math.max(0, by - ir);
  const y1 = Math.min(h - 1, by + ir);
  for (let gy = y0; gy <= y1; gy += 1) {
    stampLimbSlice(grid, bx, gy, bz, gy - by, ir, r2, stateString, overrides);
  }
};

const rasterizeLimbForNbt = (
  grid: StructureGrid,
  blocks: BlockCatalog,
  limb: TreeLimb,
  overrides: Map<number, Override>,
): void => {
  const [w, , d] = grid.size;
  const oy = grid.originY ?? 0;
  const hw = w * 0.5;
  const hd = d * 0.5;
  const isBark = grid.states.some((s) => s.block === limb.block && s.descriptor.bark);
  for (let i = 0; i + 1 < limb.samples.length; i += 1) {
    const a = limb.samples[i]!;
    const b = limb.samples[i + 1]!;
    const axis = dominantLimbAxis(limb, i);
    const stateString = formatBlockState(
      javaBlockState(blocks, isBark ? { block: limb.block, axis } : { block: limb.block }),
    );
    const len = Math.hypot(b.pos[0] - a.pos[0], b.pos[1] - a.pos[1], b.pos[2] - a.pos[2]);
    const steps = Math.max(1, Math.ceil(len * 2));
    for (let s = 0; s <= steps; s += 1) {
      const f = s / steps;
      const cx = a.pos[0] + (b.pos[0] - a.pos[0]) * f + hw - 0.5;
      const cy = a.pos[1] + (b.pos[1] - a.pos[1]) * f - oy;
      const cz = a.pos[2] + (b.pos[2] - a.pos[2]) * f + hd - 0.5;
      const r = Math.max(0, a.radius + (b.radius - a.radius) * f - 0.15);
      stampLimbSphere(
        grid,
        Math.round(cx),
        Math.round(cy),
        Math.round(cz),
        r,
        stateString,
        overrides,
      );
    }
  }
};

const stampLobeDroop = (
  grid: StructureGrid,
  lobe: CrownLobe,
  cx: number,
  cz: number,
  lowest: ReadonlyMap<string, readonly [number, number, number]>,
  stateString: string,
  protectedAir: ReadonlySet<number>,
  overrides: Map<number, Override>,
): void => {
  const droop = Math.round(lobe.droopM);
  if (droop <= 0) return;
  const [w, , d] = grid.size;
  const [rx, , rz] = lobe.extent;
  for (const [gx, gy, gz] of lowest.values()) {
    const dx = (gx - cx) / Math.max(0.5, rx);
    const dz = (gz - cz) / Math.max(0.5, rz);
    if (dx * dx + dz * dz < 0.5) continue;
    const hash = worldBlockHash(gx, 0, gz, grid.seed ^ 0x29);
    if (hash % 100 >= 55) continue;
    const len = 1 + ((hash >>> 8) % droop);
    for (let k = 1; k <= len; k += 1) {
      const y = gy - k;
      if (y < 0) break;
      const index = (y * d + gz) * w + gx;
      if (grid.voxels[index]! <= 0 && !protectedAir.has(index) && !overrides.has(index)) {
        overrides.set(index, { stateString });
      }
    }
  }
};

const keepNbtLobeCell = (
  q: number,
  density: number,
  hollow: number,
  gx: number,
  gy: number,
  gz: number,
  seed: number,
): boolean => {
  if (q > 1.32) return false;
  const hash = worldBlockHash(gx, gy, gz, seed ^ 0x17) % 100;
  if (q > 1.0) return hash < Math.floor(density * 33);
  if (q > 0.56) return hash < Math.floor(density * 100);
  if (hollow > 0) return hash >= hollow;
  return true;
};

interface NbtLobeRasterContext {
  readonly grid: StructureGrid;
  readonly lobe: CrownLobe;
  readonly center: readonly [number, number, number];
  readonly hollow: number;
  readonly stateString: string;
  readonly protectedAir: ReadonlySet<number>;
  readonly overrides: Map<number, Override>;
  readonly lowest: Map<string, readonly [number, number, number]>;
}

const rasterizeLobeSlice = (
  ctx: NbtLobeRasterContext,
  gy: number,
  x0: number,
  x1: number,
  z0: number,
  z1: number,
): void => {
  const { grid, lobe, center, hollow, stateString, protectedAir, overrides, lowest } = ctx;
  const [w, , d] = grid.size;
  const [cx, cy, cz] = center;
  const [rx, ry, rz] = lobe.extent;
  const dy = (gy - cy) / Math.max(0.5, ry);
  const dy2 = dy * dy;
  for (let gz = z0; gz <= z1; gz += 1) {
    const dz = (gz - cz) / Math.max(0.5, rz);
    const yz2 = dy2 + dz * dz;
    for (let gx = x0; gx <= x1; gx += 1) {
      const dx = (gx - cx) / Math.max(0.5, rx);
      if (!keepNbtLobeCell(dx * dx + yz2, lobe.density, hollow, gx, gy, gz, grid.seed)) continue;
      const index = (gy * d + gz) * w + gx;
      if (grid.voxels[index]! > 0 || protectedAir.has(index) || overrides.has(index)) continue;
      overrides.set(index, { stateString });
      const colKey = `${gx},${gz}`;
      const prev = lowest.get(colKey);
      if (!prev || gy < prev[1]) lowest.set(colKey, [gx, gy, gz]);
    }
  }
};

const rasterizeLobeForNbt = (
  grid: StructureGrid,
  blocks: BlockCatalog,
  lobe: CrownLobe,
  protectedAir: ReadonlySet<number>,
  overrides: Map<number, Override>,
): void => {
  const [w, h, d] = grid.size;
  const oy = grid.originY ?? 0;
  const stateString = formatBlockState(javaBlockState(blocks, { block: lobe.species }));
  const cx = lobe.center[0] + w * 0.5 - 0.5;
  const cy = lobe.center[1] - oy;
  const cz = lobe.center[2] + d * 0.5 - 0.5;
  const [rx, ry, rz] = lobe.extent;
  const hollow = grid.crownLobes?.[lobe.lobeIndex]?.hollow ?? 0;
  const ex = Math.ceil(rx * 1.15);
  const ey = Math.ceil(ry * 1.15);
  const ez = Math.ceil(rz * 1.15);
  const lowest = new Map<string, readonly [number, number, number]>();
  const y0 = Math.max(0, Math.floor(cy - ey));
  const y1 = Math.min(h - 1, Math.ceil(cy + ey));
  const z0 = Math.max(0, Math.floor(cz - ez));
  const z1 = Math.min(d - 1, Math.ceil(cz + ez));
  const x0 = Math.max(0, Math.floor(cx - ex));
  const x1 = Math.min(w - 1, Math.ceil(cx + ex));
  const ctx: NbtLobeRasterContext = {
    grid,
    lobe,
    center: [cx, cy, cz],
    hollow,
    stateString,
    protectedAir,
    overrides,
    lowest,
  };
  for (let gy = y0; gy <= y1; gy += 1) rasterizeLobeSlice(ctx, gy, x0, x1, z0, z1);
  stampLobeDroop(grid, lobe, cx, cz, lowest, stateString, protectedAir, overrides);
};

const applyTreeHierarchyNbtRaster = (
  grid: StructureGrid,
  blocks: BlockCatalog,
  overrides: Map<number, Override>,
): void => {
  const hierarchy = grid.treeHierarchy;
  if (!hierarchy) return;
  const protectedAir = new Set<number>(grid.protectedAirIndices ?? []);
  for (const limb of hierarchy.limbs) rasterizeLimbForNbt(grid, blocks, limb, overrides);
  for (const lobe of hierarchy.lobes)
    rasterizeLobeForNbt(grid, blocks, lobe, protectedAir, overrides);
};

const collectOverrides = (
  grid: StructureGrid,
  blocks: BlockCatalog,
  hooks?: HooksDocument,
): ReadonlyMap<number, Override> => {
  const [w, h, d] = grid.size;
  const overrides = new Map<number, Override>();
  // Apply in increasing precedence so only winning states enter the palette.
  applyTreeHierarchyNbtRaster(grid, blocks, overrides);
  for (const room of grid.interiors ?? []) applyRoomNbtAdditions(grid, room, overrides);
  for (const entity of collectJigsawEntities(grid).values()) {
    const [x, y, z] = entity.pos;
    overrides.set((y * d + z) * w + x, entity);
  }
  for (const anchor of hooks?.anchors ?? []) {
    if (!anchor.mcBlock) continue;
    const x = Math.floor(anchor.position[0]);
    const y = Math.floor(anchor.position[1]);
    const z = Math.floor(anchor.position[2]);
    if (x < 0 || x >= w || y < 0 || y >= h || z < 0 || z >= d) continue;
    overrides.set((y * d + z) * w + x, { stateString: anchor.mcBlock });
  }
  reconcileSuspensions(grid, overrides, blocks);
  return overrides;
};

const applyRoomNbtAdditions = (
  grid: StructureGrid,
  interior: NonNullable<StructureGrid['interiors']>[number],
  byIndex: Map<number, Override>,
): void => {
  const [w, h, d] = grid.size;
  const [ox, oy, oz] = interior.input.bounds_from;
  for (const cell of interior.nbt_lowering.blocks) {
    const [lx, ly, lz] = cell.pos;
    const [wx, wy, wz] = [ox + lx, oy + ly, oz + lz];
    if (wx < 0 || wx >= w || wy < 0 || wy >= h || wz < 0 || wz >= d) continue;
    const index = (wy * d + wz) * w + wx;
    const v = grid.voxels[index]!;
    if (v <= 0) {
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

const overrideState = (value: Override): string =>
  typeof value === 'string' ? value : value.stateString;

const writeBlocks = (
  blocks: BlockCatalog,
  w: NbtWriter,
  grid: StructureGrid,
  overrides: ReadonlyMap<number, Override>,
  indices: ReadonlyMap<string, number>,
): number => {
  const [width, , depth] = grid.size;
  let roomAirRows: RoomAirRows | undefined;
  let count = 0;
  for (let i = 0; i < grid.voxels.length; i += 1) {
    const x = i % width;
    const row = Math.floor(i / width);
    const override = overrides.get(i);
    let state = override === undefined ? grid.voxels[i]! : indices.get(overrideState(override))!;
    if (state < 0) {
      roomAirRows ??= collectRoomAirRows(grid);
      if (!hasRoomAir(roomAirRows[row], x)) continue;
      state = 0;
    }
    w.named(TAG_LIST, 'pos');
    w.listHeader(TAG_INT, 3);
    w.int(x);
    w.int(Math.floor(row / depth));
    w.int(row % depth);
    w.named(TAG_INT, 'state');
    w.int(state);
    if (typeof override === 'object' && 'joint' in override)
      writeJigsawCompound(blocks, w, override);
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
  const overrides = collectOverrides(grid, blocks, hooks);
  const states = grid.states.map((state) => javaBlockState(blocks, state));
  const indices = new Map(states.map((state, i) => [formatBlockState(state), i]));
  // The palette precedes blocks on the wire. Visit only overrides in voxel order.
  for (const i of [...overrides.keys()].sort((a, b) => a - b)) {
    const override = overrides.get(i)!;
    const state = overrideState(override);
    if (indices.has(state)) continue;
    const target =
      typeof override === 'string' ? targetState(blocks, state) : parseBlockState(state);
    indices.set(state, states.push(target) - 1);
  }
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
  w.compoundList(() => writeBlocks(blocks, w, grid, overrides, indices));
  w.named(TAG_LIST, 'entities');
  w.listHeader(TAG_END, 0);
  w.byte(TAG_END);
  return wrapGzipStored(w.bytes());
};
