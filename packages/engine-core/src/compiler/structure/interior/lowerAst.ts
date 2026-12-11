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
  type InteriorStoryKind,
  type InteriorStorySpec,
  type InteriorSunShaftConfig,
  type InteriorVolumeSpec,
  type StyleDna,
  type TrussStyle,
} from './contract';
import { parseClosedStyleDna } from './styleDna';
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
  ...(op.glazing?.length ? { glazing: op.glazing } : {}),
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
  room: StructureRoomMeta,
  dna: StyleDna,
  seed: number,
): InteriorStorySpec => {
  const u = SUBVOXEL_UNITS_PER_BLOCK;
  const target = s.on_target
    ? props.find((p) => p.id === s.on_target || p.kind === s.on_target)
    : props[0];
  const targetPose = target ? resolvePropSurfacePose(target, dna, seed) : undefined;
  const center_xz_16: readonly [number, number] = targetPose
    ? [targetPose.pivot_16[0], targetPose.pivot_16[2]]
    : [((room.from[0] + room.to[0] + 1) * u) / 2, ((room.from[2] + room.to[2] + 1) * u) / 2];
  const surface_y_16 = targetPose ? targetPose.surface_y_16 : (room.from[1] + 1) * u + 16;
  return {
    id: s.id,
    kind: s.kind as InteriorStoryKind,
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
  props: readonly InteriorPropSpec[],
  room: StructureRoomMeta,
  dna: StyleDna,
  seed: number,
): readonly InteriorStorySpec[] => stories.map((s) => lowerSingleStory(s, props, room, dna, seed));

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
  const dna = parseClosedStyleDna(op.dna ?? { arch: 'rustic' });
  const architecture = lowerArchitecture(dna, op, room, roomPalette);
  const openings = roomOpenings.map(toOpeningSpan);
  const volumes: InteriorVolumeSpec[] = [];
  const props: InteriorPropSpec[] = [];
  const storyAsts: InteriorStoryAst[] = [...op.stories];
  for (const v of op.volumes) lowerVolumeAst(v, room, volumes, props, storyAsts, dna.furn);
  for (const g of op.groups) lowerGroupProps(g, room, volumes, props, storyAsts, dna.furn);
  for (const p of op.props) {
    if (isCompositeGroupingKind(p.kind)) {
      const exp = expandCompositeGrouping(p, room, p.on ?? 'center', room.from[1] + 1, dna.furn);
      props.push(...exp.props);
      storyAsts.push(...exp.stories);
    } else {
      const conv = convertPropAst(p, room, p.on ?? 'center', room.from[1] + 1);
      if (conv) props.push(conv);
    }
  }
  maybePushDefaultTruss(architecture, volumes, room, dna.arch);
  return {
    roomInput: {
      room_id: room.name,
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
      stories: lowerStories(storyAsts, props, room, dna, seed),
      draperies: op.draperies.flatMap((d) => expandDraperyForRoom(d, room, openings)),
      seed,
    },
    ...(op.lighting?.contact_ao_strength !== undefined
      ? { contactAoStrength: op.lighting.contact_ao_strength }
      : {}),
    sunShaftConfig: extractShaftConfig(op),
  };
};
