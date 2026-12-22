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
import { emissionEmits, emissionEmitsPointLight } from '../../src/project/program/syntax/emission';
import { compileStructureUnits, parseStructureSource } from '../../src/index';
import { prepareStructureLightBake } from '../../src/compiler/structure/mesh/lightBake';
import { testStructureCatalog } from '../support/look';
import { resolveGridState } from '../../src/compiler/structure/tiles';
import { SourceFailureError } from '../../src/project/source/failure';
import { canonicalizeWorldLights, clusterWorldLights } from '../../src/compiler/world/emission';
import {
  buildingLightEffects,
  buildUrbanNightLights,
} from '../../src/compiler/world/fixtureLights';
import {
  isLatticeFixtureRole,
  WORLD_LATTICE_FIXTURE,
} from '../../../../packages/library/sdk/spec/lightFixtures';
import { resolvePlacedPropBundle } from '../../src/export/targets/gltf/world/worldScatterBatch';
import { linearVertexColors } from '../../src/textures/vertexColor';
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
  fixture: 'door_lantern',
  position: [0, 2, 0] as const,
  color: '#ff8800',
  radius: 8,
  intensity: 1.5,
};
const lB = { ...lA, id: 'b', position: [1, 2, 0] as const };
assert.deepEqual(canonicalizeWorldLights([lB, lA, lA]), canonicalizeWorldLights([lA, lB]));
assert.deepEqual(
  canonicalizeWorldLights([lA, lB, { ...lA, intensity: 0 }]).map((l) => l.id),
  ['b'],
);
assert.deepEqual(
  clusterWorldLights([lB, lA], { maxPerGroup: 1 }),
  clusterWorldLights([lA, lB], { maxPerGroup: 1 }),
);
assert.deepEqual(canonicalizeSeedTriples([4, 2, 1, 0, 2, 1, 4, 2, 1]), [0, 2, 1, 4, 2, 1]);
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
assert.equal(
  buildUrbanNightLights(
    'optout',
    { position: [0, 0, 0], facingDeg: 0, scale: 1 },
    {
      color: '#ffe6be',
      radius: 7,
      intensity: 18,
      offsets: [[0, 1, 0]],
      fixture: 'accent',
      flicker: 0,
      shadow: false,
    },
  )[0]!.shadow,
  false,
);
const elBin = binWorldLights({
  defaultStage: 'night',
  timeStages: [],
  weatherPresets: [],
  nightLights: canonicalizeWorldLights([
    lA,
    { ...lA, id: 'opt', shadow: false },
    { ...lA, id: 'neon_unset', fixture: 'neon' },
    { ...lA, id: 'zero_r', radius: 0 },
  ]),
});
assert.equal(elBin.totalLights(), 3);
assert.equal(elBin.eligibleShadowLights(), 1);
assert.equal(
  binWorldLights({
    defaultStage: 'night',
    timeStages: [],
    weatherPresets: [],
    nightLights: [lA, { ...lA, id: 'opt', shadow: false }],
  }).eligibleShadowLights(),
  1,
);
assert.ok(
  godotRuntime.includes('seen_ids.has(light_id)') && godotRuntime.includes('return aid < bid'),
);
assert.ok(
  unityRuntime.includes('_seenLightIds.Add(fixture.id)') &&
    unityRuntime.includes('string.CompareOrdinal(x.fixture.id ?? "", y.fixture.id ?? "")'),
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

// Open lattice lowering wraps bare user lamp cores, preserves already-caged props, and classifies roles.
assert.equal(isLatticeFixtureRole('street_lamp'), true);
assert.equal(isLatticeFixtureRole('door_lantern'), true);
assert.equal(isLatticeFixtureRole('accent'), false);
const bareCore = {
  positions: [-0.25, 2.75, -0.25, 0.25, 2.75, -0.25, 0.25, 3.25, 0.25, -0.25, 3.25, 0.25],
  normals: [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
  uvs: [0, 0, 1, 0, 1, 1, 0, 1],
  roles: ['prop_glass_glow', 'prop_glass_glow', 'prop_glass_glow', 'prop_glass_glow'],
  colors: linearVertexColors([1, 0.7, 0.3, 1, 1, 0.7, 0.3, 1, 1, 0.7, 0.3, 1, 1, 0.7, 0.3, 1], 4),
  indices: [0, 1, 2, 0, 2, 3],
};
const bareLamp = {
  solid: {
    ...bareCore,
    positions: [-0.08, 0, -0.08, 0.08, 2.75, 0.08],
    roles: ['prop_metal', 'prop_metal'],
    colors: linearVertexColors([0.1, 0.1, 0.1, 1, 0.1, 0.1, 0.1, 1], 4),
    indices: [0, 1, 0],
  },
  emissive: bareCore,
  bounds: {
    min: [-0.25, 0, -0.25] as const,
    max: [0.25, 3.25, 0.25] as const,
    size: [0.5, 3.25, 0.5] as const,
  },
};
const bareProp = {
  id: 'user_lamp',
  kind: 'lantern',
  asset: 'user_lamp',
  position: [0, 0, 0] as const,
  rotationY: 0,
  scale: 1,
  bundle: bareLamp,
  latticeFixture: true,
};
const loweredLamp = resolvePlacedPropBundle(bareProp, undefined);
assert.notEqual(loweredLamp, bareLamp);
assert.ok(loweredLamp.solid.positions.length > bareLamp.solid.positions.length);
assert.ok(loweredLamp.emissive!.positions[3]! < bareLamp.emissive.positions[3]!, 'core recessed');
assert.equal(
  resolvePlacedPropBundle({ ...bareProp, bundle: loweredLamp }, undefined),
  loweredLamp,
  'caged lamp preserved',
);
assert.equal(
  resolvePlacedPropBundle({ ...bareProp, latticeFixture: false }, undefined),
  bareLamp,
  'non-lamp unchanged',
);
const emptySolid = {
  ...bareCore,
  positions: [] as number[],
  normals: [] as number[],
  uvs: [] as number[],
  roles: [] as string[],
  colors: linearVertexColors([], 4),
  indices: [] as number[],
};
const coreOf = (sx: number, sy: number, sz: number) => ({
  ...bareLamp,
  solid: emptySolid,
  emissive: { ...bareCore, positions: [0, 0, 0, sx, 0, 0, sx, sy, sz, 0, sy, sz] },
});
const plateAt = (y: number) => ({
  ...bareLamp,
  solid: {
    ...bareLamp.solid,
    positions: [-0.4, y, -0.4, 0.4, y, -0.4, 0.4, y, 0.4, -0.4, y, 0.4],
    indices: [0, 1, 2, 0, 2, 3],
  },
});
for (const [name, src, lower, span] of [
  ['cap', plateAt(3.25), true, [0.5, 0.5, 0.5]],
  ['base', plateAt(2.75), true, [0.5, 0.5, 0.5]],
  ['thinX', coreOf(0.1, 1, 1), true, [0.1, 1, 1]],
  ['thinZ', coreOf(1, 1, 0.1), true, [1, 1, 0.1]],
  ['shortY', coreOf(1, 0.05, 1), true, [1, 0.05, 1]],
  ['degen', coreOf(0, 1, 1), false, [0, 1, 1]],
  ['existing', { ...loweredLamp }, false, [0.5, 0.5, 0.5]],
] as const) {
  const out = resolvePlacedPropBundle({ ...bareProp, bundle: src }, undefined);
  if (!lower) {
    assert.equal(out, src, name);
    continue;
  }
  assert.notEqual(out, src, `${name} lowered`);
  assert.equal(
    resolvePlacedPropBundle({ ...bareProp, bundle: { ...out } }, undefined).solid,
    out.solid,
    `${name} idempotent`,
  );
  const { positions: P, normals: N, indices: I } = out.solid;
  const n0 = src.solid.positions.length,
    i0 = src.solid.indices.length;
  const box = (b: number) =>
    [0, 1, 2].map((a) => {
      const vs = Array.from({ length: 24 }, (_, k) => P[n0 + b * 72 + k * 3 + a]!);
      return [Math.min(...vs), Math.max(...vs)] as const;
    });
  const boxes = Array.from({ length: 12 }, (_, b) => box(b));
  for (const r of boxes)
    assert.ok(r[0]![1] > r[0]![0] && r[1]![1] > r[1]![0] && r[2]![1] > r[2]![0], name);
  for (const a of [0, 1, 2] as const) {
    const t = a === 1 ? boxes[4]![1]![1] - boxes[4]![1]![0] : boxes[0]![a]![1] - boxes[0]![a]![0];
    assert.ok(
      (span[a] - 2 * t) / span[a] >= WORLD_LATTICE_FIXTURE.minApertureRatio - 1e-9,
      `${name} ap${a}`,
    );
    const ev = out.emissive!.positions.filter((_, k) => k % 3 === a);
    const ov = Array.from({ length: 288 }, (_, k) => P[n0 + k * 3 + a]!);
    assert.ok(
      Math.min(...ev) > Math.min(...ov) + t && Math.max(...ev) < Math.max(...ov) - t,
      `${name} in${a}`,
    );
  }
  for (let i = i0; i < I.length; i += 3) {
    const [p, q, r] = [I[i]! * 3, I[i + 1]! * 3, I[i + 2]! * 3];
    const d = (k: number, o: number) => P[k + o]! - P[p + o]!;
    const dot =
      (d(q, 1) * d(r, 2) - d(q, 2) * d(r, 1)) * N[p]! +
      (d(q, 2) * d(r, 0) - d(q, 0) * d(r, 2)) * N[p + 1]! +
      (d(q, 0) * d(r, 1) - d(q, 1) * d(r, 0)) * N[p + 2]!;
    assert.ok(dot > 0, `${name} winding`);
  }
}
