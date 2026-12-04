import type { CardinalFacing, IntVec3 } from '../../../project/structure/contract';
import {
  SUBVOXEL_UNITS_PER_BLOCK,
  type CeilingStyle,
  type InteriorArchitectureSpec,
  type InteriorOpeningSpan,
  type SubVoxelBoxIR,
  type WainscotStyle,
} from './contract';

export type B6 = readonly [number, number, number, number, number, number];
export type TileTuple = readonly [string, string, string, string, string, string];
type Layer = SubVoxelBoxIR['layer'];
type BandTuple = readonly [string, number, number, number, number, string, string, Layer, string?];

export interface WallSpan {
  readonly wall: CardinalFacing;
  readonly fixed: number;
  readonly inward: 1 | -1;
  readonly alongX: boolean;
  readonly uMin: number;
  readonly uMax: number;
}

export const U = SUBVOXEL_UNITS_PER_BLOCK;

export const bx = (
  id: string,
  b: B6,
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
  ...(semantic_tag ? { semantic_tag } : {}),
  ...(color_tint ? { color_tint } : {}),
});

export const roomWallCoords = (from: IntVec3, to: IntVec3): readonly WallSpan[] => {
  const [xMin, xMax, zMin, zMax] = [from[0] + 1, to[0] - 1, from[2] + 1, to[2] - 1];
  return [
    {
      wall: 'north',
      fixed: (from[2] + 1) * U,
      inward: 1,
      alongX: true,
      uMin: xMin,
      uMax: xMax,
    },
    {
      wall: 'south',
      fixed: to[2] * U,
      inward: -1,
      alongX: true,
      uMin: xMin,
      uMax: xMax,
    },
    {
      wall: 'west',
      fixed: (from[0] + 1) * U,
      inward: 1,
      alongX: false,
      uMin: zMin,
      uMax: zMax,
    },
    {
      wall: 'east',
      fixed: to[0] * U,
      inward: -1,
      alongX: false,
      uMin: zMin,
      uMax: zMax,
    },
  ];
};

export const isOpeningAt = (
  openings: readonly InteriorOpeningSpan[],
  wall: CardinalFacing,
  u: number,
  yLo: number,
  yHi: number,
): boolean => {
  const ax = wall === 'north' || wall === 'south';
  return openings.some((op) => {
    if (op.wall !== wall) return false;
    const [u0, u1] = ax ? [op.from[0], op.to[0]] : [op.from[2], op.to[2]];
    return u >= u0 && u <= u1 && yHi >= op.from[1] && yLo <= op.to[1];
  });
};

export const st = (
  id: string,
  wc: WallSpan,
  s: readonly [number, number, number, number, number, number?],
  tile: string,
  tag: string,
  layer: SubVoxelBoxIR['layer'] = 'opaque',
  tint?: string,
): SubVoxelBoxIR => {
  const [u0, u1, y0, y1, depth, off = 0] = s;
  const [d0, d1] =
    wc.inward > 0 ? [wc.fixed + off, wc.fixed + depth] : [wc.fixed - depth, wc.fixed - off];
  const b: B6 = wc.alongX ? [u0, y0, d0, u1, y1, d1] : [d0, y0, u0, d1, y1, u1];
  return bx(id, b, tile, tag, layer, tint);
};

const emitPerimeterBand = (
  walls: readonly WallSpan[],
  openings: readonly InteriorOpeningSpan[],
  [px, y0, y1, depth, openY, tile, tag, layer, tint]: BandTuple,
): readonly SubVoxelBoxIR[] => {
  const out: SubVoxelBoxIR[] = [];
  for (const wc of walls) {
    for (let u = wc.uMin; u <= wc.uMax; u += 1) {
      if (!isOpeningAt(openings, wc.wall, u, openY, openY)) {
        out.push(
          st(
            `${px}_${wc.wall}_${u}`,
            wc,
            [u * U, (u + 1) * U, y0, y1, depth],
            tile,
            tag,
            layer,
            tint,
          ),
        );
      }
    }
  }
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
  out: SubVoxelBoxIR[],
): void => {
  const [u0, u1] = [u * U, (u + 1) * U];
  const dado = style === 'stone_dado' ? 'stone_bricks' : style === 'brick_dado' ? 'bricks' : p[3];
  const rows: readonly [string, number, number, number, number, number, string, Layer?, string?][] =
    style === 'shoji_lattice'
      ? [
          ['b', u0, u1, fy + baseH, cy - 3, 0.6, 'plaster_white', 'translucent', '#f6eedc'],
          ['s', u0, u0 + 1.5, fy + baseH, cy - 3, 1.4, p[2]],
          ['t', u0, u1, fy + 15, fy + 16.5, 1.4, p[2]],
        ]
      : style === 'tech_ribbed'
        ? [
            ['1', u0 + 1, u0 + 3, fy + baseH, cy - 3, 1.5, 'iron_flue'],
            ['2', u0 + 9, u0 + 11, fy + baseH, cy - 3, 1.5, 'iron_flue'],
            ['h', u0, u1, fy + 16, fy + 17.5, 1.8, 'iron_block'],
          ]
        : [
            ['l', u0, u1, fy + baseH, fy + baseH + 1.5, 1.5, p[2]],
            ['m', u0 + 1, u1 - 1, fy + baseH + 1.5, fy + 14.5, 1.0, dado],
            ['c', u0, u1, fy + 14.5, fy + 16.5, 2.0, p[2]],
          ];
  for (const [suf, a, b, y0, y1, dep, tl, ly, tn] of rows) {
    out.push(
      st(`ws_${wc.wall}_${u}_${suf}`, wc, [a, b, y0, y1, dep], tl, `wainscot_${style}`, ly, tn),
    );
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
): readonly SubVoxelBoxIR[] => {
  if (style === 'none') return [];
  const [fy, cy, out] = [(fromY + 1) * U, toY * U, [] as SubVoxelBoxIR[]];
  for (const wc of walls)
    for (let u = wc.uMin; u <= wc.uMax; u += 1)
      if (!isOpeningAt(openings, wc.wall, u, fromY + 1, fromY + 2))
        emitWainscotCell(wc, u, fy, baseH, cy, style, p, out);
  return out;
};

const baseboardBand = (
  fromY: number,
  arch: InteriorArchitectureSpec,
  p: TileTuple,
): BandTuple | null => {
  if (arch.baseboard === 'none') return null;
  const fy = (fromY + 1) * U;
  const plinth = arch.baseboard === 'stone_plinth';
  const em = arch.baseboard === 'led_strip';
  const h = plinth ? 4 : em ? 1.5 : 2;
  const tl = plinth ? p[4] : em ? 'stained_glass' : p[2];
  return [
    'bb',
    fy,
    fy + h,
    plinth ? 2 : 1.25,
    fromY + 1,
    tl,
    `baseboard_${arch.baseboard}`,
    em ? 'emissive' : 'opaque',
    em ? arch.strip_light_color : undefined,
  ];
};

const moldingBand = (
  toY: number,
  arch: InteriorArchitectureSpec,
  p: TileTuple,
): BandTuple | null => {
  const mold = arch.molding ?? 'none';
  if (mold === 'none') return null;
  const cy = toY * U;
  const em = mold === 'strip_light' || mold === 'neon_channel';
  const tl = em ? 'stained_glass' : mold === 'stone_cornice' ? 'stone_bricks' : p[2];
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
  const [ix0, ix1, iz0, iz1] = [(from[0] + 1) * U, to[0] * U, (from[2] + 1) * U, to[2] * U];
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
  fromY: number,
  toY: number,
  arch: InteriorArchitectureSpec,
  p: TileTuple,
  from?: IntVec3,
  to?: IntVec3,
): readonly SubVoxelBoxIR[] => {
  const bands = [baseboardBand(fromY, arch, p), moldingBand(toY, arch, p)]
    .filter((b): b is BandTuple => b !== null)
    .flatMap((b) => emitPerimeterBand(walls, ops, b));
  if (arch.baseboard === 'none' || !from || !to) return bands;
  const fy = (fromY + 1) * U;
  const plinth = arch.baseboard === 'stone_plinth';
  const h = plinth ? 4.8 : 2.8;
  const tl = plinth ? p[4] : p[2];
  for (const c of roomCorners(from, to, 2.0)) {
    if (cornerClear(c, ops, fromY + 1, fromY + 1)) {
      bands.push(
        bx(`bb_cnr_${c.key}`, [c.x0, fy, c.z0, c.x1, fy + h, c.z1], tl, 'baseboard_corner'),
      );
    }
  }
  return bands;
};

const emitBeamCorbels = (
  u: number,
  b0: number,
  ax: boolean,
  [ix0, ix1, iz0, iz1, cy]: readonly [number, number, number, number, number],
  p: TileTuple,
  out: SubVoxelBoxIR[],
): void => {
  const corbA: B6 = ax
    ? [ix0, cy - 7.5, b0 + 0.5, ix0 + 2, cy - 4.5, b0 + 3.5]
    : [b0 + 0.5, cy - 7.5, iz0, b0 + 3.5, cy - 4.5, iz0 + 2];
  const corbB: B6 = ax
    ? [ix1 - 2, cy - 7.5, b0 + 0.5, ix1, cy - 4.5, b0 + 3.5]
    : [b0 + 0.5, cy - 7.5, iz1 - 2, b0 + 3.5, cy - 4.5, iz1];
  out.push(
    bx(`cl_cb_a_${u}`, corbA, p[2], 'ceiling_beamed'),
    bx(`cl_cb_b_${u}`, corbB, p[2], 'ceiling_beamed'),
  );
};

const emitBeamedOrCoffered = (
  from: IntVec3,
  to: IntVec3,
  rect: readonly [number, number, number, number, number],
  style: CeilingStyle,
  p: TileTuple,
  tall: boolean,
  stripColor?: string,
): readonly SubVoxelBoxIR[] => {
  const [ix0, ix1, iz0, iz1, cy] = rect;
  const out: SubVoxelBoxIR[] = [];
  const ax = ix1 - ix0 <= iz1 - iz0;
  const [u0, u1] = ax ? [from[2] + 2, to[2] - 1] : [from[0] + 2, to[0] - 1];
  const beamDrop = tall ? 4.5 : 2.5;
  for (let u = u0; u <= u1; u += 2) {
    const b0 = u * U - 2;
    const b6: B6 = ax
      ? [ix0, cy - beamDrop, b0, ix1, cy - 0.5, b0 + 4]
      : [b0, cy - beamDrop, iz0, b0 + 4, cy - 0.5, iz1];
    out.push(bx(`cl_bm_${u}`, b6, p[2], `ceiling_${style}`));
    if (tall && style === 'beamed') emitBeamCorbels(u, b0, ax, rect, p, out);
  }
  const [cu0, cu1] = ax ? [from[0] + 2, to[0] - 1] : [from[2] + 2, to[2] - 1];
  for (let c = cu0; c <= cu1; c += 3) {
    const c0 = c * U - 1.2;
    const cross: B6 = ax
      ? [c0, cy - 2.6, iz0, c0 + 2.4, cy - 0.5, iz1]
      : [ix0, cy - 2.6, c0, ix1, cy - 0.5, c0 + 2.4];
    out.push(bx(`cl_cr_${c}`, cross, p[2], `ceiling_${style}`));
  }
  if (style === 'coffered' && stripColor) {
    const cv = 'ceiling_coffered_cove';
    out.push(
      bx(
        'cl_cove_n',
        [ix0 + 4, cy - 1.2, iz0 + 4, ix1 - 4, cy - 0.5, iz0 + 5],
        'stained_glass',
        cv,
        'emissive',
        stripColor,
      ),
      bx(
        'cl_cove_s',
        [ix0 + 4, cy - 1.2, iz1 - 5, ix1 - 4, cy - 0.5, iz1 - 4],
        'stained_glass',
        cv,
        'emissive',
        stripColor,
      ),
    );
  }
  return out;
};

const emitVaultRibs = (
  from: IntVec3,
  to: IntVec3,
  [ix0, ix1, iz0, iz1, cy]: readonly [number, number, number, number, number],
  p: TileTuple,
  tall: boolean,
): readonly SubVoxelBoxIR[] => {
  const [mx, d, rd] = [(ix0 + ix1) * 0.5, tall ? 6 : 3, tall ? 5.2 : 2.8];
  const out: SubVoxelBoxIR[] = [
    bx('cl_vw', [ix0, cy - d, iz0, ix0 + 8, cy - 0.5, iz1], p[4], 'ceiling_vault'),
    bx('cl_ve', [ix1 - 8, cy - d, iz0, ix1, cy - 0.5, iz1], p[4], 'ceiling_vault'),
    bx('cl_vr', [mx - 1.5, cy - 3.0, iz0, mx + 1.5, cy - 0.5, iz1], p[4], 'ceiling_vault'),
  ];
  for (let z = from[2] + 2; z <= to[2] - 1; z += 2) {
    const z0 = z * U - 1.5;
    out.push(bx(`cl_vrib_${z}`, [ix0, cy - rd, z0, ix1, cy - 0.5, z0 + 3], p[4], 'ceiling_vault'));
    if (!tall) continue;
    out.push(
      bx(
        `cl_vcw_${z}`,
        [ix0, cy - 8.2, z0 + 0.3, ix0 + 2, cy - 5.2, z0 + 2.7],
        p[4],
        'ceiling_vault',
      ),
      bx(
        `cl_vce_${z}`,
        [ix1 - 2, cy - 8.2, z0 + 0.3, ix1, cy - 5.2, z0 + 2.7],
        p[4],
        'ceiling_vault',
      ),
    );
  }
  return out;
};

const emitSlattedCeiling = (
  [ix0, ix1, iz0, iz1, cy]: readonly [number, number, number, number, number],
  p: TileTuple,
): readonly SubVoxelBoxIR[] => {
  const [out, mz] = [[] as SubVoxelBoxIR[], (iz0 + iz1) * 0.5];
  for (let u = ix0 + 2; u < ix1 - 1; u += 4)
    out.push(bx(`cl_sl_${u}`, [u, cy - 2, iz0, u + 1.5, cy - 0.5, iz1], p[2], 'ceiling_slatted'));
  out.push(
    bx('cl_sl_tie', [ix0, cy - 2.5, mz - 1, ix1, cy - 1.8, mz + 1], p[2], 'ceiling_slatted'),
  );
  return out;
};

const emitCeilingRibs = (
  from: IntVec3,
  to: IntVec3,
  rect: readonly [number, number, number, number, number],
  style: CeilingStyle,
  p: TileTuple,
  stripColor?: string,
): readonly SubVoxelBoxIR[] => {
  const tall = rect[4] - (from[1] + 1) * U >= 48;
  if (style === 'beamed' || style === 'coffered') {
    return emitBeamedOrCoffered(from, to, rect, style, p, tall, stripColor);
  }
  if (style === 'slatted') return emitSlattedCeiling(rect, p);
  if (style === 'vault') return emitVaultRibs(from, to, rect, p, tall);
  return [];
};

export const emitCeiling = (
  from: IntVec3,
  to: IntVec3,
  style: CeilingStyle,
  p: TileTuple,
  stripColor?: string,
): readonly SubVoxelBoxIR[] => {
  const rect = [(from[0] + 1) * U, to[0] * U, (from[2] + 1) * U, to[2] * U, to[1] * U] as const;
  const [ix0, ix1, iz0, iz1, cy] = rect;
  if (style === 'open_truss') {
    return [
      bx('cl_pn', [ix0, cy - 3, iz0, ix1, cy, iz0 + 3], p[2], 'ceiling_open_truss'),
      bx('cl_ps', [ix0, cy - 3, iz1 - 3, ix1, cy, iz1], p[2], 'ceiling_open_truss'),
      bx('cl_pw', [ix0, cy - 3, iz0 + 3, ix0 + 2.5, cy, iz1 - 3], p[2], 'ceiling_open_truss'),
      bx('cl_pe', [ix1 - 2.5, cy - 3, iz0 + 3, ix1, cy, iz1 - 3], p[2], 'ceiling_open_truss'),
    ];
  }
  return [
    bx('cl_skin', [ix0, cy - 0.5, iz0, ix1, cy, iz1], p[5], `ceiling_${style}`),
    ...emitCeilingRibs(from, to, rect, style, p, stripColor),
  ];
};
