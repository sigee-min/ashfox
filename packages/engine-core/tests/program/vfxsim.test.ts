import { LOOK_QUALITY_TIERS } from '../../../library/sdk/spec/look';
import { effectAtlasBytes } from '../../src/vfx/texBudget';
import assert from 'node:assert/strict';
import { auditVfx } from '../../src/vfx/audit';
import { emitVfxGlb } from '../../src/export/targets/gltf/vfx/vfxGltf';
import type { Vec3 } from '../../src/model/identity';
import { VfxInputError } from '../../src/project/vfx/contract';
import { parseVfxSource } from '../../src/project/vfx/source';
import { compileVfxRecipe } from '../../src/vfx/compile';
import {
  DEFAULT_VFX_SCALE_CURVE,
  type VfxEmitterSpec,
  type VfxEmitterShape,
  type VfxParticleShape,
  type VfxQuat,
} from '../../src/vfx/contract';
import { resolveEmitterShape } from '../../src/vfx/emitterShape';
import { curlNoise3D } from '../../src/vfx/noise';
import {
  evalScalarLifeCurve,
  particleOrientation,
  scaleStopsToTrack,
} from '../../src/vfx/particleCurves';
import { simulateVoxelBurst } from '../../src/vfx/particles';
import { rdpSimplifyVec3 } from '../../src/vfx/rdp';
import { stdVfxPalette } from '../support/vfxpalette';
import { compileShowcaseVfxRecipesCached } from '../support/showcasecache';
import { lowerBedrockParticles } from '../../src/vfx/bedrock';
import { emitVfxRuntimeSpec } from '../../src/vfx/specEmit';
import { parseGlb, readAccessor } from './blockglb';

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

// Easing preview/export GLB parity, particle orientation, shape args, and timed RDP simplification.
{
  assert.ok(
    Math.abs(
      evalScalarLifeCurve(
        [
          { t: 0, value: 0 },
          { t: 1, value: 1, easing: 'ease_in_out' },
        ],
        0.25,
      ) - 0.15625,
    ) < 1e-9,
  );
  const vfxPal =
    'duration = 1s; fps = 30; loop = once; palette { core = #fff7d6; mid = #ff8a24; edge = #b8250e; smoke = #3d2824; }';
  const elementFx = (scale: string) =>
    `ashfox 1\nvfx scale_fx { ${vfxPal} element ring : slash_arc { time = 0s..1s; radius = 4u..8u; ${scale} alpha = 1 -> 0; } }`;
  const exportedScaleAt = (glb: Uint8Array, nodeName: string, time: number): number => {
    const { doc, bin } = parseGlb(glb);
    const node = doc.nodes.findIndex((n) => n.name?.includes(nodeName));
    for (const anim of doc.animations ?? []) {
      const ch = anim.channels.find((c) => c.target.node === node && c.target.path === 'scale');
      if (!ch) continue;
      const sampler = anim.samplers[ch.sampler]!;
      const times = readAccessor(doc, bin, sampler.input);
      const values = readAccessor(doc, bin, sampler.output);
      const i = times.findIndex((t) => t >= time);
      if (i <= 0) return values[Math.max(0, i) * 3]!;
      const f = (time - times[i - 1]!) / (times[i]! - times[i - 1]!);
      return values[(i - 1) * 3]! + (values[i * 3]! - values[(i - 1) * 3]!) * f;
    }
    throw new Error(`no scale track for ${nodeName}`);
  };
  for (const easing of ['snap', 'ease_out', 'ease_in', 'ease_in_out']) {
    const compiled = compileVfxRecipe(
      parseVfxSource(elementFx(`scale = 0.1 -> 2 ${easing};`), 'scale_fx.ashfox').recipe!,
    );
    const el = compiled.elements[0]!;
    const track = scaleStopsToTrack(el, compiled.durationSeconds);
    for (let k = 1; k < 50; k += 1) {
      const time = k / 50;
      const i = track.times.findIndex((t) => t >= time);
      const f = (time - track.times[i - 1]!) / (track.times[i]! - track.times[i - 1]!);
      const played =
        track.values[(i - 1) * 3]! + (track.values[i * 3]! - track.values[(i - 1) * 3]!) * f;
      assert.ok(Math.abs(played - evalScalarLifeCurve(el.scaleCurve, time)) < 0.02);
    }
    if (easing !== 'ease_in') {
      const glb = emitVfxGlb(compiled);
      for (const u of [0.25, 0.5, 0.8]) {
        const time = el.startTime + u * (el.endTime - el.startTime);
        assert.ok(
          Math.abs(evalScalarLifeCurve(el.scaleCurve, u) - exportedScaleAt(glb, el.id, time)) <
            0.02,
        );
      }
    }
  }
  assert.deepEqual(
    compileVfxRecipe(parseVfxSource(elementFx(''), 'scale_fx.ashfox').recipe!).elements[0]!
      .scaleCurve,
    DEFAULT_VFX_SCALE_CURVE,
  );

  const rotate = (q: VfxQuat, v: Vec3): Vec3 => {
    const [x, y, z, w] = q;
    const tx = 2 * (y * v[2] - z * v[1]),
      ty = 2 * (z * v[0] - x * v[2]),
      tz = 2 * (x * v[1] - y * v[0]);
    return [
      v[0] + w * tx + (y * tz - z * ty),
      v[1] + w * ty + (z * tx - x * tz),
      v[2] + w * tz + (x * ty - y * tx),
    ];
  };
  for (const raw of [
    [0, -1, 0],
    [1, 0, 0],
    [0, 0, -1],
    [0.3, 0.8, -0.52],
    [-0.6, -0.2, 0.77],
  ] as Vec3[]) {
    const len = Math.hypot(...raw);
    const dir: Vec3 = [raw[0] / len, raw[1] / len, raw[2] / len];
    for (const spin of [0, 0.7, 2.4]) {
      const rot = rotate(particleOrientation(dir, spin).quat, [0, 1, 0]);
      assert.ok(rot.every((v, i) => Math.abs(v - dir[i]!) < 1e-6));
    }
  }
  let prevNormal: Vec3 | undefined;
  for (let i = 0; i <= 40; i += 1) {
    const a = (i / 40) * Math.PI;
    const orient = particleOrientation([Math.sin(a), Math.cos(a), 0.05], 0, prevNormal);
    if (prevNormal)
      assert.ok(
        prevNormal[0] * orient.normal[0] +
          prevNormal[1] * orient.normal[1] +
          prevNormal[2] * orient.normal[2] >
          0.9,
      );
    prevNormal = orient.normal;
  }

  const shapeFx = (shape: string) =>
    `ashfox 1\nvfx shape_fx { ${vfxPal} emitter e : voxel_burst { count = 6; shape = ${shape}; } }`;
  const params = (shape: string) =>
    parseVfxSource(shapeFx(shape), 'shape_fx.ashfox').recipe!.emitters[0]!;
  assert.deepEqual(params('arc(90deg, 4u)').shapeParams, { sweepDeg: 90, radius: 4 });
  assert.deepEqual(params('cone(30deg, 2u)').shapeParams, { angleDeg: 30, radius: 2 });
  assert.deepEqual(params('ring(6u, 3u)').shapeParams, { radius: 6, innerRadius: 3 });
  assert.deepEqual(params('box(16u, 1u, 16u)').shapeParams, { size: [16, 1, 16] });
  for (const bare of ['cone', 'sphere', 'ring', 'arc'])
    assert.deepEqual(params(bare).shapeParams, params(`${bare}()`).shapeParams);
  for (const [shape, re] of [
    ['arc(4u, 90deg)', /^4u$/],
    ['cone(2u, 30deg)', /^2u$/],
    ['ring(4u, 6u)', /^6$/],
    ['box(16u, 0u, 16u)', /^0$/],
  ] as const) {
    assert.throws(
      () => parseVfxSource(shapeFx(shape), 'shape_fx.ashfox'),
      (e: unknown) => e instanceof VfxInputError && re.test(e.detail.actual),
    );
  }
  const arc = resolveEmitterShape('arc', { sweepDeg: 90, radius: 4 });
  assert.deepEqual([arc.sweepDeg, arc.innerRadius], [90, 4 * 0.85]);
  const bedrockOf = (s: string) =>
    JSON.stringify(lowerBedrockParticles(parseVfxSource(shapeFx(s), 'shape_fx.ashfox').recipe!));
  assert.notEqual(bedrockOf('ring(6u, 3u)'), bedrockOf('ring(6u)'));
  assert.equal(bedrockOf('sphere'), bedrockOf('sphere()'));

  const times = Array.from({ length: 61 }, (_, i) => i / 60);
  const decel: Vec3[] = times.map((t) => [10 * (1 - (1 - t) * (1 - t)), 0, 0]);
  const simplified = rdpSimplifyVec3(times, decel, 0.015);
  assert.ok(simplified.times.length > 2);
  for (let i = 0; i < times.length; i += 1) {
    const j = simplified.times.findIndex((t) => t >= times[i]!);
    const a = Math.max(0, j - 1);
    const span = simplified.times[j]! - simplified.times[a]!;
    const f = span > 0 ? (times[i]! - simplified.times[a]!) / span : 0;
    const x = simplified.values[a]![0] + (simplified.values[j]![0] - simplified.values[a]![0]) * f;
    assert.ok(Math.abs(x - decel[i]![0]) <= 0.015 + 1e-9);
  }
  assert.ok(
    rdpSimplifyVec3(
      times,
      times.map((t): Vec3 => [1 - t, 1 - t, 1 - t]),
      0.01,
      'STEP',
    ).times.length > 30,
  );
}
