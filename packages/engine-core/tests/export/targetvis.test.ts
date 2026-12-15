import assert from 'node:assert/strict';

import {
  IDENTITY_TRANSFORM,
  computeModelColliders,
  effectivelyVisibleSceneNodeIds,
  isSceneNodeEffectivelyVisible,
  type BoneNode,
  type CubeNode,
  type ProjectDocument,
  type SceneNode,
} from '../../src';
import { analyzeSceneGeometry } from '../../src/audit/model/geometry';
import { adaptProjectForExport, type ExportAdaptedDocument } from '../../src/export/adapter';
import { validateExportTarget } from '../../src/export/pipeline/validate';
import { validateFormatProfile } from '../../src/export/targetCheck/validate';
import type { InvariantFinding } from '../../src/validation/contract';
import { createSceneProject } from '../helpers';

const CHAIN_DEPTH = 256;

const retextureFaces = (faces: CubeNode['faces'], textureId: string): CubeNode['faces'] => ({
  north: { ...faces.north, textureId },
  south: { ...faces.south, textureId },
  east: { ...faces.east, textureId },
  west: { ...faces.west, textureId },
  up: { ...faces.up, textureId },
  down: { ...faces.down, textureId },
});

const buildBoneChainNodes = (depth: number): Record<string, SceneNode> => {
  const nodes: Record<string, SceneNode> = {};
  for (let index = 0; index < depth; index += 1) {
    const id = `bone_${index}`;
    const bone: BoneNode = {
      id,
      kind: 'bone',
      name: id,
      parentId: index === 0 ? null : `bone_${index - 1}`,
      transform: { ...IDENTITY_TRANSFORM },
      visible: true,
    };
    nodes[id] = bone;
  }
  return nodes;
};

const createDeepHierarchyProject = (
  includeHiddenSecondTexture: boolean,
  depth = CHAIN_DEPTH,
): ProjectDocument => {
  const base = createSceneProject();
  const baseCube = base.scene.nodes['cube-body'];
  if (!baseCube || baseCube.kind !== 'cube') {
    throw new Error('visibility test fixture missing cube-body');
  }

  const nodes = buildBoneChainNodes(depth);
  const leafCube: CubeNode = {
    ...baseCube,
    id: 'cube_leaf',
    name: 'cube_leaf',
    parentId: `bone_${depth - 1}`,
    transform: { ...IDENTITY_TRANSFORM },
    visible: true,
  };
  const hiddenBranch: BoneNode = {
    id: 'bone_hidden',
    kind: 'bone',
    name: 'bone_hidden',
    parentId: 'bone_0',
    transform: { ...IDENTITY_TRANSFORM },
    visible: false,
  };
  const altTextureId = 'texture-alt';
  const hiddenCube: CubeNode = {
    ...leafCube,
    id: 'cube_under_hidden',
    name: 'cube_under_hidden',
    parentId: hiddenBranch.id,
    visible: true,
    faces: includeHiddenSecondTexture
      ? retextureFaces(leafCube.faces, altTextureId)
      : leafCube.faces,
  };
  nodes[leafCube.id] = leafCube;
  nodes[hiddenBranch.id] = hiddenBranch;
  nodes[hiddenCube.id] = hiddenCube;

  const textures = includeHiddenSecondTexture
    ? {
        ...base.textures,
        [altTextureId]: {
          ...base.textures['texture-base']!,
          id: altTextureId,
          name: 'ashfox_alt',
        },
      }
    : base.textures;

  return { ...base, scene: { roots: ['bone_0'], nodes }, textures };
};

const addBoneAnimation = (document: ProjectDocument, targetNodeId: string): ProjectDocument => ({
  ...document,
  animations: {
    idle: {
      id: 'idle',
      name: 'idle',
      durationSeconds: 1,
      fps: 20,
      loop: 'loop',
      channels: {
        rot: {
          id: 'rot',
          targetNodeId,
          property: 'rotation',
          keys: [
            { id: 'k0', timeSeconds: 0, value: [0, 0, 0], interpolation: 'linear' },
            { id: 'k1', timeSeconds: 1, value: [0, 15, 0], interpolation: 'linear' },
          ],
        },
      },
      triggers: {},
    },
  },
});

const instrumentParentReads = (document: ProjectDocument, bonesOnly = true): (() => number) => {
  let parentIdReads = 0;
  for (const node of Object.values(document.scene.nodes)) {
    if (bonesOnly && node.kind !== 'bone') continue;
    const parentId = node.parentId;
    Object.defineProperty(node, 'parentId', {
      configurable: true,
      enumerable: true,
      get() {
        parentIdReads += 1;
        return parentId;
      },
    });
  }
  return () => parentIdReads;
};

const collectFormatFindings = (document: ExportAdaptedDocument): readonly InvariantFinding[] => {
  const findings: InvariantFinding[] = [];
  validateFormatProfile(document, (finding) => findings.push(finding));
  return findings;
};

// 1. Deep-chain visibility resolution is iterative and matches single-node checks.
{
  const deepProject = createDeepHierarchyProject(false, 4_096);
  const visible = effectivelyVisibleSceneNodeIds(deepProject);
  assert.equal(visible.size, 4_096 + 1);
  assert.equal(visible.has('bone_4095'), true);
  assert.equal(visible.has('cube_leaf'), true);
  assert.equal(visible.has('bone_hidden'), false);
  assert.equal(visible.has('cube_under_hidden'), false);
  assert.equal(isSceneNodeEffectivelyVisible(deepProject, 'cube_leaf'), true);
  assert.equal(isSceneNodeEffectivelyVisible(deepProject, 'cube_under_hidden'), false);
}

// Audit and collider generation share the same effective visibility, even when the
// leaves are encountered before any ancestor has been memoized.
{
  const deep = createDeepHierarchyProject(false);
  const project = {
    ...deep,
    scene: { ...deep.scene, nodes: Object.fromEntries(Object.entries(deep.scene.nodes).reverse()) },
  };
  const visible = effectivelyVisibleSceneNodeIds(project);
  const audit = analyzeSceneGeometry(project.scene, project.textures);
  assert.equal(visible.size, CHAIN_DEPTH + 1);
  assert.deepEqual(audit.visibleNodeIds, visible);
  assert.deepEqual(
    audit.obbs.map((obb) => obb.nodeId),
    ['cube_leaf'],
  );
  assert.equal(audit.boneCount, CHAIN_DEPTH);

  const leaf = project.scene.nodes.cube_leaf;
  assert.ok(leaf && leaf.kind === 'cube');
  const shallow = {
    scene: { roots: [leaf.id], nodes: { [leaf.id]: { ...leaf, parentId: null } } },
  };
  assert.deepEqual(computeModelColliders(project), computeModelColliders(shallow));
  assert.deepEqual(audit.worldMin, analyzeSceneGeometry(shallow.scene, project.textures).worldMin);
  assert.deepEqual(audit.worldMax, analyzeSceneGeometry(shallow.scene, project.textures).worldMax);
}

// Missing parents, cycles (including self-parenting), and hidden ancestors or
// geometry cannot contribute audit geometry or collider bounds. Two valid
// branches remain, so the consumer output is compared against a valid-only scene.
{
  const base = createSceneProject();
  const bone = base.scene.nodes['bone-root'];
  const cube = base.scene.nodes['cube-body'];
  assert.ok(bone && bone.kind === 'bone');
  assert.ok(cube && cube.kind === 'cube');
  const makeBone = (id: string, parentId: string | null, visible = true): BoneNode => ({
    ...bone,
    id,
    name: id,
    parentId,
    visible,
  });
  const makeCube = (id: string, parentId: string, visible = true): CubeNode => ({
    ...cube,
    id,
    name: id,
    parentId,
    visible,
    transform: { ...cube.transform, position: [128, 0, 0] },
  });
  const validNodes: Record<string, SceneNode> = {
    ...base.scene.nodes,
    second_root: makeBone('second_root', null),
    second_cube: {
      ...makeCube('second_cube', 'second_root'),
      transform: { ...cube.transform, position: [64, 0, 0] },
    },
  };
  const valid = { ...base, scene: { roots: [bone.id, 'second_root'], nodes: validNodes } };
  const invalidNodes = [
    makeCube('hidden_leaf', bone.id, false),
    makeCube('hidden_descendant', 'hidden_bone'),
    makeCube('missing_descendant', 'missing_bone'),
    makeCube('cycle_descendant', 'cycle_a'),
    makeCube('self_descendant', 'self_bone'),
    makeCube('missing_direct', 'missing_parent'),
    makeCube('missing_inherited_key', 'constructor'),
    makeBone('hidden_bone', null, false),
    makeBone('missing_bone', 'missing_parent'),
    makeBone('cycle_a', 'cycle_b'),
    makeBone('cycle_b', 'cycle_a'),
    makeBone('self_bone', 'self_bone'),
  ];
  const project = {
    ...valid,
    scene: {
      ...valid.scene,
      nodes: {
        ...Object.fromEntries(invalidNodes.map((node) => [node.id, node])),
        ...validNodes,
      },
    },
  };
  const visible = new Set(Object.keys(validNodes));
  assert.deepEqual(effectivelyVisibleSceneNodeIds(project), visible);
  for (const node of Object.values(project.scene.nodes)) {
    assert.equal(isSceneNodeEffectivelyVisible(project, node.id), visible.has(node.id), node.id);
  }
  assert.deepEqual(
    analyzeSceneGeometry(project.scene, project.textures),
    analyzeSceneGeometry(valid.scene, valid.textures),
  );
  assert.deepEqual(computeModelColliders(project), computeModelColliders(valid));
}

// On a visible shared rig, count visibility flag reads rather than parent reads:
// collider and audit transform traversal is deliberately outside this authority.
{
  const base = createSceneProject();
  const cube = base.scene.nodes['cube-body'];
  assert.ok(cube && cube.kind === 'cube');
  const depth = 100;
  const leafCount = 64;
  const chain = buildBoneChainNodes(depth);
  const leaves = Array.from({ length: leafCount }, (_, index): CubeNode => ({
    ...cube,
    id: `leaf_${index}`,
    name: `leaf_${index}`,
    parentId: `bone_${depth - 1}`,
  }));
  const project = {
    ...base,
    scene: {
      roots: ['bone_0'],
      nodes: Object.fromEntries([
        ...leaves.map((leaf) => [leaf.id, leaf] as const),
        ...Object.entries(chain).reverse(),
      ]),
    },
  };
  let reads = 0;
  for (const node of Object.values(project.scene.nodes)) {
    Object.defineProperty(node, 'visible', {
      get: () => {
        reads += 1;
        return true;
      },
    });
  }
  const nodeCount = depth + leafCount;
  const visible = effectivelyVisibleSceneNodeIds(project);
  assert.equal(visible.size, nodeCount);
  assert.equal(reads, nodeCount);
  const audit = analyzeSceneGeometry(project.scene, project.textures);
  assert.deepEqual(audit.visibleNodeIds, visible);
  assert.equal(audit.obbs.length, leafCount);
  assert.equal(reads, 2 * nodeCount);
  assert.equal(computeModelColliders(project).colliders.length, 1);
  assert.equal(reads, 3 * nodeCount, 'shared visible ancestors must be memoized');
}

// A missing parent makes this shared rig entirely invisible, isolating visibility
// traversal from the collider transform walks and audit geometry/bone chains.
// Reads, not wall time, prove linear work; the second case also exceeds the
// recursion stack of the old audit and collider visibility walkers.
for (const [depth, leafCount] of [
  [100, 1_000],
  [12_000, 2],
] as const) {
  const base = createSceneProject();
  const cube = base.scene.nodes['cube-body'];
  assert.ok(cube && cube.kind === 'cube');
  const chain = buildBoneChainNodes(depth);
  chain.bone_0!.parentId = 'missing_parent';
  const leaves = Array.from({ length: leafCount }, (_, index): CubeNode => ({
    ...cube,
    id: `leaf_${index}`,
    name: `leaf_${index}`,
    parentId: `bone_${depth - 1}`,
  }));
  const project = {
    ...base,
    scene: {
      roots: [],
      nodes: Object.fromEntries([
        ...leaves.map((leaf) => [leaf.id, leaf] as const),
        ...Object.entries(chain).reverse(),
      ]),
    },
  };
  const reads = instrumentParentReads(project, false);
  const nodeCount = depth + leafCount;
  assert.equal(effectivelyVisibleSceneNodeIds(project).size, 0);
  assert.equal(reads(), nodeCount);

  const colliders = computeModelColliders(project);
  assert.deepEqual(colliders.aabb, { min: [0, 0, 0], max: [0, 0, 0] });
  assert.equal(colliders.colliders.length, 0);
  assert.equal(reads(), 2 * nodeCount, 'colliders must resolve each parent once per graph');

  const audit = analyzeSceneGeometry(project.scene, project.textures);
  assert.equal(audit.visibleNodeIds.size, 0);
  assert.equal(audit.obbs.length, 0);
  // One further linear pass derives audit bone-parent usage.
  assert.equal(reads(), 4 * nodeCount);
}

// 2. Each target validation resolves scene visibility once in O(N) across all checks.
{
  const deepJava = adaptProjectForExport(createDeepHierarchyProject(false), {
    target: 'java_block',
    namespace: 'ashfox',
    modelPath: 'deep_chain',
  });
  const javaReads = instrumentParentReads(deepJava);
  const javaFindings = collectFormatFindings(deepJava);
  assert.equal(javaFindings.filter((finding) => finding.severity === 'error').length, 0);
  assert.equal(javaReads(), CHAIN_DEPTH);

  const deepBedrock = adaptProjectForExport(
    addBoneAnimation(createDeepHierarchyProject(true), `bone_${CHAIN_DEPTH - 1}`),
    {
      target: 'bedrock',
      namespace: 'ashfox',
      modelPath: 'deep_chain',
    },
  );
  const bedrockReads = instrumentParentReads(deepBedrock);
  const bedrockFindings = collectFormatFindings(deepBedrock);
  assert.equal(bedrockFindings.filter((finding) => finding.severity === 'error').length, 0);
  assert.equal(bedrockReads(), CHAIN_DEPTH);

  const deepGltf = adaptProjectForExport(
    addBoneAnimation(createDeepHierarchyProject(true), `bone_${CHAIN_DEPTH - 1}`),
    {
      target: 'glb',
      modelPath: 'deep_chain',
    },
  );
  const gltfReads = instrumentParentReads(deepGltf);
  const gltfFindings = collectFormatFindings(deepGltf);
  assert.equal(gltfFindings.filter((finding) => finding.severity === 'error').length, 0);
  assert.equal(gltfReads(), CHAIN_DEPTH);
}

// 3. Unchanged visibility semantics: revealing hidden branch triggers textureSpace &
// targeting hidden bone triggers animation visibility diagnostics.
{
  const revealed = createDeepHierarchyProject(true);
  revealed.scene.nodes['bone_hidden']!.visible = true;
  const bedrockRevealed = adaptProjectForExport(revealed, {
    target: 'bedrock',
    namespace: 'ashfox',
    modelPath: 'revealed',
  });
  const revealedFindings = collectFormatFindings(bedrockRevealed);
  assert.equal(
    revealedFindings.some(
      (finding) =>
        finding.code === 'format.unsupported_data' && finding.message.includes('sample 2 textures'),
    ),
    true,
  );

  const hiddenAnimated = adaptProjectForExport(
    addBoneAnimation(createDeepHierarchyProject(false), 'bone_hidden'),
    {
      target: 'glb',
      modelPath: 'hidden_anim',
    },
  );
  const hiddenAnimFindings = collectFormatFindings(hiddenAnimated);
  assert.equal(
    hiddenAnimFindings.some(
      (finding) =>
        finding.code === 'format.unsupported_data' &&
        finding.message.includes('"bone_hidden" is hidden'),
    ),
    true,
  );
}

// 4. End-to-end validateExportTarget handles deep hierarchies across Java, Bedrock, and glTF.
{
  const javaValidated = validateExportTarget(
    adaptProjectForExport(createDeepHierarchyProject(false), {
      target: 'java_block',
      namespace: 'ashfox',
      modelPath: 'deep_java',
    }),
    { profileId: 'minecraft.java_block', errorMessage: 'java deep chain failed' },
  );
  assert.equal(javaValidated.profile.id, 'minecraft.java_block');

  const bedrockValidated = validateExportTarget(
    adaptProjectForExport(
      addBoneAnimation(createDeepHierarchyProject(true), `bone_${CHAIN_DEPTH - 1}`),
      {
        target: 'bedrock',
        namespace: 'ashfox',
        modelPath: 'deep_actor',
      },
    ),
    { profileId: 'minecraft.bedrock', errorMessage: 'bedrock deep chain failed' },
  );
  assert.equal(bedrockValidated.profile.id, 'minecraft.bedrock');

  const gltfValidated = validateExportTarget(
    adaptProjectForExport(
      addBoneAnimation(createDeepHierarchyProject(true), `bone_${CHAIN_DEPTH - 1}`),
      {
        target: 'glb',
        modelPath: 'deep_gltf',
      },
    ),
    { profileId: 'gltf.2', errorMessage: 'gltf deep chain failed' },
  );
  assert.equal(gltfValidated.profile.id, 'gltf.2');
}

console.log('target visibility reuse tests ok');
