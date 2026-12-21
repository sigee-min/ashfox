import { worldBlockHash } from '../../../../math/blockHash';
/**
 * Greedy-mesh faces of a chunk voxel volume: the six face axes, the per-face merge key (layer,
 * corner AO, sky exposure) and the emission of one merged quad.
 */
import { VOXEL_AO_CURVE, voxelAoLevel } from '../../../../math/voxelAo';

import type { WorldProduct } from '../../../../compiler/world/contract';
import { pushTerrainQuad, type TerrainMeshBuffers } from './worldBuffer';
import { voxelIndex, getLayerLocal, type ChunkVoxelVolume } from './worldChunkVolume';
import { computePointSkyAccess } from './worldSkyLight';
import { airCellSkyExposure, SKY_EXPOSURE_MAX, type SkyExposureField } from './worldSkyExposure';
import { cornerPacking } from '../../../../lighting/voxelBounce';
import type { LightBakeField } from './worldLightBake';
import { aoQuadUv1 } from './worldTerrainAo';
import { FACE_SPECS, remapFaceEdgeToUv } from './worldFaceEdge';

export { FACE_SPECS };

const cellSkyMod = (vol: ChunkVoxelVolume, ax: number, ay: number, az: number): number => {
  const px = Math.max(0, Math.min(vol.stride - 1, ax + 1));
  const pz = Math.max(0, Math.min(vol.stride - 1, az + 1));
  const ly = Math.max(0, Math.min(vol.height - 1, ay));
  const sky = vol.skyLight[(pz * vol.stride + px) * vol.height + ly]! / 255;
  const wet = vol.wetCol[pz * vol.stride + px]! === 1 ? 0.8 : 1.0;
  return sky * wet;
};

// Negative means occluded. Zero is open air with no sky light and still counts in the mean.
const skyAt = (vol: ChunkVoxelVolume, x: number, y: number, z: number): number =>
  getLayerLocal(vol, x, y, z) < 0 ? cellSkyMod(vol, x, y, z) : -1;

const shade = (center: number, u: number, v: number, diagonal: number): number => {
  const level = voxelAoLevel(u < 0 ? 1 : 0, v < 0 ? 1 : 0, diagonal < 0 ? 1 : 0);
  const count = 1 + Number(u >= 0) + Number(v >= 0) + Number(diagonal >= 0);
  const sum = center + Math.max(0, u) + Math.max(0, v) + Math.max(0, diagonal);
  return VOXEL_AO_CURVE[level] * (sum / count);
};

const FACE_LIGHT_BASE: readonly (readonly [number, number, number])[] = [
  [1, 1, 2],
  [1, -1, 1],
  [1, 0, 2],
  [2, 0, 0],
  [2, 0, 2],
  [0, 0, 1],
];

/** Exact-affine `_LIGHT_ST` merge key (`(du, dv)` or `-(slot + 1)` if non-affine). */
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
  const { latticeRgba } = f.sampler;
  return cornerPacking.mergeKey(
    latticeRgba(x0, y0, z0, skip),
    latticeRgba(x0 + u[0], y0 + u[1], z0 + u[2], skip),
    latticeRgba(x0 + u[0] + v[0], y0 + u[1] + v[1], z0 + u[2] + v[2], skip),
    latticeRgba(x0 + v[0], y0 + v[1], z0 + v[2], skip),
    slot,
  );
};

/** Merge-key bits `21..23` carry the 3-bit sky exposure so dry and wet faces never merge. */
const SKY_EXPOSURE_SHIFT = 21;

const AO_MASK = 0xfff << 8;
const packAoCorners = (a0: number, a1: number, a2: number, a3: number): number =>
  (a0 << 8) | (a1 << 11) | (a2 << 14) | (a3 << 17);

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
  const a0 = (key >>> 8) & 7;
  const a1 = (key >>> 11) & 7;
  const a2 = (key >>> 14) & 7;
  const a3 = (key >>> 17) & 7;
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
  const x = cx + spec.normal[0];
  const y = ly + spec.normal[1];
  const z = cz + spec.normal[2];
  const [ux, uy, uz] = spec.uAxis;
  const [vx, vy, vz] = spec.vAxis;
  const center = cellSkyMod(vol, x, y, z);
  const left = skyAt(vol, x - ux, y - uy, z - uz);
  const right = skyAt(vol, x + ux, y + uy, z + uz);
  const bottom = skyAt(vol, x - vx, y - vy, z - vz);
  const top = skyAt(vol, x + vx, y + vy, z + vz);
  const c0 = shade(center, left, bottom, skyAt(vol, x - ux - vx, y - uy - vy, z - uz - vz));
  const c1 = shade(center, right, bottom, skyAt(vol, x + ux - vx, y + uy - vy, z + uz - vz));
  const c2 = shade(center, right, top, skyAt(vol, x + ux + vx, y + uy + vy, z + uz + vz));
  const c3 = shade(center, left, top, skyAt(vol, x - ux + vx, y - uy + vy, z - uz + vz));
  const q0 = quantAoStep(c0, aoSteps);
  const q1 = quantAoStep(c1, aoSteps);
  const q2 = quantAoStep(c2, aoSteps);
  const q3 = quantAoStep(c3, aoSteps);
  const axis = vol.barkAxes.get(voxelIndex(vol, cx + 1, ly, cz + 1));
  const face = terrainFaceLayer(vol, layer, faceIdx, cx, ly, cz);
  const directional = (vol.surface.traits[face]?.symmetry ?? 'directional') === 'directional';
  const rot90 =
    axis !== undefined
      ? Number(spec.uAxis[axis] !== 0)
      : directional && faceIdx === 0 && vol.topRot90
        ? (vol.topRot90[(cz + 1) * vol.stride + (cx + 1)] ?? 0)
        : 0;
  const exposure = airCellSkyExposure(vol, field, x, y, z);
  return (
    ((face + 1) & 255) |
    (((face + 1) >>> 8) << 24) |
    packAoCorners(q0, q1, q2, q3) |
    (rot90 << 20) |
    (exposure << SKY_EXPOSURE_SHIFT)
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

export const faceSource = (vol: ChunkVoxelVolume, layer: number, faceIdx: number): number => {
  const traits = vol.surface.traits[layer];
  if (!traits) return layer;
  if (traits.opaque !== undefined) return traits.opaque;
  if (faceIdx >= 2) return traits.side ?? layer;
  if (faceIdx === 1 && traits.side !== undefined) return vol.surface.strata[layer]?.[0] ?? layer;
  return traits.cap ?? layer;
};
// Resolve variants on the final face slot; extra variants occupy consecutive draft slots.
const terrainFaceLayer = (
  vol: ChunkVoxelVolume,
  layer: number,
  faceIdx: number,
  cx: number,
  ly: number,
  cz: number,
): number => {
  const slot = faceSource(vol, layer, faceIdx);
  const traits = vol.surface.traits[slot];
  if (!traits || traits.variants === 1 || traits.symmetry !== 'directional') return slot;
  const { seed, variants: count } = traits;
  const choice =
    worldBlockHash(
      vol.originX + cx * vol.stepM,
      vol.minY + ly * vol.stepY,
      vol.originZ + cz * vol.stepM,
      seed,
    ) % count;
  return slot + choice;
};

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
  edgeWord = 0,
): void => {
  const faceLayer = ((key & 255) | ((key >>> 24) << 8)) - 1;
  const div = Math.max(1, aoSteps - 1);
  const a0 = ((key >>> 8) & 7) / div;
  const a1 = ((key >>> 11) & 7) / div;
  const a2 = ((key >>> 14) & 7) / div;
  const a3 = ((key >>> 17) & 7) / div;
  const traits = vol.surface.traits[faceLayer];
  const directional = (traits?.symmetry ?? 'directional') === 'directional';
  const local = traits?.local ?? false;
  const flipV = directional && (traits?.flipV ?? false);
  const wm = local ? 1 : w * vol.stepM;
  const hm = local ? 1 : h * (faceIdx < 2 ? vol.stepM : vol.stepY);
  const corners = quadCornersForFace(vol, faceIdx, sliceCoord, u, v, w, h);
  const rot90 = directional && ((key >>> 20) & 1) === 1;
  const uv = flipV
    ? [0, hm, wm, hm, wm, 0, 0, 0]
    : rot90
      ? [0, 0, 0, wm, hm, wm, hm, 0]
      : [0, 0, wm, 0, wm, hm, 0, hm];
  const { edge, st } = remapFaceEdgeToUv(edgeWord, wm, hm, rot90, flipV);
  pushTerrainQuad(
    buf,
    corners,
    FACE_SPECS[faceIdx]!.normal,
    uv,
    aoQuadUv1(a0, a1, a2, a3, faceLayer),
    a0 + a2 < a1 + a3,
    computeCaveQuadSkyAccess(product, corners),
    ((key >>> SKY_EXPOSURE_SHIFT) & SKY_EXPOSURE_MAX) / SKY_EXPOSURE_MAX,
    edge,
    st,
  );
};
