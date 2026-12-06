import type { GltfMesh, GltfNode } from '../contract';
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
  readonly lod1?: PropPart | null;
};

const bundleVertCount = (b: PropBundleView): number =>
  (b.trunk.positions.length + (b.leafBlocks?.positions.length ?? 0)) / 3;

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

const emitInstancedRoleNode = (
  name: string,
  meshName: string,
  part: PropPart,
  attributes: { readonly TRANSLATION: number; readonly ROTATION: number; readonly SCALE: number },
  writer: GltfBinaryWriter,
  meshes: GltfMesh[],
  nodes: GltfNode[],
  materialIdx: number,
  role: 'scatter_solid' | 'leaf_shell',
  castShadow: boolean,
): number => {
  const prim = compilePropPrimitive(writer, part, materialIdx, part.uv1);
  const meshIdx =
    meshes.push({
      name: meshName,
      primitives: [prim],
      extras: { ashfoxRole: role, ashfoxCastShadow: castShadow },
    }) - 1;
  return (
    nodes.push({
      name,
      mesh: meshIdx,
      extensions: { EXT_mesh_gpu_instancing: { attributes } },
      extras: { ashfoxRole: role, ashfoxCastShadow: castShadow },
    }) - 1
  );
};

const emitInstancedBundle = (
  name: string,
  meshName: string,
  bundle: PropBundleView,
  attributes: { readonly TRANSLATION: number; readonly ROTATION: number; readonly SCALE: number },
  writer: GltfBinaryWriter,
  meshes: GltfMesh[],
  nodes: GltfNode[],
  targetChildren: number[],
  materialIdx: number,
  mats: ScatterMatFactories,
  castShadow: boolean,
): number => {
  targetChildren.push(
    emitInstancedRoleNode(
      name,
      meshName,
      bundle.trunk,
      attributes,
      writer,
      meshes,
      nodes,
      materialIdx,
      'scatter_solid',
      castShadow,
    ),
  );
  if (!bundle.leafBlocks || !mats.leafBlock) return 1;
  targetChildren.push(
    emitInstancedRoleNode(
      `${name}_leaves`,
      `${meshName}_leaves`,
      bundle.leafBlocks,
      attributes,
      writer,
      meshes,
      nodes,
      mats.leafBlock(),
      'leaf_shell',
      false,
    ),
  );
  return 2;
};

const emitInstancedLod12 = (
  asset: string,
  bundle: PropBundleView,
  attributes: { readonly TRANSLATION: number; readonly ROTATION: number; readonly SCALE: number },
  writer: GltfBinaryWriter,
  meshes: GltfMesh[],
  nodes: GltfNode[],
  tierChildren: readonly [number[], number[], number[]],
  materialIdx: number,
  mats: ScatterMatFactories,
): void => {
  if (bundle.lod1) {
    emitInstancedBundle(
      `inst_${asset}_LOD1`,
      `archlod1_${asset}`,
      { trunk: bundle.lod1, leafBlocks: null },
      attributes,
      writer,
      meshes,
      nodes,
      tierChildren[1],
      materialIdx,
      {},
      true,
    );
    return;
  }
  emitInstancedBundle(
    `inst_${asset}_LOD1`,
    `scatter_${asset}_LOD1`,
    buildProceduralPropLod1Bundle(asset),
    attributes,
    writer,
    meshes,
    nodes,
    tierChildren[1],
    materialIdx,
    mats,
    true,
  );
  emitInstancedBundle(
    `inst_${asset}_LOD2`,
    `scatter_${asset}_LOD2`,
    buildProceduralPropLod2Bundle(asset),
    attributes,
    writer,
    meshes,
    nodes,
    tierChildren[2],
    materialIdx,
    mats,
    false,
  );
};

/** Emits `EXT_mesh_gpu_instancing` LOD0/1/2 nodes into their respective chunk tier lists. */
export const emitGpuInstancedGroup = (
  asset: string,
  group: readonly InstancedWorldProp[],
  writer: GltfBinaryWriter,
  meshes: GltfMesh[],
  nodes: GltfNode[],
  tierChildren: readonly [number[], number[], number[]],
  materialIdx: number,
  mats: ScatterMatFactories,
): number => {
  const bundle = resolvePropBundle(asset);
  const attributes = buildGroupAttributes(group, classifyPropAsset(asset).species, writer);
  const lod0Draws = emitInstancedBundle(
    `inst_${asset}`,
    `scatter_${asset}`,
    bundle,
    attributes,
    writer,
    meshes,
    nodes,
    tierChildren[0],
    materialIdx,
    mats,
    true,
  );
  emitInstancedLod12(
    asset,
    bundle,
    attributes,
    writer,
    meshes,
    nodes,
    tierChildren,
    materialIdx,
    mats,
  );
  return lod0Draws;
};
