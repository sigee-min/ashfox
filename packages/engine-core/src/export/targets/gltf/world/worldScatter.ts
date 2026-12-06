import type {
  WorldCompiledPoi,
  WorldCompiledSettlement,
  WorldScatterInstance,
} from '../../../../compiler/world/contract';
import type { WorldSettlementPalette } from '../../../../project/world/contract';
import type { GltfBinaryWriter } from '../mesh/binary';
import type { GltfMaterial, GltfMesh, GltfNode, GltfPrimitive } from '../contract';
import { compileGltfPrimitive } from '../mesh/primitive';
import { computeOrthogonalTangents } from '../mesh/tangent';
import { quaternionFromEuler } from '../spatial';
import { isArchAsset } from './worldArchMesh';
import { worldBlockHash } from './worldBlockHash';
import { CHUNK_ATLAS_TEXTURE_INDICES, type ChunkAtlasTextureIndices } from './worldChunk';
import { buildProceduralPropLod2Bundle } from './worldPropLod2';
import { classifyPropAsset, type PropGeometry } from './worldPropVoxels';
import {
  mergeStaticFurnitureGroup,
  partitionScatterKeys,
  resolvePropBundle,
} from './worldScatterBatch';

export type InstancedWorldProp = Pick<
  WorldScatterInstance,
  'asset' | 'position' | 'rotationY' | 'scale'
> & {
  readonly scaleVec?: readonly [number, number, number];
};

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

const archAssetForSynth = (
  palette: WorldSettlementPalette,
  archetype: string,
  wallTintR: number,
): string => {
  const variant =
    archetype === 'civic_keep' || archetype === 'rural_homestead'
      ? 0
      : Math.round(wallTintR * 100) % 2;
  return `arch_${palette}_${archetype}_${variant}`;
};

const pushFortInstances = (
  palette: WorldSettlementPalette,
  fort: NonNullable<NonNullable<WorldCompiledSettlement['village']>['fortification']>,
  inBox: (x: number, z: number) => boolean,
  out: InstancedWorldProp[],
): void => {
  for (const w of fort.wallSegments) {
    const mx = (w.start[0] + w.end[0]) * 0.5;
    const mz = (w.start[1] + w.end[1]) * 0.5;
    if (!inBox(mx, mz)) continue;
    const [dx, dz] = [w.end[0] - w.start[0], w.end[1] - w.start[1]];
    out.push({
      asset: `arch_${palette}_fort_wall`,
      position: [mx, w.baseY, mz],
      rotationY: Math.atan2(-dz, dx),
      scale: 1,
      scaleVec: [Math.hypot(dx, dz), Math.max(4, w.topY - w.baseY), w.thickness],
    });
  }
  for (const t of fort.towers) {
    if (!inBox(t.pos[0], t.pos[1])) continue;
    out.push({
      asset: `arch_${palette}_fort_tower`,
      position: [t.pos[0], t.baseY, t.pos[1]],
      rotationY: 0,
      scale: 1,
      scaleVec: [t.radius * 2, Math.max(6, t.topY - t.baseY), t.radius * 2],
    });
  }
  for (const g of fort.gatehouses) {
    if (!inBox(g.pos[0], g.pos[1])) continue;
    out.push({
      asset: `arch_${palette}_fort_gate`,
      position: [g.pos[0], g.baseY, g.pos[1]],
      rotationY: (g.facingDeg * Math.PI) / 180,
      scale: 1,
      scaleVec: [g.portalWidth + 3.2, Math.max(8, g.topY - g.baseY), 4.4],
    });
  }
};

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
    matIndexOrZero(materialIdx),
    geom.indices,
    geom.colors,
    tangents,
    uv1,
  );
};

const matIndexOrZero = (m: number): number => Math.max(0, m);

const instanceScale = (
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

const buildInstancedAssetNode = (
  name: string,
  meshName: string,
  bundle: {
    readonly trunk: PropGeometry;
    readonly foliage: (PropGeometry & { readonly uv1?: readonly number[] }) | null;
  },
  attributes: { readonly TRANSLATION: number; readonly ROTATION: number; readonly SCALE: number },
  writer: GltfBinaryWriter,
  meshes: GltfMesh[],
  nodes: GltfNode[],
  materialIdx: number,
  ensureFoliageMatIdx?: () => number,
): { readonly nodeIdx: number; readonly primCount: number } => {
  const prims: GltfPrimitive[] = [compilePropPrimitive(writer, bundle.trunk, materialIdx)];
  if (bundle.foliage && ensureFoliageMatIdx) {
    prims.push(
      compilePropPrimitive(writer, bundle.foliage, ensureFoliageMatIdx(), bundle.foliage.uv1),
    );
  }
  const meshIdx = meshes.push({ name: meshName, primitives: prims }) - 1;
  const nodeIdx =
    nodes.push({ name, mesh: meshIdx, extensions: { EXT_mesh_gpu_instancing: { attributes } } }) -
    1;
  return { nodeIdx, primCount: prims.length };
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

const emitInstancedGroup = (
  asset: string,
  group: readonly InstancedWorldProp[],
  writer: GltfBinaryWriter,
  meshes: GltfMesh[],
  nodes: GltfNode[],
  children: number[],
  materialIdx: number,
  ensureFoliageMatIdx?: () => number,
  includeLod2 = false,
): number => {
  const bundle = resolvePropBundle(asset);
  const attributes = buildGroupAttributes(group, classifyPropAsset(asset).species, writer);
  const { nodeIdx: lod0Idx, primCount } = buildInstancedAssetNode(
    `inst_${asset}`,
    `scatter_${asset}`,
    bundle,
    attributes,
    writer,
    meshes,
    nodes,
    materialIdx,
    ensureFoliageMatIdx,
  );
  children.push(lod0Idx);
  if (bundle.lod1) {
    const { nodeIdx: lod1Idx } = buildInstancedAssetNode(
      `inst_${asset}_LOD1`,
      `archlod1_${asset}`,
      { trunk: bundle.lod1, foliage: null },
      attributes,
      writer,
      meshes,
      nodes,
      materialIdx,
    );
    nodes[lod0Idx]!.extensions = { ...nodes[lod0Idx]!.extensions, MSFT_lod: { ids: [lod1Idx] } };
  } else if (includeLod2) {
    const { nodeIdx: lod2Idx } = buildInstancedAssetNode(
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
  return primCount;
};

/** Appends GPU-instanced scatter, POI, and settlement building nodes within the chunk draw-call budget. */
export const appendChunkScatterNodes = (
  instances: readonly InstancedWorldProp[],
  writer: GltfBinaryWriter,
  meshes: GltfMesh[],
  nodes: GltfNode[],
  children: number[],
  materialIdx: number,
  ensureFoliageMatIdx?: () => number,
  lodBudgetOrIncludeLod2: number | boolean = 12,
  includeLod2Opt = false,
): { readonly usesInstancing: boolean; readonly lod0Draws: number } => {
  const maxLod0Draws = typeof lodBudgetOrIncludeLod2 === 'number' ? lodBudgetOrIncludeLod2 : 12;
  const includeLod2 =
    typeof lodBudgetOrIncludeLod2 === 'boolean' ? lodBudgetOrIncludeLod2 : includeLod2Opt;
  if (instances.length === 0) return { usesInstancing: false, lod0Draws: 0 };
  const byAsset = new Map<string, InstancedWorldProp[]>();
  for (const inst of instances) {
    const list = byAsset.get(inst.asset) ?? [];
    list.push(inst);
    byAsset.set(inst.asset, list);
  }
  const { instancedKeys, batchedKeys } = partitionScatterKeys(byAsset, maxLod0Draws);
  let lod0Draws = 0;
  for (const asset of instancedKeys) {
    lod0Draws += emitInstancedGroup(
      asset,
      byAsset.get(asset)!,
      writer,
      meshes,
      nodes,
      children,
      materialIdx,
      ensureFoliageMatIdx,
      includeLod2,
    );
  }
  if (batchedKeys.length > 0) {
    const merged = mergeStaticFurnitureGroup(batchedKeys.flatMap((k) => byAsset.get(k)!));
    if (merged.indices.length > 0) {
      const mIdx =
        meshes.push({
          name: 'village_furniture_batch',
          primitives: [compilePropPrimitive(writer, merged, materialIdx)],
        }) - 1;
      children.push(nodes.push({ name: 'village_furniture_batch', mesh: mIdx }) - 1);
      lod0Draws += 1;
    }
  }
  return { usesInstancing: instancedKeys.length > 0, lod0Draws };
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
      swayAmplitude: 0.1,
      swayFrequency: 1.15,
    },
    ashfoxSss: {
      strength: 0.15,
      color: [0.3, 0.44, 0.22],
      power: 2.5,
    },
  },
});
