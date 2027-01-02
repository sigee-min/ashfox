import { optionalLinearVertexColors } from '../../../../textures/vertexColor';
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
  owners?: import('../contract').TriangleOwners;
  positions: Float64Array;
  normals: Float64Array;
  uvs?: Float64Array;
  colors?: Float64Array;
  joints?: Uint32Array;
  material: number | undefined;
  indices: Uint32Array;
}

interface CompiledModelGltf {
  meshes: GltfMesh[];
  skins: GltfSkin[];
  meshNodes: GltfNode[];
}

const appendOwner = (owners: MergedGroup['owners'], prim: GltfPrimitiveData, start: number) => {
  if (!prim.owner) return owners;
  owners ??= [];
  owners.length = start + prim.indices.length / 3;
  return owners.fill(prim.owner, start);
};

// Leave uncoloured geometry neutral when sharing a material with tinted sprigs.
function mergedColors(primitives: readonly GltfPrimitiveData[], length: number) {
  if (!primitives.some((prim) => prim.colors)) return;
  const colors = new Float64Array(length).fill(1);
  let offset = 0;
  for (const prim of primitives) {
    if (prim.colors) colors.set(prim.colors, offset);
    offset += prim.positions.length;
  }
  return colors;
}

const buildMergedGroups = (
  primitives: readonly (GltfPrimitiveData & { readonly jointId?: string | null })[],
  jointIndexById: ReadonlyMap<string, number> | undefined,
): MergedGroup[] => {
  const byKey = new Map<string, PrimitiveBatch>();
  for (const prim of primitives) {
    const hasUvs = prim.uvs !== undefined;
    const key = `${prim.material ?? 'none'}:${hasUvs ? 'uv' : 'plain'}`;
    const batch = byKey.get(key) ?? { material: prim.material, hasUvs, primitives: [] };
    batch.primitives.push(prim);
    byKey.set(key, batch);
  }
  return [...byKey.values()]
    .sort((a, b) => (a.material ?? -1) - (b.material ?? -1) || Number(a.hasUvs) - Number(b.hasUvs))
    .map((batch) => {
      const positions = new GrowableFloat64();
      const normals = new GrowableFloat64();
      const uvs = new GrowableFloat64();
      const joints = new GrowableUint32();
      const indices = new GrowableUint32();
      let owners: MergedGroup['owners'];
      for (const prim of batch.primitives) {
        owners = appendOwner(owners, prim, indices.length / 3);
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
        owners,
        positions: positions.subarray(),
        normals: normals.subarray(),
        colors: mergedColors(batch.primitives, positions.length),
        ...(batch.hasUvs ? { uvs: uvs.subarray() } : {}),
        ...(jointIndexById ? { joints: joints.subarray() } : {}),
        material: batch.material,
        indices: indices.subarray(),
      };
    });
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
      group,
      optionalLinearVertexColors(group.colors, 3),
      tangents,
    );
  });
  return { primitives, bounds };
};

export const buildSkinForMesh = (
  doc: ProjectDocument,
  usedJointIds: readonly string[],
  nodeIdx: ReadonlyMap<string, number>,
  worlds: ReadonlyMap<string, Mat4>,
  bounds: PositionBounds,
  writer: GltfSceneCompileOptions['writer'],
): GltfSkin => {
  const dequant = trsMat4([...bounds.center], [0, 0, 0, 1], [...bounds.halfExtent]);
  const ibmFloats = new GrowableFloat32(usedJointIds.length * 16);
  const joints: number[] = [];
  for (const id of usedJointIds) {
    joints.push(nodeIdx.get(id)!);
    ibmFloats.pushArray(multiplyMat4(invertAffineMat4(worlds.get(id)!), dequant));
  }
  let skeleton: number | undefined;
  if (usedJointIds.length > 0) {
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
    skeleton = common === undefined ? undefined : nodeIdx.get(common);
  }
  return {
    name: `${doc.name}_skin`,
    joints,
    ...(skeleton === undefined ? {} : { skeleton }),
    inverseBindMatrices: writer.addFloatMatrixAccessor(ibmFloats.subarray()),
  };
};

// Both consumers inherit shadow eligibility from the node. Split after quantization
// so the two meshes share the original transform, skin and joint indices.
const emitMeshNodes = (
  meshes: GltfMesh[],
  primitives: GltfMesh['primitives'],
  volumes: ReadonlySet<number>,
  meshName: string,
  nodeName: string,
  pose: Pick<GltfNode, 'skin' | 'translation' | 'scale'>,
): GltfNode[] => {
  const solid: GltfMesh['primitives'] = [];
  const volume: GltfMesh['primitives'] = [];
  for (const primitive of primitives) {
    const only = primitive.material !== undefined && volumes.has(primitive.material);
    (only ? volume : solid).push(primitive);
  }
  const nodes: GltfNode[] = [];
  for (const group of [solid, volume]) {
    if (!group.length) continue;
    const suffix = group === volume ? '_volume' : '';
    const mesh = meshes.push({ name: meshName + suffix, primitives: group }) - 1;
    nodes.push({
      name: nodeName + suffix,
      mesh,
      ...pose,
      ...(group === volume ? { extras: { ashfoxCastShadow: false } } : {}),
    });
  }
  return nodes;
};

const emitQuantizedStaticMesh = (
  prims: readonly GltfPrimitiveData[],
  meshName: string,
  nodeName: string,
  meshes: GltfMesh[],
  opts: GltfSceneCompileOptions,
  volumes: ReadonlySet<number>,
): GltfNode[] => {
  const { primitives, bounds } = compileQuantizedGroups(buildMergedGroups(prims, undefined), opts);
  return emitMeshNodes(meshes, primitives, volumes, meshName, nodeName, {
    translation: [...bounds.center],
    scale: [...bounds.halfExtent],
  });
};

type RigidPrimitive = GltfPrimitiveData & { readonly jointId: string | null };

/** Only an animated driver whose bound triangles all have one owner may be switched. */
const assignDrivers = (
  doc: ProjectDocument,
  primitives: readonly RigidPrimitive[],
  animated: ReadonlySet<string>,
  nodeIdx: ReadonlyMap<string, number>,
) => {
  const owners = new Map<number, Set<string | undefined>>();
  const ancestors = new Map<string, number[]>();
  for (const { jointId, owner } of primitives) {
    if (!jointId) continue;
    let chain = ancestors.get(jointId);
    if (!chain) {
      chain = [];
      for (
        let node: SceneNode | undefined = doc.scene.nodes[jointId];
        node;
        node = node.parentId ? doc.scene.nodes[node.parentId] : undefined
      )
        if (animated.has(node.id)) chain.push(nodeIdx.get(node.id)!);
      ancestors.set(jointId, chain);
    }
    for (const index of chain) {
      const keys = owners.get(index) ?? new Set();
      keys.add(owner?.key);
      owners.set(index, keys);
    }
  }
  for (const primitive of primitives) {
    const { jointId, owner } = primitive;
    if (owner && jointId) {
      const joints = ancestors.get(jointId)!.filter((j) => owners.get(j)!.size === 1);
      primitive.owner = { ...owner, joints };
    }
  }
};

const emissionMaterials = (doc: ProjectDocument, opts: GltfSceneCompileOptions) => {
  const luminous = new Set<number>();
  const volumes = new Set<number>();
  for (const t of Object.values(doc.textures)) {
    if (t.renderMode !== 'emissive' && !t.emissionOnly) continue;
    for (const index of [
      opts.materialByTextureId.get(t.id),
      opts.singleSidedMaterialByTextureId.get(t.id),
    ]) {
      if (index === undefined) continue;
      if (t.renderMode === 'emissive') luminous.add(index);
      if (t.emissionOnly) volumes.add(index);
    }
  }
  return { luminous, volumes };
};

const modelPrimitives = (
  doc: ProjectDocument,
  nodes: readonly SceneNode[],
  worlds: ReadonlyMap<string, Mat4>,
  nodeIdx: ReadonlyMap<string, number>,
  animated: ReadonlySet<string>,
  opts: GltfSceneCompileOptions,
) => {
  const { luminous, volumes } = emissionMaterials(doc, opts);
  const allPrimitives: RigidPrimitive[] = [];
  for (const node of nodes) {
    if (node.kind === 'bone' || node.kind === 'locator') continue;
    const world = worlds.get(node.id)!;
    const jointId = animated.size > 0 ? findDrivingJointId(doc, node, animated) : null;
    const faces = primitiveDataForGltfNode(doc, node, opts);
    for (const source of opts.clip?.(node.id, faces) ?? faces) {
      const primitive = transformPrimitiveByWorldMat4(source, world, jointId);
      const owner = opts.owners?.get(node.id);
      if (owner) {
        const emits =
          owner.emits &&
          ((node.kind === 'cube' && (node.lightEmission ?? 0) > 0) ||
            (source.material !== undefined && luminous.has(source.material)));
        if (emits || !owner.emits) primitive.owner = { ...owner, emits };
      }
      allPrimitives.push(primitive);
    }
  }
  if (!doc.states && opts.owners?.size && animated.size)
    assignDrivers(doc, allPrimitives, animated, nodeIdx);
  return { allPrimitives, volumes };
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
  const { allPrimitives, volumes } = modelPrimitives(doc, nodes, worlds, nodeIdx, animated, opts);
  let skinned = allPrimitives.filter((p) => p.jointId !== null);
  let statics = allPrimitives.filter((p) => p.jointId === null);
  const rootBoneId =
    skinned.length > 0 && statics.length > 0
      ? (nodes.find((n) => {
          if (n.kind !== 'bone' || !nodeIdx.has(n.id)) return false;
          for (let cur: SceneNode | undefined = n; cur;) {
            if (animated.has(cur.id)) return false;
            cur = cur.parentId ? doc.scene.nodes[cur.parentId] : undefined;
          }
          return true;
        })?.id ?? null)
      : null;
  if (rootBoneId !== null) {
    skinned = [...skinned, ...statics.map((p) => ({ ...p, jointId: rootBoneId }))];
    statics = [];
  }
  if (skinned.length > 0) {
    const usedSet = new Set(skinned.map((p) => p.jointId!));
    const usedJointIds = nodes.filter((n) => usedSet.has(n.id)).map((n) => n.id);
    const jointIndexById = new Map(usedJointIds.map((id, idx) => [id, idx]));
    const { primitives, bounds } = compileQuantizedGroups(
      buildMergedGroups(skinned, jointIndexById),
      opts,
    );
    const skinIdx =
      skins.push(buildSkinForMesh(doc, usedJointIds, nodeIdx, worlds, bounds, opts.writer)) - 1;
    meshNodes.push(
      ...emitMeshNodes(meshes, primitives, volumes, `${doc.name}_skinned`, `${doc.name}_mesh`, {
        skin: skinIdx,
      }),
    );
  }
  if (statics.length > 0) {
    meshNodes.push(
      ...emitQuantizedStaticMesh(
        statics,
        `${doc.name}_static`,
        `${doc.name}_static`,
        meshes,
        opts,
        volumes,
      ),
    );
  }
  return { meshes, skins, meshNodes };
};

/** Keeps each drawable node’s geometry under its own parent so build replay can reveal individual parts. */
export const compilePerPartModelGltf = (
  doc: ProjectDocument,
  keptNodes: readonly SceneNode[],
  gltfNodes: GltfNode[],
  nodeIdx: ReadonlyMap<string, number>,
  opts: GltfSceneCompileOptions,
): { readonly meshes: GltfMesh[]; readonly childMeshNodes: GltfNode[] } => {
  const meshes: GltfMesh[] = [];
  const childMeshNodes: GltfNode[] = [];
  const { volumes } = emissionMaterials(doc, opts);
  for (const node of keptNodes) {
    if (node.kind === 'bone' || node.kind === 'locator') continue;
    const prims = primitiveDataForGltfNode(doc, node, opts);
    if (prims.length === 0) continue;
    const childIndex = gltfNodes.length + childMeshNodes.length;
    const children = emitQuantizedStaticMesh(
      prims,
      `${node.name}_mesh`,
      `${node.name}_prim`,
      meshes,
      opts,
      volumes,
    );
    childMeshNodes.push(...children);
    const parentIdx = nodeIdx.get(node.id);
    if (parentIdx !== undefined) {
      const parent = gltfNodes[parentIdx]!;
      parent.children = [...(parent.children ?? []), ...children.map((_, i) => childIndex + i)];
    }
  }
  return { meshes, childMeshNodes };
};
