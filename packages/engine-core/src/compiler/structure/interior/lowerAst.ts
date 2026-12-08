import type { InteriorRoomOp, InteriorStoryAst } from '../../../project/structure/interiorDef';
import type { StructureOpeningMeta, StructureRoomMeta } from '../contract';
import {
  SUBVOXEL_UNITS_PER_BLOCK,
  parseClosedStyleDna,
  type CeilingStyle,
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
import { expandCompositeGrouping, isCompositeGroupingKind } from './groupings';
import { lowerGroupProps, lowerVolumeAst } from './lowerItems';
import { convertPropAst, expandDraperyForRoom } from './lowerProps';
import { propSurfaceHeight16 } from './props';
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
  op: InteriorRoomOp,
  room: StructureRoomMeta,
  roomPalette?: InteriorRoomPalette,
): InteriorArchitectureSpec => {
  const a = op.architecture;
  const area = Math.max(1, (room.to[0] - room.from[0] - 1) * (room.to[2] - room.from[2] - 1));
  return resolveInteriorArchitecture(
    dna,
    {
      ...(a?.floor_pattern
        ? {
            floor_pattern: a.floor_pattern as InteriorArchitectureSpec['floor_pattern'],
          }
        : {}),
      ...(a?.baseboard ? { baseboard: a.baseboard as InteriorArchitectureSpec['baseboard'] } : {}),
      ...(a?.wainscot ? { wainscot: a.wainscot as InteriorArchitectureSpec['wainscot'] } : {}),
      ...(a?.molding ? { molding: a.molding as InteriorArchitectureSpec['molding'] } : {}),
      ...(a?.ceiling ? { ceiling: a.ceiling as CeilingStyle } : {}),
      ...(a?.trim_tile ? { trim_tile: a.trim_tile } : {}),
      ...(a?.accent_color ? { accent_color: a.accent_color } : {}),
      ...(a?.strip_light_color ? { strip_light_color: a.strip_light_color } : {}),
    },
    { roomKind: room.kind, roomName: room.name, roomPalette, area },
  );
};

const extractShaftConfig = (op: InteriorRoomOp) => {
  const s = op.sunShaft;
  if (!s) return {};
  return {
    ...(s.enabled !== undefined ? { enabled: s.enabled } : {}),
    ...(s.sun_dir ? { sun_dir: s.sun_dir } : {}),
    ...(s.intensity !== undefined ? { intensity: s.intensity } : {}),
    ...(s.shaft_length_b !== undefined ? { shaft_length_b: s.shaft_length_b } : {}),
  };
};

const storyTargetCenter = (
  target: InteriorPropSpec | undefined,
  room: StructureRoomMeta,
): readonly [number, number] => {
  const u = SUBVOXEL_UNITS_PER_BLOCK;
  if (!target) {
    return [((room.from[0] + room.to[0] + 1) * u) / 2, ((room.from[2] + room.to[2] + 1) * u) / 2];
  }
  const [rawW, rawD] = target.size ?? [1, 1];
  const [wB, dB] =
    target.facing === 'east' || target.facing === 'west' ? [rawD, rawW] : [rawW, rawD];
  return [(target.at[0] + wB * 0.5) * u, (target.at[2] + dB * 0.5) * u];
};

const lowerSingleStory = (
  s: InteriorStoryAst,
  props: readonly InteriorPropSpec[],
  room: StructureRoomMeta,
): InteriorStorySpec => {
  const u = SUBVOXEL_UNITS_PER_BLOCK;
  const target = s.on_target
    ? props.find((p) => p.id === s.on_target || p.kind === s.on_target)
    : props[0];
  const [cx, cz] = storyTargetCenter(target, room);
  const surfaceY = target
    ? target.at[1] * u + propSurfaceHeight16(target.kind, target.mount_on)
    : (room.from[1] + 1) * u + 16;
  return {
    id: s.id,
    kind: s.kind as InteriorStoryKind,
    on_target: target?.id ?? s.on_target ?? 'floor',
    surface_y_16: surfaceY,
    center_xz_16: [cx, cz],
    facing: s.facing ?? target?.facing ?? 'south',
    ...(s.seed !== undefined ? { seed: s.seed } : {}),
  };
};

const lowerStories = (
  stories: readonly InteriorStoryAst[],
  props: readonly InteriorPropSpec[],
  room: StructureRoomMeta,
): readonly InteriorStorySpec[] => stories.map((s) => lowerSingleStory(s, props, room));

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

/** Lowers an ashfox 1 InteriorRoomOp + evaluated room bounds/openings into InteriorRoomInput. */
export const lowerInteriorAstToInput = (
  op: InteriorRoomOp,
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
      stories: lowerStories(storyAsts, props, room),
      draperies: op.draperies.flatMap((d) => expandDraperyForRoom(d, room, openings)),
      seed,
    },
    ...(op.lighting?.contact_ao_strength !== undefined
      ? { contactAoStrength: op.lighting.contact_ao_strength }
      : {}),
    sunShaftConfig: extractShaftConfig(op),
  };
};
