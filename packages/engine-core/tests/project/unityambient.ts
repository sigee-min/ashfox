import assert from 'node:assert/strict';
import { generateRuntimeSdk } from '../../src';
import { evaluateKernel, type GlslValue } from '../support/glslkernel';
import { AMBIENT_PRESET_RULES } from '../../../library/sdk/spec/ambient';

const files = generateRuntimeSdk('unity@v6');
const source = (name: string) => files.find((file) => file.fileName === name)!.content;
const runtime = source('AshfoxRuntime.cs');
const feature = source('AshfoxVolumeFeature.cs');
assert.match(feature, /RecordRenderGraph/);
assert.match(feature, /desc.width \* world.VolumeScale/);
assert.match(feature, /desc.height \* world.VolumeScale/);
assert.match(runtime, /TrackReceiver\(material\)/);
assert.match(runtime, /view.grid.Sync\(this, view.eye\)/);
assert.match(runtime, /grid.maxTopY\[row \* grid.cols \+ col\]/);
assert.equal(runtime.match(/Graphics.RenderPrimitives\(/g)?.length, 1);
for (const [name, rule] of Object.entries(AMBIENT_PRESET_RULES)) {
  assert.ok(
    runtime.includes(
      'case "' +
        name +
        '": return new AmbientRule(' +
        name +
        ', ' +
        rule.motion.initSpeedY +
        'f, ' +
        rule.motion.spreadSpeed +
        'f, "' +
        rule.weather +
        '"',
    ),
  );
}
const particles = source('AshfoxParticles.shader');
const volume = source('AshfoxVolume.shader');
assert.match(particles, /SampleSceneDepth\(uv\)/);
assert.match(particles, /GetMainLight\(TransformWorldToShadowCoord/);
assert.match(particles, /AshfoxAdditional\(lightIndex/);
assert.match(particles, /float3 box = float3\(30, 20, 30\)/);
assert.doesNotMatch(volume, /inversesqrt|@HALOS@/);
assert.match(volume, /MainLightRealtimeShadow/);
const kernels = (shader: string) =>
  shader.replace(/\bfloat([234])\b/g, 'vec$1').replace(/\bfrac\(/g, 'fract(');
for (const [t, cycle] of [
  [0, 0],
  [1.5, 1],
  [3.5, 2],
] as const) {
  assert.deepEqual(evaluateKernel(kernels(particles), 'ashfoxParticlePhase', [t, 2, 0.25]), [
    cycle === 0 ? 0.25 : 0,
    cycle === 0 ? 0.5 : 0,
    cycle,
  ]);
}
const intrinsics = {
  atan: (x: GlslValue) => Math.atan(Number(x)),
  rsqrt: (x: GlslValue) => 1 / Math.sqrt(Number(x)),
  exp2: (x: GlslValue) => 2 ** Number(x),
};
for (const visible of [0, 1]) {
  assert.deepEqual(
    evaluateKernel(kernels(volume), 'ashfoxVolumeStep', [1, -1, 1, visible], intrinsics),
    [0.4 * visible, 0.6],
  );
}
const halo = (x: number, len: number) =>
  Number(
    evaluateKernel(
      kernels(volume),
      'ashfoxVolumeHaloIntegral',
      [[x, 0, 3], [0, 0, 1], len, 2],
      intrinsics,
    ),
  );
assert.equal(halo(2, 6), 0);
assert.equal(halo(0, 1), 0);
assert.ok(halo(0, 6) > 0 && Math.abs(halo(0, 3) * 2 - halo(0, 6)) < 1e-6);

const camera = kernels(source('AshfoxCamera.shader')).replaceAll('lerp(', 'mix(');
assert.match(feature, /BeforeRenderingPostProcessing/);
assert.match(feature, /renderer.EnqueuePass\(_dof\)[\s\S]*renderer.EnqueuePass\(_exposure\)/);
assert.match(
  runtime,
  /Override\(profile, "DepthOfField"\)[\s\S]*WriteMember\(dof, "active", false\)/,
);
assert.match(camera, /log2\(max\(luma/);
assert.match(camera, /exp2\(ev\)/);
assert.doesNotMatch(camera, /@TAPS@|@ashfox:camera/);
for (const [name, args, result] of [
  ['ashfoxAdaptExposure', [1, -1, 3, 2, 0.25], 0.5],
  ['ashfoxAdaptExposure', [-1, 1, 3, 2, 0.25], -0.25],
  ['ashfoxMeterWeight', [[0.5, 0.5], 1], 1],
  ['ashfoxMeterWeight', [[0, 1], 1], 0.25],
  ['ashfoxMeterWeight', [[0.25, 0.75], 0], 1],
  ['ashfoxCircleOfConfusion', [4, 2, 0.04, 2, 45000], 4.591836735],
  ['ashfoxCircleOfConfusion', [1, 2, 0.04, 2, 45000], -9.18367347],
  ['ashfoxCircleOfConfusion', [2, 2, 0.04, 2, 45000], 0],
] as const) {
  assert.ok(
    Math.abs(Number(evaluateKernel(camera, name, [...args], {}, Math.fround)) - result) <= 1e-4,
  );
  assert.equal(camera.split(name + '(').length, 3);
}
