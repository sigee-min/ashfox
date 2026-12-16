import type { IntVec3 } from '../../../project/structure/contract';
import {
  SUBVOXEL_UNITS_PER_BLOCK,
  type CeilingFinish,
  type CeilingStyle,
  type SubVoxelBoxIR,
} from './contract';
import { subvoxelBox, type BoxBounds6, type TileTuple } from './shellTrim';
import { packCellKey } from '../tiles/voxelKey';

const U = SUBVOXEL_UNITS_PER_BLOCK;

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

export const emitCeiling = (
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
