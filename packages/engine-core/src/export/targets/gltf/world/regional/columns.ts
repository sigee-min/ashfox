/**
 * Column records of a square and what placements put into them. A column is solid from the floor
 * of the world up to its ground, and may hold one covered span over it.
 */
import { LIGHT_SOLID, lightFace } from '../../../../../lighting/voxelLight';
import { COLUMN_FLAG, NO_WATER } from './types';
import type { Columns, Light, Placement, Solid } from './types';

/** A prop no higher than this, in ticks, disappears in the coarser levels. */
const COARSE_PROP_TICKS = 4;

export const createColumns = (side: number, pad: number): Columns => {
  const count = (side + 2 * pad) ** 2;
  return {
    side,
    pad,
    ground: new Int16Array(count),
    surface: new Uint8Array(count),
    lip: new Uint8Array(count),
    soil: new Uint8Array(count),
    rock: new Uint8Array(count),
    water: new Int16Array(count).fill(NO_WATER),
    flags: new Uint8Array(count),
    cover: new Uint8Array(count),
    base: new Int16Array(count),
    top: new Int16Array(count),
    roof: new Uint8Array(count),
    wall: new Uint8Array(count),
    rank: new Uint8Array(count),
  };
};

/** `x` and `z` count from the first column of the tile, without its padding. */
export const columnAt = (columns: Columns, x: number, z: number): number =>
  (z + columns.pad) * (columns.side + 2 * columns.pad) + x + columns.pad;

const holds = (columns: Columns, x: number, z: number): boolean => {
  const end = columns.side + columns.pad;
  return x >= -columns.pad && x < end && z >= -columns.pad && z < end;
};

const COLUMN_ARRAYS = [
  'ground',
  'surface',
  'lip',
  'soil',
  'rock',
  'water',
  'flags',
  'cover',
  'base',
  'top',
  'roof',
  'wall',
  'rank',
] as const;

/** Copies a run of columns from one square to another. */
export const copyRun = (
  from: Columns,
  at: number,
  to: Columns,
  toAt: number,
  length: number,
): void => {
  for (const name of COLUMN_ARRAYS) to[name].set(from[name].subarray(at, at + length), toAt);
};

/** The tile without its padding. */
export const coreOf = (columns: Columns): Columns => {
  const core = createColumns(columns.side, 0);
  for (let z = 0; z < columns.side; z += 1) {
    copyRun(columns, columnAt(columns, 0, z), core, columnAt(core, 0, z), columns.side);
  }
  return core;
};

/** A step from the anchor after the quarter turns of a placement. */
export const turned = (dx: number, dz: number, turn: number): readonly [number, number] =>
  turn === 0 ? [dx, dz] : turn === 1 ? [dz, -dx] : turn === 2 ? [-dx, -dz] : [-dz, dx];

/** The closed faces of a grid cell as it stands after the quarter turns of a placement. */
export const turnFaces = (closed: number, turn: number): number => {
  let out = closed & (LIGHT_SOLID | lightFace(1, 0) | lightFace(1, 1));
  for (let face = 0; face < 4; face += 1) {
    const [axis, high] = [face < 2 ? 0 : 2, face & 1];
    if (!(closed & lightFace(axis, high))) continue;
    const step = high ? 1 : -1;
    const [x, z] = turned(axis ? 0 : step, axis ? step : 0, turn);
    out |= lightFace(x ? 0 : 2, Number(x + z > 0));
  }
  return out;
};

/** World cell of the grid column `(sx, sz)` of a placement. */
export const cellOf = (placement: Placement, sx: number, sz: number): readonly [number, number] => {
  const dx = sx + 0.5 - placement.pivot[0];
  const dz = sz + 0.5 - placement.pivot[1];
  const [rx, rz] = turned(dx, dz, placement.turn);
  return [Math.floor(placement.anchor[0] + rx), Math.floor(placement.anchor[1] + rz)];
};

const emits = (solid: Solid): boolean => solid.light.includes(1);

/** Whether a placement stays visible as part of the coarser levels. */
const covers = (placement: Placement, solid: Solid): boolean =>
  placement.kind === 'structure' ||
  (placement.kind === 'prop' && placement.heightTicks > COARSE_PROP_TICKS && !emits(solid));

interface Span {
  readonly low: number;
  readonly high: number;
}

/** The filled layers of a grid column from the ground up. */
const spanOf = (solid: Solid, sx: number, sz: number): Span | null => {
  const [width, height, depth] = solid.size;
  let low = -1;
  let high = -1;
  for (let y = Math.max(0, -solid.originY); y < height; y += 1) {
    if (solid.voxels[(y * depth + sz) * width + sx]! <= 0) continue;
    if (low < 0) low = y;
    high = y;
  }
  return low < 0 ? null : { low, high };
};

/** The state of the highest filled cell at or below layer `y`. */
const stateBelow = (solid: Solid, sx: number, y: number, sz: number): number => {
  const [width, , depth] = solid.size;
  let layer = y;
  while (solid.voxels[(layer * depth + sz) * width + sx]! <= 0) layer -= 1;
  return solid.voxels[(layer * depth + sz) * width + sx]!;
};

/** What a column shows from the side: its leaves where it has any, else its middle. */
const sideState = (solid: Solid, sx: number, sz: number, { low, high }: Span): number => {
  for (let y = high; y >= low; y -= 1) {
    const state = stateBelow(solid, sx, y, sz);
    if (solid.foliage[state]) return state;
  }
  return stateBelow(solid, sx, (low + high) >> 1, sz);
};

const coverColumn = (columns: Columns, at: number, base: number, top: number): boolean => {
  const covered = columns.cover[at]! > 0;
  const higher = !covered || top > columns.top[at]!;
  columns.base[at] = covered ? Math.min(columns.base[at]!, base) : base;
  if (higher) columns.top[at] = top;
  columns.cover[at] = 255;
  return higher;
};

/** Puts a structure or tall prop into the covered spans of the columns it stands in. */
export const stampCover = (
  columns: Columns,
  originX: number,
  originZ: number,
  placement: Placement,
  solid: Solid,
): void => {
  if (!covers(placement, solid)) return;
  const [width, , depth] = solid.size;
  for (let sz = 0; sz < depth; sz += 1) {
    for (let sx = 0; sx < width; sx += 1) {
      const span = spanOf(solid, sx, sz);
      if (!span) continue;
      const [wx, wz] = cellOf(placement, sx, sz);
      const x = wx - originX;
      const z = wz - originZ;
      if (!holds(columns, x, z)) continue;
      const at = columnAt(columns, x, z);
      if (columns.flags[at]! & COLUMN_FLAG.bridge) continue;
      const tick = placement.y + 2 * solid.originY;
      if (!coverColumn(columns, at, tick + 2 * span.low, tick + 2 * span.high + 2)) continue;
      columns.roof[at] = solid.top[stateBelow(solid, sx, span.high, sz)]!;
      columns.wall[at] = solid.side[sideState(solid, sx, sz, span)]!;
    }
  }
};

/** The lamps of a prop: one record per light cell. */
export const lightsOf = (placement: Placement, solid: Solid): Light[] => {
  if (placement.kind !== 'prop' || !emits(solid)) return [];
  const [width, height, depth] = solid.size;
  const lights: Light[] = [];
  for (let index = 0; index < width * height * depth; index += 1) {
    const state = solid.voxels[index]!;
    if (state <= 0 || !solid.light[state]) continue;
    const layer = Math.floor(index / (width * depth)) + solid.originY;
    const [x, z] = cellOf(placement, index % width, Math.floor(index / width) % depth);
    lights.push({ x, z, y: placement.y + 2 * layer });
  }
  return lights;
};

/** Each column of the world where a structure reaches into the ground, with how deep in cells. */
export const eachDug = (
  placement: Placement,
  solid: Solid,
  visit: (wx: number, wz: number, layer: number) => void,
): void => {
  if (placement.kind !== 'structure' || solid.originY >= 0) return;
  const width = solid.size[0];
  solid.dig.forEach((layer, column) => {
    if (layer >= 0) return;
    const [wx, wz] = cellOf(placement, column % width, Math.floor(column / width));
    visit(wx, wz, layer);
  });
};

/**
 * Lowers the ground under the basement of a structure. Only the finest mesh takes it: further away
 * the ground stays whole under the covered spans.
 */
export const digBasement = (
  columns: Columns,
  originX: number,
  originZ: number,
  placement: Placement,
  solid: Solid,
): void =>
  eachDug(placement, solid, (wx, wz, layer) => {
    const x = wx - originX;
    const z = wz - originZ;
    if (!holds(columns, x, z)) return;
    const at = columnAt(columns, x, z);
    columns.ground[at] = Math.min(columns.ground[at]!, placement.y + 2 * layer);
  });
