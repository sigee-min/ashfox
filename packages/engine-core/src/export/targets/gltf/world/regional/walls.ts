/**
 * The upright faces of a tile, merged along each line of columns. A column shows what its
 * neighbour does not cover. Past the tile there is no neighbour, so a tile closes its own border
 * down to the floor and joins any other level without a crack. Water closes only inside a tile.
 */
import { packWaterDepth } from '../worldBuffer';
import { CLASSES } from './bake';
import { columnAt } from './columns';
import { lightClass, maxRunOf, solidFace, waterFace } from './faces';
import type { Facing, TileMesh } from './faces';
import { COLUMN_FLAG, NO_WATER } from './types';
import type { Columns } from './types';

/** Height in ticks of the face of the top block, which shows the side of its surface. */
const LIP_TICKS = 2;
/** Light left at the foot of a wall that meets ground. */
const FOOT_SHADE = 0.8;

interface Side {
  readonly facing: Facing;
  readonly dx: number;
  readonly dz: number;
}

const SIDES: readonly Side[] = [
  { facing: 'east', dx: 1, dz: 0 },
  { facing: 'west', dx: -1, dz: 0 },
  { facing: 'south', dx: 0, dz: 1 },
  { facing: 'north', dx: 0, dz: -1 },
];

/** One upright span of a face as a single number, so that equal spans of a line merge. */
const spanKey = (y0: number, y1: number, layer: number, foot: boolean): number =>
  (((y0 + 32768) * 65536 + y1 + 32768) * 256 + layer) * 2 + Number(foot);

/**
 * Joins equal keys of consecutive positions of a line into runs. A key carries its light class
 * below `CLASSES`; class 0 is a face that stays one column wide.
 */
const runs = (
  length: number,
  maxRun: number,
  keysAt: (position: number) => readonly number[],
  emit: (key: number, from: number, to: number) => void,
): void => {
  const open = new Map<number, number>();
  for (let position = 0; position <= length; position += 1) {
    const keys = position < length ? keysAt(position) : [];
    for (const [key, from] of open) {
      if (keys.includes(key) && key % CLASSES !== 0 && position - from < maxRun) continue;
      emit(key, from, position);
      open.delete(key);
    }
    for (const key of keys) if (!open.has(key)) open.set(key, position);
  }
};

interface Range {
  readonly low: number;
  readonly high: number;
}

/** The parts of `range` that no other range covers. */
const uncovered = (range: Range, others: readonly Range[]): Range[] =>
  others.reduce<Range[]>(
    (parts, other) =>
      parts.flatMap(({ low, high }) => {
        if (other.high <= low || other.low >= high) return [{ low, high }];
        const below = other.low > low ? [{ low, high: other.low }] : [];
        const above = other.high < high ? [{ low: other.high, high }] : [];
        return [...below, ...above];
      }),
    [range],
  );

const coverOf = (columns: Columns, at: number): Range | null => {
  if (!columns.cover[at]) return null;
  const low = Math.max(columns.base[at]!, columns.ground[at]!);
  return columns.top[at]! > low ? { low, high: columns.top[at]! } : null;
};

const solidKeys = (mesh: TileMesh, columns: Columns, x: number, z: number, side: Side) => {
  const { floorTick, contact } = mesh.spec;
  const at = columnAt(columns, x, z);
  if (columns.flags[at]! & COLUMN_FLAG.empty) return [];
  const nx = x + side.dx;
  const nz = z + side.dz;
  const inside = nx >= 0 && nx < mesh.side && nz >= 0 && nz < mesh.side;
  const others: Range[] = [];
  let foot = Number.NaN;
  if (inside && !(columns.flags[columnAt(columns, nx, nz)]! & COLUMN_FLAG.empty)) {
    const next = columnAt(columns, nx, nz);
    foot = columns.ground[next]!;
    others.push({ low: floorTick, high: foot });
    const cover = coverOf(columns, next);
    if (cover) others.push(cover);
  }
  const ground = columns.ground[at]!;
  const keys: number[] = [];
  const add = (low: number, high: number, layer: number) => {
    if (high > low) keys.push(spanKey(low, high, layer, contact && low === foot));
  };
  const lip = ground - LIP_TICKS;
  const soil = lip - mesh.spec.soilDepthTicks;
  for (const { low, high } of uncovered({ low: floorTick, high: ground }, others)) {
    add(low, Math.min(high, soil), columns.rock[at]!);
    add(Math.max(low, soil), Math.min(high, lip), columns.soil[at]!);
    add(Math.max(low, lip), high, columns.lip[at]!);
  }
  const cover = coverOf(columns, at);
  // The upright side of a roof step is roof: one block of it for each block across the column.
  const eave = columns.top[at]! - 2 * mesh.spec.cell;
  for (const { low, high } of cover ? uncovered(cover, others) : []) {
    add(low, Math.min(high, eave), columns.wall[at]!);
    add(Math.max(low, eave), high, columns.roof[at]!);
  }
  return keys;
};

/**
 * Water that stands higher than what is beside it. A finest tile holds the columns past its border,
 * so it closes a step of water there too; a parent does not.
 */
const waterKeys = (mesh: TileMesh, columns: Columns, x: number, z: number, side: Side) => {
  const nx = x + side.dx;
  const nz = z + side.dz;
  const inside = nx >= 0 && nx < mesh.side && nz >= 0 && nz < mesh.side;
  if (!inside && !mesh.spec.contact) return [];
  const at = columnAt(columns, x, z);
  const water = columns.water[at]!;
  if (water === NO_WATER || water <= columns.ground[at]!) return [];
  const next = columnAt(columns, nx, nz);
  // Past the world there is only the floor.
  if (columns.ground[next]! <= mesh.spec.floorTick) return [];
  const beside = Math.max(columns.water[next]!, columns.ground[next]!);
  if (water <= beside) return [];
  const marine = (columns.flags[at]! & COLUMN_FLAG.marine) > 0;
  return [spanKey(Math.max(beside, columns.ground[at]!), water, 0, marine)];
};

const meshLine = (mesh: TileMesh, columns: Columns, side: Side, line: number): void => {
  const alongZ = side.dx !== 0;
  const cellOf = (position: number) =>
    alongZ ? ([line, position] as const) : ([position, line] as const);
  const plane = line + Number(side.dx + side.dz > 0);
  const faceOf = (span: number, from: number, to: number) => {
    const spans = Math.floor(span / 512);
    const y0 = Math.floor(spans / 65536) - 32768;
    const y1 = (spans % 65536) - 32768;
    return { facing: side.facing, at: plane, a0: from, a1: to, b0: y0, b1: y1 };
  };
  const emit = (water: boolean) => (keyed: number, from: number, to: number) => {
    const key = Math.floor(keyed / CLASSES);
    const face = faceOf(key, from, to);
    const { b0: y0, b1: y1 } = face;
    if (water) {
      const depth = (y1 - y0) * mesh.spec.blockMeters * 0.5;
      waterFace(mesh, face, packWaterDepth(depth, key % 2));
      return;
    }
    const low = key % 2 ? FOOT_SHADE : 1;
    solidFace(mesh, face, Math.floor(key / 2) % 256, [low, low, 1, 1]);
  };
  const maxRun = maxRunOf(mesh.spec);
  const solid = (position: number) =>
    solidKeys(mesh, columns, ...cellOf(position), side).map(
      (key) => key * CLASSES + lightClass(mesh, faceOf(key, position, position + 1)),
    );
  const wet = (position: number) =>
    waterKeys(mesh, columns, ...cellOf(position), side).map((key) => key * CLASSES + 1);
  runs(mesh.side, maxRun, solid, emit(false));
  runs(mesh.side, maxRun, wet, emit(true));
};

export const meshWalls = (mesh: TileMesh, columns: Columns): void => {
  for (const side of SIDES) {
    for (let line = 0; line < mesh.side; line += 1) meshLine(mesh, columns, side, line);
  }
};
