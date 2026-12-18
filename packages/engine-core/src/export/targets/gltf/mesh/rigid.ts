import { GrowableFloat32, GrowableFloat64, GrowableUint32 } from '../../../../math/typedBuffer';
import type { ProjectDocument, SceneNode } from '../../../../model';
import type { GltfMesh, GltfNode, GltfSkin } from '../contract';
import type { GltfPrimitiveData } from '../contract';
import type { GltfSceneCompileOptions } from './binary';
import { compileGltfPrimitive } from './primitive';
import { computeOrthogonalTangents } from './tangent';
import { invertAffineMat4, multiplyMat4, trsMat4, type Mat4 } from '../../../../math/affine';
import {
  findDrivingJointId,
  primitiveDataForGltfNode,
  transformPrimitiveByWorldMat4,
} from './transform';
import {
  computePositionsBounds,
  normalizePositionsWithBounds,
  type PositionBounds,
} from './binary';

interface PrimitiveBatch {
  material: number | undefined;
  hasUvs: boolean;
  primitives: Array<GltfPrimitiveData & { jointId?: string | null }>;
}

interface MergedGroup {
  positions: Float64Array;
  normals: Float64Array;
  uvs?: Float64Array;
  joints?: Uint32Array;
  material: number | undefined;
  indices: Uint32Array;
}

interface CompiledModelGltf {
  meshes: GltfMesh[];
  skins: GltfSkin[];
  meshNodes: GltfNode[];
}

const batchKey = (material: number | undefined, hasUvs: boolean): string =>
  `${material ?? 'none'}:${hasUvs ? 'uv' : 'plain'}`;

const compareBatches = (left: PrimitiveBatch, right: PrimitiveBatch): number =>
  (left.material ?? -1) - (right.material ?? -1) || Number(left.hasUvs) - Number(right.hasUvs);

const mergeBatch = (
  batch: PrimitiveBatch,
  jointIndexById: ReadonlyMap<string, number> | undefined,
): MergedGroup => {
  const positions = new GrowableFloat64();
  const normals = new GrowableFloat64();
  const uvs = new GrowableFloat64();
  const joints = new GrowableUint32();
  const indices = new GrowableUint32();
  for (const prim of batch.primitives) {
    const base = positions.length / 3;
    positions.pushArray(prim.positions);
    normals.pushArray(prim.normals);
    if (batch.hasUvs && prim.uvs) uvs.pushArray(prim.uvs);
    if (jointIndexById && prim.jointId !== undefined && prim.jointId !== null) {
      const jointIdx = jointIndexById.get(prim.jointId)!;
      const vCount = prim.positions.length / 3;
      joints.ensure(vCount);
      for (let v = 0; v < vCount; v += 1) joints.push(jointIdx);
    }
    indices.pushOffset(prim.indices, base);
  }
  return {
    positions: positions.subarray(),
    normals: normals.subarray(),
    ...(batch.hasUvs ? { uvs: uvs.subarray() } : {}),
    ...(jointIndexById ? { joints: joints.subarray() } : {}),
    material: batch.material,
    indices: indices.subarray(),
  };
};

const buildMergedGroups = (
  primitives: readonly (GltfPrimitiveData & { readonly jointId?: string | null })[],
  jointIndexById: ReadonlyMap<string, number> | undefined,
): MergedGroup[] => {
  const byKey = new Map<string, PrimitiveBatch>();
  for (const prim of primitives) {
    const hasUvs = prim.uvs !== undefined;
    const key = batchKey(prim.material, hasUvs);
    const batch = byKey.get(key) ?? { material: prim.material, hasUvs, primitives: [] };
    batch.primitives.push(prim);
    byKey.set(key, batch);
  }
  return [...byKey.values()].sort(compareBatches).map((batch) => mergeBatch(batch, jointIndexById));
};

const compileQuantizedGroups = (
  groups: readonly MergedGroup[],
  options: GltfSceneCompileOptions,
): {
  readonly primitives: ReturnType<typeof compileGltfPrimitive>[];
  readonly bounds: PositionBounds;
} => {
  const bounds = computePositionsBounds(groups.map((group) => group.positions));
  const primitives = groups.map((group) => {
    const positions = normalizePositionsWithBounds(group.positions, bounds);
    const needsTangents =
      group.material !== undefined &&
      options.normalMaterialIndices?.has(group.material) &&
      group.uvs !== undefined &&
      group.indices.length >= 3;
    const tangents = needsTangents
      ? computeOrthogonalTangents(group.positions, group.normals, group.uvs!, group.indices)
      : undefined;
    return compileGltfPrimitive(
      options.writer,
      positions,
      group.normals,
      group.uvs,
      group.joints,
      group.material,
      group.indices,
      undefined,
      tangents,
    );
  });
  return { primitives, bounds };
};

const findCommonSkeletonNode = (
  doc: ProjectDocument,
  usedJointIds: readonly string[],
  nodeIdx: ReadonlyMap<string, number>,
): number | undefined => {
  if (usedJointIds.length === 0) return undefined;
  const chains = usedJointIds.map((id) => {
    const path: string[] = [];
    for (let cur: SceneNode | undefined = doc.scene.nodes[id]; cur;) {
      path.push(cur.id);
      cur = cur.parentId ? doc.scene.nodes[cur.parentId] : undefined;
    }
    return path.reverse();
  });
  let common: string | undefined;
  const minLen = Math.min(...chains.map((c) => c.length));
  for (let depth = 0; depth < minLen; depth += 1) {
    const cand = chains[0]![depth]!;
    if (!chains.every((c) => c[depth] === cand)) break;
    common = cand;
  }
  return common === undefined ? undefined : nodeIdx.get(common);
};

const buildSkinForMesh = (
  doc: ProjectDocument,
  usedJointIds: readonly string[],
  nodeIdx: ReadonlyMap<string, number>,
  worlds: ReadonlyMap<string, Mat4>,
  bounds: PositionBounds,
  opts: GltfSceneCompileOptions,
): GltfSkin => {
  const dequant = trsMat4([...bounds.center], [0, 0, 0, 1], [...bounds.halfExtent]);
  const ibmFloats = new GrowableFloat32(usedJointIds.length * 16);
  const joints: number[] = [];
  for (const id of usedJointIds) {
    joints.push(nodeIdx.get(id)!);
    const inv = invertAffineMat4(worlds.get(id)!);
    ibmFloats.pushArray(multiplyMat4(inv, dequant));
  }
  const skeleton = findCommonSkeletonNode(doc, usedJointIds, nodeIdx);
  return {
    name: `${doc.name}_skin`,
    joints,
    ...(skeleton === undefined ? {} : { skeleton }),
    inverseBindMatrices: opts.writer.addFloatMatrixAccessor(ibmFloats.subarray()),
  };
};

const isStaticBoneChain = (
  doc: ProjectDocument,
  node: SceneNode,
  animated: ReadonlySet<string>,
): boolean => {
  for (let cur: SceneNode | undefined = node; cur;) {
    if (animated.has(cur.id)) return false;
    cur = cur.parentId ? doc.scene.nodes[cur.parentId] : undefined;
  }
  return true;
};

const findStaticRootBoneId = (
  doc: ProjectDocument,
  nodes: readonly SceneNode[],
  nodeIdx: ReadonlyMap<string, number>,
  animated: ReadonlySet<string>,
): string | null =>
  nodes.find((n) => n.kind === 'bone' && nodeIdx.has(n.id) && isStaticBoneChain(doc, n, animated))
    ?.id ?? null;

type JointPrimitiveData = GltfPrimitiveData & { readonly jointId: string | null };

interface SkinEmitState {
  readonly doc: ProjectDocument;
  readonly nodes: readonly SceneNode[];
  readonly worlds: ReadonlyMap<string, Mat4>;
  readonly nodeIdx: ReadonlyMap<string, number>;
  readonly opts: GltfSceneCompileOptions;
  readonly meshes: GltfMesh[];
  readonly skins: GltfSkin[];
  readonly meshNodes: GltfNode[];
}

const collectTransformedPrimitives = (
  st: SkinEmitState,
  animated: ReadonlySet<string>,
): JointPrimitiveData[] => {
  const out: JointPrimitiveData[] = [];
  for (const node of st.nodes) {
    if (node.kind === 'bone' || node.kind === 'locator') continue;
    const world = st.worlds.get(node.id)!;
    const jointId = animated.size > 0 ? findDrivingJointId(st.doc, node, animated) : null;
    for (const source of primitiveDataForGltfNode(st.doc, node, st.opts)) {
      out.push(transformPrimitiveByWorldMat4(source, world, jointId));
    }
  }
  return out;
};

const emitSkinnedModelMesh = (st: SkinEmitState, skinned: readonly JointPrimitiveData[]): void => {
  const usedSet = new Set(skinned.map((p) => p.jointId!));
  const usedJointIds = st.nodes.filter((n) => usedSet.has(n.id)).map((n) => n.id);
  const jointIndexById = new Map(usedJointIds.map((id, idx) => [id, idx]));
  const { primitives, bounds } = compileQuantizedGroups(
    buildMergedGroups(skinned, jointIndexById),
    st.opts,
  );
  const skinIdx = st.skins.length;
  st.skins.push(buildSkinForMesh(st.doc, usedJointIds, st.nodeIdx, st.worlds, bounds, st.opts));
  const meshIdx = st.meshes.length;
  st.meshes.push({ name: `${st.doc.name}_skinned`, primitives });
  st.meshNodes.push({ name: `${st.doc.name}_mesh`, mesh: meshIdx, skin: skinIdx });
};

/** Merges model geometry into rigid static and skinned glTF mesh batches. */
export const compileMergedModelGltf = (
  doc: ProjectDocument,
  nodes: readonly SceneNode[],
  worlds: ReadonlyMap<string, Mat4>,
  nodeIdx: ReadonlyMap<string, number>,
  animated: ReadonlySet<string>,
  opts: GltfSceneCompileOptions,
): CompiledModelGltf => {
  const [meshes, skins, meshNodes] = [[] as GltfMesh[], [] as GltfSkin[], [] as GltfNode[]];
  const st: SkinEmitState = { doc, nodes, worlds, nodeIdx, opts, meshes, skins, meshNodes };
  const allPrimitives = collectTransformedPrimitives(st, animated);
  let skinned = allPrimitives.filter((p) => p.jointId !== null);
  let statics = allPrimitives.filter((p) => p.jointId === null);
  const rootBoneId =
    skinned.length > 0 && statics.length > 0
      ? findStaticRootBoneId(doc, nodes, nodeIdx, animated)
      : null;
  if (rootBoneId !== null) {
    skinned = [...skinned, ...statics.map((p) => ({ ...p, jointId: rootBoneId }))];
    statics = [];
  }
  if (skinned.length > 0) emitSkinnedModelMesh(st, skinned);
  if (statics.length > 0) {
    const { primitives, bounds } = compileQuantizedGroups(
      buildMergedGroups(statics, undefined),
      opts,
    );
    const meshIdx = meshes.length;
    meshes.push({ name: `${doc.name}_static`, primitives });
    meshNodes.push({
      name: `${doc.name}_static`,
      mesh: meshIdx,
      translation: [bounds.center[0], bounds.center[1], bounds.center[2]],
      scale: [bounds.halfExtent[0], bounds.halfExtent[1], bounds.halfExtent[2]],
    });
  }
  return { meshes, skins, meshNodes };
};

/** Emits one child mesh node per drawable node so build replay can reveal individual parts. */
export const compilePerPartModelGltf = (
  doc: ProjectDocument,
  keptNodes: readonly SceneNode[],
  gltfNodes: GltfNode[],
  nodeIdx: ReadonlyMap<string, number>,
  opts: GltfSceneCompileOptions,
): { readonly meshes: GltfMesh[]; readonly childMeshNodes: GltfNode[] } => {
  const meshes: GltfMesh[] = [];
  const childMeshNodes: GltfNode[] = [];
  for (const node of keptNodes) {
    if (node.kind === 'bone' || node.kind === 'locator') continue;
    const prims = primitiveDataForGltfNode(doc, node, opts);
    if (prims.length === 0) continue;
    const { primitives, bounds } = compileQuantizedGroups(
      buildMergedGroups(prims, undefined),
      opts,
    );
    const meshIdx = meshes.length;
    meshes.push({ name: `${node.name}_mesh`, primitives });
    const childIndex = gltfNodes.length + childMeshNodes.length;
    childMeshNodes.push({
      name: `${node.name}_prim`,
      mesh: meshIdx,
      translation: [bounds.center[0], bounds.center[1], bounds.center[2]],
      scale: [bounds.halfExtent[0], bounds.halfExtent[1], bounds.halfExtent[2]],
    });
    const parentIdx = nodeIdx.get(node.id);
    if (parentIdx !== undefined) {
      const parent = gltfNodes[parentIdx]!;
      parent.children = [...(parent.children ?? []), childIndex];
    }
  }
  return { meshes, childMeshNodes };
};
