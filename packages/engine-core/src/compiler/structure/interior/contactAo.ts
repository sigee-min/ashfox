import { clamp01 } from '@ashfox/internal-contracts';
import type { Vec3 } from '../../../model/identity';
import type { StructureLightingField } from '../contract';
import { DIRS6 } from '../gridQuery';
import { FACE_BASIS, FACE_CORNER_TABLE, sampleSkyVisibilitySmooth } from '../mesh/lighting';
import {
  SUBVOXEL_UNITS_PER_BLOCK,
  type InteriorSubVoxelIR,
  type StyleDnaMood,
  type SubVoxelBoxIR,
} from './contract';
import { boxYawCosSin, rotateBoxCorner } from './zoneRect';

const U = SUBVOXEL_UNITS_PER_BLOCK;

/** Reach of the unified ambient/contact occlusion field in 1/16 sub-voxel units (0.875 m). */
const OCCLUSION_RADIUS_16 = 14;
const OCCLUSION_RADIUS_SQ = OCCLUSION_RADIUS_16 * OCCLUSION_RADIUS_16;
const CONTACT_RADIUS_SQ = 20;

const CASTER_TAGS = new Set(
  'leg,baseboard,plinth,beam,truss,pillar,pilaster,furniture,chair,table,bed,cabinet,wardrobe,counter,barrel,fireplace,bench,stove,anvil,loom,woodpile,trough,partition,wainscot,corner_post,carcass,frame,jamb,hearth,shelf,cradle,sack,basket,molding_window,molding_door,molding_stair,stair_storage,alcove'.split(
    ',',
  ),
);

/** Mood-calibrated contact AO strength, used when `lighting { contact_ao_strength }` is absent. */
const CONTACT_AO_BY_MOOD: Readonly<Record<StyleDnaMood, number>> = {
  warm_hearth: 0.45,
  zen_daylight: 0.35,
  minimal_bright: 0.32,
  cyber_neon: 0.48,
  arcane_dusk: 0.5,
  sunbaked_ochre: 0.4,
};

export const resolveContactAoStrength = (mood: StyleDnaMood, override?: number): number =>
  override ?? CONTACT_AO_BY_MOOD[mood];

const isEmissiveBox = (b: SubVoxelBoxIR): boolean =>
  b.layer === 'emissive' ||
  'neon,led_strip,strip_light,emissive'
    .split(',')
    .some((k) => (b.semantic_tag ?? '').toLowerCase().includes(k));

const isContactCaster = (box: SubVoxelBoxIR): boolean => {
  if (box.layer === 'translucent' || isEmissiveBox(box)) return false;
  if (box.contact_ao !== undefined) return true;
  const tag = (box.semantic_tag ?? '').toLowerCase();
  if (tag.length === 0) return false;
  if (tag.startsWith('floor_') || tag.startsWith('rug') || tag.startsWith('drapery')) return false;
  for (const t of CASTER_TAGS) if (tag.includes(t)) return true;
  return false;
};

interface CasterEntry {
  readonly box: SubVoxelBoxIR;
  readonly weight: number;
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
  const pad = Math.abs(box.rotation_y_deg ?? 0) > 0.01 ? 8 : 0;
  return {
    box,
    weight: box.contact_ao ?? 0.55,
    cos,
    negSin: -sin,
    minX: box.from_16[0] - pad - OCCLUSION_RADIUS_16,
    minY: box.from_16[1] - OCCLUSION_RADIUS_16,
    minZ: box.from_16[2] - pad - OCCLUSION_RADIUS_16,
    maxX: box.to_16[0] + pad + OCCLUSION_RADIUS_16,
    maxY: box.to_16[1] + OCCLUSION_RADIUS_16,
    maxZ: box.to_16[2] + pad + OCCLUSION_RADIUS_16,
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

const sampleOcclusionAtPoint = (
  grid: ReadonlyMap<number, readonly CasterEntry[]>,
  x: number,
  y: number,
  z: number,
  skipId: string,
): number => {
  const casters = grid.get(
    casterCellKey(
      Math.floor(x / CASTER_CELL_SIZE),
      Math.floor(y / CASTER_CELL_SIZE),
      Math.floor(z / CASTER_CELL_SIZE),
    ),
  );
  if (!casters) return 0;
  let nearOccl = 0;
  let midOccl = 0;
  for (let i = 0; i < casters.length; i += 1) {
    const c = casters[i]!;
    if (c.box.id === skipId) continue;
    const d2 = casterDistSq16(c, x, y, z);
    if (d2 >= OCCLUSION_RADIUS_SQ) continue;
    if (d2 <= CONTACT_RADIUS_SQ) {
      nearOccl = Math.min(1, nearOccl + c.weight * (1 - d2 / (CONTACT_RADIUS_SQ + 1)));
    } else {
      const falloff = 1 - Math.sqrt(d2) / OCCLUSION_RADIUS_16;
      midOccl = Math.min(0.65, midOccl + c.weight * 0.42 * falloff);
    }
  }
  return Math.min(1, nearOccl * 0.78 + midOccl * 0.52);
};

/**
 * Multi-sample 0.5–1.0 m ambient + contact occlusion combined with unified directional
 * sky visibility (matching the voxel shell's StructureLightingField).
 */
const sampleUnifiedOcclusion = (
  grid: ReadonlyMap<number, readonly CasterEntry[]>,
  aoStrength: number,
  pt: Vec3,
  nrm: Vec3,
  skipId: string,
  lighting?: StructureLightingField,
): number => {
  const [px, py, pz] = pt;
  const [nx, ny, nz] = nrm;
  const o0 = sampleOcclusionAtPoint(grid, px + nx * 0.6, py + ny * 0.6, pz + nz * 0.6, skipId);
  const o1 = sampleOcclusionAtPoint(grid, px + nx * 5.0, py + ny * 5.0, pz + nz * 5.0, skipId);
  const o2 = sampleOcclusionAtPoint(grid, px + nx * 10.0, py + ny * 10.0, pz + nz * 10.0, skipId);
  const occl = clamp01(o0 * 0.55 + o1 * 0.3 + o2 * 0.15);
  const aoFactor = clamp01(1 - occl * aoStrength);
  if (!lighting) return aoFactor;
  const sky = sampleSkyVisibilitySmooth(
    lighting,
    (px + nx * 4.0) / U,
    (py + ny * 4.0) / U,
    (pz + nz * 4.0) / U,
  );
  // Subtle directional sky-visibility blend (0.65..1.0) so interior furniture matches shell shading.
  const skyFactor = 0.65 + 0.35 * sky;
  return clamp01(aoFactor * skyFactor);
};

const bakeBoxContactAo = (
  box: SubVoxelBoxIR,
  grid: ReadonlyMap<number, readonly CasterEntry[]>,
  aoStrength: number,
  lighting?: StructureLightingField,
): Float32Array => {
  const ao = new Float32Array(24);
  if (isEmissiveBox(box)) return ao.fill(1);
  const [cos, sin] = boxYawCosSin(box.rotation_y_deg);
  for (let f = 0; f < 6; f += 1) {
    const dir = DIRS6[f]!;
    const tbl = FACE_CORNER_TABLE[dir];
    const baseN = FACE_BASIS[dir].normal;
    const nrm = rotateBoxCorner(baseN[0], baseN[1], baseN[2], [0, 0, 0], cos, sin);
    for (let c = 0; c < 4; c += 1) {
      const k = c * 3;
      const vx = tbl[k]! ? box.to_16[0] : box.from_16[0];
      const vy = tbl[k + 1]! ? box.to_16[1] : box.from_16[1];
      const vz = tbl[k + 2]! ? box.to_16[2] : box.from_16[2];
      const pt = rotateBoxCorner(vx, vy, vz, box.pivot_16, cos, sin);
      ao[f * 4 + c] = sampleUnifiedOcclusion(grid, aoStrength, pt, nrm, box.id, lighting);
    }
  }
  return ao;
};

/**
 * Per-corner linear occlusion (6 faces x 4 corners per SubVoxelBoxIR) combining 0.5–1.0 m
 * multi-sample contact/ambient occlusion with unified directional sky visibility.
 */
export const bakeSubVoxelContactAo = (
  ir: InteriorSubVoxelIR,
  aoStrength: number,
  lighting?: StructureLightingField,
): ReadonlyMap<string, Float32Array> => {
  const grid = buildCasterGrid(ir.boxes.filter(isContactCaster).map(buildCasterEntry));
  const result = new Map<string, Float32Array>();
  for (const box of ir.boxes) {
    result.set(box.id, bakeBoxContactAo(box, grid, aoStrength, lighting));
  }
  return result;
};

interface EmissiveLightSource {
  readonly cx: number;
  readonly cy: number;
  readonly cz: number;
  readonly strength: number;
}

const LIGHT_RADIUS_SQ = 84 * 84;

const collectEmissiveLights = (ir: InteriorSubVoxelIR): readonly EmissiveLightSource[] => {
  const out: EmissiveLightSource[] = [];
  for (const box of ir.boxes) {
    if (!isEmissiveBox(box)) continue;
    const isHearth = box.tile_id === 'hearth_ember';
    out.push({
      cx: (box.from_16[0] + box.to_16[0]) * 0.5,
      cy: (box.from_16[1] + box.to_16[1]) * 0.5,
      cz: (box.from_16[2] + box.to_16[2]) * 0.5,
      strength: isHearth ? 0.34 : 0.22,
    });
  }
  return out;
};

const sampleWarmBoostAt = (lights: readonly EmissiveLightSource[], pt: Vec3, nrm: Vec3): number => {
  let boost = 0;
  for (const l of lights) {
    const dx = l.cx - pt[0];
    const dy = l.cy - pt[1];
    const dz = l.cz - pt[2];
    const d2 = dx * dx + dy * dy + dz * dz;
    if (d2 >= LIGHT_RADIUS_SQ || d2 < 0.01) continue;
    const invD = 1 / Math.sqrt(d2);
    const ndl = Math.max(0, (dx * nrm[0] + dy * nrm[1] + dz * nrm[2]) * invD);
    const atten = 1 / (1 + d2 / 360);
    boost += l.strength * atten * (0.42 + 0.58 * ndl);
    if (boost >= 0.42) return 0.42;
  }
  return boost;
};

const bakeBoxWarmLight = (
  box: SubVoxelBoxIR,
  lights: readonly EmissiveLightSource[],
): Float32Array => {
  const glow = new Float32Array(24);
  if (isEmissiveBox(box)) return glow;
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
      glow[f * 4 + c] = sampleWarmBoostAt(lights, pt, nrm);
    }
  }
  return glow;
};

/** Computes per-corner warm directional radiance boost (24 floats per box) from room emissive lights. */
export const bakeSubVoxelWarmLight = (
  ir: InteriorSubVoxelIR,
): ReadonlyMap<string, Float32Array> => {
  const lights = collectEmissiveLights(ir);
  const result = new Map<string, Float32Array>();
  if (lights.length === 0) return result;
  for (const box of ir.boxes) {
    result.set(box.id, bakeBoxWarmLight(box, lights));
  }
  return result;
};
