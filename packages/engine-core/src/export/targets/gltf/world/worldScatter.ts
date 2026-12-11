import type { GltfBinaryWriter } from '../mesh/binary';
import type { WorldPropAsset } from '../../../../compiler/world/village';
import type { GltfMaterial, GltfPrimitive } from '../contract';
import { compileGltfPrimitive } from '../mesh/primitive';
import { computeOrthogonalTangents } from '../mesh/tangent';
import { CHUNK_ATLAS_TEXTURE_INDICES, type ChunkAtlasTextureIndices } from './worldChunk';
import type { PropGeometry } from './worldPropVoxels';
import {
  collectStandingProps,
  isInstancedWorldProp,
  resolvePropBundle,
  resolvePropVariant,
  type InstancedWorldProp,
} from './worldScatterBatch';

export { collectStandingProps, isInstancedWorldProp, type InstancedWorldProp };

/** Indices of the chunk's opaque `world_scatter` and self-lit `world_scatter_emissive` materials. */
export interface ScatterMaterialSlots {
  readonly solid: number;
  /** `-1` when no prop in the chunk carries glow faces. */
  readonly emissive: number;
}

/** Fills `TEXCOORD_1` with `(skyExposure, 0)` per vertex — `0` extra GLB bytes over `zeroUv1`. */
export const uniformSkyExposureUv1 = (vertCount: number, skyExposure = 1): Float32Array => {
  const clamped = Number.isFinite(skyExposure) ? Math.min(1, Math.max(0, skyExposure)) : 1;
  const out = new Float32Array(vertCount * 2);
  for (let i = 0; i < vertCount; i += 1) out[i * 2] = clamped;
  return out;
};

/** Samples a placed scatter prop's baked sky-exposure in `[0, 1]` (`0` indoors, `1` open sky). */
export const samplePropSkyExposure = (
  inst: InstancedWorldProp,
  sampler?: (wx: number, wy: number, wz: number) => number,
): number => {
  if (!sampler) return 1;
  const [, sy] = instanceScale(inst);
  const box = computeLocalPropBox(inst.asset);
  const probeY = Math.min(0.5, Math.max(0.15, Math.max(0, box[4]) * sy * 0.5));
  const raw = sampler(inst.position[0], inst.position[1] + probeY, inst.position[2]);
  return Number.isFinite(raw) ? Math.min(1, Math.max(0, raw)) : 1;
};

/** Compiles a prop's exposure-independent base primitive (without `TEXCOORD_1`) for sharing across exposure groups. */
export const compilePropBasePrimitive = (
  writer: GltfBinaryWriter,
  geom: PropGeometry,
  materialIdx: number,
): GltfPrimitive => {
  const tangents = computeOrthogonalTangents(geom.positions, geom.normals, geom.uvs, geom.indices);
  return compileGltfPrimitive(
    writer,
    geom.positions,
    geom.normals,
    geom.uvs,
    undefined,
    Math.max(0, materialIdx),
    geom.indices,
    geom.colors,
    tangents,
  );
};

/** Attaches a uniform `(skyExposure, 0)` `TEXCOORD_1` accessor to a shared base prop primitive. */
export const attachUniformSkyExposure = (
  writer: GltfBinaryWriter,
  base: GltfPrimitive,
  skyExposure = 1,
): GltfPrimitive => {
  const count = writer.state.accessors[base.attributes.POSITION]!.count;
  const uv1Acc = writer.addNormalizedVec2Accessor(uniformSkyExposureUv1(count, skyExposure));
  return {
    ...base,
    attributes: { ...base.attributes, TEXCOORD_1: uv1Acc },
  };
};

export const compilePropPrimitive = (
  writer: GltfBinaryWriter,
  geom: PropGeometry,
  materialIdx: number,
  uv1?: Float32Array,
): GltfPrimitive => {
  const tangents = computeOrthogonalTangents(geom.positions, geom.normals, geom.uvs, geom.indices);
  return compileGltfPrimitive(
    writer,
    geom.positions,
    geom.normals,
    geom.uvs,
    undefined,
    Math.max(0, materialIdx),
    geom.indices,
    geom.colors,
    tangents,
    uv1 ?? uniformSkyExposureUv1(geom.positions.length / 3, 1),
  );
};

export const instanceScale = (inst: InstancedWorldProp): readonly [number, number, number] =>
  inst.scaleVec ?? [inst.scale, inst.scale, inst.scale];

type LocalBox = readonly [number, number, number, number, number, number];

const expandPositions = (
  positions: readonly number[],
  lo: [number, number, number],
  hi: [number, number, number],
): void => {
  for (let i = 0; i < positions.length; i += 3) {
    for (let k = 0; k < 3; k += 1) {
      const v = positions[i + k]!;
      if (v < lo[k]!) lo[k] = v;
      if (v > hi[k]!) hi[k] = v;
    }
  }
};

const localBoxCache = new Map<WorldPropAsset, LocalBox>();

export const computeLocalPropBox = (asset: WorldPropAsset): LocalBox => {
  const cached = localBoxCache.get(asset);
  if (cached) return cached;
  const bundle = resolvePropBundle(asset);
  const lo: [number, number, number] = [Infinity, Infinity, Infinity];
  const hi: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  expandPositions(bundle.trunk.positions, lo, hi);
  expandPositions(bundle.glow.positions, lo, hi);
  const box: LocalBox = [lo[0], lo[1], lo[2], hi[0], hi[1], hi[2]];
  localBoxCache.set(asset, box);
  return box;
};

const expandSingleInstanceBounds = (
  inst: InstancedWorldProp,
  box: LocalBox,
  min: [number, number, number],
  max: [number, number, number],
): void => {
  const [sx, sy, sz] = instanceScale(inst);
  const c = Math.cos(inst.rotationY);
  const s = Math.sin(inst.rotationY);
  const [tx, ty, tz] = inst.position;
  for (const lx of [box[0] * sx, box[3] * sx]) {
    for (const lz of [box[2] * sz, box[5] * sz]) {
      const wx = tx + lx * c + lz * s;
      const wz = tz - lx * s + lz * c;
      min[0] = Math.min(min[0], wx);
      max[0] = Math.max(max[0], wx);
      min[2] = Math.min(min[2], wz);
      max[2] = Math.max(max[2], wz);
    }
  }
  const halfRise = Math.abs(inst.riseY ?? 0) * 0.5;
  min[1] = Math.min(min[1], ty + box[1] * sy - halfRise);
  max[1] = Math.max(max[1], ty + box[4] * sy + halfRise);
};

/** Expands axis-aligned bounds to include all custom village/POI prop meshes. */
export const expandScatterBounds = (
  instances: readonly InstancedWorldProp[],
  min: [number, number, number],
  max: [number, number, number],
): void => {
  for (const inst of instances) {
    expandSingleInstanceBounds(inst, computeLocalPropBox(inst.asset), min, max);
  }
};

export const buildScatterMaterial = (
  atlas: ChunkAtlasTextureIndices = CHUNK_ATLAS_TEXTURE_INDICES,
): GltfMaterial => ({
  name: 'world_scatter',
  pbrMetallicRoughness: {
    baseColorTexture: { index: atlas.baseColor },
    metallicRoughnessTexture: { index: atlas.metallicRoughness },
    metallicFactor: 1,
    roughnessFactor: 1,
  },
  normalTexture: { index: atlas.normal, scale: 1 },
});

/**
 * Stage-driven emissive gain the SDK applies to `world_scatter_emissive`: lanterns, LED heads
 * and neon read as lit at night and dusk and fall back to a faint glaze at noon.
 */
const SCATTER_LAMP_GLOW = {
  night: 2.6,
  golden_hour: 1.35,
  dawn: 0.45,
  noon: 0.15,
} as const;

/** Whether a placed prop carries self-lit `prop_glass_glow` faces. */
export const hasScatterGlow = (inst: InstancedWorldProp): boolean =>
  resolvePropBundle(inst.asset, resolvePropVariant(inst)).glow.indices.length > 0;

/**
 * The self-lit twin of `world_scatter`. It reuses the chunk atlas (the base-colour tile doubles
 * as the emissive map) and the vertex colours tint it, so no texture is added.
 */
export const buildScatterEmissiveMaterial = (
  atlas: ChunkAtlasTextureIndices = CHUNK_ATLAS_TEXTURE_INDICES,
): GltfMaterial => ({
  ...buildScatterMaterial(atlas),
  name: 'world_scatter_emissive',
  emissiveTexture: { index: atlas.baseColor },
  emissiveFactor: [1, 1, 1],
  extras: { ashfoxLampGlow: { ...SCATTER_LAMP_GLOW } },
});
