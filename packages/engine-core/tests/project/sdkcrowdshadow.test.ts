import { checkCrowdEdits } from '../support/crowdedits';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { createPointCasterIndex } from '../../../../packages/library/sdk/three/core/shadowCasters';
import {
  type AshfoxCrowdMeta,
  createAshfoxWorldAtmosphere,
  createCrowdGroup,
} from '../../../../packages/library/sdk/three/adapters/v185';

// BAT crowd shadow casters, authored/aerial shader-hook chaining, bounded per-instance
// tinting and leak-free disposal for createCrowdGroup.

const CROWD: AshfoxCrowdMeta = {
  texture: 'models/npc.bat.bin',
  boneCount: 1,
  schemaVersion: 2,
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
  '#include <common>\nvoid main() {\n#include <aomap_fragment>\n#include <opaque_fragment>\n#include <tonemapping_fragment>\n#include <fog_fragment>\n}';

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
    assert.equal(shadowMat.customProgramCacheKey(), 'ashfox-crowd-bat-v6|shadow');
  }
}
const faceDepth = face!.customDepthMaterial as THREE.MeshDepthMaterial;
assert.equal(faceDepth.map, faceMap, 'cut-out shadows keep the decal alpha');
assert.equal(faceDepth.alphaTest, 0.5);

// 2. Authored hooks chain under the crowd skinning with a distinct program cache key.
assert.equal(bodyCrowdMat.customProgramCacheKey(), 'authored-v1|ashfox-crowd-bat-v6');
assert.equal(bodyCrowdMat.userData.ashfoxCrowdBat, true);
const before = compileWith(bodyCrowdMat);
assert.equal(authoredCalls, 1);
assert.match(before.vertexShader, /^\/\/ authored/);
assert.match(before.vertexShader, /ashfoxSkinNormal\(objectNormal\)/);
assert.equal(
  (face!.material as THREE.Material).customProgramCacheKey(),
  'ashfox-crowd-bat-v6',
  'untouched materials keep the bare crowd key',
);

// 3. worldAtmo.prepareRoot() layers aerial haze on top without clobbering BAT skinning.
const scene = new THREE.Scene();
scene.add(root);
const atmo = createAshfoxWorldAtmosphere(scene, undefined);
atmo.attach(root, new THREE.PerspectiveCamera(46, 1, 0.25, 500));
atmo.prepareRoot(root);
const aerialKey = bodyCrowdMat.customProgramCacheKey();
assert.match(aerialKey, /^authored-v1\|ashfox-crowd-bat-v6\|.*\|aerial$/);
assert.notEqual(aerialKey, (face!.material as THREE.Material).customProgramCacheKey());
const aerial = compileWith(bodyCrowdMat);
assert.equal(authoredCalls, 2);
assert.equal(count(aerial.vertexShader, 'uniform sampler2D uBatTex;'), 1);
assert.match(aerial.vertexShader, /vec3 transformed = ashfoxSkinPos\(position\);/);
assert.equal(
  count(aerial.fragmentShader, 'uniform float uAerialHeightFalloff;'),
  1,
  'aerial uniforms injected once',
);
assert.equal(count(aerial.fragmentShader, 'vec4 fog = worldFog('), 1, 'apply fragment fog once');
assert.doesNotMatch(aerial.fragmentShader, /#include <fog_fragment>/);
assert.equal(body!.customDepthMaterial?.customProgramCacheKey(), 'ashfox-crowd-bat-v6|shadow');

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
assert.equal(freshMat.customProgramCacheKey(), 'authored-v1|ashfox-crowd-bat-v6');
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

// 7. Hooks without an explicit cache key keep three's implicit source-text key, so two
// distinct authored hooks never share one compiled crowd program.
const hookA = new THREE.MeshStandardMaterial({ name: 'npc_hook_a' });
hookA.onBeforeCompile = (shader) => {
  shader.vertexShader = `// hook a\n${shader.vertexShader}`;
};
const hookB = new THREE.MeshStandardMaterial({ name: 'npc_hook_b' });
hookB.onBeforeCompile = (shader) => {
  shader.vertexShader = `// hook b\n${shader.vertexShader}`;
};
const hookTemplate = new THREE.Group();
hookTemplate.add(skinnedBox(hookA, 'a'), skinnedBox(hookB, 'b'));
const hookRoot = new THREE.Group();
scene.add(hookRoot);
const hookCrowd = createCrowdGroup(
  'npc_hooks',
  { scene: hookTemplate, animations: [] },
  CROWD,
  new Uint16Array(CROWD.width * CROWD.height * 4),
  2,
  hookRoot,
);
const [hookMatA, hookMatB] = hookCrowd.meshes.map((m) => m.material as THREE.Material);
assert.notEqual(hookMatA!.customProgramCacheKey(), hookMatB!.customProgramCacheKey());
assert.ok(hookMatA!.customProgramCacheKey().startsWith(hookA.customProgramCacheKey()));
atmo.prepareRoot(hookRoot);
assert.notEqual(
  hookMatA!.customProgramCacheKey(),
  hookMatB!.customProgramCacheKey(),
  'aerial binding keeps the authored keys distinct',
);
hookCrowd.dispose();

// 8. Mixed-material meshes: tint and shadow inputs are isolated per material group in
// either slot order, and distinct cut-out textures get independent shadow casters.
const decalA = new THREE.DataTexture(new Uint8Array(4), 1, 1);
const decalB = new THREE.DataTexture(new Uint8Array(4), 1, 1);
const mixedBody = new THREE.MeshStandardMaterial({ name: 'mixed_body' });
const mixedEyes = new THREE.MeshStandardMaterial({ name: 'eyes', alphaTest: 0.5, map: decalA });
const mixedMouth = new THREE.MeshStandardMaterial({ name: 'mouth', alphaTest: 0.3, map: decalB });
const mixedMesh = (mats: THREE.Material[]): THREE.SkinnedMesh => {
  const mesh = skinnedBox(mats[0]!, 'mixed');
  mesh.material = mats;
  return mesh;
};
for (const order of [
  [mixedBody, mixedEyes, mixedMouth],
  [mixedMouth, mixedEyes, mixedBody],
]) {
  const mixedTemplate = new THREE.Group();
  mixedTemplate.add(mixedMesh(order));
  const mixedRoot = new THREE.Group();
  scene.add(mixedRoot);
  const mixed = createCrowdGroup(
    'npc_mixed',
    { scene: mixedTemplate, animations: [] },
    CROWD,
    new Uint16Array(CROWD.width * CROWD.height * 4),
    4,
    mixedRoot,
  );
  assert.equal(mixed.drawCalls, 3);
  assert.equal(mixed.meshes.length, 3, 'one instanced mesh per distinct shadow input');
  const visibleOf = (inst: THREE.InstancedMesh): THREE.Material[] =>
    (inst.material as THREE.Material[]).filter((m) => m.visible);
  const byName = new Map(mixed.meshes.map((m) => [visibleOf(m)[0]!.name, m]));
  const geom = mixed.meshes[0]!.geometry;
  for (const inst of mixed.meshes) {
    assert.equal(inst.geometry.attributes.position, geom.attributes.position);
    assert.equal(inst.geometry.index, geom.index);
    assert.deepEqual(inst.geometry.groups, [
      {
        start: order.findIndex((m) => m.name === visibleOf(inst)[0]!.name) * 6,
        count: 6,
        materialIndex: 0,
      },
    ]);
    assert.equal(visibleOf(inst).length, 1);
  }
  assert.ok(byName.get('mixed_body')!.instanceColor, 'opaque body stays tintable');
  assert.equal(byName.get('eyes')!.instanceColor, null, 'cut-out decal never tints');
  assert.equal(byName.get('mouth')!.instanceColor, null);
  const casters = new Set<THREE.Material>();
  for (const [name, map, cutoff] of [
    ['eyes', decalA, 0.5],
    ['mouth', decalB, 0.3],
  ] as const) {
    const inst = byName.get(name)!;
    for (const caster of [inst.customDepthMaterial!, inst.customDistanceMaterial!]) {
      const textured = caster as THREE.MeshDepthMaterial;
      assert.equal(textured.map, map);
      assert.equal(textured.alphaTest, cutoff);
      casters.add(caster);
    }
  }
  assert.equal(casters.size, 4, 'depth and distance casters are independent per cut-out input');
  mixed.setInstanceColor(1, 0.8, 0.8, 0.8);
  assert.equal(Math.round(byName.get('mixed_body')!.instanceColor!.array[3]! * 100), 80);
  mixed.dispose();
  for (const inst of mixed.meshes) assert.equal(inst.parent, null);
}

// 9. Disposing crowd materials releases their CSM registration while the atmosphere stays
// attached, so repeated prepare/compile/dispose cycles never accumulate shader entries.
type CsmShaders = { shaders: Map<unknown, unknown> };
let csmShaders: Map<unknown, unknown> | undefined;
let baseline = -1;
for (let cycle = 0; cycle < 4; cycle += 1) {
  const cycleRoot = new THREE.Group();
  scene.add(cycleRoot);
  const cycleCrowd = createCrowdGroup(
    'npc_cycle',
    { scene: template, animations: [] },
    CROWD,
    new Uint16Array(CROWD.width * CROWD.height * 4),
    2,
    cycleRoot,
  );
  atmo.prepareRoot(cycleRoot);
  const cycleMat = cycleCrowd.meshes[0]!.material as THREE.Material;
  const bound = cycleMat.userData.__ashfoxCsm as CsmShaders | undefined;
  assert.ok(bound, 'attached atmosphere registers crowd materials with its CSM');
  csmShaders ??= bound.shaders;
  assert.equal(bound.shaders, csmShaders);
  compileWith(cycleMat);
  assert.ok(csmShaders.has(cycleMat));
  if (baseline < 0) baseline = csmShaders.size;
  assert.equal(csmShaders.size, baseline, 'CSM entries stay bounded across cycles');
  cycleCrowd.dispose();
  assert.equal(csmShaders.has(cycleMat), false, 'disposed crowd materials leave the CSM');
}
atmo.detach();

// Shared cutouts retain local groups in source order, with no placeholder slots.
for (const size of [32, 64]) {
  const maps = Array.from({ length: size }, () => new THREE.Texture());
  const mats = [...maps, ...maps].map(
    (map) => new THREE.MeshStandardMaterial({ map, alphaTest: 0.5 }),
  );
  const source = mixedMesh(mats);
  source.geometry.clearGroups();
  mats.forEach((_, i) => source.geometry.addGroup(0, 3, i));
  const split = createCrowdGroup(
    'maps',
    { scene: new THREE.Group().add(source), animations: [] },
    CROWD,
    new Uint16Array(24),
    2,
    new THREE.Group(),
  );
  assert.equal(split.meshes.length, size);
  assert.equal(split.drawCalls, size * 2);
  const first = split.meshes[0]!;
  assert.ok(Array.isArray(first.material));
  first.material[0]!.visible = false;
  assert.equal(split.drawCalls, size * 2 - 1);
  first.visible = false;
  assert.equal(split.drawCalls, size * 2 - 2);
  first.visible = true;
  first.geometry.setDrawRange(3, 3);
  assert.equal(split.drawCalls, size * 2 - 2);
  first.geometry.setDrawRange(0, Infinity);
  assert.equal(new Set(split.meshes.map((m) => m.geometry.attributes.position)).size, 1);
  assert.equal(new Set(split.meshes.map((m) => m.instanceMatrix)).size, 1);
  let releases = 0;
  const release = () => {
    releases++;
  };
  for (const map of maps) map.addEventListener('dispose', release);
  source.geometry.addEventListener('dispose', release);
  split.meshes.forEach((m, i) => {
    assert.ok(Array.isArray(m.material));
    assert.equal(m.material.length, 2);
    assert.deepEqual(
      m.geometry.groups.map((g) => g.materialIndex),
      [0, 1],
    );
    assert.equal(m.instanceColor, null);
    for (const shadow of [m.customDepthMaterial!, m.customDistanceMaterial!]) {
      assert.equal((shadow as THREE.MeshDepthMaterial).map, maps[i]);
      shadow.addEventListener('dispose', release);
    }
    for (const mat of m.material) mat.addEventListener('dispose', release);
    m.geometry.addEventListener('dispose', release);
  });
  split.meshes[1]!.geometry.clearGroups();
  assert.equal(split.drawCalls, size * 2 - 3);
  split.setCount(0);
  assert.equal(split.drawCalls, 0);
  split.dispose();
  split.dispose();
  assert.equal(split.drawCalls, 0);
  assert.equal(releases, 5 * size);
  assert.equal(source.geometry.groups.length, size * 2);
}

// Count-only changes update both picking and dynamic shadow bounds immediately.
{
  const parent = new THREE.Scene();
  const source = mixedMesh([mixedBody, mixedEyes]);
  source.geometry.clearGroups();
  source.geometry.addGroup(0, 36, 0);
  source.geometry.addGroup(0, 3, 1);
  const handle = createCrowdGroup(
    'bounds',
    { scene: new THREE.Group().add(source), animations: [] },
    CROWD,
    new Uint16Array(24),
    10000,
    parent,
  );
  const mesh = handle.meshes[0]!;
  const index = createPointCasterIndex();
  const camera = new THREE.PerspectiveCamera();
  const collect = () => [...index.collect(parent, camera, () => {})];
  collect();
  let reads = 0;
  for (const part of handle.meshes) {
    const get = part.getMatrixAt.bind(part);
    part.getMatrixAt = (i, m) => {
      reads++;
      return get(i, m);
    };
  }
  mesh.instanceMatrix.clearUpdateRanges();
  handle.setTransform(32, [42, 0, 0], [0, Math.PI / 2, 0], [2, 1, 1]);
  handle.commit();
  assert.deepEqual(mesh.instanceMatrix.updateRanges, [{ start: 512, count: 16 }]);
  assert.ok(collect().every((s) => s.bounds.max[0]! >= 42));
  assert.equal(reads, 32);
  const ray = new THREE.Raycaster(new THREE.Vector3(42, 0, 10), new THREE.Vector3(0, 0, -1));
  for (const n of [33, 32, 31, 0, 33]) {
    handle.setCount(n);
    assert.equal(mesh.boundingSphere!.isEmpty(), n === 0);
    assert.equal(mesh.boundingSphere!.containsPoint(new THREE.Vector3(42, 0, 0)), n === 33);
    assert.equal(
      ray.intersectObject(mesh).some((hit) => hit.instanceId === 32),
      n === 33,
    );
    assert.ok(collect().every((s) => s.bounds.max[0]! >= 42 === (n === 33)));
  }
  handle.setCount(0);
  handle.setTransform(9999, [-100, 2, 0]);
  handle.commit();
  assert.ok(mesh.boundingSphere!.isEmpty());
  handle.setCount(10000);
  for (const part of handle.meshes) {
    const box = part.boundingBox!.clone();
    part.computeBoundingBox();
    assert.ok(box.equals(part.boundingBox!));
    assert.ok(part.boundingSphere!.containsPoint(new THREE.Vector3(-100, 2, 0)));
  }
  handle.dispose();
}

checkCrowdEdits(mixedMesh([mixedBody, mixedEyes, mixedMouth]), CROWD);
