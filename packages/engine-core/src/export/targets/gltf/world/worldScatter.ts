import type { WorldCompiledSettlement } from '../../../../compiler/world/contract';
import type { GltfBinaryWriter } from '../mesh/binary';
import type { GltfMaterial, GltfPrimitive } from '../contract';
import { compileGltfPrimitive } from '../mesh/primitive';
import { computeOrthogonalTangents } from '../mesh/tangent';
import { isArchAsset } from './worldArchMesh';
import { worldBlockHash } from './worldBlockHash';
import { CHUNK_ATLAS_TEXTURE_INDICES, type ChunkAtlasTextureIndices } from './worldChunk';
import { classifyPropAsset, type PropGeometry } from './worldPropVoxels';
import {
  archAssetForSynth,
  poiToInstancedProps,
  pushFortInstances,
  resolvePropBundle,
  villagePropsToInstancedProps,
  type InstancedWorldProp,
} from './worldScatterBatch';

export { poiToInstancedProps, villagePropsToInstancedProps, type InstancedWorldProp };

/** Converts synthesized buildings and fortification walls/towers/gatehouses into GPU-instanced props. */
export const settlementArchToInstancedProps = (
  settlements: readonly WorldCompiledSettlement[],
  inBox: (x: number, z: number) => boolean,
): InstancedWorldProp[] => {
  const out: InstancedWorldProp[] = [];
  for (const s of settlements) {
    const v = s.village;
    if (!v) continue;
    const palette = v.palette ?? 'timber_stone';
    for (const b of v.synthBuildings ?? []) {
      if (!inBox(b.position[0], b.position[2])) continue;
      out.push({
        asset: archAssetForSynth(palette, b.archetype, b.wallTint[0]),
        position: [b.position[0], b.baseY, b.position[2]],
        rotationY: (b.facingDeg * Math.PI) / 180,
        scale: 1,
        scaleVec: [b.footprint[0], b.heightM, b.footprint[1]],
      });
    }
    if (v.fortification) pushFortInstances(palette, v.fortification, inBox, out);
  }
  return out;
};

export const compilePropPrimitive = (
  writer: GltfBinaryWriter,
  geom: PropGeometry,
  materialIdx: number,
  uv1?: readonly number[],
): GltfPrimitive => {
  const tangents = computeOrthogonalTangents(geom.positions, geom.normals, geom.uvs, geom.indices);
  return compileGltfPrimitive(
    writer,
    geom.positions,
    geom.normals,
    geom.uvs,
    undefined,
    matIndexOrZero(materialIdx),
    geom.indices,
    geom.colors,
    tangents,
    uv1,
  );
};

const matIndexOrZero = (m: number): number => Math.max(0, m);

export const instanceScale = (
  inst: InstancedWorldProp,
  species: string,
): readonly [number, number, number] => {
  if (inst.scaleVec) return inst.scaleVec;
  if (species === 'conifer') {
    const h = worldBlockHash(
      Math.round(inst.position[0] * 10),
      0,
      Math.round(inst.position[2] * 10),
      911,
    );
    const [u1, u2] = [(h & 0xffff) / 65535, ((h >>> 16) & 0xffff) / 65535];
    const sxz = inst.scale * (0.86 + 0.24 * u2);
    return [sxz, inst.scale * (0.76 + 0.56 * u1), sxz];
  }
  if (species === 'broadleaf' || species === 'palm') {
    const h = worldBlockHash(
      Math.round(inst.position[0] * 10),
      0,
      Math.round(inst.position[2] * 10),
      547,
    );
    const [u1, u2] = [(h & 0xffff) / 65535, ((h >>> 16) & 0xffff) / 65535];
    const sxz = inst.scale * (0.9 + 0.2 * u2);
    return [sxz, inst.scale * (0.88 + 0.26 * u1), sxz];
  }
  return [inst.scale, inst.scale, inst.scale];
};

const maxSpeciesScale = (species: string): readonly [number, number] =>
  species === 'conifer'
    ? [1.1, 1.32]
    : species === 'broadleaf' || species === 'palm'
      ? [1.1, 1.14]
      : [1, 1];

export interface ScatterMatFactories {
  readonly leafBlock?: () => number;
  readonly foliage?: () => number;
}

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

const localBoxCache = new Map<string, LocalBox>();
const MAX_LOCAL_BOX_CACHE = 512;

const computeLocalPropBox = (asset: string): LocalBox => {
  const cached = localBoxCache.get(asset);
  if (cached) return cached;
  if (localBoxCache.size >= MAX_LOCAL_BOX_CACHE) localBoxCache.clear();
  const bundle = resolvePropBundle(asset);
  const lo: [number, number, number] = [Infinity, Infinity, Infinity];
  const hi: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  expandPositions(bundle.trunk.positions, lo, hi);
  if (bundle.leafBlocks) expandPositions(bundle.leafBlocks.positions, lo, hi);
  if (bundle.foliage) expandPositions(bundle.foliage.positions, lo, hi);
  if (isArchAsset(asset)) {
    const box: LocalBox = [lo[0], lo[1], lo[2], hi[0], hi[1], hi[2]];
    localBoxCache.set(asset, box);
    return box;
  }
  const [sxz, sy] = maxSpeciesScale(classifyPropAsset(asset).species);
  const box: LocalBox = [
    lo[0] * sxz,
    lo[1] * sy,
    lo[2] * sxz,
    hi[0] * sxz,
    hi[1] * sy,
    hi[2] * sxz,
  ];
  localBoxCache.set(asset, box);
  return box;
};

const expandSingleInstanceBounds = (
  inst: InstancedWorldProp,
  box: LocalBox,
  min: [number, number, number],
  max: [number, number, number],
): void => {
  const [sx, sy, sz] = inst.scaleVec ?? [inst.scale, inst.scale, inst.scale];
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
  min[1] = Math.min(min[1], ty + box[1] * sy);
  max[1] = Math.max(max[1], ty + box[4] * sy);
};

/** Expands axis-aligned bounds to include all transformed scatter, prop, and building meshes. */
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

/** Alpha-cutout porous voxel leaf-block crown material (`world_leaf_block`) casting dappled CSM shadows. */
export const buildTreeLeafBlockMaterial = (
  atlas: ChunkAtlasTextureIndices = CHUNK_ATLAS_TEXTURE_INDICES,
): GltfMaterial => ({
  name: 'world_leaf_block',
  pbrMetallicRoughness: {
    baseColorTexture: { index: atlas.baseColor },
    metallicRoughnessTexture: { index: atlas.metallicRoughness },
    metallicFactor: 1,
    roughnessFactor: 1,
  },
  normalTexture: { index: atlas.normal, scale: 1 },
  alphaMode: 'MASK',
  alphaCutoff: 0.5,
  doubleSided: false,
  extras: {
    ashfoxFlora: { windSway: true, swayAmplitude: 0.1, swayFrequency: 1.15 },
    ashfoxSss: { strength: 0.34, color: [0.58, 0.74, 0.24], power: 2.2 },
  },
});

/** Dedicated alpha-cutout outer 2.5D botanical shell material (`world_foliage_mask`) with wind-sway and SSS. */
export const buildTreeFoliageMaterial = (floraBaseTexIdx: number): GltfMaterial => ({
  name: 'world_foliage_mask',
  pbrMetallicRoughness: {
    baseColorTexture: { index: floraBaseTexIdx },
    metallicFactor: 0,
    roughnessFactor: 0.96,
  },
  alphaMode: 'MASK',
  alphaCutoff: 0.5,
  doubleSided: true,
  extras: {
    ashfoxFlora: {
      windSway: true,
      swayAmplitude: 0.1,
      swayFrequency: 1.15,
    },
    ashfoxSss: {
      strength: 0.32,
      color: [0.58, 0.74, 0.24],
      power: 2.2,
    },
  },
});
