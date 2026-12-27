/**
 * Column records of a square and what placements put into them. A column is solid from the floor
 * of the world up to its ground, and may hold spans over it.
 */
import { LIGHT_SOLID, lightFace } from '../../../../../lighting/voxelLight';
import { combine, FULL, NO_SPANS, type Stack } from './spans';
import { COLUMN_FLAG, LIP_TICKS, NO_WATER } from './types';
import type { Columns, Light, Placement, Solid } from './types';

/** A prop no higher than this, in ticks, does not count in the columns. */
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
    waterKind: new Uint8Array(count),
    flags: new Uint8Array(count),
    spans: new Array(count).fill(NO_SPANS),
    cover: new Uint8Array(count),
    base: new Int16Array(count),
    top: new Int16Array(count),
    roof: new Uint8Array(count),
    wall: new Uint8Array(count),
  };
};

/** `x` and `z` count from the first column of the tile, without its padding. */
export const columnAt = (columns: Columns, x: number, z: number): number =>
  (z + columns.pad) * (columns.side + 2 * columns.pad) + x + columns.pad;

/** Depth in ticks from the exposed top, including partial blocks of soil. */
export const groundLayer = (
  columns: Columns,
  at: number,
  depth: number,
  soilDepthTicks: number,
  skin: 'surface' | 'lip',
): number => {
  if (depth <= LIP_TICKS) return columns[skin][at]!;
  return depth <= LIP_TICKS + soilDepthTicks ? columns.soil[at]! : columns.rock[at]!;
};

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
  'waterKind',
  'flags',
  'cover',
  'base',
  'top',
  'roof',
  'wall',
] as const;

// Terrain edits change ground and surface. Structure edits can also move an
// enclosing span beyond the edited column. Prop lights and bridge decks are fixed.
export function sameCover(old: Columns, next: Columns) {
  for (const key of COLUMN_ARRAYS) {
    if (old[key].some((n, i) => n !== next[key][i])) return false;
  }
  return old.spans.every((stack, i) => sameStack(stack, next.spans[i]!));
}

export const sameStack = (stack: Stack, other: Stack) =>
  stack === other ||
  (stack.length === other.length &&
    stack.every(
      ({ low, high, share }, j) =>
        low === other[j]!.low && high === other[j]!.high && share === other[j]!.share,
    ));

/** Copies a run of columns from one square to another. */
export const copyRun = (
  from: Columns,
  at: number,
  to: Columns,
  toAt: number,
  length: number,
): void => {
  for (const name of COLUMN_ARRAYS) to[name].set(from[name].subarray(at, at + length), toAt);
  for (let step = 0; step < length; step += 1) to.spans[toAt + step] = from.spans[at + step]!;
};

/** The tile without its padding. */
export const coreOf = (columns: Columns): Columns => {
  const core = createColumns(columns.side, 0);
  // Read across tile edges before dropping the padding, including any terrain edits.
  const { side, ground } = columns;
  const stride = side + 2 * columns.pad;
  const offsets = [-1, 1, -stride, stride];
  for (let z = 0; z < side; z += 1) {
    const row = columnAt(columns, 0, z);
    copyRun(columns, row, core, z * side, side);
    for (let x = 0; x < side; x += 1) {
      const at = row + x;
      if (offsets.some((d) => Math.abs(ground[at]! - ground[at + d]!) > LIP_TICKS)) {
        const i = z * side + x;
        core.flags[i] = core.flags[i]! | COLUMN_FLAG.steep;
      }
    }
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

/** Whether a placement counts in the columns, for the light and the estimate of a parent. */
const covers = (placement: Placement, solid: Solid): boolean =>
  placement.kind === 'structure' ||
  (placement.kind === 'prop' && placement.heightTicks > COARSE_PROP_TICKS && !emits(solid));

/** Puts a structure or tall prop into the spans of the columns it stands in. */
export const stampCover = (
  columns: Columns,
  originX: number,
  originZ: number,
  placement: Placement,
  solid: Solid,
): void => {
  if (!covers(placement, solid)) return;
  const [width] = solid.size;
  const base = placement.y + 2 * solid.originY;
  solid.stacks.forEach((stack, column) => {
    if (stack.length === 0) return;
    const [wx, wz] = cellOf(placement, column % width, Math.floor(column / width));
    const x = wx - originX;
    const z = wz - originZ;
    if (!holds(columns, x, z)) return;
    const at = columnAt(columns, x, z);
    if (columns.flags[at]! & COLUMN_FLAG.bridge) return;
    const placed = stack.map((s) => ({ ...s, low: base + 2 * s.low, high: base + 2 * s.high }));
    const top = placed[placed.length - 1]!.high;
    columns.top[at] = columns.cover[at]! > 0 ? Math.max(columns.top[at]!, top) : top;
    columns.cover[at] = FULL;
    columns.spans[at] = combine([columns.spans[at]!, placed], 1);
  });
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
 * the ground stays whole and hides the basement.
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
