import assert from 'node:assert/strict';
import * as THREE from 'three';
import { readRecordModule } from '../../src/project/stdlib/records';
import { LANGUAGE_SCHEMAS } from '../../src/project/program/syntax/schemas';
import { surface } from '../../src/project/world/surfaceSchema';
import { emissionEmits, emissionEmitsPointLight } from '../../src/project/program/syntax/emission';
import { compileStructureUnits, parseStructureSource } from '../../src/index';
import { prepareStructureLightBake } from '../../src/compiler/structure/mesh/lightBake';
import { testStructureCatalog } from '../support/look';
import { resolveGridState } from '../../src/compiler/structure/tiles';
import { SourceFailureError } from '../../src/project/source/failure';
import { buildingLightEffects, clusterWorldLights } from '../../src/compiler/world/emission';
import {
  binWorldLights,
  selectNearbyLights,
} from '../../../../packages/library/sdk/three/core/worldLightRank';
import {
  type AshfoxCrowdMeta,
  createCrowdGroup,
  createInstancedGroup,
  prepareAshfoxTemplate,
} from '../../../../packages/library/sdk/three/adapters/v185';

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
    group.dispose();
  }
}
const crowd = createCrowdGroup(
  'npc',
  { scene: template, animations: [idle] },
  CROWD,
  words,
  2,
  root,
);
assert.equal(crowd.drawCalls, 2);
const [body, face] = crowd.meshes as THREE.InstancedMesh[];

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

// Emission IR composition, normalization, invalid/contradictory rejection, and light determinism.
for (const [k, field] of Object.entries(surface.fields))
  if (k !== 'emissive')
    assert.equal(LANGUAGE_SCHEMAS.surface.fields[k as keyof typeof surface.fields], field);
const readEm = (src: string) => readRecordModule('test.ashfox', `ashfox 1 module t { ${src} }`);
const blk = (em: string) => `export design b : block { form = full; surface = s; ${em} }`;
const srf = (em: string) =>
  `export design s : surface { texture = t.x; flags = { wet = false; snow = false; }; ${em} }`;
for (const [src, key, exp] of [
  [
    blk('emissive = { intensity = 2; color = (1, 0.5, 0.25); radius = 9m; };'),
    'b',
    { intensity: 2, color: [1, 0.5, 0.25], radius: 9 },
  ],
  [
    blk('emissive = { intensity = 1.2; color = (1, 0.6308, 0.2159); radius = 8m; };'),
    'b',
    { intensity: 1.2, color: [1, 0.6308, 0.2159], radius: 8 },
  ],
  [
    srf('emissive = 2; emission_color = (1, 0.5, 0);'),
    's',
    { intensity: 2, color: [1, 0.5, 0], radius: 6 },
  ],
  [srf('emissive = 0;'), 's', { intensity: 0, color: [1, 1, 1], radius: 0 }],
] as const) {
  const d = readEm(src).typedDesigns.get(key);
  assert.ok(d && (d.schema === 'block' || d.schema === 'surface'));
  assert.deepEqual(d.value.emissive, exp);
}
for (const [bad, token] of [
  [blk('emissive = { intensity = -1; color = (1, 0, 0); radius = 4m; };')],
  [blk('emissive = bogus;'), 'bogus'],
  ...(['soul', 'warm', 'fire', 'furnace', 'torch'] as const).map(
    (n) => [blk(`emissive = ${n};`), n] as const,
  ),
  [srf('emissive = warm;'), 'warm'],
  [srf('emissive = warm; emission_color = (1, 0, 0);'), 'warm'],
  [
    srf(
      'emissive = { intensity = 1; color = (1, 0, 0); radius = 4m; }; emission_color = (1, 0, 0);',
    ),
  ],
  [srf('emissive = 0; emission_color = (1, 0, 0);')],
  [srf('emission_color = (1, 0, 0);')],
  [srf('emissive = 0; emissive = 0;')],
] as const)
  assert.throws(
    () => readEm(bad),
    (err: unknown) => {
      assert.ok(err instanceof SourceFailureError);
      const f = err.diagnostics[0]!;
      assert.equal(f.code, 'design.invalid-declaration');
      assert.doesNotMatch(f.message, /named (?:emissive )?profile|one of/i);
      if (token) {
        const start = `ashfox 1 module t { ${bad} }`.indexOf(`= ${token};`) + 2;
        assert.equal(f.location?.span?.start.offset, start);
        assert.equal(f.location?.span?.end.offset, start + token.length);
      }
      return true;
    },
  );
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
const emCases = [
  [{ intensity: 1, color: [0, 0, 0] as const, radius: 4 }, false, false],
  [{ intensity: 1, color: [0, 0.25, 0] as const, radius: 4 }, true, true],
  [{ intensity: 0, color: [1, 0, 0] as const, radius: 4 }, false, false],
  [{ intensity: 1, color: [1, 0, 0] as const, radius: 0 }, true, false],
] as const;
for (const [rec, emits, pt] of emCases) {
  assert.equal(emissionEmits(rec), emits);
  assert.equal(emissionEmitsPointLight(rec), pt);
}
const b = testStructureCatalog.blocks.get('stone_bricks')!;
const s = parseStructureSource(
  'ashfox 1 structure em { size=(3b,3b,3b); palette { s=stone_bricks; e=em_t; } box { from=(0b,0b,0b); to=(2b,0b,2b); block=s; } box { from=(1b,1b,1b); to=(1b,1b,1b); block=e; } }',
  'em.ashfox',
);
const emMap = new Map([['em.ashfox', s]]);
const runEm = (emissive: (typeof emCases)[number][0]) => {
  const blocks = new Map(testStructureCatalog.blocks);
  blocks.set('em_t', { ...b, id: 'em_t', value: { ...b.value, layer: 'emissive', emissive } });
  const cat = { ...testStructureCatalog, blocks };
  const p = compileStructureUnits(cat, 'em.ashfox', emMap, {}, (_, x) => x);
  const d = p.grid.states.find((st) => st.block === 'em_t')!.descriptor;
  const px = prepareStructureLightBake(p)({ positions: [1, 1, 0], normals: [0, 1, 0] });
  return [d.light, d.emissive, p.playableMeta.lights, px] as const;
};
const emBlk = runEm(emCases[0][0]);
const emZero = runEm(emCases[2][0]);
const emPos = runEm(emCases[1][0]);
assert.deepEqual(emBlk, [false, emCases[0][0], [], emZero[3]]);
assert.deepEqual(runEm(emCases[0][0]), emBlk);
assert.equal(emPos[0], true);
assert.equal(emPos[2].length, 1);
assert.ok(emPos[3][3]! > emZero[3][3]!);
const furnace = testStructureCatalog.blocks.get('furnace')!;
const overrideEm = { intensity: 2, color: [0.5, 0.6, 0.7] as const, radius: 5 };
const fCat = new Map(testStructureCatalog.blocks);
fCat.set('furnace_ovr', {
  ...furnace,
  id: 'furnace_ovr',
  value: { ...furnace.value, emissive: overrideEm },
});
const fEm = (block: string, lit: 'true' | 'false') =>
  resolveGridState(fCat, { block, properties: { lit } }).descriptor.emissive;
assert.deepEqual(
  [fEm('furnace', 'false'), fEm('furnace', 'true'), fEm('furnace_ovr', 'true')],
  [null, { intensity: 0.95, color: [1, 0.305, 0.0704], radius: 6 }, overrideEm],
);
