import { LOOK_QUALITY_TIERS } from '../../../library/sdk/spec/look';
import { effectAtlasBytes } from '../../src/vfx/texBudget';
import assert from 'node:assert/strict';
import { auditVfx } from '../../src/vfx/audit';
import { compileVfxRecipe } from '../../src/vfx/compile';
import {
  type VfxEmitterSpec,
  type VfxEmitterShape,
  type VfxParticleShape,
} from '../../src/vfx/contract';
import { curlNoise3D } from '../../src/vfx/noise';
import { simulateVoxelBurst } from '../../src/vfx/particles';
import { stdVfxPalette } from '../support/vfxpalette';
import { compileShowcaseVfxRecipesCached } from '../support/showcasecache';
import { lowerBedrockParticles } from '../../src/vfx/bedrock';
import { emitVfxRuntimeSpec } from '../../src/vfx/specEmit';

// 1. Seeded determinism & divergence-free 3D Curl-Noise check.
const curlA = curlNoise3D(1.2, 2.5, -0.7, 42);
const curlB = curlNoise3D(1.2, 2.5, -0.7, 42);
assert.deepEqual(curlA, curlB);
const eps = 1e-4;
const dCx =
  (curlNoise3D(1.2 + eps, 2.5, -0.7, 42)[0] - curlNoise3D(1.2 - eps, 2.5, -0.7, 42)[0]) / (2 * eps);
const dCy =
  (curlNoise3D(1.2, 2.5 + eps, -0.7, 42)[1] - curlNoise3D(1.2, 2.5 - eps, -0.7, 42)[1]) / (2 * eps);
const dCz =
  (curlNoise3D(1.2, 2.5, -0.7 + eps, 42)[2] - curlNoise3D(1.2, 2.5, -0.7 - eps, 42)[2]) / (2 * eps);
assert.ok(
  Math.abs(dCx + dCy + dCz) < 0.05,
  `curl field should be nearly divergence-free, got ${dCx + dCy + dCz}`,
);

// 2. Particle simulation determinism, curl + vortex + ground bounce, hidden outside its life.
const bounceSpec = {
  id: 'bounce_test',
  startTime: 0.1,
  endTime: 0.9,
  seed: 777,
  count: 16,
  shape: 'cone' as const,
  shapeParams: { angleDeg: 35, radius: 1.5, offset: [0, 3, 0] as const },
  particle: 'voxel_cube' as const,
  speedMin: 8,
  speedMax: 14,
  lifeMin: 0.4,
  lifeMax: 0.7,
  gravity: -40,
  drag: 0.6,
  turbulence: { mode: 'curl' as const, freq: 0.5, amp: 12 },
  vortex: { axis: [0, 1, 0] as const, center: [0, 0, 0] as const, strength: 15, radialPull: 1.5 },
  ground: { y: 0, bounce: 0.55, friction: 0.7 },
  sizeOverLife: [
    { t: 0, value: 1.1 },
    { t: 0.6, value: 0.8 },
    { t: 1, value: 0.2 },
  ],
  colorOverLife: ['core', 'mid', 'edge'] as const,
  velocityStretch: 1.2,
  spinSpeedDeg: 180,
};

const ONCE_1S = { durationSeconds: 1.0, loop: 'once' } as const;
const burst1 = simulateVoxelBurst(bounceSpec, stdVfxPalette('EmberSolar'), ONCE_1S);
const burst2 = simulateVoxelBurst(bounceSpec, stdVfxPalette('EmberSolar'), ONCE_1S);
const burstAlt = simulateVoxelBurst(
  { ...bounceSpec, seed: 778 },
  stdVfxPalette('EmberSolar'),
  ONCE_1S,
);
assert.deepEqual(burst1, burst2);
assert.notDeepEqual(burst1.tracks[0]!.position, burstAlt.tracks[0]!.position);
assert.equal(burst1.drawCalls, 1);
assert.equal(burst1.particleCount, 16);

let sawGroundRebound = false;
for (const tr of burst1.tracks) {
  assert.equal(tr.scale.interpolation, 'LINEAR');
  if (tr.birthTime > 1e-3) {
    assert.deepEqual(tr.scale.values[0], [0, 0, 0], 'pre-birth scale must be (0,0,0)');
  }
  const lastScale = tr.scale.values[tr.scale.values.length - 1];
  assert.deepEqual(lastScale, [0, 0, 0], 'post-death and clip-end scale must be (0,0,0)');
  assert.ok(
    tr.position.times.length < 70,
    `RDP should compress 120Hz track, got ${tr.position.times.length}`,
  );
  for (let i = 1; i < tr.position.values.length - 1; i += 1) {
    const yPrev = tr.position.values[i - 1]![1];
    const yCur = tr.position.values[i]![1];
    const yNext = tr.position.values[i + 1]![1];
    assert.ok(yCur >= -1e-4, `particle must stay on/above ground y=0, got ${yCur}`);
    if (yPrev > 0.05 && yCur <= 0.15 && yNext > yCur) sawGroundRebound = true;
  }
}
assert.ok(sawGroundRebound, 'at least one particle should bounce upward off ground plane');

// 3. All 4 particle shapes and 6 emitter shapes compile cleanly.
const particleShapes: readonly VfxParticleShape[] = ['voxel_cube', 'shard', 'puff', 'cross_card'];
const emitterShapes: readonly VfxEmitterShape[] = ['point', 'cone', 'sphere', 'ring', 'box', 'arc'];
for (let i = 0; i < emitterShapes.length; i += 1) {
  const b = simulateVoxelBurst(
    {
      ...bounceSpec,
      shape: emitterShapes[i]!,
      particle: particleShapes[i % particleShapes.length]!,
      count: 6,
    },
    stdVfxPalette('StormCyan'),
    ONCE_1S,
  );
  assert.equal(b.particleCount, 6);
  assert.equal(b.particleShape, particleShapes[i % particleShapes.length]);
  assert.equal(b.tracks.length, 6);
  assert.equal(b.drawCalls, 1);
}

// 4. All showcase presets pass VFX quality audit & runtime hard gates.
const SHOWCASE_VFX = compileShowcaseVfxRecipesCached();
for (const [name, recipe] of Object.entries(SHOWCASE_VFX)) {
  const compiled = compileVfxRecipe(recipe);
  const compiledAgain = compileVfxRecipe(recipe);
  assert.deepEqual(compiled, compiledAgain, `${name} compile must be deterministic`);

  for (const tier of Object.values(LOOK_QUALITY_TIERS)) {
    assert.ok(compiled.stats.drawCalls <= tier.ambientDrawCallsMax);
    assert.ok(compiled.stats.particleCount <= tier.ambientParticlesMax);
    assert.ok(compiled.stats.textureBytes <= effectAtlasBytes(tier));
    assert.deepEqual(auditVfx(compiled, tier).hardGateFailures, []);
  }
  assert.equal(
    compiled.stats.triangles,
    compiled.elements.reduce((n, el) => n + el.mesh.triangleCount, 0) +
      2 * compiled.stats.particleCount,
  );
  const report = auditVfx(compiled);
  assert.equal(report.passed, true, `${name} audit failed: ${JSON.stringify(report)}`);
  assert.equal(report.hardGateFailures.length, 0);

  const spec = emitVfxRuntimeSpec(compiled);
  assert.equal(spec.name, name);
  const bedrock = lowerBedrockParticles(recipe).particles;
  assert.equal(bedrock.length, recipe.emitters.length);
}

// 5. Count force evaluations to detect any integration beyond the endpoint bracket.
{
  let steps = 0;
  const spec: VfxEmitterSpec = {
    id: 'clip_boundary',
    startTime: 0.25,
    endTime: 0.25,
    seed: 777,
    count: 1,
    shape: 'point',
    particle: 'voxel_cube',
    speedMin: 0,
    speedMax: 0,
    lifeMin: 8,
    lifeMax: 8,
    get gravity() {
      steps += 1;
      return -120;
    },
    drag: 0,
    sizeOverLife: [
      { t: 0, value: 1 },
      { t: 1, value: 0.2 },
    ],
    colorOverLife: ['core', 'mid', 'edge'],
  };
  const palette = stdVfxPalette('EmberSolar');
  // At 120 Hz these boundaries fall exactly on step 15 and one quarter past step 26.
  for (const [durationSeconds, expectedSteps, endY] of [
    [0.375, 15, -1],
    [0.46875, 27, -2.98125],
  ] as const) {
    steps = 0;
    const burst = simulateVoxelBurst(spec, palette, { durationSeconds, loop: 'once' });
    const track = burst.tracks[0]!;
    assert.equal(steps, expectedSteps, 'kinematics should stop at the clip interpolation bracket');
    assert.equal(track.deathTime, 8.25);
    assert.equal(track.position.times.at(-1), durationSeconds);
    assert.ok(Math.abs(track.position.values.at(-1)![1] - endY) < 1e-12);
    assert.deepEqual(track.scale.values.at(-1), [0, 0, 0]);
    const endSize = 1 - (0.8 * (durationSeconds - spec.startTime)) / spec.lifeMax;
    assert.equal(track.scale.times.at(-2), durationSeconds - 1e-3);
    assert.ok(Math.abs(track.scale.values.at(-2)![0] - endSize) < 1e-12);
  }
  steps = 0;
  const invisible = simulateVoxelBurst(spec, palette, { durationSeconds: 0.25, loop: 'once' });
  assert.equal(steps, 0, 'a birth at the clip end has no visible span');
  assert.equal(invisible.tracks[0]!.deathTime, 8.25);

  const loop = simulateVoxelBurst(
    { ...spec, startTime: 0.75, endTime: 0.75, lifeMin: 0.5, lifeMax: 0.5 },
    palette,
    { durationSeconds: 1, loop: 'loop' },
  );
  const track = loop.tracks[0]!;
  assert.equal(track.deathTime, 1.25);
  assert.deepEqual(track.position.values[0], track.position.values.at(-1));
  assert.deepEqual(track.scale.values[0], track.scale.values.at(-1));
  assert.ok(Math.abs(track.scale.values[0]![0] - 0.6) < 1e-12);
}
