import type { IntVec3 } from '../../../project/structure/contract';
import { SUBVOXEL_UNITS_PER_BLOCK, type CeilingStyle, type SubVoxelBoxIR } from './contract';
import { subvoxelBox, type BoxBounds6, type TileTuple } from './shellTrim';
import { packCellKey } from '../tiles/voxelKey';

const U = SUBVOXEL_UNITS_PER_BLOCK;

const spanOverlapsStair = (
  stairHeadroomCells: ReadonlySet<number>,
  alongX: boolean,
  u: number,
  otherLo: number,
  otherHi: number,
): boolean => {
  const fc0 = Math.floor(otherLo / U);
  const fc1 = Math.floor((otherHi - 0.01) / U);
  for (let fc = fc0; fc <= fc1; fc += 1) {
    if (stairHeadroomCells.has(alongX ? packCellKey(u, fc) : packCellKey(fc, u))) return true;
  }
  return false;
};

const pushSegmentedSpan = (
  out: SubVoxelBoxIR[],
  id: string,
  alongX: boolean,
  _fixedCell: number,
  u0: number,
  u1: number,
  otherLo: number,
  otherHi: number,
  yLo: number,
  yHi: number,
  tile: string,
  tag: string,
  stairHeadroomCells: ReadonlySet<number>,
  layer: SubVoxelBoxIR['layer'] = 'opaque',
  tint?: string,
): void => {
  if (stairHeadroomCells.size === 0) {
    const b: BoxBounds6 = alongX
      ? [u0 * U, yLo, otherLo, (u1 + 1) * U, yHi, otherHi]
      : [otherLo, yLo, u0 * U, otherHi, yHi, (u1 + 1) * U];
    out.push(subvoxelBox(id, b, tile, tag, layer, tint));
    return;
  }
  let runStart: number | null = null;
  for (let u = u0; u <= u1 + 1; u += 1) {
    const blocked = u > u1 || spanOverlapsStair(stairHeadroomCells, alongX, u, otherLo, otherHi);
    if (!blocked && runStart === null) runStart = u;
    else if (blocked && runStart !== null) {
      const segEnd = u - 1;
      const b: BoxBounds6 = alongX
        ? [runStart * U, yLo, otherLo, (segEnd + 1) * U, yHi, otherHi]
        : [otherLo, yLo, runStart * U, otherHi, yHi, (segEnd + 1) * U];
      out.push(subvoxelBox(`${id}_${runStart}`, b, tile, tag, layer, tint));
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
  to: IntVec3,
  beamDrop: number,
): void => {
  const [uA, uB] = ax ? [from[0] + 1, to[0] - 1] : [from[2] + 1, to[2] - 1];
  const fy = (from[1] + 1) * U;
  const kneeY = cy - beamDrop;
  if (!spanOverlapsStair(stairHeadroomCells, ax, uA, b0 + 0.5, b0 + 3.5)) {
    const corbA: BoxBounds6 = ax
      ? [ix0, kneeY - 2.6, b0 + 0.6, ix0 + 3.2, kneeY, b0 + 3.4]
      : [b0 + 0.6, kneeY - 2.6, iz0, b0 + 3.4, kneeY, iz0 + 3.2];
    const braceA: BoxBounds6 = ax
      ? [ix0, kneeY - 5.4, b0 + 0.9, ix0 + 1.8, kneeY - 2.6, b0 + 3.1]
      : [b0 + 0.9, kneeY - 5.4, iz0, b0 + 3.1, kneeY - 2.6, iz0 + 1.8];
    const pilA: BoxBounds6 = ax
      ? [ix0, fy + 4.0, b0 + 1.0, ix0 + 1.1, kneeY - 5.4, b0 + 3.0]
      : [b0 + 1.0, fy + 4.0, iz0, b0 + 3.0, kneeY - 5.4, iz0 + 1.1];
    out.push(
      subvoxelBox(`cl_cb_a_${u}`, corbA, p[2], 'ceiling_beamed'),
      subvoxelBox(`cl_kb_a_${u}`, braceA, p[2], 'ceiling_beamed'),
      subvoxelBox(`cl_pl_a_${u}`, pilA, p[2], 'corner_post_pilaster'),
    );
  }
  if (!spanOverlapsStair(stairHeadroomCells, ax, uB, b0 + 0.5, b0 + 3.5)) {
    const corbB: BoxBounds6 = ax
      ? [ix1 - 3.2, kneeY - 2.6, b0 + 0.6, ix1, kneeY, b0 + 3.4]
      : [b0 + 0.6, kneeY - 2.6, iz1 - 3.2, b0 + 3.4, kneeY, iz1];
    const braceB: BoxBounds6 = ax
      ? [ix1 - 1.8, kneeY - 5.4, b0 + 0.9, ix1, kneeY - 2.6, b0 + 3.1]
      : [b0 + 0.9, kneeY - 5.4, iz1 - 1.8, b0 + 3.1, kneeY - 2.6, iz1];
    const pilB: BoxBounds6 = ax
      ? [ix1 - 1.1, fy + 4.0, b0 + 1.0, ix1, kneeY - 5.4, b0 + 3.0]
      : [b0 + 1.0, fy + 4.0, iz1 - 1.1, b0 + 3.0, kneeY - 5.4, iz1];
    out.push(
      subvoxelBox(`cl_cb_b_${u}`, corbB, p[2], 'ceiling_beamed'),
      subvoxelBox(`cl_kb_b_${u}`, braceB, p[2], 'ceiling_beamed'),
      subvoxelBox(`cl_pl_b_${u}`, pilB, p[2], 'corner_post_pilaster'),
    );
  }
};

const emitCofferedCoves = (
  from: IntVec3,
  to: IntVec3,
  [ix0, ix1, iz0, iz1, cy]: readonly [number, number, number, number, number],
  stripColor: string,
  stairHeadroomCells: ReadonlySet<number>,
  out: SubVoxelBoxIR[],
): void => {
  const cv = 'ceiling_coffered_cove';
  if (!stairHeadroomCells.has(packCellKey(from[0] + 1, from[2] + 1))) {
    out.push(
      subvoxelBox(
        'cl_cove_n',
        [ix0 + 4, cy - 1.2, iz0 + 4, ix1 - 4, cy - 0.5, iz0 + 5],
        'stained_glass',
        cv,
        'emissive',
        stripColor,
      ),
    );
  }
  if (!stairHeadroomCells.has(packCellKey(from[0] + 1, to[2] - 1))) {
    out.push(
      subvoxelBox(
        'cl_cove_s',
        [ix0 + 4, cy - 1.2, iz1 - 5, ix1 - 4, cy - 0.5, iz1 - 4],
        'stained_glass',
        cv,
        'emissive',
        stripColor,
      ),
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
  for (let c = cu0; c <= cu1; c += 3) {
    const c0 = c * U - 1.2;
    pushSegmentedSpan(
      out,
      `cl_cr_${c}`,
      !ax,
      c,
      cs0,
      cs1,
      c0,
      c0 + 2.4,
      cy - 2.6,
      cy - 0.5,
      p[2],
      `ceiling_${style}`,
      stairHeadroomCells,
    );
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
  stripColor?: string,
): readonly SubVoxelBoxIR[] => {
  const [ix0, ix1, iz0, iz1, cy] = rect;
  const out: SubVoxelBoxIR[] = [];
  const ax = ix1 - ix0 <= iz1 - iz0;
  const [u0, u1] = ax ? [from[2] + 2, to[2] - 1] : [from[0] + 2, to[0] - 1];
  const [s0, s1] = ax ? [from[0] + 1, to[0] - 1] : [from[2] + 1, to[2] - 1];
  const beamDrop = tall ? 4.5 : 2.5;
  for (let u = u0; u <= u1; u += 2) {
    const b0 = u * U - 2;
    pushSegmentedSpan(
      out,
      `cl_bm_${u}`,
      ax,
      u,
      s0,
      s1,
      b0,
      b0 + 4,
      cy - beamDrop,
      cy - 0.5,
      p[2],
      `ceiling_${style}`,
      stairHeadroomCells,
    );
    // Chamfered lower bevel lip on primary beams
    pushSegmentedSpan(
      out,
      `cl_bf_${u}`,
      ax,
      u,
      s0,
      s1,
      b0 + 0.6,
      b0 + 3.4,
      cy - beamDrop - 0.7,
      cy - beamDrop,
      p[1],
      `ceiling_${style}`,
      stairHeadroomCells,
    );
    if (style === 'beamed' && cy - (from[1] + 1) * U >= 40) {
      emitBeamCorbels(u, b0, ax, rect, p, out, stairHeadroomCells, from, to, beamDrop);
    }
  }
  emitCrossBeams(from, to, cy, ax, style, p, stairHeadroomCells, out);
  if (style === 'coffered' && stripColor) {
    emitCofferedCoves(from, to, [ix0, ix1, iz0, iz1, cy], stripColor, stairHeadroomCells, out);
  }
  return out;
};

const emitVaultCorbels = (
  z: number,
  zb: number,
  x0: number,
  x1: number,
  ix0: number,
  ix1: number,
  cy: number,
  p: TileTuple,
  stairHeadroomCells: ReadonlySet<number>,
  out: SubVoxelBoxIR[],
): void => {
  for (const [id, x, bx0, bx1] of [
    [`cl_vcw_${z}`, x0, ix0, ix0 + 2],
    [`cl_vce_${z}`, x1, ix1 - 2, ix1],
  ] as const) {
    if (!stairHeadroomCells.has(packCellKey(x, z))) {
      out.push(
        subvoxelBox(id, [bx0, cy - 8.2, zb + 0.3, bx1, cy - 5.2, zb + 2.7], p[4], 'ceiling_vault'),
      );
    }
  }
};

const emitVaultRibs = (
  from: IntVec3,
  to: IntVec3,
  [ix0, ix1, , , cy]: readonly [number, number, number, number, number],
  p: TileTuple,
  tall: boolean,
  stairHeadroomCells: ReadonlySet<number>,
): readonly SubVoxelBoxIR[] => {
  const [mx, d, rd] = [(ix0 + ix1) * 0.5, tall ? 6 : 3, tall ? 5.2 : 2.8];
  const [x0, x1, z0, z1] = [from[0] + 1, to[0] - 1, from[2] + 1, to[2] - 1];
  const out: SubVoxelBoxIR[] = [];
  for (const [id, ux, s0, s1, dep] of [
    ['cl_vw', x0, ix0, ix0 + 8, d],
    ['cl_ve', x1, ix1 - 8, ix1, d],
    ['cl_vr', Math.floor((x0 + x1) / 2), mx - 1.5, mx + 1.5, 3.0],
  ] as const) {
    pushSegmentedSpan(
      out,
      id,
      false,
      ux,
      z0,
      z1,
      s0,
      s1,
      cy - dep,
      cy - 0.5,
      p[4],
      'ceiling_vault',
      stairHeadroomCells,
    );
  }
  for (let z = from[2] + 2; z <= to[2] - 1; z += 2) {
    const zb = z * U - 1.5;
    pushSegmentedSpan(
      out,
      `cl_vrib_${z}`,
      true,
      z,
      x0,
      x1,
      zb,
      zb + 3,
      cy - rd,
      cy - 0.5,
      p[4],
      'ceiling_vault',
      stairHeadroomCells,
    );
    if (tall) emitVaultCorbels(z, zb, x0, x1, ix0, ix1, cy, p, stairHeadroomCells, out);
  }
  return out;
};

const emitSlattedCeiling = (
  from: IntVec3,
  to: IntVec3,
  [ix0, ix1, , , cy]: readonly [number, number, number, number, number],
  p: TileTuple,
  stairHeadroomCells: ReadonlySet<number>,
): readonly SubVoxelBoxIR[] => {
  const out: SubVoxelBoxIR[] = [];
  const [x0, x1, z0, z1] = [from[0] + 1, to[0] - 1, from[2] + 1, to[2] - 1];
  const mz = (z0 * U + (z1 + 1) * U) * 0.5;
  for (let u = ix0 + 2; u < ix1 - 1; u += 4) {
    pushSegmentedSpan(
      out,
      `cl_sl_${u}`,
      false,
      Math.floor(u / U),
      z0,
      z1,
      u,
      u + 1.5,
      cy - 2,
      cy - 0.5,
      p[2],
      'ceiling_slatted',
      stairHeadroomCells,
    );
  }
  pushSegmentedSpan(
    out,
    'cl_sl_tie',
    true,
    Math.floor((z0 + z1) / 2),
    x0,
    x1,
    mz - 1,
    mz + 1,
    cy - 2.5,
    cy - 1.8,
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
  stripColor?: string,
): readonly SubVoxelBoxIR[] => {
  const tall = rect[4] - (from[1] + 1) * U >= 48;
  if (style === 'beamed' || style === 'coffered') {
    return emitBeamedOrCoffered(from, to, rect, style, p, tall, stairHeadroomCells, stripColor);
  }
  if (style === 'slatted') return emitSlattedCeiling(from, to, rect, p, stairHeadroomCells);
  if (style === 'vault') return emitVaultRibs(from, to, rect, p, tall, stairHeadroomCells);
  return [];
};

const emitOpenTrussPlates = (
  from: IntVec3,
  to: IntVec3,
  [ix0, ix1, iz0, iz1, cy]: readonly [number, number, number, number, number],
  p: TileTuple,
  stairHeadroomCells: ReadonlySet<number>,
): readonly SubVoxelBoxIR[] => {
  const [x0, x1, z0, z1] = [from[0] + 1, to[0] - 1, from[2] + 1, to[2] - 1];
  const out: SubVoxelBoxIR[] = [];
  for (const [id, xAxis, u, s0, s1, b0, b1] of [
    ['cl_pn', true, z0, x0, x1, iz0, iz0 + 3],
    ['cl_ps', true, z1, x0, x1, iz1 - 3, iz1],
    ['cl_pw', false, x0, z0, z1, ix0, ix0 + 2.5],
    ['cl_pe', false, x1, z0, z1, ix1 - 2.5, ix1],
  ] as const) {
    pushSegmentedSpan(
      out,
      id,
      xAxis,
      u,
      s0,
      s1,
      b0,
      b1,
      cy - 3,
      cy,
      p[2],
      'ceiling_open_truss',
      stairHeadroomCells,
    );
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
    return [subvoxelBox('cl_skin', [ix0, cy - 0.5, iz0, ix1, cy, iz1], p[5], `ceiling_${style}`)];
  }
  const skin: SubVoxelBoxIR[] = [];
  for (let z = from[2] + 1; z <= to[2] - 1; z += 1) {
    pushSegmentedSpan(
      skin,
      `cl_skin_${z}`,
      true,
      z,
      from[0] + 1,
      to[0] - 1,
      z * U,
      (z + 1) * U,
      cy - 0.5,
      cy,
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
  stripColor?: string,
  stairHeadroomCells: ReadonlySet<number> = new Set(),
): readonly SubVoxelBoxIR[] => {
  const rect = [(from[0] + 1) * U, to[0] * U, (from[2] + 1) * U, to[2] * U, to[1] * U] as const;
  if (style === 'open_truss') return emitOpenTrussPlates(from, to, rect, p, stairHeadroomCells);
  return [
    ...emitCeilingSkin(from, to, rect, style, p, stairHeadroomCells),
    ...emitCeilingRibs(from, to, rect, style, p, stairHeadroomCells, stripColor),
  ];
};
