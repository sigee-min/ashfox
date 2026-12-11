import { failEval } from '../weather/weathering';
import type { CardinalFacing } from '../../../project/structure/contract';
import type { Vec3 } from '../../../model/identity';
import type {
  InteriorPropSpec,
  InteriorRoomInput,
  InteriorStorySpec,
  PlayableInteriorHook,
  SubVoxelBoxIR,
} from './contract';
import { buildCirculationSpine } from './circulation';
import { compileRoomSurfaceClutter } from './clutter';
import { compileAllDraperies } from './drapery';
import { WALL_BACKED_KINDS } from './facingEnv';
import { solvePropFacings } from './facingSolver';
import { compileInteriorProps, type CompiledPropSurfacePose } from './props';
import { cloneOccupied, withShellSolids, type StructuralOccupancy } from './occupancy';
import { isLowMount, propGridConflict } from './occupancyQuery';
import { deriveHouseholdProfile } from './roomProfile';
import { buildInteriorWallDecor } from './shell';
import { buildCirculationSnapshot, type CirculationSnapshot } from './solverPath';
import {
  findCandidatePlacement,
  markPlacedProp,
  resolveGroupDeltaForSpec,
  type PlacementReservations,
} from './solverPlace';
import { generateTranslucentWindowPanes } from './sunShaft';
import type { CustomPropMount, TranslucentWindowPane } from './types';
import { compileStoryVignette } from './vignettes';
import { resolveZoneRect } from './zoneRect';

interface ResolvedPropPlacement {
  readonly id: string;
  readonly original_at: Vec3;
  readonly resolved_at: Vec3;
  readonly nudged: boolean;
  readonly surface_y_16: number;
}

interface SolvedRoomLayout {
  /** Complete room geometry: shell, wall decor, sculpted volumes, furniture, drapery, then glazing. */
  readonly boxes: readonly SubVoxelBoxIR[];
  readonly window_panes: readonly TranslucentWindowPane[];
  readonly circulation: CirculationSnapshot;
  readonly custom_mounts: readonly CustomPropMount[];
  readonly hooks: readonly PlayableInteriorHook[];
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

const propOrderTier = (
  spec: InteriorPropSpec,
  room: InteriorRoomInput,
  structure: StructuralOccupancy,
): number => {
  if (spec.kind === 'rug') return 4;
  if (isLowMount(structure, spec)) return 3;
  if (isWallPerimeterProp(spec, room)) return 0;
  if (spec.group_id || spec.kind === 'dining_set') return 1;
  return 2;
};

const orderPropsArchitecturally = (
  props: readonly InteriorPropSpec[],
  room: InteriorRoomInput,
  structure: StructuralOccupancy,
): readonly InteriorPropSpec[] =>
  props
    .map((spec, idx) => ({
      spec,
      idx,
      tier: propOrderTier(spec, room, structure),
    }))
    .sort((a, b) => a.tier - b.tier || a.idx - b.idx)
    .map((entry) => entry.spec);

interface PlacementSearch {
  readonly room: InteriorRoomInput;
  readonly structure: StructuralOccupancy;
  readonly source: string;
  readonly ordered: readonly InteriorPropSpec[];
  readonly groupDelta: Map<string, readonly [number, number]>;
  readonly occupied: PlacementReservations;
  readonly reservedFront: Parameters<typeof findCandidatePlacement>[6];
  readonly spine: ReturnType<typeof buildCirculationSpine>;
}

// Anchor-derived wall facings are preferences rather than authored constraints.
const findPlacementFacing = (
  spec: InteriorPropSpec,
  find: (candidate: InteriorPropSpec) => readonly [number, number] | undefined,
): readonly [number, number, CardinalFacing] | undefined => {
  const preferred = find(spec);
  if (preferred) return [...preferred, spec.facing];
  if (spec.mount_on !== 'wall' || spec.facing_explicit !== false) return undefined;
  for (const facing of ['north', 'south', 'east', 'west'] as const) {
    if (facing === spec.facing) continue;
    const candidate = find({ ...spec, facing });
    if (candidate) return [...candidate, facing];
  }
  return undefined;
};

const selectPlacement = (
  spec: InteriorPropSpec,
  search: PlacementSearch,
): readonly [number, number, CardinalFacing] => {
  const { room, structure, source, ordered, groupDelta, occupied, reservedFront, spine } = search;
  const { stairClear: stairCells } = structure;
  const conflict = spec.at_explicit ? propGridConflict(structure, spec) : undefined;
  if (conflict)
    failEval(
      source,
      'structure.interior-prop-collision',
      `Structure ${source}: Room ${room.room_id} prop ${spec.id} conflicts with real grid at (${conflict.join(',')})`,
    );
  const gOff = resolveGroupDeltaForSpec(
    spec,
    ordered,
    groupDelta,
    room,
    structure,
    occupied,
    reservedFront,
    stairCells,
    spine,
  );
  const candidate = findPlacementFacing(spec, (candidate) =>
    findCandidatePlacement(
      candidate,
      spec.at[0] + (gOff?.[0] ?? 0),
      spec.at[2] + (gOff?.[1] ?? 0),
      room,
      structure,
      occupied,
      reservedFront,
      stairCells,
      spine,
    ),
  );
  if (!candidate)
    return failEval(
      source,
      'structure.interior-prop-unplaced',
      `Structure ${source}: Room ${room.room_id} prop ${spec.id} has no free supported placement`,
    );
  const [rx, rz, facing] = candidate;
  if (spec.group_id && !gOff && spec.kind !== 'rug')
    groupDelta.set(spec.group_id, [rx - spec.at[0], rz - spec.at[2]]);
  return [rx, rz, facing];
};

const deferThinWallMounts = (
  ordered: readonly InteriorPropSpec[],
  structure: StructuralOccupancy,
): readonly InteriorPropSpec[] => {
  // Thin wall attachments can share walking clearance, but may not intersect floor
  // furniture. Resolve them after the main furnishings without changing emission order.
  const thinMounts = ordered.filter(
    (spec) =>
      spec.mount_on === 'wall' &&
      !isLowMount(structure, spec) &&
      structure.propBodySpan(spec).y0 <= structure.bounds.floorY,
  );
  const deferred = new Set(thinMounts);
  return [...ordered.filter((spec) => !deferred.has(spec)), ...thinMounts];
};

const resolvePropSpecs = (
  room: InteriorRoomInput,
  structure: StructuralOccupancy,
  source: string,
): {
  resolvedSpecs: InteriorPropSpec[];
  placements: Omit<ResolvedPropPlacement, 'surface_y_16'>[];
} => {
  const spine = buildCirculationSpine(room, structure);
  const occupied: PlacementReservations = {
    clearance: cloneOccupied(structure.solids),
    bodies: new Map(),
  };
  const reservedFront = new Map();
  const ordered = orderPropsArchitecturally(room.props ?? [], room, structure);
  const placementOrder = deferThinWallMounts(ordered, structure);
  const groupDelta = new Map<string, readonly [number, number]>();
  const resolved = new Map<
    InteriorPropSpec,
    {
      spec: InteriorPropSpec;
      placement: Omit<ResolvedPropPlacement, 'surface_y_16'>;
    }
  >();
  for (const spec of placementOrder) {
    const [rx, rz, facing] = selectPlacement(spec, {
      room,
      structure,
      source,
      ordered,
      groupDelta,
      occupied,
      reservedFront,
      spine,
    });
    const nudged = rx !== spec.at[0] || rz !== spec.at[2];
    const nextAt: Vec3 = nudged ? [rx, spec.at[1], rz] : spec.at;
    const placedSpec: InteriorPropSpec = { ...spec, at: nextAt, facing };
    markPlacedProp(spec, placedSpec, rx, rz, room, structure, occupied, reservedFront);
    resolved.set(spec, {
      spec: placedSpec,
      placement: {
        id: spec.id,
        original_at: spec.at,
        resolved_at: nextAt,
        nudged,
      },
    });
  }
  const placed = ordered.map((spec) => resolved.get(spec)!);
  return {
    resolvedSpecs: placed.map((entry) => entry.spec),
    placements: placed.map((entry) => entry.placement),
  };
};

const resolveStoryForPlacement = (
  story: InteriorStorySpec,
  surfacePoses: ReadonlyMap<string, CompiledPropSurfacePose>,
): InteriorStorySpec => {
  const pose = surfacePoses.get(story.on_target);
  if (!pose) return story;
  return {
    ...story,
    center_xz_16: [pose.pivot_16[0], pose.pivot_16[2]],
    surface_y_16: pose.surface_y_16,
    facing: story.facing_source === 'authored' ? story.facing : pose.facing,
  };
};

const compileStoriesAndClutter = (
  room: InteriorRoomInput,
  facingSpecs: readonly InteriorPropSpec[],
  surfaceYMap: ReadonlyMap<string, number>,
  surfacePoses: ReadonlyMap<string, CompiledPropSurfacePose>,
  boxes: SubVoxelBoxIR[],
  hooks: PlayableInteriorHook[],
): readonly InteriorStorySpec[] => {
  const resolvedStories: InteriorStorySpec[] = [];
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
    const resolvedStory = resolveStoryForPlacement(story, surfacePoses);
    resolvedStories.push(resolvedStory);
    const res = compileStoryVignette(resolvedStory, room.style_dna, room.seed, household);
    boxes.push(...res.boxes);
    hooks.push(...res.hooks);
  }
  return resolvedStories;
};

/**
 * Deterministically resolves prop placements, composes furniture-aware wall decor, seats stories,
 * compiles drapery and glazing, then takes the one circulation snapshot of the finished room.
 */
export const solveInteriorLayout = (
  room: InteriorRoomInput,
  baseStructure: StructuralOccupancy,
  shellBoxes: readonly SubVoxelBoxIR[],
  source = room.room_id,
): SolvedRoomLayout => {
  const structure = withShellSolids(baseStructure, shellBoxes);
  const { resolvedSpecs, placements } = resolvePropSpecs(room, structure, source);
  const facingSpecs = solvePropFacings(room, resolvedSpecs, structure);
  const wallDecorBoxes = buildInteriorWallDecor(room, structure, facingSpecs);
  const compiledProps = compileInteriorProps(facingSpecs, room.style_dna, room.seed);
  const placed_props: ResolvedPropPlacement[] = placements.map((p) => ({
    ...p,
    surface_y_16: compiledProps.surface_poses.get(p.id)?.surface_y_16 ?? 0,
  }));
  const boxes: SubVoxelBoxIR[] = [...compiledProps.boxes];
  const hooks: PlayableInteriorHook[] = [...compiledProps.hooks];
  const resolvedStories = compileStoriesAndClutter(
    room,
    facingSpecs,
    compiledProps.surface_y_map,
    compiledProps.surface_poses,
    boxes,
    hooks,
  );
  for (const box of compileAllDraperies(room.draperies ?? [])) {
    boxes.push(box);
  }
  const window_panes = generateTranslucentWindowPanes(room);
  boxes.push(...window_panes.map((w) => w.box));
  const finalBoxes = [...shellBoxes, ...wallDecorBoxes, ...structure.volumeBoxes, ...boxes];
  const resolved_room = {
    ...room,
    props: facingSpecs,
    stories: resolvedStories,
  };
  const circulation = buildCirculationSnapshot(resolved_room, structure, finalBoxes);
  return {
    boxes: finalBoxes,
    window_panes,
    custom_mounts: compiledProps.custom_mounts,
    hooks,
    circulation,
    placed_props,
    resolved_room,
  };
};
