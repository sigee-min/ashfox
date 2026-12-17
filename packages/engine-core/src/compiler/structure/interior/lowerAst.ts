import { assertClosedKeys } from '@ashfox/internal-contracts';
import type { StructureCatalog } from '../tiles/catalog';
import { StructureInputError } from '../../../project/structure/contract';
import type { InteriorRoomOp, InteriorStoryAst } from '../../../project/structure/interiorDef';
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

export class InteriorContractError extends Error {
  constructor(
    readonly detail: Readonly<{
      pointer: string;
      expected: string;
      actual: string;
    }>,
  ) {
    super(`${detail.pointer}: expected ${detail.expected}; got ${detail.actual}`);
    this.name = 'InteriorContractError';
  }
}

export const resolveStyleDna = (
  catalog: StructureCatalog,
  input: unknown,
  source?: InteriorRoomOp['dnaSource'],
): StyleDna => {
  const fail = (pointer: string, expected: string, actual: unknown): never => {
    const detail = { pointer, expected, actual: String(actual) };
    if (source)
      throw new StructureInputError({ ...source, ...detail, code: 'structure.invalid-style' });
    throw new InteriorContractError(detail);
  };
  if (!input || typeof input !== 'object' || Array.isArray(input))
    return fail('style_dna', 'object', input);
  const rec = input as Record<string, unknown>;
  const keys = ['arch', 'furn', 'mood', 'organic'];
  assertClosedKeys(rec, keys, (key) => fail('style_dna.' + key, keys.join(' | '), key));
  const styleKey = (key: string, value: unknown) => {
    if (typeof value !== 'string' || !catalog.styles.has(value))
      return fail('style_dna.' + key, [...catalog.styles.keys()].join(' | '), value);
    return value;
  };
  const arch = styleKey('arch', rec.arch);
  const furn = styleKey('furn', rec.furn ?? arch);
  const base = catalog.style(arch);
  const mood = rec.mood ?? base.mood;
  if (typeof mood !== 'string' || !catalog.moods.includes(mood))
    return fail('style_dna.mood', catalog.moods.join(' | '), mood);
  const organic = rec.organic ?? base.organic;
  if (typeof organic !== 'number' || !Number.isFinite(organic) || organic < 0 || organic > 1)
    return fail('style_dna.organic', 'number in [0, 1]', organic);
  return { arch, furn, mood, organic };
};
import { lowerFramedWallLineAnchor, lowerVolumeAst } from './lowerItems';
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

const toOpeningSpan = (op: StructureOpeningMeta, idx: number): InteriorOpeningSpan => ({
  id: `${op.room}_${op.wall}_${op.kind}_${idx}`,
  kind: op.kind,
  wall: op.wall,
  from: op.from,
  to: op.to,
  ...(op.hinge ? { hinge: op.hinge } : {}),
  ...(op.stainedGlassColor ? { stained_glass_color: op.stainedGlassColor } : {}),
});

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
): InteriorStorySpec => {
  const u = SUBVOXEL_UNITS_PER_BLOCK;
  const target = s.on_target ? propsById.get(s.on_target) : props[0];
  if (!target && s.on_target && s.on_target !== 'floor')
    throw new StructureInputError({
      code: 'structure.interior-prop-unplaced',
      file: room.name,
      pointer: 'story ' + s.id,
      expected: 'existing supporting surface',
      actual: s.on_target,
    });
  const targetPose = target?.profile ? resolvePropSurfacePose(target) : undefined;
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
): readonly InteriorStorySpec[] => stories.map((s) => lowerSingleStory(s, props, propsById, room));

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

  const props = new Map<string, InteriorPropSpec>();
  for (const { origin, ...prop } of lowered) {
    claimPropId(owners, prop.id, origin, roomId);
    props.set(prop.id, prop);
  }
  return props;
};

const maybePushDefaultTruss = (
  architecture: InteriorArchitectureSpec,
  volumes: InteriorVolumeSpec[],
  room: StructureRoomMeta,
  style: TrussStyle,
): void => {
  if (architecture.ceiling !== 'open_truss' || volumes.some((v) => v.kind === 'open_truss')) return;
  volumes.push({
    kind: 'open_truss',
    id: `${room.name}_truss`,
    style,
    axis: room.to[0] - room.from[0] >= room.to[2] - room.from[2] ? 'x' : 'z',
  });
};

/** Lowers a framed interior op + evaluated room bounds/openings into InteriorRoomInput. */
export const lowerInteriorAstToInput = (
  catalog: StructureCatalog,
  op: FramedInteriorRoomOp,
  room: StructureRoomMeta,
  roomOpenings: readonly StructureOpeningMeta[],
  seed: number,
  roomStairs: readonly InteriorStairSpan[] = [],
  roomPalette?: InteriorRoomPalette,
): LoweredInteriorContext => {
  const { dna } = op;
  const architecture = resolveInteriorArchitecture(
    catalog,
    dna,
    op.architecture,
    room.program?.finish,
  );
  const openings = roomOpenings.map(toOpeningSpan);
  const volumes: InteriorVolumeSpec[] = [];
  const loweredProps: LoweredInteriorProp[] = [];
  const storyAsts: InteriorStoryAst[] = [...op.stories];
  for (const v of op.volumes) lowerVolumeAst(v, room, volumes, loweredProps, storyAsts);
  for (const anchor of op.groups)
    lowerFramedWallLineAnchor(anchor, room, volumes, loweredProps, storyAsts);
  for (const p of op.props) {
    loweredProps.push(convertPropAst(p, room, p.on ?? 'center', room.from[1] + 1));
  }
  const propsById = indexRoomProps(loweredProps, room.name);
  const props = [...propsById.values()];
  maybePushDefaultTruss(architecture, volumes, room, catalog.style(dna.arch).truss);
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
      stories: lowerStories(storyAsts, propsById, props, room),
      draperies: op.draperies.flatMap((d) => expandDraperyForRoom(d, room, openings)),
      seed,
    },
    ...(op.lighting?.contact_ao_strength !== undefined
      ? { contactAoStrength: op.lighting.contact_ao_strength }
      : {}),
    sunShaftConfig: extractShaftConfig(op),
  };
};
