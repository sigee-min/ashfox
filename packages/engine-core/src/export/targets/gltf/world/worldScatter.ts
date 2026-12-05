import type {
  WorldCompiledPoi,
  WorldCompiledSettlement,
  WorldScatterInstance,
} from '../../../../compiler/world/contract';
import type { GltfBinaryWriter } from '../mesh/binary';
import type { GltfMaterial, GltfMesh, GltfNode, GltfPrimitive } from '../contract';
import { compileGltfPrimitive } from '../mesh/primitive';
import { computeOrthogonalTangents } from '../mesh/tangent';
import { quaternionFromEuler } from '../spatial';
import { worldBlockHash } from './worldBlockHash';
import { CHUNK_ATLAS_TEXTURE_INDICES, type ChunkAtlasTextureIndices } from './worldChunk';
import { buildProceduralPropLod2Bundle } from './worldPropLod2';
import { buildProceduralPropBundle, classifyPropAsset, type PropGeometry } from './worldPropVoxels';

export type InstancedWorldProp = Pick<
  WorldScatterInstance,
  'asset' | 'position' | 'rotationY' | 'scale'
>;

export const poiToInstancedProps = (pois: readonly WorldCompiledPoi[]): InstancedWorldProp[] =>
  pois.map((p) => ({
    asset: p.asset,
    position: p.position,
    rotationY: (p.facingDeg * Math.PI) / 180,
    scale: p.scale,
  }));

export const villagePropsToInstancedProps = (
  settlements: readonly WorldCompiledSettlement[],
  inBox: (x: number, z: number) => boolean,
): InstancedWorldProp[] => {
  const out: InstancedWorldProp[] = [];
  for (const s of settlements) {
    for (const prop of s.village?.props ?? []) {
      if (!inBox(prop.position[0], prop.position[2])) continue;
      out.push({
        asset: prop.asset,
        position: prop.position,
        rotationY: (prop.facingDeg * Math.PI) / 180,
        scale: prop.scale,
      });
    }
  }
  return out;
};

const compilePropPrimitive = (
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
    materialIdx,
    geom.indices,
    geom.colors,
    tangents,
    uv1,
  );
};

const instanceScale = (
  inst: InstancedWorldProp,
  species: string,
): readonly [number, number, number] => {
  if (species === 'conifer') {
    const h = worldBlockHash(
      Math.round(inst.position[0] * 10),
      0,
      Math.round(inst.position[2] * 10),
      911,
    );
    const u1 = (h & 0xffff) / 65535;
    const u2 = ((h >>> 16) & 0xffff) / 65535;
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
    const u1 = (h & 0xffff) / 65535;
    const u2 = ((h >>> 16) & 0xffff) / 65535;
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

const buildInstancedAssetNode = (
  name: string,
  meshName: string,
  bundle: ReturnType<typeof buildProceduralPropBundle>,
  attributes: { readonly TRANSLATION: number; readonly ROTATION: number; readonly SCALE: number },
  writer: GltfBinaryWriter,
  meshes: GltfMesh[],
  nodes: GltfNode[],
  materialIdx: number,
  ensureFoliageMatIdx?: () => number,
): number => {
  const prims: GltfPrimitive[] = [compilePropPrimitive(writer, bundle.trunk, materialIdx)];
  if (bundle.foliage && ensureFoliageMatIdx) {
    prims.push(
      compilePropPrimitive(writer, bundle.foliage, ensureFoliageMatIdx(), bundle.foliage.uv1),
    );
  }
  const meshIdx = meshes.push({ name: meshName, primitives: prims }) - 1;
  return (
    nodes.push({ name, mesh: meshIdx, extensions: { EXT_mesh_gpu_instancing: { attributes } } }) - 1
  );
};

const buildGroupAttributes = (
  group: readonly InstancedWorldProp[],
  species: string,
  writer: GltfBinaryWriter,
) => {
  const [tr, ro, sc]: [number[], number[], number[]] = [[], [], []];
  for (const inst of group) {
    const rq = quaternionFromEuler([0, (inst.rotationY * 180) / Math.PI, 0]);
    const [sx, sy, sz] = instanceScale(inst, species);
    tr.push(inst.position[0], inst.position[1], inst.position[2]);
    ro.push(rq[0], rq[1], rq[2], rq[3]);
    sc.push(sx, sy, sz);
  }
  return {
    TRANSLATION: writer.addFloatAccessor(tr, 3, false),
    ROTATION: writer.addFloatAccessor(ro, 4, false),
    SCALE: writer.addFloatAccessor(sc, 3, false),
  };
};

/** Appends GPU-instanced scatter & explicit POI nodes (`EXT_mesh_gpu_instancing`), with optional LOD2 crown wiring. */
export const appendChunkScatterNodes = (
  instances: readonly InstancedWorldProp[],
  writer: GltfBinaryWriter,
  meshes: GltfMesh[],
  nodes: GltfNode[],
  children: number[],
  materialIdx: number,
  ensureFoliageMatIdx?: () => number,
  includeLod2 = false,
): boolean => {
  if (instances.length === 0) return false;
  const byAsset = new Map<string, InstancedWorldProp[]>();
  for (const inst of instances) {
    const list = byAsset.get(inst.asset) ?? [];
    list.push(inst);
    byAsset.set(inst.asset, list);
  }
  for (const asset of [...byAsset.keys()].sort()) {
    const attributes = buildGroupAttributes(
      byAsset.get(asset)!,
      classifyPropAsset(asset).species,
      writer,
    );
    const lod0Idx = buildInstancedAssetNode(
      `inst_${asset}`,
      `scatter_${asset}`,
      buildProceduralPropBundle(asset),
      attributes,
      writer,
      meshes,
      nodes,
      materialIdx,
      ensureFoliageMatIdx,
    );
    children.push(lod0Idx);
    if (includeLod2) {
      const lod2Idx = buildInstancedAssetNode(
        `inst_${asset}_LOD2`,
        `scatter_${asset}_LOD2`,
        buildProceduralPropLod2Bundle(asset),
        attributes,
        writer,
        meshes,
        nodes,
        materialIdx,
        ensureFoliageMatIdx,
      );
      children.push(lod2Idx);
      nodes[lod0Idx]!.extensions = { ...nodes[lod0Idx]!.extensions, MSFT_lod: { ids: [lod2Idx] } };
    }
  }
  return true;
};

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

const computeLocalPropBox = (asset: string): LocalBox => {
  const bundle = buildProceduralPropBundle(asset);
  const lo: [number, number, number] = [Infinity, Infinity, Infinity];
  const hi: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  expandPositions(bundle.trunk.positions, lo, hi);
  if (bundle.foliage) expandPositions(bundle.foliage.positions, lo, hi);
  const [sxz, sy] = maxSpeciesScale(classifyPropAsset(asset).species);
  return [lo[0] * sxz, lo[1] * sy, lo[2] * sxz, hi[0] * sxz, hi[1] * sy, hi[2] * sxz];
};

const expandSingleInstanceBounds = (
  inst: InstancedWorldProp,
  box: LocalBox,
  min: [number, number, number],
  max: [number, number, number],
): void => {
  const c = Math.cos(inst.rotationY) * inst.scale;
  const s = Math.sin(inst.rotationY) * inst.scale;
  const [tx, ty, tz] = inst.position;
  for (const lx of [box[0], box[3]]) {
    for (const lz of [box[2], box[5]]) {
      const wx = tx + lx * c + lz * s;
      const wz = tz - lx * s + lz * c;
      min[0] = Math.min(min[0], wx);
      max[0] = Math.max(max[0], wx);
      min[2] = Math.min(min[2], wz);
      max[2] = Math.max(max[2], wz);
    }
  }
  min[1] = Math.min(min[1], ty + box[1] * inst.scale);
  max[1] = Math.max(max[1], ty + box[4] * inst.scale);
};

/** Expands axis-aligned bounds to include all transformed scatter prop meshes. */
export const expandScatterBounds = (
  instances: readonly InstancedWorldProp[],
  min: [number, number, number],
  max: [number, number, number],
): void => {
  const localBoxByAsset = new Map<string, LocalBox>();
  for (const inst of instances) {
    const box = localBoxByAsset.get(inst.asset) ?? computeLocalPropBox(inst.asset);
    localBoxByAsset.set(inst.asset, box);
    expandSingleInstanceBounds(inst, box, min, max);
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

/** Dedicated alpha-cutout botanical tree/shrub canopy material with wind-sway and SSS metadata. */
export const buildTreeFoliageMaterial = (floraBaseTexIdx: number): GltfMaterial => ({
  name: 'world_foliage_mask',
  pbrMetallicRoughness: {
    baseColorTexture: { index: floraBaseTexIdx },
    metallicFactor: 0,
    roughnessFactor: 0.96,
  },
  alphaMode: 'MASK',
  alphaCutoff: 0.45,
  doubleSided: true,
  extras: {
    ashfoxFlora: {
      windSway: true,
      swayAmplitude: 0.12,
      swayFrequency: 1.15,
    },
    ashfoxSss: {
      strength: 0.15,
      color: [0.3, 0.44, 0.22],
      power: 2.5,
    },
  },
});
