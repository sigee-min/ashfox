import type { GltfMesh, GltfNode, GltfPrimitive } from '../contract';
import type { GltfBinaryWriter } from '../mesh/binary';
import { quaternionFromEuler } from '../spatial';
import { buildProceduralPropLod1Bundle, buildProceduralPropLod2Bundle } from './worldPropLod2';
import { classifyPropAsset, type PropGeometry } from './worldPropVoxels';
import { compilePropPrimitive, instanceScale, type ScatterMatFactories } from './worldScatter';
import { resolvePropBundle, type InstancedWorldProp } from './worldScatterBatch';

const COALESCE_VERT_BUDGET = 10_000;
const MIN_GPU_INSTANCE_COUNT = 4;

type PropPart = PropGeometry & { readonly uv1?: readonly number[] };
type PropBundleView = {
  readonly trunk: PropPart;
  readonly leafBlocks: PropPart | null;
  readonly foliage: PropPart | null;
  readonly lod1?: PropPart | null;
};

const bundleVertCount = (b: PropBundleView): number =>
  (b.trunk.positions.length +
    (b.leafBlocks?.positions.length ?? 0) +
    (b.foliage?.positions.length ?? 0)) /
  3;

/** Splits dense repeated species (>=4 instances, >10k total verts) into GPU-instanced batches. */
export const partitionScatterByCost = (
  instances: readonly InstancedWorldProp[],
): {
  readonly instancedGroups: readonly (readonly [string, readonly InstancedWorldProp[]])[];
  readonly coalesced: readonly InstancedWorldProp[];
} => {
  const byAsset = new Map<string, InstancedWorldProp[]>();
  for (const inst of instances) {
    const list = byAsset.get(inst.asset);
    if (list) list.push(inst);
    else byAsset.set(inst.asset, [inst]);
  }
  const instancedGroups: [string, InstancedWorldProp[]][] = [];
  const coalesced: InstancedWorldProp[] = [];
  for (const [asset, group] of byAsset) {
    const verts = bundleVertCount(resolvePropBundle(asset));
    if (group.length >= MIN_GPU_INSTANCE_COUNT && verts * group.length > COALESCE_VERT_BUDGET) {
      instancedGroups.push([asset, group]);
    } else {
      for (const inst of group) coalesced.push(inst);
    }
  }
  return { instancedGroups, coalesced };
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

const emitInstancedBundleNode = (
  name: string,
  meshName: string,
  bundle: PropBundleView,
  attributes: { readonly TRANSLATION: number; readonly ROTATION: number; readonly SCALE: number },
  writer: GltfBinaryWriter,
  meshes: GltfMesh[],
  nodes: GltfNode[],
  materialIdx: number,
  mats: ScatterMatFactories,
): { readonly nodeIdx: number; readonly primCount: number } => {
  const prims: GltfPrimitive[] = [compilePropPrimitive(writer, bundle.trunk, materialIdx)];
  if (bundle.leafBlocks && mats.leafBlock) {
    prims.push(
      compilePropPrimitive(writer, bundle.leafBlocks, mats.leafBlock(), bundle.leafBlocks.uv1),
    );
  }
  if (bundle.foliage && mats.foliage) {
    prims.push(compilePropPrimitive(writer, bundle.foliage, mats.foliage(), bundle.foliage.uv1));
  }
  const meshIdx = meshes.push({ name: meshName, primitives: prims }) - 1;
  const nodeIdx =
    nodes.push({ name, mesh: meshIdx, extensions: { EXT_mesh_gpu_instancing: { attributes } } }) -
    1;
  return { nodeIdx, primCount: prims.length };
};

const attachInstancedLods = (
  asset: string,
  bundle: PropBundleView,
  attributes: { readonly TRANSLATION: number; readonly ROTATION: number; readonly SCALE: number },
  lod0NodeIdx: number,
  writer: GltfBinaryWriter,
  meshes: GltfMesh[],
  nodes: GltfNode[],
  materialIdx: number,
  mats: ScatterMatFactories,
): void => {
  if (bundle.lod1) {
    const l1 = emitInstancedBundleNode(
      `inst_${asset}_LOD1`,
      `archlod1_${asset}`,
      { trunk: bundle.lod1, leafBlocks: null, foliage: null },
      attributes,
      writer,
      meshes,
      nodes,
      materialIdx,
      {},
    );
    nodes[lod0NodeIdx]!.extensions = {
      ...nodes[lod0NodeIdx]!.extensions,
      MSFT_lod: { ids: [l1.nodeIdx] },
    };
    return;
  }
  const l1 = emitInstancedBundleNode(
    `inst_${asset}_LOD1`,
    `scatter_${asset}_LOD1`,
    buildProceduralPropLod1Bundle(asset),
    attributes,
    writer,
    meshes,
    nodes,
    materialIdx,
    mats,
  );
  const l2 = emitInstancedBundleNode(
    `inst_${asset}_LOD2`,
    `scatter_${asset}_LOD2`,
    buildProceduralPropLod2Bundle(asset),
    attributes,
    writer,
    meshes,
    nodes,
    materialIdx,
    mats,
  );
  nodes[lod0NodeIdx]!.extensions = {
    ...nodes[lod0NodeIdx]!.extensions,
    MSFT_lod: { ids: [l1.nodeIdx, l2.nodeIdx] },
  };
};

/** Emits one `EXT_mesh_gpu_instancing` node with MSFT_lod LOD1/LOD2 for dense repeated scatter species. */
export const emitGpuInstancedGroup = (
  asset: string,
  group: readonly InstancedWorldProp[],
  writer: GltfBinaryWriter,
  meshes: GltfMesh[],
  nodes: GltfNode[],
  children: number[],
  materialIdx: number,
  mats: ScatterMatFactories,
): number => {
  const bundle = resolvePropBundle(asset);
  const attributes = buildGroupAttributes(group, classifyPropAsset(asset).species, writer);
  const lod0 = emitInstancedBundleNode(
    `inst_${asset}`,
    `scatter_${asset}`,
    bundle,
    attributes,
    writer,
    meshes,
    nodes,
    materialIdx,
    mats,
  );
  children.push(lod0.nodeIdx);
  attachInstancedLods(
    asset,
    bundle,
    attributes,
    lod0.nodeIdx,
    writer,
    meshes,
    nodes,
    materialIdx,
    mats,
  );
  return lod0.primCount;
};
