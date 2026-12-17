import { alcoveForms } from '../../../../../library/sdk/language/interior';
import type {
  CompiledAnchor,
  HookAnchorDecl,
  HookNumberUnit,
  HookPropAssignment,
  HooksDocument,
  HookSourceSpan,
  HookSourceUnit,
} from '../../../hooks/contract';
import { emptyHooksDocument } from '../../../hooks/resolve';
import { validateHooksUnit } from '../../../hooks/validate';
import type { Vec3 } from '../../../model/identity';
import { VANILLA_NAMESPACE } from '../../../model/minecraftFormat';
import type { SourcePosition } from '../../../project/source/contract';
import { AIR_STATE, stateLiteral, type BlockState } from '../../../project/structure/block';
import {
  StructureInputError,
  type AcousticSpace,
  type BlockRotation,
  type CardinalFacing,
  type IntVec2,
  type IntVec3,
} from '../../../project/structure/contract';
import { transformFacing } from '../../../project/structure/facings';
import type {
  InteriorAnchor,
  InteriorDraperyAst,
  InteriorGroupAst,
  InteriorPropAst,
  InteriorRoomOp,
  InteriorStoryAst,
  InteriorSubItemAst,
  InteriorVolumeAst,
} from '../../../project/structure/interiorDef';
import { PLEATED_DRAPERY_KINDS } from '../../../project/structure/interiorItems';
import { assertClosedKeys, clamp01, compareText } from '@ashfox/internal-contracts';
import {
  InteriorContractError,
  MIN_VANILLA_HEADROOM_BLOCKS,
  PARTITION_FRAME,
  STATION_HOOK,
  SUBVOXEL_UNITS_PER_BLOCK,
  VANILLA_NBT_DATA_VERSION,
  type AlcoveVolumeSpec,
  type CompiledInteriorRoom,
  type FramedInteriorRoomOp,
  type FramedInteriorVolume,
  type FramedPartitionVolume,
  type FramedPlatformVolume,
  type FramedWallLineAnchor,
  type InteriorArchitectureSpec,
  type InteriorAudioCueKind,
  type InteriorDraperySpec,
  type InteriorDraperyTarget,
  type InteriorOpeningSpan,
  type InteriorPropSpec,
  type InteriorRoomInput,
  type InteriorRoomPalette,
  type InteriorStairSpan,
  type InteriorStorySpec,
  type InteriorSubVoxelIR,
  type InteriorSunShaftConfig,
  type InteriorVolumeSpec,
  type LoweredInteriorProp,
  type MezzanineVolumeSpec,
  type PartitionVolumeSpec,
  type PlatformVolumeSpec,
  type PlayableInteriorHook,
  type PlayableInteriorMeta,
  type RailingStyle,
  type StructureGrid,
  type StructureOpeningMeta,
  type StructureRoomMeta,
  type StructureStairMeta,
  type StyleDna,
  type StyleDnaArch,
  type TrussStyle,
  type VanillaNbtLoweringIR,
} from '../contract';
export { InteriorContractError } from '../contract';
import { evaluateInteriorAudit } from './audit';
import { resolveContactAoStrength, resolveStructuralOccupancy } from './occupancy';
import { placementResolver, resolvePropSurfacePose, solveInteriorLayout } from './place';
import { generateInteriorSunShafts, resolveRoomGlazing, resolveRoutingFacing } from './glazing';
import { buildInteriorShell, resolveAnchor, resolveInteriorArchitecture } from './shell';
import {
  alcoveCarveCells,
  boxYawCosSin,
  buildSculptedVolumes,
  rectToFootprint,
  resolveAlcoveGeometry,
  resolveLocalPartition,
  resolveMezzanineRect,
  resolveMezzanineYOffset,
  resolvePartitionGeometry,
  resolvePartitionSpan,
  resolvePlatformRect,
  rotateBoxCorner,
  WALL_INWARD,
  type AlcoveCarveSpec,
  type ZoneFootprint,
} from './volume';
import { gridOccupancyQuery, type GridOccupancyQuery } from '../meta';
import {
  applyFrame,
  applyLinear,
  failEval,
  IDENTITY_FRAME,
  putVoxel,
  rotatePt,
  transformAnchor,
  type EvalState,
  type FrameTransform,
} from '../opsCore';
import { OPPOSITE, voxelAt } from '../spatial';
import {
  assertCatalogTile,
  defaultBlock,
  describeBlockState,
  packCellKey,
  resolveGridState,
  type BlockCatalog,
  type BlockDescriptor,
  type BlockShapeKind,
  type StructureCatalog,
} from '../tiles';

const isIdentityFrame = (f: FrameTransform): boolean =>
  f.rotate === 0 && !f.mirrorX && f.offset[0] === 0 && f.offset[1] === 0 && f.offset[2] === 0;

const xformAxis = (axis: 'x' | 'z', f: FrameTransform): 'x' | 'z' =>
  f.rotate === 90 || f.rotate === 270 ? (axis === 'x' ? 'z' : 'x') : axis;

const isAxisFlipped = (axis: 'x' | 'z', f: FrameTransform): boolean => {
  const [dx, , dz] = applyLinear(axis === 'x' ? [1, 0, 0] : [0, 0, 1], f);
  return dx + dz < 0;
};

const xformRect = (
  [ox, oz]: readonly [number, number],
  [w, d]: IntVec2,
  f: FrameTransform,
): { readonly from: readonly [number, number]; readonly size: IntVec2 } => {
  const c0 = applyFrame([ox, 0, oz], f);
  const c1 = applyFrame([ox + w - 1, 0, oz + d - 1], f);
  const size: IntVec2 = f.rotate === 90 || f.rotate === 270 ? [d, w] : [w, d];
  return { from: [Math.min(c0[0], c1[0]), Math.min(c0[2], c1[2])], size };
};

const xformPropAt = (
  [x, y, z]: Vec3,
  size: IntVec2,
  facing: CardinalFacing,
  f: FrameTransform,
): Vec3 => {
  const footprint: IntVec2 = facing === 'east' || facing === 'west' ? [size[1], size[0]] : size;
  const { from } = xformRect([x, z], footprint, f);
  return [from[0], y + f.offset[1], from[1]];
};

const xformPropAst = (
  p: InteriorPropAst,
  f: FrameTransform,
  fallbackOn: InteriorAnchor = 'center',
): InteriorPropAst => {
  const effOn = p.on ?? fallbackOn;
  const baseFacing = p.facing ?? ANCHOR_FACING[effOn];
  const rotateYaw = f.rotate !== 0 || f.mirrorX;
  const needsFacing =
    p.facing !== undefined || (rotateYaw && (p.at !== undefined || effOn === 'center'));
  const nextFacing = needsFacing ? transformFacing(baseFacing, f) : undefined;
  const nextAt = p.at ? xformPropAt(p.at, resolvePropSize(p), baseFacing, f) : undefined;
  const facingExplicit = p.facing_explicit ?? p.facing !== undefined;
  return {
    ...p,
    ...(p.on ? { on: transformAnchor(p.on, f) } : {}),
    ...(nextFacing ? { facing: nextFacing } : {}),
    facing_explicit: facingExplicit,
    ...(nextAt ? { at: nextAt } : {}),
    ...(p.rotation_deg !== undefined && f.mirrorX ? { rotation_deg: -p.rotation_deg } : {}),
  };
};

const xformAlcoveAst = (
  v: Extract<InteriorVolumeAst, { kind: 'alcove' }>,
  f: FrameTransform,
  room: StructureRoomMeta,
  fallbackWall?: CardinalFacing,
): Extract<InteriorVolumeAst, { kind: 'alcove' }> => {
  const wall = v.wall ?? fallbackWall ?? 'north';
  const nextWall = transformFacing(wall, f);
  const localAx = wall === 'north' || wall === 'south' ? 'x' : 'z';
  const span =
    (nextWall === 'north' || nextWall === 'south'
      ? room.to[0] - room.from[0]
      : room.to[2] - room.from[2]) - 1;
  const flipped = v.at_u !== undefined && isAxisFlipped(localAx, f);
  const nextAtU = flipped ? Math.max(0, span - v.at_u! - (v.width_b ?? 2)) : v.at_u;
  return {
    ...v,
    ...(v.wall !== undefined || fallbackWall !== undefined ? { wall: nextWall } : {}),
    ...(nextAtU !== undefined ? { at_u: nextAtU } : {}),
  };
};

const xformPartitionAst = (
  ast: Extract<InteriorVolumeAst, { kind: 'partition' }>,
  f: FrameTransform,
  localRoom: Pick<StructureRoomMeta, 'from' | 'to'>,
): FramedPartitionVolume => {
  const v = resolveLocalPartition({ bounds_from: localRoom.from, bounds_to: localRoom.to }, ast);
  const ax = xformAxis(v.axis, f);
  const pt = applyFrame(v.axis === 'x' ? [0, 0, v.at_pos] : [v.at_pos, 0, 0], f);
  const mapU = (u: number): number => {
    const p = applyFrame(v.axis === 'x' ? [u, 0, 0] : [0, 0, u], f);
    return ax === 'x' ? p[0] : p[2];
  };
  const flipped = isAxisFlipped(v.axis, f);
  return {
    ...v,
    [PARTITION_FRAME]: true,
    axis: ax,
    at_pos: ax === 'x' ? pt[2] : pt[0],
    // Reverse endpoints according to orientation, not numeric order: an empty span stays empty.
    span_from: mapU(flipped ? v.span_to : v.span_from),
    span_to: mapU(flipped ? v.span_from : v.span_to),
    doorway_at: mapU(v.doorway_at + (flipped ? Math.max(0, v.doorway_width - 1) : 0)),
  };
};

const xformStory = (story: InteriorStoryAst, f: FrameTransform): InteriorStoryAst =>
  story.facing ? { ...story, facing: transformFacing(story.facing, f) } : story;

type InteriorFixtureAst = Exclude<InteriorSubItemAst, { item: 'prop' }>;

const xformFixture = (
  s: InteriorFixtureAst,
  f: FrameTransform,
  room: StructureRoomMeta,
  fallbackOn: InteriorAnchor | undefined,
): InteriorFixtureAst => {
  if (s.item === 'story') return { item: 'story', spec: xformStory(s.spec, f) };
  const fallbackWall = fallbackOn ? OPPOSITE[ANCHOR_FACING[fallbackOn]] : undefined;
  return { item: 'alcove', spec: xformAlcoveAst(s.spec, f, room, fallbackWall) };
};

const xformSubItem = (
  s: InteriorSubItemAst,
  f: FrameTransform,
  room: StructureRoomMeta,
  fallbackOn: InteriorAnchor = 'center',
): InteriorSubItemAst =>
  s.item === 'prop'
    ? { item: 'prop', spec: xformPropAst(s.spec, f, fallbackOn) }
    : xformFixture(s, f, room, fallbackOn);

const xformZoneVolumeAst = (
  v: Extract<InteriorVolumeAst, { kind: 'platform' | 'sunken' }>,
  f: FrameTransform,
  room: StructureRoomMeta,
): FramedPlatformVolume => {
  const { step_facing, ...zone } = v;
  // South is the local default for both independent edges, not a world-space fallback.
  const localEdges = { step: step_facing ?? 'south', rail: 'south' } as const;
  const edge_plan = {
    step: transformFacing(localEdges.step, f),
    rail: transformFacing(localEdges.rail, f),
  };
  if (isIdentityFrame(f)) return { ...zone, edge_plan };
  const baseSize: IntVec2 = v.size ?? [3, 2];
  const rect = v.from ? xformRect(v.from, baseSize, f) : undefined;
  const swapSize = !rect && (f.rotate === 90 || f.rotate === 270);
  const sizePatch = rect
    ? {
        from: [Math.round(rect.from[0]), Math.round(rect.from[1])] as IntVec2,
        size: rect.size,
      }
    : swapSize
      ? { size: [baseSize[1], baseSize[0]] as IntVec2 }
      : {};
  const fallbackOn = v.on ?? 'north';
  const nextOn = v.on || !v.from ? transformAnchor(fallbackOn, f) : undefined;
  return {
    ...zone,
    ...(nextOn ? { on: nextOn } : {}),
    ...sizePatch,
    edge_plan,
    nested: v.nested.map((n) => xformSubItem(n, f, room, fallbackOn)),
  };
};

const isZoneVolumeAst = (
  v: InteriorVolumeAst,
): v is Extract<InteriorVolumeAst, { kind: 'platform' | 'sunken' }> =>
  v.kind === 'platform' || v.kind === 'sunken';

const xformVolumeAst = (
  v: InteriorVolumeAst,
  f: FrameTransform,
  room: StructureRoomMeta,
  localRoom: Pick<StructureRoomMeta, 'from' | 'to'>,
): FramedInteriorVolume => {
  if (isZoneVolumeAst(v)) return xformZoneVolumeAst(v, f, room);
  if (v.kind === 'partition') return xformPartitionAst(v, f, localRoom);
  if (isIdentityFrame(f)) return v;
  if (v.kind === 'open_truss') return { ...v, axis: xformAxis(v.axis, f) };
  if (v.kind === 'alcove') return xformAlcoveAst(v, f, room, 'north');
  const st = v.stair_at ? applyFrame([v.stair_at[0], 0, v.stair_at[1]], f) : undefined;
  return {
    ...v,
    on: transformFacing(v.on, f),
    ...(st ? { stair_at: [st[0], st[2]] as IntVec2 } : {}),
    nested: v.nested.map((n) => xformSubItem(n, f, room, v.on)),
  };
};

const xform16 = (p: readonly [number, number, number], f: FrameTransform) => {
  const u = SUBVOXEL_UNITS_PER_BLOCK;
  const lp = applyLinear([p[0] / u, p[1] / u, p[2] / u], f);
  return [(lp[0] + f.offset[0]) * u, (lp[1] + f.offset[1]) * u, (lp[2] + f.offset[2]) * u] as const;
};

const xformCell16 = (p: readonly [number, number, number], f: FrameTransform) => {
  const u = SUBVOXEL_UNITS_PER_BLOCK;
  const half = u / 2;
  const [lx, ly, lz] = applyLinear([p[0] - half, p[1] - half, p[2] - half], f);
  return [
    lx + f.offset[0] * u + half,
    ly + f.offset[1] * u + half,
    lz + f.offset[2] * u + half,
  ] as const;
};

const resolveLocalDraperySpan = (
  d: InteriorDraperyAst,
  localRoom: Pick<StructureRoomMeta, 'from' | 'to'>,
) => {
  if (d.from_16 && d.to_16) {
    return {
      from_16: d.from_16,
      to_16: d.to_16,
      sagPatch: {},
      xformPoint: xform16,
    };
  }
  const implicit = resolveImplicitCeilingSpan(localRoom);
  return {
    from_16: implicit.from_16,
    to_16: implicit.to_16,
    sagPatch: d.sag_16 === undefined ? { sag_16: implicit.sag_16 } : {},
    xformPoint: xformCell16,
  };
};

const xformDraperyFacing = (
  d: InteriorDraperyAst,
  localFrom: readonly [number, number, number],
  localTo: readonly [number, number, number],
  f: FrameTransform,
): CardinalFacing | undefined => {
  // Resolve before transforming endpoints: a reflection reverses handedness, so
  // re-inferring a normal from the world span would put a companion on the wrong side.
  const localFacing =
    d.kind === 'cables' || d.kind === 'pipes'
      ? resolveRoutingFacing(localFrom, localTo, d.facing)
      : d.facing;
  return localFacing ? transformFacing(localFacing, f) : undefined;
};

const xformDraperyAst = (
  d: InteriorDraperyAst,
  f: FrameTransform,
  localRoom: Pick<StructureRoomMeta, 'from' | 'to'>,
): InteriorDraperyAst => {
  const hasExplicit = Boolean(d.from_16 && d.to_16);
  if (!hasExplicit && (d.on_target === 'windows' || d.on_target === 'doors')) {
    return d.facing ? { ...d, facing: transformFacing(d.facing, f) } : d;
  }
  const { from_16, to_16, sagPatch, xformPoint } = resolveLocalDraperySpan(d, localRoom);
  const facing = xformDraperyFacing(d, from_16, to_16, f);
  return {
    ...d,
    ...(facing ? { facing } : {}),
    from_16: xformPoint(from_16, f),
    to_16: xformPoint(to_16, f),
    ...sagPatch,
  };
};

const unframePt = ([wx, wy, wz]: IntVec3, f: FrameTransform): IntVec3 => {
  const [dx, dy, dz] = [wx - f.offset[0], wy - f.offset[1], wz - f.offset[2]];
  const invRot = ((360 - f.rotate) % 360) as BlockRotation;
  const [rx, ry, rz] = rotatePt([dx, dy, dz], invRot);
  return [f.mirrorX ? -rx : rx, ry, rz];
};

const unframeRoomBounds = (
  room: StructureRoomMeta,
  f: FrameTransform,
): Pick<StructureRoomMeta, 'from' | 'to'> => {
  const a = unframePt(room.from, f);
  const b = unframePt(room.to, f);
  return {
    from: [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.min(a[2], b[2])],
    to: [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.max(a[2], b[2])],
  };
};

const planWallLineProp = (
  ast: InteriorPropAst,
  room: Pick<StructureRoomMeta, 'from' | 'to'>,
  anchor: InteriorAnchor,
  cursor: number,
): { readonly ast: InteriorPropAst; readonly advance: number } => {
  if (ast.at) return { ast, advance: 0 };
  const { at, facing, advance } = wallLineStep(ast, room, anchor, cursor, room.from[1] + 1);
  return {
    ast: {
      ...ast,
      at,
      at_explicit: false,
      facing,
      facing_explicit: ast.facing_explicit ?? ast.facing !== undefined,
    },
    advance,
  };
};

type Measure = (ast: InteriorPropAst) => InteriorPropAst;

const frameWallLineAnchor = (
  g: InteriorGroupAst,
  anchor: InteriorAnchor,
  aIdx: number,
  f: FrameTransform,
  room: StructureRoomMeta,
  localRoom: Pick<StructureRoomMeta, 'from' | 'to'>,
  propIds: ReadonlySet<string>,
  measure: Measure,
): FramedWallLineAnchor => {
  const suffix = g.on.length > 1 ? `@${anchor}_${aIdx}` : '';
  const groupId = `${g.id}${suffix}`;
  const worldAnchor = transformAnchor(anchor, f);
  let cursor = 0;
  const items: FramedWallLineAnchor['items'][number][] = [];
  for (const rawSub of g.items) {
    const sub = suffix ? scopeGroupSubItem(rawSub, suffix, propIds) : rawSub;
    if (sub.item !== 'prop') {
      items.push(xformFixture(sub, f, room, anchor));
      continue;
    }
    const { ast, advance } = planWallLineProp(measure(sub.spec), localRoom, anchor, cursor);
    cursor += advance;
    const spec = convertPropAst(
      xformPropAst(ast, f, anchor),
      room,
      worldAnchor,
      room.from[1] + 1,
      undefined,
      undefined,
      groupId,
    );
    items.push({ item: 'prop', spec });
  }
  return { anchor: worldAnchor, items };
};

const frameWallLineGroup = (
  g: InteriorGroupAst,
  f: FrameTransform,
  room: StructureRoomMeta,
  localRoom: Pick<StructureRoomMeta, 'from' | 'to'>,
  measure: Measure,
): FramedWallLineAnchor[] => {
  const propIds = new Set(g.items.filter((i) => i.item === 'prop').map((i) => i.spec.id));
  return g.on.map((anchor, aIdx) =>
    frameWallLineAnchor(g, anchor, aIdx, f, room, localRoom, propIds, measure),
  );
};

/** Transforms a deferred InteriorRoomOp by its owning prefab placement frame. */
const transformInteriorOpByFrame = (
  catalog: StructureCatalog,
  op: InteriorRoomOp,
  f: FrameTransform,
  room: StructureRoomMeta,
  measure: Measure = (ast) => ast,
): FramedInteriorRoomOp => {
  const { op: _kind, dna: authoredDna, dnaSource, ...roomOp } = op;
  const dna = resolveStyleDna(catalog, authoredDna ?? { arch: catalog.defaultInterior }, dnaSource);
  const identity = isIdentityFrame(f);
  const localRoom = identity ? room : unframeRoomBounds(room, f);
  const volumes = op.volumes.map((v) => xformVolumeAst(v, f, room, localRoom));
  const groups = op.groups.flatMap((g) => frameWallLineGroup(g, f, room, localRoom, measure));
  if (identity) return { ...roomOp, dna, volumes, groups };
  const sun = op.sunShaft;
  const sunDir = sun?.sun_dir
    ? (() => {
        const [lx, , lz] = applyLinear([sun.sun_dir[0], 0, sun.sun_dir[2]], f);
        return [lx, sun.sun_dir[1], lz] as const;
      })()
    : undefined;
  return {
    ...roomOp,
    dna,
    volumes,
    groups,
    props: op.props.map((p) => xformPropAst(p, f)),
    draperies: op.draperies.map((d) => xformDraperyAst(d, f, localRoom)),
    stories: op.stories.map((s) => xformStory(s, f)),
    ...(sun ? { sunShaft: { ...sun, ...(sunDir ? { sun_dir: sunDir } : {}) } } : {}),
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
const ANCHOR_FACING: Readonly<Record<InteriorAnchor, CardinalFacing>> = {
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

const optFields = <T extends object>(entries: readonly [string, unknown][]): Partial<T> => {
  const out: Record<string, unknown> = {};
  for (const [k, v] of entries) {
    if (v !== undefined) out[k] = v;
  }
  return out as Partial<T>;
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
const resolvePropSize = (ast: InteriorPropAst): IntVec2 =>
  ast.size ?? (ast.length ? [ast.length, 1] : [1, 1]);

const facingSize = (size: IntVec2, facing: CardinalFacing): IntVec2 =>
  facing === 'east' || facing === 'west' ? [size[1], size[0]] : size;

const convertPropAst = (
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
const wallLineStep = (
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

const scopeGroupSubItem = (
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

const OPENING_INWARD: Readonly<Record<CardinalFacing, IntVec2>> = {
  north: [0, 1],
  south: [0, -1],
  west: [1, 0],
  east: [-1, 0],
};

const expandOpeningDrapery = (
  d: InteriorDraperyAst,
  openings: readonly InteriorOpeningSpan[],
): readonly InteriorDraperySpec[] => {
  const u = SUBVOXEL_UNITS_PER_BLOCK;
  const wantWindow = d.on_target === 'windows';
  const matches = openings.filter((o) =>
    wantWindow
      ? o.kind === 'window' || o.kind === 'bay_window'
      : o.kind === 'door' || o.kind === 'arch',
  );
  return matches.map((op, i) => {
    const [dx, dz] = OPENING_INWARD[op.wall];
    const [offX, offZ] = [dx * 9.5, dz * 9.5];
    return {
      id: `${d.id}_${i}`,
      kind: d.kind,
      on_target: d.on_target as InteriorDraperyTarget,
      from_16: [op.from[0] * u + offX, (op.to[1] + 1) * u, op.from[2] * u + offZ],
      to_16: [(op.to[0] + 1) * u + offX, op.from[1] * u, (op.to[2] + 1) * u + offZ],
      facing: op.wall,
      sag_16: d.sag_16 ?? 4,
      ...(PLEATED_DRAPERY_KINDS.has(d.kind) && d.pleats !== undefined ? { pleats: d.pleats } : {}),
      tieback: d.tieback ?? d.kind === 'curtains',
      ...(d.split_panels !== undefined ? { split_panels: d.split_panels } : {}),
      ...(d.color ? { color: d.color } : {}),
      ...(d.tile_id ? { tile_id: d.tile_id } : {}),
    };
  });
};

const buildDraperyOpt = (d: InteriorDraperyAst): Partial<InteriorDraperySpec> =>
  optFields<InteriorDraperySpec>([
    ['facing', d.facing],
    ['pleats', PLEATED_DRAPERY_KINDS.has(d.kind) ? d.pleats : undefined],
    ['tieback', d.tieback],
    ['split_panels', d.split_panels],
    ['color', d.color],
    ['tile_id', d.tile_id],
  ]);

const resolveImplicitCeilingSpan = (
  room: Pick<StructureRoomMeta, 'from' | 'to'>,
): {
  readonly from_16: readonly [number, number, number];
  readonly to_16: readonly [number, number, number];
  readonly sag_16: number;
} => {
  const u = SUBVOXEL_UNITS_PER_BLOCK;
  const cy16 = room.to[1] * u - 4;
  const midZ16 = ((room.from[2] + room.to[2] + 1) * u) / 2;
  return {
    from_16: [(room.from[0] + 1) * u + 8, cy16, midZ16],
    to_16: [room.to[0] * u - 8, cy16, midZ16],
    sag_16: 6,
  };
};

const expandDraperyForRoom = (
  d: InteriorDraperyAst,
  room: StructureRoomMeta,
  openings: readonly InteriorOpeningSpan[],
): readonly InteriorDraperySpec[] => {
  const opt = buildDraperyOpt(d);
  if (d.from_16 && d.to_16) {
    return [
      {
        id: d.id,
        kind: d.kind,
        on_target: d.on_target as InteriorDraperyTarget,
        from_16: d.from_16,
        to_16: d.to_16,
        sag_16: d.sag_16 ?? 4,
        ...opt,
      },
    ];
  }
  if (d.on_target === 'windows' || d.on_target === 'doors')
    return expandOpeningDrapery(d, openings);
  const span = resolveImplicitCeilingSpan(room);
  return [
    {
      id: d.id,
      kind: d.kind,
      on_target: d.on_target as InteriorDraperyTarget,
      from_16: span.from_16,
      to_16: span.to_16,
      sag_16: d.sag_16 ?? span.sag_16,
      ...opt,
    },
  ];
};

const resolveStyleDna = (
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
const lowerInteriorAstToInput = (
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

interface ArchVanillaPalette {
  readonly rail: BlockState;
  readonly floor: BlockState;
  readonly wall: BlockState;
  readonly trim: BlockState;
  readonly slab: BlockState;
  readonly door: BlockState;
  readonly light: BlockState;
}

interface LowerCtx {
  readonly blocks: BlockCatalog;
  readonly describe: (s: BlockState) => BlockDescriptor;
  readonly w: number;
  readonly h: number;
  readonly d: number;
  readonly off: IntVec3;
  readonly cells: BlockState[];
  readonly protectedClear: Uint8Array;
  readonly pal: ArchVanillaPalette;
  readonly room: InteriorRoomInput;
}

const interiorPalette = (blocks: BlockCatalog, arch: StyleDnaArch): ArchVanillaPalette => {
  const role = (name: string) => defaultBlock(blocks, arch + '_' + name);
  const trim = role('trim');
  const light = role('light');
  return {
    rail: role('rail'),
    floor: role('floor'),
    wall: role('wall'),
    door: role('door'),
    trim: blocks.get(trim.block)?.value.pillar ? { ...trim, axis: 'y' } : trim,
    slab: { ...role('slab'), properties: { type: 'bottom' } },
    light:
      blocks.get(light.block)?.value.alternate === 'hanging'
        ? { ...light, properties: { hanging: 'true' } }
        : light,
  };
};

const INWARD: Readonly<Record<CardinalFacing, readonly [number, number]>> = {
  north: [0, 1],
  south: [0, -1],
  west: [1, 0],
  east: [-1, 0],
};

const railStateFor = (c: LowerCtx, style: RailingStyle): BlockState => {
  if (style === 'iron' || style === 'cable') return defaultBlock(c.blocks, 'metal_rail');
  if (style === 'glass') return defaultBlock(c.blocks, 'glazing');
  if (style === 'shoji') return defaultBlock(c.blocks, 'screen_rail');
  return c.pal.rail;
};

const alcoveBaseState = (
  c: LowerCtx,
  kind: AlcoveVolumeSpec['alcove_kind'],
  dy: number,
): BlockState => {
  if (dy !== 0) return AIR_STATE;
  return kind === alcoveForms.firebox
    ? defaultBlock(c.blocks, 'alcove_fire')
    : kind === 'cryo_pod'
      ? defaultBlock(c.blocks, 'alcove_light')
      : AIR_STATE;
};

const partitionBlockState = (
  c: LowerCtx,
  style: PartitionVolumeSpec['style'],
  palEntry: ArchVanillaPalette,
): BlockState =>
  style === 'colonnade'
    ? palEntry.trim
    : style === 'glass_wall'
      ? defaultBlock(c.blocks, 'glazing')
      : defaultBlock(c.blocks, 'wood_rail');

const isPassableVanillaState = (c: LowerCtx, s: BlockState) => c.describe(s).passable;

const WALL_MOUNT_SHAPES = new Set<BlockShapeKind>(['trapdoor', 'pane', 'fence', 'slab']);

const isWallMountableState = (c: LowerCtx, s: BlockState) => {
  const desc = c.describe(s);
  return desc.hanging || desc.emissive === 'torch' || WALL_MOUNT_SHAPES.has(desc.shape);
};

const isHangingState = (c: LowerCtx, state: BlockState) =>
  state.properties?.hanging === 'true' || c.describe(state).shape === 'post';

const idxOf = (c: LowerCtx, lx: number, ly: number, lz: number): number =>
  (ly * c.d + lz) * c.w + lx;

const inBounds = (c: LowerCtx, lx: number, ly: number, lz: number): boolean =>
  lx >= 0 && lx < c.w && ly >= 0 && ly < c.h && lz >= 0 && lz < c.d;

const setCell = (c: LowerCtx, lx: number, ly: number, lz: number, state: BlockState): void => {
  if (!inBounds(c, lx, ly, lz)) return;
  const i = idxOf(c, lx, ly, lz);
  if (c.protectedClear[i] && !isPassableVanillaState(c, state)) return;
  c.cells[i] = state;
};

const fillShellCell = (c: LowerCtx, lx: number, ly: number, lz: number): void => {
  const perim = lx === 0 || lx === c.w - 1 || lz === 0 || lz === c.d - 1;
  const corner = (lx === 0 || lx === c.w - 1) && (lz === 0 || lz === c.d - 1);
  if (ly === 0) c.cells[idxOf(c, lx, ly, lz)] = corner ? c.pal.trim : c.pal.floor;
  else if (ly === c.h - 1)
    c.cells[idxOf(c, lx, ly, lz)] = c.room.kind === 'courtyard' ? AIR_STATE : c.pal.trim;
  else if (perim) c.cells[idxOf(c, lx, ly, lz)] = corner ? c.pal.trim : c.pal.wall;
};

const fillBaseShell = (c: LowerCtx): void => {
  for (let ly = 0; ly < c.h; ly += 1) {
    for (let lz = 0; lz < c.d; lz += 1) {
      for (let lx = 0; lx < c.w; lx += 1) fillShellCell(c, lx, ly, lz);
    }
  }
};

const applyOpeningCell = (
  c: LowerCtx,
  op: InteriorOpeningSpan,
  lx: number,
  ly: number,
  lz: number,
  y0: number,
): void => {
  if (!inBounds(c, lx, ly, lz)) return;
  const idx = idxOf(c, lx, ly, lz);
  if (op.kind === 'window' || op.kind === 'bay_window') {
    c.cells[idx] = defaultBlock(c.blocks, 'glazing');
  } else {
    const isDoor = op.kind === 'door' && ly <= y0 + 1;
    const half = ly === y0 ? 'lower' : 'upper';
    c.cells[idx] = isDoor
      ? {
          ...c.pal.door,
          facing: op.wall,
          properties: { half },
          hinge: op.hinge ?? 'left',
          open: false,
        }
      : AIR_STATE;
    c.protectedClear[idx] = 1;
  }
  const [ix, iz] = INWARD[op.wall];
  if (inBounds(c, lx + ix, ly, lz + iz)) {
    const inIdx = idxOf(c, lx + ix, ly, lz + iz);
    c.protectedClear[inIdx] = 1;
    c.cells[inIdx] = AIR_STATE;
  }
};

const applyOpeningsAndClearance = (c: LowerCtx): void => {
  for (const op of c.room.openings) {
    const [x0, y0, z0] = [op.from[0] - c.off[0], op.from[1] - c.off[1], op.from[2] - c.off[2]];
    const [x1, y1, z1] = [op.to[0] - c.off[0], op.to[1] - c.off[1], op.to[2] - c.off[2]];
    for (let ly = y0; ly <= y1; ly += 1) {
      for (let lz = z0; lz <= z1; lz += 1) {
        for (let lx = x0; lx <= x1; lx += 1) applyOpeningCell(c, op, lx, ly, lz, y0);
      }
    }
  }
};

const hasHorizontalSupport = (c: LowerCtx, lx: number, ly: number, lz: number): boolean => {
  const dirs: readonly [number, number][] = [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ];
  return dirs.some(([dx, dz]) => {
    const nx = lx + dx;
    const nz = lz + dz;
    return inBounds(c, nx, ly, nz) && !isPassableVanillaState(c, c.cells[idxOf(c, nx, ly, nz)]!);
  });
};

const pruneFloatingCell = (c: LowerCtx, lx: number, ly: number, lz: number): boolean => {
  const i = idxOf(c, lx, ly, lz);
  const s = c.cells[i]!;
  if (s === AIR_STATE) return false;
  const below = c.cells[idxOf(c, lx, ly - 1, lz)]!;
  const above = c.cells[idxOf(c, lx, ly + 1, lz)]!;
  const supported =
    below !== AIR_STATE ||
    (isHangingState(c, s) && above !== AIR_STATE) ||
    (isWallMountableState(c, s) && hasHorizontalSupport(c, lx, ly, lz));
  if (supported) return false;
  c.cells[i] = AIR_STATE;
  return true;
};

const runFloatingPrunePass = (c: LowerCtx): boolean => {
  let changed = false;
  for (let ly = 1; ly < c.h - 1; ly += 1) {
    for (let lz = 1; lz < c.d - 1; lz += 1)
      for (let lx = 1; lx < c.w - 1; lx += 1) if (pruneFloatingCell(c, lx, ly, lz)) changed = true;
  }
  return changed;
};

const columnHeadroom = (c: LowerCtx, lx: number, lz: number): number => {
  if (!isPassableVanillaState(c, c.cells[idxOf(c, lx, 1, lz)]!)) return c.h;
  let run = 0;
  for (let ly = 1; ly < c.h && isPassableVanillaState(c, c.cells[idxOf(c, lx, ly, lz)]!); ly += 1)
    run += 1;
  return run;
};

const computeMinHeadroom = (c: LowerCtx): number => {
  let minHead = c.h;
  for (let lz = 1; lz < c.d - 1; lz += 1)
    for (let lx = 1; lx < c.w - 1; lx += 1) minHead = Math.min(minHead, columnHeadroom(c, lx, lz));
  return minHead;
};

const countBlockedProtected = (c: LowerCtx): number => {
  let blocked = 0;
  for (let i = 0; i < c.cells.length; i += 1)
    if (c.protectedClear[i] && !isPassableVanillaState(c, c.cells[i]!)) blocked += 1;
  return blocked;
};

interface Addition {
  readonly pos: IntVec3;
  readonly state: BlockState;
}

/** The shell and air are clearance workspace, not retained interior additions. */
const collectInteriorAdditions = (ctx: LowerCtx): readonly Addition[] => {
  const blocks: Addition[] = [];
  for (let ly = 1; ly < ctx.h - 1; ly += 1)
    for (let lz = 1; lz < ctx.d - 1; lz += 1)
      for (let lx = 1; lx < ctx.w - 1; lx += 1) {
        const state = ctx.cells[idxOf(ctx, lx, ly, lz)]!;
        if (state !== AIR_STATE) blocks.push({ pos: [lx, ly, lz], state });
      }
  return blocks;
};

const applyPlatformVolume = (c: LowerCtx, vol: PlatformVolumeSpec): void => {
  if (vol.kind !== 'sunken' && c.h < MIN_VANILLA_HEADROOM_BLOCKS + 3) return;
  const rect = resolvePlatformRect(c.room, vol);
  const [x0, z0] = [rect.ox - c.off[0], rect.oz - c.off[2]];
  const [x1, z1] = [Math.min(c.w - 2, x0 + rect.w - 1), Math.min(c.d - 2, z0 + rect.d - 1)];
  const ly = vol.kind === 'sunken' ? 0 : 1;
  for (let lz = Math.max(1, z0); lz <= z1; lz += 1) {
    for (let lx = Math.max(1, x0); lx <= x1; lx += 1) setCell(c, lx, ly, lz, c.pal.slab);
  }
};

const spanRange = (
  lo: number,
  hi: number,
  on: CardinalFacing,
  a: CardinalFacing,
  b: CardinalFacing,
  d: number,
): readonly [number, number] =>
  on === b ? [Math.max(lo, hi - d + 1), hi] : on === a ? [lo, Math.min(hi, lo + d - 1)] : [lo, hi];

const applyMezzanineRailing = (
  c: LowerCtx,
  vol: MezzanineVolumeSpec,
  x0: number,
  x1: number,
  z0: number,
  z1: number,
  yDeck: number,
): void => {
  if (vol.railing === 'none') return;
  const rail = railStateFor(c, vol.railing);
  const alongX = vol.on === 'north' || vol.on === 'south';
  const edgeMap: Record<CardinalFacing, number> = {
    north: z1,
    south: z0,
    west: x1,
    east: x0,
  };
  const fixed = edgeMap[vol.on];
  const [u0, u1] = alongX ? [x0, x1] : [z0, z1];
  for (let u = u0; u <= u1; u += 1)
    setCell(c, alongX ? u : fixed, yDeck + 1, alongX ? fixed : u, rail);
};

const applyMezzanineVolume = (c: LowerCtx, vol: MezzanineVolumeSpec): void => {
  const yDeck = vol.y_offset_b !== undefined ? vol.y_offset_b + 1 : Math.floor(c.h * 0.5);
  if (yDeck - 1 < MIN_VANILLA_HEADROOM_BLOCKS || c.h - 2 - yDeck < MIN_VANILLA_HEADROOM_BLOCKS)
    return;
  const [x0, x1] = spanRange(1, c.w - 2, vol.on, 'west', 'east', vol.depth);
  const [z0, z1] = spanRange(1, c.d - 2, vol.on, 'north', 'south', vol.depth);
  for (let lz = z0; lz <= z1; lz += 1) {
    for (let lx = x0; lx <= x1; lx += 1) setCell(c, lx, yDeck, lz, c.pal.slab);
  }
  applyMezzanineRailing(c, vol, x0, x1, z0, z1, yDeck);
  if (vol.support_pillars === false) return;
  for (const px of [x0, x1]) {
    for (const pz of [z0, z1]) {
      for (let ly = 1; ly < yDeck; ly += 1) setCell(c, px, ly, pz, c.pal.trim);
    }
  }
};

const applyAlcoveVolume = (c: LowerCtx, vol: AlcoveVolumeSpec): void => {
  const alongX = vol.wall === 'north' || vol.wall === 'south';
  const wallMap: Record<CardinalFacing, number> = {
    north: 0,
    west: 0,
    south: c.d - 1,
    east: c.w - 1,
  };
  const fixed = wallMap[vol.wall];
  const u0 = 1 + vol.at_u;
  const stateAt = (dy: number) => alcoveBaseState(c, vol.alcove_kind, dy);
  for (let du = 0; du < vol.width_b; du += 1) {
    for (let dy = 0; dy < vol.height_b; dy += 1) {
      const [lx, ly, lz] = alongX ? [u0 + du, 1 + dy, fixed] : [fixed, 1 + dy, u0 + du];
      if (inBounds(c, lx, ly, lz)) c.cells[idxOf(c, lx, ly, lz)] = stateAt(dy);
    }
  }
};

const applyPartitionCol = (
  c: LowerCtx,
  vol: PartitionVolumeSpec,
  lx: number,
  lz: number,
  inDoor: boolean,
  partState: BlockState,
): void => {
  if (inDoor) {
    for (let ly = 1; ly <= Math.min(2, c.h - 2); ly += 1) {
      if (inBounds(c, lx, ly, lz)) c.protectedClear[idxOf(c, lx, ly, lz)] = 1;
    }
    return;
  }
  const maxY = vol.style === 'booth' || vol.style === 'screen' ? 2 : c.h - 2;
  for (let ly = 1; ly <= maxY; ly += 1) setCell(c, lx, ly, lz, partState);
};

const applyPartitionVolume = (c: LowerCtx, vol: PartitionVolumeSpec): void => {
  const span = resolvePartitionSpan(c.room, vol);
  if (!span) return;
  const alongX = vol.axis === 'x';
  const [baseU, baseF] = alongX ? [c.off[0], c.off[2]] : [c.off[2], c.off[0]];
  const fixed = vol.at_pos - baseF;
  const [s0, s1] = [span[0] - baseU, span[1] - baseU];
  const origS0 = vol.span_from - baseU;
  const doorAt = vol.doorway_at - baseU;
  const partState = partitionBlockState(c, vol.style, c.pal);
  for (let u = s0; u <= s1; u += 1) {
    const inDoor = u >= doorAt && u < doorAt + vol.doorway_width;
    if (!inDoor && vol.style === 'colonnade' && (u - origS0) % 2 !== 0) continue;
    applyPartitionCol(c, vol, alongX ? u : fixed, alongX ? fixed : u, inDoor, partState);
  }
};

const lowerCeilingFixture = (c: LowerCtx, lx: number, ly: number, lz: number): void => {
  if (!inBounds(c, lx, ly, lz) || ly < 1 || ly >= c.h - 1) return;
  for (let y = ly; y < c.h - 1; y++) {
    const index = idxOf(c, lx, y, lz);
    if (c.cells[index] !== AIR_STATE || c.protectedClear[index]) return;
  }
  const lightState: BlockState = isHangingState(c, c.pal.light)
    ? c.pal.light
    : { ...defaultBlock(c.blocks, 'pendant_light'), properties: { hanging: 'true' } };
  setCell(c, lx, ly, lz, lightState);
  for (let cy = ly + 1; cy < c.h - 1; cy += 1) {
    setCell(c, lx, cy, lz, { ...defaultBlock(c.blocks, 'suspension'), axis: 'y' });
  }
};

const lowerSubVoxelBoxes = (c: LowerCtx, subVoxelIR: InteriorSubVoxelIR): void => {
  for (const box of subVoxelIR.boxes) {
    if (!box.lightSource || (box.fixture && !['mounted', 'detail', 'story'].includes(box.fixture)))
      continue;
    const lx =
      Math.floor((box.from_16[0] + box.to_16[0]) / (2 * SUBVOXEL_UNITS_PER_BLOCK)) - c.off[0];
    const ly = Math.floor(box.from_16[1] / SUBVOXEL_UNITS_PER_BLOCK) - c.off[1];
    const lz =
      Math.floor((box.from_16[2] + box.to_16[2]) / (2 * SUBVOXEL_UNITS_PER_BLOCK)) - c.off[2];
    if (ly < 1 || ly >= c.h - 1) continue;
    setCell(c, lx, ly, lz, c.pal.light);
  }
};

const applyVolumes = (ctx: LowerCtx, room: InteriorRoomInput): void => {
  for (const vol of room.volumes) {
    if (vol.kind === 'platform' || vol.kind === 'sunken') applyPlatformVolume(ctx, vol);
    else if (vol.kind === 'mezzanine') applyMezzanineVolume(ctx, vol);
    else if (vol.kind === 'alcove') applyAlcoveVolume(ctx, vol);
    else if (vol.kind === 'partition') applyPartitionVolume(ctx, vol);
  }
};

const vanillaLiteral = (state: BlockState) => stateLiteral(state, VANILLA_NAMESPACE);

/** Lower a room to sparse vanilla NBT additions and compact palette/clearance evidence. */
const lowerInteriorToVanillaNbt = (
  { blocks, style }: StructureCatalog,
  room: InteriorRoomInput,
  subVoxelIR?: InteriorSubVoxelIR,
  hangingLights: readonly Vec3[] = [],
): VanillaNbtLoweringIR => {
  const [w, h, d] = [
    Math.max(3, room.bounds_to[0] - room.bounds_from[0] + 1),
    Math.max(4, room.bounds_to[1] - room.bounds_from[1] + 1),
    Math.max(3, room.bounds_to[2] - room.bounds_from[2] + 1),
  ];
  const cache = new Map<BlockState, BlockDescriptor>();
  const ctx: LowerCtx = {
    blocks,
    describe: (s) => {
      let hit = cache.get(s);
      if (!hit) {
        hit = resolveGridState(blocks, s).descriptor;
        cache.set(s, hit);
      }
      return hit;
    },
    w,
    h,
    d,
    off: room.bounds_from,
    cells: new Array<BlockState>(w * h * d).fill(AIR_STATE),
    protectedClear: new Uint8Array(w * h * d),
    pal: interiorPalette(blocks, style(room.style_dna.arch).block_palette ?? room.style_dna.arch),
    room,
  };
  fillBaseShell(ctx);
  applyOpeningsAndClearance(ctx);
  applyVolumes(ctx, room);
  if (subVoxelIR) lowerSubVoxelBoxes(ctx, subVoxelIR);
  for (const [x, y, z] of hangingLights) {
    lowerCeilingFixture(
      ctx,
      Math.floor(x) - ctx.off[0],
      Math.floor(y) - ctx.off[1],
      Math.floor(z) - ctx.off[2],
    );
  }
  while (runFloatingPrunePass(ctx)) continue;
  const min_headroom_b = computeMinHeadroom(ctx);
  const blocked_opening_count = countBlockedProtected(ctx);
  const palette = new Set([...new Set(ctx.cells)].map(vanillaLiteral));
  const air = vanillaLiteral(AIR_STATE);
  palette.delete(air);
  return {
    data_version: VANILLA_NBT_DATA_VERSION,
    size: [w, h, d],
    palette: [air, ...[...palette].sort(compareText)],
    blocks: collectInteriorAdditions(ctx).map(({ pos, state }) => ({
      pos,
      state: vanillaLiteral(state),
    })),
    clearance: {
      min_headroom_b,
      blocked_opening_count,
      passed: min_headroom_b >= MIN_VANILLA_HEADROOM_BLOCKS && blocked_opening_count === 0,
    },
  };
};

const U = SUBVOXEL_UNITS_PER_BLOCK;

const AUDIO_SPEC: Readonly<Record<string, readonly [InteriorAudioCueKind, number, number]>> = {
  [alcoveForms.firebox]: ['hearth_crackle', 8, -8],
  tokonoma: ['chime', 8, -12],
  [alcoveForms.votive]: ['chime', 8, -12],
  cryo_pod: ['tech_hum', 6, -11],
};

const doorPivotFor = (op: InteriorOpeningSpan): Vec3 => {
  const left = op.hinge !== 'right';
  return op.wall === 'north' || op.wall === 'south'
    ? [left ? op.from[0] : op.to[0] + 1, op.from[1], (op.from[2] + op.to[2] + 1) * 0.5]
    : [(op.from[0] + op.to[0] + 1) * 0.5, op.from[1], left ? op.from[2] : op.to[2] + 1];
};

const emitRoomOpeningsAndAudio = (
  catalog: StructureCatalog,
  room: InteriorRoomInput,
  hooks: PlayableInteriorHook[],
): void => {
  const doorKind = catalog.style(room.style_dna.arch).sliding_doors ? 'slide' : 'hinge';
  for (const op of room.openings) {
    if (op.kind !== 'door') continue;
    hooks.push({
      kind: doorKind,
      id: `${doorKind}_${op.id}`,
      position: [(op.from[0] + op.to[0] + 1) * 0.5, op.from[1], (op.from[2] + op.to[2] + 1) * 0.5],
      facing: op.wall,
      pivot: doorPivotFor(op),
      travel: doorKind === 'slide' ? 1 : 90,
      target_id: op.id,
    });
  }
  for (const vol of room.volumes) {
    if (vol.kind !== 'partition') continue;
    const doorway = resolvePartitionGeometry(room, vol)?.doorway;
    if (!doorway?.slide) continue;
    const [x0, y0, z0, x1, , z1] = doorway.slide.leafAt(doorway.from);
    const pos: Vec3 = [(x0 + x1) / (2 * U), y0 / U, (z0 + z1) / (2 * U)];
    hooks.push({
      kind: 'slide',
      id: `slide_${vol.id}`,
      position: pos,
      facing: vol.axis === 'x' ? 'north' : 'west',
      pivot: pos,
      travel: doorway.slide.travel,
      target_id: vol.id,
    });
  }
};

const emitLightsAndAudio = (
  catalog: StructureCatalog,
  room: InteriorRoomInput,
  ir: InteriorSubVoxelIR,
  hooks: PlayableInteriorHook[],
): void => {
  const seen = new Set<string>();
  for (const box of ir.boxes) {
    if (box.layer !== 'emissive' || seen.has(box.id)) continue;
    seen.add(box.id);
    const [cos, sin] = boxYawCosSin(box.rotation_y_deg);
    const [x, y, z] = rotateBoxCorner(
      (box.from_16[0] + box.to_16[0]) / 2,
      (box.from_16[1] + box.to_16[1]) / 2,
      (box.from_16[2] + box.to_16[2]) / 2,
      box.pivot_16,
      cos,
      sin,
    );
    hooks.push({
      kind: 'toggle_light',
      id: `toggle_${box.id}`,
      position: [x / U, y / U, z / U],
      color: box.color_tint ?? '#ffd080',
      default_on: true,
      light_id: `${room.room_id}:${box.id}`,
    });
  }
  const center: Vec3 = [
    (room.bounds_from[0] + room.bounds_to[0] + 1) * 0.5,
    room.bounds_from[1] + 1,
    (room.bounds_from[2] + room.bounds_to[2] + 1) * 0.5,
  ];
  for (const vol of room.volumes) {
    const spec = vol.kind === 'alcove' ? AUDIO_SPEC[vol.alcove_kind] : undefined;
    if (spec)
      hooks.push({
        kind: 'audio_emitter',
        id: `audio_${vol.id}`,
        cue_kind: spec[0],
        sound_id: `ambient/${spec[0]}`,
        position: center,
        radius: spec[1],
        gain_db: spec[2],
      });
  }
  for (const s of room.stories ?? []) {
    const sp = catalog.vignette(s.kind, room.room_id).audio;
    if (sp)
      hooks.push({
        kind: 'audio_emitter',
        id: `audio_${s.id}`,
        cue_kind: sp.cue,
        sound_id: `ambient/${sp.cue}`,
        position: [s.center_xz_16[0] / U, s.surface_y_16 / U, s.center_xz_16[1] / U],
        radius: sp.radius,
        gain_db: sp.gain_db,
      });
  }
};

/** Emits playable_meta for a solved room. */

const emitPlayableInteriorMeta = (
  catalog: StructureCatalog,
  room: InteriorRoomInput,
  ir: InteriorSubVoxelIR,
  layoutHooks: readonly PlayableInteriorHook[],
  acousticSpace: AcousticSpace,
): PlayableInteriorMeta => {
  const hooks: PlayableInteriorHook[] = [];
  emitRoomOpeningsAndAudio(catalog, room, hooks);
  hooks.push(...layoutHooks);
  emitLightsAndAudio(catalog, room, ir, hooks);
  const w = Math.max(1, room.bounds_to[0] - room.bounds_from[0] + 1);
  const d = Math.max(1, room.bounds_to[2] - room.bounds_from[2] + 1);
  const uniqueXz = new Set(ir.clear_path_cells.map((c) => packCellKey(c[0], c[2])));
  return {
    schema_version: 1,
    room_id: room.room_id,
    acoustic_space: acousticSpace,
    hooks,
    clear_path_cells: ir.clear_path_cells,
    walkable_ratio: clamp01(uniqueXz.size / Math.max(1, w * d)),
  };
};

const GENERATED_POS: SourcePosition = Object.freeze({ offset: 0, line: 1, column: 1 });

const generatedSpan = (gridId: string): HookSourceSpan =>
  Object.freeze({ file: `interior:${gridId}`, start: GENERATED_POS, end: GENERATED_POS });

const strProp = (name: string, value: string, span: HookSourceSpan): HookPropAssignment =>
  Object.freeze({ name, value: Object.freeze({ kind: 'string', value, span }), span });

const refProp = (name: string, value: string, span: HookSourceSpan): HookPropAssignment =>
  Object.freeze({ name, value: Object.freeze({ kind: 'ref', value, span }), span });

const numProp = (
  name: string,
  value: number,
  unit: HookNumberUnit,
  span: HookSourceSpan,
): HookPropAssignment =>
  Object.freeze({ name, value: Object.freeze({ kind: 'number', value, unit, span }), span });

const boolProp = (name: string, value: boolean, span: HookSourceSpan): HookPropAssignment =>
  Object.freeze({ name, value: Object.freeze({ kind: 'bool', value, span }), span });

const vec3Prop = (
  name: string,
  value: Vec3,
  unit: HookNumberUnit,
  span: HookSourceSpan,
): HookPropAssignment =>
  Object.freeze({ name, value: Object.freeze({ kind: 'vec3', value, unit, span }), span });

const nextUniqueAnchorId = (seen: Set<string>, rawId: string, roomId: string): string => {
  if (!seen.has(rawId)) {
    seen.add(rawId);
    return rawId;
  }
  const scoped = `${roomId}.${rawId}`;
  if (!seen.has(scoped)) {
    seen.add(scoped);
    return scoped;
  }
  let idx = 2;
  while (seen.has(`${scoped}_${idx}`)) idx += 1;
  const deduped = `${scoped}_${idx}`;
  seen.add(deduped);
  return deduped;
};

type DoorMotionHook = Extract<PlayableInteriorHook, { readonly kind: 'hinge' | 'slide' }>;

const hingeSideFor = (hook: DoorMotionHook): 'left' | 'right' => {
  const axis = hook.facing === 'north' || hook.facing === 'south' ? 0 : 2;
  return hook.pivot[axis] > hook.position[axis] ? 'right' : 'left';
};

const pivotOffsetFor = (hook: DoorMotionHook): Vec3 =>
  Object.freeze([
    hook.pivot[0] - hook.position[0],
    hook.pivot[1] - hook.position[1],
    hook.pivot[2] - hook.position[2],
  ]);

const doorMotionSchemaAndProps = (
  hook: DoorMotionHook,
  span: HookSourceSpan,
): { readonly schema: string; readonly props: readonly HookPropAssignment[] } =>
  hook.kind === 'hinge'
    ? {
        schema: 'std.door_hinge',
        props: [
          refProp('side', hingeSideFor(hook), span),
          numProp('swing_deg', hook.travel, 'degree', span),
          vec3Prop('pivot_offset', pivotOffsetFor(hook), 'block', span),
          boolProp('locked', false, span),
          strProp('target_id', hook.target_id, span),
        ],
      }
    : {
        schema: 'std.door_slide',
        props: [
          numProp('travel', hook.travel, 'block', span),
          boolProp('locked', false, span),
          strProp('target_id', hook.target_id, span),
        ],
      };

const schemaAndPropsForHook = (
  hook: PlayableInteriorHook,
  span: HookSourceSpan,
): { readonly schema: string; readonly props: readonly HookPropAssignment[] } => {
  switch (hook.kind) {
    case 'sit':
      return {
        schema: 'std.sit',
        props: [
          refProp('pose', 'chair', span),
          numProp('height_offset', hook.seat_height_16 / SUBVOXEL_UNITS_PER_BLOCK, 'plain', span),
          boolProp('allow_player', true, span),
          strProp('prop_id', hook.prop_id, span),
        ],
      };
    case 'hinge':
    case 'slide':
      return doorMotionSchemaAndProps(hook, span);
    case 'toggle_light':
      return {
        schema: 'std.toggle_light',
        props: [
          strProp('color', hook.color, span),
          boolProp('default_on', hook.default_on, span),
          strProp('light_id', hook.light_id, span),
        ],
      };
    case STATION_HOOK:
      return {
        schema: 'std.station',
        props: [strProp('station_kind', hook.station_kind, span)],
      };
    case 'audio_emitter':
      return {
        schema: 'std.sfx',
        props: [
          strProp('sound', hook.sound_id, span),
          strProp('cue_kind', hook.cue_kind, span),
          numProp('radius', hook.radius, 'plain', span),
          numProp('gain_db', hook.gain_db, 'db', span),
          boolProp('loop', true, span),
        ],
      };
  }
};

const toInteriorAnchorDecl = (
  hook: PlayableInteriorHook,
  roomId: string,
  id: string,
  span: HookSourceSpan,
): HookAnchorDecl => {
  const facing: CardinalFacing = 'facing' in hook ? hook.facing : 'south';
  const { schema, props } = schemaAndPropsForHook(hook, span);
  const at: Vec3 = Object.freeze([hook.position[0], hook.position[1], hook.position[2]]);
  return Object.freeze({
    kind: 'anchor',
    id,
    schema,
    parent: Object.freeze({ kind: 'room', id: roomId }),
    at,
    space: '3d',
    facing,
    props: Object.freeze(props),
    span,
  });
};

const compileInteriorAnchors = (
  gridId: string,
  anchors: readonly HookAnchorDecl[],
  validRoomIds: readonly string[],
): readonly CompiledAnchor[] => {
  const unit: HookSourceUnit = Object.freeze({
    header: 'ashfox 1',
    unitKind: 'structure',
    id: gridId,
    file: `interior:${gridId}`,
    imports: Object.freeze([]),
    schemas: Object.freeze([]),
    anchors: Object.freeze(anchors),
    volumes: Object.freeze([]),
    cues: Object.freeze([]),
    meta: Object.freeze([]),
    zones: Object.freeze([]),
    mcBlocks: Object.freeze([]),
  });
  const validated = validateHooksUnit(unit, { validParentIds: { rooms: validRoomIds } });
  if (!validated.ok) {
    const detail = validated.diagnostics.map((d) => `${d.code}: ${d.message}`).join('; ');
    throw new Error(`Generated interior hooks failed schema validation for "${gridId}": ${detail}`);
  }
  return validated.document.anchors;
};

/** Merges schema-validated interior interaction and spatial audio anchors into the structure HooksDocument. */
export const mergeInteriorHooks = (
  grid: StructureGrid,
  baseHooks: HooksDocument | undefined,
): HooksDocument | undefined => {
  const interiors = grid.interiors;
  if (!interiors || interiors.length === 0) return baseHooks;
  const doc = baseHooks ?? emptyHooksDocument(grid.id);
  const seen = new Set(doc.anchors.map((a) => a.id));
  const span = generatedSpan(grid.id);
  const anchorDecls: HookAnchorDecl[] = [];
  const mounted = interiors.flatMap((room) => room.anchors ?? []);
  const projected = new Set(mounted.map((a) => a.id));
  for (const anchor of mounted) seen.add(anchor.id);
  for (const room of interiors) {
    for (const hook of room.playable_meta.hooks) {
      if (projected.has(hook.id)) continue;
      const id = nextUniqueAnchorId(seen, hook.id, room.room_id);
      anchorDecls.push(toInteriorAnchorDecl(hook, room.room_id, id, span));
    }
  }
  if (!anchorDecls.length && !mounted.length) return baseHooks;
  const validRoomIds = [
    ...new Set([...grid.rooms.map((r) => r.name), ...interiors.map((r) => r.room_id)]),
  ];
  const extraAnchors = compileInteriorAnchors(grid.id, anchorDecls, validRoomIds);
  const merged = [...doc.anchors, ...mounted, ...extraAnchors].sort((a, b) =>
    compareText(a.id, b.id),
  );
  return Object.freeze({
    ...doc,
    anchors: Object.freeze(merged),
  });
};

const toStairEntry = (s: StructureStairMeta) => {
  const cells = [...s.stepCells, ...s.entryCells, ...s.exitCells];
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (const cell of cells) {
    for (const axis of [0, 1, 2] as const) {
      min[axis] = Math.min(min[axis], cell[axis]);
      max[axis] = Math.max(max[axis], cell[axis]);
    }
  }
  const span: InteriorStairSpan = {
    id: s.id,
    style: s.style,
    y_from: s.yFrom,
    y_to: s.yTo,
    facing: s.facing,
    exit_facing: s.exitFacing,
    step_cells: s.stepCells,
    entry_cells: s.entryCells,
    exit_cells: s.exitCells,
    ...(s.railCells?.length ? { rail_cells: s.railCells } : {}),
  };
  return { cells, min, max, span };
};

const indexRoomFixtures = (
  rooms: readonly StructureRoomMeta[],
  openings: readonly StructureOpeningMeta[],
  stairs: readonly StructureStairMeta[],
) => {
  const openingsByRoom = new Map<string, StructureOpeningMeta[]>();
  for (const opening of openings) {
    const owned = openingsByRoom.get(opening.room);
    if (owned) owned.push(opening);
    else openingsByRoom.set(opening.room, [opening]);
  }
  const entries = stairs.map(toStairEntry);
  return new Map(
    rooms.map((room) => [
      room.name,
      {
        room,
        openings: openingsByRoom.get(room.name) ?? [],
        stairs: entries
          .filter(
            ({ cells, min, max }) =>
              max[0] > room.from[0] &&
              min[0] < room.to[0] &&
              max[2] > room.from[2] &&
              min[2] < room.to[2] &&
              max[1] >= room.from[1] &&
              min[1] <= room.to[1] &&
              cells.some(
                ([x, y, z]) =>
                  x > room.from[0] &&
                  x < room.to[0] &&
                  y >= room.from[1] &&
                  y <= room.to[1] &&
                  z > room.from[2] &&
                  z < room.to[2],
              ),
          )
          .map((e) => e.span),
      },
    ]),
  );
};

const hasUpperRoomAt = (
  rooms: readonly StructureRoomMeta[],
  self: StructureRoomMeta,
  x: number,
  y: number,
  z: number,
): boolean =>
  rooms.some(
    (r) =>
      r !== self &&
      x >= r.from[0] &&
      x <= r.to[0] &&
      z >= r.from[2] &&
      z <= r.to[2] &&
      y >= r.from[1] &&
      y <= r.to[1],
  );

const findRoofCoverY = (state: EvalState, x: number, yStart: number, z: number): number => {
  for (let cy = yStart; cy < state.size[1]; cy += 1) {
    if (voxelAt(state, x, cy, z) > 0) return cy;
  }
  return -1;
};

const planTrussCeiling = (
  state: EvalState,
  room: StructureRoomMeta,
  rooms: readonly StructureRoomMeta[],
) => {
  const y = room.to[1];
  const columns: { readonly x: number; readonly z: number; readonly yRoof: number }[] = [];
  for (let z = room.from[2] + 1; z <= room.to[2] - 1; z += 1) {
    for (let x = room.from[0] + 1; x <= room.to[0] - 1; x += 1) {
      if (hasUpperRoomAt(rooms, room, x, y, z)) return null;
      const yRoof = findRoofCoverY(state, x, y + 1, z);
      if (yRoof < 0) return null;
      if (yRoof > y + 1) columns.push({ x, z, yRoof });
    }
  }
  return columns;
};

const isHangingBelow = (state: EvalState, x: number, yBelow: number, z: number): boolean => {
  const below = voxelAt(state, x, yBelow, z);
  if (below <= 0) return false;
  const s = state.states[below]!;
  return (
    s.properties?.hanging === 'true' ||
    describeBlockState(s).shape === 'post' ||
    s.descriptor.hanging
  );
};

const clearTrussColumn = (
  state: EvalState,
  ownerPath: string,
  y: number,
  x: number,
  z: number,
  yRoof: number,
  removed: Map<number, number>,
): void => {
  const value = voxelAt(state, x, y, z);
  if (value <= 0) return;
  if (!isHangingBelow(state, x, y - 1, z)) {
    const [w, , d] = state.size;
    const index = (y * d + z) * w + x;
    if (!state.protectedAir[index] && !state.customTags[index]) removed.set(index, value);
    putVoxel(state, ownerPath, [x, y, z], AIR_STATE, null, true);
    return;
  }
  const suspension = defaultBlock(state.catalog.blocks, 'suspension');
  for (let cy = y; cy < yRoof; cy += 1)
    putVoxel(state, ownerPath, [x, cy, z], suspension, null, true);
};

const clearOpenTrussCeiling = (
  state: EvalState,
  ownerPath: string,
  room: StructureRoomMeta,
  rooms: readonly StructureRoomMeta[],
  input: Pick<InteriorRoomInput, 'architecture' | 'volumes'>,
  removed: Map<number, number>,
): void => {
  if (
    input.architecture.ceiling !== 'open_truss' &&
    !input.volumes.some((v) => v.kind === 'open_truss')
  )
    return;
  const columns = planTrussCeiling(state, room, rooms);
  if (!columns) return;
  for (const { x, z, yRoof } of columns)
    clearTrussColumn(state, ownerPath, room.to[1], x, z, yRoof, removed);
};

const collectCorbelCandidates = (room: StructureRoomMeta): readonly IntVec3[] => {
  if (room.from[1] <= 0) return [];
  const y = room.from[1] - 1;
  const out: IntVec3[] = [];
  for (let x = room.from[0]; x <= room.to[0]; x += 1) {
    out.push([x, y, room.from[2]], [x, y, room.to[2]]);
  }
  for (let z = room.from[2] + 1; z < room.to[2]; z += 1) {
    out.push([room.from[0], y, z], [room.to[0], y, z]);
  }
  return out;
};

const isOpeningColumn = (
  openings: readonly StructureOpeningMeta[],
  wall: CardinalFacing,
  x: number,
  z: number,
): boolean =>
  openings.some(
    (op) =>
      op.wall === wall && x >= op.from[0] && x <= op.to[0] && z >= op.from[2] && z <= op.to[2],
  );

const isFragileOutwardBlock = (state: EvalState, x: number, y: number, z: number): boolean => {
  const v = voxelAt(state, x, y, z);
  if (v <= 0) return false;
  return state.states[v]!.descriptor.shape !== 'full';
};

const canCarveAlcoveCell = (
  state: EvalState,
  carve: AlcoveCarveSpec,
  openings: readonly StructureOpeningMeta[],
): boolean => {
  if (carve.depth_16 <= 0) return false;
  const [w, h, d] = state.size;
  const [x, y, z] = carve.pos;
  if (x < 0 || y <= 0 || z < 0 || x >= w || y >= h - 1 || z >= d) return false;
  if (isOpeningColumn(openings, carve.wall, x, z)) return false;
  const cur = voxelAt(state, x, y, z);
  if (cur <= 0) return false;
  const curState = state.states[cur]!;
  const curShape = describeBlockState(curState).shape;
  if (curShape === 'door' || curShape === 'pane') return false;
  const [ix, iz] = WALL_INWARD[carve.wall];
  const backing = voxelAt(state, x - ix, y, z - iz);
  if (backing <= 0 || isFragileOutwardBlock(state, x - ix, y, z - iz)) return false;
  if (!describeBlockState(state.states[backing]!).solidOpaque) return false;
  return voxelAt(state, x + ix, y, z + iz) <= 0;
};

const isAlcoveThickWall = (
  state: EvalState,
  room: InteriorRoomInput,
  spec: AlcoveVolumeSpec,
  openings: readonly StructureOpeningMeta[],
): boolean => {
  const geometry = resolveAlcoveGeometry(room, spec);
  if (!geometry || geometry.depth <= 0) return false;
  for (const carve of alcoveCarveCells(geometry)) {
    if (!canCarveAlcoveCell(state, carve, openings)) return false;
  }
  return true;
};

const resolveAlcoveThickWalls = (
  state: EvalState,
  room: InteriorRoomInput,
  openings: readonly StructureOpeningMeta[],
): ReadonlyMap<string, boolean> => {
  const out = new Map<string, boolean>();
  for (const vol of room.volumes) {
    if (vol.kind === 'alcove') {
      out.set(vol.id, isAlcoveThickWall(state, room, vol, openings));
    }
  }
  return out;
};

const applyVolumeCarvesToGrid = (
  state: EvalState,
  ownerPath: string,
  carves: readonly AlcoveCarveSpec[],
  doorways: readonly IntVec3[],
  sunkenCells: readonly IntVec3[],
  openings: readonly StructureOpeningMeta[],
  arch: string,
): void => {
  for (const c of carves) {
    if (canCarveAlcoveCell(state, c, openings))
      putVoxel(state, ownerPath, c.pos, AIR_STATE, null, true);
  }
  for (const p of doorways) {
    putVoxel(state, ownerPath, p, AIR_STATE, null, true);
    putVoxel(state, ownerPath, [p[0], p[1] + 1, p[2]], AIR_STATE, null, true);
  }
  const style = state.catalog.style(arch);
  const sunkenSlab = {
    ...defaultBlock(state.catalog.blocks, (style.block_palette ?? style.architecture) + '_slab'),
    properties: { type: 'bottom' },
  };
  const [w, h, d] = state.size;
  for (const [x, y, z] of sunkenCells) {
    if (x >= 0 && x < w && y >= 0 && y < h && z >= 0 && z < d) {
      putVoxel(state, ownerPath, [x, y, z], sunkenSlab, null, true);
    }
  }
};

const reconcileRoomVoxels = (
  state: EvalState,
  ownerPath: string,
  volumes: ReturnType<typeof buildSculptedVolumes>,
  roomOpenings: readonly StructureOpeningMeta[],
  room: StructureRoomMeta,
  rooms: readonly StructureRoomMeta[],
  input: InteriorRoomInput,
): ReadonlyMap<number, number> => {
  applyVolumeCarvesToGrid(
    state,
    ownerPath,
    volumes.alcove_carve_specs,
    volumes.doorway_clearances,
    volumes.sunken_cells,
    roomOpenings,
    input.style_dna.arch,
  );
  const removed = new Map<number, number>();
  clearOpenTrussCeiling(state, ownerPath, room, rooms, input, removed);
  return removed;
};

/** Authored tile ids (architecture and volume trim) are checked whether or not a box uses them. */
const assertAuthoredTiles = (
  state: EvalState,
  ownerPath: string,
  input: InteriorRoomInput,
): void => {
  const trim = input.architecture.trim_tile;
  if (trim !== undefined) assertCatalogTile(state.catalog.surfaces, ownerPath, trim);
  for (const v of input.volumes) {
    if ('trim_tile' in v && v.trim_tile !== undefined)
      assertCatalogTile(state.catalog.surfaces, ownerPath, v.trim_tile);
  }
};

const sampleTileAt = (
  state: EvalState,
  x: number,
  y: number,
  z: number,
  face: 'top' | 'side' | 'bottom',
): string | undefined => {
  const v = voxelAt(state, x, y, z);
  if (v <= 0) return undefined;
  const desc = describeBlockState(state.states[v]!);
  if (!desc.solidOpaque) return undefined;
  return desc[face];
};

const finishTile = (
  state: EvalState,
  owner: string,
  tag: string | undefined,
  sampled: string | undefined,
) => {
  if (!tag) return sampled;
  let best: string | undefined;
  for (const { value } of state.catalog.surfaces) {
    if (
      !value.finish ||
      ![value.finish, value.relief_pattern, value.material].some((value) => value === tag)
    )
      continue;
    for (const tile of value.tiles) {
      if (tile === sampled) return tile;
      if (!best || tile < best) best = tile;
    }
  }
  return best ?? failEval(owner, 'structure.unknown-finish', 'No surface matches ' + tag);
};

const sampleRoomPalette = (
  state: EvalState,
  room: StructureRoomMeta,
  owner: string,
): InteriorRoomPalette => {
  const midX = Math.floor((room.from[0] + room.to[0]) * 0.5);
  const midZ = Math.floor((room.from[2] + room.to[2]) * 0.5);
  const wallY = Math.min(room.to[1] - 1, room.from[1] + 2);
  const floor = finishTile(
    state,
    owner,
    room.program?.finish?.floor,
    sampleTileAt(state, midX, room.from[1], midZ, 'top') ??
      sampleTileAt(state, room.from[0] + 1, room.from[1], room.from[2] + 1, 'top'),
  );
  const wall = finishTile(
    state,
    owner,
    room.program?.finish?.wall,
    sampleTileAt(state, midX, wallY, room.from[2], 'side') ??
      sampleTileAt(state, room.from[0], wallY, midZ, 'side'),
  );
  const trim = sampleTileAt(state, room.from[0], wallY, room.from[2], 'side');
  const plinth = sampleTileAt(state, room.from[0], room.from[1] + 1, room.from[2], 'side');
  const ceiling = sampleTileAt(state, midX, room.to[1], midZ, 'bottom');
  return {
    ...(floor ? { floor } : {}),
    ...(wall ? { wall } : {}),
    ...(trim ? { trim } : {}),
    ...(plinth ? { plinth } : {}),
    ...(ceiling ? { ceiling } : {}),
  };
};

/** Room lowered and reconciled into the shared voxel grid, ready for occupancy and layout. */
interface PreparedInteriorRoom {
  readonly removed: ReadonlyMap<number, number>;
  readonly resolve: ReturnType<typeof placementResolver>['resolve'];
  readonly ownerPath: string;
  readonly room: StructureRoomMeta;
  readonly ctx: ReturnType<typeof lowerInteriorAstToInput>;
  readonly roomOpenings: readonly StructureOpeningMeta[];
  readonly volumes: ReturnType<typeof buildSculptedVolumes>;
}

const disambiguateRoomLights = (
  compiled: Omit<CompiledInteriorRoom, 'audit'>,
  occ: number,
): Omit<CompiledInteriorRoom, 'audit'> => {
  if (occ === 0) return compiled;
  const oldPrefix = `${compiled.room_id}:`;
  const newPrefix = `${compiled.room_id}_${occ}:`;
  return {
    ...compiled,
    playable_meta: {
      ...compiled.playable_meta,
      hooks: compiled.playable_meta.hooks.map((h) =>
        h.kind === 'toggle_light' && h.light_id.startsWith(oldPrefix)
          ? {
              ...h,
              light_id: `${newPrefix}${h.light_id.slice(oldPrefix.length)}`,
            }
          : h,
      ),
    },
  };
};

const recordSuspensions = (
  state: EvalState,
  prepared: PreparedInteriorRoom,
  structure: ReturnType<typeof resolveStructuralOccupancy>,
  lights: ReturnType<typeof solveInteriorLayout>['hangingLights'],
) => {
  const [w, , d] = state.size;
  for (const position of lights) {
    const [x, y, z] = position.map(Math.floor) as [number, number, number];
    const ceiling = (structure.bounds.ceilY * d + z) * w + x;
    const light = (y * d + z) * w + x;
    const trussState = structure.ceilingSupports.has(packCellKey(x, z))
      ? prepared.removed.get(ceiling)
      : undefined;
    state.nbtSuspensions.push({ light, ceiling, ...(trussState ? { trussState } : {}) });
  }
};

const finalizeInteriorRoom = (
  state: EvalState,
  prepared: PreparedInteriorRoom,
  physics: GridOccupancyQuery,
  occ: number,
): CompiledInteriorRoom => {
  const { ownerPath, room, ctx, roomOpenings, volumes } = prepared;
  const glazed = resolveRoomGlazing(state, ctx.roomInput, roomOpenings);
  const roomInput =
    glazed.props?.length || room.program
      ? {
          ...glazed,
          props: prepared.resolve(glazed),
        }
      : glazed;
  const { room_id, style_dna } = roomInput;
  const structure = resolveStructuralOccupancy(roomInput, volumes.boxes, {
    physics,
    shape: room.shape,
  });
  const shell = buildInteriorShell(
    state.catalog,
    roomInput,
    structure,
    collectCorbelCandidates(room),
  );
  const solved = solveInteriorLayout(state.catalog, roomInput, structure, shell.boxes, ownerPath);
  recordSuspensions(state, prepared, structure, solved.hangingLights);
  const ir: InteriorSubVoxelIR = {
    room_id,
    units_per_block: SUBVOXEL_UNITS_PER_BLOCK,
    boxes: solved.boxes,
    clear_path_cells: solved.circulation.clear_path_cells,
    corbel_blocked_cells: shell.corbel_blocked_cells,
  };
  for (const box of ir.boxes) assertCatalogTile(state.catalog.surfaces, ownerPath, box.tile_id);
  const sunShafts =
    ctx.sunShaftConfig.enabled === false
      ? []
      : generateInteriorSunShafts(state.catalog, roomInput, ctx.sunShaftConfig);
  const nbtLowering = lowerInteriorToVanillaNbt(
    state.catalog,
    solved.resolved_room,
    ir,
    solved.hangingLights,
  );
  const playableMeta = emitPlayableInteriorMeta(
    state.catalog,
    solved.resolved_room,
    ir,
    solved.hooks,
    room.acousticSpace,
  );
  const compiled = disambiguateRoomLights(
    {
      room_id,
      input: roomInput,
      ir,
      contact_ao_strength: resolveContactAoStrength(
        state.catalog,
        style_dna.mood,
        ctx.contactAoStrength,
      ),
      sun_shafts: sunShafts,
      window_panes: solved.window_panes,
      nbt_lowering: nbtLowering,
      playable_meta: playableMeta,
      custom_mounts: solved.custom_mounts,
      ...(solved.anchors.length ? { anchors: solved.anchors } : {}),
    },
    occ,
  );
  const audit = evaluateInteriorAudit(state.catalog, {
    surfaceItems: roomInput.props,
    mounts: solved.custom_mounts,
    room: solved.resolved_room,
    ir,
    circulation: solved.circulation,
    solids: structure.solidAt,
    sunShafts,
    playableMeta,
    nbt: nbtLowering,
  });
  return { ...compiled, audit };
};

/** Compiles all declared ashfox 1 interior ops against evaluated rooms & openings. */
export const compileEvaluatedInteriors = (
  state: EvalState,
  specs: readonly {
    readonly ownerPath: string;
    readonly op: InteriorRoomOp;
    readonly frame?: FrameTransform;
  }[],
  rooms: readonly StructureRoomMeta[],
  openings: readonly StructureOpeningMeta[],
  stairs: readonly StructureStairMeta[] = [],
): readonly CompiledInteriorRoom[] => {
  const fixturesByRoom = indexRoomFixtures(rooms, openings, stairs);
  // Reconcile every room before any placement reads the shared physics grid.
  const prepared = specs.map(({ ownerPath, op, frame = IDENTITY_FRAME }) => {
    const fixtures = fixturesByRoom.get(op.room);
    if (!fixtures) throw new Error(`Unknown interior target room "${op.room}" in ${ownerPath}`);
    const { room, openings: roomOpenings, stairs: roomStairs } = fixtures;
    const { measure, resolve } = placementResolver(state, ownerPath, room, frame);
    const framed = transformInteriorOpByFrame(state.catalog, op, frame, room, measure);
    const palette = sampleRoomPalette(state, room, ownerPath);
    const ctx = lowerInteriorAstToInput(
      state.catalog,
      framed,
      room,
      roomOpenings,
      state.seed,
      roomStairs,
      palette,
    );
    assertAuthoredTiles(state, ownerPath, ctx.roomInput);
    const thickWalls = resolveAlcoveThickWalls(state, ctx.roomInput, roomOpenings);
    const volumes = buildSculptedVolumes(state.catalog, ctx.roomInput, thickWalls);
    const removed = reconcileRoomVoxels(
      state,
      ownerPath,
      volumes,
      roomOpenings,
      room,
      rooms,
      ctx.roomInput,
    );
    return { ownerPath, room, ctx, roomOpenings, volumes, resolve, removed };
  });
  const physics = gridOccupancyQuery(state);
  const roomCounts = new Map<string, number>();
  return prepared.map((item) => {
    const occ = roomCounts.get(item.ctx.roomInput.room_id) ?? 0;
    roomCounts.set(item.ctx.roomInput.room_id, occ + 1);
    return finalizeInteriorRoom(state, item, physics, occ);
  });
};
