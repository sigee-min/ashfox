import type { StructureCatalog } from '../tiles/catalog';
import type { IntVec3 } from '../../../project/structure/contract';
import {
  SUBVOXEL_UNITS_PER_BLOCK,
  type BaseboardStyle,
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
} from './contract';
import { emitCeiling } from './ceilingTrim';
import type { StructuralOccupancy } from './occupancy';
import { emitOpeningMillwork, emitStaircaseMillwork } from './arrange/opening';
import { emitWallDecor } from './arrange/wall';
import { collectSunkenMask, emitFloorPattern } from './shellFloor';
import {
  cornerClear,
  emitBaseAndMold,
  emitWainscot,
  resolveBaseboardProfile,
  roomCorners,
  roomWallCoords,
  subvoxelBox as box,
  type TileTuple,
} from './shellTrim';
import { packCellKey } from '../tiles/voxelKey';
import { filterSafeExteriorCorbels } from './roomMask';

const U = SUBVOXEL_UNITS_PER_BLOCK;

interface InteriorShellResult {
  readonly architecture: InteriorArchitectureSpec;
  readonly boxes: readonly SubVoxelBoxIR[];
  readonly corbel_blocked_cells: readonly IntVec3[];
  readonly shell_layer_count: number;
}

const COMPLEMENT_FLOOR_TILE: Readonly<Record<string, string>> = {
  oak_planks: 'spruce_planks',
  spruce_planks: 'dark_oak_planks',
  dark_oak_planks: 'spruce_planks',
  birch_planks: 'oak_planks',
  stone_bricks: 'cobblestone',
  cobblestone: 'stone_bricks',
  deepslate_bricks: 'deepslate_tiles',
  deepslate_tiles: 'stone_bricks',
  smooth_stone: 'stone_bricks',
  terracotta: 'plaster_cream',
};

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
  const floorB = palette?.floor ? (COMPLEMENT_FLOOR_TILE[palette.floor] ?? b) : b;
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
      box(`cp_${c.key}`, [c.x0, fy + baseH, c.z0, c.x1, cy - 0.5, c.z1], postTile, 'corner_post'),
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
      box(`cp_cap_${c.key}`, [cx0, cy - 3.0, cz0, cx1, cy - 0.5, cz1], capTile, 'corner_post'),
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
  const baseboard = resolveBaseboardProfile(arch, p);
  const boxes: SubVoxelBoxIR[] = [
    ...emitFloorPattern(from, to, arch.floor_pattern, p, collectSunkenMask(input, shaftCells)),
    ...emitBaseAndMold(walls, ops, from, to, baseboard, arch, p, wallSkipCells),
    ...emitWainscot(walls, ops, from[1], to[1], baseboard.height, arch.wainscot, p, wallSkipCells),
    ...emitCornerPosts(from, to, ops, baseboard.height, baseboard.cornerTile, p[2], wallSkipCells),
    ...emitOpeningMillwork(walls, input, p, wallSkipCells),
    ...emitStaircaseMillwork(input, p),
    ...emitCeiling(
      from,
      to,
      arch.ceiling,
      p,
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
