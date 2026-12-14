import { StructureInputError } from '../../../project/structure/contract';
import type { InteriorStoryAst } from '../../../project/structure/interiorDef';
import type { StructureOpeningMeta, StructureRoomMeta } from '../contract';
import {
  SUBVOXEL_UNITS_PER_BLOCK,
  type FramedInteriorRoomOp,
  type InteriorArchitectureSpec,
  type InteriorOpeningSpan,
  type InteriorPropSpec,
  type InteriorRoomInput,
  type InteriorRoomPalette,
  type InteriorStairSpan,
  type InteriorStorySpec,
  type InteriorSunShaftConfig,
  type InteriorVolumeSpec,
  type LoweredInteriorProp,
  type StyleDna,
  type TrussStyle,
} from './contract';
import { expandCompositeGrouping, isCompositeGroupingKind } from './groupings';
import { lowerGroupProps, lowerVolumeAst } from './lowerItems';
import { convertPropAst, expandDraperyForRoom } from './lowerProps';
import { resolvePropSurfacePose } from './props';
import { resolveInteriorArchitecture } from './shell';

interface LoweredInteriorContext {
  readonly roomInput: InteriorRoomInput;
  readonly contactAoStrength?: number;
  readonly sunShaftConfig: Partial<InteriorSunShaftConfig> & {
    readonly enabled?: boolean;
  };
}

const DEFAULT_TRUSS_BY_ARCH: Readonly<Record<StyleDna['arch'], TrussStyle>> = {
  rustic: 'a_frame',
  japanese: 'king_post',
  modern: 'steel_web',
  scifi: 'steel_web',
  gothic: 'king_post',
  desert: 'a_frame',
  industrial: 'steel_web',
  nordic: 'a_frame',
};

const toOpeningSpan = (op: StructureOpeningMeta, idx: number): InteriorOpeningSpan => ({
  id: `${op.room}_${op.wall}_${op.kind}_${idx}`,
  kind: op.kind,
  wall: op.wall,
  from: op.from,
  to: op.to,
  ...(op.hinge ? { hinge: op.hinge } : {}),
  ...(op.stainedGlassColor ? { stained_glass_color: op.stainedGlassColor } : {}),
});

const lowerArchitecture = (
  dna: StyleDna,
  op: FramedInteriorRoomOp,
  room: StructureRoomMeta,
  roomPalette?: InteriorRoomPalette,
): InteriorArchitectureSpec => {
  const area = Math.max(1, (room.to[0] - room.from[0] - 1) * (room.to[2] - room.from[2] - 1));
  return resolveInteriorArchitecture(dna, op.architecture, {
    roomKind: room.kind,
    roomName: room.name,
    roomPalette,
    area,
  });
};

const extractShaftConfig = (op: FramedInteriorRoomOp) => {
  const s = op.sunShaft;
  if (!s) return {};
  return {
    ...(s.enabled !== undefined ? { enabled: s.enabled } : {}),
    ...(s.sun_dir ? { sun_dir: s.sun_dir } : {}),
    ...(s.intensity !== undefined ? { intensity: s.intensity } : {}),
    ...(s.shaft_length_b !== undefined ? { shaft_length_b: s.shaft_length_b } : {}),
  };
};

const lowerSingleStory = (
  s: InteriorStoryAst,
  props: readonly InteriorPropSpec[],
  propsById: ReadonlyMap<string, InteriorPropSpec>,
  room: StructureRoomMeta,
  dna: StyleDna,
  seed: number,
): InteriorStorySpec => {
  const u = SUBVOXEL_UNITS_PER_BLOCK;
  const target = s.on_target
    ? (propsById.get(s.on_target) ?? props.find((p) => p.kind === s.on_target))
    : props[0];
  if (!target && s.on_target && s.on_target !== 'floor')
    throw new StructureInputError({
      code: 'structure.interior-prop-unplaced',
      file: room.name,
      pointer: 'story ' + s.id,
      expected: 'existing supporting surface',
      actual: s.on_target,
    });
  const targetPose = target ? resolvePropSurfacePose(target, dna, seed) : undefined;
  const center_xz_16: readonly [number, number] = targetPose
    ? [targetPose.pivot_16[0], targetPose.pivot_16[2]]
    : [((room.from[0] + room.to[0] + 1) * u) / 2, ((room.from[2] + room.to[2] + 1) * u) / 2];
  const surface_y_16 = targetPose ? targetPose.surface_y_16 : (room.from[1] + 1) * u;
  return {
    id: s.id,
    kind: s.kind,
    on_target: target?.id ?? s.on_target ?? 'floor',
    surface_y_16,
    center_xz_16,
    facing: s.facing ?? targetPose?.facing ?? 'south',
    facing_source: s.facing !== undefined ? 'authored' : 'inherited',
    ...(s.seed !== undefined ? { seed: s.seed } : {}),
  };
};

const lowerStories = (
  stories: readonly InteriorStoryAst[],
  propsById: ReadonlyMap<string, InteriorPropSpec>,
  props: readonly InteriorPropSpec[],
  room: StructureRoomMeta,
  dna: StyleDna,
  seed: number,
): readonly InteriorStorySpec[] =>
  stories.map((s) => lowerSingleStory(s, props, propsById, room, dna, seed));

type PropOrigin = LoweredInteriorProp['origin'];

const claimPropId = (
  owners: Map<string, PropOrigin>,
  id: string,
  origin: PropOrigin,
  roomId: string,
): void => {
  const prior = owners.get(id);
  if (prior) {
    const first = prior.source;
    const second = origin.source;
    const source =
      first &&
      second &&
      first.file === second.file &&
      first.span.start.offset > second.span.start.offset
        ? first
        : (second ?? first);
    throw new StructureInputError({
      code: 'structure.duplicate-interior-prop-id',
      file: source?.file ?? '<structure>',
      span: source?.span,
      pointer: `room ${JSON.stringify(roomId)}.interior`,
      expected: 'unique interior prop ID',
      actual: `duplicate ${JSON.stringify(id)}`,
    });
  }
  owners.set(id, origin);
};

const indexRoomProps = (
  lowered: readonly LoweredInteriorProp[],
  roomId: string,
): ReadonlyMap<string, InteriorPropSpec> => {
  const owners = new Map<string, PropOrigin>();
  const expandedDirectives = new Set<PropOrigin>();
  const props = new Map<string, InteriorPropSpec>();
  for (const { origin, ...prop } of lowered) {
    // A composite directive owns its own ID and each generated member ID.
    if (origin.id !== prop.id && !expandedDirectives.has(origin)) {
      claimPropId(owners, origin.id, origin, roomId);
      expandedDirectives.add(origin);
    }
    claimPropId(owners, prop.id, origin, roomId);
    props.set(prop.id, prop);
  }
  return props;
};

const maybePushDefaultTruss = (
  architecture: InteriorArchitectureSpec,
  volumes: InteriorVolumeSpec[],
  room: StructureRoomMeta,
  arch: StyleDna['arch'],
): void => {
  if (architecture.ceiling !== 'open_truss' || volumes.some((v) => v.kind === 'open_truss')) return;
  volumes.push({
    kind: 'open_truss',
    id: `${room.name}_truss`,
    style: DEFAULT_TRUSS_BY_ARCH[arch],
    axis: room.to[0] - room.from[0] >= room.to[2] - room.from[2] ? 'x' : 'z',
  });
};

/** Lowers a framed interior op + evaluated room bounds/openings into InteriorRoomInput. */
export const lowerInteriorAstToInput = (
  op: FramedInteriorRoomOp,
  room: StructureRoomMeta,
  roomOpenings: readonly StructureOpeningMeta[],
  seed: number,
  roomStairs: readonly InteriorStairSpan[] = [],
  roomPalette?: InteriorRoomPalette,
): LoweredInteriorContext => {
  const { dna } = op;
  const architecture = lowerArchitecture(dna, op, room, roomPalette);
  const openings = roomOpenings.map(toOpeningSpan);
  const volumes: InteriorVolumeSpec[] = [];
  const loweredProps: LoweredInteriorProp[] = [];
  const storyAsts: InteriorStoryAst[] = [...op.stories];
  for (const v of op.volumes) lowerVolumeAst(v, room, volumes, loweredProps, storyAsts, dna.furn);
  for (const g of op.groups) lowerGroupProps(g, room, volumes, loweredProps, storyAsts, dna.furn);
  for (const p of op.props) {
    if (isCompositeGroupingKind(p.kind)) {
      const exp = expandCompositeGrouping(p, room, p.on ?? 'center', room.from[1] + 1, dna.furn);
      loweredProps.push(...exp.props);
      storyAsts.push(...exp.stories);
    } else {
      const conv = convertPropAst(p, room, p.on ?? 'center', room.from[1] + 1);
      if (conv) loweredProps.push(conv);
    }
  }
  const propsById = indexRoomProps(loweredProps, room.name);
  const props = [...propsById.values()];
  maybePushDefaultTruss(architecture, volumes, room, dna.arch);
  return {
    roomInput: {
      room_id: room.name,
      ...(room.program ? { program: room.program } : {}),
      kind: room.kind,
      style_dna: dna,
      architecture,
      ...(roomPalette ? { room_palette: roomPalette } : {}),
      bounds_from: room.from,
      bounds_to: room.to,
      openings,
      volumes,
      ...(roomStairs.length > 0 ? { stairs: roomStairs } : {}),
      props,
      stories: lowerStories(storyAsts, propsById, props, room, dna, seed),
      draperies: op.draperies.flatMap((d) => expandDraperyForRoom(d, room, openings)),
      seed,
    },
    ...(op.lighting?.contact_ao_strength !== undefined
      ? { contactAoStrength: op.lighting.contact_ao_strength }
      : {}),
    sunShaftConfig: extractShaftConfig(op),
  };
};
