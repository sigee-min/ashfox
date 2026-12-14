import type { Vec3 } from '../../../model/identity';
import type {
  BlockRotation,
  CardinalFacing,
  IntVec2,
  IntVec3,
} from '../../../project/structure/contract';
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
import type { StructureRoomMeta } from '../contract';
import { OPPOSITE } from '../gridQuery';
import { transformFacing } from '../../../project/structure/facings';
import { transformAnchor } from '../ops/frameOps';
import { applyFrame, applyLinear, rotatePt, type FrameTransform } from '../weather/weathering';
import {
  PARTITION_FRAME,
  SUBVOXEL_UNITS_PER_BLOCK,
  type FramedFocalGroup,
  type FramedInteriorGroup,
  type FramedInteriorRoomOp,
  type FramedInteriorVolume,
  type FramedPartitionVolume,
  type FramedPlatformVolume,
  type FramedWallLineAnchor,
  type FramedWallLineGroup,
  type StyleDnaArch,
} from './contract';
import { resolveRoutingFacing } from './drapery';
import { expandCompositeGrouping, isCompositeGroupingKind } from './groupings';
import {
  ANCHOR_FACING,
  convertPropAst,
  resolveImplicitCeilingSpan,
  resolvePropSize,
  scopeGroupSubItem,
  wallLineStep,
} from './lowerProps';
import { parseClosedStyleDna } from './styleDna';
import { resolveLocalPartition } from './zoneRect';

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

const xformGroupAst = (
  g: FramedFocalGroup,
  f: FrameTransform,
  room: StructureRoomMeta,
): FramedFocalGroup => {
  const fallbackOn = g.on.length === 1 ? (g.on[0] ?? 'center') : undefined;
  return {
    ...g,
    on: g.on.map((a) => transformAnchor(a, f)),
    items: g.items.map((n) => xformSubItem(n, f, room, fallbackOn)),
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

const frameWallLineComposite = (
  ast: InteriorPropAst,
  localRoom: Pick<StructureRoomMeta, 'from' | 'to'>,
  anchor: InteriorAnchor,
  furn: StyleDnaArch,
  f: FrameTransform,
): FramedWallLineAnchor['items'] => {
  const { props, stories } = expandCompositeGrouping(
    ast,
    localRoom,
    anchor,
    localRoom.from[1] + 1,
    furn,
  );
  return [
    ...props.map((p) => ({
      item: 'prop' as const,
      spec: {
        ...p,
        at: xformPropAt(p.at, p.size, p.facing, f),
        facing: transformFacing(p.facing, f),
      },
    })),
    ...stories.map((s) => ({ item: 'story' as const, spec: xformStory(s, f) })),
  ];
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

const frameWallLineAnchor = (
  g: InteriorGroupAst,
  anchor: InteriorAnchor,
  aIdx: number,
  f: FrameTransform,
  room: StructureRoomMeta,
  localRoom: Pick<StructureRoomMeta, 'from' | 'to'>,
  propIds: ReadonlySet<string>,
  furn: StyleDnaArch,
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
    if (isCompositeGroupingKind(sub.spec.kind)) {
      items.push(...frameWallLineComposite(sub.spec, localRoom, anchor, furn, f));
      continue;
    }
    const { ast, advance } = planWallLineProp(sub.spec, localRoom, anchor, cursor);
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
    if (spec) items.push({ item: 'prop', spec });
  }
  return { anchor: worldAnchor, items };
};

const frameWallLineGroup = (
  g: InteriorGroupAst,
  f: FrameTransform,
  room: StructureRoomMeta,
  localRoom: Pick<StructureRoomMeta, 'from' | 'to'>,
  furn: StyleDnaArch,
): FramedWallLineGroup => {
  const propIds = new Set(g.items.filter((i) => i.item === 'prop').map((i) => i.spec.id));
  return {
    id: g.id,
    kind: 'wall_line',
    anchors: g.on.map((anchor, aIdx) =>
      frameWallLineAnchor(g, anchor, aIdx, f, room, localRoom, propIds, furn),
    ),
  };
};

const xformGroup = (
  g: InteriorGroupAst,
  f: FrameTransform,
  room: StructureRoomMeta,
  localRoom: Pick<StructureRoomMeta, 'from' | 'to'>,
  furn: StyleDnaArch,
): FramedInteriorGroup => {
  if (g.kind === 'wall_line') return frameWallLineGroup(g, f, room, localRoom, furn);
  const focal: FramedFocalGroup = { ...g, kind: g.kind };
  return isIdentityFrame(f) ? focal : xformGroupAst(focal, f, room);
};

/** Transforms a deferred InteriorRoomOp by its owning prefab placement frame. */
export const transformInteriorOpByFrame = (
  op: InteriorRoomOp,
  f: FrameTransform,
  room: StructureRoomMeta,
): FramedInteriorRoomOp => {
  const { op: _kind, dna: authoredDna, ...roomOp } = op;
  const dna = parseClosedStyleDna(authoredDna ?? { arch: 'rustic' });
  const identity = isIdentityFrame(f);
  const localRoom = identity ? room : unframeRoomBounds(room, f);
  const volumes = op.volumes.map((v) => xformVolumeAst(v, f, room, localRoom));
  const groups = op.groups.map((g) => xformGroup(g, f, room, localRoom, dna.furn));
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
