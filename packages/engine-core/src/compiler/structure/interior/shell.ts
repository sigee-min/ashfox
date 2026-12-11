import type { IntVec3 } from '../../../project/structure/contract';
import type { StructureRoomMeta } from '../contract';
import {
  SUBVOXEL_UNITS_PER_BLOCK,
  type BaseboardStyle,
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
} from './contract';
import { moodEmissivePalette } from './propsGeo';
import { emitCeiling } from './ceilingTrim';
import type { StructuralOccupancy } from './occupancy';
import { classifyRoomFinishRole, roleDefaultArchitecture } from './roomProfile';
import { emitOpeningMillwork, emitStaircaseMillwork } from './openingMill';
import { emitWallDecor } from './shellDecor';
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

const U = SUBVOXEL_UNITS_PER_BLOCK;

interface InteriorShellResult {
  readonly architecture: InteriorArchitectureSpec;
  readonly boxes: readonly SubVoxelBoxIR[];
  readonly corbel_blocked_cells: readonly IntVec3[];
  readonly shell_layer_count: number;
}

interface SafeCorbelPartition {
  readonly safe: readonly IntVec3[];
  readonly blocked: readonly IntVec3[];
}

const archSpec = (
  floor_pattern: FloorPatternStyle,
  baseboard: BaseboardStyle,
  wainscot: WainscotStyle,
  molding: MoldingStyle,
  ceiling: CeilingStyle,
  strip_light_color?: string,
): InteriorArchitectureSpec => ({
  floor_pattern,
  baseboard,
  wainscot,
  molding,
  ceiling,
  ...(strip_light_color ? { strip_light_color } : {}),
});

const DEFAULT_ARCHITECTURE_BY_ARCH: Readonly<Record<StyleDnaArch, InteriorArchitectureSpec>> = {
  rustic: archSpec('plank', 'stone_plinth', 'paneled', 'timber_cornice', 'beamed'),
  japanese: archSpec('tatami', 'trim', 'shoji_lattice', 'timber_cornice', 'slatted'),
  modern: archSpec('herringbone', 'trim', 'none', 'strip_light', 'coffered', '#fff1d0'),
  scifi: archSpec('grate', 'led_strip', 'tech_ribbed', 'neon_channel', 'coffered', '#4ce8ff'),
  gothic: archSpec('stone_slab', 'stone_plinth', 'stone_dado', 'stone_cornice', 'vault'),
  desert: archSpec('tile', 'stone_plinth', 'brick_dado', 'stone_cornice', 'beamed'),
  industrial: archSpec('flagstone', 'stone_plinth', 'none', 'none', 'open_truss'),
  nordic: archSpec('plank', 'trim', 'paneled', 'timber_cornice', 'open_truss'),
};

const TILES_BY_ARCH: Readonly<Record<StyleDnaArch, string>> = {
  rustic: 'oak_planks|spruce_planks|timber_trim|spruce_planks|stone_bricks|dark_oak_planks',
  japanese: 'birch_planks|oak_planks|timber_trim|plaster_cream|spruce_planks|birch_planks',
  modern: 'birch_planks|smooth_stone|dark_oak_planks|plaster_white|iron_flue|plaster_white',
  scifi: 'iron_flue|deepslate_tiles|iron_block|deepslate_bricks|soul_lantern|deepslate_tiles',
  gothic:
    'deepslate_tiles|stone_bricks|deepslate_bricks|stone_bricks|stone_bricks|deepslate_bricks',
  desert: 'terracotta|plaster_cream|oak_planks|bricks|gold_block|oak_planks',
  industrial:
    'stone_bricks|cobblestone|deepslate_bricks|cobblestone|deepslate_bricks|spruce_planks',
  nordic: 'birch_planks|spruce_planks|timber_trim|birch_planks|stone_bricks|birch_planks',
};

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
  arch: StyleDnaArch,
  palette?: InteriorRoomPalette,
  trimTile?: string,
): TileTuple => {
  const [a = '', b = '', c = '', d = '', e = '', f = ''] = TILES_BY_ARCH[arch].split('|');
  const floorA = palette?.floor ?? a;
  const floorB = palette?.floor ? (COMPLEMENT_FLOOR_TILE[palette.floor] ?? b) : b;
  const trim = trimTile ?? palette?.trim ?? c;
  const wall = palette?.wall ?? d;
  const plinth = palette?.plinth ?? e;
  const ceiling = palette?.ceiling ?? f;
  return [floorA, floorB, trim, wall, plinth, ceiling];
};

interface RoomArchitectureContext {
  readonly roomKind?: string;
  readonly roomName?: string;
  readonly roomPalette?: InteriorRoomPalette;
  readonly area?: number;
}

const resolveBaseArchitecture = (
  arch: StyleDnaArch,
  roomCtx?: RoomArchitectureContext,
): InteriorArchitectureSpec => {
  const archBase = DEFAULT_ARCHITECTURE_BY_ARCH[arch];
  if (roomCtx?.roomKind === undefined) return archBase;
  const role = classifyRoomFinishRole(
    roomCtx.roomKind,
    roomCtx.roomName ?? '',
    roomCtx.roomPalette,
    roomCtx.area,
  );
  return roleDefaultArchitecture(role, archBase);
};

const needsEmissiveStrip = (
  arch: StyleDnaArch,
  baseboard: BaseboardStyle,
  molding: MoldingStyle,
  ceiling: CeilingStyle,
): boolean =>
  baseboard === 'led_strip' ||
  molding === 'strip_light' ||
  molding === 'neon_channel' ||
  (ceiling === 'coffered' && (arch === 'modern' || arch === 'scifi'));

const resolveStripLightColor = (
  dna: StyleDna,
  baseboard: BaseboardStyle,
  molding: MoldingStyle,
  ceiling: CeilingStyle,
  baseColor?: string,
  overrideColor?: string,
): string | undefined => {
  if (overrideColor !== undefined) return overrideColor;
  return needsEmissiveStrip(dna.arch, baseboard, molding, ceiling)
    ? moodEmissivePalette(dna.mood).strip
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
  dna: StyleDna,
  spec?: Partial<InteriorArchitectureSpec>,
  roomCtx?: RoomArchitectureContext,
): InteriorArchitectureSpec => {
  const base = resolveBaseArchitecture(dna.arch, roomCtx);
  const baseboard = spec?.baseboard ?? base.baseboard;
  const molding = spec?.molding ?? base.molding ?? 'none';
  const ceiling = spec?.ceiling ?? base.ceiling;
  const stripColor = resolveStripLightColor(
    dna,
    baseboard,
    molding,
    ceiling,
    base.strip_light_color,
    spec?.strip_light_color,
  );
  return {
    floor_pattern: spec?.floor_pattern ?? base.floor_pattern,
    baseboard,
    wainscot: spec?.wainscot ?? base.wainscot,
    molding,
    ceiling,
    ...optionalArchitectureOverrides(spec, stripColor),
  };
};

/** Checks whether a block cell lies inside an enclosed room's interior air volume. */
export const isInteriorRoomAirCell = (
  rooms: readonly Pick<StructureRoomMeta, 'from' | 'to' | 'enclosed'>[],
  x: number,
  y: number,
  z: number,
): boolean =>
  rooms.some(
    (r) =>
      r.enclosed &&
      x >= r.from[0] + 1 &&
      x <= r.to[0] - 1 &&
      y >= r.from[1] + 1 &&
      y <= r.to[1] - 1 &&
      z >= r.from[2] + 1 &&
      z <= r.to[2] - 1,
  );

/** Guards exterior corbels against penetrating enclosed interior rooms or openings. */
export const filterSafeExteriorCorbels = (
  candidates: readonly IntVec3[],
  rooms: readonly Pick<StructureRoomMeta, 'from' | 'to' | 'enclosed'>[],
  openings: readonly InteriorOpeningSpan[] = [],
): SafeCorbelPartition => {
  const safe: IntVec3[] = [];
  const blocked: IntVec3[] = [];
  const hitsOp = (x: number, y: number, z: number) =>
    openings.some(
      (o) =>
        x >= o.from[0] &&
        x <= o.to[0] &&
        y >= o.from[1] &&
        y <= o.to[1] &&
        z >= o.from[2] &&
        z <= o.to[2],
    );
  for (const cell of candidates) {
    if (
      hitsOp(cell[0], cell[1], cell[2]) ||
      isInteriorRoomAirCell(rooms, cell[0], cell[1], cell[2])
    ) {
      blocked.push(cell);
    } else {
      safe.push(cell);
    }
  }
  return { safe, blocked };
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
  input: InteriorRoomInput,
  structure: Pick<StructuralOccupancy, 'stairs'>,
) => {
  const [from, to] = [input.bounds_from, input.bounds_to];
  const area = Math.max(1, (to[0] - from[0] - 1) * (to[2] - from[2] - 1));
  const arch = resolveInteriorArchitecture(input.style_dna, input.architecture, {
    roomKind: input.kind,
    roomName: input.room_id,
    roomPalette: input.room_palette,
    area,
  });
  const p = resolveShellTiles(input.style_dna.arch, input.room_palette, arch.trim_tile);
  const walls = roomWallCoords(from, to);
  const { shaftCells, headroomCells, landingCells } = structure.stairs;
  const wallSkipCells = new Set([...shaftCells, ...landingCells]);
  return { arch, p, walls, shaftCells, headroomCells, wallSkipCells };
};

/** Generates the placement-invariant 5-layer architectural shell honoring palettes & room roles. */
export const buildInteriorShell = (
  input: InteriorRoomInput,
  structure: Pick<StructuralOccupancy, 'stairs'>,
  corbelCandidates: readonly IntVec3[],
): InteriorShellResult => {
  const [from, to, ops] = [input.bounds_from, input.bounds_to, input.openings];
  const { arch, p, walls, shaftCells, headroomCells, wallSkipCells } = resolveShellContext(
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
  input: InteriorRoomInput,
  structure: Pick<StructuralOccupancy, 'stairs'>,
  props: readonly InteriorPropSpec[],
): readonly SubVoxelBoxIR[] => {
  const { p, walls, wallSkipCells } = resolveShellContext(input, structure);
  return emitWallDecor(walls, input, p, wallSkipCells, props);
};
