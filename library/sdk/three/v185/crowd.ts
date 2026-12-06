import * as THREE from 'three';
import crowdSkinGlsl from './shaders/crowdSkin.glsl';
import { INSTANCE_SCRATCH, isSecondaryLod, type AshfoxTemplate } from './assets';
import type {
  AshfoxCrowdClipMeta,
  AshfoxCrowdHandle,
  AshfoxCrowdMeta,
  AshfoxCrowdOptions,
} from './types';

function patchCrowdMaterial(
  srcMat: THREE.Material,
  batTex: THREE.DataTexture,
  timeRef: { value: number },
  normScale: THREE.Vector3,
  hasSkin: boolean,
): THREE.Material {
  const mat = srcMat.clone();
  mat.userData = { ...mat.userData, ashfoxCrowdBat: true };
  mat.customProgramCacheKey = () => (hasSkin ? 'ashfox-crowd-bat-v4' : 'ashfox-crowd-rigid-v1');
  if (!hasSkin) return mat;
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uBatTex = { value: batTex };
    shader.uniforms.uBatTime = timeRef;
    shader.uniforms.uBatNormalScale = { value: normScale };
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\n${crowdSkinGlsl}`)
      .replace(
        '#include <beginnormal_vertex>',
        '#include <beginnormal_vertex>\nobjectNormal = ashfoxSkinNormal(objectNormal);\n#ifdef USE_TANGENT\nobjectTangent = ashfoxSkinTangent(objectTangent);\n#endif',
      )
      .replace('#include <begin_vertex>', 'vec3 transformed = ashfoxSkinPos(position);');
  };
  return mat;
}

export function createCrowdGroup(
  id: string,
  template: AshfoxTemplate,
  crowd: AshfoxCrowdMeta,
  batWords: Uint16Array,
  maxCount: number,
  parent: THREE.Object3D,
  opts?: AshfoxCrowdOptions,
): AshfoxCrowdHandle {
  const capacity = Math.max(0, Math.floor(maxCount));
  const expected = crowd.width * crowd.height * 4;
  if (batWords.length < expected) throw new Error(`Ashfox BAT texture truncated for ${id}`);
  const batTex = new THREE.DataTexture(
    batWords.subarray(0, expected),
    crowd.width,
    crowd.height,
    THREE.RGBAFormat,
    THREE.HalfFloatType,
  );
  batTex.minFilter = THREE.NearestFilter;
  batTex.magFilter = THREE.NearestFilter;
  batTex.generateMipmaps = false;
  batTex.flipY = false;
  batTex.needsUpdate = true;
  const clipNames = Object.keys(crowd.clips).sort();
  const fallbackName = opts?.defaultClip && crowd.clips[opts.defaultClip] ? opts.defaultClip : clipNames[0];
  const defaultClip = fallbackName ? crowd.clips[fallbackName] : undefined;
  const clipData = new Float32Array(capacity * 4);
  const stateData = new Float32Array(capacity * 4);
  const clipAttr = new THREE.InstancedBufferAttribute(clipData, 4);
  clipAttr.setUsage(THREE.DynamicDrawUsage);
  const stateAttr = new THREE.InstancedBufferAttribute(stateData, 4);
  stateAttr.setUsage(THREE.DynamicDrawUsage);
  const root = new THREE.Group();
  root.name = `${id}_crowd`;
  const meshes: THREE.InstancedMesh[] = [];
  const offsets: THREE.Matrix4[] = [];
  const ownedGeoms: THREE.BufferGeometry[] = [];
  const ownedMats: THREE.Material[] = [];
  const timeRef = { value: 0 };
  const normScale = crowd.normalScale
    ? new THREE.Vector3(crowd.normalScale[0], crowd.normalScale[1], crowd.normalScale[2])
    : new THREE.Vector3(1, 1, 1);
  template.scene.updateMatrixWorld(true);
  const toRoot = template.scene.matrixWorld.clone().invert();
  template.scene.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh || !obj.visible || isSecondaryLod(obj, template.scene)) return;
    const geom = mesh.geometry.clone();
    geom.setAttribute('aBatClip', clipAttr);
    geom.setAttribute('aBatState', stateAttr);
    ownedGeoms.push(geom);
    const hasSkin = Boolean(geom.attributes.skinIndex && geom.attributes.skinWeight);
    const mat = Array.isArray(mesh.material)
      ? mesh.material.map((m) => patchCrowdMaterial(m, batTex, timeRef, normScale, hasSkin))
      : patchCrowdMaterial(mesh.material, batTex, timeRef, normScale, hasSkin);
    if (Array.isArray(mat)) ownedMats.push(...mat);
    else ownedMats.push(mat);
    const inst = new THREE.InstancedMesh(geom, mat, capacity);
    inst.name = `${mesh.name || id}_crowd_instances`;
    inst.frustumCulled = false;
    inst.count = capacity;
    meshes.push(inst);
    offsets.push(toRoot.clone().multiply(mesh.matrixWorld));
    root.add(inst);
  });
  let activeCount = capacity;
  let dirtyMatrix = false;
  let dirtyAnim = false;
  const writeClip = (
    index: number,
    clip: AshfoxCrowdClipMeta,
    loopFlag: boolean,
    phase: number,
    speed: number,
  ): void => {
    const off = index * 4;
    clipData[off] = clip.startRow;
    clipData[off + 1] = clip.frameCount;
    clipData[off + 2] = clip.durationSeconds;
    clipData[off + 3] = loopFlag ? 1 : 0;
    stateData[off] = timeRef.value - phase;
    stateData[off + 1] = speed;
    stateData[off + 2] = 0;
    stateData[off + 3] = 0;
    dirtyAnim = true;
  };
  const setMatrix = (index: number, matrix: THREE.Matrix4): void => {
    if (index < 0 || index >= capacity) return;
    for (let i = 0; i < meshes.length; i += 1) {
      meshes[i]!.setMatrixAt(index, INSTANCE_SCRATCH.world.multiplyMatrices(matrix, offsets[i]!));
    }
    dirtyMatrix = true;
  };
  const identity = new THREE.Matrix4();
  for (let i = 0; i < capacity; i += 1) {
    setMatrix(i, identity);
    if (defaultClip) writeClip(i, defaultClip, defaultClip.loop === 'loop', 0, 1);
  }
  const commit = (): void => {
    if (dirtyMatrix) {
      for (const m of meshes) {
        m.instanceMatrix.needsUpdate = true;
        m.computeBoundingSphere();
      }
      dirtyMatrix = false;
    }
    if (dirtyAnim) {
      clipAttr.needsUpdate = true;
      stateAttr.needsUpdate = true;
      dirtyAnim = false;
    }
  };
  commit();
  parent.add(root);
  return {
    id,
    root,
    meshes,
    capacity,
    get count() {
      return activeCount;
    },
    drawCalls: meshes.length,
    clipNames,
    setMatrix,
    setTransform(index, position, rotation, scale) {
      const s = INSTANCE_SCRATCH;
      s.pos.set(position[0], position[1], position[2]);
      s.quat.setFromEuler(
        rotation ? s.euler.set(rotation[0], rotation[1], rotation[2]) : s.euler.set(0, 0, 0),
      );
      s.scale.set(scale?.[0] ?? 1, scale?.[1] ?? 1, scale?.[2] ?? 1);
      setMatrix(index, s.matrix.compose(s.pos, s.quat, s.scale));
    },
    play(index, clipName, playOpts) {
      if (index < 0 || index >= capacity) return false;
      const clip = crowd.clips[clipName];
      if (!clip) return false;
      writeClip(
        index,
        clip,
        playOpts?.loop ?? clip.loop === 'loop',
        playOpts?.phase ?? 0,
        playOpts?.speed ?? 1,
      );
      return true;
    },
    setCount(nextCount) {
      activeCount = Math.max(0, Math.min(capacity, Math.floor(nextCount)));
      for (const m of meshes) m.count = activeCount;
    },
    update(dt) {
      if (dt > 0) timeRef.value += dt;
      if (dirtyMatrix || dirtyAnim) commit();
    },
    commit,
    dispose() {
      root.removeFromParent();
      for (const m of meshes) m.dispose();
      for (const g of ownedGeoms) g.dispose();
      for (const m of ownedMats) m.dispose();
      batTex.dispose();
      meshes.length = 0;
    },
  };
}
