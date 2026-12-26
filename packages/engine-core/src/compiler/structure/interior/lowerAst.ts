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
  ProfileLayer,
} from '../../../project/structure/interiorDef';
import {
  InteriorContractError,
  SUBVOXEL_UNITS_PER_BLOCK,
  type ShellProfiles,
  type InteriorDraperySpec,
  type InteriorPropSpec,
  type InteriorRoomInput,
  type InteriorRoomPalette,
  type InteriorStorySpec,
  type InteriorSunShaftConfig,
  type InteriorVolumeSpec,
  type StructureOpeningMeta,
  type StructureRoomMeta,
  type StructureStairMeta,
  type StyleDna,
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
import { resolveLocalPartition } from './occupancy';
import { resolvePropSurfacePose } from './placementAssets';
import type { InteriorProfile } from './contract';
import { resolveInteriorArchitecture } from './shell';
import {
  rectToFootprint,
  resolveAnchor,
  resolveMezzanineRect,
  resolveMezzanineYOffset,
  resolvePlatformRect,
  type ZoneFootprint,
} from './shellTypes';

type Measure = (ast: InteriorPropAst) => InteriorPropAst;
type RoomBounds = Pick<StructureRoomMeta, 'from' | 'to'>;

interface LowerAccum {
  readonly catalog: StructureCatalog;
  readonly profiles: ShellProfiles;
  readonly room: StructureRoomMeta;
  readonly localRoom: RoomBounds;
  readonly frame: FrameTransform;
  readonly identity: boolean;
  readonly volumes: InteriorVolumeSpec[];
  readonly props: InteriorPropSpec[];
  readonly propSources: (InteriorPropAst['source'] | undefined)[];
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

const xformAxis = (axis: 'x' | 'z', f: FrameTransform): 'x' | 'z' =>
  f.rotate === 90 || f.rotate === 270 ? (axis === 'x' ? 'z' : 'x') : axis;

const isAxisFlipped = (axis: 'x' | 'z', f: FrameTransform): boolean => {
  const [dx, , dz] = applyLinear(axis === 'x' ? [1, 0, 0] : [0, 0, 1], f);
  return dx + dz < 0;
};

const unframeRoomBounds = (room: StructureRoomMeta, f: FrameTransform): RoomBounds => {
  const invRot = ((360 - f.rotate) % 360) as BlockRotation;
  const inv = ([wx, wy, wz]: IntVec3): IntVec3 => {
    const [rx, ry, rz] = rotatePt([wx - f.offset[0], wy - f.offset[1], wz - f.offset[2]], invRot);
    return [f.mirrorX ? -rx : rx, ry, rz];
  };
  const [a, b] = [inv(room.from), inv(room.to)];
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
  return {
    from: [Math.min(c0[0], c1[0]), Math.min(c0[2], c1[2])],
    size: f.rotate === 90 || f.rotate === 270 ? [d, w] : [w, d],
  };
};

const propSize = (ast: InteriorPropAst): IntVec2 =>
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
  const [x, z] = resolveAnchor(
    on,
    zone ? zone.x0 : room.from[0] + 1,
    zone ? zone.x1 : room.to[0] - 1,
    zone ? zone.z0 : room.from[2] + 1,
    zone ? zone.z1 : room.to[2] - 1,
    size[0],
    size[1],
  );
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
  const rect = p.at
    ? xformRect([p.at[0], p.at[2]], facingSize(propSize(p), baseFacing), f)
    : undefined;
  const at: Vec3 | undefined =
    p.at && rect ? [rect.from[0], p.at[1] + f.offset[1], rect.from[1]] : undefined;
  return {
    ...p,
    ...(p.on ? { on: transformAnchor(p.on, f) } : {}),
    ...(needsFacing ? { facing: transformFacing(baseFacing, f) } : {}),
    facing_explicit: p.facing_explicit ?? p.facing !== undefined,
    ...(at ? { at } : {}),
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
): InteriorPropSpec => {
  const size = propSize(ast);
  const on = ast.on ?? onFallback;
  const facing = ast.facing ?? ANCHOR_FACING[on];
  return {
    id: ast.id,
    at: ast.at ?? anchorPos(room, on, facingSize(size, facing), yB, zone),
    size,
    facing,
    facing_explicit: ast.facing_explicit ?? ast.facing !== undefined,
    at_explicit: ast.at_explicit ?? ast.at !== undefined,
    mount_on: ast.mount_on ?? 'floor',
    ...(zoneId !== undefined ? { zone_id: zoneId } : {}),
    ...(groupId !== undefined ? { group_id: groupId } : {}),
    ...(ast.rotation_deg !== undefined ? { rotation_deg: ast.rotation_deg } : {}),
    ...(ast.query !== undefined ? { query: ast.query } : {}),
    ...(ast.scatter !== undefined ? { scatter: ast.scatter } : {}),
    ...(ast.model !== undefined ? { model: ast.model } : {}),
    ...(ast.against !== undefined ? { against: ast.against } : {}),
    ...(ast.arrangement !== undefined ? { arrangement: ast.arrangement } : {}),
  };
};

/** A profile a volume cannot do without. */
const namedProfile = (
  catalog: StructureCatalog,
  layer: ProfileLayer,
  name: string,
  source?: InteriorVolumeAst['source'],
): InteriorProfile => {
  const profile = catalog.interiorProfile(layer, name, source);
  if (profile) return profile;
  const detail = { pointer: layer, expected: 'a ' + layer + ' profile', actual: name };
  if (source)
    throw new StructureInputError({ ...source, ...detail, code: 'structure.invalid-profile' });
  throw new InteriorContractError(detail);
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
    profile: namedProfile(acc.catalog, 'alcove', v.alcove_kind, v.source),
    wall,
    at_u: atU ?? Math.max(0, Math.floor((span - width) / 2)),
    width_b: width,
    height_b: Math.min(acc.room.to[1] - acc.room.from[1] - 1, v.height_b ?? 3),
    ...(v.depth_16 !== undefined ? { depth_16: v.depth_16 } : {}),
    ...(v.y_offset_16 !== undefined ? { y_offset_16: v.y_offset_16 } : {}),
  };
};

const lowerStoryAst = (
  s: InteriorStoryAst,
  frame: FrameTransform,
  identity: boolean,
): InteriorStoryAst =>
  !identity && s.facing ? { ...s, facing: transformFacing(s.facing, frame) } : s;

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
    else if (sub.item === 'story')
      acc.stories.push(lowerStoryAst(sub.spec, acc.frame, acc.identity));
    else {
      const p = acc.identity ? sub.spec : xformPropAst(sub.spec, acc.frame, localOn);
      acc.props.push(convertPropAst(p, acc.room, worldOn, yB, zoneId, zone));
      acc.propSources.push(sub.spec.source);
    }
  }
};

const lowerPlatformVolume = (
  v: Extract<InteriorVolumeAst, { kind: 'platform' | 'sunken' }>,
  acc: LowerAccum,
): void => {
  const f = acc.frame;
  const baseSize: IntVec2 = v.size ?? [3, 2];
  const rect = !acc.identity && v.from ? xformRect(v.from, baseSize, f) : undefined;
  const from = rect ? ([Math.round(rect.from[0]), Math.round(rect.from[1])] as IntVec2) : v.from;
  const size: IntVec2 =
    rect?.size ??
    (!acc.identity && (f.rotate === 90 || f.rotate === 270)
      ? [baseSize[1], baseSize[0]]
      : baseSize);
  const fallbackOn = v.on ?? 'north';
  const on = acc.identity ? v.on : v.on || !v.from ? transformAnchor(fallbackOn, f) : undefined;
  const spec: Extract<InteriorVolumeSpec, { kind: 'platform' | 'sunken' }> = {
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
    ...(v.floor_pattern
      ? {
          floor_pattern: namedProfile(acc.catalog, 'floor_pattern', v.floor_pattern, v.source),
        }
      : {}),
    ...(v.trim_tile ? { trim_tile: v.trim_tile } : {}),
    ...railingOf(acc, v),
  };
  acc.volumes.push(spec);
  const zone = rectToFootprint(
    resolvePlatformRect({ bounds_from: acc.room.from, bounds_to: acc.room.to }, spec),
  );
  lowerNestedItems(
    v.nested,
    acc,
    fallbackOn,
    on ?? 'north',
    acc.room.from[1] + 1 + v.height_16 / SUBVOXEL_UNITS_PER_BLOCK,
    v.id,
    zone,
  );
};

const railingOf = (
  acc: LowerAccum,
  v: Extract<InteriorVolumeAst, { kind: 'platform' | 'sunken' | 'mezzanine' }>,
): { readonly railing?: InteriorProfile } => {
  const railing = v.railStyle
    ? acc.catalog.interiorProfile('railing', v.railStyle, v.source)
    : undefined;
  return railing ? { railing } : {};
};

const lowerPartitionVolume = (
  v: Extract<InteriorVolumeAst, { kind: 'partition' }>,
  acc: LowerAccum,
): void => {
  const f = acc.frame;
  const p = resolveLocalPartition(
    { bounds_from: acc.localRoom.from, bounds_to: acc.localRoom.to },
    v,
  );
  const ax = xformAxis(p.axis, f);
  const pt = applyFrame(p.axis === 'x' ? [0, 0, p.at_pos] : [p.at_pos, 0, 0], f);
  const mapU = (u: number) => {
    const m = applyFrame(p.axis === 'x' ? [u, 0, 0] : [0, 0, u], f);
    return ax === 'x' ? m[0] : m[2];
  };
  const flipped = isAxisFlipped(p.axis, f);
  acc.volumes.push({
    kind: 'partition',
    id: p.id,
    profile: namedProfile(acc.catalog, 'partition', p.style, v.source),
    axis: ax,
    at_pos: ax === 'x' ? pt[2] : pt[0],
    span_from: mapU(flipped ? p.span_to : p.span_from),
    span_to: mapU(flipped ? p.span_from : p.span_to),
    doorway_at: mapU(p.doorway_at + (flipped ? Math.max(0, p.doorway_width - 1) : 0)),
    doorway_width: p.doorway_width,
    ...(p.open_ratio !== undefined ? { open_ratio: p.open_ratio } : {}),
  });
};

const lowerVolumeAst = (v: InteriorVolumeAst, acc: LowerAccum): void => {
  const f = acc.frame;
  if (v.kind === 'platform' || v.kind === 'sunken') return lowerPlatformVolume(v, acc);
  if (v.kind === 'partition') return lowerPartitionVolume(v, acc);
  if (v.kind === 'alcove') {
    acc.volumes.push(lowerAlcove(v, acc, 'north'));
  } else if (v.kind === 'mezzanine') {
    const on = acc.identity ? v.on : transformFacing(v.on, f);
    const st =
      !acc.identity && v.stair_at ? applyFrame([v.stair_at[0], 0, v.stair_at[1]], f) : null;
    const yOff = resolveMezzanineYOffset(
      { bounds_from: acc.room.from, bounds_to: acc.room.to },
      v.y_offset_b,
    );
    const spec: Extract<InteriorVolumeSpec, { kind: 'mezzanine' }> = {
      kind: 'mezzanine',
      id: v.id,
      on,
      depth: v.depth,
      y_offset_b: yOff,
      ...railingOf(acc, v),
      ...(st
        ? { stair_at: [st[0], st[2]] as IntVec2 }
        : v.stair_at
          ? { stair_at: v.stair_at }
          : {}),
      ...(v.support_pillars !== undefined ? { support_pillars: v.support_pillars } : {}),
    };
    acc.volumes.push(spec);
    const zone = rectToFootprint(
      resolveMezzanineRect({ bounds_from: acc.room.from, bounds_to: acc.room.to }, spec),
    );
    lowerNestedItems(v.nested, acc, v.on, on, acc.room.from[1] + 1 + yOff, v.id, zone);
  } else if (v.kind === 'open_truss') {
    const truss = v.style
      ? namedProfile(acc.catalog, 'truss', v.style, v.source)
      : acc.profiles.truss!;
    acc.volumes.push({
      kind: 'open_truss',
      id: v.id,
      profile: truss,
      axis: acc.identity ? v.axis : xformAxis(v.axis, f),
      ...(v.bay_spacing_b !== undefined ? { bay_spacing_b: v.bay_spacing_b } : {}),
    });
  }
};

const planWallLineProp = (
  ast: InteriorPropAst,
  room: RoomBounds,
  anchor: InteriorAnchor,
  cursor: number,
) => {
  if (ast.at) return { ast, advance: 0 };
  const facing = ast.facing ?? ANCHOR_FACING[anchor];
  const [rw, rd] = facingSize(propSize(ast), facing);
  const alongX = anchor === 'north' || anchor === 'south' || anchor === 'center';
  const span = alongX ? rw : rd;
  const floorY = room.from[1] + 1;
  const base = anchorPos(room, anchor, [rw, rd], floorY);
  const maxU = (alongX ? room.to[0] : room.to[2]) - span;
  return {
    ast: {
      ...ast,
      at: (alongX
        ? [Math.min(maxU, room.from[0] + 1 + cursor), floorY, base[2]]
        : [base[0], floorY, Math.min(maxU, room.from[2] + 1 + cursor)]) as Vec3,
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
      const id = `${rawSub.spec.id}${suffix}`;
      if (rawSub.item === 'alcove') {
        acc.volumes.push(
          lowerAlcove(suffix ? { ...rawSub.spec, id } : rawSub.spec, acc, localWall),
        );
      } else if (rawSub.item === 'story') {
        const onT =
          suffix && rawSub.spec.on_target && propIds.has(rawSub.spec.on_target)
            ? `${rawSub.spec.on_target}${suffix}`
            : rawSub.spec.on_target;
        acc.stories.push(
          lowerStoryAst(
            suffix ? { ...rawSub.spec, id, ...(onT ? { on_target: onT } : {}) } : rawSub.spec,
            acc.frame,
            acc.identity,
          ),
        );
      } else {
        const { ast, advance } = planWallLineProp(
          measure(suffix ? { ...rawSub.spec, id } : rawSub.spec),
          acc.localRoom,
          anchor,
          cursor,
        );
        cursor += advance;
        acc.props.push(
          convertPropAst(
            xformPropAst(ast, acc.frame, anchor),
            acc.room,
            worldAnchor,
            acc.room.from[1] + 1,
            undefined,
            undefined,
            groupId,
          ),
        );
        acc.propSources.push(rawSub.spec.source);
      }
    }
  }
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

const draperyOpt = (d: InteriorDraperyAst): Partial<InteriorDraperySpec> => ({
  ...(d.facing !== undefined ? { facing: d.facing } : {}),
  ...(d.pleats !== undefined ? { pleats: d.pleats } : {}),
  ...(d.tieback !== undefined ? { tieback: d.tieback } : {}),
  ...(d.split_panels !== undefined ? { split_panels: d.split_panels } : {}),
  ...(d.color !== undefined ? { color: d.color } : {}),
  ...(d.tile_id !== undefined ? { tile_id: d.tile_id } : {}),
});

/** The pack profile of a drapery; only a curtain takes pleats. */
const draperyProfile = (catalog: StructureCatalog, d: InteriorDraperyAst): InteriorProfile => {
  const profile = namedProfile(catalog, 'drapery', d.kind, d.source);
  if (d.pleats === undefined || profile.form === 'curtain') return profile;
  const detail = { pointer: 'pleats', expected: 'a curtain profile', actual: d.kind };
  if (d.source)
    throw new StructureInputError({ ...d.source, ...detail, code: 'structure.invalid-profile' });
  throw new InteriorContractError(detail);
};

const lowerDrapery = (
  raw: InteriorDraperyAst,
  acc: LowerAccum,
  openings: readonly StructureOpeningMeta[],
): readonly InteriorDraperySpec[] => {
  const u = SUBVOXEL_UNITS_PER_BLOCK;
  const profile = draperyProfile(acc.catalog, raw);
  const hasExplicit = Boolean(raw.from_16 && raw.to_16);
  if (!hasExplicit && (raw.on_target === 'windows' || raw.on_target === 'doors')) {
    const d =
      !acc.identity && raw.facing
        ? { ...raw, facing: transformFacing(raw.facing, acc.frame) }
        : raw;
    const wantWindow = d.on_target === 'windows';
    return openings
      .filter((o) =>
        wantWindow
          ? o.kind === 'window' || o.kind === 'bay_window'
          : o.kind === 'door' || o.kind === 'arch',
      )
      .map((op, i) => {
        const [dx, dz] = OUTWARD[OPPOSITE[op.wall]];
        const [offX, offZ] = [dx * 9.5, dz * 9.5];
        return {
          id: `${d.id}_${i}`,
          profile,
          on_target: d.on_target,
          from_16: [op.from[0] * u + offX, (op.to[1] + 1) * u, op.from[2] * u + offZ],
          to_16: [(op.to[0] + 1) * u + offX, op.from[1] * u, (op.to[2] + 1) * u + offZ],
          sag_16: d.sag_16 ?? 4,
          ...draperyOpt(d),
          facing: op.wall,
          tieback: d.tieback ?? profile.form === 'curtain',
        };
      });
  }
  const cy16 = acc.localRoom.to[1] * u - 4;
  const midZ16 = ((acc.localRoom.from[2] + acc.localRoom.to[2] + 1) * u) / 2;
  const localFrom: Vec3 = raw.from_16 ?? [(acc.localRoom.from[0] + 1) * u + 8, cy16, midZ16];
  const localTo: Vec3 = raw.to_16 ?? [acc.localRoom.to[0] * u - 8, cy16, midZ16];
  const localFacing =
    profile.form === 'cable' || profile.form === 'pipe'
      ? resolveRoutingFacing(localFrom, localTo, raw.facing)
      : raw.facing;
  const d: InteriorDraperyAst = acc.identity
    ? raw
    : {
        ...raw,
        ...(localFacing ? { facing: transformFacing(localFacing, acc.frame) } : {}),
        from_16: xform16(localFrom, acc.frame, !hasExplicit),
        to_16: xform16(localTo, acc.frame, !hasExplicit),
        ...(!hasExplicit && raw.sag_16 === undefined ? { sag_16: 6 } : {}),
      };
  return [
    {
      id: d.id,
      profile,
      on_target: d.on_target,
      from_16: d.from_16 ?? localFrom,
      to_16: d.to_16 ?? localTo,
      sag_16: d.sag_16 ?? (hasExplicit ? 4 : 6),
      ...draperyOpt(d),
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
  const styleKey = (key: string, value: unknown) =>
    typeof value === 'string' && catalog.styles.has(value)
      ? value
      : fail('style_dna.' + key, [...catalog.styles.keys()].join(' | '), value);
  const arch = styleKey('arch', rec.arch);
  const furn = styleKey('furn', rec.furn ?? arch);
  const style = catalog.styles.get(arch)!;
  const base = style.value;
  const id = rec.mood ?? base.mood;
  const file = rec.mood === undefined ? style.file : (source?.file ?? '');
  const record = typeof id === 'string' && catalog.records.find('interior_mood', { file, id });
  if (!record) return fail('style_dna.mood', 'declared interior mood', id);
  const mood = catalog.records.binding(record);
  const organic = rec.organic ?? base.organic;
  if (typeof organic !== 'number' || !Number.isFinite(organic) || organic < 0 || organic > 1) {
    return fail('style_dna.organic', 'number in [0, 1]', organic);
  }
  return { arch, furn, mood, organic };
};

const indexRoomProps = (
  lowered: readonly InteriorPropSpec[],
  sources: readonly (InteriorPropAst['source'] | undefined)[],
  roomId: string,
): ReadonlyMap<string, InteriorPropSpec> => {
  const owners = new Map<string, InteriorPropAst['source'] | undefined>();
  const props = new Map<string, InteriorPropSpec>();
  for (let i = 0; i < lowered.length; i += 1) {
    const prop = lowered[i]!;
    if (owners.has(prop.id)) {
      const first = owners.get(prop.id);
      const second = sources[i];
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
    owners.set(prop.id, sources[i]);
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
  if (!target && s.on_target && s.on_target !== 'floor') {
    throw new StructureInputError({
      code: 'structure.interior-prop-unplaced',
      file: room.name,
      pointer: 'story ' + s.id,
      expected: 'existing supporting surface',
      actual: s.on_target,
    });
  }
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

export interface LoweredInteriorContext {
  readonly roomInput: InteriorRoomInput;
  readonly contactAoStrength?: number;
  readonly sunShaftConfig: Partial<InteriorSunShaftConfig> & { readonly enabled?: boolean };
}

/** Transforms and lowers an InteriorRoomOp in one pass into InteriorRoomInput. */
export const lowerInteriorRoomOp = (
  catalog: StructureCatalog,
  op: InteriorRoomOp,
  frame: FrameTransform,
  room: StructureRoomMeta,
  roomOpenings: readonly StructureOpeningMeta[],
  seed: number,
  measure: Measure = (ast) => ast,
  roomStairs: readonly StructureStairMeta[] = [],
  roomPalette?: InteriorRoomPalette,
): LoweredInteriorContext => {
  const dna = resolveStyleDna(catalog, op.dna ?? { arch: catalog.defaultInterior }, op.dnaSource);
  const { architecture, profiles } = resolveInteriorArchitecture(
    catalog,
    dna,
    op.architecture,
    room.program?.finish,
  );
  const identity = isIdentityFrame(frame);
  const acc: LowerAccum = {
    catalog,
    profiles,
    room,
    localRoom: identity ? room : unframeRoomBounds(room, frame),
    frame,
    identity,
    volumes: [],
    props: [],
    propSources: [],
    stories: op.stories.map((s) => lowerStoryAst(s, frame, identity)),
  };
  for (const v of op.volumes) lowerVolumeAst(v, acc);
  for (const g of op.groups) lowerWallLineGroup(g, acc, measure);
  for (const raw of op.props) {
    const p = identity ? raw : xformPropAst(raw, frame);
    acc.props.push(convertPropAst(p, room, p.on ?? 'center', room.from[1] + 1));
    acc.propSources.push(raw.source);
  }
  const propsById = indexRoomProps(acc.props, acc.propSources, room.name);
  const props = [...propsById.values()];
  if (
    profiles.ceiling?.open &&
    profiles.truss &&
    !acc.volumes.some((v) => v.kind === 'open_truss')
  ) {
    acc.volumes.push({
      kind: 'open_truss',
      id: `${room.name}_truss`,
      profile: profiles.truss,
      axis: room.to[0] - room.from[0] >= room.to[2] - room.from[2] ? 'x' : 'z',
    });
  }
  const sun = op.sunShaft;
  const sunDir =
    sun && !identity && sun.sun_dir
      ? (([lx, , lz]) => [lx, sun.sun_dir![1], lz] as const)(
          applyLinear([sun.sun_dir[0], 0, sun.sun_dir[2]], frame),
        )
      : sun?.sun_dir;
  return {
    roomInput: {
      room_id: room.name,
      kind: room.kind,
      style_dna: dna,
      architecture,
      profiles,
      bounds_from: room.from,
      bounds_to: room.to,
      openings: roomOpenings,
      volumes: acc.volumes,
      props,
      stories: acc.stories.map((s) => lowerSingleStory(s, props, propsById, room)),
      draperies: op.draperies.flatMap((d) => lowerDrapery(d, acc, roomOpenings)),
      seed,
      ...(room.program !== undefined ? { program: room.program } : {}),
      ...(roomPalette !== undefined ? { room_palette: roomPalette } : {}),
      ...(roomStairs.length > 0 ? { stairs: roomStairs } : {}),
    },
    ...(op.lighting?.contact_ao_strength !== undefined
      ? { contactAoStrength: op.lighting.contact_ao_strength }
      : {}),
    sunShaftConfig: sun
      ? {
          ...(sun.enabled !== undefined ? { enabled: sun.enabled } : {}),
          ...(sunDir !== undefined ? { sun_dir: sunDir } : {}),
          ...(sun.intensity !== undefined ? { intensity: sun.intensity } : {}),
          ...(sun.shaft_length_b !== undefined ? { shaft_length_b: sun.shaft_length_b } : {}),
        }
      : {},
  };
};

const isIdentityFrame = (f: FrameTransform): boolean =>
  f.rotate === 0 && !f.mirrorX && f.offset[0] === 0 && f.offset[1] === 0 && f.offset[2] === 0;
