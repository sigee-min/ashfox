import { openingSpace } from './opening';
import { propSpanY, resolveZoneRect } from './occupancy';
import {
  SUBVOXEL_UNITS_PER_BLOCK,
  type CustomPropMount,
  type InteriorPropSpec,
  type InteriorRoomInput,
  type InteriorStorySpec,
  type PlayableInteriorHook,
  STATION_HOOK,
  type SubVoxelBoxIR,
} from '../contract';
import type { ZoneFootprint, StructuralOccupancy } from './shellTypes';
import { compileDrapery } from './drapery';
import { isLowMount, isPassable, propGridConflict, withShellSolids } from './occupancy';
import {
  anchorOptions,
  compileStoryVignette,
  findCandidatePlacement,
  findGroupPlacement,
  type PlacementSearch,
  type PoseGeometry,
  poseOptions,
  type ReservationUndo,
  reservePropGeometry,
  resolvePoseGeometry,
  scorePose,
} from './arrange';
import { createFacingScorer } from './facingSolver';
import { type CompiledPropSurfacePose, compileInteriorProps } from './placementAssets';
import {
  buildCirculationSnapshot,
  buildCirculationSpine,
  type CirculationSnapshot,
} from './circulation';
import { scatterOnSupports } from './support';
import type { Vec3 } from '../../../model/identity';
import { northForwardInstanceYaw, failEval } from '../spatial';
import type { StructureCatalog } from '../tiles';
import { add3, scale3 } from '../../../math/vec3';
import { CARDINAL_FACINGS } from '../../../project/structure/facings';
import { buildInteriorWallDecor, resolveSurfaces } from './shell';
import { hangingEmissions } from '../../../../../library/sdk/language/interior';
import type { CompiledAnchor } from '../../../hooks/contract';
import {
  facingToNormal,
  transformAnchor as transformHookAnchor,
  transformPoint,
} from '../../../hooks/transform';

const indexGroups = (ordered: readonly InteriorPropSpec[]): Map<string, InteriorPropSpec[]> => {
  const groups = new Map<string, InteriorPropSpec[]>();
  for (const spec of ordered) {
    if (!spec.group_id) continue;
    const group = groups.get(spec.group_id);
    if (group) group.push(spec);
    else groups.set(spec.group_id, [spec]);
  }
  return groups;
};

const deferThinWallMounts = (
  ordered: readonly InteriorPropSpec[],
  structure: StructuralOccupancy,
): readonly InteriorPropSpec[] => {
  const thinMounts = new Set(
    ordered.filter(
      (spec) =>
        spec.mount_on === 'wall' &&
        !isLowMount(structure, spec) &&
        propSpanY(spec).y0 <= structure.bounds.floorY,
    ),
  );
  return [...ordered.filter((spec) => !thinMounts.has(spec)), ...thinMounts];
};

const findAuthoredCollision = (
  props: readonly InteriorPropSpec[],
  structure: StructuralOccupancy,
): Extract<RoomPlacement, { kind: 'collision' }> | undefined => {
  for (const prop of props) {
    if (!prop.at_explicit) continue;
    const cell = propGridConflict(structure, prop);
    if (
      cell &&
      anchorOptions(prop).every((pose) => pose === prop || propGridConflict(structure, pose))
    )
      return { kind: 'collision', prop, cell };
  }
  return undefined;
};

const chooseBestFacing = (
  anchor: InteriorPropSpec,
  options: readonly InteriorPropSpec[],
  bounds: ZoneFootprint,
  search: PlacementSearch,
  facing: ReturnType<typeof createFacingScorer>,
): { readonly pose: InteriorPropSpec; readonly geom: PoseGeometry | undefined } => {
  let best = anchor;
  let bestGeom: PoseGeometry | undefined;
  let cost = Infinity;
  let preference = -Infinity;
  for (const pose of options) {
    const scored = scorePose(pose, bounds, search);
    if (!scored || scored.score > cost) continue;
    const rank = facing.score(anchor, pose);
    if (scored.score === cost && rank <= preference) continue;
    best = pose;
    bestGeom = scored.geom;
    cost = scored.score;
    preference = rank;
  }
  return { pose: best, geom: bestGeom };
};

const commitFacings = (
  specs: Map<InteriorPropSpec, InteriorPropSpec>,
  withdrawals: ReadonlyMap<InteriorPropSpec, ReservationUndo>,
  search: PlacementSearch,
): void => {
  const placedProps = [...specs.values()];
  const facing = createFacingScorer(search.room, placedProps, search.structure, () =>
    buildCirculationSnapshot(
      { ...search.room, props: [], stories: [] },
      search.structure,
      [...search.structure.shellBoxes, ...search.structure.volumeBoxes],
      compileInteriorProps(placedProps).custom_mounts,
    ),
  );
  for (const [source, anchor] of specs) {
    const options = poseOptions(anchor);
    if (options.length === 1) continue;
    for (const restore of withdrawals.get(source)!) restore();
    const bounds = resolveZoneRect(search.room, anchor.zone_id);
    const { pose: best, geom } = chooseBestFacing(anchor, options, bounds, search, facing);
    reservePropGeometry(best, geom ?? resolvePoseGeometry(best, bounds, search.structure), search);
    facing.commit(anchor, best);
    specs.set(source, best);
  }
};

type RoomPlacement =
  | {
      readonly kind: 'placed';
      readonly specs: ReadonlyMap<InteriorPropSpec, InteriorPropSpec>;
    }
  | {
      readonly kind: 'unplaceable';
      readonly prop: InteriorPropSpec;
      readonly group: readonly InteriorPropSpec[];
    }
  | { readonly kind: 'blocked'; readonly prop: InteriorPropSpec; readonly obstacle: string }
  | {
      readonly kind: 'collision';
      readonly prop: InteriorPropSpec;
      readonly cell: readonly [number, number, number];
    };

/** Plans all room props and group members in one bounded reservation overlay. */
const planPropPlacements = (
  ordered: readonly InteriorPropSpec[],
  room: InteriorRoomInput,
  structure: StructuralOccupancy,
  openings: PlacementSearch['openings'],
): RoomPlacement => {
  const search: PlacementSearch = {
    openings,
    room,
    structure,
    clearanceOverlay: new Map(),
    bodiesOverlay: new Map(),
    reservedFront: new Map(),
    spine: buildCirculationSpine(room, structure),
  };
  const placementOrder = deferThinWallMounts(ordered, structure);
  const groups = indexGroups(placementOrder);
  const specs = new Map<InteriorPropSpec, InteriorPropSpec>();
  const withdrawals = new Map<InteriorPropSpec, ReservationUndo>();
  for (const prop of placementOrder) {
    if (specs.has(prop)) continue;
    const group = prop.group_id ? groups.get(prop.group_id) : undefined;
    const batch = group ?? [prop];
    if (prop.at_explicit && prop.facing_explicit) {
      const obstacle = openings?.conflict(prop);
      if (obstacle) return { kind: 'blocked', prop, obstacle };
    }
    const conflict = findAuthoredCollision(batch, structure);
    if (conflict) return conflict;
    const outcome =
      batch.length > 1
        ? findGroupPlacement(batch, search)
        : findCandidatePlacement(batch[0]!, search);
    if (outcome.kind === 'unplaceable') return { ...outcome, group: group ?? [] };
    outcome.poses.forEach((pose, index) => {
      const undo: ReservationUndo = [];
      const bounds = resolveZoneRect(room, pose.zone_id);
      reservePropGeometry(pose, resolvePoseGeometry(pose, bounds, structure), search, undo);
      withdrawals.set(batch[index]!, undo);
      specs.set(batch[index]!, pose);
    });
  }
  commitFacings(specs, withdrawals, search);
  return { kind: 'placed', specs };
};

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
  readonly circulation: CirculationSnapshot;
  readonly hangingLights: readonly import('../../../model/identity').Vec3[];
  readonly anchors: readonly import('../../../hooks/contract').CompiledAnchor[];
  readonly custom_mounts: readonly CustomPropMount[];
  readonly hooks: readonly PlayableInteriorHook[];
  readonly placed_props: readonly ResolvedPropPlacement[];
  readonly resolved_room: InteriorRoomInput;
}

const isWallPerimeterProp = (spec: InteriorPropSpec, room: InteriorRoomInput): boolean => {
  if (spec.mount_on === 'wall') return true;
  if (!spec.profile) {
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
  if (spec.group_id) return 1;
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
  openings: PlacementSearch['openings'],
): {
  resolvedSpecs: InteriorPropSpec[];
  placements: Omit<ResolvedPropPlacement, 'surface_y_16'>[];
} => {
  const ordered = orderPropsArchitecturally(
    room.props?.filter((s) => !s.scatter) ?? [],
    room,
    structure,
  );
  const outcome = planPropPlacements(ordered, room, structure, openings);
  if (outcome.kind === 'blocked')
    return failEval(
      source,
      'structure.interior-prop-collision',
      `Room ${room.room_id}: opening conflict between ${outcome.prop.id} and ${outcome.obstacle}`,
    );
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

const compileStories = (
  catalog: StructureCatalog,
  file: string,
  room: InteriorRoomInput,
  surfacePoses: ReadonlyMap<string, CompiledPropSurfacePose>,
  boxes: SubVoxelBoxIR[],
  hooks: PlayableInteriorHook[],
): readonly InteriorStorySpec[] => {
  const resolvedStories: InteriorStorySpec[] = [];
  for (const story of room.stories ?? []) {
    const resolvedStory = resolveStoryForPlacement(story, surfacePoses);
    resolvedStories.push(resolvedStory);
    const res = compileStoryVignette(catalog, resolvedStory, room.style_dna, room.seed, file);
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
  catalog: StructureCatalog,
  room: InteriorRoomInput,
  baseStructure: StructuralOccupancy,
  shellBoxes: readonly SubVoxelBoxIR[],
  source = room.room_id,
): SolvedRoomLayout => {
  const structure = withShellSolids(baseStructure, shellBoxes);
  const draperyTiles = room.draperies?.length
    ? resolveSurfaces(catalog, room.style_dna.arch)
    : undefined;
  const drapery = (room.draperies ?? []).flatMap((d) => compileDrapery(d, draperyTiles!));
  const openings = openingSpace(structure, room.props ?? [], drapery);
  const { resolvedSpecs, placements } = resolvePropSpecs(room, structure, source, openings);
  const compiledProps = compileInteriorProps(resolvedSpecs);
  const placed_props: ResolvedPropPlacement[] = placements.map((p) => ({
    ...p,
    surface_y_16: compiledProps.surface_poses.get(p.id)?.surface_y_16 ?? 0,
  }));
  const boxes: SubVoxelBoxIR[] = [];
  const custom_mounts = scatterOnSupports(
    room,
    resolvedSpecs,
    compiledProps.custom_mounts,
    source,
    openings,
  );
  const wallDecorBoxes = buildInteriorWallDecor(catalog, room, structure, resolvedSpecs).filter(
    (box) => !openings?.blocked(box),
  );
  const { anchors, hangingLights } = mountAnchors(room, custom_mounts);
  const hooks: PlayableInteriorHook[] = [...anchors.flatMap(interactionForAnchor)];
  const resolvedStories = compileStories(
    catalog,
    source,
    room,
    compiledProps.surface_poses,
    boxes,
    hooks,
  );
  for (const box of boxes) {
    const prop = openings?.blocked(box);
    if (prop)
      return failEval(
        source,
        'structure.interior-prop-collision',
        `Room ${room.room_id}: opening conflict between ${prop} and ${box.id}`,
      );
  }
  const finalBoxes = [
    ...shellBoxes,
    ...wallDecorBoxes,
    ...structure.volumeBoxes,
    ...boxes,
    ...drapery,
  ];
  const resolved_room = {
    ...room,
    props: resolvedSpecs,
    stories: resolvedStories,
  };
  const circulation = buildCirculationSnapshot(resolved_room, structure, finalBoxes, custom_mounts);
  return {
    boxes: finalBoxes,
    custom_mounts,
    anchors,
    hangingLights,
    hooks,
    circulation,
    placed_props,
    resolved_room,
  };
};

const mountAnchors = (room: InteriorRoomInput, mounts: readonly CustomPropMount[]) => {
  const profiles = new Map(room.props?.map((s) => [s.id, s.profile]));
  const anchors: CompiledAnchor[] = [];
  const hangingLights: Vec3[] = [];
  for (const mount of mounts) {
    const profile = profiles.get(mount.id);
    if (!profile) continue;
    const hanging = profile.mount === 'ceiling' && profile.activities.includes('illuminate');
    for (const socket of profile.sockets) {
      const anchor = mountAnchor(socket, mount, room.room_id);
      anchors.push(anchor);
      if (
        hanging &&
        socket.schema === 'std.toggle_light' &&
        (socket.props.emission === hangingEmissions.lantern ||
          socket.props.emission === hangingEmissions.soul)
      )
        hangingLights.push(anchor.position);
    }
  }
  return { anchors, hangingLights };
};

const sfxHook = (
  id: string,
  position: Vec3,
  props: CompiledAnchor['props'],
): PlayableInteriorHook[] =>
  props.loop && typeof props.cue_kind === 'string'
    ? [
        {
          kind: 'audio_emitter',
          id,
          position,
          cue_kind: props.cue_kind,
          sound_id: String(props.sound),
          radius: Number(props.radius),
          gain_db: Number(props.gain_db ?? 0),
        },
      ]
    : [];

const lightHook = (
  id: string,
  position: Vec3,
  props: CompiledAnchor['props'],
): PlayableInteriorHook => ({
  kind: 'toggle_light',
  id,
  position,
  color: String(props.color),
  default_on: Boolean(props.default_on),
  light_id: id,
  emission: {
    ...(typeof props.radius === 'number' ? { radius: props.radius } : {}),
    ...(typeof props.intensity === 'number' ? { intensity: props.intensity } : {}),
    ...(props.emission
      ? {
          kind: props.emission as import('../../../../../library/sdk/language/interior').LightEmission,
        }
      : {}),
  },
});

const interactionForAnchor = ({
  schema,
  id,
  position,
  normal,
  props,
}: CompiledAnchor): PlayableInteriorHook[] => {
  const facing =
    CARDINAL_FACINGS.find((dir) => facingToNormal(dir).every((v, i) => v === normal[i])) ?? 'south';
  switch (schema) {
    case 'std.door_hinge':
    case 'std.door_slide':
      return [
        {
          kind: schema === 'std.door_hinge' ? 'hinge' : 'slide',
          id,
          position,
          facing,
          pivot: props.pivot_offset ? add3(position, props.pivot_offset as Vec3) : position,
          travel: Number(schema === 'std.door_hinge' ? props.swing_deg : props.travel),
          target_id: String(props.target_id),
        },
      ];
    case 'std.toggle_light':
      return [lightHook(id, position, props)];
    case 'std.sit':
      return [
        {
          kind: 'sit',
          id,
          position,
          facing,
          seat_height_16: Number(props.height_offset) * SUBVOXEL_UNITS_PER_BLOCK,
          prop_id: String(props.prop_id),
        },
      ];
    case 'std.sfx':
      return sfxHook(id, position, props);
    case 'std.station':
      return [
        { kind: STATION_HOOK, id, position, facing, station_kind: String(props.station_kind) },
      ];
    default:
      return [];
  }
};

const mountAnchor = (socket: CompiledAnchor, mount: CustomPropMount, room: string) => {
  const id = [room, mount.id, socket.id].join(':');
  const { schema, props, position, normal, rotation, space } = socket;
  const turn = {
    kind: 'rotate',
    degrees: [0, northForwardInstanceYaw(mount.facing, mount.rotation_y_deg), 0],
  } as const;
  const offset = props.pivot_offset as Vec3 | undefined;
  const nextProps =
    schema === 'std.toggle_light'
      ? { ...props, light_id: id }
      : schema === 'std.sit'
        ? { ...props, prop_id: mount.id }
        : schema === 'std.door_slide' || schema === 'std.door_hinge'
          ? {
              ...props,
              ...(offset ? { pivot_offset: transformPoint(offset, [turn]) } : {}),
              target_id: [room, mount.id, props.target_id ?? socket.id].join(':'),
            }
          : props;
  return transformHookAnchor(
    {
      id,
      schema,
      position: scale3(position, 1 / SUBVOXEL_UNITS_PER_BLOCK),
      normal,
      rotation,
      space,
      room,
      parent: { kind: 'room', id: room },
      props: nextProps,
    },
    {
      postTransforms: [
        turn,
        { kind: 'translate', offset: scale3(mount.at_16, 1 / SUBVOXEL_UNITS_PER_BLOCK) },
      ],
    },
  );
};
