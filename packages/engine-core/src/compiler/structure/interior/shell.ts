import {
  SUBVOXEL_UNITS_PER_BLOCK,
  type BaseboardStyle,
  type CeilingFinish,
  type CeilingStyle,
  type InteriorArchitectureSpec,
  type InteriorOpeningSpan,
  type InteriorPropSpec,
  type InteriorRoomInput,
  type InteriorRoomPalette,
  type MoldingStyle,
  type StyleDna,
  type StyleDnaArch,
  type SubVoxelBoxIR,
} from '../contract';
import {
  axialBox,
  type BoxBounds6,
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
  const fy = (from[1] + 1) * SUBVOXEL_UNITS_PER_BLOCK;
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
  const [sLo, sHi] = [cs0 * SUBVOXEL_UNITS_PER_BLOCK, (cs1 + 1) * SUBVOXEL_UNITS_PER_BLOCK];
  for (let c = cu0; c <= cu1; c += 3) {
    const c0 = c * SUBVOXEL_UNITS_PER_BLOCK - 1.2;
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
    const b0 = u * SUBVOXEL_UNITS_PER_BLOCK - 2;
    const bmBounds: BoxBounds6 = ax
      ? [sLo, cy - beamDrop, b0, sHi, cy - 0.5, b0 + 4]
      : [b0, cy - beamDrop, sLo, b0 + 4, cy - 0.5, sHi];
    pushClippedSpan(out, `cl_bm_${u}`, ax, bmBounds, p[2], `ceiling_${style}`, stairHeadroomCells);
    // Chamfered lower bevel lip on primary beams
    const bfBounds: BoxBounds6 = ax
      ? [sLo, cy - beamDrop - 0.7, b0 + 0.6, sHi, cy - beamDrop, b0 + 3.4]
      : [b0 + 0.6, cy - beamDrop - 0.7, sLo, b0 + 3.4, cy - beamDrop, sHi];
    pushClippedSpan(out, `cl_bf_${u}`, ax, bfBounds, p[1], `ceiling_${style}`, stairHeadroomCells);
    if (style === 'beamed' && cy - (from[1] + 1) * SUBVOXEL_UNITS_PER_BLOCK >= 40) {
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
    const zb = z * SUBVOXEL_UNITS_PER_BLOCK - 1.5;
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
  const tall = rect[4] - (from[1] + 1) * SUBVOXEL_UNITS_PER_BLOCK >= 48;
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
): readonly SubVoxelBoxIR[] => {
  if (ceilingFinish === 'exposed') return [];
  const rect = [
    (from[0] + 1) * SUBVOXEL_UNITS_PER_BLOCK,
    to[0] * SUBVOXEL_UNITS_PER_BLOCK,
    (from[2] + 1) * SUBVOXEL_UNITS_PER_BLOCK,
    to[2] * SUBVOXEL_UNITS_PER_BLOCK,
    to[1] * SUBVOXEL_UNITS_PER_BLOCK,
  ] as const;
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
