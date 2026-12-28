import { brickOrigin, cellIndices, readCell } from '../../../../../compiler/structure/bricks';

/**
 * The local volume of a finest tile: one code per cell of one block by half a block of height over
 * the padded columns, and how much sky each open cell sees. Light, bricks, navigation and basements
 * all read it.
 */
import { LIGHT_SOLID, propagateBlockLight } from '../../../../../lighting/voxelLight';
import { skinAt, cellOf, columnAt, eachDug, groundBand, turnFaces } from './columns';
import { CELL_FLAG, COLUMN_FLAG } from './types';
import type { LeafInput, Placement, RegionalContext, Solid } from './types';

const AIR_ABOVE = 2;
/** Layers under the lowest content, so that whatever lies below the volume is rock. */
const ROCK_BELOW = 4;
/** Rows of the volume to a block: a row is one tick of the heights. */
export const ROWS = 2;

export interface LightWindow {
  /** Cells per side, padding included. */
  readonly size: number;
  readonly pad: number;
  /** World tick of row 0 and the number of rows; both start and end on a block. */
  readonly y0: number;
  readonly height: number;
  /** By `(z * size + x) * height + y`; 0 is air. */
  readonly codes: Uint16Array;
  readonly base: Uint8Array;
  readonly flags: Uint8Array;
  /** The faces of each cell that stop block light. */
  readonly closed: Uint8Array;
  readonly sky: Uint8Array;
  readonly block: Uint8Array;
  /** 1 where nothing opaque stands above the cell. */
  readonly open: Uint8Array;
}

export type LocalVolume = readonly LightWindow[];

function overlapsTile(
  placement: Placement,
  x: number,
  z: number,
  left: number,
  front: number,
  size: number,
) {
  const a = cellOf(placement, x, z),
    b = cellOf(placement, x + 15, z + 15);
  return (
    Math.max(a[0], b[0]) >= left &&
    Math.min(a[0], b[0]) < left + size &&
    Math.max(a[1], b[1]) >= front &&
    Math.min(a[1], b[1]) < front + size
  );
}

/** Closed surfaces need a bounded light halo. Coalesce touching windows, leaving
 * no samples between the halo of a roof and a distant floor. */
function windowsOf({ tx, tz, columns, placements }: LeafInput, context: RegionalContext) {
  const intervals = new Map<number, number>();
  function include(low: number, high: number) {
    const start = 32 * Math.floor((low - ROWS * ROCK_BELOW) / 32);
    const end = 32 * Math.ceil((high + ROWS * AIR_ABOVE) / 32);
    intervals.set(start, Math.max(intervals.get(start) ?? -Infinity, end));
  }
  for (let at = 0; at < columns.solids.length; at++) {
    for (const { low, high } of columns.solids[at]!) {
      include(
        low === context.floorTick ? high : low,
        low === context.floorTick ? Math.max(high, 0) : high,
      );
    }
    if (columns.water[at]! > columns.ground[at]!) include(columns.ground[at]!, columns.water[at]!);
    if (columns.cover[at]) include(columns.base[at]!, columns.top[at]!);
  }
  for (const placement of placements) {
    const solid = context.solids.get(placement.packId)!;
    const base = placement.y + ROWS * solid.originY;
    const { side, pad } = columns;
    for (const key of solid.voxels.pages.keys()) {
      const [x, y, z] = brickOrigin(solid.voxels, key);
      if (overlapsTile(placement, x, z, tx * side - pad, tz * side - pad, side + 2 * pad))
        include(base + ROWS * y, base + ROWS * Math.min(y + 16, solid.size[1]));
    }
  }
  const windows: { y0: number; height: number }[] = [];
  for (const [y0, end] of [...intervals].sort(([a], [b]) => a - b)) {
    const last = windows.at(-1);
    if (last && y0 <= last.y0 + last.height + ROWS * 16)
      last.height = Math.max(last.height, end - last.y0);
    else windows.push({ y0, height: end - y0 });
  }
  return windows;
}

export function windowAt(volume: LocalVolume, tick: number) {
  for (const w of volume) {
    if (tick < w.y0) break;
    if (tick < w.y0 + w.height) return w;
  }
  return undefined;
}

interface Cells {
  readonly volume: LightWindow;
  readonly originX: number;
  readonly originZ: number;
}

/** Ground below, and the bridge decks over it. */
const fillTerrain = ({ volume }: Cells, input: LeafInput, context: RegionalContext): void => {
  const { size, height, y0, codes, closed, pad } = volume;
  const { columns } = input;

  for (let z = -pad; z < size - pad; z += 1) {
    for (let x = -pad; x < size - pad; x += 1) {
      const at = columnAt(columns, x, z);
      const base = ((z + pad) * size + x + pad) * height;
      for (const { low, high } of columns.solids[at]!) {
        const skin = skinAt(columns, at, high);
        if (low === context.floorTick) volume.base[at] = 1;
        for (let y = Math.max(0, low - y0); y < Math.min(height, high - y0); y += 1) {
          codes[base + y] = 1 + groundBand(skin, high, y0 + y, skin.surface).layer;
          closed[base + y] = LIGHT_SOLID;
        }
      }
      if (!(columns.flags[at]! & COLUMN_FLAG.bridge)) continue;
      const deck = columns.base[at]! - y0;
      for (let y = Math.max(0, deck); y < Math.min(height, columns.top[at]! - y0); y += 1) {
        codes[base + y] = 1 + columns.roof[at]!;
        closed[base + y] = LIGHT_SOLID;
      }
    }
  }
};

/** A structure or prop, cell by cell; a basement takes the ground of its footprint first. */
const fillPlacement = (cells: Cells, placement: Placement, solid: Solid): void => {
  const { volume, originX, originZ } = cells;
  const { size, height, y0, codes, closed, pad } = volume;
  const [width, layers, depth] = solid.size;
  const base = placement.y + ROWS * solid.originY - y0;
  const inside = (x: number, z: number) => x >= 0 && x < size && z >= 0 && z < size;
  eachDug(placement, solid, (wx, wz, layer) => {
    const [x, z] = [wx - originX + pad, wz - originZ + pad];
    const at = (z * size + x) * height;
    const ground = placement.y - y0;
    if (!inside(x, z) || ground <= 0 || ground + ROWS * layer >= height) return;
    codes.fill(0, at + Math.max(0, ground + ROWS * layer), at + Math.min(ground, height));
    closed.fill(0, at + Math.max(0, ground + ROWS * layer), at + Math.min(ground, height));
  });
  const overlaps = ([x, y, z]: readonly number[]) => {
    return (
      base + ROWS * y! < height &&
      base + ROWS * (y! + 16) > 0 &&
      overlapsTile(placement, x!, z!, originX - pad, originZ - pad, size)
    );
  };
  for (const index of cellIndices(solid.voxels, 1, overlaps)) {
    const state = readCell(solid.voxels, index);
    if (state <= 0 || !(solid.code[ROWS * state]! | solid.code[ROWS * state + 1]!)) continue;
    const sx = index % width;
    const sz = Math.floor(index / width) % depth;
    const layer = Math.floor(index / (width * depth));
    const [wx, wz] = cellOf(placement, sx, sz);
    const [x, z] = [wx - originX + pad, wz - originZ + pad];
    if (!inside(x, z) || layer >= layers) continue;
    for (let half = 0; half < ROWS; half += 1) {
      const y = base + ROWS * layer + half;
      if (y < 0 || y >= height) continue;
      const at = (z * size + x) * height + y;
      codes[at] = solid.code[ROWS * state + half]!;
      closed[at] = turnFaces(solid.closed[ROWS * state + half]!, placement.turn);
    }
  }
};

interface SkyModule {
  memory: WebAssembly.Memory;
  reserve(bytes: number): number;
  diffuse(side: number, height: number): number;
}
const modules = new WeakMap<Uint8Array, SkyModule>();
function bakeSky(volume: LightWindow, blocked: Uint8Array, bytes: Uint8Array) {
  let api = modules.get(bytes);
  if (!api) {
    const unused = () => {
      throw new Error('Unexpected voxel transaction during bake');
    };
    const wasm = new WebAssembly.Module(new Uint8Array(bytes));
    api = new WebAssembly.Instance(wasm, { arena: { anchor: unused, page: unused, ready: unused } })
      .exports as WebAssembly.Exports & SkyModule;
    modules.set(bytes, api);
  }
  const { codes, flags, size, height, sky } = volume;
  const length = codes.length + blocked.length;
  const ptr = api.reserve(length);
  if (ptr < 0) throw new RangeError('Sky window exceeds voxel memory');
  const input = new Uint8Array(api.memory.buffer, ptr, length);
  for (let i = 0; i < codes.length; i++) input[i] = flags[codes[i]!]! & CELL_FLAG.opaque;
  input.set(blocked, codes.length);
  if (api.diffuse(size, height) !== 0) throw new RangeError('Invalid sky window');
  const output = new Uint8Array(api.memory.buffer, ptr, length);
  sky.set(output.subarray(0, codes.length));
  blocked.set(output.subarray(codes.length));
}

function rainExposure({ height, codes, flags, open }: LightWindow, blocked: Uint8Array) {
  for (let column = 0; column < blocked.length; column++) {
    if (blocked[column]) continue;
    const start = column * height;
    for (let i = start + height - 1; i >= start; i--) {
      if (flags[codes[i]!]! & CELL_FLAG.opaque) {
        blocked[column] = 1;
        break;
      }
      open[i] = 1;
    }
  }
}

const blockLight = (volume: LightWindow, blockMeters: number): void => {
  const { size, height, codes, flags, closed } = volume;
  const seeds: number[] = [];
  for (let at = 0; at < codes.length; at += 1) {
    if (flags[codes[at]!]! & CELL_FLAG.light) seeds.push(at);
  }
  volume.block.set(propagateBlockLight([size, height, size], closed, seeds, blockMeters, ROWS));
};

export const buildVolume = (input: LeafInput, context: RegionalContext): LocalVolume => {
  const size = input.columns.side + 2 * input.columns.pad;
  const blocked = new Uint8Array(size * size),
    rain = blocked.slice();
  return windowsOf(input, context)
    .reverse()
    .map(({ y0, height }) => buildWindow(input, context, y0, height, blocked, rain))
    .reverse();
};

function buildWindow(
  input: LeafInput,
  context: RegionalContext,
  y0: number,
  height: number,
  blocked: Uint8Array,
  rain: Uint8Array,
): LightWindow {
  const { side, pad } = input.columns;
  const size = side + 2 * pad;
  const count = size * size * height;
  if (!Number.isSafeInteger(count) || count > 0x7fff_ffff / 6)
    throw new RangeError('Terrain lighting window exceeds addressable bytes');
  const volume: LightWindow = {
    size,
    pad,
    y0,
    height,
    codes: new Uint16Array(count),
    base: new Uint8Array(size * size),
    flags: context.cells.flags,
    closed: new Uint8Array(count),
    block: new Uint8Array(count),
    sky: new Uint8Array(count),
    open: new Uint8Array(count),
  };
  const cells = { volume, originX: input.tx * side, originZ: input.tz * side };
  fillTerrain(cells, input, context);
  for (const placement of input.placements) {
    if (placement.kind === 'structure')
      fillPlacement(cells, placement, context.solids.get(placement.packId)!);
  }
  bakeSky(volume, blocked, context.voxelModule);
  for (const placement of input.placements) {
    if (placement.kind !== 'structure')
      fillPlacement(cells, placement, context.solids.get(placement.packId)!);
  }
  rainExposure(volume, rain);
  blockLight(volume, context.blockMeters);
  return volume;
}

/** The flags of the cell at column `(x, z)` of the tile and world tick `y`; 0 outside. */
export const flagsAt = (windows: LocalVolume, x: number, y: number, z: number): number => {
  const volume = windowAt(windows, y);
  if (!volume) return 0;
  const { size, pad, height, y0, codes, flags } = volume;
  const layer = y - y0;
  if (layer < 0 || layer >= height) return 0;
  return flags[codes[((z + pad) * size + x + pad) * height + layer]!]!;
};
