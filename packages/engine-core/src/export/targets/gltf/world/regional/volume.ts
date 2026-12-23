/**
 * The local volume of a finest tile: one code per cell of one block over the padded columns, and
 * how much sky each open cell sees. Light, bricks, navigation and basements all read it.
 */
import { LIGHT_SOLID, propagateBlockLight } from '../../../../../lighting/voxelLight';
import { cellOf, columnAt, eachDug, turnFaces } from './columns';
import { CELL_FLAG, COLUMN_FLAG } from './types';
import type { LeafInput, Placement, RegionalContext, Solid } from './types';

/** Block-light levels a cell of sky loses per block sideways under cover. */
const SKY_STEP = 2;
/** Sky kept deep under cover, of 255. */
export const SKY_FLOOR = 56;
const AIR_ABOVE = 2;
/** Layers under the lowest content, so that whatever lies below the volume is rock. */
const ROCK_BELOW = 4;

export interface LocalVolume {
  /** Cells per side, padding included. */
  readonly size: number;
  readonly pad: number;
  /** World cell of layer 0. */
  readonly y0: number;
  readonly height: number;
  /** By `(z * size + x) * height + y`; 0 is air. */
  readonly codes: Uint16Array;
  readonly flags: Uint8Array;
  /** The faces of each cell that stop block light. */
  readonly closed: Uint8Array;
  /** The lamp groups that placements put into the volume, by placement id and group id. */
  readonly rooms: readonly VolumeLamps[];
  /** Cells whose light belongs to a room and is no outdoor lamp. */
  readonly roomed: ReadonlySet<number>;
  readonly sky: Uint8Array;
  /** 1 where nothing opaque stands above the cell. */
  readonly open: Uint8Array;
}

export interface VolumeLamps {
  readonly placement: string;
  readonly group: string;
  readonly seeds: readonly number[];
}

/** The vertical extent of everything in a leaf, in cells. */
const extentOf = (input: LeafInput, context: RegionalContext) => {
  const { columns, placements } = input;
  let low = Infinity;
  let high = -Infinity;
  for (let at = 0; at < columns.ground.length; at += 1) {
    const ground = columns.ground[at]!;
    if (ground <= context.floorTick) continue;
    low = Math.min(low, ground >> 1);
    high = Math.max(high, ground, columns.water[at]!, columns.cover[at]! ? columns.top[at]! : 0);
  }
  let top = Math.ceil(high / 2);
  for (const placement of placements) {
    const solid = context.solids.get(placement.packId)!;
    const base = (placement.y >> 1) + solid.originY;
    low = Math.min(low, base);
    top = Math.max(top, base + solid.size[1]);
  }
  return { y0: low - ROCK_BELOW, height: top + AIR_ABOVE - low + ROCK_BELOW };
};

interface Cells {
  readonly volume: LocalVolume;
  readonly originX: number;
  readonly originZ: number;
}

/** The volume cell of a voxel of a placed solid, or -1 outside the volume. */
const cellAt = (
  { volume, originX, originZ }: Cells,
  placement: Placement,
  solid: Solid,
  index: number,
): number => {
  const { size, height, y0, pad } = volume;
  const [width, , depth] = solid.size;
  const [wx, wz] = cellOf(placement, index % width, Math.floor(index / width) % depth);
  const [x, z] = [wx - originX + pad, wz - originZ + pad];
  const y = (placement.y >> 1) + solid.originY - y0 + Math.floor(index / (width * depth));
  const inside = x >= 0 && x < size && z >= 0 && z < size && y >= 0 && y < height;
  return inside ? (z * size + x) * height + y : -1;
};

/** The indoor lamps of a placement, one entry for each group that stands in the volume. */
const roomLampsOf = (cells: Cells, placement: Placement, solid: Solid): readonly VolumeLamps[] => {
  const { groups, sources } = solid.lamps!;
  return groups.flatMap((group, at) => {
    const seeds = sources
      .filter((source) => source.group === at)
      .map((source) => cellAt(cells, placement, solid, source.at))
      .filter((cell) => cell >= 0);
    return seeds.length > 0 ? [{ placement: placement.id, group, seeds }] : [];
  });
};

/** Ground below, and the bridge decks over it. */
const fillTerrain = ({ volume }: Cells, input: LeafInput, context: RegionalContext): void => {
  const { size, height, y0, codes, closed, pad } = volume;
  const { columns } = input;
  const { soilDepthTicks } = context.ground;
  for (let z = -pad; z < size - pad; z += 1) {
    for (let x = -pad; x < size - pad; x += 1) {
      const at = columnAt(columns, x, z);
      const ground = columns.ground[at]! >> 1;
      const base = ((z + pad) * size + x + pad) * height;
      for (let y = 0; y < Math.min(height, ground - y0); y += 1) {
        const depth = ground - y0 - 1 - y;
        const below = 2 * depth <= soilDepthTicks ? columns.soil[at]! : columns.rock[at]!;
        const layer = depth === 0 ? columns.surface[at]! : below;
        codes[base + y] = 1 + layer;
        closed[base + y] = LIGHT_SOLID;
      }
      if (!(columns.flags[at]! & COLUMN_FLAG.bridge)) continue;
      const deck = (columns.top[at]! >> 1) - 1 - y0;
      if (deck < 0 || deck >= height) continue;
      codes[base + deck] = 1 + columns.roof[at]!;
      closed[base + deck] = LIGHT_SOLID;
    }
  }
};

/** A structure or prop, cell by cell; a basement takes the ground of its footprint first. */
const fillPlacement = (cells: Cells, placement: Placement, solid: Solid): void => {
  const { volume, originX, originZ } = cells;
  const { size, height, y0, codes, closed, pad } = volume;
  const inside = (x: number, z: number) => x >= 0 && x < size && z >= 0 && z < size;
  eachDug(placement, solid, (wx, wz, layer) => {
    const [x, z] = [wx - originX + pad, wz - originZ + pad];
    const at = (z * size + x) * height;
    const ground = (placement.y >> 1) - y0;
    if (!inside(x, z)) return;
    codes.fill(0, at + Math.max(0, ground + layer), at + ground);
    closed.fill(0, at + Math.max(0, ground + layer), at + ground);
  });
  for (let index = 0; index < solid.voxels.length; index += 1) {
    const state = solid.voxels[index]!;
    if (state <= 0 || !solid.code[state]) continue;
    const at = cellAt(cells, placement, solid, index);
    if (at < 0) continue;
    codes[at] = solid.code[state]!;
    closed[at] = turnFaces(solid.closed[state]!, placement.turn);
  }
};

/** Open cells see all of the sky; it floods sideways under what covers the rest. */
const seeSky = (volume: LocalVolume): void => {
  const { size, height, codes, flags, sky, open } = volume;
  const opaque = new Uint8Array(codes.length);
  const tops = new Int32Array(size * size);
  for (let column = 0; column < size * size; column += 1) {
    let top = -1;
    for (let y = 0; y < height; y += 1) {
      const at = column * height + y;
      if (!(flags[codes[at]!]! & CELL_FLAG.opaque)) continue;
      opaque[at] = 1;
      top = y;
    }
    tops[column] = top;
    open.fill(1, column * height + top + 1, (column + 1) * height);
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
  const level = propagateBlockLight([size, height, size], opaque, seeds, SKY_STEP);
  for (let at = 0; at < sky.length; at += 1) {
    if (opaque[at]) continue;
    sky[at] = open[at] ? 255 : SKY_FLOOR + Math.round((level[at]! * (255 - SKY_FLOOR)) / 15);
  }
};

export const buildVolume = (input: LeafInput, context: RegionalContext): LocalVolume => {
  const { side, pad } = input.columns;
  const size = side + 2 * pad;
  const { y0, height } = extentOf(input, context);
  const count = size * size * height;
  const rooms: VolumeLamps[] = [];
  const roomed = new Set<number>();
  const volume: LocalVolume = {
    rooms,
    roomed,
    size,
    pad,
    y0,
    height,
    codes: new Uint16Array(count),
    flags: context.cells.flags,
    closed: new Uint8Array(count),
    sky: new Uint8Array(count),
    open: new Uint8Array(count),
  };
  const cells = { volume, originX: input.tx * side, originZ: input.tz * side };
  fillTerrain(cells, input, context);
  for (const placement of input.placements) {
    const solid = context.solids.get(placement.packId)!;
    fillPlacement(cells, placement, solid);
    if (!solid.lamps) continue;
    rooms.push(...roomLampsOf(cells, placement, solid));
    for (const index of solid.lamps.indoor) roomed.add(cellAt(cells, placement, solid, index));
  }
  const nameOf = ({ placement, group }: VolumeLamps) => `${placement}/${group}`;
  rooms.sort((a, b) => (nameOf(a) < nameOf(b) ? -1 : 1));
  seeSky(volume);
  return volume;
};

/** The flags of the cell at column `(x, z)` of the tile and world cell `y`; 0 outside. */
export const flagsAt = (volume: LocalVolume, x: number, y: number, z: number): number => {
  const { size, pad, height, y0, codes, flags } = volume;
  const layer = y - y0;
  if (layer < 0 || layer >= height) return 0;
  return flags[codes[((z + pad) * size + x + pad) * height + layer]!]!;
};
