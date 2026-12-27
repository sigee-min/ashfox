/**
 * The local volume of a finest tile: one code per cell of one block by half a block of height over
 * the padded columns, and how much sky each open cell sees. Light, bricks, navigation and basements
 * all read it.
 */
import { blockReach, LIGHT_SOLID, propagateBlockLight } from '../../../../../lighting/voxelLight';
import { cellOf, columnAt, eachDug, turnFaces } from './columns';
import { CELL_FLAG, COLUMN_FLAG } from './types';
import type { Columns, LeafInput, Placement, RegionalContext, Solid } from './types';

/** Block-light levels a cell of sky loses per block sideways under cover. */
export const SKY_STEP = 2;
/** Sky kept deep under cover, of 255. */
export const SKY_FLOOR = 56;
/** What is left of it below the ground, where neither weather nor daylight goes: 3 percent. */
const SKY_BELOW_GROUND = 8;
const AIR_ABOVE = 2;
/** Layers under the lowest content, so that whatever lies below the volume is rock. */
const ROCK_BELOW = 4;
/** Rows of the volume to a block: a row is one tick of the heights. */
export const ROWS = 2;

export interface LocalVolume {
  /** Cells per side, padding included. */
  readonly size: number;
  readonly pad: number;
  /** World tick of row 0 and the number of rows; both start and end on a block. */
  readonly y0: number;
  readonly height: number;
  /** By `(z * size + x) * height + y`; 0 is air. */
  readonly codes: Uint16Array;
  readonly flags: Uint8Array;
  /** The faces of each cell that stop block light. */
  readonly closed: Uint8Array;
  readonly sky: Uint8Array;
  readonly block: Uint8Array;
  /** 1 where nothing opaque stands above the cell. */
  readonly open: Uint8Array;
}

/** The vertical extent of everything in a leaf, in rows. */
const extentOf = (input: LeafInput, context: RegionalContext) => {
  const { columns, placements } = input;
  let low = Infinity;
  let high = -Infinity;
  for (let at = 0; at < columns.ground.length; at += 1) {
    const ground = columns.ground[at]!;
    if (ground <= context.floorTick) continue;
    low = Math.min(low, ground);
    high = Math.max(high, ground, columns.water[at]!, columns.cover[at]! ? columns.top[at]! : 0);
  }
  let top = high;
  for (const placement of placements) {
    const solid = context.solids.get(placement.packId)!;
    const base = placement.y + ROWS * solid.originY;
    low = Math.min(low, base);
    top = Math.max(top, base + ROWS * solid.size[1]);
  }
  const y0 = ROWS * (Math.floor(low / ROWS) - ROCK_BELOW);
  return { y0, height: ROWS * (Math.ceil(top / ROWS) + AIR_ABOVE) - y0 };
};

interface Cells {
  readonly volume: LocalVolume;
  readonly originX: number;
  readonly originZ: number;
}

/** Ground below, and the bridge decks over it. */
const fillTerrain = ({ volume }: Cells, input: LeafInput, context: RegionalContext): void => {
  const { size, height, y0, codes, closed, pad } = volume;
  const { columns } = input;
  const { soilDepthTicks } = context.ground;
  for (let z = -pad; z < size - pad; z += 1) {
    for (let x = -pad; x < size - pad; x += 1) {
      const at = columnAt(columns, x, z);
      const ground = columns.ground[at]!;
      const base = ((z + pad) * size + x + pad) * height;
      for (let y = 0; y < Math.min(height, ground - y0); y += 1) {
        // Whole blocks under the surface.
        const depth = Math.floor((ground - y0 - 1 - y) / ROWS);
        const below = 2 * depth <= soilDepthTicks ? columns.soil[at]! : columns.rock[at]!;
        const layer = depth === 0 ? columns.surface[at]! : below;
        codes[base + y] = 1 + layer;
        closed[base + y] = LIGHT_SOLID;
      }
      if (!(columns.flags[at]! & COLUMN_FLAG.bridge)) continue;
      const deck = columns.top[at]! - ROWS - y0;
      for (let y = Math.max(0, deck); y < Math.min(height, deck + ROWS); y += 1) {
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
    if (!inside(x, z)) return;
    codes.fill(0, at + Math.max(0, ground + ROWS * layer), at + ground);
    closed.fill(0, at + Math.max(0, ground + ROWS * layer), at + ground);
  });
  for (let index = 0; index < solid.voxels.length; index += 1) {
    const state = solid.voxels[index]!;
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

/** Open cells see all of the sky; it floods sideways under what covers the rest. */
const seeSky = (volume: LocalVolume, columns: Columns, x0 = 0, z0 = 0): void => {
  const { size, pad, height, y0, codes, flags, sky, open } = volume;
  // Light only has to travel under what covers: the flood is shut out of open cells too, and
  // starts at those of them that are beside covered ones.
  const shut = new Uint8Array(codes.length);
  const tops = new Int32Array(size * size);
  for (let column = 0; column < size * size; column += 1) {
    let top = -1;
    for (let y = 0; y < height; y += 1) {
      const at = column * height + y;
      if (!(flags[codes[at]!]! & CELL_FLAG.opaque)) continue;
      shut[at] = 1;
      top = y;
    }
    tops[column] = top;
    open.fill(1, column * height + top + 1, (column + 1) * height);
    shut.fill(1, column * height + top + 1, (column + 1) * height);
  }
  // Only open cells beside a higher column can carry light under anything.
  const seeds: number[] = [];
  for (let column = 0; column < size * size; column += 1) {
    const x = column % size;
    const near = [x > 0 ? -1 : 0, x < size - 1 ? 1 : 0, -size, size];
    const reach = Math.max(...near.map((step) => tops[column + step] ?? -1), tops[column]! + 1);
    for (let y = tops[column]! + 1; y <= Math.min(reach, height - 1); y += 1) {
      seeds.push(column * height + y);
    }
  }
  const level = propagateBlockLight([size, height, size], shut, seeds, SKY_STEP, ROWS);
  for (let column = 0; column < size * size; column += 1) {
    const [x, z] = [(column % size) - pad, Math.floor(column / size) - pad];
    const ground = columns.ground[columnAt(columns, x + x0, z + z0)]! - y0;
    for (let y = 0; y < height; y += 1) {
      const at = column * height + y;
      const kept = y < ground ? SKY_BELOW_GROUND : SKY_FLOOR;
      if (open[at]) sky[at] = 255;
      else if (!shut[at]) sky[at] = kept + Math.round((level[at]! * (255 - kept)) / 15);
    }
  }
};

const blockLight = (volume: LocalVolume, blockMeters: number): void => {
  const { size, height, codes, flags, closed } = volume;
  const seeds: number[] = [];
  for (let at = 0; at < codes.length; at += 1) {
    if (flags[codes[at]!]! & CELL_FLAG.light) seeds.push(at);
  }
  volume.block.set(propagateBlockLight([size, height, size], closed, seeds, blockMeters, ROWS));
};

// Solve the affected columns with one more reach of sources around them.
// A roof change can affect the entire vertical column, including basements.
function updateLight(
  volume: LocalVolume,
  columns: Columns,
  changed: readonly number[],
  blockMeters: number,
) {
  const { size, height } = volume;
  const reach = Math.max(blockReach(SKY_STEP), blockReach(blockMeters));
  const xs = changed.map((at) => at % size);
  const zs = changed.map((at) => Math.floor(at / size));
  const left = Math.max(0, Math.min(...xs) - reach);
  const right = Math.min(size, Math.max(...xs) + reach + 1);
  const front = Math.max(0, Math.min(...zs) - reach);
  const back = Math.min(size, Math.max(...zs) + reach + 1);
  const edge = Math.min(size, Math.max(right - left, back - front) + 2 * reach);
  const x0 = Math.min(size - edge, Math.max(0, left - reach));
  const z0 = Math.min(size - edge, Math.max(0, front - reach));
  const count = edge * edge * height;
  const local = {
    ...volume,
    size: edge,
    codes: new Uint16Array(count),
    block: new Uint8Array(count),
    closed: new Uint8Array(count),
    sky: new Uint8Array(count),
    open: new Uint8Array(count),
  };
  for (let z = 0; z < edge; z++) {
    const at = ((z + z0) * size + x0) * height;
    for (const key of ['codes', 'closed'] as const)
      local[key].set(volume[key].subarray(at, at + edge * height), z * edge * height);
  }
  seeSky(local, columns, x0, z0);
  blockLight(local, blockMeters);
  for (let z = front; z < back; z++) {
    const at = ((z - z0) * edge + left - x0) * height;
    for (const key of ['sky', 'open', 'block'] as const)
      volume[key].set(
        local[key].subarray(at, at + (right - left) * height),
        (z * size + left) * height,
      );
  }
}

export const buildVolume = (
  input: LeafInput,
  context: RegionalContext,
  previous?: LocalVolume,
  changed?: readonly number[],
): LocalVolume => {
  const { side, pad } = input.columns;
  const size = side + 2 * pad;
  const { y0, height } = extentOf(input, context);
  const prior =
    previous && changed?.length && previous.height === height && previous.y0 === y0
      ? previous
      : undefined;
  const count = size * size * height;
  const volume: LocalVolume = {
    size,
    pad,
    y0,
    height,
    codes: new Uint16Array(count),
    flags: context.cells.flags,
    closed: new Uint8Array(count),
    block: prior?.block.slice() ?? new Uint8Array(count),
    sky: prior?.sky.slice() ?? new Uint8Array(count),
    open: prior?.open.slice() ?? new Uint8Array(count),
  };
  const cells = { volume, originX: input.tx * side, originZ: input.tz * side };
  fillTerrain(cells, input, context);
  for (const placement of input.placements) {
    fillPlacement(cells, placement, context.solids.get(placement.packId)!);
  }
  if (prior && changed) updateLight(volume, input.columns, changed, context.blockMeters);
  else {
    seeSky(volume, input.columns);
    blockLight(volume, context.blockMeters);
  }
  return volume;
};

/** The flags of the cell at column `(x, z)` of the tile and world tick `y`; 0 outside. */
export const flagsAt = (volume: LocalVolume, x: number, y: number, z: number): number => {
  const { size, pad, height, y0, codes, flags } = volume;
  const layer = y - y0;
  if (layer < 0 || layer >= height) return 0;
  return flags[codes[((z + pad) * size + x + pad) * height + layer]!]!;
};
