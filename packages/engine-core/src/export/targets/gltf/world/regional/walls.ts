/**
 * The upright faces of a tile, merged along each line of columns. A column shows what its
 * neighbour does not cover. A finest tile knows the columns past its border: what stands over
 * them is a real step, what stands behind them a closing wall, which only shows while the
 * neighbour is drawn coarser or not at all. A parent knows nothing past its border and shows its
 * whole side down to the floor. Either way a tile closes its own border and no level leaves a
 * crack.
 */
import { CLASSES } from './bake';
import { skinAt, columnAt } from './columns';
import { lightClass, maxRunOf, solidFace, waterFace } from './faces';
import type { TileMesh } from './faces';
import { COLUMN_FLAG, LIP_TICKS, NO_WATER } from './types';
import type { RegionalSide } from '../../../../../../../library/sdk/spec/regionalIndex';
import type { Columns } from './types';

/** Light left at the foot of a wall that meets ground. */
const FOOT_SHADE = 0.8;
const NONE: readonly number[] = [];

interface Side {
  readonly facing: RegionalSide;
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
const spanKey = (y0: number, y1: number, layer: number, foot: boolean, top?: number): number => {
  // The two heights, layer, foot and light already use 53 bits. Negative spans are shifted
  // lips. Their two ends are at most two ticks below the column top, even after clipping.
  const span =
    top === undefined
      ? (y0 + 32768) * 65536 + y1 + 32768
      : -((top + 32768) * 8 + (top - y0) * 2 + top - y1);
  return (span * 256 + layer) * 2 + Number(foot);
};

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
    const keys = position < length ? keysAt(position) : NONE;
    if (!keys.length && !open.size) continue;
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

interface Band extends Range {
  readonly top?: number;
  readonly layer: number;
  readonly deck?: boolean;
}

/** The upright spans of one side of a column, as keys of its line. */
interface ColumnSide {
  /** What the neighbour leaves to be seen. */
  readonly deck: readonly number[];
  readonly shown: readonly number[];
  /** On the border of a finest tile, what stands behind the neighbour's column. */
  readonly under: readonly number[];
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

/** The upright surface of a column from the floor up: rock, soil and lip, then what covers it. */
const bandsOf = (mesh: TileMesh, columns: Columns, at: number, steps: boolean): Band[] => {
  const { cell } = mesh.spec;
  const bands: Band[] = [];
  for (const { low: floorTick, high: ground } of columns.solids[at]!) {
    const lip = ground - LIP_TICKS * (steps ? cell : 1);
    const skin = skinAt(columns, at, ground);
    const soil = lip - skin.soilDepth;
    let high = soil,
      layer = skin.rock;
    for (const bed of skin.beds ?? []) {
      bands.push({ low: Math.max(floorTick, bed.high), high, layer });
      high = Math.min(high, bed.high);
      layer = bed.rock;
    }
    bands.push(
      { low: floorTick, high, layer },
      { low: Math.max(floorTick, soil), high: lip, layer: skin.soil },
      {
        low: Math.max(floorTick, lip),
        high: ground,
        layer: steps ? skin.surface : skin.lip,
        top: steps || Number.isInteger((ground * mesh.spec.blockMeters) / 2) ? undefined : ground,
      },
    );
  }
  const cover = coverOf(columns, at);
  if (cover) {
    // The upright side of a roof step is roof: one block of it for each block across the column.
    const eave = cover.high - 2 * cell;
    bands.push(
      { low: cover.low, high: Math.min(cover.high, eave), deck: true, layer: columns.wall[at]! },
      { low: Math.max(cover.low, eave), high: cover.high, deck: true, layer: columns.roof[at]! },
    );
  }
  return bands.filter(({ low, high }) => high > low);
};

const hidden: ColumnSide = { deck: NONE, shown: NONE, under: NONE };

const sideOf = (mesh: TileMesh, columns: Columns, x: number, z: number, side: Side): ColumnSide => {
  const { floorTick, contact } = mesh.spec;
  const at = columnAt(columns, x, z);
  if (columns.flags[at]! & COLUMN_FLAG.empty) return hidden;
  const nx = x + side.dx;
  const nz = z + side.dz;
  const inside = nx >= 0 && nx < mesh.side && nz >= 0 && nz < mesh.side;
  const next = columnAt(columns, nx, nz);
  const beside: Range[] = [];
  let foot = Number.NaN;
  // Only a finest tile holds the columns past its border.
  if ((inside || contact) && !(columns.flags[next]! & COLUMN_FLAG.empty)) {
    const ground = columns.ground[next]!;
    // An interior neighbour hides the whole side of a lower, uncovered column.
    const here = columns.solids[at]!,
      there = columns.solids[next]!;
    if (
      inside &&
      !columns.cover[at] &&
      here.length === 1 &&
      there.length === 1 &&
      here[0]!.low >= there[0]!.low &&
      here[0]!.high <= there[0]!.high
    )
      return hidden;
    // Past the world there is only the floor, which no wall stands on.
    if (inside || ground > floorTick) foot = ground;
    beside.push(...there);
    const cover = coverOf(columns, next);
    if (cover) beside.push(cover);
  }
  const deck: number[] = [];
  const shown: number[] = [];
  const under: number[] = [];
  // Surface-only rises can collapse into one drop. Keep an isolated
  // half-step's lip, and never stretch the surface through a real cliff.
  const steps =
    inside &&
    !contact &&
    columns.surface[at] !== columns.lip[at] &&
    !((columns.flags[at]! | columns.flags[next]!) & (COLUMN_FLAG.steep | COLUMN_FLAG.paved)) &&
    columns.ground[at]! - foot > 1;
  for (const band of bandsOf(mesh, columns, at, steps)) {
    const seen = uncovered(band, beside);
    const target = contact && band.deck ? deck : shown;
    for (const { low, high } of seen) {
      target.push(spanKey(low, high, band.layer, contact && low === foot, band.top));
    }
    if (inside) continue;
    for (const { low, high } of uncovered(band, seen)) {
      under.push(spanKey(low, high, band.layer, false, band.top));
    }
  }
  return { deck, shown, under };
};

/**
 * Water that stands higher than what is beside it. A finest tile holds the columns past its border,
 * so it closes a step of water there too; a parent does not.
 */
const waterKeys = (mesh: TileMesh, columns: Columns, x: number, z: number, side: Side) => {
  const nx = x + side.dx;
  const nz = z + side.dz;
  const inside = nx >= 0 && nx < mesh.side && nz >= 0 && nz < mesh.side;
  if (!inside && !mesh.spec.contact) return NONE;
  const at = columnAt(columns, x, z);
  const water = columns.water[at]!;
  if (water === NO_WATER || water <= columns.ground[at]!) return NONE;
  const next = columnAt(columns, nx, nz);
  // Past the world there is only the floor.
  if (columns.ground[next]! <= mesh.spec.floorTick) return NONE;
  const beside = Math.max(columns.water[next]!, columns.ground[next]!);
  if (water <= beside) return NONE;
  const key = spanKey(Math.max(beside, columns.ground[at]!), water, columns.waterKind[at]!, false);
  return [key * CLASSES + 1];
};

type Part = 'shown' | 'deck' | 'under' | 'water';

function wallFace(
  mesh: TileMesh,
  part: Part,
  face: Parameters<typeof solidFace>[1],
  layer: number,
  low: number,
) {
  if (part === 'deck') mesh.decks.push({ face, layer, foot: low });
  else solidFace(mesh, face, layer, [low, low, 1, 1]);
}
const faceOf = (side: Side, plane: number, span: number, from: number, to: number) => {
  const spans = Math.floor(span / 512);
  const lineFace = { facing: side.facing, at: plane, a0: from, a1: to };
  if (spans < 0) {
    const top = Math.floor(-spans / 8) - 32768;
    return {
      ...lineFace,
      b0: top - ((-spans >> 1) & 3),
      b1: top - (-spans & 1),
      top,
    };
  }
  return {
    ...lineFace,
    b0: Math.floor(spans / 65536) - 32768,
    b1: (spans % 65536) - 32768,
  };
};

const meshLine = (mesh: TileMesh, columns: Columns, side: Side, line: number): void => {
  const alongZ = side.dx !== 0;
  const plane = line + Number(side.dx + side.dz > 0);
  const emit = (part: Part) => (keyed: number, from: number, to: number) => {
    const key = Math.floor(keyed / CLASSES);
    const face = faceOf(side, plane, key, from, to);
    const layer = (key >> 1) & 255;
    if (part === 'water') {
      const depth = (face.b1 - face.b0) * mesh.spec.blockMeters * 0.5;
      waterFace(mesh, face, depth, layer);
      return;
    }
    if (part === 'under') {
      mesh.closing[side.facing].push({ face, layer });
      return;
    }
    const low = key % 2 ? FOOT_SHADE : 1;
    wallFace(mesh, part, face, layer, low);
  };
  const maxRun = maxRunOf(mesh.spec);
  const sides = Array.from({ length: mesh.side }, (_, position) =>
    sideOf(mesh, columns, alongZ ? line : position, alongZ ? position : line, side),
  );
  const solid = (part: 'shown' | 'deck' | 'under') => {
    const keysAt = (position: number) => {
      const spans = sides[position]![part];
      if (!spans.length) return NONE;
      return spans.map(
        (key) => key * CLASSES + lightClass(mesh, faceOf(side, plane, key, position, position + 1)),
      );
    };
    runs(mesh.side, maxRun, keysAt, emit(part));
  };
  const wet = (position: number) =>
    waterKeys(mesh, columns, alongZ ? line : position, alongZ ? position : line, side);
  solid('shown');
  if (sides.some((s) => s.deck.length)) solid('deck');
  runs(mesh.side, maxRun, wet, emit('water'));
  if (mesh.spec.contact && (plane === 0 || plane === mesh.side)) solid('under');
};

export const meshWalls = (mesh: TileMesh, columns: Columns): void => {
  for (const side of SIDES) {
    for (let line = 0; line < mesh.side; line += 1) meshLine(mesh, columns, side, line);
  }
};
