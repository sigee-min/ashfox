import type { CardinalFacing, IntVec3 } from '../../../project/structure/contract';
import type { StructureRoomMeta } from '../contract';
import {
  SUBVOXEL_UNITS_PER_BLOCK,
  type BaseboardStyle,
  type CeilingStyle,
  type FloorPatternStyle,
  type InteriorArchitectureSpec,
  type InteriorOpeningSpan,
  type InteriorRoomInput,
  type InteriorVolumeSpec,
  type MoldingStyle,
  type StyleDna,
  type StyleDnaArch,
  type SubVoxelBoxIR,
  type WainscotStyle,
} from './contract';
import { hashSeed01, moodEmissivePalette } from './propsGeo';
import { emitCeiling } from './ceilingTrim';
import type { StructuralOccupancy } from './occupancy';
import {
  cornerClear,
  emitBaseAndMold,
  emitWainscot,
  isOpeningAt,
  roomCorners,
  roomWallCoords,
  subvoxelBox as box,
  wallCellKey,
  wallStripBox as strip,
  type BoxBounds6,
  type TileTuple,
  type WallSpan,
} from './shellTrim';
import { resolvePlatformRect } from './zoneRect';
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
  industrial: archSpec('stone_slab', 'stone_plinth', 'brick_dado', 'timber_cornice', 'open_truss'),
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
  industrial: 'iron_flue|cobblestone|iron_block|bricks|iron_flue|deepslate_bricks',
  nordic: 'birch_planks|spruce_planks|timber_trim|birch_planks|stone_bricks|birch_planks',
};

const tilesFor = (arch: StyleDnaArch): TileTuple => {
  const [a = '', b = '', c = '', d = '', e = '', f = ''] = TILES_BY_ARCH[arch].split('|');
  return [a, b, c, d, e, f];
};

export const resolveInteriorArchitecture = (
  dna: StyleDna,
  spec?: Partial<InteriorArchitectureSpec>,
): InteriorArchitectureSpec => {
  const base = DEFAULT_ARCHITECTURE_BY_ARCH[dna.arch];
  const baseboard = spec?.baseboard ?? base.baseboard;
  const molding = spec?.molding ?? base.molding ?? 'none';
  const ceiling = spec?.ceiling ?? base.ceiling;
  const needsStrip =
    baseboard === 'led_strip' ||
    molding === 'strip_light' ||
    molding === 'neon_channel' ||
    (ceiling === 'coffered' && (dna.arch === 'modern' || dna.arch === 'scifi'));
  const stripColor =
    spec?.strip_light_color ??
    (needsStrip ? moodEmissivePalette(dna.mood).strip : base.strip_light_color);
  return {
    floor_pattern: spec?.floor_pattern ?? base.floor_pattern,
    baseboard,
    wainscot: spec?.wainscot ?? base.wainscot,
    molding,
    ceiling,
    ...(spec?.trim_tile ? { trim_tile: spec.trim_tile } : {}),
    ...(spec?.accent_color ? { accent_color: spec.accent_color } : {}),
    ...(stripColor ? { strip_light_color: stripColor } : {}),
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
    )
      blocked.push(cell);
    else safe.push(cell);
  }
  return { safe, blocked };
};

const emitFloorCell = (
  x: number,
  z: number,
  fy: number,
  pat: FloorPatternStyle,
  p: TileTuple,
  out: SubVoxelBoxIR[],
): void => {
  const [x0, z0, id] = [x * U, z * U, `fl_${x}_${z}`];
  const push = (k: string, b: BoxBounds6, tl: string, tg: string, tn?: string) =>
    out.push(box(`${id}_${k}`, b, tl, tg, 'opaque', tn));
  if (pat === 'tatami') {
    const tint = (x + z) % 2 === 0 ? '#cfd69c' : '#c6ce92';
    push(
      'm',
      [x0 + 0.5, fy, z0 + 0.5, x0 + 15.5, fy + 1, z0 + 15.5],
      'birch_planks',
      'floor_tatami',
      tint,
    );
    push('r', [x0, fy, z0, x0 + 16, fy + 0.8, z0 + 0.5], 'dark_oak_planks', 'floor_tatami_border');
    return;
  }
  if (pat === 'grate') {
    push('s', [x0, fy - 1, z0, x0 + 16, fy - 0.2, z0 + 16], 'deepslate_tiles', 'floor_grate_base');
    push('a', [x0 + 2, fy - 0.2, z0, x0 + 4, fy + 0.5, z0 + 16], 'iron_flue', 'floor_grate');
    push('b', [x0 + 10, fy - 0.2, z0, x0 + 12, fy + 0.5, z0 + 16], 'iron_flue', 'floor_grate');
    return;
  }
  const alt = pat === 'herringbone' || pat === 'tile' ? (x + z) % 2 === 0 : z % 2 === 0;
  const tile = pat === 'stone_slab' ? 'smooth_stone' : alt ? p[0] : p[1];
  push('c', [x0, fy - 0.5, z0, x0 + 16, fy + 0.25, z0 + 16], tile, `floor_${pat}`);
};

const collectSunkenMask = (
  input: InteriorRoomInput,
  stairShaftCells: ReadonlySet<number>,
): ReadonlySet<number> => {
  const cut = new Set<number>();
  for (const vol of input.volumes) {
    if (vol.kind !== 'sunken') continue;
    const { ox, oz, w, d } = resolvePlatformRect(input, vol);
    for (let z = oz; z < oz + d; z += 1)
      for (let x = ox; x < ox + w; x += 1) cut.add(packCellKey(x, z));
  }
  for (const k of stairShaftCells) cut.add(k);
  return cut;
};

const emitFloorPattern = (
  from: IntVec3,
  to: IntVec3,
  pat: FloorPatternStyle,
  p: TileTuple,
  cutMask: ReadonlySet<number>,
): readonly SubVoxelBoxIR[] => {
  const out: SubVoxelBoxIR[] = [];
  const fy = (from[1] + 1) * U;
  for (let z = from[2] + 1; z <= to[2] - 1; z += 1) {
    for (let x = from[0] + 1; x <= to[0] - 1; x += 1)
      if (!cutMask.has(packCellKey(x, z))) emitFloorCell(x, z, fy, pat, p, out);
  }
  return out;
};

const emitCornerPosts = (
  from: IntVec3,
  to: IntVec3,
  openings: readonly InteriorOpeningSpan[],
  baseH: number,
  arch: InteriorArchitectureSpec,
  p: TileTuple,
  wallSkipCells: ReadonlySet<number> = new Set(),
): readonly SubVoxelBoxIR[] => {
  const [fy, cy] = [(from[1] + 1) * U, to[1] * U];
  if (cy - fy < 32) return [];
  const tl = arch.baseboard === 'stone_plinth' ? p[4] : p[2];
  const out: SubVoxelBoxIR[] = [];
  for (const c of roomCorners(from, to, 1.5)) {
    if (
      wallSkipCells.has(packCellKey(c.ux, c.uz)) ||
      !cornerClear(c, openings, from[1] + 1, to[1] - 1)
    )
      continue;
    out.push(box(`cp_${c.key}`, [c.x0, fy + baseH, c.z0, c.x1, cy - 0.5, c.z1], tl, 'corner_post'));
    const [cx0, cx1] = [
      c.x0 === (from[0] + 1) * U ? c.x0 : c.x0 - 0.35,
      c.x1 === to[0] * U ? c.x1 : c.x1 + 0.35,
    ];
    const [cz0, cz1] = [
      c.z0 === (from[2] + 1) * U ? c.z0 : c.z0 - 0.35,
      c.z1 === to[2] * U ? c.z1 : c.z1 + 0.35,
    ];
    out.push(box(`cp_cap_${c.key}`, [cx0, cy - 3.0, cz0, cx1, cy - 0.5, cz1], p[2], 'corner_post'));
  }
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

const sconceBoxes = (
  wc: WallSpan,
  u: number,
  fy: number,
  p: TileTuple,
  dna: StyleDna,
  out: SubVoxelBoxIR[],
): void => {
  const [u0, lampColor] = [u * U, moodEmissivePalette(dna.mood).lamp];
  const id = `ws_${wc.wall}_${u}`;
  out.push(
    strip(`${id}_bp`, wc, [u0 + 6.5, u0 + 9.5, fy + 33, fy + 40, 0.9], p[4], 'wall_sconce'),
    strip(
      `${id}_arm`,
      wc,
      [u0 + 7.3, u0 + 8.7, fy + 35, fy + 36.2, 1.75, 0.85],
      'iron_flue',
      'wall_sconce',
    ),
    strip(
      `${id}_gl`,
      wc,
      [u0 + 6.7, u0 + 9.3, fy + 36.2, fy + 39.5, 1.95, 0.9],
      'stained_glass',
      'wall_sconce',
      'emissive',
      lampColor,
    ),
    strip(
      `${id}_cp`,
      wc,
      [u0 + 6.3, u0 + 9.7, fy + 39.5, fy + 40.5, 1.98, 0.75],
      'iron_flue',
      'wall_sconce',
    ),
  );
};

const frameBoxes = (
  wc: WallSpan,
  u: number,
  fy: number,
  p: TileTuple,
  dna: StyleDna,
  out: SubVoxelBoxIR[],
): void => {
  const u0 = u * U;
  const art =
    dna.arch === 'scifi'
      ? 'anodized_metal'
      : dna.arch === 'modern'
        ? 'plaster_white'
        : dna.arch === 'japanese'
          ? 'plaster_cream'
          : 'carpet_red';
  const id = `wf_${wc.wall}_${u}`;
  out.push(
    strip(`${id}_fr`, wc, [u0 + 3.5, u0 + 12.5, fy + 32.5, fy + 41.5, 1.1], p[2], 'wall_frame'),
    strip(
      `${id}_art`,
      wc,
      [u0 + 4.6, u0 + 11.4, fy + 33.6, fy + 40.4, 1.5, 1.1],
      art,
      'wall_frame',
    ),
  );
};

const shelfBoxes = (
  wc: WallSpan,
  u: number,
  sy: number,
  p: TileTuple,
  dna: StyleDna,
  out: SubVoxelBoxIR[],
): void => {
  const u0 = u * U;
  const id = `wsh_${wc.wall}_${u}`;
  const itemTile =
    dna.arch === 'scifi' ? 'iron_block' : dna.arch === 'modern' ? 'smooth_stone' : 'terracotta';
  out.push(
    strip(`${id}_bl`, wc, [u0 + 2.6, u0 + 3.8, sy, sy + 1.8, 3.4], 'iron_flue', 'wall_shelf'),
    strip(`${id}_br`, wc, [u0 + 12.2, u0 + 13.4, sy, sy + 1.8, 3.4], 'iron_flue', 'wall_shelf'),
    strip(`${id}_pl`, wc, [u0 + 2.0, u0 + 14.0, sy + 1.8, sy + 3.2, 4.2], p[2], 'wall_shelf'),
    strip(
      `${id}_it`,
      wc,
      [u0 + 4.2, u0 + 6.6, sy + 3.2, sy + 6.4, 3.6, 1.0],
      itemTile,
      'wall_shelf',
    ),
  );
};

const emitWallSpanDecor = (
  wc: WallSpan,
  openings: readonly InteriorOpeningSpan[],
  volumes: readonly InteriorVolumeSpec[],
  from: IntVec3,
  to: IntVec3,
  dna: StyleDna,
  p: TileTuple,
  seed: number,
  shelfBudget: number,
  out: SubVoxelBoxIR[],
  wallSkipCells: ReadonlySet<number>,
): number => {
  const fy = (from[1] + 1) * U;
  const tallForShelf = to[1] * U - fy >= 56;
  const shelfY = to[1] * U - fy >= 64 ? fy + 44.0 : fy + 38.0;
  let wallSconces = 0;
  let shelves = 0;
  for (let u = wc.uMin + 1; u <= wc.uMax - 1; u += 1) {
    if (wallSkipCells.has(wallCellKey(wc, u))) continue;
    if (isOpeningAt(openings, wc.wall, u, from[1] + 1, to[1] - 1)) continue;
    if (isVolumeBlockedWallCell(volumes, from, wc.wall, u)) continue;
    const roll = Math.floor(hashSeed01(seed, `wd:${wc.wall}:${u}`) * 6);
    if (u % 3 === (wc.uMin + 1) % 3 && wallSconces < 2) {
      sconceBoxes(wc, u, fy, p, dna, out);
      wallSconces += 1;
    } else if (roll === 3 && tallForShelf && shelves < shelfBudget) {
      shelfBoxes(wc, u, shelfY, p, dna, out);
      shelves += 1;
    } else if (roll <= 2) {
      frameBoxes(wc, u, fy, p, dna, out);
    }
  }
  return shelves;
};

const emitWallDecor = (
  walls: readonly WallSpan[],
  input: InteriorRoomInput,
  p: TileTuple,
  wallSkipCells: ReadonlySet<number>,
): readonly SubVoxelBoxIR[] => {
  const [from, to] = [input.bounds_from, input.bounds_to];
  if (to[1] * U - (from[1] + 1) * U < 48) return [];
  const out: SubVoxelBoxIR[] = [];
  let shelfBudget = 2;
  for (const wc of walls) {
    shelfBudget -= emitWallSpanDecor(
      wc,
      input.openings,
      input.volumes,
      from,
      to,
      input.style_dna,
      p,
      input.seed,
      shelfBudget,
      out,
      wallSkipCells,
    );
  }
  return out;
};

/** Generates the 5-layer architectural shell around structural occupancy and guards corbels. */
export const buildInteriorShell = (
  input: InteriorRoomInput,
  structure: Pick<StructuralOccupancy, 'stairs'>,
  corbelCandidates: readonly IntVec3[],
): InteriorShellResult => {
  const arch = resolveInteriorArchitecture(input.style_dna, input.architecture);
  const p = tilesFor(input.style_dna.arch);
  const walls = roomWallCoords(input.bounds_from, input.bounds_to);
  const { shaftCells, headroomCells, landingCells } = structure.stairs;
  const wallSkipCells = new Set([...shaftCells, ...landingCells]);
  const baseH = arch.baseboard === 'stone_plinth' ? 4 : arch.baseboard === 'led_strip' ? 1.5 : 2;
  const [from, to, ops] = [input.bounds_from, input.bounds_to, input.openings];
  const boxes: SubVoxelBoxIR[] = [
    ...emitFloorPattern(from, to, arch.floor_pattern, p, collectSunkenMask(input, shaftCells)),
    ...emitBaseAndMold(walls, ops, from[1], to[1], arch, p, from, to, wallSkipCells),
    ...emitWainscot(walls, ops, from[1], to[1], baseH, arch.wainscot, p, wallSkipCells),
    ...emitCornerPosts(from, to, ops, baseH, arch, p, wallSkipCells),
    ...emitWallDecor(walls, input, p, wallSkipCells),
    ...emitCeiling(from, to, arch.ceiling, p, arch.strip_light_color, headroomCells),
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
