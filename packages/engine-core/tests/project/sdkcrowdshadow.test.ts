import assert from 'node:assert/strict';
import * as THREE from 'three';
import { generateRuntimeSdk } from '../../src';
import { GAME_WIRE_LIMITS } from '../../../../packages/library/sdk/spec/gameManifest';
import {
  BYTES_PER_RGBA16F,
  TEXELS_PER_BONE,
} from '../../src/export/targets/gltf/animation/crowdLayout';
import { readRecordModule } from '../../src/project/stdlib/records';
import { LANGUAGE_SCHEMAS } from '../../src/project/program/syntax/schemas';
import { surface } from '../../src/project/world/surfaceSchema';
import { canonicalizeWorldLights, clusterWorldLights } from '../../src/compiler/world/emission';
import { canonicalizeSeedTriples } from '../../src/export/targets/gltf/world/worldEmission';
import {
  binWorldLights,
  selectNearbyLights,
} from '../../../../packages/library/sdk/three/core/worldLightRank';
import {
  type AshfoxCrowdMeta,
  createCrowdGroup,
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
  mesh.name = name;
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

crowd.setCount(0);
assert.equal(crowd.drawCalls, 0);
crowd.dispose();
assert.equal(crowd.root.parent, null);

// Native SDKs share all five BAT limits from generated GameLimits without parallel substitutions.
const batLimits = {
  crowdBatVersion: GAME_WIRE_LIMITS.crowdBatVersion,
  crowdBatTexelsPerBone: TEXELS_PER_BONE,
  crowdBatBytesPerTexel: BYTES_PER_RGBA16F,
  crowdBatMaxAxis: GAME_WIRE_LIMITS.crowdBatMaxAxis,
  crowdBatMaxBytes: GAME_WIRE_LIMITS.crowdBatMaxBytes,
};
const godotRuntime = generateRuntimeSdk('godot').find(
  (f) => f.fileName === 'ashfox_runtime.gd',
)!.content;
const unityRuntime = generateRuntimeSdk('unity').find(
  (f) => f.fileName === 'AshfoxRuntime.cs',
)!.content;
for (const token of [
  '# @ashfox:bat-limits',
  '@BAT_VERSION@',
  'const BAT_MAX_AXIS',
  'const BAT_MAX_BYTES',
  'const BAT_TEXELS_PER_BONE',
  'const BAT_BYTES_PER_TEXEL',
]) {
  assert.ok(!godotRuntime.includes(token), `dangling Godot token: ${token}`);
  assert.ok(!unityRuntime.includes(token), `dangling Unity token: ${token}`);
}
const godotLimits = JSON.parse(
  /\tconst GAME_LIMITS := (\{[^}]+\})/.exec(godotRuntime)![1]!,
) as Record<string, number>;
const unityLimitsMatch =
  /private static readonly Dictionary<string, double> GameLimits = new Dictionary<string, double> \{ ([^}]+) \};/.exec(
    unityRuntime,
  )![1]!;
const unityLimits = Object.fromEntries(
  [...unityLimitsMatch.matchAll(/\["([^"]+)"\] = (\d+)d/g)].map(([, k, v]) => [k!, Number(v)]),
);
for (const [key, expected] of Object.entries(batLimits)) {
  assert.equal(godotLimits[key], expected, `Godot GAME_LIMITS.${key}`);
  assert.equal(unityLimits[key], expected, `Unity GameLimits.${key}`);
  assert.ok(
    godotRuntime.includes(`limits["${key}"]`) || godotRuntime.includes(`GAME_LIMITS["${key}"]`),
    `Godot reads ${key}`,
  );
  assert.ok(unityRuntime.includes(`AshfoxGameWire.Limit("${key}")`), `Unity reads ${key}`);
}
assert.match(unityRuntime, /internal static double Limit\(string key\) => GameLimits\[key\];/);
assert.match(unityRuntime, /!Equals\(version, AshfoxGameWire\.Limit\("crowdBatVersion"\)\)/);

// Emission IR composition, normalization, invalid/contradictory rejection, and light determinism.
for (const [k, field] of Object.entries(surface.fields)) {
  if (k !== 'emissive')
    assert.equal(LANGUAGE_SCHEMAS.surface.fields[k as keyof typeof surface.fields], field);
}
const readEm = (src: string) => readRecordModule('test.ashfox', `ashfox 1 module t { ${src} }`);
const recMod = readEm(
  'export design b : block { form = full; surface = s; emissive = { intensity = 2; color = (1, 0.5, 0.25); radius = 9m; }; }',
);
const recDesign = recMod.typedDesigns.get('b');
assert.equal(recDesign?.schema, 'block');
assert.deepEqual(recDesign.value.emissive, { intensity: 2, color: [1, 0.5, 0.25], radius: 9 });
const profMod = readEm('export design b : block { form = full; surface = s; emissive = warm; }');
const profDesign = profMod.typedDesigns.get('b');
assert.equal(profDesign?.schema, 'block');
assert.deepEqual(profDesign.value.emissive, {
  intensity: 1.2,
  color: [1, 0.6308, 0.2159],
  radius: 8,
});
const numSurf = readEm(
  'export design s : surface { texture = t.x; flags = { wet = false; snow = false; }; emissive = 2; emission_color = (1, 0.5, 0); }',
);
const surfDesign = numSurf.typedDesigns.get('s');
assert.equal(surfDesign?.schema, 'surface');
assert.deepEqual(surfDesign.value.emissive, { intensity: 2, color: [1, 0.5, 0], radius: 6 });
for (const bad of [
  'export design b : block { form = full; surface = s; emissive = { intensity = -1; color = (1, 0, 0); radius = 4m; }; }',
  'export design b : block { form = full; surface = s; emissive = bogus; }',
  'export design s : surface { texture = t.x; flags = { wet = false; snow = false; }; emissive = { intensity = 1; color = (1, 0, 0); radius = 4m; }; emission_color = (1, 0, 0); }',
  'export design s : surface { texture = t.x; flags = { wet = false; snow = false; }; emissive = 0; emission_color = (1, 0, 0); }',
])
  assert.throws(() => readEm(bad));
const lA = {
  id: 'a',
  sourceKind: 'poi' as const,
  fixture: 'lantern',
  position: [0, 2, 0] as const,
  color: '#ff8800',
  radius: 8,
  intensity: 1.5,
};
const lB = { ...lA, id: 'b', position: [1, 2, 0] as const };
const lZero = { ...lA, intensity: 0 };
assert.deepEqual(canonicalizeWorldLights([lB, lA, lA]), canonicalizeWorldLights([lA, lB]));
assert.deepEqual(
  canonicalizeWorldLights([lA, lB, lZero]).map((l) => l.id),
  ['b'],
);
assert.deepEqual(
  clusterWorldLights([lB, lA], { maxPerGroup: 1 }),
  clusterWorldLights([lA, lB], { maxPerGroup: 1 }),
);
assert.deepEqual(canonicalizeSeedTriples([4, 2, 1, 0, 2, 1, 4, 2, 1]), [0, 2, 1, 4, 2, 1]);
const rankedA = selectNearbyLights(
  binWorldLights({
    defaultStage: 'night',
    timeStages: [],
    weatherPresets: [],
    nightLights: [
      { ...lA, fixture: 'door_lantern' },
      { ...lB, fixture: 'door_lantern', position: [0, 2, 0] as const },
      { ...lA, fixture: 'door_lantern' },
    ],
  }),
  new THREE.Vector3(0, 2, 0),
  new THREE.Vector3(0, 0, 1),
  4,
  1,
);
assert.deepEqual(
  rankedA.map((r) => r.source.data.id),
  ['a', 'b'],
);
assert.ok(
  godotRuntime.includes('seen_ids.has(light_id)') && godotRuntime.includes('return aid < bid'),
);
assert.ok(
  unityRuntime.includes('_seenLightIds.Add(fixture.id)') &&
    unityRuntime.includes('string.CompareOrdinal(x.fixture.id ?? "", y.fixture.id ?? "")'),
);
