import { isPassable } from './facingEnv';
import { failEval } from '../weather/weathering';
import type { Vec3 } from '../../../model/identity';
import type {
  InteriorPropSpec,
  InteriorRoomInput,
  InteriorStorySpec,
  PlayableInteriorHook,
  SubVoxelBoxIR,
} from './contract';
import { compileRoomSurfaceClutter } from './clutter';
import { compileDrapery } from './drapery';
import { WALL_BACKED_KINDS } from './facingEnv';
import { type CompiledPropSurfacePose } from './props';
import { interactionForAnchor, mountAnchors } from './instanceHooks';
import { scatterOnSupports } from './scatter';
import { compileInteriorProps } from './propBatch';
import { withShellSolids, type StructuralOccupancy } from './occupancy';
import { isLowMount } from './occupancyQuery';
import { deriveHouseholdProfile } from './roomProfile';
import { buildInteriorWallDecor } from './shell';
import { buildCirculationSnapshot, type CirculationSnapshot } from './solverPath';

import { planPropPlacements } from './groupPlacement';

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
  readonly anchors: readonly import('../../../hooks/contract').CompiledAnchor[];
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
  if (isPassable(spec)) return 4;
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

const resolvePropSpecs = (
  room: InteriorRoomInput,
  structure: StructuralOccupancy,
  source: string,
): {
  resolvedSpecs: InteriorPropSpec[];
  placements: Omit<ResolvedPropPlacement, 'surface_y_16'>[];
} => {
  const ordered = orderPropsArchitecturally(
    room.props?.filter((s) => !s.scatter) ?? [],
    room,
    structure,
  );
  const outcome = planPropPlacements(ordered, room, structure);
  if (outcome.kind === 'collision')
    return failEval(
      source,
      'structure.interior-prop-collision',
      `Structure ${source}: Room ${room.room_id} prop ${outcome.prop.id} conflicts with real grid at (${outcome.cell.join(',')})`,
    );
  if (outcome.kind === 'unplaceable') {
    const { prop, group } = outcome;
    const context = prop.group_id
      ? ` in group ${prop.group_id} (${group.map(({ id }) => id).join(', ')})`
      : '';
    return failEval(
      source,
      'structure.interior-prop-unplaced',
      `Structure ${source}: Room ${room.room_id} prop ${prop.id}${context} has no free supported placement`,
    );
  }
  const resolvedSpecs = ordered.map((spec) => outcome.specs.get(spec)!);
  return {
    resolvedSpecs,
    placements: ordered.map(({ id, at }, i) => {
      const nextAt = resolvedSpecs[i]!.at;
      return {
        id,
        original_at: at,
        resolved_at: nextAt,
        nudged: at[0] !== nextAt[0] || at[2] !== nextAt[2],
      };
    }),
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
  resolvedSpecs: readonly InteriorPropSpec[],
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
      resolvedSpecs,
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
  const wallDecorBoxes = buildInteriorWallDecor(room, structure, resolvedSpecs);
  const compiledProps = compileInteriorProps(resolvedSpecs, room.style_dna, room.seed);
  const placed_props: ResolvedPropPlacement[] = placements.map((p) => ({
    ...p,
    surface_y_16: compiledProps.surface_poses.get(p.id)?.surface_y_16 ?? 0,
  }));
  const boxes: SubVoxelBoxIR[] = [...compiledProps.boxes];
  const custom_mounts = scatterOnSupports(room, resolvedSpecs, compiledProps.custom_mounts, source);
  const anchors = mountAnchors(room, custom_mounts);
  const hooks: PlayableInteriorHook[] = [
    ...compiledProps.hooks,
    ...anchors.flatMap(interactionForAnchor),
  ];
  const resolvedStories = compileStoriesAndClutter(
    room,
    resolvedSpecs,
    compiledProps.surface_y_map,
    compiledProps.surface_poses,
    boxes,
    hooks,
  );
  for (const box of (room.draperies ?? []).flatMap(compileDrapery)) {
    boxes.push(box);
  }
  const window_panes = generateTranslucentWindowPanes(room);
  boxes.push(...window_panes.map((w) => w.box));
  const finalBoxes = [...shellBoxes, ...wallDecorBoxes, ...structure.volumeBoxes, ...boxes];
  const resolved_room = {
    ...room,
    props: resolvedSpecs,
    stories: resolvedStories,
  };
  const circulation = buildCirculationSnapshot(resolved_room, structure, finalBoxes, custom_mounts);
  return {
    boxes: finalBoxes,
    window_panes,
    custom_mounts,
    anchors,
    hooks,
    circulation,
    placed_props,
    resolved_room,
  };
};
