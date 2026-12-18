import { assertClosedKeys } from '@ashfox/internal-contracts';
import type { Vec3 } from '../../../model/identity';
import {
  StructureInputError,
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
import {
  InteriorContractError,
  SUBVOXEL_UNITS_PER_BLOCK,
  type InteriorArchitectureSpec,
  type InteriorDraperySpec,
  type InteriorDraperyTarget,
  type InteriorOpeningSpan,
  type InteriorPropSpec,
  type InteriorRoomInput,
  type InteriorRoomPalette,
  type InteriorStairSpan,
  type InteriorStorySpec,
  type InteriorSunShaftConfig,
  type InteriorVolumeSpec,
  type PartitionVolumeSpec,
  type StructureOpeningMeta,
  type StructureRoomMeta,
  type StyleDna,
  type TrussStyle,
} from '../contract';
import {
  applyFrame,
  applyLinear,
  rotatePt,
  transformAnchor,
  type FrameTransform,
} from '../ops/transform';
import { OPPOSITE, OUTWARD } from '../spatial';
import type { StructureCatalog } from '../tiles';
import { resolveRoutingFacing } from './drapery';
import { resolvePropSurfacePose } from './placementAssets';
import { resolveInteriorArchitecture } from './shell';
import {
  rectToFootprint,
  resolveAnchor,
  resolveMezzanineRect,
  resolveMezzanineYOffset,
  resolvePlatformRect,
  type ZoneFootprint,
} from './shellTypes';
import { resolveLocalPartition } from './occupancy';

interface LoweredProp extends InteriorPropSpec {
  readonly origin: Pick<InteriorPropAst, 'id' | 'source'>;
}

type Measure = (ast: InteriorPropAst) => InteriorPropAst;
type RoomBounds = Pick<StructureRoomMeta, 'from' | 'to'>;

interface LowerAccum {
  readonly room: StructureRoomMeta;
  readonly localRoom: RoomBounds;
  readonly frame: FrameTransform;
  readonly identity: boolean;
  readonly volumes: InteriorVolumeSpec[];
  readonly props: LoweredProp[];
  readonly stories: InteriorStoryAst[];
}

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
  for (const [k, v] of entries) if (v !== undefined) out[k] = v;
  return out as Partial<T>;
};

const isIdentityFrame = (f: FrameTransform): boolean =>
  f.rotate === 0 && !f.mirrorX && f.offset[0] === 0 && f.offset[1] === 0 && f.offset[2] === 0;

const xformAxis = (axis: 'x' | 'z', f: FrameTransform): 'x' | 'z' =>
  f.rotate === 90 || f.rotate === 270 ? (axis === 'x' ? 'z' : 'x') : axis;

const isAxisFlipped = (axis: 'x' | 'z', f: FrameTransform): boolean => {
  const [dx, , dz] = applyLinear(axis === 'x' ? [1, 0, 0] : [0, 0, 1], f);
  return dx + dz < 0;
};

const unframeRoomBounds = (room: StructureRoomMeta, f: FrameTransform): RoomBounds => {
  const unframe = ([wx, wy, wz]: IntVec3): IntVec3 => {
    const invRot = ((360 - f.rotate) % 360) as BlockRotation;
    const [rx, ry, rz] = rotatePt([wx - f.offset[0], wy - f.offset[1], wz - f.offset[2]], invRot);
    return [f.mirrorX ? -rx : rx, ry, rz];
  };
  const a = unframe(room.from);
  const b = unframe(room.to);
  return {
    from: [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.min(a[2], b[2])],
    to: [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.max(a[2], b[2])],
  };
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

const resolvePropSize = (ast: InteriorPropAst): IntVec2 =>
  ast.size ?? (ast.length ? [ast.length, 1] : [1, 1]);

const facingSize = (size: IntVec2, facing: CardinalFacing): IntVec2 =>
  facing === 'east' || facing === 'west' ? [size[1], size[0]] : size;

const anchorPos = (
  room: RoomBounds,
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

const xformPropAst = (
  p: InteriorPropAst,
  f: FrameTransform,
  fallbackOn: InteriorAnchor = 'center',
): InteriorPropAst => {
  const effOn = p.on ?? fallbackOn;
  const baseFacing = p.facing ?? ANCHOR_FACING[effOn];
  const needsFacing =
    p.facing !== undefined ||
    ((f.rotate !== 0 || f.mirrorX) && (p.at !== undefined || effOn === 'center'));
  const nextFacing = needsFacing ? transformFacing(baseFacing, f) : undefined;
  const nextAt: Vec3 | undefined = p.at
    ? (() => {
        const { from } = xformRect(
          [p.at[0], p.at[2]],
          facingSize(resolvePropSize(p), baseFacing),
          f,
        );
        return [from[0], p.at[1] + f.offset[1], from[1]];
      })()
    : undefined;
  return {
    ...p,
    ...(p.on ? { on: transformAnchor(p.on, f) } : {}),
    ...(nextFacing ? { facing: nextFacing } : {}),
    facing_explicit: p.facing_explicit ?? p.facing !== undefined,
    ...(nextAt ? { at: nextAt } : {}),
    ...(p.rotation_deg !== undefined && f.mirrorX ? { rotation_deg: -p.rotation_deg } : {}),
  };
};

const convertPropAst = (
  ast: InteriorPropAst,
  room: StructureRoomMeta,
  onFallback: InteriorAnchor,
  yB: number,
  zoneId?: string,
  zone?: ZoneFootprint,
  groupId?: string,
): LoweredProp => {
  const size = resolvePropSize(ast);
  const on = ast.on ?? onFallback;
  const facing = ast.facing ?? ANCHOR_FACING[on];
  return {
    id: ast.id,
    origin: ast,
    at: ast.at ?? anchorPos(room, on, facingSize(size, facing), yB, zone),
    size,
    facing,
    facing_explicit: ast.facing_explicit ?? ast.facing !== undefined,
    at_explicit: ast.at_explicit ?? ast.at !== undefined,
    mount_on: ast.mount_on ?? 'floor',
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

const lowerAlcove = (
  v: Extract<InteriorVolumeAst, { kind: 'alcove' }>,
  acc: LowerAccum,
  localFallbackWall: CardinalFacing,
): Extract<InteriorVolumeSpec, { kind: 'alcove' }> => {
  const rawWall = v.wall ?? localFallbackWall;
  const wall = acc.identity ? rawWall : transformFacing(rawWall, acc.frame);
  const span =
    wall === 'north' || wall === 'south'
      ? acc.room.to[0] - acc.room.from[0] - 1
      : acc.room.to[2] - acc.room.from[2] - 1;
  const localAx = rawWall === 'north' || rawWall === 'south' ? 'x' : 'z';
  const atU =
    !acc.identity && v.at_u !== undefined && isAxisFlipped(localAx, acc.frame)
      ? Math.max(0, span - v.at_u - (v.width_b ?? 2))
      : v.at_u;
  const width = Math.min(span, v.width_b ?? 2);
  return {
    kind: 'alcove',
    id: v.id,
    alcove_kind: v.alcove_kind,
    wall,
    at_u: atU ?? Math.max(0, Math.floor((span - width) / 2)),
    width_b: width,
    height_b: Math.min(acc.room.to[1] - acc.room.from[1] - 1, v.height_b ?? 3),
    ...(v.depth_16 !== undefined ? { depth_16: v.depth_16 } : {}),
    ...(v.y_offset_16 !== undefined ? { y_offset_16: v.y_offset_16 } : {}),
  };
};

const lowerStoryAst = (story: InteriorStoryAst, acc: LowerAccum): InteriorStoryAst =>
  !acc.identity && story.facing
    ? { ...story, facing: transformFacing(story.facing, acc.frame) }
    : story;

const lowerPartition = (
  ast: Extract<InteriorVolumeAst, { kind: 'partition' }>,
  acc: LowerAccum,
): PartitionVolumeSpec => {
  const v = resolveLocalPartition(
    { bounds_from: acc.localRoom.from, bounds_to: acc.localRoom.to },
    ast,
  );
  const f = acc.frame;
  const ax = xformAxis(v.axis, f);
  const pt = applyFrame(v.axis === 'x' ? [0, 0, v.at_pos] : [v.at_pos, 0, 0], f);
  const mapU = (u: number): number => {
    const p = applyFrame(v.axis === 'x' ? [u, 0, 0] : [0, 0, u], f);
    return ax === 'x' ? p[0] : p[2];
  };
  const flipped = isAxisFlipped(v.axis, f);
  return {
    kind: 'partition',
    id: v.id,
    style: v.style,
    axis: ax,
    at_pos: ax === 'x' ? pt[2] : pt[0],
    span_from: mapU(flipped ? v.span_to : v.span_from),
    span_to: mapU(flipped ? v.span_from : v.span_to),
    doorway_at: mapU(v.doorway_at + (flipped ? Math.max(0, v.doorway_width - 1) : 0)),
    doorway_width: v.doorway_width,
    ...(v.open_ratio !== undefined ? { open_ratio: v.open_ratio } : {}),
  };
};

const lowerNestedItems = (
  items: readonly InteriorSubItemAst[],
  acc: LowerAccum,
  localOn: InteriorAnchor,
  worldOn: InteriorAnchor,
  yB: number,
  zoneId: string,
  zone: ZoneFootprint,
): void => {
  const localWall = OPPOSITE[ANCHOR_FACING[localOn]];
  for (const sub of items) {
    if (sub.item === 'alcove') acc.volumes.push(lowerAlcove(sub.spec, acc, localWall));
    else if (sub.item === 'story') acc.stories.push(lowerStoryAst(sub.spec, acc));
    else {
      const p = acc.identity ? sub.spec : xformPropAst(sub.spec, acc.frame, localOn);
      acc.props.push(convertPropAst(p, acc.room, worldOn, yB, zoneId, zone));
    }
  }
};

const resolvePlatformBounds = (
  v: Extract<InteriorVolumeAst, { kind: 'platform' | 'sunken' }>,
  acc: LowerAccum,
) => {
  const f = acc.frame;
  const baseSize: IntVec2 = v.size ?? [3, 2];
  const rect = !acc.identity && v.from ? xformRect(v.from, baseSize, f) : undefined;
  const from = rect ? ([Math.round(rect.from[0]), Math.round(rect.from[1])] as IntVec2) : v.from;
  const size: IntVec2 = rect
    ? rect.size
    : !acc.identity && (f.rotate === 90 || f.rotate === 270)
      ? [baseSize[1], baseSize[0]]
      : baseSize;
  const fallbackOn = v.on ?? 'north';
  const on = acc.identity ? v.on : v.on || !v.from ? transformAnchor(fallbackOn, f) : undefined;
  return { from, size, on, fallbackOn };
};

const lowerPlatformVolume = (
  v: Extract<InteriorVolumeAst, { kind: 'platform' | 'sunken' }>,
  acc: LowerAccum,
): void => {
  const f = acc.frame;
  const { from, size, on, fallbackOn } = resolvePlatformBounds(v, acc);
  const volSpec: Extract<InteriorVolumeSpec, { kind: 'platform' | 'sunken' }> = {
    kind: v.kind,
    id: v.id,
    ...(on ? { on } : {}),
    ...(from ? { from } : {}),
    size,
    height_16: v.height_16,
    edge_plan: {
      step: transformFacing(v.step_facing ?? 'south', f),
      rail: transformFacing('south', f),
    },
    ...(v.floor_pattern ? { floor_pattern: v.floor_pattern } : {}),
    ...(v.trim_tile ? { trim_tile: v.trim_tile } : {}),
    ...(v.railStyle ? { railing: v.railStyle } : {}),
  };
  acc.volumes.push(volSpec);
  const zone = rectToFootprint(
    resolvePlatformRect({ bounds_from: acc.room.from, bounds_to: acc.room.to }, volSpec),
  );
  const yB = acc.room.from[1] + 1 + v.height_16 / SUBVOXEL_UNITS_PER_BLOCK;
  lowerNestedItems(v.nested, acc, fallbackOn, on ?? 'north', yB, v.id, zone);
};

const lowerMezzanineVolume = (
  v: Extract<InteriorVolumeAst, { kind: 'mezzanine' }>,
  acc: LowerAccum,
): void => {
  const on = acc.identity ? v.on : transformFacing(v.on, acc.frame);
  const stairAt =
    !acc.identity && v.stair_at
      ? (() => {
          const st = applyFrame([v.stair_at[0], 0, v.stair_at[1]], acc.frame);
          return [st[0], st[2]] as IntVec2;
        })()
      : v.stair_at;
  const yOff = resolveMezzanineYOffset(
    { bounds_from: acc.room.from, bounds_to: acc.room.to },
    v.y_offset_b,
  );
  const mezSpec: Extract<InteriorVolumeSpec, { kind: 'mezzanine' }> = {
    kind: 'mezzanine',
    id: v.id,
    on,
    depth: v.depth,
    y_offset_b: yOff,
    railing: v.railStyle,
    ...(stairAt ? { stair_at: stairAt } : {}),
    ...(v.support_pillars !== undefined ? { support_pillars: v.support_pillars } : {}),
  };
  acc.volumes.push(mezSpec);
  const zone = rectToFootprint(
    resolveMezzanineRect({ bounds_from: acc.room.from, bounds_to: acc.room.to }, mezSpec),
  );
  lowerNestedItems(v.nested, acc, v.on, on, acc.room.from[1] + 1 + yOff, v.id, zone);
};

const lowerVolumeAst = (v: InteriorVolumeAst, acc: LowerAccum): void => {
  if (v.kind === 'platform' || v.kind === 'sunken') lowerPlatformVolume(v, acc);
  else if (v.kind === 'mezzanine') lowerMezzanineVolume(v, acc);
  else if (v.kind === 'partition') acc.volumes.push(lowerPartition(v, acc));
  else if (v.kind === 'alcove') acc.volumes.push(lowerAlcove(v, acc, 'north'));
  else if (v.kind === 'open_truss') {
    acc.volumes.push({
      kind: 'open_truss',
      id: v.id,
      style: v.style,
      axis: acc.identity ? v.axis : xformAxis(v.axis, acc.frame),
      ...(v.bay_spacing_b !== undefined ? { bay_spacing_b: v.bay_spacing_b } : {}),
      ...(v.ridge_height_16 !== undefined ? { ridge_height_16: v.ridge_height_16 } : {}),
      ...(v.chord_thickness_16 !== undefined ? { chord_thickness_16: v.chord_thickness_16 } : {}),
    });
  }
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
    spec: { ...sub.spec, id: `${sub.spec.id}${suffix}`, ...(onT ? { on_target: onT } : {}) },
  };
};

const planWallLineProp = (
  ast: InteriorPropAst,
  room: RoomBounds,
  anchor: InteriorAnchor,
  cursor: number,
): { readonly ast: InteriorPropAst; readonly advance: number } => {
  if (ast.at) return { ast, advance: 0 };
  const facing = ast.facing ?? ANCHOR_FACING[anchor];
  const [rw, rd] = facingSize(resolvePropSize(ast), facing);
  const alongX = anchor === 'north' || anchor === 'south' || anchor === 'center';
  const span = alongX ? rw : rd;
  const floorY = room.from[1] + 1;
  const base = anchorPos(room, anchor, [rw, rd], floorY);
  const maxU = (alongX ? room.to[0] : room.to[2]) - span;
  const at: Vec3 = alongX
    ? [Math.min(maxU, room.from[0] + 1 + cursor), floorY, base[2]]
    : [base[0], floorY, Math.min(maxU, room.from[2] + 1 + cursor)];
  return {
    ast: {
      ...ast,
      at,
      at_explicit: false,
      facing,
      facing_explicit: ast.facing_explicit ?? ast.facing !== undefined,
    },
    advance: span,
  };
};

const lowerWallLineGroup = (g: InteriorGroupAst, acc: LowerAccum, measure: Measure): void => {
  const propIds = new Set(g.items.filter((i) => i.item === 'prop').map((i) => i.spec.id));
  for (let aIdx = 0; aIdx < g.on.length; aIdx += 1) {
    const anchor = g.on[aIdx]!;
    const suffix = g.on.length > 1 ? `@${anchor}_${aIdx}` : '';
    const groupId = `${g.id}${suffix}`;
    const worldAnchor = transformAnchor(anchor, acc.frame);
    const localWall = OPPOSITE[ANCHOR_FACING[anchor]];
    let cursor = 0;
    for (const rawSub of g.items) {
      const sub = suffix ? scopeGroupSubItem(rawSub, suffix, propIds) : rawSub;
      if (sub.item === 'alcove') acc.volumes.push(lowerAlcove(sub.spec, acc, localWall));
      else if (sub.item === 'story') acc.stories.push(lowerStoryAst(sub.spec, acc));
      else {
        const { ast, advance } = planWallLineProp(measure(sub.spec), acc.localRoom, anchor, cursor);
        cursor += advance;
        const framed = xformPropAst(ast, acc.frame, anchor);
        acc.props.push(
          convertPropAst(
            framed,
            acc.room,
            worldAnchor,
            acc.room.from[1] + 1,
            undefined,
            undefined,
            groupId,
          ),
        );
      }
    }
  }
};

const implicitCeilingSpan = (room: RoomBounds) => {
  const u = SUBVOXEL_UNITS_PER_BLOCK;
  const cy16 = room.to[1] * u - 4;
  const midZ16 = ((room.from[2] + room.to[2] + 1) * u) / 2;
  return {
    from_16: [(room.from[0] + 1) * u + 8, cy16, midZ16] as const,
    to_16: [room.to[0] * u - 8, cy16, midZ16] as const,
    sag_16: 6,
  };
};

const xform16 = (p: Vec3, f: FrameTransform, cellCentered: boolean): Vec3 => {
  const u = SUBVOXEL_UNITS_PER_BLOCK;
  if (!cellCentered) {
    const lp = applyLinear([p[0] / u, p[1] / u, p[2] / u], f);
    return [(lp[0] + f.offset[0]) * u, (lp[1] + f.offset[1]) * u, (lp[2] + f.offset[2]) * u];
  }
  const half = u / 2;
  const [lx, ly, lz] = applyLinear([p[0] - half, p[1] - half, p[2] - half], f);
  return [lx + f.offset[0] * u + half, ly + f.offset[1] * u + half, lz + f.offset[2] * u + half];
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

const expandOpeningDrapery = (
  raw: InteriorDraperyAst,
  acc: LowerAccum,
  openings: readonly InteriorOpeningSpan[],
): readonly InteriorDraperySpec[] => {
  const u = SUBVOXEL_UNITS_PER_BLOCK;
  const d =
    !acc.identity && raw.facing ? { ...raw, facing: transformFacing(raw.facing, acc.frame) } : raw;
  const wantWindow = d.on_target === 'windows';
  const matches = openings.filter((o) =>
    wantWindow
      ? o.kind === 'window' || o.kind === 'bay_window'
      : o.kind === 'door' || o.kind === 'arch',
  );
  return matches.map((op, i) => {
    const [dx, dz] = OUTWARD[OPPOSITE[op.wall]];
    const [offX, offZ] = [dx * 9.5, dz * 9.5];
    return {
      id: `${d.id}_${i}`,
      kind: d.kind,
      on_target: d.on_target as InteriorDraperyTarget,
      from_16: [op.from[0] * u + offX, (op.to[1] + 1) * u, op.from[2] * u + offZ],
      to_16: [(op.to[0] + 1) * u + offX, op.from[1] * u, (op.to[2] + 1) * u + offZ],
      sag_16: d.sag_16 ?? 4,
      ...buildDraperyOpt(d),
      facing: op.wall,
      tieback: d.tieback ?? d.kind === 'curtains',
    };
  });
};

const frameSpanDrapery = (
  raw: InteriorDraperyAst,
  acc: LowerAccum,
  localFrom: Vec3,
  localTo: Vec3,
  hasExplicit: boolean,
  implicitSag?: number,
): InteriorDraperyAst => {
  if (acc.identity) return raw;
  const localFacing =
    raw.kind === 'cables' || raw.kind === 'pipes'
      ? resolveRoutingFacing(localFrom, localTo, raw.facing)
      : raw.facing;
  return {
    ...raw,
    ...(localFacing ? { facing: transformFacing(localFacing, acc.frame) } : {}),
    from_16: xform16(localFrom, acc.frame, !hasExplicit),
    to_16: xform16(localTo, acc.frame, !hasExplicit),
    ...(implicitSag !== undefined && raw.sag_16 === undefined ? { sag_16: implicitSag } : {}),
  };
};

const lowerDrapery = (
  raw: InteriorDraperyAst,
  acc: LowerAccum,
  openings: readonly InteriorOpeningSpan[],
): readonly InteriorDraperySpec[] => {
  const hasExplicit = Boolean(raw.from_16 && raw.to_16);
  if (!hasExplicit && (raw.on_target === 'windows' || raw.on_target === 'doors'))
    return expandOpeningDrapery(raw, acc, openings);
  const implicit = hasExplicit ? null : implicitCeilingSpan(acc.localRoom);
  const localFrom = raw.from_16 ?? implicit!.from_16;
  const localTo = raw.to_16 ?? implicit!.to_16;
  const d = frameSpanDrapery(raw, acc, localFrom, localTo, hasExplicit, implicit?.sag_16);
  return [
    {
      id: d.id,
      kind: d.kind,
      on_target: d.on_target as InteriorDraperyTarget,
      from_16: d.from_16 ?? localFrom,
      to_16: d.to_16 ?? localTo,
      sag_16: d.sag_16 ?? (hasExplicit ? 4 : implicit!.sag_16),
      ...buildDraperyOpt(d),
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

const indexRoomProps = (
  lowered: readonly LoweredProp[],
  roomId: string,
): ReadonlyMap<string, InteriorPropSpec> => {
  const owners = new Map<string, LoweredProp['origin']>();
  const props = new Map<string, InteriorPropSpec>();
  for (const { origin, ...prop } of lowered) {
    const prior = owners.get(prop.id);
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
        actual: `duplicate ${JSON.stringify(prop.id)}`,
      });
    }
    owners.set(prop.id, origin);
    props.set(prop.id, prop);
  }
  return props;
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
  return {
    id: s.id,
    kind: s.kind,
    on_target: target?.id ?? s.on_target ?? 'floor',
    surface_y_16: targetPose ? targetPose.surface_y_16 : (room.from[1] + 1) * u,
    center_xz_16: targetPose
      ? [targetPose.pivot_16[0], targetPose.pivot_16[2]]
      : [((room.from[0] + room.to[0] + 1) * u) / 2, ((room.from[2] + room.to[2] + 1) * u) / 2],
    facing: s.facing ?? targetPose?.facing ?? 'south',
    facing_source: s.facing !== undefined ? 'authored' : 'inherited',
    ...(s.seed !== undefined ? { seed: s.seed } : {}),
  };
};

const extractShaftConfig = (
  sun: InteriorRoomOp['sunShaft'],
  frame: FrameTransform,
  identity: boolean,
): Partial<InteriorSunShaftConfig> & { readonly enabled?: boolean } => {
  if (!sun) return {};
  const sunDir =
    !identity && sun.sun_dir
      ? (() => {
          const [lx, , lz] = applyLinear([sun.sun_dir[0], 0, sun.sun_dir[2]], frame);
          return [lx, sun.sun_dir[1], lz] as const;
        })()
      : sun.sun_dir;
  return {
    ...(sun.enabled !== undefined ? { enabled: sun.enabled } : {}),
    ...(sunDir ? { sun_dir: sunDir } : {}),
    ...(sun.intensity !== undefined ? { intensity: sun.intensity } : {}),
    ...(sun.shaft_length_b !== undefined ? { shaft_length_b: sun.shaft_length_b } : {}),
  };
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

export interface LoweredInteriorContext {
  readonly roomInput: InteriorRoomInput;
  readonly contactAoStrength?: number;
  readonly sunShaftConfig: Partial<InteriorSunShaftConfig> & { readonly enabled?: boolean };
}

const toOpeningSpan = (o: StructureOpeningMeta, idx: number): InteriorOpeningSpan => ({
  id: `${o.room}_${o.wall}_${o.kind}_${idx}`,
  kind: o.kind,
  wall: o.wall,
  from: o.from,
  to: o.to,
  ...(o.hinge ? { hinge: o.hinge } : {}),
  ...(o.stainedGlassColor ? { stained_glass_color: o.stainedGlassColor } : {}),
});

/** Transforms and lowers an InteriorRoomOp in one pass into InteriorRoomInput. */
export const lowerInteriorRoomOp = (
  catalog: StructureCatalog,
  op: InteriorRoomOp,
  frame: FrameTransform,
  room: StructureRoomMeta,
  roomOpenings: readonly StructureOpeningMeta[],
  seed: number,
  measure: Measure = (ast) => ast,
  roomStairs: readonly InteriorStairSpan[] = [],
  roomPalette?: InteriorRoomPalette,
): LoweredInteriorContext => {
  const dna = resolveStyleDna(catalog, op.dna ?? { arch: catalog.defaultInterior }, op.dnaSource);
  const architecture = resolveInteriorArchitecture(
    catalog,
    dna,
    op.architecture,
    room.program?.finish,
  );
  const identity = isIdentityFrame(frame);
  const acc: LowerAccum = {
    room,
    localRoom: identity ? room : unframeRoomBounds(room, frame),
    frame,
    identity,
    volumes: [],
    props: [],
    stories: op.stories.map((s) => lowerStoryAst(s, { frame, identity } as LowerAccum)),
  };
  for (const v of op.volumes) lowerVolumeAst(v, acc);
  for (const g of op.groups) lowerWallLineGroup(g, acc, measure);
  for (const raw of op.props) {
    const p = identity ? raw : xformPropAst(raw, frame);
    acc.props.push(convertPropAst(p, room, p.on ?? 'center', room.from[1] + 1));
  }
  const propsById = indexRoomProps(acc.props, room.name);
  const props = [...propsById.values()];
  maybePushDefaultTruss(architecture, acc.volumes, room, catalog.style(dna.arch).truss);
  const openings = roomOpenings.map(toOpeningSpan);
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
      volumes: acc.volumes,
      ...(roomStairs.length > 0 ? { stairs: roomStairs } : {}),
      props,
      stories: acc.stories.map((s) => lowerSingleStory(s, props, propsById, room)),
      draperies: op.draperies.flatMap((d) => lowerDrapery(d, acc, openings)),
      seed,
    },
    ...(op.lighting?.contact_ao_strength !== undefined
      ? { contactAoStrength: op.lighting.contact_ao_strength }
      : {}),
    sunShaftConfig: extractShaftConfig(op.sunShaft, frame, identity),
  };
};
