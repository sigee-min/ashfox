import type { CardinalFacing, IntVec2, IntVec3 } from '../../../project/structure/contract';
import { FNV1A_OFFSET, fnv1a32 } from '@ashfox/internal-contracts';
import {
  SUBVOXEL_UNITS_PER_BLOCK,
  type InteriorStairSpan,
  type InteriorVolumeSpec,
  type MezzanineVolumeSpec,
  type PlatformVolumeSpec,
  type StructureRoomMeta,
  type VolumeAnchor,
  type BaseboardStyle,
  type CeilingFinish,
  type CeilingStyle,
  type FloorPatternStyle,
  type InteriorArchitectureSpec,
  type InteriorOpeningSpan,
  type InteriorPropSpec,
  type InteriorRoomInput,
  type InteriorRoomPalette,
  type MoldingStyle,
  type StyleDna,
  type StyleDnaArch,
  type SubVoxelBoxIR,
  type WainscotStyle,
} from '../contract';
import { classifyRoomCell, isOpeningCell } from '../spatial';
import type { GridOccupancyQuery } from '../meta';
import { packCellKey, type StructureCatalog } from '../tiles';

const U = SUBVOXEL_UNITS_PER_BLOCK;

type BoxPush = (
  k: string,
  b: BoxBounds6,
  tl: string,
  tg: string,
  tn?: string,
  grate?: boolean,
) => void;

interface FloorPatternRegionOptions {
  readonly cutMask?: ReadonlySet<number>;
  readonly idPrefix?: string;
  readonly zoneId?: string;
  readonly clipXZ?: readonly [number, number, number, number];
}

const emitHerringboneCell = (
  x0: number,
  z0: number,
  fy: number,
  x: number,
  z: number,
  p: TileTuple,
  push: BoxPush,
): void => {
  // Genuine interlocking 4-stave parquet herringbone (8x8/8x4/4x8 alternating orientation).
  const flip = (x + z) % 2 === 0;
  const tA = flip ? p[0] : p[1];
  const tB = flip ? p[1] : p[0];
  const y0 = fy;
  const y1 = fy + 0.35;
  push('hb0', [x0 + 0.15, y0, z0 + 0.15, x0 + 10.5, y1, z0 + 5.2], tA, 'floor_herringbone');
  push('hb1', [x0 + 10.8, y0, z0 + 0.15, x0 + 15.85, y1, z0 + 10.5], tB, 'floor_herringbone');
  push('hb2', [x0 + 0.15, y0, z0 + 5.5, x0 + 5.2, y1, z0 + 15.85], tB, 'floor_herringbone');
  push('hb3', [x0 + 5.5, y0, z0 + 10.8, x0 + 15.85, y1, z0 + 15.85], tA, 'floor_herringbone');
};

const emitPlankCell = (
  x0: number,
  z0: number,
  fy: number,
  x: number,
  z: number,
  p: TileTuple,
  push: BoxPush,
): void => {
  // Three staggered timber planks per cell with alternating tones and hairline seams.
  const y0 = fy;
  const y1 = fy + 0.35;
  const seam = 4 + ((x * 5 + z * 3) % 3) * 4;
  const t0 = (x + z) % 2 === 0 ? p[0] : p[1];
  const t1 = (x + z) % 2 === 0 ? p[1] : p[0];
  push('pl0', [x0 + 0.15, y0, z0 + 0.15, x0 + 15.85, y1, z0 + 5.1], t0, 'floor_plank');
  push('pl1a', [x0 + 0.15, y0, z0 + 5.4, x0 + seam - 0.15, y1, z0 + 10.5], t1, 'floor_plank');
  push('pl1b', [x0 + seam + 0.15, y0, z0 + 5.4, x0 + 15.85, y1, z0 + 10.5], t0, 'floor_plank');
  push('pl2', [x0 + 0.15, y0, z0 + 10.8, x0 + 15.85, y1, z0 + 15.85], t1, 'floor_plank');
};

const emitFlagstoneCell = (
  x0: number,
  z0: number,
  fy: number,
  x: number,
  z: number,
  p: TileTuple,
  push: BoxPush,
): void => {
  const y0 = fy;
  const h = hashSeed01(x * 73 + z * 137, 'flagstone');
  const splitX = Math.round((6.5 + h * 3.5) * 2) / 2;
  const splitZ = Math.round((7.0 + ((x + z) % 2) * 2.5) * 2) / 2;
  const stoneA = p[0];
  const stoneB = p[4];
  push(
    'fg0',
    [x0 + 0.25, y0, z0 + 0.25, x0 + splitX - 0.25, fy + 0.38, z0 + splitZ - 0.25],
    stoneA,
    'floor_flagstone',
  );
  push(
    'fg1',
    [x0 + splitX + 0.25, y0, z0 + 0.25, x0 + 15.75, fy + 0.32, z0 + 10.5],
    stoneB,
    'floor_flagstone',
  );
  push(
    'fg2',
    [x0 + 0.25, y0, z0 + splitZ + 0.25, x0 + splitX - 0.25, fy + 0.34, z0 + 15.75],
    stoneB,
    'floor_flagstone',
  );
  push(
    'fg3',
    [x0 + splitX + 0.25, y0, z0 + 11.0, x0 + 15.75, fy + 0.38, z0 + 15.75],
    stoneA,
    'floor_flagstone',
  );
};

const emitStoneTileCell = (
  x0: number,
  z0: number,
  fy: number,
  x: number,
  z: number,
  p: TileTuple,
  push: BoxPush,
): void => {
  const y0 = fy;
  const y1 = fy + 0.35;
  const even = (x + z) % 2 === 0;
  const tA = even ? p[0] : p[1];
  const tB = even ? p[1] : p[0];
  push('tl0', [x0 + 0.25, y0, z0 + 0.25, x0 + 7.75, y1, z0 + 7.75], tA, 'floor_tile');
  push('tl1', [x0 + 8.25, y0, z0 + 0.25, x0 + 15.75, y1, z0 + 7.75], tB, 'floor_tile');
  push('tl2', [x0 + 0.25, y0, z0 + 8.25, x0 + 7.75, y1, z0 + 15.75], tB, 'floor_tile');
  push('tl3', [x0 + 8.25, y0, z0 + 8.25, x0 + 15.75, y1, z0 + 15.75], tA, 'floor_tile');
};

const emitPackedEarthCell = (
  x0: number,
  z0: number,
  fy: number,
  x: number,
  z: number,
  p: TileTuple,
  push: BoxPush,
): void => {
  const roll = hashSeed01(x * 31 + z * 97, 'packed_earth');
  const baseTile = roll > 0.72 ? p[4] : p[0];
  push('pe', [x0, fy, z0, x0 + 16, fy + 0.3, z0 + 16], baseTile, 'floor_packed_earth');
};

/** Keep the intentional N/S/E/W micro-sliver budget for thin herringbone parquet only. */
const HERRINGBONE_SIDE_SKIP_MASK = 15;

const emitStoneSlabCell = (
  x0: number,
  z0: number,
  fy: number,
  p: TileTuple,
  push: BoxPush,
): void => {
  push(
    'c',
    [x0 + 0.2, fy - 0.5, z0 + 0.2, x0 + 15.8, fy + 0.25, z0 + 15.8],
    p[0],
    'floor_stone_slab',
  );
};

const clipBoxXZ = (
  b: BoxBounds6,
  clip: readonly [number, number, number, number] | undefined,
): BoxBounds6 | null => {
  if (!clip) return b;
  const x0 = Math.max(b[0], clip[0]);
  const z0 = Math.max(b[2], clip[1]);
  const x1 = Math.min(b[3], clip[2]);
  const z1 = Math.min(b[5], clip[3]);
  return x1 > x0 && z1 > z0 ? [x0, b[1], z0, x1, b[4], z1] : null;
};

const makeFloorPush =
  (
    id: string,
    pat: FloorPatternStyle,
    out: SubVoxelBoxIR[],
    opts: FloorPatternRegionOptions,
  ): BoxPush =>
  (k, b, tl, tg, tn, grate) => {
    const clipped = clipBoxXZ(b, opts.clipXZ);
    if (!clipped) return;
    const base: SubVoxelBoxIR = {
      ...subvoxelBox(`${id}_${k}`, clipped, tl, tg, 'opaque', tn),
      contactShade: false,
      fixture: grate ? 'grate' : 'trim',
    };
    const tagged = opts.zoneId ? { ...base, zone_id: opts.zoneId } : base;
    // All other floor pieces use the mesh occlusion pass for actual covered faces.
    out.push(pat === 'herringbone' ? { ...tagged, skip_mask: HERRINGBONE_SIDE_SKIP_MASK } : tagged);
  };

const emitFloorCell = (
  x: number,
  z: number,
  fy: number,
  pat: FloorPatternStyle,
  p: TileTuple,
  out: SubVoxelBoxIR[],
  opts: FloorPatternRegionOptions = {},
): void => {
  const [x0, z0] = [x * U, z * U];
  const push = makeFloorPush(`${opts.idPrefix ?? 'fl'}_${x}_${z}`, pat, out, opts);
  if (pat === 'tatami') {
    const tint = (x + z) % 2 === 0 ? '#cfd69c' : '#c6ce92';
    push('m', [x0 + 0.5, fy, z0 + 0.5, x0 + 15.5, fy + 1, z0 + 15.5], p[0], 'floor_tatami', tint);
    push('r', [x0, fy, z0, x0 + 16, fy + 0.8, z0 + 0.5], p[2], 'floor_tatami_border');
    return;
  }
  if (pat === 'grate') {
    // Sculpted zones recess the grate into the deck. Room trim sits above the voxel floor.
    const railTop = opts.zoneId ? fy : fy + 0.5;
    push('s', [x0, fy - 1, z0, x0 + 16, fy - 0.2, z0 + 16], p[1], 'floor_grate_base');
    push(
      'a',
      [x0 + 2, fy - 0.2, z0, x0 + 4, railTop, z0 + 16],
      p[0],
      'floor_grate',
      undefined,
      true,
    );
    push(
      'b',
      [x0 + 10, fy - 0.2, z0, x0 + 12, railTop, z0 + 16],
      p[0],
      'floor_grate',
      undefined,
      true,
    );
    return;
  }
  if (pat === 'herringbone') return emitHerringboneCell(x0, z0, fy, x, z, p, push);
  if (pat === 'plank') return emitPlankCell(x0, z0, fy, x, z, p, push);
  if (pat === 'flagstone') return emitFlagstoneCell(x0, z0, fy, x, z, p, push);
  if (pat === 'tile') return emitStoneTileCell(x0, z0, fy, x, z, p, push);
  if (pat === 'packed_earth') return emitPackedEarthCell(x0, z0, fy, x, z, p, push);
  if (pat === 'stone_slab') return emitStoneSlabCell(x0, z0, fy, p, push);
  const exhaustive: never = pat;
  throw new Error(`Unknown interior floor_pattern: ${String(exhaustive)}`);
};

/** Collects room-floor cells owned by platform/sunken volumes or stair shafts. */
const collectSunkenMask = (
  input: InteriorRoomInput,
  stairShaftCells: ReadonlySet<number>,
): ReadonlySet<number> => {
  const cut = new Set<number>();
  for (const vol of input.volumes) {
    if (vol.kind !== 'sunken' && vol.kind !== 'platform') continue;
    const { ox, oz, w, d } = resolvePlatformRect(input, vol);
    for (let z = oz; z < oz + d; z += 1) {
      for (let x = ox; x < ox + w; x += 1) cut.add(packCellKey(x, z));
    }
  }
  for (const k of stairShaftCells) cut.add(k);
  return cut;
};

/** Emits architectural floor pattern geometry across a resolved inclusive footprint at `surfaceY`. */
export const emitFloorZonePattern = (
  footprint: ZoneFootprint,
  surfaceY: number,
  pat: FloorPatternStyle,
  p: TileTuple,
  opts: FloorPatternRegionOptions = {},
): readonly SubVoxelBoxIR[] => {
  const out: SubVoxelBoxIR[] = [];
  const { cutMask } = opts;
  for (let z = footprint.z0; z <= footprint.z1; z += 1) {
    for (let x = footprint.x0; x <= footprint.x1; x += 1) {
      if (!cutMask?.has(packCellKey(x, z))) emitFloorCell(x, z, surfaceY, pat, p, out, opts);
    }
  }
  return out;
};

/** Emits genuine architectural floor geometry (herringbone, staggered planks, flagstone, tile, etc.). */
const emitFloorPattern = (
  from: IntVec3,
  to: IntVec3,
  pat: FloorPatternStyle,
  p: TileTuple,
  cutMask: ReadonlySet<number>,
): readonly SubVoxelBoxIR[] =>
  emitFloorZonePattern(
    { x0: from[0] + 1, x1: to[0] - 1, z0: from[2] + 1, z1: to[2] - 1 },
    (from[1] + 1) * U,
    pat,
    p,
    { cutMask },
  );

export type BoxBounds6 = readonly [number, number, number, number, number, number];

type TileTuple = readonly [string, string, string, string, string, string];

type Layer = SubVoxelBoxIR['layer'];

type BandTuple = readonly [string, number, number, number, number, string, string, Layer, string?];

type VerticalSpan = readonly [number, number];

export interface WallFrame {
  readonly fixed: number;
  readonly inward: 1 | -1;
  readonly alongX: boolean;
}

interface WallSpan extends WallFrame {
  readonly wall: CardinalFacing;
  readonly uMin: number;
  readonly uMax: number;
}

const wallAlongX = (wall: CardinalFacing): boolean => wall === 'north' || wall === 'south';

/** The interior-face datum and axes for a wall at a block coordinate. */
export const resolveWallFrame = (wall: CardinalFacing, wallB: number): WallFrame => {
  const inward = wall === 'north' || wall === 'west' ? 1 : -1;
  return {
    fixed: inward > 0 ? (wallB + 1) * U : wallB * U,
    inward,
    alongX: wallAlongX(wall),
  };
};

/** Maps an ordered along-wall/height/normal box to world X/Y/Z bounds. */
export const axialBox = (
  alongX: boolean,
  u0: number,
  y0: number,
  d0: number,
  u1: number,
  y1: number,
  d1: number,
): BoxBounds6 => (alongX ? [u0, y0, d0, u1, y1, d1] : [d0, y0, u0, d1, y1, u1]);

/** Projects ordered signed depth offsets from the interior face to ordered world bounds. */
export const projectInwardSpan = (
  frame: WallFrame,
  p0: number,
  p1: number,
): readonly [number, number] =>
  frame.inward > 0 ? [frame.fixed + p0, frame.fixed + p1] : [frame.fixed - p1, frame.fixed - p0];

const subvoxelBox = (
  id: string,
  b: BoxBounds6,
  tile_id: string,
  semantic_tag?: string,
  layer: SubVoxelBoxIR['layer'] = 'opaque',
  color_tint?: string,
): SubVoxelBoxIR => ({
  id,
  from_16: [b[0], b[1], b[2]],
  to_16: [b[3], b[4], b[5]],
  tile_id,
  layer,
  collides: false,
  contactShade: true,
  lightSource: layer === 'emissive',
  fixture: 'trim',
  ...(semantic_tag ? { semantic_tag } : {}),
  ...(color_tint ? { color_tint } : {}),
});

const roomWallCoords = (from: IntVec3, to: IntVec3): readonly WallSpan[] => {
  const [xMin, xMax, zMin, zMax] = [from[0] + 1, to[0] - 1, from[2] + 1, to[2] - 1];
  return [
    { wall: 'north', ...resolveWallFrame('north', from[2]), uMin: xMin, uMax: xMax },
    { wall: 'south', ...resolveWallFrame('south', to[2]), uMin: xMin, uMax: xMax },
    { wall: 'west', ...resolveWallFrame('west', from[0]), uMin: zMin, uMax: zMax },
    { wall: 'east', ...resolveWallFrame('east', to[0]), uMin: zMin, uMax: zMax },
  ];
};

const openingWallCellSpan = (
  op: InteriorOpeningSpan,
  alongX: boolean,
): readonly [number, number] => (alongX ? [op.from[0], op.to[0]] : [op.from[2], op.to[2]]);

const openingVerticalSpan = (
  op: InteriorOpeningSpan,
  minY = -Infinity,
): readonly [number, number] => [Math.max(minY, op.from[1] * U), (op.to[1] + 1) * U];

const isOpeningAt = (
  openings: readonly InteriorOpeningSpan[],
  wall: CardinalFacing,
  u: number,
  yLo: number,
  yHi: number,
): boolean => {
  const ax = wallAlongX(wall);
  return openings.some((op) => {
    if (op.wall !== wall) return false;
    const [u0, u1] = openingWallCellSpan(op, ax);
    return u >= u0 && u <= u1 && yHi >= op.from[1] && yLo <= op.to[1];
  });
};

const wallStripBox = (
  id: string,
  wc: WallSpan,
  s: readonly [number, number, number, number, number, number?],
  tile: string,
  tag: string,
  layer: SubVoxelBoxIR['layer'] = 'opaque',
  tint?: string,
): SubVoxelBoxIR => {
  const [u0, u1, y0, y1, depth, off = 0] = s;
  const [d0, d1] = projectInwardSpan(wc, off, depth);
  const b = axialBox(wc.alongX, u0, y0, d0, u1, y1, d1);
  return subvoxelBox(id, b, tile, tag, layer, tint);
};

const wallCellKey = (wc: WallSpan, u: number): number => {
  const cellFixed = wc.inward > 0 ? Math.floor(wc.fixed / U) : Math.floor(wc.fixed / U) - 1;
  return wc.alongX ? packCellKey(u, cellFixed) : packCellKey(cellFixed, u);
};

/** Checks whether a wall-adjacent interior cell is reserved (e.g. stair shaft or landing). */
const isWallCellReserved = (wc: WallSpan, u: number, wallSkipCells: ReadonlySet<number>): boolean =>
  wallSkipCells.has(wallCellKey(wc, u));

/** Partitions an inclusive wall cell span `[uMin, uMax]` into maximal unreserved runs. */
const collectUnreservedWallRuns = (
  wc: WallSpan,
  uMin: number,
  uMax: number,
  wallSkipCells: ReadonlySet<number>,
): readonly (readonly [number, number])[] => {
  if (uMax < uMin) return [];
  if (wallSkipCells.size === 0) return [[uMin, uMax]];
  const runs: (readonly [number, number])[] = [];
  let start: number | null = null;
  for (let u = uMin; u <= uMax; u += 1) {
    if (isWallCellReserved(wc, u, wallSkipCells)) {
      if (start !== null) {
        runs.push([start, u - 1]);
        start = null;
      }
    } else if (start === null) {
      start = u;
    }
  }
  if (start !== null) runs.push([start, uMax]);
  return runs;
};

/** Checks whether a 16th-unit wall span `[a, b]` avoids every reserved wall cell. */
const isWallSpanUnreserved = (
  wc: WallSpan,
  a: number,
  b: number,
  wallSkipCells: ReadonlySet<number>,
): boolean => {
  if (b <= a) return false;
  if (wallSkipCells.size === 0) return true;
  const c0 = Math.floor(a / U);
  const c1 = Math.ceil(b / U) - 1;
  for (let u = c0; u <= c1; u += 1) {
    if (isWallCellReserved(wc, u, wallSkipCells)) return false;
  }
  return true;
};

const emitPerimeterBand = (
  walls: readonly WallSpan[],
  openings: readonly InteriorOpeningSpan[],
  [px, y0, y1, depth, openY, tile, tag, layer, tint]: BandTuple,
  contactShade: boolean,
  wallSkipCells: ReadonlySet<number> = new Set(),
): readonly SubVoxelBoxIR[] => {
  const out: SubVoxelBoxIR[] = [];
  for (const wc of walls) {
    for (let u = wc.uMin; u <= wc.uMax; u += 1) {
      if (isWallCellReserved(wc, u, wallSkipCells)) continue;
      if (!isOpeningAt(openings, wc.wall, u, openY, openY)) {
        const id = `${px}_${wc.wall}_${u}`;
        const span = [u * U, (u + 1) * U, y0, y1, depth] as const;
        const band = wallStripBox(id, wc, span, tile, tag, layer, tint);
        out.push({ ...band, contactShade });
      }
    }
  }
  return out;
};

const mergeVerticalSpans = (spans: readonly VerticalSpan[]): readonly VerticalSpan[] => {
  if (spans.length <= 1) return spans;
  const sorted = [...spans].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out: VerticalSpan[] = [sorted[0]!];
  for (let i = 1; i < sorted.length; i += 1) {
    const cur = sorted[i]!;
    const prev = out[out.length - 1]!;
    if (cur[0] <= prev[1]) out[out.length - 1] = [prev[0], Math.max(prev[1], cur[1])];
    else out.push(cur);
  }
  return out;
};

const buildWallCellMask = (
  wc: WallSpan,
  openings: readonly InteriorOpeningSpan[],
): ReadonlyMap<number, readonly VerticalSpan[]> => {
  const raw = new Map<number, VerticalSpan[]>();
  for (const op of openings) {
    if (op.wall !== wc.wall) continue;
    const [opU0, opU1] = openingWallCellSpan(op, wc.alongX);
    const span = openingVerticalSpan(op);
    const [u0, u1] = [Math.max(wc.uMin, opU0), Math.min(wc.uMax, opU1)];
    if (span[1] <= span[0] || u1 < u0) continue;
    for (let u = u0; u <= u1; u += 1) {
      const list = raw.get(u);
      if (list) list.push(span);
      else raw.set(u, [span]);
    }
  }
  const merged = new Map<number, readonly VerticalSpan[]>();
  for (const [u, spans] of raw) merged.set(u, mergeVerticalSpans(spans));
  return merged;
};

const clipVerticalSpan = (
  y0: number,
  y1: number,
  blocked: readonly VerticalSpan[] | undefined,
): readonly VerticalSpan[] => {
  if (y1 <= y0) return [];
  if (!blocked || blocked.length === 0) return [[y0, y1]];
  const out: VerticalSpan[] = [];
  let cursor = y0;
  for (const [b0, b1] of blocked) {
    if (b1 <= cursor) continue;
    if (b0 >= y1) break;
    if (b0 > cursor) out.push([cursor, b0]);
    cursor = Math.max(cursor, b1);
    if (cursor >= y1) break;
  }
  if (cursor < y1) out.push([cursor, y1]);
  return out;
};

const emitWainscotCell = (
  wc: WallSpan,
  u: number,
  fy: number,
  baseH: number,
  cy: number,
  style: WainscotStyle,
  p: TileTuple,
  blocked: readonly VerticalSpan[] | undefined,
  out: SubVoxelBoxIR[],
): void => {
  const [u0, u1] = [u * U, (u + 1) * U];
  const dado = style === 'stone_dado' || style === 'brick_dado' ? p[4] : p[3];
  const rows: readonly [string, number, number, number, number, number, string, Layer?, string?][] =
    style === 'shoji_lattice'
      ? [
          ['b', u0, u1, fy + baseH, cy - 3, 0.6, p[3], 'translucent', '#f6eedc'],
          ['s', u0, u0 + 1.5, fy + baseH, cy - 3, 1.4, p[2]],
          ['t', u0, u1, fy + 15, fy + 16.5, 1.4, p[2]],
        ]
      : style === 'tech_ribbed'
        ? [
            ['1', u0 + 1, u0 + 3, fy + baseH, cy - 3, 1.5, p[0]],
            ['2', u0 + 9, u0 + 11, fy + baseH, cy - 3, 1.5, p[0]],
            ['h', u0, u1, fy + 16, fy + 17.5, 1.8, p[2]],
          ]
        : [
            ['l', u0, u1, fy + baseH, fy + baseH + 1.5, 1.5, p[2]],
            ['m', u0 + 1, u1 - 1, fy + baseH + 1.5, fy + 14.5, 1.0, dado],
            ['c', u0, u1, fy + 14.5, fy + 16.5, 2.0, p[2]],
          ];
  for (const [suf, a, b, y0, y1, dep, tl, ly, tn] of rows) {
    const clipped = clipVerticalSpan(y0, y1, blocked);
    for (const [idx, [cy0, cy1]] of clipped.entries()) {
      const id =
        clipped.length === 1 ? `ws_${wc.wall}_${u}_${suf}` : `ws_${wc.wall}_${u}_${suf}_${idx}`;
      out.push(wallStripBox(id, wc, [a, b, cy0, cy1, dep], tl, `wainscot_${style}`, ly, tn));
    }
  }
};

const emitWainscot = (
  walls: readonly WallSpan[],
  openings: readonly InteriorOpeningSpan[],
  fromY: number,
  toY: number,
  baseH: number,
  style: WainscotStyle,
  p: TileTuple,
  wallSkipCells: ReadonlySet<number> = new Set(),
): readonly SubVoxelBoxIR[] => {
  if (style === 'none') return [];
  const [fy, cy, out] = [(fromY + 1) * U, toY * U, [] as SubVoxelBoxIR[]];
  for (const wc of walls) {
    const wallMask = buildWallCellMask(wc, openings);
    for (let u = wc.uMin; u <= wc.uMax; u += 1) {
      if (isWallCellReserved(wc, u, wallSkipCells)) continue;
      emitWainscotCell(wc, u, fy, baseH, cy, style, p, wallMask.get(u), out);
    }
  }
  return out;
};

type BaseboardProfile =
  | { readonly style: 'none'; readonly height: 0; readonly cornerTile: string }
  | {
      readonly style: Exclude<BaseboardStyle, 'none'>;
      readonly height: number;
      readonly depth: number;
      readonly cornerRise: number;
      readonly tile: string;
      readonly cornerTile: string;
      readonly layer: Layer;
      readonly tint: string | undefined;
    };

/** Resolve the shared baseboard datum and its decorative extension once per room. */
const resolveBaseboardProfile = (
  arch: InteriorArchitectureSpec,
  p: TileTuple,
  emissiveTile: string,
): BaseboardProfile => {
  switch (arch.baseboard) {
    case 'none':
      return { style: 'none', height: 0, cornerTile: p[2] };
    case 'trim':
      return {
        style: 'trim',
        height: 2,
        depth: 1.25,
        cornerRise: 0.8,
        tile: p[2],
        cornerTile: p[2],
        layer: 'opaque',
        tint: undefined,
      };
    case 'stone_plinth':
      return {
        style: 'stone_plinth',
        height: 4,
        depth: 2,
        cornerRise: 0.8,
        tile: p[4],
        cornerTile: p[4],
        layer: 'opaque',
        tint: undefined,
      };
    case 'led_strip':
      return {
        style: 'led_strip',
        height: 1.5,
        depth: 1.25,
        cornerRise: 1.3,
        tile: emissiveTile,
        cornerTile: p[2],
        layer: 'emissive',
        tint: arch.strip_light_color,
      };
  }
};

const baseboardBand = (fromY: number, profile: BaseboardProfile): BandTuple | null => {
  if (profile.style === 'none') return null;
  const fy = (fromY + 1) * U;
  return [
    'bb',
    fy,
    fy + profile.height,
    profile.depth,
    fromY + 1,
    profile.tile,
    `baseboard_${profile.style}`,
    profile.layer,
    profile.tint,
  ];
};

type MoldingAppearance = Pick<InteriorArchitectureSpec, 'molding' | 'strip_light_color'>;

const moldingBand = (
  toY: number,
  arch: MoldingAppearance,
  p: TileTuple,
  emissiveTile: string,
): BandTuple | null => {
  const mold = arch.molding ?? 'none';
  if (mold === 'none') return null;
  const cy = toY * U;
  const em = mold === 'strip_light' || mold === 'neon_channel';
  const tl = em ? emissiveTile : mold === 'stone_cornice' ? p[4] : p[2];
  return [
    'md',
    cy - 2.5,
    cy,
    2.0,
    toY - 1,
    tl,
    `molding_${mold}`,
    em ? 'emissive' : 'opaque',
    em ? arch.strip_light_color : undefined,
  ];
};

interface CornerSpec {
  readonly key: string;
  readonly x0: number;
  readonly x1: number;
  readonly z0: number;
  readonly z1: number;
  readonly wx: CardinalFacing;
  readonly wz: CardinalFacing;
  readonly ux: number;
  readonly uz: number;
}

const cnr = (
  key: string,
  x0: number,
  z0: number,
  sz: number,
  wx: CardinalFacing,
  wz: CardinalFacing,
  ux: number,
  uz: number,
): CornerSpec => ({ key, x0, x1: x0 + sz, z0, z1: z0 + sz, wx, wz, ux, uz });

const roomCorners = (from: IntVec3, to: IntVec3, sz: number): readonly CornerSpec[] => {
  const [ix0, ix1, iz0, iz1] = [(from[0] + 1) * U, to[0] * U, (from[2] + 1) * U, to[2] * U];
  const [ux0, ux1, uz0, uz1] = [from[0] + 1, to[0] - 1, from[2] + 1, to[2] - 1];
  return [
    cnr('nw', ix0, iz0, sz, 'north', 'west', ux0, uz0),
    cnr('ne', ix1 - sz, iz0, sz, 'north', 'east', ux1, uz0),
    cnr('sw', ix0, iz1 - sz, sz, 'south', 'west', ux0, uz1),
    cnr('se', ix1 - sz, iz1 - sz, sz, 'south', 'east', ux1, uz1),
  ];
};

const cornerClear = (
  c: CornerSpec,
  openings: readonly InteriorOpeningSpan[],
  y0: number,
  y1: number,
): boolean =>
  !isOpeningAt(openings, c.wx, c.ux, y0, y1) && !isOpeningAt(openings, c.wz, c.uz, y0, y1);

const emitBaseAndMold = (
  walls: readonly WallSpan[],
  ops: readonly InteriorOpeningSpan[],
  from: IntVec3,
  to: IntVec3,
  profile: BaseboardProfile,
  arch: MoldingAppearance,
  p: TileTuple,
  emissiveTile: string,
  wallSkipCells: ReadonlySet<number> = new Set(),
): readonly SubVoxelBoxIR[] => {
  const fromY = from[1];
  const base = baseboardBand(fromY, profile);
  const mold = moldingBand(to[1], arch, p, emissiveTile);
  const bands = [
    ...(base ? emitPerimeterBand(walls, ops, base, true, wallSkipCells) : []),
    ...(mold ? emitPerimeterBand(walls, ops, mold, false, wallSkipCells) : []),
  ];
  if (profile.style === 'none') return bands;
  const fy = (fromY + 1) * U;
  const cornerTop = fy + (profile.height + profile.cornerRise);
  for (const c of roomCorners(from, to, 2.0)) {
    if (!wallSkipCells.has(packCellKey(c.ux, c.uz)) && cornerClear(c, ops, fromY + 1, fromY + 1)) {
      bands.push(
        subvoxelBox(
          `bb_cnr_${c.key}`,
          [c.x0, fy, c.z0, c.x1, cornerTop, c.z1],
          profile.cornerTile,
          'baseboard_corner',
        ),
      );
    }
  }
  return bands;
};

const boundsOverlapHeadroom = (b: BoxBounds6, stairHeadroomCells: ReadonlySet<number>): boolean => {
  if (stairHeadroomCells.size === 0) return false;
  const cx0 = Math.floor(b[0] / U);
  const cx1 = Math.floor((b[3] - 0.01) / U);
  const cz0 = Math.floor(b[2] / U);
  const cz1 = Math.floor((b[5] - 0.01) / U);
  for (let cx = cx0; cx <= cx1; cx += 1) {
    for (let cz = cz0; cz <= cz1; cz += 1) {
      if (stairHeadroomCells.has(packCellKey(cx, cz))) return true;
    }
  }
  return false;
};

const pushMaskedBox = (
  out: SubVoxelBoxIR[],
  id: string,
  bounds: BoxBounds6,
  tile: string,
  tag: string,
  stairHeadroomCells: ReadonlySet<number>,
  pilaster = false,
): void => {
  if (!boundsOverlapHeadroom(bounds, stairHeadroomCells)) {
    out.push({ ...subvoxelBox(id, bounds, tile, tag), fixture: pilaster ? 'trim' : 'overhead' });
  }
};

const pushClippedSpan = (
  out: SubVoxelBoxIR[],
  id: string,
  alongX: boolean,
  bounds: BoxBounds6,
  tile: string,
  tag: string,
  stairHeadroomCells: ReadonlySet<number>,
  layer: SubVoxelBoxIR['layer'] = 'opaque',
  tint?: string,
): void => {
  const [spanLo, spanHi] = alongX ? [bounds[0], bounds[3]] : [bounds[2], bounds[5]];
  if (spanHi <= spanLo) return;
  if (stairHeadroomCells.size === 0) {
    out.push({ ...subvoxelBox(id, bounds, tile, tag, layer, tint), fixture: 'overhead' });
    return;
  }
  const u0 = Math.floor(spanLo / U);
  const u1 = Math.floor((spanHi - 0.01) / U);
  let runStart: number | null = null;
  for (let u = u0; u <= u1 + 1; u += 1) {
    const segLo = Math.max(spanLo, u * U);
    const segHi = Math.min(spanHi, (u + 1) * U);
    const slice: BoxBounds6 = alongX
      ? [segLo, bounds[1], bounds[2], segHi, bounds[4], bounds[5]]
      : [bounds[0], bounds[1], segLo, bounds[3], bounds[4], segHi];
    const blocked = u > u1 || boundsOverlapHeadroom(slice, stairHeadroomCells);
    if (!blocked && runStart === null) runStart = u;
    else if (blocked && runStart !== null) {
      const lo = Math.max(spanLo, runStart * U);
      const hi = Math.min(spanHi, u * U);
      const b: BoxBounds6 = alongX
        ? [lo, bounds[1], bounds[2], hi, bounds[4], bounds[5]]
        : [bounds[0], bounds[1], lo, bounds[3], bounds[4], hi];
      out.push({
        ...subvoxelBox(`${id}_${runStart}`, b, tile, tag, layer, tint),
        fixture: 'overhead',
      });
      runStart = null;
    }
  }
};

const emitBeamCorbels = (
  u: number,
  b0: number,
  ax: boolean,
  [ix0, ix1, iz0, iz1, cy]: readonly [number, number, number, number, number],
  p: TileTuple,
  out: SubVoxelBoxIR[],
  stairHeadroomCells: ReadonlySet<number>,
  from: IntVec3,
  beamDrop: number,
): void => {
  const fy = (from[1] + 1) * U;
  const kneeY = cy - beamDrop;
  const box = (
    u0: number,
    u1: number,
    y0: number,
    y1: number,
    o0: number,
    o1: number,
  ): BoxBounds6 => (ax ? [u0, y0, o0, u1, y1, o1] : [o0, y0, u0, o1, y1, u1]);
  const [a0, b1] = ax ? [ix0, ix1] : [iz0, iz1];
  const specs: readonly (readonly [string, BoxBounds6, string, boolean?])[] = [
    [`cl_cb_a_${u}`, box(a0, a0 + 3.2, kneeY - 2.6, kneeY, b0 + 0.6, b0 + 3.4), 'ceiling_beamed'],
    [
      `cl_kb_a_${u}`,
      box(a0, a0 + 1.8, kneeY - 5.4, kneeY - 2.6, b0 + 0.9, b0 + 3.1),
      'ceiling_beamed',
    ],
    [
      `cl_pl_a_${u}`,
      box(a0, a0 + 1.1, fy + 4.0, kneeY - 5.4, b0 + 1.0, b0 + 3.0),
      'corner_post_pilaster',
      true,
    ],
    [`cl_cb_b_${u}`, box(b1 - 3.2, b1, kneeY - 2.6, kneeY, b0 + 0.6, b0 + 3.4), 'ceiling_beamed'],
    [
      `cl_kb_b_${u}`,
      box(b1 - 1.8, b1, kneeY - 5.4, kneeY - 2.6, b0 + 0.9, b0 + 3.1),
      'ceiling_beamed',
    ],
    [
      `cl_pl_b_${u}`,
      box(b1 - 1.1, b1, fy + 4.0, kneeY - 5.4, b0 + 1.0, b0 + 3.0),
      'corner_post_pilaster',
      true,
    ],
  ];
  for (const [id, bounds, tag, pilaster] of specs) {
    pushMaskedBox(out, id, bounds, p[2], tag, stairHeadroomCells, pilaster);
  }
};

const emitCofferedCoves = (
  [ix0, ix1, iz0, iz1, cy]: readonly [number, number, number, number, number],
  emissiveTile: string,
  stripColor: string,
  stairHeadroomCells: ReadonlySet<number>,
  out: SubVoxelBoxIR[],
): void => {
  const cv = 'ceiling_coffered_cove';
  for (const [id, zLo, zHi] of [
    ['cl_cove_n', iz0 + 4, iz0 + 5],
    ['cl_cove_s', iz1 - 5, iz1 - 4],
  ] as const) {
    pushClippedSpan(
      out,
      id,
      true,
      [ix0 + 4, cy - 1.2, zLo, ix1 - 4, cy - 0.5, zHi],
      emissiveTile,
      cv,
      stairHeadroomCells,
      'emissive',
      stripColor,
    );
  }
};

const emitCrossBeams = (
  from: IntVec3,
  to: IntVec3,
  cy: number,
  ax: boolean,
  style: CeilingStyle,
  p: TileTuple,
  stairHeadroomCells: ReadonlySet<number>,
  out: SubVoxelBoxIR[],
): void => {
  const [cu0, cu1] = ax ? [from[0] + 2, to[0] - 1] : [from[2] + 2, to[2] - 1];
  const [cs0, cs1] = ax ? [from[2] + 1, to[2] - 1] : [from[0] + 1, to[0] - 1];
  const [sLo, sHi] = [cs0 * U, (cs1 + 1) * U];
  for (let c = cu0; c <= cu1; c += 3) {
    const c0 = c * U - 1.2;
    const bounds: BoxBounds6 = !ax
      ? [sLo, cy - 2.6, c0, sHi, cy - 0.5, c0 + 2.4]
      : [c0, cy - 2.6, sLo, c0 + 2.4, cy - 0.5, sHi];
    pushClippedSpan(out, `cl_cr_${c}`, !ax, bounds, p[2], `ceiling_${style}`, stairHeadroomCells);
  }
};

const emitBeamedOrCoffered = (
  from: IntVec3,
  to: IntVec3,
  rect: readonly [number, number, number, number, number],
  style: CeilingStyle,
  p: TileTuple,
  tall: boolean,
  stairHeadroomCells: ReadonlySet<number>,
  emissiveTile: string,
  stripColor?: string,
): readonly SubVoxelBoxIR[] => {
  const [ix0, ix1, iz0, iz1, cy] = rect;
  const out: SubVoxelBoxIR[] = [];
  const ax = ix1 - ix0 <= iz1 - iz0;
  const [u0, u1] = ax ? [from[2] + 2, to[2] - 1] : [from[0] + 2, to[0] - 1];
  const [sLo, sHi] = ax ? [ix0, ix1] : [iz0, iz1];
  const beamDrop = tall ? 4.5 : 2.5;
  for (let u = u0; u <= u1; u += 2) {
    const b0 = u * U - 2;
    const bmBounds: BoxBounds6 = ax
      ? [sLo, cy - beamDrop, b0, sHi, cy - 0.5, b0 + 4]
      : [b0, cy - beamDrop, sLo, b0 + 4, cy - 0.5, sHi];
    pushClippedSpan(out, `cl_bm_${u}`, ax, bmBounds, p[2], `ceiling_${style}`, stairHeadroomCells);
    // Chamfered lower bevel lip on primary beams
    const bfBounds: BoxBounds6 = ax
      ? [sLo, cy - beamDrop - 0.7, b0 + 0.6, sHi, cy - beamDrop, b0 + 3.4]
      : [b0 + 0.6, cy - beamDrop - 0.7, sLo, b0 + 3.4, cy - beamDrop, sHi];
    pushClippedSpan(out, `cl_bf_${u}`, ax, bfBounds, p[1], `ceiling_${style}`, stairHeadroomCells);
    if (style === 'beamed' && cy - (from[1] + 1) * U >= 40) {
      emitBeamCorbels(u, b0, ax, rect, p, out, stairHeadroomCells, from, beamDrop);
    }
  }
  emitCrossBeams(from, to, cy, ax, style, p, stairHeadroomCells, out);
  if (style === 'coffered' && stripColor) {
    emitCofferedCoves(rect, emissiveTile, stripColor, stairHeadroomCells, out);
  }
  return out;
};

const emitVaultCorbels = (
  z: number,
  zb: number,
  ix0: number,
  ix1: number,
  cy: number,
  p: TileTuple,
  stairHeadroomCells: ReadonlySet<number>,
  out: SubVoxelBoxIR[],
): void => {
  for (const [id, bx0, bx1] of [
    [`cl_vcw_${z}`, ix0, ix0 + 2],
    [`cl_vce_${z}`, ix1 - 2, ix1],
  ] as const) {
    pushMaskedBox(
      out,
      id,
      [bx0, cy - 8.2, zb + 0.3, bx1, cy - 5.2, zb + 2.7],
      p[4],
      'ceiling_vault',
      stairHeadroomCells,
    );
  }
};

const emitVaultRibs = (
  from: IntVec3,
  to: IntVec3,
  [ix0, ix1, iz0, iz1, cy]: readonly [number, number, number, number, number],
  p: TileTuple,
  tall: boolean,
  stairHeadroomCells: ReadonlySet<number>,
): readonly SubVoxelBoxIR[] => {
  const [mx, d, rd] = [(ix0 + ix1) * 0.5, tall ? 6 : 3, tall ? 5.2 : 2.8];
  const out: SubVoxelBoxIR[] = [];
  for (const [id, s0, s1, dep] of [
    ['cl_vw', ix0, ix0 + 8, d],
    ['cl_ve', ix1 - 8, ix1, d],
    ['cl_vr', mx - 1.5, mx + 1.5, 3.0],
  ] as const) {
    pushClippedSpan(
      out,
      id,
      false,
      [s0, cy - dep, iz0, s1, cy - 0.5, iz1],
      p[4],
      'ceiling_vault',
      stairHeadroomCells,
    );
  }
  for (let z = from[2] + 2; z <= to[2] - 1; z += 2) {
    const zb = z * U - 1.5;
    pushClippedSpan(
      out,
      `cl_vrib_${z}`,
      true,
      [ix0, cy - rd, zb, ix1, cy - 0.5, zb + 3],
      p[4],
      'ceiling_vault',
      stairHeadroomCells,
    );
    if (tall) emitVaultCorbels(z, zb, ix0, ix1, cy, p, stairHeadroomCells, out);
  }
  return out;
};

const emitSlattedCeiling = (
  [ix0, ix1, iz0, iz1, cy]: readonly [number, number, number, number, number],
  p: TileTuple,
  stairHeadroomCells: ReadonlySet<number>,
): readonly SubVoxelBoxIR[] => {
  const out: SubVoxelBoxIR[] = [];
  const mz = (iz0 + iz1) * 0.5;
  for (let u = ix0 + 2; u < ix1 - 1; u += 4) {
    pushClippedSpan(
      out,
      `cl_sl_${u}`,
      false,
      [u, cy - 2, iz0, u + 1.5, cy - 0.5, iz1],
      p[2],
      'ceiling_slatted',
      stairHeadroomCells,
    );
  }
  pushClippedSpan(
    out,
    'cl_sl_tie',
    true,
    [ix0, cy - 2.5, mz - 1, ix1, cy - 1.8, mz + 1],
    p[2],
    'ceiling_slatted',
    stairHeadroomCells,
  );
  return out;
};

const emitCeilingRibs = (
  from: IntVec3,
  to: IntVec3,
  rect: readonly [number, number, number, number, number],
  style: CeilingStyle,
  p: TileTuple,
  stairHeadroomCells: ReadonlySet<number>,
  emissiveTile: string,
  stripColor?: string,
): readonly SubVoxelBoxIR[] => {
  const tall = rect[4] - (from[1] + 1) * U >= 48;
  if (style === 'beamed' || style === 'coffered') {
    return emitBeamedOrCoffered(
      from,
      to,
      rect,
      style,
      p,
      tall,
      stairHeadroomCells,
      emissiveTile,
      stripColor,
    );
  }
  if (style === 'slatted') return emitSlattedCeiling(rect, p, stairHeadroomCells);
  if (style === 'vault') return emitVaultRibs(from, to, rect, p, tall, stairHeadroomCells);
  return [];
};

const emitOpenTrussPlates = (
  [ix0, ix1, iz0, iz1, cy]: readonly [number, number, number, number, number],
  p: TileTuple,
  stairHeadroomCells: ReadonlySet<number>,
): readonly SubVoxelBoxIR[] => {
  const out: SubVoxelBoxIR[] = [];
  for (const [id, xAxis, bounds] of [
    ['cl_pn', true, [ix0, cy - 3, iz0, ix1, cy, iz0 + 3] as const],
    ['cl_ps', true, [ix0, cy - 3, iz1 - 3, ix1, cy, iz1] as const],
    ['cl_pw', false, [ix0, cy - 3, iz0, ix0 + 2.5, cy, iz1] as const],
    ['cl_pe', false, [ix1 - 2.5, cy - 3, iz0, ix1, cy, iz1] as const],
  ] as const) {
    pushClippedSpan(out, id, xAxis, bounds, p[2], 'ceiling_open_truss', stairHeadroomCells);
  }
  return out;
};

const emitCeilingSkin = (
  from: IntVec3,
  to: IntVec3,
  [ix0, ix1, iz0, iz1, cy]: readonly [number, number, number, number, number],
  style: CeilingStyle,
  p: TileTuple,
  stairHeadroomCells: ReadonlySet<number>,
): readonly SubVoxelBoxIR[] => {
  if (stairHeadroomCells.size === 0) {
    return [
      {
        ...subvoxelBox('cl_skin', [ix0, cy - 0.5, iz0, ix1, cy, iz1], p[5], `ceiling_${style}`),
        fixture: 'overhead',
      },
    ];
  }
  const skin: SubVoxelBoxIR[] = [];
  for (let z = from[2] + 1; z <= to[2] - 1; z += 1) {
    pushClippedSpan(
      skin,
      `cl_skin_${z}`,
      true,
      [ix0, cy - 0.5, z * U, ix1, cy, (z + 1) * U],
      p[5],
      `ceiling_${style}`,
      stairHeadroomCells,
    );
  }
  return skin;
};

const emitCeiling = (
  from: IntVec3,
  to: IntVec3,
  style: CeilingStyle,
  p: TileTuple,
  emissiveTile: string,
  stripColor?: string,
  stairHeadroomCells: ReadonlySet<number> = new Set(),
  ceilingFinish: CeilingFinish = 'full',
): readonly SubVoxelBoxIR[] => {
  if (ceilingFinish === 'exposed') return [];
  const rect = [(from[0] + 1) * U, to[0] * U, (from[2] + 1) * U, to[2] * U, to[1] * U] as const;
  if (style === 'open_truss') return emitOpenTrussPlates(rect, p, stairHeadroomCells);
  return [
    ...emitCeilingSkin(from, to, rect, style, p, stairHeadroomCells),
    ...emitCeilingRibs(from, to, rect, style, p, stairHeadroomCells, emissiveTile, stripColor),
  ].map((box) => ({ ...box, contactShade: style === 'beamed' }));
};

interface InteriorShellResult {
  readonly architecture: InteriorArchitectureSpec;
  readonly boxes: readonly SubVoxelBoxIR[];
  readonly corbel_blocked_cells: readonly IntVec3[];
  readonly shell_layer_count: number;
}

/** Resolves the 6-slot shell tile tuple, honoring authored room palettes and trim overrides. */
export const resolveShellTiles = (
  catalog: StructureCatalog,
  arch: StyleDnaArch,
  palette?: InteriorRoomPalette,
  trimTile?: string,
): TileTuple => {
  const {
    primary_floor: a,
    alternate_floor: b,
    edge_tile: c,
    wall_tile: d,
    plinth_tile: e,
    ceiling_tile: f,
  } = catalog.style(arch);
  const floorA = palette?.floor ?? a;
  const floorB = palette?.floor && palette.floor === b ? a : b;
  const trim = trimTile ?? palette?.trim ?? c;
  const wall = palette?.wall ?? d;
  const plinth = palette?.plinth ?? e;
  const ceiling = palette?.ceiling ?? f;
  return [floorA, floorB, trim, wall, plinth, ceiling];
};

const needsEmissiveStrip = (
  litCoffers: boolean,
  baseboard: BaseboardStyle,
  molding: MoldingStyle,
  ceiling: CeilingStyle,
): boolean =>
  baseboard === 'led_strip' ||
  molding === 'strip_light' ||
  molding === 'neon_channel' ||
  (ceiling === 'coffered' && litCoffers);

const resolveStripLightColor = (
  catalog: StructureCatalog,
  dna: StyleDna,
  baseboard: BaseboardStyle,
  molding: MoldingStyle,
  ceiling: CeilingStyle,
  baseColor?: string,
  overrideColor?: string,
): string | undefined => {
  if (overrideColor !== undefined) return overrideColor;
  return needsEmissiveStrip(catalog.style(dna.arch).lit_coffers, baseboard, molding, ceiling)
    ? catalog.mood(dna.mood, dna.arch).strip
    : baseColor;
};

const optionalArchitectureOverrides = (
  spec: Partial<InteriorArchitectureSpec> | undefined,
  stripColor?: string,
): Pick<
  InteriorArchitectureSpec,
  'ceiling_finish' | 'trim_tile' | 'accent_color' | 'strip_light_color'
> => ({
  ...(spec?.ceiling_finish === 'exposed' ? { ceiling_finish: 'exposed' as const } : {}),
  ...(spec?.trim_tile ? { trim_tile: spec.trim_tile } : {}),
  ...(spec?.accent_color ? { accent_color: spec.accent_color } : {}),
  ...(stripColor ? { strip_light_color: stripColor } : {}),
});

export const resolveInteriorArchitecture = (
  catalog: StructureCatalog,
  dna: StyleDna,
  spec?: Partial<InteriorArchitectureSpec>,
  finish?: NonNullable<InteriorRoomInput['program']>['finish'],
): InteriorArchitectureSpec => {
  const base = catalog.style(dna.arch);
  const baseboard = spec?.baseboard ?? finish?.baseboard ?? base.baseboard;
  const molding = spec?.molding ?? finish?.molding ?? base.molding ?? 'none';
  const ceiling = spec?.ceiling ?? finish?.ceiling ?? base.ceiling;
  const stripColor = resolveStripLightColor(
    catalog,
    dna,
    baseboard,
    molding,
    ceiling,
    base.strip_light_color,
    spec?.strip_light_color,
  );
  return {
    floor_pattern: spec?.floor_pattern ?? finish?.floor_pattern ?? base.floor_pattern,
    baseboard,
    wainscot:
      spec?.wainscot ??
      (finish?.wainscot === undefined ? base.wainscot : finish.wainscot ? 'paneled' : 'none'),
    molding,
    ceiling,
    ...optionalArchitectureOverrides(spec, stripColor),
  };
};

const emitCornerPosts = (
  from: IntVec3,
  to: IntVec3,
  openings: readonly InteriorOpeningSpan[],
  baseH: number,
  postTile: string,
  capTile: string,
  wallSkipCells: ReadonlySet<number> = new Set(),
): readonly SubVoxelBoxIR[] => {
  const [fy, cy] = [(from[1] + 1) * U, to[1] * U];
  if (cy - fy < 32) return [];
  const out: SubVoxelBoxIR[] = [];
  for (const c of roomCorners(from, to, 1.5)) {
    if (
      wallSkipCells.has(packCellKey(c.ux, c.uz)) ||
      !cornerClear(c, openings, from[1] + 1, to[1] - 1)
    ) {
      continue;
    }
    out.push(
      subvoxelBox(
        `cp_${c.key}`,
        [c.x0, fy + baseH, c.z0, c.x1, cy - 0.5, c.z1],
        postTile,
        'corner_post',
      ),
    );
    const [cx0, cx1] = [
      c.x0 === (from[0] + 1) * U ? c.x0 : c.x0 - 0.35,
      c.x1 === to[0] * U ? c.x1 : c.x1 + 0.35,
    ];
    const [cz0, cz1] = [
      c.z0 === (from[2] + 1) * U ? c.z0 : c.z0 - 0.35,
      c.z1 === to[2] * U ? c.z1 : c.z1 + 0.35,
    ];
    out.push(
      subvoxelBox(
        `cp_cap_${c.key}`,
        [cx0, cy - 3.0, cz0, cx1, cy - 0.5, cz1],
        capTile,
        'corner_post',
      ),
    );
  }
  return out;
};

const resolveShellContext = (
  catalog: StructureCatalog,
  input: InteriorRoomInput,
  structure: Pick<StructuralOccupancy, 'stairs'>,
) => {
  const [from, to] = [input.bounds_from, input.bounds_to];
  const arch = input.architecture;
  const p = resolveShellTiles(catalog, input.style_dna.arch, input.room_palette, arch.trim_tile);
  const walls = roomWallCoords(from, to);
  const { shaftCells, headroomCells, landingCells } = structure.stairs;
  const wallSkipCells = new Set([...shaftCells, ...landingCells]);
  return { arch, p, walls, shaftCells, headroomCells, wallSkipCells };
};

/** Generates the placement-invariant 5-layer architectural shell honoring palettes & room roles. */
export const buildInteriorShell = (
  catalog: StructureCatalog,
  input: InteriorRoomInput,
  structure: Pick<StructuralOccupancy, 'stairs'>,
  corbelCandidates: readonly IntVec3[],
): InteriorShellResult => {
  const [from, to, ops] = [input.bounds_from, input.bounds_to, input.openings];
  const { arch, p, walls, shaftCells, headroomCells, wallSkipCells } = resolveShellContext(
    catalog,
    input,
    structure,
  );
  const style = catalog.style(input.style_dna.arch);
  const trim = catalog.trim.profiles[style.trim_profile];
  if (!trim) {
    throw new Error(`Unknown trim profile "${style.trim_profile}" for room "${input.room_id}".`);
  }
  const emissiveTile = trim.slots.opening.paneTile;
  const metalTile = style.furnishings.metal;
  const baseboard = resolveBaseboardProfile(arch, p, emissiveTile);
  const boxes: SubVoxelBoxIR[] = [
    ...emitFloorPattern(from, to, arch.floor_pattern, p, collectSunkenMask(input, shaftCells)),
    ...emitBaseAndMold(walls, ops, from, to, baseboard, arch, p, emissiveTile, wallSkipCells),
    ...emitWainscot(walls, ops, from[1], to[1], baseboard.height, arch.wainscot, p, wallSkipCells),
    ...emitCornerPosts(from, to, ops, baseboard.height, baseboard.cornerTile, p[2], wallSkipCells),
    ...emitOpeningMillwork(walls, input, p, metalTile, wallSkipCells),
    ...emitStaircaseMillwork(input, p),
    ...emitCeiling(
      from,
      to,
      arch.ceiling,
      p,
      emissiveTile,
      arch.strip_light_color,
      headroomCells,
      arch.ceiling_finish,
    ),
  ];
  const guard = filterSafeExteriorCorbels(
    corbelCandidates,
    [{ from, to, enclosed: input.kind !== 'courtyard' }],
    ops,
  );
  const layers = [
    arch.floor_pattern,
    arch.baseboard,
    arch.wainscot,
    arch.molding ?? 'none',
    arch.ceiling,
  ];
  return {
    architecture: arch,
    boxes,
    corbel_blocked_cells: guard.blocked,
    shell_layer_count: layers.filter((l) => l !== 'none').length,
  };
};

/** Composes furniture-aware wall decoration from final resolved furniture placements. */
export const buildInteriorWallDecor = (
  catalog: StructureCatalog,
  input: InteriorRoomInput,
  structure: Pick<StructuralOccupancy, 'stairs'>,
  props: readonly InteriorPropSpec[],
): readonly SubVoxelBoxIR[] => {
  const { p, walls, wallSkipCells } = resolveShellContext(catalog, input, structure);
  return emitWallDecor(catalog, walls, input, p, wallSkipCells, props);
};

// --- Moved from volume/circulation/place for strict DAG ---
export interface CellSpan {
  readonly y0: number;
  readonly y1: number;
}
export type OccupiedMap = Map<number, CellSpan[]>;
export type ReadonlyOccupiedMap = ReadonlyMap<number, readonly CellSpan[]>;

export interface InteriorBounds {
  readonly x0: number;
  readonly x1: number;
  readonly z0: number;
  readonly z1: number;
  readonly floorY: number;
  readonly slabY: number;
  readonly ceilY: number;
  readonly shape?: StructureRoomMeta['shape'];
}

export interface StructuralOccupancyGrid {
  readonly physics: GridOccupancyQuery;
  readonly shape?: StructureRoomMeta['shape'];
}

export interface StairMasks {
  /** Columns filled by staircase steps; never walkable on this floor. */
  readonly stepCells: ReadonlySet<number>;
  /** Step columns plus mezzanine stair feet; kept free of floor trim and corridors. */
  readonly shaftCells: ReadonlySet<number>;
  /** Columns whose ceiling stays open above a climbing staircase. */
  readonly headroomCells: ReadonlySet<number>;
  /** Floor-level entry and exit landings. */
  readonly landingCells: ReadonlySet<number>;
}

/**
 * Structural occupancy of one room (walls, openings, stairs, sculpted volumes), resolved once
 * before any trim, decor, corridor, or furniture that has to avoid it.
 */
export interface StructuralOccupancy {
  readonly bounds: InteriorBounds;
  readonly volumeBoxes: readonly SubVoxelBoxIR[];
  readonly shellBoxes: readonly SubVoxelBoxIR[];
  readonly stairs: StairMasks;
  readonly partitionCells: ReadonlySet<number>;
  readonly solids: ReadonlyOccupiedMap;
  /** Real voxel collision spans, distinct from the synthetic keep-clear and trim spans. */
  readonly gridSolids: ReadonlyOccupiedMap;
  readonly solidAt: GridOccupancyQuery['solidAt'];
  readonly unsupportedFloor: ReadonlySet<number>;
  readonly ceilingSupports: ReadonlySet<number>;
  readonly floorSupports: ReadonlyOccupiedMap;
  readonly doorClear: ReadonlyOccupiedMap;
  readonly windowClear: ReadonlyOccupiedMap;
  readonly stairClear: ReadonlyOccupiedMap;
}

interface SafeCorbelPartition {
  readonly safe: readonly IntVec3[];
  readonly blocked: readonly IntVec3[];
}

/** Guards exterior corbels against penetrating enclosed interior rooms or openings. */
const filterSafeExteriorCorbels = (
  candidates: readonly IntVec3[],
  rooms: readonly Pick<StructureRoomMeta, 'from' | 'to' | 'enclosed'>[],
  openings: readonly InteriorOpeningSpan[] = [],
): SafeCorbelPartition => {
  const safe: IntVec3[] = [];
  const blocked: IntVec3[] = [];
  for (const cell of candidates) {
    if (
      isOpeningCell(openings, ...cell) ||
      rooms.some((room) => room.enclosed && classifyRoomCell(room, ...cell) === 'interior')
    ) {
      blocked.push(cell);
    } else {
      safe.push(cell);
    }
  }
  return { safe, blocked };
};

export const hashSeed01 = (seed: number, salt: string): number =>
  fnv1a32(salt, (FNV1A_OFFSET ^ (seed | 0)) >>> 0) / 4294967296;

interface VolumeRect {
  readonly ox: number;
  readonly oz: number;
  readonly w: number;
  readonly d: number;
}

export interface ZoneFootprint {
  readonly x0: number;
  readonly x1: number;
  readonly z0: number;
  readonly z1: number;
}

const WEST = new Set<VolumeAnchor>(['west', 'nw', 'sw']);

const EAST = new Set<VolumeAnchor>(['east', 'ne', 'se']);

const NORTH = new Set<VolumeAnchor>(['north', 'nw', 'ne']);

const SOUTH = new Set<VolumeAnchor>(['south', 'sw', 'se']);

/** Anchors a [w, d] footprint inside inclusive [ix0..ix1, iz0..iz1] interior bounds. */
export const resolveAnchor = (
  anchor: VolumeAnchor,
  ix0: number,
  ix1: number,
  iz0: number,
  iz1: number,
  w: number,
  d: number,
): IntVec2 => {
  const [cx, cz] = [Math.floor((ix0 + ix1 - w + 1) / 2), Math.floor((iz0 + iz1 - d + 1) / 2)];
  return [
    Math.max(ix0, WEST.has(anchor) ? ix0 : EAST.has(anchor) ? ix1 - w + 1 : cx),
    Math.max(iz0, NORTH.has(anchor) ? iz0 : SOUTH.has(anchor) ? iz1 - d + 1 : cz),
  ];
};

const mezSpan = (
  min: number,
  max: number,
  on: CardinalFacing,
  lo: CardinalFacing,
  hi: CardinalFacing,
  depth: number,
): IntVec2 =>
  on === hi
    ? [Math.max(min, max - depth + 1), max]
    : on === lo
      ? [min, Math.min(max, min + depth - 1)]
      : [min, max];

/** Resolves block footprint [ox, oz, w, d] for a platform or sunken volume inside room bounds. */
export const resolvePlatformRect = (
  room: Pick<InteriorRoomInput, 'bounds_from' | 'bounds_to'>,
  spec: PlatformVolumeSpec,
): VolumeRect => {
  const [bf, bt] = [room.bounds_from, room.bounds_to];
  const [w, d] = [
    Math.max(1, Math.min(spec.size[0], bt[0] - bf[0] - 1)),
    Math.max(1, Math.min(spec.size[1], bt[2] - bf[2] - 1)),
  ];
  const [ox, oz] =
    spec.from ??
    resolveAnchor(spec.on ?? 'north', bf[0] + 1, bt[0] - 1, bf[2] + 1, bt[2] - 1, w, d);
  return { ox, oz, w, d };
};

/** Resolves block footprint [ox, oz, w, d] for a mezzanine deck inside room bounds. */
export const resolveMezzanineRect = (
  room: Pick<InteriorRoomInput, 'bounds_from' | 'bounds_to'>,
  spec: MezzanineVolumeSpec,
): VolumeRect => {
  const [bf, bt] = [room.bounds_from, room.bounds_to];
  const [ox0, ox1] = mezSpan(bf[0] + 1, bt[0] - 1, spec.on, 'west', 'east', spec.depth);
  const [oz0, oz1] = mezSpan(bf[2] + 1, bt[2] - 1, spec.on, 'north', 'south', spec.depth);
  return { ox: ox0, oz: oz0, w: ox1 - ox0 + 1, d: oz1 - oz0 + 1 };
};

export const rectToFootprint = (rect: VolumeRect): ZoneFootprint => ({
  x0: rect.ox,
  x1: rect.ox + rect.w - 1,
  z0: rect.oz,
  z1: rect.oz + rect.d - 1,
});

/** Resolves inclusive interior [x0..x1, z0..z1] cell bounds for a zone_id or the full room. */

const box = subvoxelBox;
const strip = wallStripBox;

interface ClippedOpening {
  readonly opU0: number;
  readonly opU1: number;
  readonly runs: readonly (readonly [number, number])[];
  readonly leftOverhangClear: boolean;
  readonly rightOverhangClear: boolean;
}

const resolveClippedOpening = (
  op: InteriorOpeningSpan,
  wc: WallSpan,
  wallSkipCells: ReadonlySet<number>,
): ClippedOpening | null => {
  const [opU0, opU1] = openingWallCellSpan(op, wc.alongX);
  const runs = collectUnreservedWallRuns(wc, opU0, opU1, wallSkipCells);
  if (runs.length === 0) return null;
  return {
    opU0,
    opU1,
    runs,
    leftOverhangClear: !isWallCellReserved(wc, opU0 - 1, wallSkipCells),
    rightOverhangClear: !isWallCellReserved(wc, opU1 + 1, wallSkipCells),
  };
};

const emitRunStrips = (
  baseId: string,
  wc: WallSpan,
  clipped: ClippedOpening,
  overhang: number,
  y0: number,
  y1: number,
  depth: number,
  tile: string,
  tag: string,
  out: SubVoxelBoxIR[],
): void => {
  const { opU0, opU1, runs, leftOverhangClear, rightOverhangClear } = clipped;
  for (const [idx, [r0, r1]] of runs.entries()) {
    const a = r0 * U - (r0 === opU0 && leftOverhangClear ? overhang : 0);
    const b = (r1 + 1) * U + (r1 === opU1 && rightOverhangClear ? overhang : 0);
    const id = runs.length === 1 ? baseId : `${baseId}_${idx}`;
    out.push(strip(id, wc, [a, b, y0, y1, depth], tile, tag));
  }
};

const emitOpeningJambs = (
  op: InteriorOpeningSpan,
  wc: WallSpan,
  clipped: ClippedOpening,
  outer: number,
  inner: number,
  y0: number,
  y1: number,
  depth: number,
  tile: string,
  tag: string,
  out: SubVoxelBoxIR[],
): void => {
  const { opU0, opU1, runs, leftOverhangClear, rightOverhangClear } = clipped;
  const first = runs[0];
  if (first && first[0] === opU0) {
    const u0 = opU0 * U;
    const a = leftOverhangClear ? u0 - outer : u0;
    out.push(strip(`op_${op.id}_jl`, wc, [a, u0 + inner, y0, y1, depth], tile, tag));
  }
  const last = runs[runs.length - 1];
  if (last && last[1] === opU1) {
    const u1 = (opU1 + 1) * U;
    const b = rightOverhangClear ? u1 + outer : u1;
    out.push(strip(`op_${op.id}_jr`, wc, [u1 - inner, b, y0, y1, depth], tile, tag));
  }
};

const emitWindowMillwork = (
  op: InteriorOpeningSpan,
  wc: WallSpan,
  clipped: ClippedOpening,
  p: TileTuple,
  finish: NonNullable<InteriorRoomInput['program']>['finish'],
  out: SubVoxelBoxIR[],
): void => {
  const [y0, y1] = openingVerticalSpan(op);
  const trimTile = finish?.plinth_trim ? p[4] : p[2];
  // Deep projecting window sill ledge & apron
  emitRunStrips(
    `op_${op.id}_sill`,
    wc,
    clipped,
    1.4,
    y0 - 1.6,
    y0 + 0.6,
    2.8,
    trimTile,
    'molding_window',
    out,
  );
  emitRunStrips(
    `op_${op.id}_apron`,
    wc,
    clipped,
    0.8,
    y0 - 2.8,
    y0 - 1.6,
    1.4,
    p[2],
    'molding_window',
    out,
  );
  // Side casing jambs & projecting header lintel
  emitOpeningJambs(op, wc, clipped, 1.5, 0.3, y0, y1, 1.8, trimTile, 'molding_window', out);
  emitRunStrips(
    `op_${op.id}_hd`,
    wc,
    clipped,
    1.8,
    y1 - 0.3,
    y1 + 1.8,
    2.2,
    trimTile,
    'molding_window',
    out,
  );
};

const emitDoorMillwork = (
  op: InteriorOpeningSpan,
  wc: WallSpan,
  clipped: ClippedOpening,
  fy: number,
  p: TileTuple,
  metalTile: string,
  finish: NonNullable<InteriorRoomInput['program']>['finish'],
  wallSkipCells: ReadonlySet<number>,
  out: SubVoxelBoxIR[],
): void => {
  const [y0, y1] = openingVerticalSpan(op, fy);
  const trimTile = finish?.plinth_trim ? p[4] : p[2];
  emitOpeningJambs(op, wc, clipped, 1.8, 0.4, y0, y1, 1.9, trimTile, 'molding_door', out);
  emitRunStrips(
    `op_${op.id}_hd`,
    wc,
    clipped,
    2.2,
    y1 - 0.2,
    y1 + 2.2,
    2.4,
    trimTile,
    'molding_door',
    out,
  );
  if (op.kind === 'door') {
    // Raised threshold strip & hinge hardware
    emitRunStrips(`op_${op.id}_thr`, wc, clipped, 0, fy, fy + 0.7, 2.6, p[4], 'molding_door', out);
    const u0 = clipped.opU0 * U;
    const u1 = (clipped.opU1 + 1) * U;
    const hingeU = op.hinge === 'right' ? u1 - 2.4 : u0 + 0.4;
    if (isWallSpanUnreserved(wc, hingeU, hingeU + 2.0, wallSkipCells)) {
      for (const [idx, hy] of [y0 + 6.0, y1 - 8.0].entries()) {
        out.push(
          strip(
            `op_${op.id}_hg${idx}`,
            wc,
            [hingeU, hingeU + 2.0, hy, hy + 1.0, 2.1, 1.5],
            metalTile,
            'molding_door',
          ),
        );
      }
    }
  }
};

/** Emits interior window sills/jambs/headers and doorway jambs/lintels/thresholds/hinges. */
const emitOpeningMillwork = (
  walls: readonly WallSpan[],
  input: InteriorRoomInput,
  p: TileTuple,
  metalTile: string,
  wallSkipCells: ReadonlySet<number>,
): readonly SubVoxelBoxIR[] => {
  const wallMap = new Map(walls.map((w) => [w.wall, w]));
  const finish = input.program?.finish;
  const fy = (input.bounds_from[1] + 1) * U;
  const out: SubVoxelBoxIR[] = [];
  for (const op of input.openings) {
    const wc = wallMap.get(op.wall);
    if (!wc) continue;
    const clipped = resolveClippedOpening(op, wc, wallSkipCells);
    if (!clipped) continue;
    if (op.kind === 'window' || op.kind === 'bay_window') {
      emitWindowMillwork(op, wc, clipped, p, finish, out);
    } else if (op.kind === 'door' || op.kind === 'arch') {
      emitDoorMillwork(op, wc, clipped, fy, p, metalTile, finish, wallSkipCells, out);
    }
  }
  return out;
};

const emitStairNewelAndRail = (
  stair: InteriorStairSpan,
  p: TileTuple,
  out: SubVoxelBoxIR[],
): void => {
  const rails = stair.rail_cells ?? [];
  if (rails.length === 0) return;
  for (let i = 0; i < rails.length; i += 1) {
    const [rx, ry, rz] = rails[i]!;
    const [x0, y0, z0] = [rx * U, ry * U, rz * U];
    const isEnd = i === 0 || i === rails.length - 1;
    if (isEnd) {
      // Turned timber newel post with chamfered finial cap
      out.push(
        box(
          `st_nw_${stair.id}_${i}`,
          [x0 + 6.2, y0, z0 + 6.2, x0 + 9.8, y0 + 15.5, z0 + 9.8],
          p[2],
          'molding_stair',
        ),
        box(
          `st_nc_${stair.id}_${i}`,
          [x0 + 5.6, y0 + 15.5, z0 + 5.6, x0 + 10.4, y0 + 17.2, z0 + 10.4],
          p[2],
          'molding_stair',
        ),
      );
    } else {
      // Slatted balusters & handrail cap
      out.push(
        box(
          `st_bl_${stair.id}_${i}`,
          [x0 + 7.0, y0, z0 + 7.0, x0 + 9.0, y0 + 13.5, z0 + 9.0],
          p[0],
          'molding_stair',
        ),
        box(
          `st_hr_${stair.id}_${i}`,
          [x0 + 5.8, y0 + 13.5, z0 + 5.8, x0 + 10.2, y0 + 15.0, z0 + 10.2],
          p[2],
          'molding_stair',
        ),
      );
    }
  }
};

/** Emits interior staircase newel posts, balusters, and handrail caps. */
const emitStaircaseMillwork = (
  input: InteriorRoomInput,
  p: TileTuple,
): readonly SubVoxelBoxIR[] => {
  const stairs = input.stairs ?? [];
  if (stairs.length === 0) return [];
  const out: SubVoxelBoxIR[] = [];
  for (const stair of stairs) emitStairNewelAndRail(stair, p, out);
  return out;
};

const isVolumeBlockedWallCell = (
  volumes: readonly InteriorVolumeSpec[],
  from: IntVec3,
  wall: CardinalFacing,
  u: number,
): boolean => {
  const ax = wall === 'north' || wall === 'south';
  const baseU = (ax ? from[0] : from[2]) + 1;
  return volumes.some((v) => {
    if (v.kind === 'alcove' && v.wall === wall) {
      return u >= baseU + v.at_u && u < baseU + v.at_u + v.width_b;
    }
    return v.kind === 'mezzanine' && v.on === wall;
  });
};

const isWallCellFree = (
  wc: WallSpan,
  u: number,
  input: InteriorRoomInput,
  wallSkipCells: ReadonlySet<number>,
  used: ReadonlySet<number>,
): boolean => {
  if (u < wc.uMin + 1 || u > wc.uMax - 1 || used.has(u)) return false;
  if (wallSkipCells.has(wallCellKey(wc, u))) return false;
  if (isOpeningAt(input.openings, wc.wall, u, input.bounds_from[1] + 1, input.bounds_to[1] - 1)) {
    return false;
  }
  return !isVolumeBlockedWallCell(input.volumes, input.bounds_from, wc.wall, u);
};

const emitSconce = (
  wc: WallSpan,
  u: number,
  fy: number,
  p: TileTuple,
  input: WallInput,
  out: SubVoxelBoxIR[],
): void => {
  const u0 = u * U;
  const id = `ws_${wc.wall}_${u}`;
  const parts = [
    strip(`${id}_bp`, wc, [u0 + 6.5, u0 + 9.5, fy + 33, fy + 40, 0.9], p[4], 'wall_sconce'),
    strip(
      `${id}_arm`,
      wc,
      [u0 + 7.3, u0 + 8.7, fy + 35, fy + 36.2, 1.75, 0.85],
      input.metal,
      'wall_sconce',
    ),
    strip(
      `${id}_gl`,
      wc,
      [u0 + 6.7, u0 + 9.3, fy + 36.2, fy + 39.5, 1.95, 0.9],
      input.emissive,
      'wall_sconce',
      'emissive',
      input.fixture_tint,
    ),
    strip(
      `${id}_cp`,
      wc,
      [u0 + 6.3, u0 + 9.7, fy + 39.5, fy + 40.5, 1.98, 0.75],
      input.metal,
      'wall_sconce',
    ),
  ];
  for (const part of parts) out.push({ ...part, contactShade: false });
};

const emitFocalTapestry = (
  wc: WallSpan,
  u: number,
  fy: number,
  p: TileTuple,
  input: WallInput,
  out: SubVoxelBoxIR[],
): void => {
  const u0 = u * U;
  const id = `wt_${wc.wall}_${u}`;
  out.push(
    strip(
      `${id}_rod`,
      wc,
      [u0 + 2.0, u0 + 14.0, fy + 43.0, fy + 44.2, 1.4],
      input.metal,
      'wall_frame',
    ),
    strip(`${id}_fr`, wc, [u0 + 3.0, u0 + 13.0, fy + 31.0, fy + 43.0, 1.1], p[2], 'wall_frame'),
    strip(
      `${id}_art`,
      wc,
      [u0 + 4.2, u0 + 11.8, fy + 32.2, fy + 41.8, 1.5, 1.0],
      input.art,
      'wall_frame',
    ),
    strip(
      `${id}_crest`,
      wc,
      [u0 + 6.5, u0 + 9.5, fy + 35.5, fy + 38.5, 1.8, 1.4],
      input.highlight,
      'wall_frame',
    ),
  );
};

const emitHangingRail = (
  wc: WallSpan,
  u: number,
  fy: number,
  p: TileTuple,
  input: WallInput,
  out: SubVoxelBoxIR[],
): void => {
  const u0 = u * U;
  const id = `wkr_${wc.wall}_${u}`;
  out.push(
    strip(
      `${id}_bar`,
      wc,
      [u0 + 1.5, u0 + 14.5, fy + 39.5, fy + 40.8, 2.2],
      input.metal,
      input.utilityTag,
    ),
    strip(`${id}_pl`, wc, [u0 + 1.5, u0 + 14.5, fy + 34.0, fy + 35.4, 3.8], p[2], input.utilityTag),
    strip(
      `${id}_it`,
      wc,
      [u0 + 6.8, u0 + 8.8, fy + 35.4, fy + 38.4, 3.2, 1.0],
      input.display_tile,
      input.utilityTag,
    ),
  );
};

const emitHookRack = (
  wc: WallSpan,
  u: number,
  fy: number,
  p: TileTuple,
  input: WallInput,
  out: SubVoxelBoxIR[],
): void => {
  const u0 = u * U;
  const id = `wtr_${wc.wall}_${u}`;
  out.push(
    strip(`${id}_bd`, wc, [u0 + 1.5, u0 + 14.5, fy + 34.5, fy + 37.5, 1.2], p[2], input.utilityTag),
    strip(
      `${id}_t1`,
      wc,
      [u0 + 3.0, u0 + 4.2, fy + 29.5, fy + 36.5, 1.8, 1.0],
      input.metal,
      input.utilityTag,
    ),
    strip(
      `${id}_t2`,
      wc,
      [u0 + 7.4, u0 + 8.6, fy + 30.0, fy + 36.5, 1.8, 1.0],
      input.metal,
      input.utilityTag,
    ),
    strip(
      `${id}_t3`,
      wc,
      [u0 + 11.4, u0 + 12.8, fy + 31.0, fy + 36.5, 1.8, 1.0],
      input.metal,
      input.utilityTag,
    ),
  );
};

const emitShelf = (
  wc: WallSpan,
  u: number,
  sy: number,
  p: TileTuple,
  input: WallInput,
  out: SubVoxelBoxIR[],
): void => {
  const u0 = u * U;
  const id = `wsh_${wc.wall}_${u}`;
  out.push(
    strip(`${id}_bl`, wc, [u0 + 2.6, u0 + 3.8, sy, sy + 1.8, 3.4], input.metal, input.utilityTag),
    strip(`${id}_br`, wc, [u0 + 12.2, u0 + 13.4, sy, sy + 1.8, 3.4], input.metal, input.utilityTag),
    strip(`${id}_pl`, wc, [u0 + 2.0, u0 + 14.0, sy + 1.8, sy + 3.2, 4.2], p[2], input.utilityTag),
    strip(
      `${id}_it`,
      wc,
      [u0 + 4.2, u0 + 6.6, sy + 3.2, sy + 6.4, 3.6, 1.0],
      input.display_tile,
      input.utilityTag,
    ),
  );
};

const propCenterUOnWall = (
  prop: InteriorPropSpec,
  wc: WallSpan,
  from: IntVec3,
  to: IntVec3,
): number | null => {
  const [wB, dB] = prop.size ?? [1, 1];
  const [rw, rd] = prop.facing === 'east' || prop.facing === 'west' ? [dB, wB] : [wB, dB];
  const near =
    (wc.wall === 'north' && prop.at[2] <= from[2] + 2) ||
    (wc.wall === 'south' && prop.at[2] + rd >= to[2] - 1) ||
    (wc.wall === 'west' && prop.at[0] <= from[0] + 2) ||
    (wc.wall === 'east' && prop.at[0] + rw >= to[0] - 1);
  if (!near) return null;
  return Math.floor(wc.alongX ? prop.at[0] + rw * 0.5 : prop.at[2] + rd * 0.5);
};

const collectFlankingCells = (
  wc: WallSpan,
  openings: readonly InteriorOpeningSpan[],
): readonly number[] => {
  const out: number[] = [];
  for (const op of openings) {
    if (op.wall !== wc.wall || (op.kind !== 'door' && op.kind !== 'arch')) continue;
    const [u0, u1] = openingWallCellSpan(op, wc.alongX);
    out.push(u0 - 1, u1 + 1);
  }
  return out;
};

type WallInput = InteriorRoomInput & {
  readonly utilityTag: string;
  readonly fixture_tint: string;
  readonly art: string;
  readonly display_tile: string;
  readonly metal: string;
  readonly highlight: string;
  readonly emissive: string;
};

const emitFlankingSconces = (
  wc: WallSpan,
  cells: readonly number[],
  fy: number,
  input: WallInput,
  p: TileTuple,
  wallSkipCells: ReadonlySet<number>,
  used: Set<number>,
  sconces: number,
  out: SubVoxelBoxIR[],
): number => {
  let count = sconces;
  for (const flank of cells) {
    if (count >= 2) break;
    if (!isWallCellFree(wc, flank, input, wallSkipCells, used)) continue;
    emitSconce(wc, flank, fy, p, input, out);
    used.add(flank);
    count += 1;
  }
  return count;
};

const placePropFocalDecor = (
  wc: WallSpan,
  input: WallInput,
  props: readonly InteriorPropSpec[],
  p: TileTuple,
  wallSkipCells: ReadonlySet<number>,
  used: Set<number>,
  out: SubVoxelBoxIR[],
): number => {
  const fy = (input.bounds_from[1] + 1) * U;
  const finish = input.program?.finish;
  let sconces = 0;
  for (const prop of props) {
    if (prop.against !== 'wall') continue;
    const cu = propCenterUOnWall(prop, wc, input.bounds_from, input.bounds_to);
    if (cu === null) continue;
    if (finish?.focal_art !== false && isWallCellFree(wc, cu, input, wallSkipCells, used)) {
      if (finish?.hanging_rail) emitHangingRail(wc, cu, fy, p, input, out);
      else emitFocalTapestry(wc, cu, fy, p, input, out);
      used.add(cu);
    }
    sconces = emitFlankingSconces(
      wc,
      [cu - 2, cu + 2],
      fy,
      input,
      p,
      wallSkipCells,
      used,
      sconces,
      out,
    );
  }
  return sconces;
};

const emitBarnLoftLadder = (
  wc: WallSpan,
  u: number,
  fy: number,
  cy: number,
  p: TileTuple,
  out: SubVoxelBoxIR[],
): void => {
  const u0 = u * U;
  const id = `wld_${wc.wall}_${u}`;
  const topY = Math.min(cy - 2.0, fy + 64.0);
  out.push(
    strip(`${id}_rl`, wc, [u0 + 2.4, u0 + 3.8, fy, topY, 2.2], p[2], 'wall_frame_ladder'),
    strip(`${id}_rr`, wc, [u0 + 12.2, u0 + 13.6, fy, topY, 2.2], p[2], 'wall_frame_ladder'),
  );
  for (let ry = fy + 8; ry < topY - 4; ry += 10) {
    out.push(
      strip(
        `${id}_rg_${ry}`,
        wc,
        [u0 + 3.8, u0 + 12.2, ry, ry + 1.4, 2.0, 0.5],
        p[0],
        'wall_frame_ladder',
      ),
    );
  }
};

const emitWallFixtureAt = (
  wc: WallSpan,
  u: number,
  fy: number,
  input: WallInput,
  p: TileTuple,
  placedUtil: number,
  sconces: number,
  out: SubVoxelBoxIR[],
): 'sconce' | 'other' | 'skip' => {
  const finish = input.program?.finish;
  if (finish?.hanging_rail) {
    emitHangingRail(wc, u, fy, p, input, out);
    return 'other';
  }
  if (finish?.loft_access && placedUtil === 0 && wc.wall === 'north') {
    emitBarnLoftLadder(wc, u, fy, input.bounds_to[1] * U, p, out);
    return 'other';
  }
  if (finish?.wall_hooks) {
    emitHookRack(wc, u, fy, p, input, out);
    return 'other';
  }
  if (finish?.wall_lighting || (placedUtil > 0 && sconces === 0)) {
    emitSconce(wc, u, fy, p, input, out);
    return 'sconce';
  }
  if (placedUtil === 0 && (wc.wall === 'north' || wc.wall === 'west')) {
    emitFocalTapestry(wc, u, fy, p, input, out);
    return 'other';
  }
  if (sconces === 0) {
    emitSconce(wc, u, fy, p, input, out);
    return 'sconce';
  }
  if (input.bounds_to[1] * U - fy < 56) return 'skip';
  emitShelf(wc, u, fy + 38, p, input, out);
  return 'other';
};

const placeWallFocalAndFlanks = (
  wc: WallSpan,
  input: WallInput,
  props: readonly InteriorPropSpec[],
  p: TileTuple,
  wallSkipCells: ReadonlySet<number>,
  out: SubVoxelBoxIR[],
): void => {
  const fy = (input.bounds_from[1] + 1) * U;
  const used = new Set<number>();
  let sconces = placePropFocalDecor(wc, input, props, p, wallSkipCells, used, out);
  sconces = emitFlankingSconces(
    wc,
    collectFlankingCells(wc, input.openings),
    fy,
    input,
    p,
    wallSkipCells,
    used,
    sconces,
    out,
  );
  const midU = Math.floor((wc.uMin + wc.uMax) * 0.5);
  const finish = input.program?.finish;
  const utilCap = finish?.wall_hooks || finish?.hanging_rail || finish?.wall_lighting ? 1 : 2;
  let placedUtil = 0;
  for (const u of [midU, wc.uMin + 2, wc.uMax - 2]) {
    if (placedUtil >= utilCap || !isWallCellFree(wc, u, input, wallSkipCells, used)) continue;
    const res = emitWallFixtureAt(wc, u, fy, input, p, placedUtil, sconces, out);
    if (res === 'skip') continue;
    if (res === 'sconce') sconces += 1;
    used.add(u);
    placedUtil += 1;
  }
};

/** Emits furniture-aware and program-driven wall composition (focal art, flanking sconces, utility racks). */
const emitWallDecor = (
  catalog: StructureCatalog,
  walls: readonly WallSpan[],
  input: InteriorRoomInput,
  p: TileTuple,
  wallSkipCells: ReadonlySet<number>,
  props: readonly InteriorPropSpec[],
): readonly SubVoxelBoxIR[] => {
  const [from, to] = [input.bounds_from, input.bounds_to];
  if (to[1] * U - (from[1] + 1) * U < 48) return [];
  const out: SubVoxelBoxIR[] = [];
  const style = catalog.style(input.style_dna.arch);
  const trim = catalog.trim.profiles[style.trim_profile];
  if (!trim) {
    throw new Error(`Unknown trim profile "${style.trim_profile}" for room "${input.room_id}".`);
  }
  const {
    art,
    display_tile,
    metal,
    highlight_tile: highlight,
    utility_tag: utilityTag,
  } = style.furnishings;
  const { fixture_tint } = catalog.mood(input.style_dna.mood, input.room_id);
  const wallInput: WallInput = {
    ...input,
    art,
    display_tile,
    metal,
    highlight,
    emissive: trim.slots.opening.paneTile,
    fixture_tint,
    utilityTag,
  };
  for (const wc of walls) {
    placeWallFocalAndFlanks(wc, wallInput, props, p, wallSkipCells, out);
  }
  return out.map((box) => ({ ...box, fixture: 'mounted' }));
};
