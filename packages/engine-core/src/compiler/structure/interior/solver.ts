import type { Vec3 } from '../../../model/identity';
import {
  SUBVOXEL_UNITS_PER_BLOCK,
  type InteriorPropSpec,
  type InteriorRoomInput,
  type InteriorStorySpec,
  type PlayableInteriorHook,
  type SubVoxelBoxIR,
} from './contract';
import { buildCirculationSpine } from './circulation';
import { compileRoomSurfaceClutter } from './clutter';
import { compileAllDraperies } from './drapery';
import { WALL_BACKED_KINDS } from './facingEnv';
import { solvePropFacings } from './facingSolver';
import { compileInteriorProps } from './props';
import { cloneOccupied, withShellSolids, type StructuralOccupancy } from './occupancy';
import { deriveHouseholdProfile } from './roomProfile';
import {
  buildCirculationSnapshot,
  validateClearPath,
  type CirculationSnapshot,
} from './solverPath';
import { findCandidatePlacement, markPlacedProp, resolveGroupDeltaForSpec } from './solverPlace';
import { generateTranslucentWindowPanes } from './sunShaft';
import type { CustomPropMount, TranslucentWindowPane } from './types';
import { compileStoryVignette } from './vignettes';
import { addOccupied, resolveZoneRect } from './zoneRect';

interface ResolvedPropPlacement {
  readonly id: string;
  readonly original_at: Vec3;
  readonly resolved_at: Vec3;
  readonly nudged: boolean;
  readonly surface_y_16: number;
}

interface SolvedRoomLayout {
  /** Complete room geometry: shell, sculpted volumes, furniture, drapery, then glazing. */
  readonly boxes: readonly SubVoxelBoxIR[];
  readonly window_panes: readonly TranslucentWindowPane[];
  readonly circulation: CirculationSnapshot;
  readonly custom_mounts: readonly CustomPropMount[];
  readonly hooks: readonly PlayableInteriorHook[];
  readonly clearance: ReturnType<typeof validateClearPath>;
  readonly placed_props: readonly ResolvedPropPlacement[];
  readonly resolved_room: InteriorRoomInput;
}

const isWallPerimeterProp = (spec: InteriorPropSpec, room: InteriorRoomInput): boolean => {
  if (spec.mount_on === 'wall') return true;
  if (
    !WALL_BACKED_KINDS.has(spec.kind) &&
    spec.kind !== 'barrel_rack' &&
    spec.kind !== 'custom_prop'
  ) {
    return false;
  }
  const b = resolveZoneRect(room, spec.zone_id);
  const [wB, dB] = spec.size ?? [1, 1];
  const [rw, rd] = spec.facing === 'east' || spec.facing === 'west' ? [dB, wB] : [wB, dB];
  return (
    spec.at[0] === b.x0 ||
    spec.at[0] + rw - 1 === b.x1 ||
    spec.at[2] === b.z0 ||
    spec.at[2] + rd - 1 === b.z1
  );
};

const propOrderTier = (spec: InteriorPropSpec, room: InteriorRoomInput): number => {
  if (spec.kind === 'rug') return 3;
  if (isWallPerimeterProp(spec, room)) return 0;
  if (spec.group_id || spec.kind === 'dining_set') return 1;
  return 2;
};

const orderPropsArchitecturally = (
  props: readonly InteriorPropSpec[],
  room: InteriorRoomInput,
): readonly InteriorPropSpec[] =>
  props
    .map((spec, idx) => ({ spec, idx, tier: propOrderTier(spec, room) }))
    .sort((a, b) => a.tier - b.tier || a.idx - b.idx)
    .map((entry) => entry.spec);

const resolvePropSpecs = (
  room: InteriorRoomInput,
  structure: StructuralOccupancy,
): {
  resolvedSpecs: InteriorPropSpec[];
  placements: Omit<ResolvedPropPlacement, 'surface_y_16'>[];
} => {
  const spine = buildCirculationSpine(room, structure);
  const occupied = cloneOccupied(structure.solids);
  for (const [k, spans] of spine.lockedMap) {
    for (const s of spans) addOccupied(occupied, k, s.y0, s.y1);
  }
  const reservedFront = new Map();
  const { doorClear, windowClear: winClear, stairClear: stairCells } = structure;
  const ordered = orderPropsArchitecturally(room.props ?? [], room);
  const groupDelta = new Map<string, readonly [number, number]>();
  const resolvedSpecs: InteriorPropSpec[] = [];
  const placements: Omit<ResolvedPropPlacement, 'surface_y_16'>[] = [];
  for (const spec of ordered) {
    const gOff = resolveGroupDeltaForSpec(
      spec,
      ordered,
      groupDelta,
      room,
      occupied,
      reservedFront,
      doorClear,
      winClear,
      stairCells,
      spine,
    );
    const [rx, rz] = findCandidatePlacement(
      spec,
      spec.at[0] + (gOff?.[0] ?? 0),
      spec.at[2] + (gOff?.[1] ?? 0),
      room,
      occupied,
      reservedFront,
      doorClear,
      winClear,
      stairCells,
      spine,
    );
    if (spec.group_id && !gOff && spec.kind !== 'rug')
      groupDelta.set(spec.group_id, [rx - spec.at[0], rz - spec.at[2]]);
    const nudged = rx !== spec.at[0] || rz !== spec.at[2];
    const nextAt: Vec3 = nudged ? [rx, spec.at[1], rz] : spec.at;
    const placedSpec: InteriorPropSpec = { ...spec, at: nextAt };
    markPlacedProp(spec, placedSpec, rx, rz, room, occupied, reservedFront);
    resolvedSpecs.push(placedSpec);
    placements.push({
      id: spec.id,
      original_at: spec.at,
      resolved_at: nextAt,
      nudged,
    });
  }
  return { resolvedSpecs, placements };
};

const resolveStoryForPlacement = (
  story: InteriorStorySpec,
  placementById: ReadonlyMap<string, Omit<ResolvedPropPlacement, 'surface_y_16'>>,
  surfaceMap: ReadonlyMap<string, number>,
): InteriorStorySpec => {
  const p = placementById.get(story.on_target);
  const dx16 = p ? (p.resolved_at[0] - p.original_at[0]) * SUBVOXEL_UNITS_PER_BLOCK : 0;
  const dz16 = p ? (p.resolved_at[2] - p.original_at[2]) * SUBVOXEL_UNITS_PER_BLOCK : 0;
  const targetSurface = surfaceMap.get(story.on_target);
  return {
    ...story,
    center_xz_16: [story.center_xz_16[0] + dx16, story.center_xz_16[1] + dz16],
    ...(targetSurface !== undefined ? { surface_y_16: targetSurface } : {}),
  };
};

const compileStoriesAndClutter = (
  room: InteriorRoomInput,
  facingSpecs: readonly InteriorPropSpec[],
  placements: readonly Omit<ResolvedPropPlacement, 'surface_y_16'>[],
  surfaceYMap: ReadonlyMap<string, number>,
  boxes: SubVoxelBoxIR[],
  hooks: PlayableInteriorHook[],
): readonly InteriorStorySpec[] => {
  const resolvedStories: InteriorStorySpec[] = [];
  const pMap = new Map(placements.map((p) => [p.id, p]));
  const area = Math.max(
    1,
    (room.bounds_to[0] - room.bounds_from[0] - 1) * (room.bounds_to[2] - room.bounds_from[2] - 1),
  );
  const household = deriveHouseholdProfile(
    room.kind,
    room.room_id,
    room.style_dna,
    area,
    room.seed,
  );
  boxes.push(
    ...compileRoomSurfaceClutter(
      facingSpecs,
      surfaceYMap,
      room.stories ?? [],
      room.style_dna,
      room.seed,
      room.kind,
    ),
  );
  for (const story of room.stories ?? []) {
    const resolvedStory = resolveStoryForPlacement(story, pMap, surfaceYMap);
    resolvedStories.push(resolvedStory);
    const res = compileStoryVignette(resolvedStory, room.style_dna, room.seed, household);
    boxes.push(...res.boxes);
    hooks.push(...res.hooks);
  }
  return resolvedStories;
};

/**
 * Deterministically resolves prop placements, seats stories, compiles drapery and glazing, then
 * takes the one circulation snapshot of the finished room geometry.
 */
export const solveInteriorLayout = (
  room: InteriorRoomInput,
  baseStructure: StructuralOccupancy,
  shellBoxes: readonly SubVoxelBoxIR[],
): SolvedRoomLayout => {
  const structure = withShellSolids(baseStructure, shellBoxes);
  const { resolvedSpecs, placements } = resolvePropSpecs(room, structure);
  const facingSpecs = solvePropFacings(room, resolvedSpecs, structure);
  const compiledProps = compileInteriorProps(facingSpecs, room.style_dna, room.seed);
  const placed_props: ResolvedPropPlacement[] = placements.map((p) => ({
    ...p,
    surface_y_16: compiledProps.surface_y_map.get(p.id) ?? 0,
  }));
  const boxes: SubVoxelBoxIR[] = [...compiledProps.boxes];
  const hooks: PlayableInteriorHook[] = [...compiledProps.hooks];
  const resolvedStories = compileStoriesAndClutter(
    room,
    facingSpecs,
    placements,
    compiledProps.surface_y_map,
    boxes,
    hooks,
  );
  boxes.push(...compileAllDraperies(room.draperies ?? []));
  const window_panes = generateTranslucentWindowPanes(room);
  boxes.push(...window_panes.map((w) => w.box));
  const finalBoxes = [...shellBoxes, ...structure.volumeBoxes, ...boxes];
  const circulation = buildCirculationSnapshot(room, structure, finalBoxes);
  return {
    boxes: finalBoxes,
    window_panes,
    custom_mounts: compiledProps.custom_mounts,
    hooks,
    circulation,
    clearance: validateClearPath(room, circulation, finalBoxes, hooks),
    placed_props,
    resolved_room: { ...room, props: facingSpecs, stories: resolvedStories },
  };
};
