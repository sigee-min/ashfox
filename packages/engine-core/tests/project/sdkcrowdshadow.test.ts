import assert from 'node:assert/strict';
import * as THREE from 'three';
import { createCrowdGroup } from '../../../../library/sdk/three/v185/crowd';
import type { AshfoxCrowdMeta } from '../../../../library/sdk/three/v185/types';
import { createAshfoxWorldAtmosphere } from '../../../../library/sdk/three/v185/worldAtmo';

// BAT crowd shadow casters, authored/aerial shader-hook chaining, bounded per-instance
// tinting and leak-free disposal for createCrowdGroup.

const CROWD: AshfoxCrowdMeta = {
  texture: 'models/npc.bat.bin',
  boneCount: 1,
  texelsPerBone: 3,
  width: 3,
  height: 2,
  fps: 15,
  format: 'rgba16f',
  clips: {
    idle: {
      id: 0,
      startRow: 0,
      frameCount: 2,
      durationSeconds: 1,
      loop: 'loop',
    },
  },
};

const VERTEX =
  '#include <common>\nvoid main() {\n#include <beginnormal_vertex>\n#include <begin_vertex>\n#include <worldpos_vertex>\n}';
const FRAGMENT =
  '#include <common>\nvoid main() {\n#include <aomap_fragment>\n#include <fog_fragment>\n}';

type FakeShader = {
  uniforms: Record<string, { value: unknown }>;
  vertexShader: string;
  fragmentShader: string;
};
const compileWith = (mat: THREE.Material): FakeShader => {
  const shader: FakeShader = {
    uniforms: {},
    vertexShader: VERTEX,
    fragmentShader: FRAGMENT,
  };
  mat.onBeforeCompile(
    shader as unknown as THREE.WebGLProgramParametersWithUniforms,
    {} as THREE.WebGLRenderer,
  );
  return shader;
};
const count = (text: string, needle: string): number => text.split(needle).length - 1;

const skinnedBox = (mat: THREE.Material, name: string): THREE.SkinnedMesh => {
  const geom = new THREE.BoxGeometry(1, 1, 1);
  const n = geom.attributes.position.count;
  geom.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(new Uint16Array(n * 4), 4));
  const weights = new Float32Array(n * 4);
  for (let i = 0; i < n; i += 1) weights[i * 4] = 1;
  geom.setAttribute('skinWeight', new THREE.Float32BufferAttribute(weights, 4));
  const mesh = new THREE.SkinnedMesh(geom, mat);
  mesh.name = name;
  return mesh;
};

let authoredCalls = 0;
const bodyMat = new THREE.MeshStandardMaterial({ name: 'npc_body' });
bodyMat.onBeforeCompile = (shader) => {
  authoredCalls += 1;
  shader.vertexShader = `// authored\n${shader.vertexShader}`;
};
bodyMat.customProgramCacheKey = () => 'authored-v1';
const faceMap = new THREE.DataTexture(new Uint8Array(4), 1, 1);
const faceMat = new THREE.MeshStandardMaterial({
  name: 'npc_face',
  alphaTest: 0.5,
  map: faceMap,
});
const template = new THREE.Group();
template.add(skinnedBox(bodyMat, 'body'), skinnedBox(faceMat, 'face'));

const root = new THREE.Group();
root.name = 'world_root';
const crowd = createCrowdGroup(
  'npc',
  { scene: template, animations: [] },
  CROWD,
  new Uint16Array(CROWD.width * CROWD.height * 4),
  8,
  root,
);
assert.equal(crowd.drawCalls, 2);
const [body, face] = crowd.meshes as THREE.InstancedMesh[];
const bodyCrowdMat = body!.material as THREE.MeshStandardMaterial;

// 1. Animated BAT shadow casters on every skinned instanced mesh.
for (const inst of [body!, face!]) {
  assert.equal(inst.castShadow, true);
  const depth = inst.customDepthMaterial as THREE.MeshDepthMaterial;
  const distance = inst.customDistanceMaterial as THREE.MeshDistanceMaterial;
  assert.ok(depth instanceof THREE.MeshDepthMaterial);
  assert.equal(depth.depthPacking, THREE.RGBADepthPacking);
  assert.ok(distance instanceof THREE.MeshDistanceMaterial);
  for (const shadowMat of [depth, distance]) {
    const shader = compileWith(shadowMat);
    assert.match(shader.vertexShader, /vec3 transformed = ashfoxSkinPos\(position\);/);
    assert.equal(count(shader.vertexShader, 'uniform sampler2D uBatTex;'), 1);
    assert.ok(shader.uniforms.uBatTex?.value instanceof THREE.DataTexture);
    assert.equal(shadowMat.customProgramCacheKey(), 'ashfox-crowd-bat-v4|shadow');
  }
}
const faceDepth = face!.customDepthMaterial as THREE.MeshDepthMaterial;
assert.equal(faceDepth.map, faceMap, 'cut-out shadows keep the decal alpha');
assert.equal(faceDepth.alphaTest, 0.5);

// 2. Authored hooks chain under the crowd skinning with a distinct program cache key.
assert.equal(bodyCrowdMat.customProgramCacheKey(), 'authored-v1|ashfox-crowd-bat-v4');
assert.equal(bodyCrowdMat.userData.ashfoxCrowdBat, true);
const before = compileWith(bodyCrowdMat);
assert.equal(authoredCalls, 1);
assert.match(before.vertexShader, /^\/\/ authored/);
assert.match(before.vertexShader, /ashfoxSkinNormal\(objectNormal\)/);
assert.equal(
  (face!.material as THREE.Material).customProgramCacheKey(),
  'ashfox-crowd-bat-v4',
  'untouched materials keep the bare crowd key',
);

// 3. worldAtmo.prepareRoot() layers aerial haze on top without clobbering BAT skinning.
const scene = new THREE.Scene();
scene.add(root);
const atmo = createAshfoxWorldAtmosphere(scene, undefined);
atmo.attach(root, new THREE.PerspectiveCamera(46, 1, 0.25, 500));
atmo.prepareRoot(root);
const aerialKey = bodyCrowdMat.customProgramCacheKey();
assert.match(aerialKey, /^authored-v1\|ashfox-crowd-bat-v4\|.*\|aerial$/);
assert.notEqual(aerialKey, (face!.material as THREE.Material).customProgramCacheKey());
const aerial = compileWith(bodyCrowdMat);
assert.equal(authoredCalls, 2);
assert.equal(count(aerial.vertexShader, 'uniform sampler2D uBatTex;'), 1);
assert.match(aerial.vertexShader, /vec3 transformed = ashfoxSkinPos\(position\);/);
assert.equal(count(aerial.vertexShader, 'uniform vec3 uAerialFog;'), 1, 'aerial injected once');
assert.notEqual(aerial.fragmentShader, FRAGMENT, 'aerial fragment haze applied');
assert.equal(body!.customDepthMaterial?.customProgramCacheKey(), 'ashfox-crowd-bat-v4|shadow');

// 4. A template already bound by the atmosphere re-clones without stale aerial state.
const boundCrowd = createCrowdGroup(
  'npc_bound',
  { scene: template, animations: [] },
  CROWD,
  new Uint16Array(CROWD.width * CROWD.height * 4),
  2,
  new THREE.Group(),
);
const reboundSource = new THREE.Group();
reboundSource.add(template);
atmo.prepareRoot(reboundSource);
assert.equal(bodyMat.userData.__ashfoxAerialBound, true);
const freshCrowd = createCrowdGroup(
  'npc_fresh',
  { scene: template, animations: [] },
  CROWD,
  new Uint16Array(CROWD.width * CROWD.height * 4),
  2,
  new THREE.Group(),
);
const freshMat = freshCrowd.meshes[0]!.material as THREE.Material;
assert.equal(freshMat.userData.__ashfoxAerialBound, undefined);
assert.equal(freshMat.customProgramCacheKey(), 'authored-v1|ashfox-crowd-bat-v4');
assert.equal(bodyMat.userData.__ashfoxAerialBound, true, 'source binding stays intact');
boundCrowd.dispose();
freshCrowd.dispose();

// 5. Bounded, allocation-free per-instance tint; cut-out decals stay neutral.
const bodyColor = body!.instanceColor!;
assert.ok(bodyColor, 'tintable meshes preallocate instanceColor');
assert.equal(face!.instanceColor, null, 'cut-out face decals stay untinted');
assert.deepEqual(Array.from(bodyColor.array.slice(0, 3)), [1, 1, 1]);
const versionBefore = bodyColor.version;
crowd.setInstanceColor(3, 0.5, 0.9, 1.4);
crowd.setInstanceColor(4, Number.NaN, 0.8, 0.95);
crowd.setInstanceColor(99, 0.8, 0.8, 0.8);
assert.equal(body!.instanceColor, bodyColor, 'tinting reuses the preallocated buffer');
const tint = Array.from(bodyColor.array.slice(9, 15)).map((v) => Math.round(v * 1000) / 1000);
assert.deepEqual(tint, [0.72, 0.9, 1, 1, 0.8, 0.95]);
crowd.update(0.016);
assert.ok(bodyColor.version > versionBefore, 'update() commits dirty tints');

// 6. dispose() releases every owned GPU resource exactly once.
const disposed = new Map<string, number>();
const track = (label: string, target: THREE.EventDispatcher<{ dispose: object }>): void => {
  target.addEventListener('dispose', () => disposed.set(label, (disposed.get(label) ?? 0) + 1));
};
track('bodyMat', bodyCrowdMat);
track('faceMat', face!.material as THREE.Material);
track('bodyDepth', body!.customDepthMaterial!);
track('bodyDistance', body!.customDistanceMaterial!);
track('faceDepth', face!.customDepthMaterial!);
track('faceDistance', face!.customDistanceMaterial!);
track('bodyGeom', body!.geometry);
track('faceGeom', face!.geometry);
track('batTex', before.uniforms.uBatTex!.value as THREE.DataTexture);
track('bodyInst', body!);
let sourceDisposed = 0;
bodyMat.addEventListener('dispose', () => {
  sourceDisposed += 1;
});
crowd.dispose();
crowd.dispose();
assert.equal(crowd.root.parent, null);
assert.equal(crowd.meshes.length, 0);
assert.equal(body!.customDepthMaterial, undefined);
for (const label of [
  'bodyMat',
  'faceMat',
  'bodyDepth',
  'bodyDistance',
  'faceDepth',
  'faceDistance',
  'bodyGeom',
  'faceGeom',
  'batTex',
  'bodyInst',
]) {
  assert.equal(disposed.get(label), 1, `${label} disposed once`);
}
assert.equal(sourceDisposed, 0, 'template materials stay alive for other crowds');
atmo.detach();
