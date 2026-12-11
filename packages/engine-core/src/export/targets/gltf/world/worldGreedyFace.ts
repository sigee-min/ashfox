/**
 * Greedy-mesh faces of a chunk voxel volume: the six face axes, the per-face merge key (layer,
 * corner AO, sky exposure) and the emission of one merged quad.
 */
import { VOXEL_AO_CURVE, voxelAoLevel } from '../../../../math/voxelAo';
import { resolveAnyTileLayer, WORLD_GLASS_LAYER, WORLD_WINDOW_GLOW_LAYER } from './worldAtlas';
import type { WorldProduct } from '../../../../compiler/world/contract';
import { pushTerrainQuad, type TerrainMeshBuffers } from './worldBuffer';
import { getLayerLocal, type ChunkVoxelVolume } from './worldChunkVolume';
import { computePointSkyAccess } from './worldSkyLight';
import { airCellSkyExposure, SKY_EXPOSURE_MAX, type SkyExposureField } from './worldSkyExposure';
import { WORLD_LIGHT_BAKE } from '../../../../../../../library/sdk/spec/worldManifest';
import { sampleLatticeLightRgba, type LightBakeField } from './worldLightBake';
import { aoQuadUv1 } from './worldTerrainAo';

interface FaceAxisSpec {
  readonly normal: readonly [number, number, number];
  readonly uAxis: readonly [number, number, number];
  readonly vAxis: readonly [number, number, number];
}

export const FACE_SPECS: readonly FaceAxisSpec[] = [
  { normal: [0, 1, 0], uAxis: [1, 0, 0], vAxis: [0, 0, -1] },
  { normal: [0, -1, 0], uAxis: [1, 0, 0], vAxis: [0, 0, 1] },
  { normal: [0, 0, 1], uAxis: [1, 0, 0], vAxis: [0, 1, 0] },
  { normal: [0, 0, -1], uAxis: [-1, 0, 0], vAxis: [0, 1, 0] },
  { normal: [1, 0, 0], uAxis: [0, 0, -1], vAxis: [0, 1, 0] },
  { normal: [-1, 0, 0], uAxis: [0, 0, 1], vAxis: [0, 1, 0] },
];

const cornerVoxelAo = (
  vol: ChunkVoxelVolume,
  ax: number,
  ay: number,
  az: number,
  spec: FaceAxisSpec,
  su: number,
  sv: number,
): number => {
  const [ux, uy, uz] = spec.uAxis;
  const [vx, vy, vz] = spec.vAxis;
  const s1 = getLayerLocal(vol, ax + ux * su, ay + uy * su, az + uz * su) >= 0 ? 1 : 0;
  const s2 = getLayerLocal(vol, ax + vx * sv, ay + vy * sv, az + vz * sv) >= 0 ? 1 : 0;
  if (s1 && s2) return VOXEL_AO_CURVE[3];
  const c =
    getLayerLocal(vol, ax + ux * su + vx * sv, ay + uy * su + vy * sv, az + uz * su + vz * sv) >= 0
      ? 1
      : 0;
  return VOXEL_AO_CURVE[voxelAoLevel(s1, s2, c)];
};

const cellSkyMod = (vol: ChunkVoxelVolume, ax: number, ay: number, az: number): number => {
  const px = Math.max(0, Math.min(vol.stride - 1, ax + 1));
  const pz = Math.max(0, Math.min(vol.stride - 1, az + 1));
  const ly = Math.max(0, Math.min(vol.height - 1, ay));
  const sky = vol.skyLight[(pz * vol.stride + px) * vol.height + ly]! / 255;
  const wet = vol.wetCol[pz * vol.stride + px]! === 1 ? 0.8 : 1.0;
  return sky * wet;
};

const cornerSkyMod = (
  vol: ChunkVoxelVolume,
  ax: number,
  ay: number,
  az: number,
  spec: FaceAxisSpec,
  su: number,
  sv: number,
): number => {
  const ux = spec.uAxis[0] * su;
  const uy = spec.uAxis[1] * su;
  const uz = spec.uAxis[2] * su;
  const vx = spec.vAxis[0] * sv;
  const vy = spec.vAxis[1] * sv;
  const vz = spec.vAxis[2] * sv;
  let sum = cellSkyMod(vol, ax, ay, az);
  let count = 1;
  const x1 = ax + ux;
  const y1 = ay + uy;
  const z1 = az + uz;
  if (getLayerLocal(vol, x1, y1, z1) < 0) {
    sum += cellSkyMod(vol, x1, y1, z1);
    count += 1;
  }
  const x2 = ax + vx;
  const y2 = ay + vy;
  const z2 = az + vz;
  if (getLayerLocal(vol, x2, y2, z2) < 0) {
    sum += cellSkyMod(vol, x2, y2, z2);
    count += 1;
  }
  const x3 = x1 + vx;
  const y3 = y1 + vy;
  const z3 = z1 + vz;
  if (getLayerLocal(vol, x3, y3, z3) < 0) {
    sum += cellSkyMod(vol, x3, y3, z3);
    count += 1;
  }
  return sum / count;
};

const LIGHT_BYTE_TOP = WORLD_LIGHT_BAKE.blockLightLevels * WORLD_LIGHT_BAKE.blockLightSubdivisions;
const ZERO_SLOPE_LIGHT_KEY =
  ((((2 << 3) | 2) << 12) | (((2 << 3) | 2) << 6) | ((2 << 3) | 2)) * 4096 +
  ((LIGHT_BYTE_TOP << 6) | LIGHT_BYTE_TOP);
const FACE_LIGHT_BASE: readonly (readonly [number, number, number])[] = [
  [1, 1, 2],
  [1, -1, 1],
  [1, 0, 2],
  [2, 0, 0],
  [2, 0, 2],
  [0, 0, 1],
];

const packAffineLightKey = (
  w00: number,
  w10: number,
  w11: number,
  w01: number,
  slot: number,
): number => {
  if (w00 === w10 && w00 === w11 && w00 === w01) return ZERO_SLOPE_LIGHT_KEY;
  let key = 0;
  for (let shift = 0; shift < 24; shift += 8) {
    const a = (w00 >>> shift) & 255;
    const b = (w10 >>> shift) & 255;
    const c = (w11 >>> shift) & 255;
    const d = (w01 >>> shift) & 255;
    if (a + c !== b + d) return -(slot + 1);
    key = (key << 6) | ((b - a + 2) << 3) | (d - a + 2);
  }
  const [a0, a1, a2, a3] = [w00 >>> 24, w10 >>> 24, w11 >>> 24, w01 >>> 24];
  if (a0 + a2 !== a1 + a3) return -(slot + 1);
  return (key << 12) | ((a1 - a0 + LIGHT_BYTE_TOP) << 6) | (a3 - a0 + LIGHT_BYTE_TOP);
};

/** Exact-affine `_LIGHT_BAKE` merge key (30-bit `(du, dv)` or `-(slot + 1)` if non-affine). */
export const packFaceLightMergeKey = (
  f: LightBakeField,
  cx: number,
  ly: number,
  cz: number,
  faceIdx: number,
  slot: number,
): number => {
  const [bx, by, bz] = FACE_LIGHT_BASE[faceIdx]!;
  const { uAxis: u, vAxis: v } = FACE_SPECS[faceIdx]!;
  const [x0, y0, z0, skip] = [cx + bx, ly + by, cz + bz, faceIdx ^ 1];
  return packAffineLightKey(
    sampleLatticeLightRgba(f, x0, y0, z0, skip),
    sampleLatticeLightRgba(f, x0 + u[0], y0 + u[1], z0 + u[2], skip),
    sampleLatticeLightRgba(f, x0 + u[0] + v[0], y0 + u[1] + v[1], z0 + u[2] + v[2], skip),
    sampleLatticeLightRgba(f, x0 + v[0], y0 + v[1], z0 + v[2], skip),
    slot,
  );
};

/** Merge-key bits `20..22` carry the 3-bit sky exposure so dry and wet faces never merge. */
const SKY_EXPOSURE_SHIFT = 20;

const AO_MASK = 0xfff << 7;
const packAoCorners = (a0: number, a1: number, a2: number, a3: number): number =>
  (a0 << 7) | (a1 << 10) | (a2 << 13) | (a3 << 16);

interface FaceAoRun {
  readonly keyAt: (u: number, v: number) => number | null;
  readonly mergedKey: (width: number, height: number) => number;
}

/**
 * A non-flat AO key may extend across coplanar faces with the same light slope and material,
 * rotation and exposure. Require exact AO samples along each lattice edge: a plane may grow in
 * two dimensions, while a non-affine AO quad may only grow along a single axis.
 */
export const faceAoRun = (key: number): FaceAoRun | null => {
  const a0 = (key >>> 7) & 7;
  const a1 = (key >>> 10) & 7;
  const a2 = (key >>> 13) & 7;
  const a3 = (key >>> 16) & 7;
  if (a0 === a1 && a0 === a2 && a0 === a3) return null;
  const affine = a0 + a2 === a1 + a3;
  const du0 = a1 - a0;
  const du1 = a2 - a3;
  const dv0 = a3 - a0;
  const dv1 = a2 - a1;
  const surface = key & ~AO_MASK;
  return {
    keyAt: (u, v) => {
      if (!affine && u !== 0 && v !== 0) return null;
      const p = a0 + du0 * u + dv0 * v;
      const q = a1 + du0 * u + dv1 * v;
      const r = a2 + du1 * u + dv1 * v;
      const t = a3 + du1 * u + dv0 * v;
      if (Math.min(p, q, r, t) < 0 || Math.max(p, q, r, t) > 7) return null;
      return surface | packAoCorners(p, q, r, t);
    },
    mergedKey: (width, height) =>
      surface |
      packAoCorners(
        a0,
        a0 + du0 * width,
        a2 + du1 * (width - 1) + dv1 * (height - 1),
        a0 + dv0 * height,
      ),
  };
};

const quantAoStep = (ao: number, steps: number): number =>
  Math.max(0, Math.min(steps - 1, Math.round(ao * (steps - 1))));

export const packFaceMergeKey = (
  vol: ChunkVoxelVolume,
  cx: number,
  ly: number,
  cz: number,
  faceIdx: number,
  layer: number,
  aoSteps: number,
  field: SkyExposureField,
): number => {
  const spec = FACE_SPECS[faceIdx]!;
  const ax = cx + spec.normal[0];
  const ay = ly + spec.normal[1];
  const az = cz + spec.normal[2];
  const c0 =
    cornerVoxelAo(vol, ax, ay, az, spec, -1, -1) * cornerSkyMod(vol, ax, ay, az, spec, -1, -1);
  const c1 =
    cornerVoxelAo(vol, ax, ay, az, spec, 1, -1) * cornerSkyMod(vol, ax, ay, az, spec, 1, -1);
  const c2 = cornerVoxelAo(vol, ax, ay, az, spec, 1, 1) * cornerSkyMod(vol, ax, ay, az, spec, 1, 1);
  const c3 =
    cornerVoxelAo(vol, ax, ay, az, spec, -1, 1) * cornerSkyMod(vol, ax, ay, az, spec, -1, 1);
  const q0 = quantAoStep(c0, aoSteps);
  const q1 = quantAoStep(c1, aoSteps);
  const q2 = quantAoStep(c2, aoSteps);
  const q3 = quantAoStep(c3, aoSteps);
  const rot90 =
    faceIdx === 0 && vol.topRot90 ? (vol.topRot90[(cz + 1) * vol.stride + (cx + 1)] ?? 0) : 0;
  const exposure = airCellSkyExposure(vol, field, ax, ay, az);
  return (
    (layer + 1) | packAoCorners(q0, q1, q2, q3) | (rot90 << 19) | (exposure << SKY_EXPOSURE_SHIFT)
  );
};

const quadCornersForFace = (
  vol: ChunkVoxelVolume,
  faceIdx: number,
  sc: number,
  u: number,
  v: number,
  w: number,
  h: number,
): readonly number[] => {
  const [sm, sy] = [vol.stepM, vol.stepY];
  const [wm, hmXz, hmY] = [w * sm, h * sm, h * sy];
  if (faceIdx === 0) {
    const [x0, y, z1] = [
      vol.originX + u * sm,
      vol.minY + (sc + 1) * sy,
      vol.originZ + (v + h) * sm,
    ];
    return [x0, y, z1, x0 + wm, y, z1, x0 + wm, y, z1 - hmXz, x0, y, z1 - hmXz];
  }
  if (faceIdx === 1) {
    const [x0, y, z0] = [vol.originX + u * sm, vol.minY + sc * sy, vol.originZ + v * sm];
    return [x0, y, z0, x0 + wm, y, z0, x0 + wm, y, z0 + hmXz, x0, y, z0 + hmXz];
  }
  if (faceIdx === 2) {
    const [x0, y0, z] = [vol.originX + u * sm, vol.minY + v * sy, vol.originZ + (sc + 1) * sm];
    return [x0, y0, z, x0 + wm, y0, z, x0 + wm, y0 + hmY, z, x0, y0 + hmY, z];
  }
  if (faceIdx === 3) {
    const [x1, y0, z] = [vol.originX + (u + w) * sm, vol.minY + v * sy, vol.originZ + sc * sm];
    return [x1, y0, z, x1 - wm, y0, z, x1 - wm, y0 + hmY, z, x1, y0 + hmY, z];
  }
  if (faceIdx === 4) {
    const [x, y0, z1] = [
      vol.originX + (sc + 1) * sm,
      vol.minY + v * sy,
      vol.originZ + (u + w) * sm,
    ];
    return [x, y0, z1, x, y0, z1 - wm, x, y0 + hmY, z1 - wm, x, y0 + hmY, z1];
  }
  const [x, y0, z0] = [vol.originX + sc * sm, vol.minY + v * sy, vol.originZ + u * sm];
  return [x, y0, z0, x, y0, z0 + wm, x, y0 + hmY, z0 + wm, x, y0 + hmY, z0];
};

const computeCaveQuadSkyAccess = (
  product: WorldProduct,
  c: readonly number[],
): readonly [number, number, number, number] | undefined => {
  if (product.caves.length === 0) return undefined;
  const s0 = computePointSkyAccess(product, c[0]!, c[1]!, c[2]!);
  const s1 = computePointSkyAccess(product, c[3]!, c[4]!, c[5]!);
  const s2 = computePointSkyAccess(product, c[6]!, c[7]!, c[8]!);
  const s3 = computePointSkyAccess(product, c[9]!, c[10]!, c[11]!);
  return s0 < 0.999 || s1 < 0.999 || s2 < 0.999 || s3 < 0.999 ? [s0, s1, s2, s3] : undefined;
};

const GRASS_TOP = resolveAnyTileLayer('grass_top');
const TROPICAL_GRASS = resolveAnyTileLayer('grass_top_tropical');
const GRASS_SIDE = resolveAnyTileLayer('grass_side');

const terrainFaceLayer = (layer: number, faceIdx: number): number => {
  if (layer === WORLD_GLASS_LAYER || layer === WORLD_WINDOW_GLOW_LAYER) {
    return COARSE_GLAZING_BACKING;
  }
  if (faceIdx >= 2 && (layer === GRASS_TOP || layer === TROPICAL_GRASS)) return GRASS_SIDE;
  return layer;
};

const COARSE_GLAZING_BACKING = resolveAnyTileLayer('arch_iron');

export const emitFaceSliceQuad = (
  vol: ChunkVoxelVolume,
  product: WorldProduct,
  buf: TerrainMeshBuffers,
  faceIdx: number,
  sliceCoord: number,
  u: number,
  v: number,
  w: number,
  h: number,
  key: number,
  aoSteps: number,
): void => {
  const layer = (key & 127) - 1;
  const div = Math.max(1, aoSteps - 1);
  const a0 = ((key >>> 7) & 7) / div;
  const a1 = ((key >>> 10) & 7) / div;
  const a2 = ((key >>> 13) & 7) / div;
  const a3 = ((key >>> 16) & 7) / div;
  const wm = w * vol.stepM;
  const hm = h * (faceIdx < 2 ? vol.stepM : vol.stepY);
  const corners = quadCornersForFace(vol, faceIdx, sliceCoord, u, v, w, h);
  const faceLayer = terrainFaceLayer(layer, faceIdx);
  const rot90 = faceIdx === 0 && ((key >>> 19) & 1) === 1;
  const uv =
    faceLayer === GRASS_SIDE
      ? [0, hm, wm, hm, wm, 0, 0, 0]
      : rot90
        ? [0, 0, 0, wm, hm, wm, hm, 0]
        : [0, 0, wm, 0, wm, hm, 0, hm];
  pushTerrainQuad(
    buf,
    corners,
    FACE_SPECS[faceIdx]!.normal,
    uv,
    aoQuadUv1(a0, a1, a2, a3, faceLayer),
    a0 + a2 < a1 + a3,
    computeCaveQuadSkyAccess(product, corners),
    ((key >>> SKY_EXPOSURE_SHIFT) & SKY_EXPOSURE_MAX) / SKY_EXPOSURE_MAX,
  );
};
