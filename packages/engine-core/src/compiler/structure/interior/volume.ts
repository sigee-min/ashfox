import type { CardinalFacing, IntVec3 } from '../../../project/structure/contract';
import type {
  InteriorRoomInput,
  MezzanineVolumeSpec,
  PlatformVolumeSpec,
  StyleDnaArch,
  SubVoxelBoxIR,
} from './contract';
import { InteriorContractError } from './styleDna';
import {
  U,
  emitAlcove,
  emitOpenTruss,
  emitPartition,
  emitRailing,
  pushBox,
  pushZone,
  type AlcoveCarveSpec,
  type B6,
  type VolCtx,
  type VolumeZoneSurface,
} from './volumeOps';
import { resolveShellTiles } from './shell';
import { emitFloorZonePattern } from './shellFloor';
import {
  rectToFootprint,
  resolveMezzanineRect,
  resolveMezzanineYOffset,
  resolvePlatformRect,
} from './zoneRect';

interface InteriorVolumeResult {
  readonly boxes: readonly SubVoxelBoxIR[];
  readonly zone_surfaces: readonly VolumeZoneSurface[];
  readonly alcove_carves: readonly IntVec3[];
  readonly alcove_carve_specs: readonly AlcoveCarveSpec[];
  readonly doorway_clearances: readonly IntVec3[];
  readonly sunken_cells: readonly IntVec3[];
}

const ARCH_TIMBER: Readonly<Record<StyleDnaArch, string>> = {
  rustic: 'timber_trim',
  japanese: 'birch_planks',
  modern: 'dark_oak_planks',
  scifi: 'iron_flue',
  gothic: 'deepslate_bricks',
  desert: 'oak_planks',
  industrial: 'iron_block',
  nordic: 'spruce_planks',
};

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
  const emit = (suffix: string, b: B6, tag: string, tl = dk) =>
    pushBox(c, `vol_${spec.id}_${suffix}`, b, tag, tl, 'opaque', spec.id);
  if (spec.kind === 'platform') {
    const [sx0, sz0, sx1, sz1] = edgeBoundsFor(spec.edge_plan.step, r, 4, 0, 6);
    emit('dk', [px0, fy, pz0, px1, isGrate ? surfY - 1 : surfY, pz1], 'volume_platform');
    emit('st', [sx0, fy, sz0, sx1, fy + Math.floor(spec.height_16 / 2), sz1], 'volume_step');
    return;
  }
  const [pitBot, pitTop] = isGrate ? [surfY - 1.5, surfY - 1] : [surfY - 1, surfY];
  const rimBot = isGrate ? surfY - 1 : surfY;
  emit('pt', [px0 + 2, pitBot, pz0 + 2, px1 - 2, pitTop, pz1 - 2], 'volume_sunken');
  emit('rn', [px0, rimBot, pz0, px1, fy, pz0 + 2], 'volume_sunken_rim', c.tile);
  emit('rs', [px0, rimBot, pz1 - 2, px1, fy, pz1], 'volume_sunken_rim', c.tile);
  emit('rw', [px0, rimBot, pz0 + 2, px0 + 2, fy, pz1 - 2], 'volume_sunken_rim', c.tile);
  emit('re', [px1 - 2, rimBot, pz0 + 2, px1, fy, pz1 - 2], 'volume_sunken_rim', c.tile);
};

const emitVolumeFloorPattern = (
  c: VolCtx,
  spec: PlatformVolumeSpec,
  rectInfo: ReturnType<typeof resolvePlatformRect>,
  rect: readonly [number, number, number, number],
  surfY: number,
): void => {
  if (!spec.floor_pattern) return;
  const tiles = resolveShellTiles(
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

const emitPlatformOrSunken = (c: VolCtx, spec: PlatformVolumeSpec): void => {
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
  const [fy, surfY] = [iy0 * U, iy0 * U + spec.height_16];
  const rect: readonly [number, number, number, number] = [
    ox * U,
    oz * U,
    (ox + w) * U,
    (oz + d) * U,
  ];
  emitPlatformBoxes(c, spec, rect, fy, surfY, spec.trim_tile ?? c.tile);
  emitVolumeFloorPattern(c, spec, rectInfo, rect, surfY);
  if (spec.kind === 'sunken') recordSunkenCells(c, ox, oz, w, d);
  if (spec.railing && spec.railing !== 'none')
    emitRailing(
      c,
      `vol_${spec.id}_rl`,
      edgeBoundsFor(spec.edge_plan.rail, rect, 0, -2, 0),
      surfY,
      spec.railing,
    );
  pushZone(c, spec.id, spec.kind, ox, ox + w - 1, oz, oz + d - 1, surfY);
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
  pushBox(c, `mez_${spec.id}_p1`, [p0x, fy, p0z, p0x + 4, deckBot, p0z + 4], 'mezzanine_pillar');
  pushBox(c, `mez_${spec.id}_p2`, [p1x, fy, p1z, p1x + 4, deckBot, p1z + 4], 'mezzanine_pillar');
};

const emitMezzanine = (c: VolCtx, spec: MezzanineVolumeSpec): void => {
  const iy0 = c.room.bounds_from[1] + 1;
  const yOff = resolveMezzanineYOffset(c.room, spec.y_offset_b);
  const [deckTop, deckBot] = [(iy0 + yOff) * U, (iy0 + yOff) * U - 4];
  const rect = resolveMezzanineRect(c.room, spec);
  const [ox0, ox1, oz0, oz1] = [rect.ox, rect.ox + rect.w - 1, rect.oz, rect.oz + rect.d - 1];
  const r: readonly [number, number, number, number] = [
    ox0 * U,
    oz0 * U,
    (ox1 + 1) * U,
    (oz1 + 1) * U,
  ];
  pushBox(
    c,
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
  emitMezzanineSupports(c, spec, r, rPos, iy0 * U, deckBot);
  pushZone(c, spec.id, 'mezzanine', ox0, ox1, oz0, oz1, deckTop);
};

/** Generates sculpted spatial volumes (platform, sunken, mezzanine, open_truss, alcove, partition). */
export const buildSculptedVolumes = (
  room: InteriorRoomInput,
  alcoveThickWall?: ReadonlyMap<string, boolean>,
): InteriorVolumeResult => {
  const c: VolCtx = {
    room,
    tile: ARCH_TIMBER[room.style_dna.arch],
    boxes: [],
    zones: [],
    carves: [],
    carveSpecs: [],
    doorways: [],
    sunken: [],
  };
  for (const vol of room.volumes) {
    if (vol.kind === 'platform' || vol.kind === 'sunken') emitPlatformOrSunken(c, vol);
    else if (vol.kind === 'mezzanine') emitMezzanine(c, vol);
    else if (vol.kind === 'open_truss') emitOpenTruss(c, vol);
    else if (vol.kind === 'alcove') emitAlcove(c, vol, alcoveThickWall?.get(vol.id) ?? true);
    else if (vol.kind === 'partition') emitPartition(c, vol);
  }
  return {
    boxes: c.boxes,
    zone_surfaces: c.zones,
    alcove_carves: c.carves,
    alcove_carve_specs: c.carveSpecs,
    doorway_clearances: c.doorways,
    sunken_cells: c.sunken,
  };
};
