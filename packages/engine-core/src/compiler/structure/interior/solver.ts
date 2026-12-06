import type { Vec3 } from '../../../model/identity';
import {
  SUBVOXEL_UNITS_PER_BLOCK,
  type InteriorPropSpec,
  type InteriorRoomInput,
  type InteriorStorySpec,
  type PlayableInteriorHook,
  type SubVoxelBoxIR,
} from './contract';
import { buildCirculationSpine, type CirculationSpine } from './circulation';
import { compileRoomSurfaceClutter } from './clutter';
import { compileAllDraperies } from './drapery';
import { WALL_BACKED_KINDS } from './facingEnv';
import { solvePropFacings } from './facingSolver';
import { compileInteriorProps, type CustomPropMount } from './props';
import {
  addPartitionCells,
  collectStairCells,
  isNonWalkObstacle,
  validateClearPath,
  type ClearPathReport,
} from './solverPath';
import { findCandidatePlacement, markPlacedProp, resolveGroupDeltaForSpec } from './solverPlace';
import { compileStoryVignette } from './vignettes';
import { packCellKey } from '../tiles/voxelKey';
import {
  addMezzanineDeckCells,
  addOccupied,
  boxCellRange16,
  collectDoorClearZones,
  collectWindowZones,
  resolveZoneRect,
  type OccupiedMap,
} from './zoneRect';

interface ResolvedPropPlacement {
  readonly id: string;
  readonly original_at: Vec3;
  readonly resolved_at: Vec3;
  readonly nudged: boolean;
  readonly surface_y_16: number;
}

interface SolvedRoomLayout {
  readonly boxes: readonly SubVoxelBoxIR[];
  readonly custom_mounts: readonly CustomPropMount[];
  readonly hooks: readonly PlayableInteriorHook[];
  readonly clearance: ClearPathReport;
  readonly placed_props: readonly ResolvedPropPlacement[];
  readonly resolved_room: InteriorRoomInput;
}

const addStructuralBoxCells = (box: SubVoxelBoxIR, occupied: OccupiedMap): void => {
  const [bx0, bz0, bx1, bz1] = boxCellRange16(box);
  const [y0, y1] = [
    box.from_16[1] / SUBVOXEL_UNITS_PER_BLOCK,
    box.to_16[1] / SUBVOXEL_UNITS_PER_BLOCK,
  ];
  for (let z = bz0; z <= bz1; z += 1) {
    for (let x = bx0; x <= bx1; x += 1) addOccupied(occupied, packCellKey(x, z), y0, y1);
  }
};

const collectStructuralOccupied = (
  room: InteriorRoomInput,
  structuralBoxes: readonly SubVoxelBoxIR[],
): OccupiedMap => {
  const occupied: OccupiedMap = new Map();
  const hasMezzBox = structuralBoxes.some((b) => b.semantic_tag === 'volume_mezzanine');
  for (const vol of room.volumes) {
    if (vol.kind === 'partition')
      addPartitionCells(room, vol, (k, y0, y1) => addOccupied(occupied, k, y0, y1));
    else if (vol.kind === 'mezzanine' && !hasMezzBox) addMezzanineDeckCells(room, vol, occupied);
  }
  for (const box of structuralBoxes) {
    const tag = box.semantic_tag ?? '';
    const keepForPlacement = tag === 'volume_mezzanine';
    if (!keepForPlacement && (isNonWalkObstacle(tag) || box.to_16[1] - box.from_16[1] <= 3.5))
      continue;
    addStructuralBoxCells(box, occupied);
  }
  return occupied;
};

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

const lockSpineIntoOccupied = (occupied: OccupiedMap, spine: CirculationSpine): void => {
  for (const [k, spans] of spine.lockedMap) {
    for (const s of spans) addOccupied(occupied, k, s.y0, s.y1);
  }
};

const resolvePropSpecs = (
  room: InteriorRoomInput,
  structuralBoxes: readonly SubVoxelBoxIR[] = [],
): {
  resolvedSpecs: InteriorPropSpec[];
  placements: Omit<ResolvedPropPlacement, 'surface_y_16'>[];
} => {
  const occupied = collectStructuralOccupied(room, structuralBoxes);
  const spine = buildCirculationSpine(room, occupied);
  lockSpineIntoOccupied(occupied, spine);
  const [reservedFront, doorClear, winClear, stairCells] = [
    new Map(),
    collectDoorClearZones(room.openings),
    collectWindowZones(room.openings),
    collectStairCells(room),
  ];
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
    placements.push({ id: spec.id, original_at: spec.at, resolved_at: nextAt, nudged });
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

/** Deterministically resolves prop placements, seats stories, compiles drapery, and validates BFS clear_path. */
export const solveInteriorLayout = (
  room: InteriorRoomInput,
  structuralBoxes: readonly SubVoxelBoxIR[] = [],
): SolvedRoomLayout => {
  const { resolvedSpecs, placements } = resolvePropSpecs(room, structuralBoxes);
  const facingSpecs = solvePropFacings(room, resolvedSpecs, structuralBoxes);
  const compiledProps = compileInteriorProps(facingSpecs, room.style_dna, room.seed);
  const placed_props: ResolvedPropPlacement[] = placements.map((p) => ({
    ...p,
    surface_y_16: compiledProps.surface_y_map.get(p.id) ?? 0,
  }));
  const boxes: SubVoxelBoxIR[] = [...compiledProps.boxes];
  const hooks: PlayableInteriorHook[] = [...compiledProps.hooks];
  const resolvedStories: InteriorStorySpec[] = [];
  const pMap = new Map(placements.map((p) => [p.id, p]));
  for (const story of room.stories ?? []) {
    const resolvedStory = resolveStoryForPlacement(story, pMap, compiledProps.surface_y_map);
    resolvedStories.push(resolvedStory);
    const res = compileStoryVignette(resolvedStory, room.style_dna, room.seed);
    boxes.push(...res.boxes);
    hooks.push(...res.hooks);
  }
  boxes.push(
    ...compileRoomSurfaceClutter(
      facingSpecs,
      compiledProps.surface_y_map,
      resolvedStories,
      room.style_dna,
      room.seed,
    ),
  );
  boxes.push(...compileAllDraperies(room.draperies ?? []));
  const clearance = validateClearPath(room, [...structuralBoxes, ...boxes], hooks);
  return {
    boxes,
    custom_mounts: compiledProps.custom_mounts,
    hooks,
    clearance,
    placed_props,
    resolved_room: { ...room, props: facingSpecs, stories: resolvedStories },
  };
};
