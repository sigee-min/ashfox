/** The five shell layers and the truss of one room, placed from the profiles of its style. */
import {
  SUBVOXEL_UNITS_PER_BLOCK,
  type InteriorArchitectureSpec,
  type InteriorPropSpec,
  type InteriorRoomInput,
  type InteriorRoomPalette,
  type ShellProfiles,
  type StyleDna,
  type StyleDnaArch,
  type SubVoxelBoxIR,
  InteriorContractError,
} from '../contract';
import {
  axialBox,
  resolveMezzanineRect,
  resolveMezzanineYOffset,
  roomWallCoords,
  type StructuralOccupancy,
  subvoxelBox,
  type TileTuple,
} from './shellTypes';
import { classifyRoomCell, isOpeningCell } from '../spatial';
import { cornerBoxes, wallBoxes, type WallLayer } from './shellTrim';
import { collectSunkenMask, floorBoxes } from './shellFloor';
import type { RoomGrid } from './roomGrid';
import { isInsideBounds } from './occupancy';
import { clipByColumns, paintBox, partBoxes, type ProfilePaint } from './profileShell';
import type { InteriorProfile } from './contract';
import { emitOpeningMillwork, emitStaircaseMillwork } from './millwork';
import { emitWallDecor } from './wallDecor';
import type { IntVec3 } from '../../../project/structure/contract';
import type { InteriorArchAst, SurfaceSlot } from '../../../project/structure/interiorDef';
import { defaultBlock, packCellKey, type StructureCatalog } from '../tiles';

const U = SUBVOXEL_UNITS_PER_BLOCK;

/** Resolves the 6-slot shell tile tuple, honoring authored room palettes and trim overrides. */
const resolveShellTiles = (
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

/** Every surface role a profile may name, for one room style and palette. */
export const resolveSurfaces = (
  catalog: StructureCatalog,
  arch: StyleDnaArch,
  palette?: InteriorRoomPalette,
  trimTile?: string,
): Readonly<Record<SurfaceSlot, string>> => {
  const [primary, alternate, edge, wall, plinth, ceiling] = resolveShellTiles(
    catalog,
    arch,
    palette,
    trimTile,
  );
  const style = catalog.style(arch);
  const trim = catalog.trim.profiles[style.trim_profile];
  const surfaceOf = (role: string) =>
    catalog.blocks.get(defaultBlock(catalog.blocks, role).block)?.value.surface;
  const [glazing, foliage] = [surfaceOf('glazing'), surfaceOf('overgrowth')];
  if (!trim || !glazing || !foliage) {
    throw new InteriorContractError({
      pointer: `style.${arch}`,
      expected: 'registered trim profile, glazing and overgrowth surfaces',
      actual: style.trim_profile,
    });
  }
  const { metal, stone, fabric, highlight_tile: highlight, trim: fittings } = style.furnishings;
  return {
    primary,
    alternate,
    edge,
    wall,
    plinth,
    ceiling,
    timber: style.timber,
    metal,
    stone,
    fabric,
    highlight,
    trim: fittings,
    glazing,
    pane: trim.slots.opening.paneTile,
    foliage,
    pipe: trim.slots.details.pipeBracketTile,
  };
};

export const roomPaint = (catalog: StructureCatalog, room: InteriorRoomInput): ProfilePaint => ({
  surfaces: resolveSurfaces(
    catalog,
    room.style_dna.arch,
    room.room_palette,
    room.architecture.trim_tile,
  ),
  ...(room.architecture.strip_light_color ? { glow: room.architecture.strip_light_color } : {}),
});

const unlit = (profiles: ShellProfiles): ShellProfiles =>
  Object.fromEntries(
    Object.entries(profiles).map(([layer, profile]) => [
      layer,
      profile && { ...profile, parts: profile.parts.filter((part) => !part.lit) },
    ]),
  );

/** Names every layer of a room and resolves each name to its pack profile. */
export const resolveInteriorArchitecture = (
  catalog: StructureCatalog,
  dna: StyleDna,
  spec?: InteriorArchAst,
  finish?: NonNullable<InteriorRoomInput['program']>['finish'],
): { readonly architecture: InteriorArchitectureSpec; readonly profiles: ShellProfiles } => {
  const style = catalog.styles.get(dna.arch)!;
  const base = style.value;
  const names = {
    floor_pattern: spec?.floor_pattern ?? finish?.floor_pattern ?? base.floor_pattern,
    baseboard: spec?.baseboard ?? finish?.baseboard ?? base.baseboard,
    wainscot: spec?.wainscot ?? (finish?.wainscot === false ? 'none' : base.wainscot),
    molding: spec?.molding ?? finish?.molding ?? base.molding,
    ceiling: spec?.ceiling ?? finish?.ceiling ?? base.ceiling,
  };
  const profiles: ShellProfiles = Object.fromEntries(
    Object.entries({ ...names, truss: base.truss }).map(([layer, name]) => [
      layer,
      catalog.interiorProfile(
        layer as keyof ShellProfiles,
        name,
        spec?.[layer as keyof typeof names] !== undefined
          ? spec.source
          : style.span && { file: style.file, span: style.span },
      ),
    ]),
  );
  const glows = Object.values(profiles).some((p) => p?.parts.some((q) => q.glow && !q.lit));
  const strip =
    spec?.strip_light_color ?? (glows ? catalog.mood(dna.mood).strip : base.strip_light_color);
  return {
    architecture: {
      ...names,
      ...(spec?.trim_tile ? { trim_tile: spec.trim_tile } : {}),
      ...(spec?.accent_color ? { accent_color: spec.accent_color } : {}),
      ...(strip ? { strip_light_color: strip } : {}),
    },
    profiles: strip ? profiles : unlit(profiles),
  };
};

interface CeilingOptions {
  /** Axis the repeats advance along; the longer side of the room by default. */
  readonly along?: 'x' | 'z';
  /** Repeat period that replaces the one of the profile, in blocks. */
  readonly spacing?: number;
  readonly id: string;
  readonly tag: string;
  readonly fixture: 'overhead' | 'truss';
  readonly solid?: boolean;
  readonly blocked?: ReadonlySet<number>;
}

/** Places a ceiling or truss profile in the frame between the floor and the slab above. */
export const ceilingBoxes = (
  room: Pick<InteriorRoomInput, 'bounds_from' | 'bounds_to'>,
  profile: InteriorProfile,
  paint: ProfilePaint,
  options: CeilingOptions,
): readonly SubVoxelBoxIR[] => {
  const [from, to] = [room.bounds_from, room.bounds_to];
  const [x0, x1, z0, z1] = [(from[0] + 1) * U, to[0] * U, (from[2] + 1) * U, to[2] * U];
  const [y0, y1] = [(from[1] + 1) * U, to[1] * U];
  const alongX = (options.along ?? (x1 - x0 > z1 - z0 ? 'x' : 'z')) === 'x';
  const { spacing, blocked } = options;
  const parts = spacing
    ? profile.parts.map((part) =>
        part.every[0] > 0 ? { ...part, every: [spacing * U, part.every[1]] as const } : part,
      )
    : profile.parts;
  const extent = [alongX ? x1 - x0 : z1 - z0, y1 - y0, alongX ? z1 - z0 : x1 - x0] as const;
  return partBoxes(parts, extent).flatMap((box) => {
    const [u0, v0, u1, v1] = [box.at[0], box.at[2], box.at[3], box.at[5]];
    const bounds = alongX
      ? ([x0 + u0, y0 + box.at[1], z0 + v0, x0 + u1, y0 + box.at[4], z0 + v1] as const)
      : ([x0 + v0, y0 + box.at[1], z0 + u0, x0 + v1, y0 + box.at[4], z0 + u1] as const);
    const painted = paintBox(box, bounds, paint, {
      id: `${options.id}_${box.key}`,
      tag: `${options.tag}_${profile.name}`,
      fixture: options.fixture,
      ...(options.solid ? { solid: true } : {}),
    });
    if (options.fixture === 'truss') {
      // The profile repeats along u. Its rafters and tie sit on both wall
      // plates across v, one cell below the removed ceiling slab.
      const u = Math.floor(((alongX ? x0 : z0) + (u0 + u1) / 2) / U);
      const bearing = (end: IntVec3): IntVec3 =>
        alongX ? [u, to[1] - 1, end[2]] : [end[0], to[1] - 1, u];
      return [{ ...painted, bearings: [bearing(from), bearing(to)] }];
    }
    return blocked?.size
      ? clipByColumns(painted, (x, z) => blocked.has(packCellKey(x, z)))
      : [painted];
  });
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
    const deckBot = (iy0 + yOff) * U - 4;
    const { ox, oz, w, d } = resolveMezzanineRect(input, vol);
    const [x0, z0, x1, z1] = [ox * U, oz * U, (ox + w) * U, (oz + d) * U];
    const alongX = vol.on === 'north' || vol.on === 'south';
    const [lo, hi, s0, s1] = alongX ? [x0 + 6, x1 - 6, z0, z1] : [z0 + 6, z1 - 6, x0, x1];
    for (let u = lo; u <= hi; u += U) {
      const bounds = axialBox(!alongX, s0, deckBot - 2.4, u - 1, s1, deckBot, u + 1);
      const joist = subvoxelBox(`mez_j_${vol.id}_${u}`, bounds, p[2], 'mezzanine_joist');
      out.push(
        ...clipByColumns({ ...joist, fixture: 'truss' }, (x, z) =>
          stairHeadroomCells.has(packCellKey(x, z)),
        ),
      );
    }
  }
  return out;
};

interface InteriorShellResult {
  readonly architecture: InteriorArchitectureSpec;
  readonly boxes: readonly SubVoxelBoxIR[];
  readonly corbel_blocked_cells: readonly IntVec3[];
}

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

/** The three wall layers stack: panels stand on the base board, the crown hangs from the top. */
const wallLayers = (input: InteriorRoomInput, layer: WallLayer): readonly SubVoxelBoxIR[] => {
  const { baseboard, wainscot, molding } = input.profiles;
  const base = baseboard ? wallBoxes(layer, baseboard, 'baseboard') : [];
  const panelDatum = Math.max(layer.datum, ...base.map((box) => box.to_16[1]));
  return [
    ...base,
    ...(baseboard
      ? cornerBoxes(layer, input.bounds_from, input.bounds_to, baseboard, 'baseboard')
      : []),
    ...(wainscot ? wallBoxes({ ...layer, datum: panelDatum }, wainscot, 'wainscot') : []),
    ...(molding ? wallBoxes(layer, molding, 'molding') : []),
  ];
};

/** Generates the placement-invariant 5-layer architectural shell honoring palettes & room roles. */
export const buildInteriorShell = (
  catalog: StructureCatalog,
  input: InteriorRoomInput,
  structure: Pick<StructuralOccupancy, 'stairs' | 'bounds'>,
  corbelCandidates: readonly IntVec3[],
  grid: RoomGrid,
): InteriorShellResult => {
  const [from, to, ops] = [input.bounds_from, input.bounds_to, input.openings];
  const { arch, p, walls, shaftCells, headroomCells, wallSkipCells } = resolveShellContext(
    catalog,
    input,
    structure,
  );
  const paint = roomPaint(catalog, input);
  const metalTile = catalog.style(input.style_dna.arch).furnishings.metal;
  const { floor_pattern: floor, ceiling } = input.profiles;
  const interior = { x0: from[0] + 1, x1: to[0] - 1, z0: from[2] + 1, z1: to[2] - 1 };
  const layer = { walls, grid, skip: wallSkipCells, paint };
  // Floors and ceilings cover the cells inside the room shape that a block holds.
  const unfloored = new Set<number>();
  const unceiled = new Set(headroomCells);
  for (let z = interior.z0; z <= interior.z1; z += 1) {
    for (let x = interior.x0; x <= interior.x1; x += 1) {
      const inside = isInsideBounds(structure.bounds, x, z);
      if (!inside || !grid.holds(x, from[1], z)) unfloored.add(packCellKey(x, z));
      if (!inside || (!ceiling?.open && !grid.holds(x, to[1], z))) unceiled.add(packCellKey(x, z));
    }
  }
  const boxes: SubVoxelBoxIR[] = [
    ...(floor
      ? floorBoxes(floor, paint, interior, (from[1] + 1) * U, {
          cutMask: collectSunkenMask(input, new Set([...shaftCells, ...unfloored])),
        })
      : []),
    ...wallLayers(input, { ...layer, datum: (from[1] + 1) * U, top: to[1] * U }),
    ...emitOpeningMillwork(walls, input, p, metalTile, wallSkipCells),
    ...emitStaircaseMillwork(input, p),
    ...emitMezzanineFraming(input, p, headroomCells),
    ...(ceiling
      ? ceilingBoxes(input, ceiling, paint, {
          id: 'cl',
          tag: 'ceiling',
          fixture: 'overhead',
          blocked: unceiled,
        })
      : []),
  ];
  const roomMeta = { from, to, enclosed: input.kind !== 'courtyard' };
  const corbel_blocked_cells = corbelCandidates.filter(
    (cell) =>
      isOpeningCell(ops, ...cell) ||
      (roomMeta.enclosed && classifyRoomCell(roomMeta, ...cell) === 'interior'),
  );
  return {
    architecture: arch,
    boxes,
    corbel_blocked_cells,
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
