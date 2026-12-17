import { wallStripBox } from './shellTypes';
import { SUBVOXEL_UNITS_PER_BLOCK } from '../contract';
import {
  type BandTuple,
  type BoxBounds6,
  type Layer,
  subvoxelBox,
  type TileTuple,
  type VerticalSpan,
  wallAlongX,
  type WallSpan,
} from './shellTypes';
import type { CardinalFacing, IntVec3 } from '../../../project/structure/contract';
import {
  type BaseboardStyle,
  type InteriorArchitectureSpec,
  type InteriorOpeningSpan,
  type SubVoxelBoxIR,
  type WainscotStyle,
} from '../contract';
import { packCellKey } from '../tiles';

export const openingWallCellSpan = (
  op: InteriorOpeningSpan,
  alongX: boolean,
): readonly [number, number] => (alongX ? [op.from[0], op.to[0]] : [op.from[2], op.to[2]]);

export const openingVerticalSpan = (
  op: InteriorOpeningSpan,
  minY = -Infinity,
): readonly [number, number] => [
  Math.max(minY, op.from[1] * SUBVOXEL_UNITS_PER_BLOCK),
  (op.to[1] + 1) * SUBVOXEL_UNITS_PER_BLOCK,
];

export const isOpeningAt = (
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

export const wallCellKey = (wc: WallSpan, u: number): number => {
  const cellFixed =
    wc.inward > 0
      ? Math.floor(wc.fixed / SUBVOXEL_UNITS_PER_BLOCK)
      : Math.floor(wc.fixed / SUBVOXEL_UNITS_PER_BLOCK) - 1;
  return wc.alongX ? packCellKey(u, cellFixed) : packCellKey(cellFixed, u);
};

/** Checks whether a wall-adjacent interior cell is reserved (e.g. stair shaft or landing). */
export const isWallCellReserved = (
  wc: WallSpan,
  u: number,
  wallSkipCells: ReadonlySet<number>,
): boolean => wallSkipCells.has(wallCellKey(wc, u));

/** Partitions an inclusive wall cell span `[uMin, uMax]` into maximal unreserved runs. */
export const collectUnreservedWallRuns = (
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
export const isWallSpanUnreserved = (
  wc: WallSpan,
  a: number,
  b: number,
  wallSkipCells: ReadonlySet<number>,
): boolean => {
  if (b <= a) return false;
  if (wallSkipCells.size === 0) return true;
  const c0 = Math.floor(a / SUBVOXEL_UNITS_PER_BLOCK);
  const c1 = Math.ceil(b / SUBVOXEL_UNITS_PER_BLOCK) - 1;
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
        const span = [
          u * SUBVOXEL_UNITS_PER_BLOCK,
          (u + 1) * SUBVOXEL_UNITS_PER_BLOCK,
          y0,
          y1,
          depth,
        ] as const;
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
  const [u0, u1] = [u * SUBVOXEL_UNITS_PER_BLOCK, (u + 1) * SUBVOXEL_UNITS_PER_BLOCK];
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

export const emitWainscot = (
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
  const [fy, cy, out] = [
    (fromY + 1) * SUBVOXEL_UNITS_PER_BLOCK,
    toY * SUBVOXEL_UNITS_PER_BLOCK,
    [] as SubVoxelBoxIR[],
  ];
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
export const resolveBaseboardProfile = (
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
  const fy = (fromY + 1) * SUBVOXEL_UNITS_PER_BLOCK;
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
  const cy = toY * SUBVOXEL_UNITS_PER_BLOCK;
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

export const roomCorners = (from: IntVec3, to: IntVec3, sz: number): readonly CornerSpec[] => {
  const [ix0, ix1, iz0, iz1] = [
    (from[0] + 1) * SUBVOXEL_UNITS_PER_BLOCK,
    to[0] * SUBVOXEL_UNITS_PER_BLOCK,
    (from[2] + 1) * SUBVOXEL_UNITS_PER_BLOCK,
    to[2] * SUBVOXEL_UNITS_PER_BLOCK,
  ];
  const [ux0, ux1, uz0, uz1] = [from[0] + 1, to[0] - 1, from[2] + 1, to[2] - 1];
  return [
    cnr('nw', ix0, iz0, sz, 'north', 'west', ux0, uz0),
    cnr('ne', ix1 - sz, iz0, sz, 'north', 'east', ux1, uz0),
    cnr('sw', ix0, iz1 - sz, sz, 'south', 'west', ux0, uz1),
    cnr('se', ix1 - sz, iz1 - sz, sz, 'south', 'east', ux1, uz1),
  ];
};

export const cornerClear = (
  c: CornerSpec,
  openings: readonly InteriorOpeningSpan[],
  y0: number,
  y1: number,
): boolean =>
  !isOpeningAt(openings, c.wx, c.ux, y0, y1) && !isOpeningAt(openings, c.wz, c.uz, y0, y1);

export const emitBaseAndMold = (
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
  const fy = (fromY + 1) * SUBVOXEL_UNITS_PER_BLOCK;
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
  const cx0 = Math.floor(b[0] / SUBVOXEL_UNITS_PER_BLOCK);
  const cx1 = Math.floor((b[3] - 0.01) / SUBVOXEL_UNITS_PER_BLOCK);
  const cz0 = Math.floor(b[2] / SUBVOXEL_UNITS_PER_BLOCK);
  const cz1 = Math.floor((b[5] - 0.01) / SUBVOXEL_UNITS_PER_BLOCK);
  for (let cx = cx0; cx <= cx1; cx += 1) {
    for (let cz = cz0; cz <= cz1; cz += 1) {
      if (stairHeadroomCells.has(packCellKey(cx, cz))) return true;
    }
  }
  return false;
};

export const pushMaskedBox = (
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

export const pushClippedSpan = (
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
  const u0 = Math.floor(spanLo / SUBVOXEL_UNITS_PER_BLOCK);
  const u1 = Math.floor((spanHi - 0.01) / SUBVOXEL_UNITS_PER_BLOCK);
  let runStart: number | null = null;
  for (let u = u0; u <= u1 + 1; u += 1) {
    const segLo = Math.max(spanLo, u * SUBVOXEL_UNITS_PER_BLOCK);
    const segHi = Math.min(spanHi, (u + 1) * SUBVOXEL_UNITS_PER_BLOCK);
    const slice: BoxBounds6 = alongX
      ? [segLo, bounds[1], bounds[2], segHi, bounds[4], bounds[5]]
      : [bounds[0], bounds[1], segLo, bounds[3], bounds[4], segHi];
    const blocked = u > u1 || boundsOverlapHeadroom(slice, stairHeadroomCells);
    if (!blocked && runStart === null) runStart = u;
    else if (blocked && runStart !== null) {
      const lo = Math.max(spanLo, runStart * SUBVOXEL_UNITS_PER_BLOCK);
      const hi = Math.min(spanHi, u * SUBVOXEL_UNITS_PER_BLOCK);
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
