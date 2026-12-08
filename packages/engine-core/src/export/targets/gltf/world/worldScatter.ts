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
  type InstancedWorldProp,
} from './worldScatterBatch';

export { collectStandingProps, isInstancedWorldProp, type InstancedWorldProp };

const zeroUv1 = (vertCount: number): Float32Array => new Float32Array(vertCount * 2);

export const compilePropPrimitive = (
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
    zeroUv1(geom.positions.length / 3),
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
