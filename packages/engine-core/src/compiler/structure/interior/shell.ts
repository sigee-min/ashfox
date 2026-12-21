import {
  SUBVOXEL_UNITS_PER_BLOCK,
  type BaseboardStyle,
  type CeilingFinish,
  type CeilingStyle,
  type InteriorArchitectureSpec,
  type InteriorPropSpec,
  type InteriorRoomInput,
  type InteriorRoomPalette,
  type MoldingStyle,
  type StructureOpeningMeta,
  type StyleDna,
  type StyleDnaArch,
  type SubVoxelBoxIR,
} from '../contract';
import {
  axialBox,
  type BoxBounds6,
  resolveMezzanineRect,
  resolveMezzanineYOffset,
  roomWallCoords,
  type StructuralOccupancy,
  subvoxelBox,
  type TileTuple,
} from './shellTypes';
import { classifyRoomCell, isOpeningCell } from '../spatial';
import {
  cornerClear,
  emitBaseAndMold,
  emitWainscot,
  pushClippedSpan,
  pushMaskedBox,
  resolveBaseboardProfile,
  roomCorners,
} from './shellTrim';
import { collectSunkenMask, emitFloorPattern } from './shellFloor';
import { emitOpeningMillwork, emitStaircaseMillwork } from './millwork';
import { emitWallDecor } from './wallDecor';
import type { IntVec3 } from '../../../project/structure/contract';
import { packCellKey, type StructureCatalog } from '../tiles';

interface CeilingCtx {
  readonly from: IntVec3;
  readonly to: IntVec3;
  readonly rect: readonly [number, number, number, number, number];
  readonly p: TileTuple;
  readonly headroom: ReadonlySet<number>;
  readonly out: SubVoxelBoxIR[];
}

const emitBeamCorbels = (
  c: CeilingCtx,
  u: number,
  b0: number,
  ax: boolean,
  beamDrop: number,
): void => {
  const [ix0, ix1, iz0, iz1, cy] = c.rect;
  const fy = (c.from[1] + 1) * SUBVOXEL_UNITS_PER_BLOCK;
  const kneeY = cy - beamDrop;
  const [a0, b1] = ax ? [ix0, ix1] : [iz0, iz1];
  const specs: readonly (readonly [string, BoxBounds6, string, boolean?])[] = [
    [
      `cl_cb_a_${u}`,
      axialBox(ax, a0, kneeY - 2.6, b0 + 0.6, a0 + 3.2, kneeY, b0 + 3.4),
      'ceiling_beamed',
    ],
    [
      `cl_kb_a_${u}`,
      axialBox(ax, a0, kneeY - 5.4, b0 + 0.9, a0 + 1.8, kneeY - 2.6, b0 + 3.1),
      'ceiling_beamed',
    ],
    [
      `cl_pl_a_${u}`,
      axialBox(ax, a0, fy + 4.0, b0 + 1.0, a0 + 1.1, kneeY - 5.4, b0 + 3.0),
      'corner_post_pilaster',
      true,
    ],
    [
      `cl_cb_b_${u}`,
      axialBox(ax, b1 - 3.2, kneeY - 2.6, b0 + 0.6, b1, kneeY, b0 + 3.4),
      'ceiling_beamed',
    ],
    [
      `cl_kb_b_${u}`,
      axialBox(ax, b1 - 1.8, kneeY - 5.4, b0 + 0.9, b1, kneeY - 2.6, b0 + 3.1),
      'ceiling_beamed',
    ],
    [
      `cl_pl_b_${u}`,
      axialBox(ax, b1 - 1.1, fy + 4.0, b0 + 1.0, b1, kneeY - 5.4, b0 + 3.0),
      'corner_post_pilaster',
      true,
    ],
  ];
  for (const [id, bounds, tag, pilaster] of specs) {
    pushMaskedBox(c.out, id, bounds, c.p[2], tag, c.headroom, pilaster);
  }
};

const emitBeamedOrCoffered = (
  c: CeilingCtx,
  style: CeilingStyle,
  tall: boolean,
  emissiveTile: string,
  stripColor?: string,
): void => {
  const [ix0, ix1, iz0, iz1, cy] = c.rect;
  const ax = ix1 - ix0 <= iz1 - iz0;
  const [u0, u1] = ax ? [c.from[2] + 2, c.to[2] - 1] : [c.from[0] + 2, c.to[0] - 1];
  const [sLo, sHi] = ax ? [ix0, ix1] : [iz0, iz1];
  const beamDrop = tall ? 4.5 : 2.5;
  for (let u = u0; u <= u1; u += 2) {
    const b0 = u * SUBVOXEL_UNITS_PER_BLOCK - 2;
    pushClippedSpan(
      c.out,
      `cl_bm_${u}`,
      ax,
      axialBox(ax, sLo, cy - beamDrop, b0, sHi, cy - 0.5, b0 + 4),
      c.p[2],
      `ceiling_${style}`,
      c.headroom,
    );
    pushClippedSpan(
      c.out,
      `cl_bf_${u}`,
      ax,
      axialBox(ax, sLo, cy - beamDrop - 0.7, b0 + 0.6, sHi, cy - beamDrop, b0 + 3.4),
      c.p[1],
      `ceiling_${style}`,
      c.headroom,
    );
    if (style === 'beamed' && cy - (c.from[1] + 1) * SUBVOXEL_UNITS_PER_BLOCK >= 40) {
      emitBeamCorbels(c, u, b0, ax, beamDrop);
    }
  }
  const [cu0, cu1] = ax ? [c.from[0] + 2, c.to[0] - 1] : [c.from[2] + 2, c.to[2] - 1];
  const [csLo, csHi] = ax ? [iz0, iz1] : [ix0, ix1];
  for (let cr = cu0; cr <= cu1; cr += 3) {
    const c0 = cr * SUBVOXEL_UNITS_PER_BLOCK - 1.2;
    pushClippedSpan(
      c.out,
      `cl_cr_${cr}`,
      !ax,
      axialBox(!ax, csLo, cy - 2.6, c0, csHi, cy - 0.5, c0 + 2.4),
      c.p[2],
      `ceiling_${style}`,
      c.headroom,
    );
  }
  if (style === 'coffered' && stripColor) {
    for (const [id, zLo, zHi] of [
      ['cl_cove_n', iz0 + 4, iz0 + 5],
      ['cl_cove_s', iz1 - 5, iz1 - 4],
    ] as const) {
      pushClippedSpan(
        c.out,
        id,
        true,
        [ix0 + 4, cy - 1.2, zLo, ix1 - 4, cy - 0.5, zHi],
        emissiveTile,
        'ceiling_coffered_cove',
        c.headroom,
        'emissive',
        stripColor,
      );
    }
  }
};

const emitVaultRibs = (c: CeilingCtx, tall: boolean): void => {
  const [ix0, ix1, iz0, iz1, cy] = c.rect;
  const [mx, d, rd] = [(ix0 + ix1) * 0.5, tall ? 6 : 3, tall ? 5.2 : 2.8];
  for (const [id, s0, s1, dep] of [
    ['cl_vw', ix0, ix0 + 8, d],
    ['cl_ve', ix1 - 8, ix1, d],
    ['cl_vr', mx - 1.5, mx + 1.5, 3.0],
  ] as const) {
    pushClippedSpan(
      c.out,
      id,
      false,
      [s0, cy - dep, iz0, s1, cy - 0.5, iz1],
      c.p[4],
      'ceiling_vault',
      c.headroom,
    );
  }
  for (let z = c.from[2] + 2; z <= c.to[2] - 1; z += 2) {
    const zb = z * SUBVOXEL_UNITS_PER_BLOCK - 1.5;
    pushClippedSpan(
      c.out,
      `cl_vrib_${z}`,
      true,
      [ix0, cy - rd, zb, ix1, cy - 0.5, zb + 3],
      c.p[4],
      'ceiling_vault',
      c.headroom,
    );
    if (!tall) continue;
    for (const [id, bx0, bx1] of [
      [`cl_vcw_${z}`, ix0, ix0 + 2],
      [`cl_vce_${z}`, ix1 - 2, ix1],
    ] as const) {
      pushMaskedBox(
        c.out,
        id,
        [bx0, cy - 8.2, zb + 0.3, bx1, cy - 5.2, zb + 2.7],
        c.p[4],
        'ceiling_vault',
        c.headroom,
      );
    }
  }
};

const emitSlattedCeiling = (c: CeilingCtx): void => {
  const [ix0, ix1, iz0, iz1, cy] = c.rect;
  const mz = (iz0 + iz1) * 0.5;
  for (let u = ix0 + 2; u < ix1 - 1; u += 4) {
    pushClippedSpan(
      c.out,
      `cl_sl_${u}`,
      false,
      [u, cy - 2, iz0, u + 1.5, cy - 0.5, iz1],
      c.p[2],
      'ceiling_slatted',
      c.headroom,
    );
  }
  pushClippedSpan(
    c.out,
    'cl_sl_tie',
    true,
    [ix0, cy - 2.5, mz - 1, ix1, cy - 1.8, mz + 1],
    c.p[2],
    'ceiling_slatted',
    c.headroom,
  );
};

const emitCeilingRibs = (
  c: CeilingCtx,
  style: CeilingStyle,
  emissiveTile: string,
  stripColor?: string,
): void => {
  const tall = c.rect[4] - (c.from[1] + 1) * SUBVOXEL_UNITS_PER_BLOCK >= 48;
  if (style === 'beamed' || style === 'coffered')
    emitBeamedOrCoffered(c, style, tall, emissiveTile, stripColor);
  else if (style === 'slatted') emitSlattedCeiling(c);
  else if (style === 'vault') emitVaultRibs(c, tall);
};

const TRUSS_RIDGE_H = 28;
const TRUSS_THICK = 3;
const TRUSS_SPACING = 2 * SUBVOXEL_UNITS_PER_BLOCK;

const emitTrussBox = (
  out: SubVoxelBoxIR[],
  id: string,
  bounds: BoxBounds6,
  tile: string,
  tag: string,
  headroom: ReadonlySet<number>,
  fixture: 'truss' | 'trim' = 'truss',
): void => {
  const before = out.length;
  pushMaskedBox(out, id, bounds, tile, tag, headroom, fixture === 'trim');
  if (fixture === 'truss' && out.length > before) {
    out[out.length - 1] = { ...out[out.length - 1]!, fixture: 'truss', contactShade: true };
  }
};

const emitTrussSpan = (
  out: SubVoxelBoxIR[],
  id: string,
  alongX: boolean,
  bounds: BoxBounds6,
  tile: string,
  tag: string,
  headroom: ReadonlySet<number>,
): void => {
  const before = out.length;
  pushClippedSpan(out, id, alongX, bounds, tile, tag, headroom);
  for (let i = before; i < out.length; i += 1) {
    out[i] = { ...out[i]!, fixture: 'truss', contactShade: true };
  }
};

const emitTrussWallSupports = (
  out: SubVoxelBoxIR[],
  bay: number,
  ax: boolean,
  u: number,
  s0: number,
  s1: number,
  fy: number,
  baseY: number,
  p: TileTuple,
  headroom: ReadonlySet<number>,
): void => {
  const specs: readonly (readonly [string, BoxBounds6, 'truss' | 'trim'])[] = [
    [`cl_tcb_a_${bay}`, axialBox(!ax, s0, baseY - 3, u, s0 + 4.5, baseY, u + TRUSS_THICK), 'truss'],
    [
      `cl_tkb_a_${bay}`,
      axialBox(!ax, s0, baseY - 7, u + 0.3, s0 + 2.5, baseY - 3, u + TRUSS_THICK - 0.3),
      'truss',
    ],
    [
      `cl_tpl_a_${bay}`,
      axialBox(
        !ax,
        s0,
        Math.max(fy + 4, baseY - 22),
        u + 0.5,
        s0 + 1.4,
        baseY - 7,
        u + TRUSS_THICK - 0.5,
      ),
      'trim',
    ],
    [`cl_tcb_b_${bay}`, axialBox(!ax, s1 - 4.5, baseY - 3, u, s1, baseY, u + TRUSS_THICK), 'truss'],
    [
      `cl_tkb_b_${bay}`,
      axialBox(!ax, s1 - 2.5, baseY - 7, u + 0.3, s1, baseY - 3, u + TRUSS_THICK - 0.3),
      'truss',
    ],
    [
      `cl_tpl_b_${bay}`,
      axialBox(
        !ax,
        s1 - 1.4,
        Math.max(fy + 4, baseY - 22),
        u + 0.5,
        s1,
        baseY - 7,
        u + TRUSS_THICK - 0.5,
      ),
      'trim',
    ],
  ];
  for (const [id, bounds, fixture] of specs) {
    emitTrussBox(
      out,
      id,
      bounds,
      p[2],
      fixture === 'trim' ? 'corner_post_pilaster' : 'truss_brace',
      headroom,
      fixture,
    );
  }
};

const emitTrussBayFraming = (
  out: SubVoxelBoxIR[],
  bay: number,
  ax: boolean,
  u: number,
  s0: number,
  s1: number,
  fy: number,
  baseY: number,
  p: TileTuple,
  headroom: ReadonlySet<number>,
  needsPrimaryTruss: boolean,
  needsKingPost: boolean,
): void => {
  const span = s1 - s0;
  const half = span * 0.5;
  const mid = s0 + half;
  if (needsPrimaryTruss) {
    emitTrussSpan(
      out,
      `cl_tt_${bay}`,
      !ax,
      axialBox(!ax, s0, baseY, u, s1, baseY + TRUSS_THICK, u + TRUSS_THICK),
      p[2],
      'truss_tie',
      headroom,
    );
    const steps = Math.max(4, Math.round(half / 8));
    for (let i = 0; i < steps; i += 1) {
      const [t0, t1] = [i / steps, (i + 1) / steps];
      const [y0, y1] = [baseY + t0 * TRUSS_RIDGE_H, baseY + t0 * TRUSS_RIDGE_H + TRUSS_THICK];
      emitTrussSpan(
        out,
        `cl_trl_${bay}_${i}`,
        !ax,
        axialBox(!ax, s0 + t0 * half, y0, u, s0 + t1 * half, y1, u + TRUSS_THICK),
        p[2],
        'truss_rafter',
        headroom,
      );
      emitTrussSpan(
        out,
        `cl_trr_${bay}_${i}`,
        !ax,
        axialBox(!ax, s1 - t1 * half, y0, u, s1 - t0 * half, y1, u + TRUSS_THICK),
        p[2],
        'truss_rafter',
        headroom,
      );
    }
  }
  if (needsKingPost) {
    emitTrussBox(
      out,
      `cl_tkp_${bay}`,
      axialBox(
        !ax,
        mid - 1.3,
        baseY + TRUSS_THICK,
        u + 0.2,
        mid + 1.3,
        baseY + TRUSS_RIDGE_H,
        u + TRUSS_THICK - 0.2,
      ),
      p[2],
      'truss_king_post',
      headroom,
    );
  }
  if (span >= 64) {
    const collarY = baseY + Math.round(TRUSS_RIDGE_H * 0.52);
    emitTrussSpan(
      out,
      `cl_tcl_${bay}`,
      !ax,
      axialBox(
        !ax,
        s0 + half * 0.48,
        collarY,
        u + 0.3,
        s1 - half * 0.48,
        collarY + 2.4,
        u + TRUSS_THICK - 0.3,
      ),
      p[2],
      'truss_collar',
      headroom,
    );
  }
  if (span >= 80) {
    const q = Math.round(half * 0.45);
    const strutTop = baseY + Math.round(TRUSS_RIDGE_H * 0.46);
    emitTrussBox(
      out,
      `cl_tsl_${bay}`,
      axialBox(
        !ax,
        mid - q,
        baseY + TRUSS_THICK,
        u + 0.4,
        mid - q + 2.2,
        strutTop,
        u + TRUSS_THICK - 0.4,
      ),
      p[2],
      'truss_strut',
      headroom,
    );
    emitTrussBox(
      out,
      `cl_tsr_${bay}`,
      axialBox(
        !ax,
        mid + q - 2.2,
        baseY + TRUSS_THICK,
        u + 0.4,
        mid + q,
        strutTop,
        u + TRUSS_THICK - 0.4,
      ),
      p[2],
      'truss_strut',
      headroom,
    );
  }
  if (baseY - fy >= 40) emitTrussWallSupports(out, bay, ax, u, s0, s1, fy, baseY, p, headroom);
};

const emitOpenTrussFraming = (
  from: IntVec3,
  to: IntVec3,
  [ix0, ix1, iz0, iz1, cy]: readonly [number, number, number, number, number],
  p: TileTuple,
  stairHeadroomCells: ReadonlySet<number>,
  trussStyle: string,
  hasVolumeTruss: boolean,
  ceilingFinish: CeilingFinish,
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
  const fy = (from[1] + 1) * SUBVOXEL_UNITS_PER_BLOCK;
  const ax = to[0] - from[0] >= to[2] - from[2];
  const baseY = cy - (ceilingFinish === 'exposed' ? 0 : 4);
  const [uStart, uEnd, s0, s1] = ax ? [ix0 + 8, ix1 - 8, iz0, iz1] : [iz0 + 8, iz1 - 8, ix0, ix1];
  const needsPrimaryTruss = !hasVolumeTruss;
  const needsKingPost = needsPrimaryTruss || trussStyle === 'a_frame';
  let bay = 0;
  for (let u = uStart; u <= uEnd; u += TRUSS_SPACING) {
    emitTrussBayFraming(
      out,
      bay++,
      ax,
      u,
      s0,
      s1,
      fy,
      baseY,
      p,
      stairHeadroomCells,
      needsPrimaryTruss,
      needsKingPost,
    );
  }
  const mid = (s0 + s1) * 0.5;
  if (needsPrimaryTruss) {
    emitTrussSpan(
      out,
      'cl_tr_rg',
      ax,
      axialBox(
        ax,
        ax ? ix0 : iz0,
        baseY + TRUSS_RIDGE_H - TRUSS_THICK,
        mid - 2,
        ax ? ix1 : iz1,
        baseY + TRUSS_RIDGE_H,
        mid + 2,
      ),
      p[2],
      'truss_ridge',
      stairHeadroomCells,
    );
  }
  if (bay >= 2 && s1 - s0 >= 64) {
    const purlinY = baseY + Math.round(TRUSS_RIDGE_H * 0.48);
    const offset = (s1 - s0) * 0.25;
    for (const [id, at] of [
      ['cl_purl_a', s0 + offset - 1.2],
      ['cl_purl_b', s1 - offset - 1.2],
    ] as const) {
      emitTrussSpan(
        out,
        id,
        ax,
        axialBox(ax, ax ? ix0 : iz0, purlinY, at, ax ? ix1 : iz1, purlinY + 2.4, at + 2.4),
        p[2],
        'truss_purlin',
        stairHeadroomCells,
      );
    }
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
      [ix0, cy - 0.5, z * SUBVOXEL_UNITS_PER_BLOCK, ix1, cy, (z + 1) * SUBVOXEL_UNITS_PER_BLOCK],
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
  trussStyle = 'a_frame',
  hasVolumeTruss = false,
): readonly SubVoxelBoxIR[] => {
  if (ceilingFinish === 'exposed') return [];
  const rect = [
    (from[0] + 1) * SUBVOXEL_UNITS_PER_BLOCK,
    to[0] * SUBVOXEL_UNITS_PER_BLOCK,
    (from[2] + 1) * SUBVOXEL_UNITS_PER_BLOCK,
    to[2] * SUBVOXEL_UNITS_PER_BLOCK,
    to[1] * SUBVOXEL_UNITS_PER_BLOCK,
  ] as const;
  if (style === 'open_truss') {
    return emitOpenTrussFraming(
      from,
      to,
      rect,
      p,
      stairHeadroomCells,
      trussStyle,
      hasVolumeTruss,
      ceilingFinish,
    );
  }
  const out: SubVoxelBoxIR[] = [...emitCeilingSkin(from, to, rect, style, p, stairHeadroomCells)];
  emitCeilingRibs(
    { from, to, rect, p, headroom: stairHeadroomCells, out },
    style,
    emissiveTile,
    stripColor,
  );
  return out.map((box) => ({ ...box, contactShade: style === 'beamed' }));
};

const emitMezzanineFraming = (
  input: InteriorRoomInput,
  p: TileTuple,
  stairHeadroomCells: ReadonlySet<number>,
): readonly SubVoxelBoxIR[] => {
  const out: SubVoxelBoxIR[] = [];
  const iy0 = input.bounds_from[1] + 1;
  for (const vol of input.volumes) {
    if (vol.kind !== 'mezzanine') continue;
    const yOff = resolveMezzanineYOffset(input, vol.y_offset_b);
    const deckBot = (iy0 + yOff) * SUBVOXEL_UNITS_PER_BLOCK - 4;
    const { ox, oz, w, d } = resolveMezzanineRect(input, vol);
    const [x0, z0, x1, z1] = [
      ox * SUBVOXEL_UNITS_PER_BLOCK,
      oz * SUBVOXEL_UNITS_PER_BLOCK,
      (ox + w) * SUBVOXEL_UNITS_PER_BLOCK,
      (oz + d) * SUBVOXEL_UNITS_PER_BLOCK,
    ];
    const alongX = vol.on === 'north' || vol.on === 'south';
    const [lo, hi, s0, s1] = alongX ? [x0 + 6, x1 - 6, z0, z1] : [z0 + 6, z1 - 6, x0, x1];
    for (let u = lo; u <= hi; u += 16) {
      emitTrussSpan(
        out,
        `mez_j_${vol.id}_${u}`,
        !alongX,
        axialBox(!alongX, s0, deckBot - 2.4, u - 1, s1, deckBot, u + 1),
        p[2],
        'mezzanine_joist',
        stairHeadroomCells,
      );
    }
  }
  return out;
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
  openings: readonly StructureOpeningMeta[],
  baseH: number,
  postTile: string,
  capTile: string,
  wallSkipCells: ReadonlySet<number> = new Set(),
): readonly SubVoxelBoxIR[] => {
  const [fy, cy] = [(from[1] + 1) * SUBVOXEL_UNITS_PER_BLOCK, to[1] * SUBVOXEL_UNITS_PER_BLOCK];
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
      c.x0 === (from[0] + 1) * SUBVOXEL_UNITS_PER_BLOCK ? c.x0 : c.x0 - 0.35,
      c.x1 === to[0] * SUBVOXEL_UNITS_PER_BLOCK ? c.x1 : c.x1 + 0.35,
    ];
    const [cz0, cz1] = [
      c.z0 === (from[2] + 1) * SUBVOXEL_UNITS_PER_BLOCK ? c.z0 : c.z0 - 0.35,
      c.z1 === to[2] * SUBVOXEL_UNITS_PER_BLOCK ? c.z1 : c.z1 + 0.35,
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
    ...emitMezzanineFraming(input, p, headroomCells),
    ...emitCeiling(
      from,
      to,
      arch.ceiling,
      p,
      emissiveTile,
      arch.strip_light_color,
      headroomCells,
      arch.ceiling_finish,
      input.volumes.find((v) => v.kind === 'open_truss')?.style ?? style.truss,
      input.volumes.some((v) => v.kind === 'open_truss'),
    ),
  ];
  const roomMeta = { from, to, enclosed: input.kind !== 'courtyard' };
  const corbel_blocked_cells = corbelCandidates.filter(
    (cell) =>
      isOpeningCell(ops, ...cell) ||
      (roomMeta.enclosed && classifyRoomCell(roomMeta, ...cell) === 'interior'),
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
    corbel_blocked_cells,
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
