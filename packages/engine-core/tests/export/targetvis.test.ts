import assert from 'node:assert/strict';

import {
  IDENTITY_TRANSFORM,
  effectivelyVisibleSceneNodeIds,
  isSceneNodeEffectivelyVisible,
  type BoneNode,
  type CubeNode,
  type ProjectDocument,
  type SceneNode,
} from '../../src';
import { adaptProjectForExport, type ExportAdaptedDocument } from '../../src/export/adapter';
import { validateExportTarget } from '../../src/export/pipeline/validate';
import { validateFormatProfile } from '../../src/export/targetCheck/validate';
import type { InvariantFinding } from '../../src/validation/contract';
import { createSceneProject } from '../helpers';

const CHAIN_DEPTH = 4_096;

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

const createDeepHierarchyProject = (includeHiddenSecondTexture: boolean): ProjectDocument => {
  const base = createSceneProject();
  const baseCube = base.scene.nodes['cube-body'];
  if (!baseCube || baseCube.kind !== 'cube') {
    throw new Error('visibility test fixture missing cube-body');
  }

  const nodes = buildBoneChainNodes(CHAIN_DEPTH);
  const leafCube: CubeNode = {
    ...baseCube,
    id: 'cube_leaf',
    name: 'cube_leaf',
    parentId: `bone_${CHAIN_DEPTH - 1}`,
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

const instrumentBoneParentReads = (document: ExportAdaptedDocument): (() => number) => {
  let parentIdReads = 0;
  for (const node of Object.values(document.scene.nodes)) {
    if (node.kind !== 'bone') continue;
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
  const deepProject = createDeepHierarchyProject(false);
  const visible = effectivelyVisibleSceneNodeIds(deepProject);
  assert.equal(visible.size, CHAIN_DEPTH + 1);
  assert.equal(visible.has(`bone_${CHAIN_DEPTH - 1}`), true);
  assert.equal(visible.has('cube_leaf'), true);
  assert.equal(visible.has('bone_hidden'), false);
  assert.equal(visible.has('cube_under_hidden'), false);
  assert.equal(isSceneNodeEffectivelyVisible(deepProject, 'cube_leaf'), true);
  assert.equal(isSceneNodeEffectivelyVisible(deepProject, 'cube_under_hidden'), false);
}

// 2. Each target validation resolves scene visibility once in O(N) across all checks.
{
  const deepJava = adaptProjectForExport(createDeepHierarchyProject(false), {
    target: 'java_block',
    namespace: 'ashfox',
    modelPath: 'deep_chain',
  });
  const javaReads = instrumentBoneParentReads(deepJava);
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
  const bedrockReads = instrumentBoneParentReads(deepBedrock);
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
  const gltfReads = instrumentBoneParentReads(deepGltf);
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
