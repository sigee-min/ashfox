import type { CardinalFacing, IntVec2 } from '../../../project/structure/contract';
import type {
  InteriorAnchor,
  InteriorStoryAst,
  InteriorSubItemAst,
  InteriorVolumeAst,
} from '../../../project/structure/interiorDef';
import type { StructureRoomMeta } from '../contract';
import { OPPOSITE } from '../gridQuery';
import {
  SUBVOXEL_UNITS_PER_BLOCK,
  type FramedInteriorVolume,
  type FramedPartitionVolume,
  type FramedPlatformVolume,
  type FramedWallLineAnchor,
  type InteriorVolumeSpec,
  type LoweredInteriorProp,
} from './contract';
import { ANCHOR_FACING, convertPropAst } from './lowerProps';
import {
  rectToFootprint,
  resolveMezzanineRect,
  resolveMezzanineYOffset,
  resolvePlatformRect,
  type ZoneFootprint,
} from './zoneRect';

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

export const lowerVolumeAst = (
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

export const lowerFramedWallLineAnchor = (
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
