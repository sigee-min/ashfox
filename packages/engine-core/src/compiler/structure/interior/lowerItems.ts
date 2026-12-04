import type { CardinalFacing, IntVec2 } from '../../../project/structure/contract';
import type {
  InteriorAnchor,
  InteriorGroupAst,
  InteriorPropAst,
  InteriorStoryAst,
  InteriorSubItemAst,
  InteriorVolumeAst,
} from '../../../project/structure/interiorDef';
import type { StructureRoomMeta } from '../contract';
import { OPPOSITE } from '../gridQuery';
import {
  SUBVOXEL_UNITS_PER_BLOCK,
  type AlcoveKind,
  type InteriorArchitectureSpec,
  type InteriorPropSpec,
  type InteriorVolumeSpec,
  type PartitionStyle,
  type RailingStyle,
  type StyleDnaArch,
  type TrussStyle,
} from './contract';
import { expandCompositeGrouping, isCompositeGroupingKind } from './groupings';
import {
  ANCHOR_FACING,
  convertPropAst,
  placeWallLineProp,
  resolvePropSize,
  scopeGroupSubItem,
} from './lowerProps';
import {
  rectToFootprint,
  resolveMezzanineRect,
  resolveMezzanineYOffset,
  resolvePlatformRect,
  type ZoneFootprint,
} from './zoneRect';

const GROUP_SEAT_KINDS = new Set([
  'chair',
  'swivel_chair',
  'sofa',
  'sofas',
  'cushion',
  'cushions',
  'stool',
]);

const GROUP_FOCAL_KINDS = new Set([
  'table',
  'tables',
  'low_table',
  'dining_set',
  'counter',
  'l_counter',
  'terminal',
  'terminals',
  'console_terminal',
  'holo_screen',
  'fireplace',
]);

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
    alcove_kind: v.alcove_kind as AlcoveKind,
    wall,
    at_u: v.at_u ?? Math.max(0, Math.floor((span - width) / 2)),
    width_b: width,
    height_b: Math.min(room.to[1] - room.from[1] - 1, v.height_b ?? 3),
    ...(v.depth_16 !== undefined ? { depth_16: v.depth_16 } : {}),
    ...(v.y_offset_16 !== undefined ? { y_offset_16: v.y_offset_16 } : {}),
  };
};

const lowerNestedProp = (
  spec: InteriorPropAst,
  room: StructureRoomMeta,
  on: InteriorAnchor,
  yB: number,
  arch: StyleDnaArch,
  zoneId: string | undefined,
  props: InteriorPropSpec[],
  stories: InteriorStoryAst[],
  zone?: ZoneFootprint,
  groupId?: string,
): void => {
  if (isCompositeGroupingKind(spec.kind)) {
    const exp = expandCompositeGrouping(spec, room, on, yB, arch, zoneId, zone);
    props.push(...exp.props);
    stories.push(...exp.stories);
    return;
  }
  const converted = convertPropAst(spec, room, on, yB, zoneId, zone, groupId);
  if (converted) props.push(converted);
};

const lowerNestedItems = (
  items: readonly InteriorSubItemAst[],
  room: StructureRoomMeta,
  on: InteriorAnchor,
  yB: number,
  arch: StyleDnaArch,
  zoneId: string | undefined,
  volumes: InteriorVolumeSpec[],
  props: InteriorPropSpec[],
  stories: InteriorStoryAst[],
  zone?: ZoneFootprint,
): void => {
  const fallbackWall = OPPOSITE[ANCHOR_FACING[on]];
  for (const sub of items) {
    if (sub.item === 'alcove') volumes.push(convertAlcoveAst(sub.spec, room, fallbackWall));
    else if (sub.item === 'story') stories.push(sub.spec);
    else lowerNestedProp(sub.spec, room, on, yB, arch, zoneId, props, stories, zone);
  }
};

const lowerPlatformVolume = (
  v: Extract<InteriorVolumeAst, { kind: 'platform' | 'sunken' }>,
  room: StructureRoomMeta,
  arch: StyleDnaArch,
  volumes: InteriorVolumeSpec[],
  props: InteriorPropSpec[],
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
    ...(v.step_facing ? { step_facing: v.step_facing } : {}),
    ...(v.floor_pattern
      ? {
          floor_pattern: v.floor_pattern as InteriorArchitectureSpec['floor_pattern'],
        }
      : {}),
    ...(v.trim_tile ? { trim_tile: v.trim_tile } : {}),
    ...(v.railing ? { railing: v.railing as RailingStyle } : {}),
  };
  volumes.push(volSpec);
  const zone = rectToFootprint(
    resolvePlatformRect({ bounds_from: room.from, bounds_to: room.to }, volSpec),
  );
  lowerNestedItems(v.nested, room, v.on ?? 'north', yB, arch, v.id, volumes, props, stories, zone);
};

const lowerMezzanineVolume = (
  v: Extract<InteriorVolumeAst, { kind: 'mezzanine' }>,
  room: StructureRoomMeta,
  arch: StyleDnaArch,
  volumes: InteriorVolumeSpec[],
  props: InteriorPropSpec[],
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
    railing: v.railing as RailingStyle,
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
    arch,
    v.id,
    volumes,
    props,
    stories,
    zone,
  );
};

const lowerPartitionVolume = (
  v: Extract<InteriorVolumeAst, { kind: 'partition' }>,
  room: StructureRoomMeta,
): Extract<InteriorVolumeSpec, { kind: 'partition' }> => {
  const ax = v.axis === 'x';
  const spanFrom = v.span_from ?? (ax ? room.from[0] + 1 : room.from[2] + 1);
  const spanTo = v.span_to ?? (ax ? room.to[0] - 1 : room.to[2] - 1);
  const mid = Math.floor((ax ? room.from[2] + room.to[2] : room.from[0] + room.to[0]) / 2);
  return {
    kind: 'partition',
    id: v.id,
    style: v.style as PartitionStyle,
    axis: v.axis,
    at_pos: v.at_pos > 0 ? v.at_pos : mid,
    span_from: spanFrom,
    span_to: spanTo,
    ...(v.doorway_at !== undefined ? { doorway_at: v.doorway_at } : {}),
    ...(v.doorway_width !== undefined ? { doorway_width: v.doorway_width } : {}),
    ...(v.open_ratio !== undefined ? { open_ratio: v.open_ratio } : {}),
  };
};

export const lowerVolumeAst = (
  v: InteriorVolumeAst,
  room: StructureRoomMeta,
  volumes: InteriorVolumeSpec[],
  props: InteriorPropSpec[],
  stories: InteriorStoryAst[],
  arch: StyleDnaArch = 'rustic',
): void => {
  if (v.kind === 'platform' || v.kind === 'sunken') {
    lowerPlatformVolume(v, room, arch, volumes, props, stories);
  } else if (v.kind === 'mezzanine') {
    lowerMezzanineVolume(v, room, arch, volumes, props, stories);
  } else if (v.kind === 'open_truss') {
    volumes.push({
      kind: 'open_truss',
      id: v.id,
      style: v.style as TrussStyle,
      axis: v.axis,
      ...(v.bay_spacing_b !== undefined ? { bay_spacing_b: v.bay_spacing_b } : {}),
      ...(v.ridge_height_16 !== undefined ? { ridge_height_16: v.ridge_height_16 } : {}),
      ...(v.chord_thickness_16 !== undefined ? { chord_thickness_16: v.chord_thickness_16 } : {}),
    });
  } else if (v.kind === 'alcove') {
    volumes.push(convertAlcoveAst(v, room, 'north'));
  } else if (v.kind === 'partition') {
    volumes.push(lowerPartitionVolume(v, room));
  }
};

const isCardinal = (on?: InteriorAnchor): on is CardinalFacing =>
  on === 'north' || on === 'south' || on === 'east' || on === 'west';

const seatCoordsOnSide = (
  side: CardinalFacing,
  fx: number,
  fz: number,
  fw: number,
  fd: number,
  sw: number,
  sd: number,
): readonly [number, number] => {
  if (side === 'east') return [fx + fw, fz];
  if (side === 'west') return [fx - sw, fz];
  if (side === 'south') return [fx, fz + fd];
  return [fx, fz - sd];
};

const placeSeatRelativeToFocal = (
  seatAst: InteriorPropAst,
  focal: InteriorPropSpec,
  room: StructureRoomMeta,
  floorY: number,
  groupId: string,
): InteriorPropSpec | null => {
  const [fwB, fdB] = focal.size ?? [1, 1];
  const [fw, fd] = focal.facing === 'east' || focal.facing === 'west' ? [fdB, fwB] : [fwB, fdB];
  const [swB, sdB] = resolvePropSize(seatAst);
  const [ix0, ix1, iz0, iz1] = [room.from[0] + 1, room.to[0] - 1, room.from[2] + 1, room.to[2] - 1];
  const sides: CardinalFacing[] = isCardinal(seatAst.on)
    ? [seatAst.on, ...(['south', 'east', 'west', 'north'] as const).filter((s) => s !== seatAst.on)]
    : ['south', 'east', 'west', 'north'];
  for (const side of sides) {
    const face = OPPOSITE[side];
    const [sw, sd] = face === 'east' || face === 'west' ? [sdB, swB] : [swB, sdB];
    const [sx, sz] = seatCoordsOnSide(side, focal.at[0], focal.at[2], fw, fd, sw, sd);
    if (sx < ix0 || sx + sw - 1 > ix1 || sz < iz0 || sz + sd - 1 > iz1) continue;
    const facingExplicit = seatAst.facing_explicit ?? seatAst.facing !== undefined;
    return convertPropAst(
      {
        ...seatAst,
        at: [sx, floorY, sz],
        facing: seatAst.facing ?? face,
        facing_explicit: facingExplicit,
      },
      room,
      side,
      floorY,
      undefined,
      undefined,
      groupId,
    );
  }
  return convertPropAst(
    seatAst,
    room,
    seatAst.on ?? 'center',
    floorY,
    undefined,
    undefined,
    groupId,
  );
};

const lowerWallLineItems = (
  scoped: readonly InteriorSubItemAst[],
  room: StructureRoomMeta,
  anchor: InteriorAnchor,
  floorY: number,
  arch: StyleDnaArch,
  groupId: string,
  volumes: InteriorVolumeSpec[],
  props: InteriorPropSpec[],
  stories: InteriorStoryAst[],
): void => {
  let cursor = 0;
  for (const sub of scoped) {
    if (sub.item !== 'prop') {
      lowerNestedItems([sub], room, anchor, floorY, arch, undefined, volumes, props, stories);
      continue;
    }
    if (!sub.spec.at && !isCompositeGroupingKind(sub.spec.kind)) {
      const res = placeWallLineProp(sub.spec, room, anchor, cursor, floorY);
      if (res.prop) props.push({ ...res.prop, group_id: groupId });
      cursor += res.advance;
    } else {
      lowerNestedProp(
        sub.spec,
        room,
        anchor,
        floorY,
        arch,
        undefined,
        props,
        stories,
        undefined,
        groupId,
      );
    }
  }
};

const lowerFocalGroupItems = (
  scoped: readonly InteriorSubItemAst[],
  room: StructureRoomMeta,
  anchor: InteriorAnchor,
  floorY: number,
  arch: StyleDnaArch,
  groupId: string,
  volumes: InteriorVolumeSpec[],
  props: InteriorPropSpec[],
  stories: InteriorStoryAst[],
): void => {
  let focalProp: InteriorPropSpec | undefined;
  const deferredSeats: InteriorPropAst[] = [];
  for (const sub of scoped) {
    if (sub.item !== 'prop') {
      lowerNestedItems([sub], room, anchor, floorY, arch, undefined, volumes, props, stories);
      continue;
    }
    if (GROUP_SEAT_KINDS.has(sub.spec.kind) && !sub.spec.at) {
      deferredSeats.push(sub.spec);
      continue;
    }
    const before = props.length;
    lowerNestedProp(
      sub.spec,
      room,
      anchor,
      floorY,
      arch,
      undefined,
      props,
      stories,
      undefined,
      groupId,
    );
    if (!focalProp) focalProp = props.slice(before).find((p) => GROUP_FOCAL_KINDS.has(p.kind));
  }
  for (const seat of deferredSeats) {
    const conv = focalProp
      ? placeSeatRelativeToFocal(seat, focalProp, room, floorY, groupId)
      : convertPropAst(seat, room, anchor, floorY, undefined, undefined, groupId);
    if (conv) props.push(conv);
  }
};

const lowerAnchoredGroupAnchor = (
  group: InteriorGroupAst,
  anchor: InteriorAnchor,
  aIdx: number,
  room: StructureRoomMeta,
  arch: StyleDnaArch,
  volumes: InteriorVolumeSpec[],
  props: InteriorPropSpec[],
  stories: InteriorStoryAst[],
): void => {
  const floorY = room.from[1] + 1;
  const suffix = group.on.length > 1 ? `@${anchor}_${aIdx}` : '';
  const groupId = `${group.id}${suffix}`;
  const propIds = new Set(group.items.filter((i) => i.item === 'prop').map((i) => i.spec.id));
  const scoped = group.items.map((sub) => (suffix ? scopeGroupSubItem(sub, suffix, propIds) : sub));
  if (group.kind === 'wall_line') {
    lowerWallLineItems(scoped, room, anchor, floorY, arch, groupId, volumes, props, stories);
  } else {
    lowerFocalGroupItems(scoped, room, anchor, floorY, arch, groupId, volumes, props, stories);
  }
};

export const lowerGroupProps = (
  group: InteriorGroupAst,
  room: StructureRoomMeta,
  volumes: InteriorVolumeSpec[],
  props: InteriorPropSpec[],
  stories: InteriorStoryAst[],
  arch: StyleDnaArch = 'rustic',
): void => {
  group.on.forEach((anchor, aIdx) =>
    lowerAnchoredGroupAnchor(group, anchor, aIdx, room, arch, volumes, props, stories),
  );
};
