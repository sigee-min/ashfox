import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import { alignEquipNodeToMount } from '../../../../library/sdk/three/core/armor';
import {
  DEFAULT_WETNESS_STATE,
  EQUIP_ALIGNMENT_ANCHORS,
  OFFHAND_IK_CHAINS,
  OFFHAND_IK_GRIP_ANCHOR,
  WATER_PRESET_IDS,
  WETNESS_TUNING,
  WETNESS_UNIFORMS,
  WORLD_ATMO_TUNING as SPEC_ATMO,
  WORLD_WATER_TUNING as SPEC_WATER,
  normalizeWetnessState,
  stepWetnessState,
  type AshfoxWetnessState,
} from '../../../../library/sdk/spec';
import { generateRuntimeSdk } from '../../src';
import { WORLD_ATMO_TUNING, WORLD_WATER_TUNING } from '../../src/settings';
import { testWorldWater } from '../support/look';

const REPO_ROOT = path.resolve(__dirname, '../../../..');

// 1. engine-core settings are hard-cut re-exports of the spec SSOT.
assert.equal(WORLD_ATMO_TUNING, SPEC_ATMO);
assert.equal(WORLD_WATER_TUNING, SPEC_WATER);
assert.ok(Object.isFrozen(SPEC_ATMO) && Object.isFrozen(SPEC_ATMO.fallbackAmbientRgb));
assert.ok(Object.isFrozen(SPEC_WATER.underwaterExtinction));

// 2. Std water optical presets obey linear Beer-Lambert and Fresnel invariants.
const waterLib = testWorldWater('sdkspec.ashfox');
const presets = Object.values(waterLib.presets);
assert.deepEqual(Object.keys(waterLib.presets).sort(), [...WATER_PRESET_IDS].sort());
const transmit = (sigma: number, depth: number): number => Math.exp(-sigma * depth);
const meanSigma = (id: keyof typeof waterLib.presets): number =>
  waterLib.presets[id].extinctionPerMeter.reduce((sum, s) => sum + s, 0) / 3;
for (const preset of presets) {
  assert.equal(waterLib.presets[preset.preset], preset);
  assert.ok(Object.isFrozen(preset) && Object.isFrozen(preset.extinctionPerMeter));
  assert.equal(preset.fresnelF0, 0.02);
  assert.equal(preset.fresnelF0, SPEC_WATER.fresnelF0);
  assert.equal(preset.fresnelMax, 0.96);
  assert.ok(preset.minSurfaceAlpha >= 0.05 && preset.minSurfaceAlpha <= 0.2);
  assert.ok(preset.ggxRoughness > 0 && preset.ggxRoughness < 0.2);
  assert.ok(preset.toksvigDistMeters > 0 && preset.toksvigRoughnessGain > 0);
  const [sr, sg, sb] = preset.extinctionPerMeter;
  // Red is always absorbed fastest by water itself.
  assert.ok(sr > sg && sr > sb, `${preset.preset}: red extinction must dominate`);
  for (const sigma of preset.extinctionPerMeter) {
    assert.ok(sigma > 0 && sigma < 2);
    assert.equal(transmit(sigma, 0), 1);
    // Beer-Lambert is multiplicative over depth: T(a + b) = T(a) * T(b).
    assert.ok(Math.abs(transmit(sigma, 3) - transmit(sigma, 1) * transmit(sigma, 2)) < 1e-12);
    assert.ok(transmit(sigma, 4) < transmit(sigma, 2));
  }
  const [r, g, b] = preset.scatterAlbedo;
  assert.ok(
    [r, g, b].every((c) => c > 0 && c < 0.1),
    `${preset.preset}: scatter must be dim linear`,
  );
  if (preset.preset !== 'tropical_lagoon') {
    const cyan = Math.abs(g - b) < 0.25 * Math.max(g, b) && r < 0.5 * Math.min(g, b);
    assert.ok(!cyan, `${preset.preset}: scatter must not collapse to cyan`);
  }
}
assert.ok(meanSigma('alpine_stream') < meanSigma('temperate_river'));
assert.ok(meanSigma('deep_ocean') < meanSigma('coastal_shallow'));
const [, , oceanBlue] = waterLib.presets.deep_ocean.extinctionPerMeter;
assert.ok(oceanBlue === Math.min(...waterLib.presets.deep_ocean.extinctionPerMeter));

// 3. Wetness accumulation, puddle lag and drying physics.
const simulate = (state: AshfoxWetnessState, rain: number, seconds: number, dt = 0.5) => {
  let next = state;
  for (let t = 0; t < seconds; t += dt) next = stepWetnessState(next, rain, dt);
  return next;
};
assert.deepEqual(stepWetnessState(DEFAULT_WETNESS_STATE, 1, 0), DEFAULT_WETNESS_STATE);
assert.deepEqual(stepWetnessState(DEFAULT_WETNESS_STATE, 1, Number.NaN), DEFAULT_WETNESS_STATE);
assert.deepEqual(simulate(DEFAULT_WETNESS_STATE, 0, 30), DEFAULT_WETNESS_STATE);
const early = simulate(DEFAULT_WETNESS_STATE, 1, 10);
assert.ok(early.rainIntensity > 0.9 && early.surfaceWetness > 0.2);
assert.ok(early.puddleCoverage < early.surfaceWetness * 0.1, 'puddles lag surface wetness');
const soaked = simulate(DEFAULT_WETNESS_STATE, 1, 600);
assert.ok(soaked.surfaceWetness > 0.99);
assert.ok(Math.abs(soaked.puddleCoverage - WETNESS_TUNING.puddleMaxCoverage) < 0.01);
assert.ok(stepWetnessState(early, 1, 1).surfaceWetness > early.surfaceWetness, 'monotone wetting');
const dried = simulate(soaked, 0, 60);
assert.ok(dried.rainIntensity < 0.001);
assert.ok(
  dried.surfaceWetness < soaked.surfaceWetness && dried.surfaceWetness > 0.4,
  'slow drying',
);
const surfaceLoss = soaked.surfaceWetness - dried.surfaceWetness;
const puddleLoss = soaked.puddleCoverage - dried.puddleCoverage;
assert.ok(
  puddleLoss / soaked.puddleCoverage < surfaceLoss / soaked.surfaceWetness,
  'puddles drain slowest',
);
// Frame-rate independence for a constant target.
const coarse = simulate(soaked, 0, 40, 2);
const fine = simulate(soaked, 0, 40, 0.25);
assert.ok(Math.abs(coarse.surfaceWetness - fine.surfaceWetness) < 0.02);
// Timestep partition independence through moving targets and threshold crossings:
// one long step, 60 Hz frames and irregular frames over the same elapsed time agree.
const partitions = (seconds: number): readonly (readonly number[])[] => [
  [seconds],
  Array.from({ length: Math.round(seconds * 60) }, () => 1 / 60),
  Array.from({ length: Math.round(seconds * 2) }, () => 0.5),
  [seconds * 0.23, 0.01, seconds * 0.5, seconds * 0.27 - 0.01],
];
const runPartition = (state: AshfoxWetnessState, rain: number, steps: readonly number[]) =>
  steps.reduce((next, dt) => stepWetnessState(next, rain, dt), state);
const partitionCases: readonly [string, AshfoxWetnessState, number, number][] = [
  ['dry to full rain', DEFAULT_WETNESS_STATE, 1, 30],
  ['drizzle below saturation', DEFAULT_WETNESS_STATE, 0.3, 120],
  ['soaked drying across the threshold', soaked, 0, 120],
  ['partial wetness re-wetting', dried, 0.7, 45],
];
for (const [label, start, rain, seconds] of partitionCases) {
  const results = partitions(seconds).map((steps) => runPartition(start, rain, steps));
  const [reference] = results;
  for (const result of results) {
    for (const key of ['rainIntensity', 'surfaceWetness', 'puddleCoverage'] as const) {
      assert.ok(
        Math.abs(result[key] - reference[key]) < 5e-4,
        `${label}: ${key} ${result[key]} vs ${reference[key]}`,
      );
    }
  }
}
{
  // A single 30 s step from dry to full rain matches 60 Hz frames, including puddles
  // that only start filling once wetness crosses the threshold mid-step.
  const single = stepWetnessState(DEFAULT_WETNESS_STATE, 1, 30);
  const frames = runPartition(DEFAULT_WETNESS_STATE, 1, partitions(30)[1]);
  assert.ok(single.surfaceWetness > WETNESS_TUNING.puddleThreshold);
  assert.ok(single.puddleCoverage > 0 && single.puddleCoverage < 0.1);
  assert.ok(Math.abs(single.puddleCoverage - frames.puddleCoverage) < 1e-4);
  assert.ok(Math.abs(single.surfaceWetness - frames.surfaceWetness) < 1e-4);
}
assert.deepEqual(stepWetnessState(early, 0.6, 0.5), stepWetnessState(early, 0.6, 0.5));
assert.ok(Object.isFrozen(stepWetnessState(early, 0.6, 0.5)));

// 4. Normalization clamps and rejects invalid input.
const normalized = normalizeWetnessState({
  rainIntensity: 4,
  surfaceWetness: -1,
  puddleCoverage: Number.POSITIVE_INFINITY,
  reflectionTier: 'ssr',
});
assert.deepEqual(normalized, {
  rainIntensity: 1,
  surfaceWetness: 0,
  puddleCoverage: 0,
  reflectionTier: 'ssr',
});
const invalidTier = {
  reflectionTier: 'raytraced',
} as unknown as Partial<AshfoxWetnessState>;
assert.equal(normalizeWetnessState(invalidTier, normalized).reflectionTier, 'ssr');
assert.deepEqual(
  Object.values(WETNESS_UNIFORMS).filter((n) => !n.startsWith('uAshfox')),
  [],
);

// 4. Offhand IK bones, sockets and pole vectors are one spec constant projected into every engine.
assert.equal(OFFHAND_IK_GRIP_ANCHOR, 'offhand_grip');
assert.deepEqual(
  OFFHAND_IK_CHAINS.map((c) => [
    c.weaponSocket,
    c.freeSocket,
    c.upperBone,
    c.lowerBone,
    c.handBone,
  ]),
  [
    ['main_hand', 'off_hand', 'left_arm', 'left_forearm', 'left_hand'],
    ['off_hand', 'main_hand', 'right_arm', 'right_forearm', 'right_hand'],
  ],
);
assert.deepEqual(
  OFFHAND_IK_CHAINS.map((c) => c.pole),
  [
    [-0.6, -0.35, 0.72],
    [0.6, -0.35, 0.72],
  ],
);
assert.ok(Object.isFrozen(OFFHAND_IK_CHAINS) && OFFHAND_IK_CHAINS.every(Object.isFrozen));
const sdkFile = (target: string, name: string): string => {
  const file = generateRuntimeSdk(target).find((f) => f.fileName === name);
  assert.ok(file, `${target} SDK emits ${name}`);
  return file.content;
};
const gdActor = sdkFile('godot@v4', 'ashfox_actor.gd');
assert.ok(gdActor.includes(`const OFFHAND_IK_GRIP := "offhand_grip"`));
assert.ok(gdActor.includes(`const OFFHAND_IK_CHAINS := ${JSON.stringify(OFFHAND_IK_CHAINS)}`));
assert.ok(!gdActor.includes('@ashfox:offhand-ik'), 'Godot offhand IK marker must be replaced');
const csRuntime = sdkFile('unity@v6', 'AshfoxRuntime.cs');
assert.ok(csRuntime.includes('public const string OffhandIkGrip = "offhand_grip";'));
assert.ok(
  csRuntime.includes(
    '("main_hand", "off_hand", "left_arm", "left_forearm", "left_hand", new Vector3(-0.6f, -0.35f, 0.72f)),',
  ),
);
assert.ok(
  csRuntime.includes(
    '("off_hand", "main_hand", "right_arm", "right_forearm", "right_hand", new Vector3(0.6f, -0.35f, 0.72f)),',
  ),
);
const threeSdk = sdkFile('three@v185', 'ashfox-three.ts');
assert.ok(threeSdk.includes('for (const chain of OFFHAND_IK_CHAINS)'));
for (const rel of ['godot/core/actor_core.gd', 'unity/core/ActorCore.cs', 'three/core/armIk.ts']) {
  const template = fs.readFileSync(path.join(REPO_ROOT, 'library/sdk', rel), 'utf8');
  assert.doesNotMatch(
    template,
    /0\.35,\s*0\.72|"offhand_grip"|'offhand_grip'|"left_forearm"|'left_forearm'/,
    `${rel} must consume the spec offhand IK constant`,
  );
}

// 5. Equipment alignment anchor order & fail-closed armor validation parity across Three/Godot/Unity.
assert.deepEqual(EQUIP_ALIGNMENT_ANCHORS, ['mount', 'grip']);
assert.ok(Object.isFrozen(EQUIP_ALIGNMENT_ANCHORS));
assert.ok(
  gdActor.includes(`const EQUIP_ALIGNMENT_ANCHORS := ${JSON.stringify(EQUIP_ALIGNMENT_ANCHORS)}`),
);
assert.ok(
  csRuntime.includes(
    'public static readonly string[] EquipAlignmentAnchors = { "mount", "grip" };',
  ),
);
const csActor = sdkFile('unity@v6', 'AshfoxAssetActor.cs');
const gdEquipStart = gdActor.indexOf('func equip(');
const gdEquipBody = gdActor.slice(gdEquipStart, gdActor.indexOf('\n\n', gdEquipStart));
assert.ok(
  gdEquipBody.indexOf('_validate_equip_binding') < gdEquipBody.indexOf('prev.queue_free()'),
  'Godot equip must validate armor rig/slot before freeing existing slot occupant',
);
assert.ok(gdActor.includes('for anchor_key in EQUIP_ALIGNMENT_ANCHORS:'));
const csEquipStart = csActor.indexOf('public AshfoxAssetActor Equip(');
const csEquipBody = csActor.slice(csEquipStart, csActor.indexOf('\n\n', csEquipStart));
assert.ok(
  csEquipBody.indexOf('ValidateArmorBinding(') < csEquipBody.indexOf('Destroy(prev.gameObject)'),
  'Unity Equip must validate armor rig/slot before destroying existing slot occupant',
);
assert.ok(csActor.includes('foreach (var key in AshfoxSdkTuning.EquipAlignmentAnchors)'));
const gdTpl = fs.readFileSync(path.join(REPO_ROOT, 'library/sdk/godot/core/actor_core.gd'), 'utf8');
const csTpl = fs.readFileSync(path.join(REPO_ROOT, 'library/sdk/unity/core/ActorCore.cs'), 'utf8');
const gdAlign = gdTpl.slice(
  gdTpl.indexOf('func _align_grip_to_mount'),
  gdTpl.indexOf('func _apply_equipped_offhand_ik'),
);
const csAlign = csTpl.slice(
  csTpl.indexOf('private static void AlignGripToMount'),
  csTpl.indexOf('private void ApplyEquippedOffhandIk'),
);
assert.doesNotMatch(gdAlign, /"mount"|"grip"/);
assert.doesNotMatch(csAlign, /"mount"|"grip"/);

assert.match(gdActor, /if not metadata\.has\("armor"\):\s+return mount/);
assert.match(gdActor, /piece_rig is String and piece_slot is String/);
assert.doesNotMatch(gdActor, /if piece\.is_empty\(\):\s+return mount/);
assert.match(
  csRuntime,
  /if \(!document\.TryGetValue\("armor", out var declaration\)\) return null;/,
);
assert.match(csRuntime, /!\(rig is string rigId\)/);
assert.match(csRuntime, /!\(slot is string slotId\)/);
assert.match(csRuntime, /hooks\.armor = ReadArmor\(document, hooks\.armor\)/);
assert.match(csRuntime, /manifest\.assets\[i\]\.armor = ReadArmor/);
assert.doesNotMatch(csActor, /HasArmorMeta/);
const csSpawnStart = csRuntime.indexOf('public AshfoxAssetActor Spawn(');
const csSpawnBody = csRuntime.slice(csSpawnStart, csRuntime.indexOf('\n\n', csSpawnStart));
assert.ok(
  csSpawnBody.indexOf('LoadHooksFromJson(hooksJson)') >= 0 &&
    csSpawnBody.indexOf('LoadHooksFromJson(hooksJson)') < csSpawnBody.indexOf('Instantiate(prefab'),
  'Unity Spawn must parse hooks before creating a scene object',
);

// Check the generated Unity decomposition against Three and the socket's world matrix.
assert.match(csAlign, /anchorTr\.worldToLocalMatrix \* rootTr\.localToWorldMatrix/);
assert.match(csAlign, /localPosition = inverse\.GetColumn\(3\)/);
assert.match(csAlign, /localRotation = Quaternion\.LookRotation\(z, y\)/);
assert.match(
  csAlign,
  /localScale = new Vector3\(inverse\.determinant < 0f \? -x\.magnitude : x\.magnitude, y\.magnitude, z\.magnitude\)/,
);
const closeMatrix = (actual: THREE.Matrix4, expected: THREE.Matrix4) => {
  for (const [i, value] of actual.elements.entries())
    assert.ok(
      Math.abs(value - expected.elements[i]!) < 1e-9,
      `matrix element ${i}: ${value} vs ${expected.elements[i]}`,
    );
};
for (const key of ['mount', 'grip', 'identity']) {
  const socket = new THREE.Group(),
    root = new THREE.Group(),
    bone = new THREE.Group();
  const anchor = new THREE.Group(),
    decoy = new THREE.Group();
  socket.position.set(4, -2, 7);
  socket.rotation.set(0.1, 0.3, -0.4);
  socket.scale.set(3, 2, 1);
  socket.add(root);
  root.add(bone, decoy);
  bone.add(anchor);
  bone.position.set(1, 2, -3);
  bone.rotation.z = key === 'grip' ? 0.37 : Math.PI / 2;
  bone.scale.set(2, key === 'grip' ? 2 : 3, 4);
  anchor.position.set(2, 1, -1);
  anchor.rotation.z = Math.PI / 2;
  anchor.scale.x = -1;
  decoy.position.set(9, 8, 7);
  socket.updateMatrixWorld(true);
  const inverse =
    key === 'identity'
      ? new THREE.Matrix4()
      : anchor.matrixWorld.clone().invert().multiply(root.matrixWorld);
  const axis = (i: number) => new THREE.Vector3().setFromMatrixColumn(inverse, i);
  const unityRotation = new THREE.Matrix4().lookAt(axis(2), new THREE.Vector3(), axis(1));
  const unity = new THREE.Matrix4().compose(
    axis(3),
    new THREE.Quaternion().setFromRotationMatrix(unityRotation),
    new THREE.Vector3(
      Math.sign(inverse.determinant()) * axis(0).length(),
      axis(1).length(),
      axis(2).length(),
    ),
  );
  const anchors: Record<string, THREE.Object3D> = {};
  if (key !== 'identity') anchors[key] = anchor;
  if (key === 'mount') anchors.grip = decoy;
  root.position.set(2, 3, 4);
  alignEquipNodeToMount(root, anchors);
  closeMatrix(root.matrix, unity);
  closeMatrix(key === 'identity' ? root.matrixWorld : anchor.matrixWorld, socket.matrixWorld);
}
