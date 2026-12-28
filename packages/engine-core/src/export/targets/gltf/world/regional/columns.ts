import { cellIndices, readCell } from '../../../../../compiler/structure/bricks';
/**
 * Terrain spans and the independent cover contributed by placements.
 */
import { LIGHT_SOLID, lightFace } from '../../../../../lighting/voxelLight';
import { combine, FULL, NO_SPANS } from './spans';
import { COLUMN_FLAG, LIP_TICKS, NO_WATER } from './types';
import { surfaceRuns, type Run } from '../../../../../compiler/world/regional/volume';
import type { ColumnSkin, Columns, PackedColumns, Light, Placement, Solid } from './types';

/** Shared with the walk and the parent, which can read the same child concurrently.
 * Records are [column, run count, low, high, ...]. Ordinary profiles take no space. */
export function packColumns({ solids, ...columns }: Columns, floor: number): PackedColumns {
  const rows: number[] = [];
  for (let at = 0; at < solids.length; at++) {
    const spans = solids[at];
    if (!spans) continue;
    if (spans.length === 1 && spans[0]!.low === floor && spans[0]!.high === columns.ground[at])
      continue;
    if (!spans.length && columns.ground[at] === floor) continue;
    rows.push(at, spans.length);
    for (const r of spans) rows.push(r.low, r.high);
  }
  if (!rows.length) return columns;
  // Hosts without shared memory build locally.
  const BufferType = globalThis.SharedArrayBuffer ?? ArrayBuffer;
  const profiles = new Int32Array(new BufferType(rows.length * Int32Array.BYTES_PER_ELEMENT));
  profiles.set(rows);
  return { ...columns, profiles };
}

export function eachProfile(
  { profiles }: PackedColumns,
  visit: (column: number, spans: readonly Run[]) => void,
) {
  if (!profiles) return;
  for (let i = 0; i < profiles.length;) {
    const at = profiles[i++]!,
      count = profiles[i++]!;
    const spans: Run[] = [];
    for (let j = 0; j < count; j++) spans.push({ low: profiles[i++]!, high: profiles[i++]! });
    visit(at, spans);
  }
}

export function fillProfiles(columns: Columns, floor: number) {
  const surface = surfaceRuns(floor);
  for (let i = 0; i < columns.ground.length; i++) columns.solids[i] ??= surface(columns.ground[i]!);
  return columns;
}

export function expandColumns(packed: PackedColumns): Columns {
  const solids: (readonly Run[])[] = [];
  eachProfile(packed, (at, spans) => {
    solids[at] = spans;
  });
  const { profiles, ...columns } = packed;
  return { ...columns, solids };
}

/** A prop no higher than this, in ticks, does not count in the columns. */
const COARSE_PROP_TICKS = 4;

export const createColumns = (side: number, pad: number): Columns => {
  const count = (side + 2 * pad) ** 2;
  return {
    side,
    pad,
    strata: new Map(),
    soilDepth: new Uint16Array(count),
    ground: new Int16Array(count),
    sky: new Uint8Array(count).fill(255),
    solids: [],
    surface: new Uint8Array(count),
    surfaceId: new Uint8Array(count),
    soilId: new Uint8Array(count),
    rockId: new Uint8Array(count),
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
export function groundBand(skin: ColumnSkin, high: number, tick: number, lip = skin.lip) {
  const depth = high - tick;
  if (depth <= LIP_TICKS) return { layer: lip, owner: skin.surfaceId };
  if (depth <= LIP_TICKS + skin.soilDepth) return { layer: skin.soil, owner: skin.soilId };
  const bed = rockAt(skin, tick);
  return { layer: bed.rock, owner: bed.rockId };
}

export function skinAt(c: Columns, i: number, high: number): ColumnSkin {
  const strata = c.strata.get(i)?.get(high);
  if (strata && high !== c.ground[i]) return strata;
  return {
    surface: c.surface[i]!,
    surfaceId: c.surfaceId[i]!,
    lip: c.lip[i]!,
    soil: c.soil[i]!,
    soilId: c.soilId[i]!,
    rock: c.rock[i]!,
    rockId: c.rockId[i]!,
    soilDepth: c.soilDepth[i]!,
    beds: strata?.rockId === c.rockId[i] ? strata?.beds : undefined,
  };
}

export function rockAt(skin: ColumnSkin, tick: number) {
  const beds = skin.beds;
  if (!beds) return skin;
  let start = 0,
    end = beds.length;
  while (start < end) {
    const mid = (start + end) >>> 1;
    if (tick < beds[mid]!.high) start = mid + 1;
    else end = mid;
  }
  return beds[start - 1] ?? skin;
}

const holds = (columns: Columns, x: number, z: number): boolean => {
  const end = columns.side + columns.pad;
  return x >= -columns.pad && x < end && z >= -columns.pad && z < end;
};

const COLUMN_ARRAYS = [
  'ground',
  'sky',
  'surface',
  'soilDepth',
  'surfaceId',
  'soilId',
  'rockId',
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

/** Copies a run of columns from one square to another. */
export const copyRun = (
  from: Columns,
  at: number,
  to: Columns,
  toAt: number,
  length: number,
): void => {
  for (const name of COLUMN_ARRAYS) to[name].set(from[name].subarray(at, at + length), toAt);
  for (let step = 0; step < length; step += 1) {
    const layers = from.strata.get(at + step);
    if (layers) to.strata.set(toAt + step, layers);
    to.spans[toAt + step] = from.spans[at + step]!;
    if (from.solids[at + step]) to.solids[toAt + step] = from.solids[at + step]!;
  }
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
  const [width, , depth] = solid.size;
  const lights: Light[] = [];
  for (const index of cellIndices(solid.voxels, 1)) {
    const state = readCell(solid.voxels, index);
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
    const bottom = placement.y + 2 * layer;
    columns.ground[at] = Math.min(columns.ground[at]!, bottom);
    columns.solids[at] = columns.solids[at]!.flatMap(({ low, high }) => {
      if (high <= bottom || low >= placement.y) return [{ low, high }];
      const left = low < bottom ? [{ low, high: bottom }] : [];
      if (high > placement.y) left.push({ low: placement.y, high });
      return left;
    });
  });
