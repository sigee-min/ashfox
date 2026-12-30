import { installTestPoseModule } from '../support/pose';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {
  buildingLightEffects,
  clusterWorldLights,
} from '../../../engine-core/src/compiler/world/emission';
import { binWorldLights, selectNearbyLights } from '../../../library/sdk/three/core/worldLightRank';
import {
  type AshfoxCrowdMeta,
  createCrowdGroup,
  createInstancedGroup,
  prepareAshfoxTemplate,
} from '../../../library/sdk/three/adapters/v185';

installTestPoseModule();
// BAT crowd shadow casters and disposal contract for createCrowdGroup.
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
      clipId: 'clip0',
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

const skinnedBox = (mat: THREE.Material, name: string): THREE.SkinnedMesh => {
  const geom = new THREE.BoxGeometry(1, 1, 1);
  const n = geom.attributes.position.count;
  geom.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(new Uint16Array(n * 4), 4));
  const weights = new Float32Array(n * 4);
  for (let i = 0; i < n; i += 1) weights[i * 4] = 1;
  geom.setAttribute('skinWeight', new THREE.Float32BufferAttribute(weights, 4));
  const mesh = new THREE.SkinnedMesh(geom, mat);
  mesh.name = geom.name = name;
  return mesh;
};

const bodyMat = new THREE.MeshStandardMaterial({ name: 'npc_body' });
const faceMap = new THREE.DataTexture(new Uint8Array(4), 1, 1);
const faceMat = new THREE.MeshStandardMaterial({
  name: 'npc_face',
  alphaTest: 0.5,
  map: faceMap,
});
const template = new THREE.Group();
template.add(skinnedBox(bodyMat, 'body'), skinnedBox(faceMat, 'face'));

const tile = new THREE.Object3D();
tile.name = 'smile';
tile.userData.ashfoxPatch = { mask: 1, value: 1 };
template.add(tile);
const idle = new THREE.AnimationClip('clip0', 1, [
  new THREE.VectorKeyframeTrack('smile.scale', [0, 0.5], [0, 0, 0, 1, 1, 1]),
]);
idle.userData = {
  ashfoxActions: ['idle', 'ambient'],
  ashfoxDurationSeconds: 1,
  ashfoxLoop: 'loop',
};
const root = new THREE.Group();
root.name = 'world_root';
const words = new Uint16Array(CROWD.width * CROWD.height * 4);
for (const name of ['hero_LOD1', 'hero']) {
  const scene = new THREE.Group();
  const body = skinnedBox(bodyMat, 'hero');
  body.userData.ashfoxTier = 2;
  const hero = new THREE.Group().add(body);
  hero.name = name;
  hero.userData.ashfoxTier = 0;
  hero.position.x = 3;
  const proxy = new THREE.Group().add(skinnedBox(bodyMat, 'proxy'));
  proxy.name = 'proxy';
  proxy.userData.ashfoxTier = 1;
  const hidden = new THREE.Group().add(skinnedBox(bodyMat, 'a'), skinnedBox(bodyMat, 'b'));
  hidden.visible = false;
  scene.add(hero, proxy, hidden, skinnedBox(faceMat, 'face'));
  prepareAshfoxTemplate(scene);
  if (name === 'hero') proxy.visible = true;
  const source = { scene, animations: [idle] };
  for (const group of [
    createInstancedGroup('npc', source, 1, root),
    createCrowdGroup('npc', source, CROWD, words, 1, root),
  ]) {
    assert.deepEqual(
      group.meshes.map((m) => m.geometry.name),
      ['hero', 'face'],
    );
    assert.deepEqual(
      group.meshes.map((m) => m.instanceMatrix.array[12]),
      [3, 0],
    );
    group.setTransform(0, [1, 2, 3], [0, 0, Math.PI / 2], [2, 1, 1]);
    group.commit();
    assert.deepEqual(
      group.meshes.map((m) => Array.from(m.instanceMatrix.array.slice(12, 15))),
      [
        [1, 8, 3],
        [1, 2, 3],
      ],
    );
    group.dispose();
  }
}
template.add(skinnedBox(bodyMat, 'boots'));
const crowd = createCrowdGroup(
  'npc',
  { scene: template, animations: [idle] },
  CROWD,
  words,
  2,
  root,
);
assert.equal(crowd.drawCalls, 3);
const [body, face, boots] = crowd.meshes as THREE.InstancedMesh[];
crowd.setInstanceColor(1, 0, 0.875, 2);
crowd.commit();
assert.equal(face!.instanceColor, null);
const color = new THREE.Color();
for (const mesh of [body!, boots!]) {
  mesh.getColorAt(1, color);
  assert.deepEqual(color.toArray(), [Math.fround(0.72), 0.875, 1]);
}

// Animated BAT shadow casters on every skinned instanced mesh.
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
    assert.ok(shader.uniforms.uBatTex?.value instanceof THREE.DataTexture);
  }
}
const faceDepth = face!.customDepthMaterial as THREE.MeshDepthMaterial;
assert.equal(faceDepth.map, faceMap, 'cut-out shadows keep the decal alpha');
assert.equal(faceDepth.alphaTest, 0.5);

const paint = face!.geometry.getAttribute('aPaint');
crowd.play(0, 'idle', { phase: 0.5, speed: 0.1 });
for (let i = 0; i < 2; i++) {
  assert.ok(crowd.play(1, 'idle', { phase: 0.5 }));
  crowd.setTransform(1, [1, 0, 0]);
  assert.equal(crowd.playback(1)?.time, 0.5);
  assert.deepEqual([...paint.array], [1, 1]);
  crowd.remove(1);
  boots!.getColorAt(1, color);
  assert.deepEqual(color.toArray(), [1, 1, 1]);
  assert.equal(paint.getX(1), 0);
  crowd.setTransform(1, [2, 0, 0]);
  crowd.commit();
  assert.deepEqual([...paint.array], [1, 0]);
  crowd.update(0.3);
  assert.deepEqual([...paint.array], [1, 1]);
}
crowd.setCount(0);
assert.equal(crowd.drawCalls, 0);
crowd.dispose();
assert.equal(crowd.root.parent, null);

const lA = {
  id: 'a',
  sourceKind: 'poi' as const,
  appearance: { id: 'door_lantern', weight: 1, halo: true },
  position: [0, 2, 0] as const,
  color: '#ff8800',
  radius: 8,
  intensity: 1.5,
};
const lB = { ...lA, id: 'b', position: [1, 2, 0] as const };
const ranked = selectNearbyLights(
  binWorldLights({
    defaultStage: 'night',
    timeStages: [],
    weatherPresets: [],
    nightLights: [lA, { ...lB, position: [0, 2, 0] as const }, lA],
  }),
  new THREE.Vector3(0, 2, 0),
  new THREE.Vector3(0, 0, 1),
  4,
  1,
);
assert.deepEqual(
  ranked.map((r) => r.source.data.id),
  ['a', 'b'],
);
assert.deepEqual(buildingLightEffects('torch', undefined), { shadow: true, flicker: 0.045 });
assert.deepEqual(buildingLightEffects('lantern', undefined), { shadow: true });
assert.deepEqual(buildingLightEffects('hearth', { features: { steady_lights: true } } as never), {
  shadow: true,
});
const elBin = binWorldLights({
  defaultStage: 'night',
  timeStages: [],
  weatherPresets: [],
  nightLights: clusterWorldLights([
    lA,
    { ...lA, id: 'opt', shadow: false },
    {
      ...lA,
      id: 'neon_unset',
      appearance: { id: 'neon', weight: 2.5, halo: false },
      shadow: false,
    },
    { ...lA, id: 'zero_r', radius: 0 },
  ]),
});
assert.equal(elBin.totalLights(), 3);
assert.equal(elBin.eligibleShadowLights(), 1);
for (const [x, z, radius] of [
  [3, 1, 8],
  [2, 2, 7.42],
] as const) {
  const room = [...'abcdefghi'].map((id, i) => ({
    id,
    sourceKind: 'building' as const,
    appearance: { id: 'interior', weight: 1, halo: true },
    room: 'hall',
    enclosure: { min: [0, 0, 0] as const, max: [20, 5, 20] as const },
    position: id === 'i' ? ([x, 2, z] as const) : ([1, 2, id === 'h' ? 1 : 10 + i] as const),
    color: '#ffffff',
    radius: 6,
    intensity: 1,
  }));
  for (const order of [room, [...room].reverse()]) {
    const lights = clusterWorldLights(order);
    const merged = lights.find((light) => light.members.length > 1)!;
    assert.equal(lights.length, 8);
    const intensity = lights.reduce((sum, light) => sum + light.intensity, 0);
    assert.equal(intensity, 9);
    assert.equal(merged.intensity, 2);
    assert.deepEqual(merged.members, [
      { id: 'h', target: 7 },
      { id: 'i', target: 8 },
    ]);
    assert.deepEqual(merged.position, [1, 2, 1]);
    assert.equal(merged.radius, radius);
  }
}
assert.equal(
  binWorldLights({
    defaultStage: 'night',
    timeStages: [],
    weatherPresets: [],
    nightLights: [lA, { ...lA, id: 'opt', shadow: false }],
  }).eligibleShadowLights(),
  1,
);
