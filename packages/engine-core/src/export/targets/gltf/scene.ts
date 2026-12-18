import { compareText } from '@ashfox/internal-contracts';
import type { ProjectDocument, SceneNode, Vec3 } from '../../../model';
import {
  boneTransformMatchesCanonicalFrame,
  collectAnimatedNodeIds,
  cubeGeometryPivot,
  isCanonicalBoneFrame,
  isExpressionVariantNode,
} from '../../../model';
import { effectivelyVisibleSceneNodeIds } from '../../../sceneVisibility';
import { compileOpaqueCubeFaceOcclusion } from '../../occlusion/cube';
import { compileMergedModelGltf, compilePerPartModelGltf } from './mesh/rigid';
import {
  gltfNodeGeometryRotation,
  primitiveDataForGltfNode,
  transformPrimitiveByWorldMat4,
} from './mesh/transform';
import { identityMat4, multiplyMat4, trsMat4, type Mat4 } from '../../../math/affine';
import { add3, sub3, scale3, isIdentityRotation, isIdentityScale } from '../../../math/vec3';
import { IDENTITY_QUAT } from '../../../animation/quat';
import { canonicalQuaternionFromEuler } from '../../../model/transform';
import type { GltfMesh, GltfNode, GltfPrimitiveData, GltfSkin } from './contract';
import type { GltfPrimitiveEmitOptions, GltfSceneCompileOptions } from './mesh/binary';

export type { GltfSceneCompileOptions };

interface GltfCompiledScene {
  nodes: GltfNode[];
  meshes: GltfMesh[];
  skins: GltfSkin[];
  rootNodeIndices: number[];
  nodeIndexById: Map<string, number>;
  restTranslationById: Map<string, [number, number, number]>;
  restRotationById: Map<string, [number, number, number]>;
  restScaleById: Map<string, [number, number, number]>;
}

const parentOrigin = (document: ProjectDocument, node: SceneNode): Vec3 => {
  if (node.parentId === null) return [0, 0, 0];
  const parent = document.scene.nodes[node.parentId];
  if (!parent || parent.kind !== 'bone') return [0, 0, 0];
  return add3(parent.transform.pivot, parent.transform.position);
};

const restTranslation = (
  document: ProjectDocument,
  node: SceneNode,
  unitScale: number,
): [number, number, number] => {
  if (node.kind === 'locator') {
    return [...scale3(node.transform.position, unitScale)];
  }
  const geometryPivot = node.kind === 'cube' ? cubeGeometryPivot(node) : node.transform.pivot;
  const origin = add3(geometryPivot, node.transform.position);
  return [...scale3(sub3(origin, parentOrigin(document, node)), unitScale)];
};

const createGltfNode = (
  node: SceneNode,
  translation: [number, number, number],
  compactExtras: boolean,
): GltfNode => {
  const rotation = gltfNodeGeometryRotation(node);
  return {
    name: node.name,
    ...(translation.some((value) => Math.abs(value) > 0.000001) ? { translation } : {}),
    ...(!isIdentityRotation(rotation) ? { rotation: canonicalQuaternionFromEuler(rotation) } : {}),
    ...(!isIdentityScale(node.transform.scale)
      ? {
          scale: [node.transform.scale[0], node.transform.scale[1], node.transform.scale[2]] as [
            number,
            number,
            number,
          ],
        }
      : {}),
    extras: {
      ashfoxId: node.id,
      ...(compactExtras
        ? !node.visible
          ? { visible: false }
          : {}
        : { ashfoxKind: node.kind, visible: node.visible }),
      ...(node.tags ? { ashfoxTags: [...node.tags] } : {}),
    },
  };
};

const assertValidCanonicalBone = (node: SceneNode): void => {
  if (
    node.kind === 'bone' &&
    node.canonicalFrame !== undefined &&
    (!isCanonicalBoneFrame(node.canonicalFrame) || !boneTransformMatchesCanonicalFrame(node))
  ) {
    throw new RangeError(`Bone ${node.id} has an invalid canonical frame.`);
  }
};

export const computeWorldMatrices = (
  orderedNodes: readonly SceneNode[],
  restTranslationById: ReadonlyMap<string, [number, number, number]>,
  restRotationById: ReadonlyMap<string, [number, number, number]>,
  restScaleById: ReadonlyMap<string, [number, number, number]>,
): Map<string, Mat4> => {
  const byId = new Map<string, SceneNode>(orderedNodes.map((n) => [n.id, n]));
  const worldById = new Map<string, Mat4>();
  const resolve = (id: string): Mat4 => {
    const hit = worldById.get(id);
    if (hit) return hit;
    const node = byId.get(id);
    if (!node) return identityMat4();
    const rot = restRotationById.get(id) ?? [0, 0, 0];
    const quat = isIdentityRotation(rot) ? IDENTITY_QUAT : canonicalQuaternionFromEuler(rot);
    const local = trsMat4(
      restTranslationById.get(id) ?? [0, 0, 0],
      quat,
      restScaleById.get(id) ?? [1, 1, 1],
    );
    const world =
      node.parentId && byId.has(node.parentId)
        ? multiplyMat4(resolve(node.parentId), local)
        : local;
    worldById.set(id, world);
    return world;
  };
  for (const node of orderedNodes) resolve(node.id);
  return worldById;
};

const selectKeptNodeIds = (
  document: ProjectDocument,
  orderedNodes: readonly SceneNode[],
  animated: ReadonlySet<string>,
): ReadonlySet<string> => {
  const kept = new Set<string>();
  const isAnim = animated.size > 0;
  for (const node of orderedNodes) {
    const keepLeaf =
      node.kind === 'bone' || node.kind === 'locator' || (isAnim && animated.has(node.id));
    if (!keepLeaf) continue;
    let cur: SceneNode | undefined = node;
    while (cur && !kept.has(cur.id)) {
      kept.add(cur.id);
      cur = cur.parentId ? document.scene.nodes[cur.parentId] : undefined;
    }
  }
  return kept;
};

const linkGltfHierarchy = (
  keptNodes: readonly SceneNode[],
  nodes: GltfNode[],
  nodeIndexById: ReadonlyMap<string, number>,
): void => {
  for (const node of keptNodes) {
    if (node.parentId === null) continue;
    const parentIndex = nodeIndexById.get(node.parentId);
    const childIndex = nodeIndexById.get(node.id);
    if (parentIndex === undefined || childIndex === undefined) continue;
    const parentNode = nodes[parentIndex]!;
    parentNode.children = [...(parentNode.children ?? []), childIndex];
  }
};

export const buildRestMaps = (
  orderedNodes: readonly SceneNode[],
  document: ProjectDocument,
  unitScale: number,
  preserveZeroExprScale = false,
) => {
  const restTranslationById = new Map<string, [number, number, number]>();
  const restRotationById = new Map<string, [number, number, number]>();
  const restScaleById = new Map<string, [number, number, number]>();
  for (const node of orderedNodes) {
    assertValidCanonicalBone(node);
    restTranslationById.set(node.id, restTranslation(document, node, unitScale));
    restRotationById.set(node.id, [...gltfNodeGeometryRotation(node)]);
    const zeroExprScale =
      !preserveZeroExprScale &&
      isExpressionVariantNode(node) &&
      node.transform.scale.some((s) => Math.abs(s) <= 1e-8);
    restScaleById.set(node.id, zeroExprScale ? [1, 1, 1] : [...node.transform.scale]);
  }
  return { restTranslationById, restRotationById, restScaleById };
};

const computeRestWorldMatrices = (
  orderedNodes: readonly SceneNode[],
  document: ProjectDocument,
  unitScale: number,
  preserveZeroExprScale = true,
): Map<string, Mat4> => {
  const { restTranslationById, restRotationById, restScaleById } = buildRestMaps(
    orderedNodes,
    document,
    unitScale,
    preserveZeroExprScale,
  );
  return computeWorldMatrices(orderedNodes, restTranslationById, restRotationById, restScaleById);
};

const buildKeptGltfNodes = (
  document: ProjectDocument,
  orderedNodes: readonly SceneNode[],
  restTranslationById: ReadonlyMap<string, [number, number, number]>,
  options: GltfSceneCompileOptions,
): {
  readonly keptNodes: readonly SceneNode[];
  readonly nodes: GltfNode[];
  readonly nodeIndexById: Map<string, number>;
  readonly rootNodeIndices: number[];
  readonly animated: ReadonlySet<string>;
} => {
  const animated = collectAnimatedNodeIds(document, true);
  const keptSet = options.preservePartNodes
    ? new Set(orderedNodes.map((n) => n.id))
    : selectKeptNodeIds(document, orderedNodes, animated);
  const keptNodes = orderedNodes.filter((n) => keptSet.has(n.id));
  const nodes: GltfNode[] = [];
  const nodeIndexById = new Map<string, number>();
  const compactExtras = !options.preservePartNodes;
  for (const node of keptNodes) {
    nodeIndexById.set(node.id, nodes.length);
    nodes.push(createGltfNode(node, restTranslationById.get(node.id)!, compactExtras));
  }
  linkGltfHierarchy(keptNodes, nodes, nodeIndexById);
  const rootNodeIndices = document.scene.roots
    .map((id) => nodeIndexById.get(id))
    .filter((index): index is number => index !== undefined);
  return { keptNodes, nodes, nodeIndexById, rootNodeIndices, animated };
};

interface FlattenedScenePrimitive {
  readonly node: SceneNode;
  readonly primitive: GltfPrimitiveData;
}

/** Flattens visible rest-pose drawable nodes into world-space glTF primitives. */
export const flattenRestScenePrimitives = (
  document: ProjectDocument,
  options: Omit<GltfPrimitiveEmitOptions, 'cubeFaceOcclusion'> & {
    readonly orderedNodes?: readonly SceneNode[];
    readonly instanceMatrix?: Mat4;
    readonly visibleNodeIds?: ReadonlySet<string>;
  },
): FlattenedScenePrimitive[] => {
  const visibleNodeIds = options.visibleNodeIds ?? effectivelyVisibleSceneNodeIds(document);
  const orderedNodes =
    options.orderedNodes ??
    Object.values(document.scene.nodes)
      .filter((node) => visibleNodeIds.has(node.id))
      .sort((left, right) => compareText(left.id, right.id));
  const worldMap = computeRestWorldMatrices(orderedNodes, document, options.unitScale);
  const emitOpts: GltfPrimitiveEmitOptions = {
    ...options,
    cubeFaceOcclusion: compileOpaqueCubeFaceOcclusion(document, { visibleNodeIds }),
  };
  const out: FlattenedScenePrimitive[] = [];
  for (const node of orderedNodes) {
    if (node.kind === 'bone' || node.kind === 'locator') continue;
    const baseWorld = worldMap.get(node.id);
    if (!baseWorld) continue;
    const world = options.instanceMatrix
      ? multiplyMat4(options.instanceMatrix, baseWorld)
      : baseWorld;
    for (const raw of primitiveDataForGltfNode(document, node, emitOpts)) {
      out.push({ node, primitive: transformPrimitiveByWorldMat4(raw, world, null) });
    }
  }
  return out;
};

export const compileGltfScene = (
  document: ProjectDocument,
  options: GltfSceneCompileOptions,
): GltfCompiledScene => {
  const visibleNodeIds = options.visibleNodeIds ?? effectivelyVisibleSceneNodeIds(document);
  const orderedNodes = Object.values(document.scene.nodes)
    .filter((node) => visibleNodeIds.has(node.id))
    .sort((left, right) => compareText(left.id, right.id));
  const restMaps = buildRestMaps(orderedNodes, document, options.unitScale);
  const worldMatrixById = computeWorldMatrices(
    orderedNodes,
    restMaps.restTranslationById,
    restMaps.restRotationById,
    restMaps.restScaleById,
  );
  const hierarchy = buildKeptGltfNodes(
    document,
    orderedNodes,
    restMaps.restTranslationById,
    options,
  );
  const sceneOpts: GltfSceneCompileOptions = {
    ...options,
    visibleNodeIds,
    cubeFaceOcclusion: compileOpaqueCubeFaceOcclusion(document, { visibleNodeIds }),
  };
  if (options.preservePartNodes) {
    const parts = compilePerPartModelGltf(
      document,
      hierarchy.keptNodes,
      hierarchy.nodes,
      hierarchy.nodeIndexById,
      sceneOpts,
    );
    hierarchy.nodes.push(...parts.childMeshNodes);
    return { ...hierarchy, meshes: parts.meshes, skins: [], ...restMaps };
  }
  const compiled = compileMergedModelGltf(
    document,
    orderedNodes,
    worldMatrixById,
    hierarchy.nodeIndexById,
    hierarchy.animated,
    sceneOpts,
  );
  for (const meshNode of compiled.meshNodes) {
    hierarchy.rootNodeIndices.push(hierarchy.nodes.length);
    hierarchy.nodes.push(meshNode);
  }
  return { ...hierarchy, meshes: compiled.meshes, skins: compiled.skins, ...restMaps };
};
