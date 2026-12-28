import { remapUvsByRect } from './material/atlasPack';
import { compareText } from '@ashfox/internal-contracts';
import type { ProjectDocument, SceneNode, Vec3 } from '../../../model';
import {
  boneTransformMatchesCanonicalFrame,
  collectAnimatedNodeIds,
  cubeGeometryPivot,
  isCanonicalBoneFrame,
} from '../../../model';
import { jointBinding } from '../../../model/joint';
import { effectivelyVisibleSceneNodeIds } from '../../../sceneVisibility';
import { compileOpaqueCubeFaceOcclusion } from '../../occlusion/cube';
import { compileMergedModelGltf, compilePerPartModelGltf } from './mesh/rigid';
import { gltfNodeGeometryRotation } from './mesh/transform';
import { identityMat4, multiplyMat4, trsMat4, type Mat4 } from '../../../math/affine';
import { add3, sub3, scale3, isIdentityRotation, isIdentityScale } from '../../../math/vec3';
import { IDENTITY_QUAT } from '../../../animation/quat';
import { canonicalQuaternionFromEuler } from '../../../model/transform';
import type { GltfMesh, GltfNode, GltfSkin } from './contract';
import type { GltfSceneCompileOptions } from './mesh/binary';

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
      ...(node.kind === 'bone' && {
        ashfox: {
          id: node.id,
          parentId: node.parentId,
          ...jointBinding(node),
          ...(node.limits && { limits: node.limits }),
        },
      }),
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
) => {
  const restTranslationById = new Map<string, [number, number, number]>();
  const restRotationById = new Map<string, [number, number, number]>();
  const restScaleById = new Map<string, [number, number, number]>();
  for (const node of orderedNodes) {
    assertValidCanonicalBone(node);
    restTranslationById.set(node.id, restTranslation(document, node, unitScale));
    restRotationById.set(node.id, [...gltfNodeGeometryRotation(node)]);
    // STEP carrier values are absolute. Composing against a dormant
    // locator's zero scale would erase its entire activation window.
    restScaleById.set(
      node.id,
      node.kind === 'locator' && node.patch ? [1, 1, 1] : [...node.transform.scale],
    );
  }
  return { restTranslationById, restRotationById, restScaleById };
};

export const computeRestWorldMatrices = (
  orderedNodes: readonly SceneNode[],
  document: ProjectDocument,
  unitScale: number,
): Map<string, Mat4> => {
  const { restTranslationById, restRotationById, restScaleById } = buildRestMaps(
    orderedNodes,
    document,
    unitScale,
  );
  return computeWorldMatrices(orderedNodes, restTranslationById, restRotationById, restScaleById);
};

const groupPatchNodes = (nodes: readonly SceneNode[]) => {
  const groups = new Map<string, Extract<SceneNode, { kind: 'locator' }>[]>();
  for (const node of nodes)
    if (node.kind === 'locator' && node.patch) {
      const group = groups.get(node.patch.slot) ?? [];
      group.push(node);
      groups.set(node.patch.slot, group);
    }
  return groups;
};

// Each slot owns disjoint bits in one instance word. Zero always selects
// the original face. Materials share the immutable atlas mapping.
const compilePaintChoices = (nodes: readonly SceneNode[], options: GltfSceneCompileOptions) => {
  const groups = groupPatchNodes(nodes);
  const result = new Map<string, { mask: number; value: number }>();
  let shift = 0;
  for (const group of groups.values()) {
    const bits = Math.ceil(Math.log2(group.length));
    if (shift + bits > 32)
      throw new RangeError('Tracked patches exceed one 32-bit instance selector.');
    const mask = (2 ** bits - 1) * 2 ** shift;
    let index = 0;
    for (const node of group) {
      const { texture, rect, offset } = node.patch!;
      const value = node.transform.scale[0] === 1 ? 0 : ++index * 2 ** shift;
      result.set(node.id, { mask, value });
      if (!value || !options.materials) continue;
      const atlas = options.uvRectByTextureId?.get(texture);
      const tile = {
        mask,
        value,
        rect: remapUvsByRect(rect, atlas)!,
        offset: atlas ? [offset[0] * atlas.uSpan, offset[1] * atlas.vSpan] : offset,
      };
      for (const id of new Set([
        options.materialByTextureId.get(texture),
        options.singleSidedMaterialByTextureId.get(texture),
      ])) {
        if (id === undefined) continue;
        const material = options.materials[id]!;
        const extras = (material.extras ??= {});
        (extras.ashfoxPatches ??= []).push(tile);
      }
    }
    shift += bits;
  }
  return result;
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
  const animated = options.leaves ?? collectAnimatedNodeIds(document, true);
  const keptSet = options.preservePartNodes
    ? new Set(orderedNodes.map((n) => n.id))
    : selectKeptNodeIds(document, orderedNodes, animated);
  const keptNodes = orderedNodes.filter((n) => keptSet.has(n.id));
  const nodes: GltfNode[] = [];
  const nodeIndexById = new Map<string, number>();
  const choices = compilePaintChoices(keptNodes, options);
  const compactExtras = !options.preservePartNodes;
  for (const node of keptNodes) {
    nodeIndexById.set(node.id, nodes.length);
    const gltf = createGltfNode(node, restTranslationById.get(node.id)!, compactExtras);
    const patch = choices.get(node.id);
    if (patch) gltf.extras!.ashfoxPatch = patch;
    if (options.leaves?.has(node.id)) gltf.extras!.ashfoxRole = 'structure_leaf';
    nodes.push(gltf);
  }
  linkGltfHierarchy(keptNodes, nodes, nodeIndexById);
  const rootNodeIndices = document.scene.roots
    .map((id) => nodeIndexById.get(id))
    .filter((index): index is number => index !== undefined);
  return { keptNodes, nodes, nodeIndexById, rootNodeIndices, animated };
};

export const compileGltfScene = (
  document: ProjectDocument,
  options: GltfSceneCompileOptions,
): GltfCompiledScene => {
  const visibleNodeIds = effectivelyVisibleSceneNodeIds(document);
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
    cubeFaceOcclusion: compileOpaqueCubeFaceOcclusion(document),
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
    if (options.leaves && meshNode.skin !== undefined)
      (meshNode.extras ??= {}).ashfoxRole = 'structure_rig';
    hierarchy.rootNodeIndices.push(hierarchy.nodes.length);
    hierarchy.nodes.push(meshNode);
  }
  return { ...hierarchy, meshes: compiled.meshes, skins: compiled.skins, ...restMaps };
};
