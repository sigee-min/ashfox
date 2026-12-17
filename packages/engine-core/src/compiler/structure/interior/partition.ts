import { resolveMezzanineYOffset, resolvePartitionSpan } from './zoneMask';
import { defaultBlock } from '../tiles';
import { emitAlcove, emitOpenTruss } from './volume';
import { SUBVOXEL_UNITS_PER_BLOCK } from '../contract';
import { rectToFootprint, resolveMezzanineRect, resolvePlatformRect } from './shellTypes';
import { axialBox } from './shellTypes';
import { emitFloorZonePattern } from './shellFloor';
import {
  type AlcoveCarveSpec,
  type B6,
  emitRailing,
  partitionAppearance,
  type PartitionDoorway,
  type PartitionGeometry,
  pushBox,
  type VolCtx,
} from './volume';
import { type CardinalFacing, type IntVec3 } from '../../../project/structure/contract';
import {
  type InteriorRoomInput,
  type MezzanineVolumeSpec,
  type PartitionVolumeSpec,
  type PlatformVolumeSpec,
  type SubVoxelBoxIR,
} from '../contract';
import { InteriorContractError } from '../contract';
import { resolveShellTiles } from './shell';
import { type StructureCatalog } from '../tiles';

export const resolvePartitionGeometry = (
  room: InteriorRoomInput,
  spec: PartitionVolumeSpec,
): PartitionGeometry | null => {
  const span = resolvePartitionSpan(room, spec);
  if (!span) return null;
  const doorFrom = spec.doorway_at;
  const doorTo = doorFrom + spec.doorway_width;
  const [fy, cy] = [
    (room.bounds_from[1] + 1) * SUBVOXEL_UNITS_PER_BLOCK,
    room.bounds_to[1] * SUBVOXEL_UNITS_PER_BLOCK,
  ];
  const fx = spec.at_pos * SUBVOXEL_UNITS_PER_BLOCK + 7;
  if (!(doorFrom < doorTo)) return { span, fy, cy, fx, doorway: null };
  const sliding = spec.style === 'sliding_shoji' || spec.style === 'fusuma';
  const slideOff = Math.round(Math.max(0, Math.min(1, spec.open_ratio ?? 0.4)) * 10);
  const leafAt = (u: number): B6 => {
    const s0 = u * SUBVOXEL_UNITS_PER_BLOCK + slideOff;
    return axialBox(spec.axis === 'x', s0, fy, fx, s0 + 12, cy - 2, fx + 1.5);
  };
  // Travel spans the cells that actually received sliding panels, in blocks.
  const slide = sliding ? { leafAt, travel: doorTo - doorFrom } : null;
  return { span, fy, cy, fx, doorway: { from: doorFrom, to: doorTo, slide } };
};

const emitPartitionDoor = (
  c: VolCtx,
  spec: PartitionVolumeSpec,
  u: number,
  fy: number,
  doorway: PartitionDoorway,
): void => {
  const ax = spec.axis === 'x';
  const yFloorB = fy / SUBVOXEL_UNITS_PER_BLOCK;
  c.doorways.push(ax ? [u, yFloorB, spec.at_pos] : [spec.at_pos, yFloorB, u]);
  if (!doorway.slide) return;
  pushBox(
    c,
    'door',
    `pt_${spec.id}_s${u}`,
    doorway.slide.leafAt(u),
    `partition_door_${spec.style}`,
    c.screenTile ?? c.tile,
    'translucent',
  );
};

const emitPartitionSolid = (
  c: VolCtx,
  spec: PartitionVolumeSpec,
  u: number,
  fy: number,
  cy: number,
  fx: number,
): void => {
  const ax = spec.axis === 'x';
  const [u0, u1] = [u * SUBVOXEL_UNITS_PER_BLOCK, (u + 1) * SUBVOXEL_UNITS_PER_BLOCK];
  if (spec.style === 'colonnade') {
    if ((u - spec.span_from) % 2 === 0)
      pushBox(
        c,
        'divider',
        `pt_${spec.id}_c${u}`,
        axialBox(ax, u0 + 5, fy, fx - 2, u0 + 11, cy, fx + 4),
        'partition_colonnade',
      );
    return;
  }
  const top = spec.style === 'booth' ? fy + 18 : spec.style === 'screen' ? fy + 24 : cy;
  const [pTile, pLayer] = partitionAppearance(c, spec.style);
  pushBox(
    c,
    'divider',
    `pt_${spec.id}_${u}`,
    axialBox(ax, u0, fy, fx, u1, top, fx + 2),
    `partition_${spec.style}`,
    pTile,
    pLayer,
  );
};

const emitPartition = (c: VolCtx, spec: PartitionVolumeSpec): void => {
  const geometry = resolvePartitionGeometry(c.room, spec);
  if (!geometry) return;
  const {
    span: [lo, hi],
    doorway,
    fy,
    cy,
    fx,
  } = geometry;
  for (let u = lo; u <= hi; u += 1) {
    if (doorway && u >= doorway.from && u < doorway.to) emitPartitionDoor(c, spec, u, fy, doorway);
    else emitPartitionSolid(c, spec, u, fy, cy, fx);
  }
};

interface InteriorVolumeResult {
  readonly boxes: readonly SubVoxelBoxIR[];
  readonly alcove_carve_specs: readonly AlcoveCarveSpec[];
  readonly doorway_clearances: readonly IntVec3[];
  readonly sunken_cells: readonly IntVec3[];
}

/** Project a strip along an edge, using signed offsets outward from it. */
const edgeBoundsFor = (
  facing: CardinalFacing,
  [x0, z0, x1, z1]: readonly [number, number, number, number],
  inset: number,
  near: number,
  far: number,
): readonly [number, number, number, number] => {
  if (facing === 'south') return [x0 + inset, z1 + near, x1 - inset, z1 + far];
  if (facing === 'north') return [x0 + inset, z0 - far, x1 - inset, z0 - near];
  return facing === 'east'
    ? [x1 + near, z0 + inset, x1 + far, z1 - inset]
    : [x0 - far, z0 + inset, x0 - near, z1 - inset];
};

const emitPlatformBoxes = (
  c: VolCtx,
  spec: PlatformVolumeSpec,
  r: readonly [number, number, number, number],
  fy: number,
  surfY: number,
  dk: string,
): void => {
  const [px0, pz0, px1, pz1] = r;
  const isGrate = spec.floor_pattern === 'grate';
  const emit = (suffix: string, b: B6, tag: string, fixture: 'platform' | 'edge', tl = dk) =>
    pushBox(c, fixture, `vol_${spec.id}_${suffix}`, b, tag, tl, 'opaque', spec.id);
  if (spec.kind === 'platform') {
    const [sx0, sz0, sx1, sz1] = edgeBoundsFor(spec.edge_plan.step, r, 4, 0, 6);
    emit(
      'dk',
      [px0, fy, pz0, px1, isGrate ? surfY - 1 : surfY, pz1],
      'volume_platform',
      'platform',
    );
    emit(
      'st',
      [sx0, fy, sz0, sx1, fy + Math.floor(spec.height_16 / 2), sz1],
      'volume_step',
      'edge',
    );
    return;
  }
  const [pitBot, pitTop] = isGrate ? [surfY - 1.5, surfY - 1] : [surfY - 1, surfY];
  const rimBot = isGrate ? surfY - 1 : surfY;
  emit('pt', [px0 + 2, pitBot, pz0 + 2, px1 - 2, pitTop, pz1 - 2], 'volume_sunken', 'platform');
  emit('rn', [px0, rimBot, pz0, px1, fy, pz0 + 2], 'volume_sunken_rim', 'edge', c.tile);
  emit('rs', [px0, rimBot, pz1 - 2, px1, fy, pz1], 'volume_sunken_rim', 'edge', c.tile);
  emit('rw', [px0, rimBot, pz0 + 2, px0 + 2, fy, pz1 - 2], 'volume_sunken_rim', 'edge', c.tile);
  emit('re', [px1 - 2, rimBot, pz0 + 2, px1, fy, pz1 - 2], 'volume_sunken_rim', 'edge', c.tile);
};

const emitVolumeFloorPattern = (
  catalog: StructureCatalog,
  c: VolCtx,
  spec: PlatformVolumeSpec,
  rectInfo: ReturnType<typeof resolvePlatformRect>,
  rect: readonly [number, number, number, number],
  surfY: number,
): void => {
  if (!spec.floor_pattern) return;
  const tiles = resolveShellTiles(
    catalog,
    c.room.style_dna.arch,
    c.room.room_palette,
    spec.trim_tile ?? c.room.architecture.trim_tile,
  );
  const clipXZ =
    spec.kind === 'sunken'
      ? ([rect[0] + 2, rect[1] + 2, rect[2] - 2, rect[3] - 2] as const)
      : undefined;
  c.boxes.push(
    ...emitFloorZonePattern(rectToFootprint(rectInfo), surfY, spec.floor_pattern, tiles, {
      idPrefix: `vol_${spec.id}_fl`,
      zoneId: spec.id,
      ...(clipXZ ? { clipXZ } : {}),
    }),
  );
};

const recordSunkenCells = (c: VolCtx, ox: number, oz: number, w: number, d: number): void => {
  for (let z = oz; z < oz + d; z += 1)
    for (let x = ox; x < ox + w; x += 1) c.sunken.push([x, c.room.bounds_from[1], z]);
};

const emitPlatformOrSunken = (
  catalog: StructureCatalog,
  c: VolCtx,
  spec: PlatformVolumeSpec,
): void => {
  const absH = Math.abs(spec.height_16);
  const badSign =
    (spec.kind === 'platform' && spec.height_16 < 0) ||
    (spec.kind === 'sunken' && spec.height_16 > 0);
  if (absH < 4 || absH > 8 || badSign) {
    throw new InteriorContractError({
      pointer: `volume.${spec.id}.height_16`,
      expected: spec.kind === 'platform' ? '4..8' : '-8..-4',
      actual: String(spec.height_16),
    });
  }
  const iy0 = c.room.bounds_from[1] + 1;
  const rectInfo = resolvePlatformRect(c.room, spec);
  const { ox, oz, w, d } = rectInfo;
  const [fy, surfY] = [
    iy0 * SUBVOXEL_UNITS_PER_BLOCK,
    iy0 * SUBVOXEL_UNITS_PER_BLOCK + spec.height_16,
  ];
  const rect: readonly [number, number, number, number] = [
    ox * SUBVOXEL_UNITS_PER_BLOCK,
    oz * SUBVOXEL_UNITS_PER_BLOCK,
    (ox + w) * SUBVOXEL_UNITS_PER_BLOCK,
    (oz + d) * SUBVOXEL_UNITS_PER_BLOCK,
  ];
  emitPlatformBoxes(c, spec, rect, fy, surfY, spec.trim_tile ?? c.tile);
  emitVolumeFloorPattern(catalog, c, spec, rectInfo, rect, surfY);
  if (spec.kind === 'sunken') recordSunkenCells(c, ox, oz, w, d);
  if (spec.railing && spec.railing !== 'none')
    emitRailing(
      c,
      `vol_${spec.id}_rl`,
      edgeBoundsFor(spec.edge_plan.rail, rect, 0, -2, 0),
      surfY,
      spec.railing,
    );
};

const emitMezzanineSupports = (
  c: VolCtx,
  spec: MezzanineVolumeSpec,
  r: readonly [number, number, number, number],
  rPos: number,
  fy: number,
  deckBot: number,
): void => {
  if (spec.support_pillars === false) return;
  const alongX = spec.on === 'north' || spec.on === 'south';
  const [p0x, p0z, p1x, p1z] = alongX
    ? [r[0], rPos - 2, r[2] - 4, rPos - 2]
    : [rPos - 2, r[1], rPos - 2, r[3] - 4];
  pushBox(
    c,
    'pillar',
    `mez_${spec.id}_p1`,
    [p0x, fy, p0z, p0x + 4, deckBot, p0z + 4],
    'mezzanine_pillar',
  );
  pushBox(
    c,
    'pillar',
    `mez_${spec.id}_p2`,
    [p1x, fy, p1z, p1x + 4, deckBot, p1z + 4],
    'mezzanine_pillar',
  );
};

const emitMezzanine = (c: VolCtx, spec: MezzanineVolumeSpec): void => {
  const iy0 = c.room.bounds_from[1] + 1;
  const yOff = resolveMezzanineYOffset(c.room, spec.y_offset_b);
  const [deckTop, deckBot] = [
    (iy0 + yOff) * SUBVOXEL_UNITS_PER_BLOCK,
    (iy0 + yOff) * SUBVOXEL_UNITS_PER_BLOCK - 4,
  ];
  const { ox, oz, w, d } = resolveMezzanineRect(c.room, spec);
  const r = [
    ox * SUBVOXEL_UNITS_PER_BLOCK,
    oz * SUBVOXEL_UNITS_PER_BLOCK,
    (ox + w) * SUBVOXEL_UNITS_PER_BLOCK,
    (oz + d) * SUBVOXEL_UNITS_PER_BLOCK,
  ] as const;
  pushBox(
    c,
    'deck',
    `mez_${spec.id}_dk`,
    [r[0], deckBot, r[1], r[2], deckTop, r[3]],
    'volume_mezzanine',
    c.tile,
    'opaque',
    spec.id,
  );
  const alongX = spec.on === 'north' || spec.on === 'south';
  const rPos = { north: r[3] - 2, south: r[1], west: r[2] - 2, east: r[0] }[spec.on];
  const railR: readonly [number, number, number, number] = alongX
    ? [r[0], rPos, r[2], rPos + 2]
    : [rPos, r[1], rPos + 2, r[3]];
  emitRailing(c, `mez_${spec.id}_rl`, railR, deckTop, spec.railing);
  emitMezzanineSupports(c, spec, r, rPos, iy0 * SUBVOXEL_UNITS_PER_BLOCK, deckBot);
};

/** Generates sculpted spatial volumes (platform, sunken, mezzanine, open_truss, alcove, partition). */

export const buildSculptedVolumes = (
  catalog: StructureCatalog,
  room: InteriorRoomInput,
  alcoveThickWall?: ReadonlyMap<string, boolean>,
): InteriorVolumeResult => {
  const style = catalog.style(room.style_dna.arch);
  const trim = catalog.trim.profiles[style.trim_profile];
  const glazingBlock = defaultBlock(catalog.blocks, 'glazing');
  const glazingTile = catalog.blocks.get(glazingBlock.block)?.value.surface;
  if (!trim || !glazingTile) {
    throw new InteriorContractError({
      pointer: `rooms.${room.room_id}.style_dna.arch`,
      expected: 'registered trim profile and glazing block',
      actual: style.trim_profile,
    });
  }
  const c: VolCtx = {
    room,
    tile: style.timber,
    metalTile: style.furnishings.metal,
    stoneTile: style.furnishings.stone,
    screenTile: style.wall_tile,
    glazingTile,
    emissiveTile: trim.slots.opening.paneTile,
    boxes: [],
    carveSpecs: [],
    doorways: [],
    sunken: [],
  };
  for (const vol of room.volumes) {
    if (vol.kind === 'platform' || vol.kind === 'sunken') emitPlatformOrSunken(catalog, c, vol);
    else if (vol.kind === 'mezzanine') emitMezzanine(c, vol);
    else if (vol.kind === 'open_truss') emitOpenTruss(c, vol);
    else if (vol.kind === 'alcove') emitAlcove(c, vol, alcoveThickWall?.get(vol.id) ?? true);
    else if (vol.kind === 'partition') emitPartition(c, vol);
  }
  return {
    boxes: c.boxes,
    alcove_carve_specs: c.carveSpecs,
    doorway_clearances: c.doorways,
    sunken_cells: c.sunken,
  };
};
