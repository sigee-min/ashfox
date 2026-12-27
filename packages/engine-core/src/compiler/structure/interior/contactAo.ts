import { boxYawCosSin, rotateBoxCorner, rotatedBoxBounds16 } from './propFootprint';
import type { CompiledAnchor } from '../../../hooks/contract';
import type { Vec3 } from '../../../model/identity';
import { linearTintFromHex } from '../../../textures/colorSpace';
import { clamp01 } from '@ashfox/internal-contracts';
import {
  type CompiledInteriorRoom,
  type InteriorSubVoxelIR,
  type StructureLightingField,
  SUBVOXEL_UNITS_PER_BLOCK,
  type SubVoxelBoxIR,
} from '../contract';
import {
  boxContactOcclusion,
  CONTACT_VISIBILITY_REACH_M,
  FACE_BASIS,
  FACE_CORNER_TABLE,
  finalizeContactVisibility,
  sampleSkyVisibilitySmooth,
  type OrientedOccluderBox,
} from '../mesh/lighting';
import { cavityLightScale, DIRS6 } from '../spatial';

const U = SUBVOXEL_UNITS_PER_BLOCK;
const INV_U = 1 / U;

/** Reach of the physical contact occlusion field in 1/16 sub-voxel units (`referenceScaleM`). */
const OCCLUSION_RADIUS_16 = CONTACT_VISIBILITY_REACH_M * U;

interface CasterEntry {
  readonly box: SubVoxelBoxIR;
  readonly occBox: OrientedOccluderBox;
  readonly cos: number;
  readonly negSin: number;
  readonly minX: number;
  readonly minY: number;
  readonly minZ: number;
  readonly maxX: number;
  readonly maxY: number;
  readonly maxZ: number;
}

const buildCasterEntry = (box: SubVoxelBoxIR): CasterEntry => {
  const [cos, sin] = boxYawCosSin(box.rotation_y_deg);
  const [minX, minZ, maxX, maxZ] = rotatedBoxBounds16(box);
  const occBox: OrientedOccluderBox = {
    from: [box.from_16[0] * INV_U, box.from_16[1] * INV_U, box.from_16[2] * INV_U],
    to: [box.to_16[0] * INV_U, box.to_16[1] * INV_U, box.to_16[2] * INV_U],
    ...(box.pivot_16
      ? {
          pivot: [
            box.pivot_16[0] * INV_U,
            box.pivot_16[1] * INV_U,
            box.pivot_16[2] * INV_U,
          ] as const,
        }
      : {}),
    cos,
    negSin: -sin,
  };
  return {
    box,
    occBox,
    cos,
    negSin: -sin,
    minX: minX - OCCLUSION_RADIUS_16,
    minY: box.from_16[1] - OCCLUSION_RADIUS_16,
    minZ: minZ - OCCLUSION_RADIUS_16,
    maxX: maxX + OCCLUSION_RADIUS_16,
    maxY: box.to_16[1] + OCCLUSION_RADIUS_16,
    maxZ: maxZ + OCCLUSION_RADIUS_16,
  };
};

const CASTER_CELL_SIZE = 16;

const CASTER_CELL_BIAS = 2048;

const CASTER_CELL_STRIDE = 4096;

const casterCellKey = (cx: number, cy: number, cz: number): number =>
  cx +
  CASTER_CELL_BIAS +
  (cy + CASTER_CELL_BIAS) * CASTER_CELL_STRIDE +
  (cz + CASTER_CELL_BIAS) * CASTER_CELL_STRIDE * CASTER_CELL_STRIDE;

const buildCasterGrid = (
  casters: readonly CasterEntry[],
): ReadonlyMap<number, readonly CasterEntry[]> => {
  const grid = new Map<number, CasterEntry[]>();
  for (const c of casters) {
    const x0 = Math.floor(c.minX / CASTER_CELL_SIZE);
    const x1 = Math.floor(c.maxX / CASTER_CELL_SIZE);
    const y0 = Math.floor(c.minY / CASTER_CELL_SIZE);
    const y1 = Math.floor(c.maxY / CASTER_CELL_SIZE);
    const z0 = Math.floor(c.minZ / CASTER_CELL_SIZE);
    const z1 = Math.floor(c.maxZ / CASTER_CELL_SIZE);
    insertCasterCells(grid, c, x0, x1, y0, y1, z0, z1);
  }
  return grid;
};

const insertCasterCells = (
  grid: Map<number, CasterEntry[]>,
  c: CasterEntry,
  x0: number,
  x1: number,
  y0: number,
  y1: number,
  z0: number,
  z1: number,
): void => {
  for (let cz = z0; cz <= z1; cz += 1) {
    for (let cy = y0; cy <= y1; cy += 1) {
      for (let cx = x0; cx <= x1; cx += 1) {
        const key = casterCellKey(cx, cy, cz);
        let bucket = grid.get(key);
        if (!bucket) {
          bucket = [];
          grid.set(key, bucket);
        }
        bucket.push(c);
      }
    }
  }
};

const casterDistSq16 = (c: CasterEntry, x16: number, y16: number, z16: number): number => {
  if (
    x16 < c.minX ||
    x16 > c.maxX ||
    y16 < c.minY ||
    y16 > c.maxY ||
    z16 < c.minZ ||
    z16 > c.maxZ
  ) {
    return Infinity;
  }
  let lx = x16;
  let lz = z16;
  if (c.box.pivot_16 && (c.negSin !== 0 || c.cos !== 1)) {
    const px = c.box.pivot_16[0];
    const pz = c.box.pivot_16[2];
    const rx = x16 - px;
    const rz = z16 - pz;
    lx = px + rx * c.cos - rz * c.negSin;
    lz = pz + rx * c.negSin + rz * c.cos;
  }
  const dx = Math.max(0, c.box.from_16[0] - lx, lx - c.box.to_16[0]);
  const dy = Math.max(0, c.box.from_16[1] - y16, y16 - c.box.to_16[1]);
  const dz = Math.max(0, c.box.from_16[2] - lz, lz - c.box.to_16[2]);
  return dx * dx + dy * dy + dz * dz;
};

/**
 * Single oriented hemispherical contact-visibility evaluation per receiver corner in physical
 * metres, bounded by `ART_DIRECTION_CONTACT.referenceScaleM` and floored at `minVisibility`.
 */
const sampleContactVisibility = (
  grid: Pick<ReadonlyMap<number, readonly CasterEntry[]>, 'get'>,
  aoStrength: number,
  pt: Vec3,
  nrm: Vec3,
  skipId: string,
): number => {
  const [px, py, pz] = pt;
  const casters = grid.get(
    casterCellKey(
      Math.floor(px / CASTER_CELL_SIZE),
      Math.floor(py / CASTER_CELL_SIZE),
      Math.floor(pz / CASTER_CELL_SIZE),
    ),
  );
  if (!casters) return 1;
  const mx = px * INV_U;
  const my = py * INV_U;
  const mz = pz * INV_U;
  const [nx, ny, nz] = nrm;
  let occ = 0;
  for (let i = 0; i < casters.length; i += 1) {
    const c = casters[i]!;
    if (c.box.id === skipId) continue;
    occ += boxContactOcclusion(c.occBox, mx, my, mz, nx, ny, nz);
    if (occ >= 1) return finalizeContactVisibility(1, aoStrength);
  }
  return finalizeContactVisibility(occ, aoStrength);
};

/** Separate directional sky-visibility sample for one receiver corner. */
const sampleCornerSky = (
  pt: Vec3,
  nrm: Vec3,
  reads: Set<number>,
  lighting?: StructureLightingField,
): number => {
  if (!lighting) return 1;
  return sampleSkyVisibilitySmooth(
    lighting,
    (pt[0] + nrm[0] * 0.5) * INV_U,
    (pt[1] + nrm[1] * 0.5) * INV_U,
    (pt[2] + nrm[2] * 0.5) * INV_U,
    reads,
  );
};

const bakeBoxCorners = (
  box: SubVoxelBoxIR,
  lightFill: number,
  sample: (pt: Vec3, nrm: Vec3) => number,
): Float32Array => {
  const out = new Float32Array(24);
  if (box.lightSource) return lightFill ? out.fill(lightFill) : out;
  const [cos, sin] = boxYawCosSin(box.rotation_y_deg);
  for (let f = 0; f < 6; f += 1) {
    const dir = DIRS6[f]!;
    const tbl = FACE_CORNER_TABLE[dir];
    const baseN = FACE_BASIS[dir].normal;
    const nrm = rotateBoxCorner(baseN[0], baseN[1], baseN[2], [0, 0, 0], cos, sin);
    for (let c = 0; c < 4; c += 1) {
      const k = c * 3;
      const pt = rotateBoxCorner(
        tbl[k]! ? box.to_16[0] : box.from_16[0],
        tbl[k + 1]! ? box.to_16[1] : box.from_16[1],
        tbl[k + 2]! ? box.to_16[2] : box.from_16[2],
        box.pivot_16,
        cos,
        sin,
      );
      out[f * 4 + c] = sample(pt, nrm);
    }
  }
  return out;
};

/**
 * Per-corner linear occlusion (6 faces x 4 corners per SubVoxelBoxIR) combining 0.5–1.0 m
 * multi-sample contact/ambient occlusion with unified directional sky visibility.
 */
interface RoomLightSource {
  readonly id: string;
  readonly source: 'mount' | 'box';
  readonly cx: number;
  readonly cy: number;
  readonly cz: number;
  readonly intensity: number;
  readonly strength: number;
  readonly radiusSq: number;
  readonly color: readonly [number, number, number];
}

const DEFAULT_BOX_RADIUS = 84;
const DEFAULT_LIGHT_INTENSITY = 12;
const DEFAULT_WARM_COLOR: readonly [number, number, number] = [0.72, 0.44, 0.14];
const DEFAULT_HEARTH_COLOR: readonly [number, number, number] = [0.95, 0.46, 0.16];
const MOUNT_DEDUP_DIST_SQ = 10 * 10;
const MAX_BOUNCE_CHANNEL = 0.24;
const SELF_LIGHT_CLEAR_SQ = 6 * 6;

const parseAnchorColor = (raw: unknown, isHearth: boolean): readonly [number, number, number] => {
  if (typeof raw === 'string' && /^#[0-9a-fA-F]{6}$/.test(raw)) {
    const parsed = linearTintFromHex(raw);
    if (parsed) return parsed;
  }
  return isHearth ? DEFAULT_HEARTH_COLOR : DEFAULT_WARM_COLOR;
};

const mountLightStrength = (emission: string, intensity: number | undefined): number => {
  if (emission === 'hearth') return 0.22;
  if (emission === 'candle') return 0.1;
  if (typeof intensity === 'number' && Number.isFinite(intensity)) {
    return Math.min(0.22, Math.max(0.08, 0.08 + (intensity / 80) * 0.14));
  }
  return 0.16;
};

const mountLightRadius = (emission: string, radius: number | undefined): number => {
  if (typeof radius === 'number' && Number.isFinite(radius) && radius > 0) {
    return Math.min(180, Math.max(56, radius * 10));
  }
  if (emission === 'hearth') return 144;
  if (emission === 'candle') return 72;
  return 112;
};

const isNearAnyPoint = (
  x: number,
  y: number,
  z: number,
  points: readonly (readonly [number, number, number])[],
): boolean => {
  for (const [px, py, pz] of points) {
    const dx = x - px;
    const dy = y - py;
    const dz = z - pz;
    if (dx * dx + dy * dy + dz * dz <= MOUNT_DEDUP_DIST_SQ) return true;
  }
  return false;
};

/**
 * Resolves mounted `std.toggle_light` emitters and emissive box lights once in 1/16 room
 * coordinates, honoring `default_on` and deduplicating colocated box lights.
 */
const resolveRoomLightSources = (
  ir: InteriorSubVoxelIR,
  anchors: readonly CompiledAnchor[] = [],
  boundsFrom?: readonly [number, number, number],
  boundsTo?: readonly [number, number, number],
): readonly RoomLightSource[] => {
  const out: RoomLightSource[] = [];
  const mountPositions: [number, number, number][] = [];
  for (const anchor of anchors) {
    if (anchor.schema !== 'std.toggle_light') continue;
    const cx = anchor.position[0] * U;
    const cy = anchor.position[1] * U;
    const cz = anchor.position[2] * U;
    mountPositions.push([cx, cy, cz]);
    if (anchor.props.default_on === false) continue;
    const emission = typeof anchor.props.emission === 'string' ? anchor.props.emission : 'lantern';
    const isHearth = emission === 'hearth';
    const r = mountLightRadius(
      emission,
      typeof anchor.props.radius === 'number' ? anchor.props.radius : undefined,
    );
    const rawIntensity =
      typeof anchor.props.intensity === 'number' && Number.isFinite(anchor.props.intensity)
        ? anchor.props.intensity
        : undefined;
    out.push({
      id: anchor.id,
      source: 'mount',
      cx,
      cy,
      cz,
      intensity: rawIntensity ?? DEFAULT_LIGHT_INTENSITY,
      strength: mountLightStrength(emission, rawIntensity),
      radiusSq: r * r,
      color: parseAnchorColor(anchor.props.color, isHearth),
    });
  }
  for (const box of ir.boxes) {
    if (!box.lightSource) continue;
    const cx = (box.from_16[0] + box.to_16[0]) * 0.5;
    const cy = (box.from_16[1] + box.to_16[1]) * 0.5;
    const cz = (box.from_16[2] + box.to_16[2]) * 0.5;
    if (isNearAnyPoint(cx, cy, cz, mountPositions)) continue;
    const isHearth =
      Boolean(box.semantic_tag?.includes('hearth')) ||
      Boolean(box.semantic_tag?.startsWith('alcove_'));
    out.push({
      id: box.id,
      source: 'box',
      cx,
      cy,
      cz,
      intensity: DEFAULT_LIGHT_INTENSITY,
      strength: isHearth ? 0.22 : 0.14,
      radiusSq: DEFAULT_BOX_RADIUS * DEFAULT_BOX_RADIUS,
      color: parseAnchorColor(box.color_tint, isHearth),
    });
  }
  if (!boundsFrom || !boundsTo || out.length === 0) return out;
  const totalIntensity = out.reduce((sum, l) => sum + l.intensity, 0);
  const scale = cavityLightScale(boundsFrom, boundsTo, totalIntensity);
  if (scale >= 1) return out;
  return out.map((l) => ({ ...l, strength: l.strength * scale }));
};

const rayHitsAxisSlab = (
  origin: number,
  dir: number,
  minB: number,
  maxB: number,
  tRange: [number, number],
): boolean => {
  if (Math.abs(dir) < 1e-6) return origin >= minB && origin <= maxB;
  const inv = 1 / dir;
  let t0 = (minB - origin) * inv;
  let t1 = (maxB - origin) * inv;
  if (t0 > t1) {
    const tmp = t0;
    t0 = t1;
    t1 = tmp;
  }
  tRange[0] = Math.max(tRange[0], t0);
  tRange[1] = Math.min(tRange[1], t1);
  return tRange[0] <= tRange[1];
};

const rayHitsCaster = (
  c: CasterEntry,
  ox: number,
  oy: number,
  oz: number,
  dx: number,
  dy: number,
  dz: number,
): boolean => {
  let lox = ox;
  let loz = oz;
  let ldx = dx;
  let ldz = dz;
  if (c.box.pivot_16 && (c.negSin !== 0 || c.cos !== 1)) {
    const px = c.box.pivot_16[0];
    const pz = c.box.pivot_16[2];
    const rx = ox - px;
    const rz = oz - pz;
    lox = px + rx * c.cos - rz * c.negSin;
    loz = pz + rx * c.negSin + rz * c.cos;
    ldx = dx * c.cos - dz * c.negSin;
    ldz = dx * c.negSin + dz * c.cos;
  }
  const tRange: [number, number] = [0.05, 0.88];
  if (!rayHitsAxisSlab(lox, ldx, c.box.from_16[0], c.box.to_16[0], tRange)) return false;
  if (!rayHitsAxisSlab(oy, dy, c.box.from_16[1], c.box.to_16[1], tRange)) return false;
  return rayHitsAxisSlab(loz, ldz, c.box.from_16[2], c.box.to_16[2], tRange);
};

const isSegmentOccluded = (
  grid: Pick<ReadonlyMap<number, readonly CasterEntry[]>, 'get'>,
  ox: number,
  oy: number,
  oz: number,
  light: RoomLightSource,
  skipId: string,
): boolean => {
  const dx = light.cx - ox;
  const dy = light.cy - oy;
  const dz = light.cz - oz;
  const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
  if (dist < 1) return false;
  const steps = Math.min(16, Math.max(2, Math.ceil(dist / 10)));
  let lastCell = Number.NaN;
  const checked = new Set<string>();
  for (let i = 1; i < steps; i += 1) {
    const t = i / steps;
    const sx = ox + dx * t;
    const sy = oy + dy * t;
    const sz = oz + dz * t;
    const cell = casterCellKey(
      Math.floor(sx / CASTER_CELL_SIZE),
      Math.floor(sy / CASTER_CELL_SIZE),
      Math.floor(sz / CASTER_CELL_SIZE),
    );
    if (cell === lastCell) continue;
    lastCell = cell;
    const casters = grid.get(cell);
    if (!casters) continue;
    for (const c of casters) {
      if (c.box.id === skipId || checked.has(c.box.id)) continue;
      checked.add(c.box.id);
      if (casterDistSq16(c, light.cx, light.cy, light.cz) <= SELF_LIGHT_CLEAR_SQ) continue;
      if (rayHitsCaster(c, ox, oy, oz, dx, dy, dz)) return true;
    }
  }
  return false;
};

const sampleWarmRgbAt = (
  lights: readonly RoomLightSource[],
  grid: Pick<ReadonlyMap<number, readonly CasterEntry[]>, 'get'>,
  pt: Vec3,
  nrm: Vec3,
  skipId: string,
): readonly [number, number, number] => {
  const ox = pt[0] + nrm[0] * 0.75;
  const oy = pt[1] + nrm[1] * 0.75;
  const oz = pt[2] + nrm[2] * 0.75;
  let r = 0;
  let g = 0;
  let b = 0;
  for (const l of lights) {
    const dx = l.cx - pt[0];
    const dy = l.cy - pt[1];
    const dz = l.cz - pt[2];
    const d2 = dx * dx + dy * dy + dz * dz;
    if (d2 >= l.radiusSq || d2 < 0.01) continue;
    if (isSegmentOccluded(grid, ox, oy, oz, l, skipId)) continue;
    const invD = 1 / Math.sqrt(d2);
    const ndl = Math.max(0, (dx * nrm[0] + dy * nrm[1] + dz * nrm[2]) * invD);
    const edgeFade = clamp01(1 - d2 / l.radiusSq);
    const atten = (edgeFade * edgeFade) / (1 + d2 / 360);
    const w = l.strength * atten * (0.38 + 0.62 * ndl);
    r += w * l.color[0];
    g += w * l.color[1];
    b += w * l.color[2];
    if (r >= MAX_BOUNCE_CHANNEL && g >= MAX_BOUNCE_CHANNEL && b >= MAX_BOUNCE_CHANNEL) {
      return [MAX_BOUNCE_CHANNEL, MAX_BOUNCE_CHANNEL, MAX_BOUNCE_CHANNEL];
    }
  }
  return [
    Math.min(MAX_BOUNCE_CHANNEL, r),
    Math.min(MAX_BOUNCE_CHANNEL, g),
    Math.min(MAX_BOUNCE_CHANNEL, b),
  ];
};

const bakeBoxLightRgbCorners = (
  box: SubVoxelBoxIR,
  sample: (pt: Vec3, nrm: Vec3) => readonly [number, number, number],
): Float32Array => {
  const out = new Float32Array(72);
  if (box.lightSource) return out;
  const [cos, sin] = boxYawCosSin(box.rotation_y_deg);
  for (let f = 0; f < 6; f += 1) {
    const dir = DIRS6[f]!;
    const tbl = FACE_CORNER_TABLE[dir];
    const baseN = FACE_BASIS[dir].normal;
    const nrm = rotateBoxCorner(baseN[0], baseN[1], baseN[2], [0, 0, 0], cos, sin);
    for (let c = 0; c < 4; c += 1) {
      const k = c * 3;
      const pt = rotateBoxCorner(
        tbl[k]! ? box.to_16[0] : box.from_16[0],
        tbl[k + 1]! ? box.to_16[1] : box.from_16[1],
        tbl[k + 2]! ? box.to_16[2] : box.from_16[2],
        box.pivot_16,
        cos,
        sin,
      );
      const rgb = sample(pt, nrm);
      const o = (f * 4 + c) * 3;
      out[o] = rgb[0];
      out[o + 1] = rgb[1];
      out[o + 2] = rgb[2];
    }
  }
  return out;
};

const buildRoomCasterGrid = (ir: InteriorSubVoxelIR): ReadonlyMap<number, readonly CasterEntry[]> =>
  buildCasterGrid(
    ir.boxes
      .filter(
        (box) =>
          box.contactShade &&
          !box.lightSource &&
          box.layer !== 'translucent' &&
          box.layer !== 'cutout',
      )
      .map(buildCasterEntry),
  );

interface Receiver {
  readonly cells: ReadonlySet<number>;
  readonly contact: Float32Array;
  readonly warm?: Float32Array;
}
interface SkySample {
  readonly indices: Uint32Array;
  readonly values: Float32Array;
}
interface RoomBake {
  readonly lighting?: StructureLightingField;
  readonly sky: ReadonlyMap<SubVoxelBoxIR, SkySample>;
  readonly settings: string;
  readonly cells: ReadonlyMap<number, readonly SubVoxelBoxIR[]>;
  readonly receivers: ReadonlyMap<SubVoxelBoxIR, Receiver>;
}

// One reference bake per immutable room input. Edits share the input and
// replace only the shell. A ray also depends on cells it crossed while empty.
const roomBakes = new WeakMap<CompiledInteriorRoom['input'], RoomBake>();

const changedCasterCells = (previous: RoomBake | undefined, cells: RoomBake['cells']) => {
  const dirty = new Set<number>();
  if (!previous) return dirty;
  for (const [key, bucket] of previous.cells) {
    const next = cells.get(key);
    if (next?.length !== bucket.length || bucket.some((box, i) => box !== next[i])) dirty.add(key);
  }
  for (const key of cells.keys()) if (!previous.cells.has(key)) dirty.add(key);
  return dirty;
};

function boxSky(
  box: SubVoxelBoxIR,
  previous?: RoomBake,
  lighting?: StructureLightingField,
): SkySample {
  const old = previous?.sky.get(box);
  const field = previous?.lighting;
  if (
    old &&
    lighting &&
    field &&
    field.size.every((n, i) => n === lighting.size[i]) &&
    old.indices.every((at) => field.sky[at] === lighting.sky[at])
  )
    return old;
  const reads = new Set<number>();
  const values = bakeBoxCorners(box, 1, (pt, nrm) => sampleCornerSky(pt, nrm, reads, lighting));
  return { indices: Uint32Array.from(reads), values };
}

export const bakeRoomSurfaceLighting = (
  room: CompiledInteriorRoom,
  lighting?: StructureLightingField,
) => {
  const { ir, contact_ao_strength: aoStrength, anchors, input } = room;
  const lights = resolveRoomLightSources(ir, anchors, input.bounds_from, input.bounds_to);
  const settings = JSON.stringify([aoStrength, lights]);
  const grid = buildRoomCasterGrid(ir);
  const cells = new Map<number, readonly SubVoxelBoxIR[]>();
  for (const [key, entries] of grid)
    cells.set(
      key,
      entries.map((c) => c.box),
    );
  const previous = roomBakes.get(input);
  const dirty = changedCasterCells(previous, cells);
  const receivers = new Map<SubVoxelBoxIR, Receiver>();
  const sky = new Map<SubVoxelBoxIR, SkySample>();
  const contactAo = new Map<string, Float32Array>();
  const warmLight = new Map<string, Float32Array>();
  const skyVisibility = new Map<string, Float32Array>();
  for (const box of ir.boxes) {
    let baked = previous?.settings === settings ? previous.receivers.get(box) : undefined;
    if (!baked || Array.from(baked.cells).some((key) => dirty.has(key))) {
      const reads = new Set<number>();
      const tracked = {
        get(key: number) {
          reads.add(key);
          return grid.get(key);
        },
      };
      const contact = bakeBoxCorners(box, 1, (pt, nrm) =>
        sampleContactVisibility(tracked, aoStrength, pt, nrm, box.id),
      );
      const warm = lights.length
        ? bakeBoxLightRgbCorners(box, (pt, nrm) =>
            sampleWarmRgbAt(lights, tracked, pt, nrm, box.id),
          )
        : undefined;
      baked = { cells: reads, contact, warm };
    }
    receivers.set(box, baked);
    contactAo.set(box.id, baked.contact);
    if (baked.warm) warmLight.set(box.id, baked.warm);
    const sample = boxSky(box, previous, lighting);
    sky.set(box, sample);
    skyVisibility.set(box.id, sample.values);
  }
  if (!previous) roomBakes.set(input, { settings, cells, receivers, sky, lighting });
  return { contactAo, skyVisibility, warmLight };
};
