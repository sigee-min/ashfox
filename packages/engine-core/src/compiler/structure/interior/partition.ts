import { resolvePartitionSpan } from './occupancy';
import { resolveMezzanineYOffset } from './shellTypes';
import { type StructureCatalog } from '../tiles';
import {
  emitAlcove,
  emitRailing,
  pushBox,
  type AlcoveCarveSpec,
  type B6,
  type VolCtx,
} from './volume';
import {
  SUBVOXEL_UNITS_PER_BLOCK,
  type InteriorRoomInput,
  type MezzanineVolumeSpec,
  type PartitionVolumeSpec,
  type PlatformVolumeSpec,
  type SubVoxelBoxIR,
  InteriorContractError,
} from '../contract';
import { rectToFootprint, resolveMezzanineRect, resolvePlatformRect, axialBox } from './shellTypes';
import { floorBoxes } from './shellFloor';
import { clipByColumns, paintBox, partBoxes } from './profileShell';
import { type CardinalFacing, type IntVec3 } from '../../../project/structure/contract';
import { ceilingBoxes, resolveSurfaces, roomPaint } from './shell';

const U = SUBVOXEL_UNITS_PER_BLOCK;

interface PartitionGeometry {
  readonly span: readonly [number, number];
  readonly fy: number;
  readonly cy: number;
  readonly fx: number;
  readonly doorway: {
    readonly from: number;
    /** Exclusive end of the resolved doorway. */
    readonly to: number;
    /** A profile with door boxes slides them along the opening. */
    readonly slide: {
      readonly leafAt: (u: number) => B6;
      readonly slideOff: number;
      readonly travel: number;
    } | null;
  } | null;
}

/** Resolves the run of a partition and the leaf that slides across its doorway. */
export const resolvePartitionGeometry = (
  room: InteriorRoomInput,
  spec: PartitionVolumeSpec,
): PartitionGeometry | null => {
  const span = resolvePartitionSpan(room, spec);
  if (!span) return null;
  const doorFrom = spec.doorway_at;
  const doorTo = doorFrom + spec.doorway_width;
  const [fy, cy] = [(room.bounds_from[1] + 1) * U, room.bounds_to[1] * U];
  const fx = spec.at_pos * U + 7;
  if (!(doorFrom < doorTo)) return { span, fy, cy, fx, doorway: null };
  const leaf = partBoxes(spec.profile.parts, [U, cy - fy, 0]).find((b) => b.part.role === 'door');
  if (!leaf) return { span, fy, cy, fx, doorway: { from: doorFrom, to: doorTo, slide: null } };
  const slideOff = Math.round(Math.max(0, Math.min(1, spec.open_ratio ?? 0.4)) * 10);
  const [u0, y0, v0, u1, y1, v1] = leaf.at;
  const leafAt = (u: number): B6 => {
    const s0 = u * U + slideOff;
    return axialBox(spec.axis === 'x', s0 + u0, fy + y0, fx + v0, s0 + u1, fy + y1, fx + v1);
  };
  // Travel spans the cells that actually received sliding panels, in blocks.
  const slide = { leafAt, slideOff, travel: doorTo - doorFrom };
  return { span, fy, cy, fx, doorway: { from: doorFrom, to: doorTo, slide } };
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
  const ax = spec.axis === 'x';
  const slide = doorway?.slide;
  const leaf: SubVoxelBoxIR['leaf'] =
    slide && doorway
      ? {
          id: 'partition/' + c.room.room_id + '/' + spec.id,
          motion: 'slide',
          axis: ax ? [1, 0, 0] : [0, 0, 1],
          rest: slide.slideOff,
          role: 'interior',
          pivot: ax ? [doorway.from * U, fy, fx] : [fx, fy, doorway.from * U],
        }
      : undefined;
  const tag = `partition_${spec.profile.name}`;
  const inDoorway = (u: number) => Boolean(doorway && u >= doorway.from && u < doorway.to);
  const run = partBoxes(spec.profile.parts, [(hi + 1 - lo) * U, cy - fy, 0]);
  for (const box of run.filter((b) => b.part.role !== 'door')) {
    const [u0, y0, v0, u1, y1, v1] = box.at;
    const bounds = axialBox(ax, lo * U + u0, fy + y0, fx + v0, lo * U + u1, fy + y1, fx + v1);
    const id = `pt_${spec.id}_${box.key}`;
    const solid = paintBox(box, bounds, c.paint, { id, tag, fixture: 'divider', solid: true });
    c.boxes.push(...clipByColumns(solid, (x, z) => inDoorway(ax ? x : z)));
  }
  if (!doorway) return;
  const yFloorB = fy / U;
  for (let u = Math.max(lo, doorway.from); u <= Math.min(hi, doorway.to - 1); u += 1) {
    c.doorways.push(ax ? [u, yFloorB, spec.at_pos] : [spec.at_pos, yFloorB, u]);
    if (!doorway.slide) continue;
    for (const box of run.filter((b) => b.part.role === 'door').slice(0, 1)) {
      const spec16 = { id: `pt_${spec.id}_s${u}`, tag, fixture: 'door', solid: true } as const;
      c.boxes.push({ ...paintBox(box, doorway.slide.leafAt(u), c.paint, spec16), leaf });
    }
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
  const isGrate = spec.floor_pattern?.parts.some((part) => part.role === 'grate') ?? false;
  const emit = (suffix: string, b: B6, tag: string, fixture: 'platform' | 'edge', tl = dk) =>
    pushBox(c, fixture, `vol_${spec.id}_${suffix}`, b, tag, tl, spec.id);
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
  const surfaces = resolveSurfaces(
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
    ...floorBoxes(spec.floor_pattern, { ...c.paint, surfaces }, rectToFootprint(rectInfo), surfY, {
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
  if (spec.railing)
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
    spec.id,
  );
  const alongX = spec.on === 'north' || spec.on === 'south';
  const rPos = { north: r[3] - 2, south: r[1], west: r[2] - 2, east: r[0] }[spec.on];
  const railR: readonly [number, number, number, number] = alongX
    ? [r[0], rPos, r[2], rPos + 2]
    : [rPos, r[1], rPos + 2, r[3]];
  if (spec.railing) emitRailing(c, `mez_${spec.id}_rl`, railR, deckTop, spec.railing);
  emitMezzanineSupports(c, spec, r, rPos, iy0 * SUBVOXEL_UNITS_PER_BLOCK, deckBot);
};

/** Generates sculpted spatial volumes (platform, sunken, mezzanine, open_truss, alcove, partition). */

export const buildSculptedVolumes = (
  catalog: StructureCatalog,
  room: InteriorRoomInput,
  alcoveThickWall?: ReadonlyMap<string, boolean>,
): InteriorVolumeResult => {
  const c: VolCtx = {
    room,
    paint: roomPaint(catalog, room),
    tile: catalog.style(room.style_dna.arch).timber,
    boxes: [],
    carveSpecs: [],
    doorways: [],
    sunken: [],
  };
  for (const vol of room.volumes) {
    if (vol.kind === 'platform' || vol.kind === 'sunken') emitPlatformOrSunken(catalog, c, vol);
    else if (vol.kind === 'mezzanine') emitMezzanine(c, vol);
    else if (vol.kind === 'alcove') emitAlcove(c, vol, alcoveThickWall?.get(vol.id) ?? true);
    else if (vol.kind === 'partition') emitPartition(c, vol);
    else if (vol.kind === 'open_truss') {
      c.boxes.push(
        ...ceilingBoxes(room, vol.profile, c.paint, {
          along: vol.axis,
          ...(vol.bay_spacing_b !== undefined ? { spacing: vol.bay_spacing_b } : {}),
          id: `tr_${vol.id}`,
          tag: 'truss',
          fixture: 'truss',
          solid: true,
        }),
      );
    }
  }
  return {
    boxes: c.boxes,
    alcove_carve_specs: c.carveSpecs,
    doorway_clearances: c.doorways,
    sunken_cells: c.sunken,
  };
};
