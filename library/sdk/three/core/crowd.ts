import * as THREE from 'three';
import { markPointCasterDynamic, markPointCasterMotion } from './shadowCasters';
import { threeAdapter, type ThreeProgramHook } from './adapter';
import { INSTANCE_SCRATCH, isSecondaryLod, type AshfoxTemplate } from './assets';
import { splitAerialMaterialState } from './helpers';
import { ensureInstancedWetExposureAttr } from './worldWetExposure';
import type {
  AshfoxCrowdClipMeta,
  AshfoxCrowdHandle,
  AshfoxCrowdMeta,
  AshfoxCrowdOptions,
} from './types';

const CROWD_SKIN_KEY = 'ashfox-crowd-bat-v4';
const CROWD_RIGID_KEY = 'ashfox-crowd-rigid-v1';
// Per-channel tint floor: instances shift subtly below the authored albedo and never brighten it.
const CROWD_TINT_MIN = 0.72;

type CompileHook = NonNullable<ThreeProgramHook['compile']>;
type CacheKeyHook = NonNullable<ThreeProgramHook['cacheKey']>;

interface CrowdSkinBinding {
  readonly batTex: THREE.DataTexture;
  readonly timeRef: { value: number };
  readonly normScale: THREE.Vector3;
}

function injectCrowdSkin(
  shader: THREE.WebGLProgramParametersWithUniforms,
  binding: CrowdSkinBinding,
): void {
  shader.uniforms.uBatTex = { value: binding.batTex };
  shader.uniforms.uBatTime = binding.timeRef;
  shader.uniforms.uBatNormalScale = { value: binding.normScale };
  shader.vertexShader = shader.vertexShader
    .replace('#include <common>', `#include <common>\n${threeAdapter().shaders.crowdSkin}`)
    .replace(
      '#include <beginnormal_vertex>',
      '#include <beginnormal_vertex>\nobjectNormal = ashfoxSkinNormal(objectNormal);\n#ifdef USE_TANGENT\nobjectTangent = ashfoxSkinTangent(objectTangent);\n#endif',
    )
    .replace('#include <begin_vertex>', 'vec3 transformed = ashfoxSkinPos(position);');
}

function authoredHook<T>(hook: T | undefined, prototypeHook: T | undefined): T | undefined {
  return hook && hook !== prototypeHook ? hook : undefined;
}

// World atmosphere state must not survive a crowd clone: prepareRoot() rebinds fresh aerial
// callbacks on top of the crowd hooks once it reaches the instanced meshes.
function cloneWithoutAerialState(srcMat: THREE.Material): THREE.Material {
  const original = srcMat.userData;
  const { baseData } = splitAerialMaterialState(original);
  // Three's clone serializes userData, so detach the atmosphere state (it can hold a CSM) first.
  srcMat.userData = baseData;
  try {
    const mat = srcMat.clone();
    mat.userData = { ...baseData, ashfoxCrowdBat: true };
    return mat;
  } finally {
    srcMat.userData = original;
  }
}

function patchCrowdMaterial(
  srcMat: THREE.Material,
  binding: CrowdSkinBinding,
  hasSkin: boolean,
): THREE.Material {
  const hooks = threeAdapter().materialHooks;
  const proto = hooks.readDefaults();
  const authored = hooks.read(srcMat);
  const { state: aerial } = splitAerialMaterialState(srcMat.userData);
  // Chain the authored hooks, never a world aerial binding (prepareRoot reapplies that on top).
  const baseCompile = authoredHook<CompileHook>(
    aerial.__ashfoxAerialBound ? aerial.__ashfoxBaseCompile : authored.compile,
    proto.compile,
  );
  const baseKey = authoredHook<CacheKeyHook>(
    aerial.__ashfoxAerialBound ? aerial.__ashfoxBaseKey : authored.cacheKey,
    proto.cacheKey,
  );
  const mat = cloneWithoutAerialState(srcMat);
  const crowdKey = hasSkin ? CROWD_SKIN_KEY : CROWD_RIGID_KEY;
  // Three's default key is the compile hook's source text; capture it before wrapping so
  // distinct authored hooks never share one compiled program.
  const implicitKey = !baseKey && baseCompile ? `${baseCompile.toString()}|${crowdKey}` : crowdKey;
  const cacheKey = baseKey ? () => `${baseKey.call(mat)}|${crowdKey}` : () => implicitKey;
  if (!hasSkin) {
    hooks.install(mat, baseCompile ? { cacheKey, compile: baseCompile } : { cacheKey });
    return mat;
  }
  hooks.install(mat, {
    cacheKey,
    compile: (shader, renderer) => {
      if (baseCompile) baseCompile.call(mat, shader, renderer);
      injectCrowdSkin(shader, binding);
    },
  });
  return mat;
}

// BAT-skinned shadow casters: the default depth/distance programs only know three's bone
// skinning, so without these the shadows would freeze in the bind pose.
function createCrowdShadowMaterials(
  surface: THREE.Material,
  binding: CrowdSkinBinding,
): readonly [THREE.MeshDepthMaterial, THREE.MeshDistanceMaterial] {
  const textured = surface as Partial<Pick<THREE.MeshStandardMaterial, 'map' | 'alphaMap'>>;
  const depth = new THREE.MeshDepthMaterial({
    depthPacking: THREE.RGBADepthPacking,
  });
  const distance = new THREE.MeshDistanceMaterial();
  for (const mat of [depth, distance]) {
    mat.map = textured.map ?? null;
    mat.alphaMap = textured.alphaMap ?? null;
    mat.alphaTest = surface.alphaTest;
    mat.side = surface.side;
    mat.userData = { ashfoxCrowdBat: true };
    threeAdapter().materialHooks.install(mat, {
      cacheKey: () => `${CROWD_SKIN_KEY}|shadow`,
      compile: (shader) => injectCrowdSkin(shader, binding),
    });
  }
  return [depth, distance];
}

// Cut-out face decals keep their authored colour so expressions and skin never tint.
const isCutout = (surface: THREE.Material): boolean => surface.alphaTest > 0;

// Three r185 shares one custom shadow material across every group of a mesh and only
// re-uploads its uniforms on a material change, so groups whose cut-out inputs differ
// (and tint eligibility, which is per object) need their own instanced mesh.
function shadowInputKey(surface: THREE.Material): string {
  if (!isCutout(surface)) return 'opaque';
  const t = surface as Partial<Pick<THREE.MeshStandardMaterial, 'map' | 'alphaMap'>>;
  return `cutout|${t.map?.uuid ?? ''}|${t.alphaMap?.uuid ?? ''}|${surface.alphaTest}`;
}

// Partition material slots into groups that may share one instanced mesh and shadow caster.
function partitionSlots(sources: readonly THREE.Material[]): number[][] {
  const byKey = new Map<string, number[]>();
  sources.forEach((m, slot) => {
    const key = shadowInputKey(m);
    const slots = byKey.get(key);
    if (slots) slots.push(slot);
    else byKey.set(key, [slot]);
  });
  return [...byKey.values()];
}

export function createCrowdGroup(
  id: string,
  template: AshfoxTemplate,
  crowd: AshfoxCrowdMeta,
  batWords: Uint16Array,
  maxCount: number,
  parent: THREE.Object3D,
  opts?: Pick<AshfoxCrowdOptions, 'defaultClip'>,
): AshfoxCrowdHandle {
  const capacity = Math.max(0, Math.floor(maxCount));
  const expected = crowd.width * crowd.height * 4;
  if (batWords.length < expected) throw new Error(`Ashfox BAT texture truncated for ${id}`);
  const batTex = new THREE.DataTexture(
    batWords.subarray(0, expected),
    crowd.width,
    crowd.height,
    THREE.RGBAFormat,
    threeAdapter().renderer.halfFloatType,
  );
  batTex.minFilter = THREE.NearestFilter;
  batTex.magFilter = THREE.NearestFilter;
  batTex.generateMipmaps = false;
  batTex.flipY = false;
  batTex.needsUpdate = true;
  const clipNames = Object.keys(crowd.clips).sort();
  const fallbackName =
    opts?.defaultClip && crowd.clips[opts.defaultClip] ? opts.defaultClip : clipNames[0];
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
  const tinted: THREE.InstancedBufferAttribute[] = [];
  const ownedGeoms: THREE.BufferGeometry[] = [];
  const ownedMats: THREE.Material[] = [];
  let hiddenSlot: THREE.MeshBasicMaterial | undefined;
  const binding: CrowdSkinBinding = {
    batTex,
    timeRef: { value: 0 },
    normScale: crowd.normalScale
      ? new THREE.Vector3(crowd.normalScale[0], crowd.normalScale[1], crowd.normalScale[2])
      : new THREE.Vector3(1, 1, 1),
  };
  const timeRef = binding.timeRef;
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
    const sources = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    const patched = sources.map((m) => patchCrowdMaterial(m, binding, hasSkin));
    ownedMats.push(...patched);
    const partitions = Array.isArray(mesh.material) ? partitionSlots(sources) : [[0]];
    const offset = toRoot.clone().multiply(mesh.matrixWorld);
    partitions.forEach((slots, part) => {
      let material: THREE.Material | THREE.Material[] = patched[0]!;
      if (Array.isArray(mesh.material)) {
        if (partitions.length === 1) material = patched;
        else {
          if (!hiddenSlot) {
            hiddenSlot = new THREE.MeshBasicMaterial({ visible: false });
            hiddenSlot.userData = { ashfoxCrowdBat: true };
            ownedMats.push(hiddenSlot);
          }
          const hidden = hiddenSlot;
          material = patched.map((m, slot) => (slots.includes(slot) ? m : hidden));
        }
      }
      const surface = sources[slots[0]!]!;
      const inst = new THREE.InstancedMesh(geom, material, capacity);
      const baseName = `${mesh.name || id}_crowd_instances`;
      inst.name = part === 0 ? baseName : `${baseName}_${part}`;
      inst.frustumCulled = false;
      inst.count = capacity;
      inst.castShadow = true;
      inst.receiveShadow = true;
      ensureInstancedWetExposureAttr(inst);
      markPointCasterDynamic(inst);
      if (hasSkin) {
        const [depth, distance] = createCrowdShadowMaterials(surface, binding);
        inst.customDepthMaterial = depth;
        inst.customDistanceMaterial = distance;
        ownedMats.push(depth, distance);
      }
      if (!isCutout(surface)) {
        inst.instanceColor = new THREE.InstancedBufferAttribute(
          new Float32Array(capacity * 3).fill(1),
          3,
        );
        inst.instanceColor.setUsage(THREE.DynamicDrawUsage);
        tinted.push(inst.instanceColor);
      }
      meshes.push(inst);
      offsets.push(offset);
      root.add(inst);
    });
  });
  let activeCount = capacity;
  let dirtyMatrix = false;
  let dirtyAnim = false;
  let dirtyColor = false;
  let disposed = false;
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
  const tintChannel = (v: number): number =>
    Number.isFinite(v) ? Math.min(1, Math.max(CROWD_TINT_MIN, v)) : 1;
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
    if (dirtyColor) {
      for (const attr of tinted) attr.needsUpdate = true;
      dirtyColor = false;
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
    setInstanceColor(index, r, g, b) {
      if (index < 0 || index >= capacity || tinted.length === 0) return;
      const off = index * 3;
      const tr = tintChannel(r);
      const tg = tintChannel(g);
      const tb = tintChannel(b);
      for (const attr of tinted) {
        const arr = attr.array as Float32Array;
        arr[off] = tr;
        arr[off + 1] = tg;
        arr[off + 2] = tb;
      }
      dirtyColor = true;
    },
    setCount(nextCount) {
      activeCount = Math.max(0, Math.min(capacity, Math.floor(nextCount)));
      for (const m of meshes) m.count = activeCount;
    },
    update(dt) {
      if (dt > 0) {
        timeRef.value += dt;
        for (const mesh of meshes) if (mesh.customDistanceMaterial) markPointCasterMotion(mesh);
      }
      if (dirtyMatrix || dirtyAnim || dirtyColor) commit();
    },
    commit,
    dispose() {
      if (disposed) return;
      disposed = true;
      root.removeFromParent();
      for (const m of meshes) {
        m.customDepthMaterial = undefined;
        m.customDistanceMaterial = undefined;
        m.dispose();
      }
      for (const g of ownedGeoms) g.dispose();
      for (const m of ownedMats) m.dispose();
      batTex.dispose();
      meshes.length = 0;
      tinted.length = 0;
      ownedGeoms.length = 0;
      ownedMats.length = 0;
    },
  };
}
