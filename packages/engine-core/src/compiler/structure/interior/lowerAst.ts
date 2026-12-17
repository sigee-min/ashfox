import { expandDraperyForRoom, optFields } from './lowerDrapery';
import { resolveMezzanineYOffset } from './zoneMask';
import {
  rectToFootprint,
  resolveMezzanineRect,
  resolvePlatformRect,
  type ZoneFootprint,
} from './shellTypes';
import { resolveAnchor } from './shellTypes';
import { resolvePropSurfacePose } from './placementAssets';
import type { Vec3 } from '../../../model/identity';
import {
  StructureInputError,
  type CardinalFacing,
  type IntVec2,
} from '../../../project/structure/contract';
import type {
  InteriorAnchor,
  InteriorPropAst,
  InteriorRoomOp,
  InteriorStoryAst,
  InteriorSubItemAst,
  InteriorVolumeAst,
} from '../../../project/structure/interiorDef';
import { assertClosedKeys } from '@ashfox/internal-contracts';
import {
  InteriorContractError,
  SUBVOXEL_UNITS_PER_BLOCK,
  type FramedInteriorRoomOp,
  type FramedInteriorVolume,
  type FramedPartitionVolume,
  type FramedPlatformVolume,
  type FramedWallLineAnchor,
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
  type StructureOpeningMeta,
  type StructureRoomMeta,
  type StyleDna,
  type TrussStyle,
} from '../contract';
export { InteriorContractError } from '../contract';
import { resolveInteriorArchitecture } from './shell';
import { OPPOSITE } from '../spatial';
import { type StructureCatalog } from '../tiles';

const lowerNestedItems = (
  items: readonly InteriorSubItemAst[],
  room: StructureRoomMeta,
  on: InteriorAnchor,
  yB: number,
  zoneId: string | undefined,
  volumes: InteriorVolumeSpec[],
  props: LoweredInteriorProp[],
  stories: InteriorStoryAst[],
  zone?: ZoneFootprint,
): void => {
  const fallbackWall = OPPOSITE[ANCHOR_FACING[on]];
  for (const sub of items) {
    if (sub.item === 'alcove') volumes.push(convertAlcoveAst(sub.spec, room, fallbackWall));
    else if (sub.item === 'story') stories.push(sub.spec);
    else props.push(convertPropAst(sub.spec, room, on, yB, zoneId, zone));
  }
};

const lowerPlatformVolume = (
  v: FramedPlatformVolume,
  room: StructureRoomMeta,
  volumes: InteriorVolumeSpec[],
  props: LoweredInteriorProp[],
  stories: InteriorStoryAst[],
): void => {
  const size: IntVec2 = v.size ?? [3, 2];
  const yB = room.from[1] + 1 + v.height_16 / SUBVOXEL_UNITS_PER_BLOCK;
  const volSpec: Extract<InteriorVolumeSpec, { kind: 'platform' | 'sunken' }> = {
    kind: v.kind,
    id: v.id,
    ...(v.on ? { on: v.on } : {}),
    ...(v.from ? { from: v.from } : {}),
    size,
    height_16: v.height_16,
    edge_plan: v.edge_plan,
    ...(v.floor_pattern ? { floor_pattern: v.floor_pattern } : {}),
    ...(v.trim_tile ? { trim_tile: v.trim_tile } : {}),
    ...(v.railStyle ? { railing: v.railStyle } : {}),
  };
  volumes.push(volSpec);
  const zone = rectToFootprint(
    resolvePlatformRect({ bounds_from: room.from, bounds_to: room.to }, volSpec),
  );
  lowerNestedItems(v.nested, room, v.on ?? 'north', yB, v.id, volumes, props, stories, zone);
};

const lowerMezzanineVolume = (
  v: Extract<InteriorVolumeAst, { kind: 'mezzanine' }>,
  room: StructureRoomMeta,
  volumes: InteriorVolumeSpec[],
  props: LoweredInteriorProp[],
  stories: InteriorStoryAst[],
): void => {
  const yOff = resolveMezzanineYOffset(
    { bounds_from: room.from, bounds_to: room.to },
    v.y_offset_b,
  );
  const mezSpec: Extract<InteriorVolumeSpec, { kind: 'mezzanine' }> = {
    kind: 'mezzanine',
    id: v.id,
    on: v.on,
    depth: v.depth,
    y_offset_b: yOff,
    railing: v.railStyle,
    ...(v.stair_at ? { stair_at: v.stair_at } : {}),
    ...(v.support_pillars !== undefined ? { support_pillars: v.support_pillars } : {}),
  };
  volumes.push(mezSpec);
  const zone = rectToFootprint(
    resolveMezzanineRect({ bounds_from: room.from, bounds_to: room.to }, mezSpec),
  );
  lowerNestedItems(
    v.nested,
    room,
    v.on,
    room.from[1] + 1 + yOff,
    v.id,
    volumes,
    props,
    stories,
    zone,
  );
};

const lowerPartitionVolume = (
  v: FramedPartitionVolume,
): Extract<InteriorVolumeSpec, { kind: 'partition' }> => {
  return {
    kind: 'partition',
    id: v.id,
    style: v.style,
    axis: v.axis,
    at_pos: v.at_pos,
    span_from: v.span_from,
    span_to: v.span_to,
    doorway_at: v.doorway_at,
    doorway_width: v.doorway_width,
    ...(v.open_ratio !== undefined ? { open_ratio: v.open_ratio } : {}),
  };
};

const lowerVolumeAst = (
  v: FramedInteriorVolume,
  room: StructureRoomMeta,
  volumes: InteriorVolumeSpec[],
  props: LoweredInteriorProp[],
  stories: InteriorStoryAst[],
): void => {
  if (v.kind === 'platform' || v.kind === 'sunken') {
    lowerPlatformVolume(v, room, volumes, props, stories);
  } else if (v.kind === 'mezzanine') {
    lowerMezzanineVolume(v, room, volumes, props, stories);
  } else if (v.kind === 'open_truss') {
    volumes.push({
      kind: 'open_truss',
      id: v.id,
      style: v.style,
      axis: v.axis,
      ...(v.bay_spacing_b !== undefined ? { bay_spacing_b: v.bay_spacing_b } : {}),
      ...(v.ridge_height_16 !== undefined ? { ridge_height_16: v.ridge_height_16 } : {}),
      ...(v.chord_thickness_16 !== undefined ? { chord_thickness_16: v.chord_thickness_16 } : {}),
    });
  } else if (v.kind === 'alcove') {
    volumes.push(convertAlcoveAst(v, room, 'north'));
  } else if (v.kind === 'partition') {
    volumes.push(lowerPartitionVolume(v));
  }
};

const lowerFramedWallLineAnchor = (
  entry: FramedWallLineAnchor,
  room: StructureRoomMeta,
  volumes: InteriorVolumeSpec[],
  props: LoweredInteriorProp[],
  stories: InteriorStoryAst[],
): void => {
  const fallbackWall = OPPOSITE[ANCHOR_FACING[entry.anchor]];
  for (const sub of entry.items) {
    if (sub.item === 'alcove') volumes.push(convertAlcoveAst(sub.spec, room, fallbackWall));
    else if (sub.item === 'story') stories.push(sub.spec);
    else props.push(sub.spec);
  }
};

/** Implicit facing for an anchored prop or interior group. */
export const ANCHOR_FACING: Readonly<Record<InteriorAnchor, CardinalFacing>> = {
  north: 'south',
  nw: 'south',
  ne: 'south',
  south: 'north',
  sw: 'north',
  se: 'north',
  west: 'east',
  east: 'west',
  center: 'south',
};

const anchorPos = (
  room: Pick<StructureRoomMeta, 'from' | 'to'>,
  on: InteriorAnchor,
  size: IntVec2 = [1, 1],
  yB = room.from[1] + 1,
  zone?: ZoneFootprint,
): Vec3 => {
  const x0 = zone ? zone.x0 : room.from[0] + 1;
  const x1 = zone ? zone.x1 : room.to[0] - 1;
  const z0 = zone ? zone.z0 : room.from[2] + 1;
  const z1 = zone ? zone.z1 : room.to[2] - 1;
  const [x, z] = resolveAnchor(on, x0, x1, z0, z1, size[0], size[1]);
  return [x, yB, z];
};

/** Resolves authored or kind-default XZ dimensions for an interior prop AST. */
export const resolvePropSize = (ast: InteriorPropAst): IntVec2 =>
  ast.size ?? (ast.length ? [ast.length, 1] : [1, 1]);

const facingSize = (size: IntVec2, facing: CardinalFacing): IntVec2 =>
  facing === 'east' || facing === 'west' ? [size[1], size[0]] : size;

export const convertPropAst = (
  ast: InteriorPropAst,
  room: StructureRoomMeta,
  onFallback: InteriorAnchor,
  yB: number,
  zoneId?: string,
  zone?: ZoneFootprint,
  groupId?: string,
): LoweredInteriorProp => {
  const size = resolvePropSize(ast);
  const on = ast.on ?? onFallback;
  const facing = ast.facing ?? ANCHOR_FACING[on];
  const { facing_explicit = ast.facing !== undefined, at_explicit = ast.at !== undefined } = ast;
  const mountOn = ast.mount_on ?? 'floor';
  return {
    id: ast.id,
    origin: ast,

    at: ast.at ?? anchorPos(room, on, facingSize(size, facing), yB, zone),
    size,
    facing,
    facing_explicit,
    at_explicit,
    mount_on: mountOn,
    ...optFields<InteriorPropSpec>([
      ['zone_id', zoneId],
      ['group_id', groupId],
      ['rotation_deg', ast.rotation_deg],

      ['query', ast.query],
      ['scatter', ast.scatter],
      ['model', ast.model],
      ['against', ast.against],
      ['arrangement', ast.arrangement],
    ]),
  };
};

/** Computes local wall_line placement [at, facing, advance] for a prop at cursor. */
export const wallLineStep = (
  pAst: InteriorPropAst,
  room: Pick<StructureRoomMeta, 'from' | 'to'>,
  anchor: InteriorAnchor,
  cursor: number,
  floorY: number,
): {
  readonly at: Vec3;
  readonly facing: CardinalFacing;
  readonly advance: number;
} => {
  const size = resolvePropSize(pAst);
  const facing = pAst.facing ?? ANCHOR_FACING[anchor];
  const [rw, rd] = facingSize(size, facing);
  const alongX = anchor === 'north' || anchor === 'south' || anchor === 'center';
  const span = alongX ? rw : rd;
  const base = anchorPos(room, anchor, [rw, rd], floorY);
  const maxU = (alongX ? room.to[0] : room.to[2]) - span;
  const at: Vec3 = alongX
    ? [Math.min(maxU, room.from[0] + 1 + cursor), floorY, base[2]]
    : [base[0], floorY, Math.min(maxU, room.from[2] + 1 + cursor)];
  return { at, facing, advance: span };
};

export const scopeGroupSubItem = (
  sub: InteriorSubItemAst,
  suffix: string,
  propIds: ReadonlySet<string>,
): InteriorSubItemAst => {
  if (sub.item !== 'story') {
    return sub.item === 'alcove'
      ? { item: 'alcove', spec: { ...sub.spec, id: `${sub.spec.id}${suffix}` } }
      : { item: 'prop', spec: { ...sub.spec, id: `${sub.spec.id}${suffix}` } };
  }
  const onT =
    sub.spec.on_target && propIds.has(sub.spec.on_target)
      ? `${sub.spec.on_target}${suffix}`
      : sub.spec.on_target;
  return {
    item: 'story',
    spec: {
      ...sub.spec,
      id: `${sub.spec.id}${suffix}`,
      ...(onT ? { on_target: onT } : {}),
    },
  };
};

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

const convertAlcoveAst = (
  v: Extract<InteriorVolumeAst, { kind: 'alcove' }>,
  room: StructureRoomMeta,
  fallbackWall: CardinalFacing,
): Extract<InteriorVolumeSpec, { kind: 'alcove' }> => {
  const wall = v.wall ?? fallbackWall;
  const span =
    wall === 'north' || wall === 'south'
      ? room.to[0] - room.from[0] - 1
      : room.to[2] - room.from[2] - 1;
  const width = Math.min(span, v.width_b ?? 2);
  return {
    kind: 'alcove',
    id: v.id,
    alcove_kind: v.alcove_kind,
    wall,
    at_u: v.at_u ?? Math.max(0, Math.floor((span - width) / 2)),
    width_b: width,
    height_b: Math.min(room.to[1] - room.from[1] - 1, v.height_b ?? 3),
    ...(v.depth_16 !== undefined ? { depth_16: v.depth_16 } : {}),
    ...(v.y_offset_16 !== undefined ? { y_offset_16: v.y_offset_16 } : {}),
  };
};
