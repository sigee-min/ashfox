import * as THREE from 'three';

import {
  compiledModelToProjectDocument,
  type CompiledModel,
  type StructureProduct,
} from '@ashfox/engine-core';

import { loadModelGlbScene } from './glbModel';
import { isThreeBufferAttr, isThreeMesh, isThreeSkinnedMesh } from './threeGuards';

type BakedMesh = StructureProduct['bakedMesh'];
type PropInstance = BakedMesh['instances'][number];
type PlayableMeta = StructureProduct['playableMeta'];

const MAX_POINT_LIGHTS = 16;

const bakeSkinnedGeometry = (mesh: THREE.SkinnedMesh): THREE.BufferGeometry => {
  mesh.skeleton.update();
  const baked = mesh.geometry.clone();
  const pos = baked.getAttribute('position');
  if (isThreeBufferAttr(pos)) {
    const vertex = new THREE.Vector3();
    for (let i = 0; i < pos.count; i += 1) {
      vertex.fromBufferAttribute(pos, i);
      mesh.applyBoneTransform(i, vertex);
      pos.setXYZ(i, vertex.x, vertex.y, vertex.z);
    }
    pos.needsUpdate = true;
    baked.computeVertexNormals();
  }
  baked.deleteAttribute('skinIndex');
  baked.deleteAttribute('skinWeight');
  return baked;
};

const populateInstancedMesh = (
  templateMesh: THREE.Mesh,
  instances: readonly PropInstance[],
  disposables: (() => void)[],
): THREE.InstancedMesh => {
  const isSkinned = isThreeSkinnedMesh(templateMesh);
  const geometry = isSkinned ? bakeSkinnedGeometry(templateMesh) : templateMesh.geometry;
  const instanced = new THREE.InstancedMesh(geometry, templateMesh.material, instances.length);
  const pos = new THREE.Vector3();
  const quat = new THREE.Quaternion();
  const unitScale = new THREE.Vector3(1, 1, 1);
  const worldMat = new THREE.Matrix4();
  const yAxis = new THREE.Vector3(0, 1, 0);
  for (let i = 0; i < instances.length; i += 1) {
    const inst = instances[i]!;
    pos.set(inst.translation[0], inst.translation[1], inst.translation[2]);
    quat.setFromAxisAngle(yAxis, THREE.MathUtils.degToRad(inst.rotation));
    worldMat.compose(pos, quat, unitScale).multiply(templateMesh.matrixWorld);
    instanced.setMatrixAt(i, worldMat);
  }
  instanced.instanceMatrix.needsUpdate = true;
  instanced.castShadow = true;
  instanced.receiveShadow = true;
  disposables.push(() => {
    instanced.dispose();
    if (isSkinned) geometry.dispose();
  });
  return instanced;
};

/** Projects and instances custom structure prop models into the Three.js scene group. */
export const appendCustomInstances = async (
  root: THREE.Group,
  bakedMesh: BakedMesh,
  customModels: Readonly<Record<string, CompiledModel>>,
  clipY: number | undefined,
  disposables: (() => void)[],
): Promise<void> => {
  const grouped = new Map<string, PropInstance[]>();
  for (const inst of bakedMesh.instances) {
    if (clipY !== undefined && inst.translation[1] >= clipY) continue;
    const list = grouped.get(inst.assetKey);
    if (list) list.push(inst);
    else grouped.set(inst.assetKey, [inst]);
  }
  for (const [assetKey, list] of grouped) {
    const model = customModels[assetKey];
    if (!model || list.length === 0) continue;
    const propDoc = {
      ...compiledModelToProjectDocument(model, { revision: 'structure-prop' }),
      // Static structure props render via InstancedMesh in rest pose rather than skinned clips.
      animations: {},
    };
    const glbModel = await loadModelGlbScene(propDoc, {
      voxelScale: false,
      showSkeleton: false,
      showTextures: true,
      showWireframe: false,
    });
    glbModel.root.updateMatrixWorld(true);
    glbModel.root.traverse((obj) => {
      if (isThreeMesh(obj)) {
        root.add(populateInstancedMesh(obj, list, disposables));
      }
    });
    disposables.push(() => glbModel.dispose());
  }
};

/**
 * Adds one bounded point light per compiled light descriptor (the single light authority;
 * nothing is baked into vertex colors) plus an optional interior fill.
 */
export const appendWarmPointLights = (
  root: THREE.Group,
  playableMeta: PlayableMeta,
  options: {
    readonly twilight?: boolean;
    readonly interiorFill?: boolean;
    readonly clipY?: number;
  },
): void => {
  const scale = options.twilight ? 2.8 : options.interiorFill ? 1.65 : 1.15;
  const filtered = playableMeta.lights
    .filter((l) => options.clipY === undefined || l.position[1] < options.clipY + 0.5)
    .slice(0, MAX_POINT_LIGHTS);
  for (const light of filtered) {
    const point = new THREE.PointLight(
      light.color,
      Math.max(1.5, light.intensity) * scale,
      Math.max(6, light.radius),
      1.4,
    );
    point.position.set(light.position[0], light.position[1], light.position[2]);
    root.add(point);
  }
  if (options.interiorFill) {
    root.add(new THREE.HemisphereLight('#ffe5c2', '#4c3e34', 0.95));
  }
};
