import assert from 'node:assert/strict';
import type { Vec3 } from '../../src/model/identity';
import { VfxInputError } from '../../src/project/vfx/contract';
import { parseVfxSource } from '../../src/project/vfx/source';
import { lowerBedrockParticles } from '../../src/vfx/bedrock';
import { compileVfxRecipe } from '../../src/vfx/compile';
import { DEFAULT_VFX_SCALE_CURVE, type VfxQuat } from '../../src/vfx/contract';
import { resolveEmitterShape } from '../../src/vfx/emitterShape';
import {
  evalScalarLifeCurve,
  particleOrientation,
  scaleStopsToTrack,
} from '../../src/vfx/particleCurves';
import { rdpSimplifyVec3 } from '../../src/vfx/rdp';

const rotate = (q: VfxQuat, v: Vec3): Vec3 => {
  const [x, y, z, w] = q;
  const tx = 2 * (y * v[2] - z * v[1]);
  const ty = 2 * (z * v[0] - x * v[2]);
  const tz = 2 * (x * v[1] - y * v[0]);
  return [
    v[0] + w * tx + (y * tz - z * ty),
    v[1] + w * ty + (z * tx - x * tz),
    v[2] + w * tz + (x * ty - y * tx),
  ];
};
const near = (a: Vec3, b: Vec3, tol = 1e-6): boolean =>
  Math.abs(a[0] - b[0]) < tol && Math.abs(a[1] - b[1]) < tol && Math.abs(a[2] - b[2]) < tol;

// R7-5: the orientation is a proper rotation taking mesh +Y onto the velocity.
const dirs: Vec3[] = [
  [0, -1, 0],
  [1, 0, 0],
  [0, 0, -1],
  [0.3, 0.8, -0.52],
  [-0.6, -0.2, 0.77],
];
for (const raw of dirs) {
  const len = Math.hypot(...raw);
  const dir: Vec3 = [raw[0] / len, raw[1] / len, raw[2] / len];
  for (const spin of [0, 0.7, 2.4]) {
    const { quat } = particleOrientation(dir, spin);
    assert.ok(near(rotate(quat, [0, 1, 0]), dir), `+Y -> ${dir} (spin ${spin})`);
  }
}
// Roll is parallel-transported: a slowly turning heading never flips its frame normal.
let prevNormal: Vec3 | undefined;
for (let i = 0; i <= 40; i += 1) {
  const a = (i / 40) * Math.PI;
  const orient = particleOrientation([Math.sin(a), Math.cos(a), 0.05], 0, prevNormal);
  if (prevNormal) {
    const dot =
      prevNormal[0] * orient.normal[0] +
      prevNormal[1] * orient.normal[1] +
      prevNormal[2] * orient.normal[2];
    assert.ok(dot > 0.9, `roll continuous at step ${i}: ${dot}`);
  }
  prevNormal = orient.normal;
}

// R7-6: shape arguments follow the documented order, units guard the slots,
// and bare and call forms share one default authority.
const fx = (shape: string): string => `ashfox 1
vfx shape_fx {
  duration = 1s; fps = 30; loop = once;
  palette { core = #fff7d6; mid = #ff8a24; edge = #b8250e; smoke = #3d2824; }
  emitter e : voxel_burst { count = 6; shape = ${shape}; }
}`;
const params = (shape: string) => parseVfxSource(fx(shape), 'shape_fx.ashfox').recipe!.emitters[0]!;
assert.deepEqual(params('arc(90deg, 4u)').shapeParams, { sweepDeg: 90, radius: 4 });
assert.deepEqual(params('cone(30deg, 2u)').shapeParams, { angleDeg: 30, radius: 2 });
assert.deepEqual(params('ring(6u, 3u)').shapeParams, { radius: 6, innerRadius: 3 });
assert.deepEqual(params('box(16u, 1u, 16u)').shapeParams, { size: [16, 1, 16] });
for (const bare of ['cone', 'sphere', 'ring', 'arc']) {
  assert.deepEqual(params(bare).shapeParams, params(`${bare}()`).shapeParams, bare);
}
const shapeRejects = (shape: string, actual: RegExp): void => {
  assert.throws(
    () => parseVfxSource(fx(shape), 'shape_fx.ashfox'),
    (err: unknown) => err instanceof VfxInputError && actual.test(err.detail.actual),
    `${shape} must be rejected`,
  );
};
shapeRejects('arc(4u, 90deg)', /^4u$/);
shapeRejects('cone(2u, 30deg)', /^2u$/);
shapeRejects('ring(4u, 6u)', /^6$/);
shapeRejects('box(16u, 0u, 16u)', /^0$/);
const arc = resolveEmitterShape('arc', { sweepDeg: 90, radius: 4 });
assert.equal(arc.sweepDeg, 90);
assert.equal(arc.innerRadius, 4 * 0.85);
const bedrockOf = (shape: string): string =>
  JSON.stringify(lowerBedrockParticles(parseVfxSource(fx(shape), 'shape_fx.ashfox').recipe!));
assert.notEqual(bedrockOf('ring(6u, 3u)'), bedrockOf('ring(6u)'), 'Bedrock lowers ring inner');
assert.equal(bedrockOf('sphere'), bedrockOf('sphere()'), 'bare and call forms lower the same');

// R7-7: the GLB scale track follows the eased evaluator within tolerance,
// and an unauthored scale uses the one shared default curve.
const elementFx = (scale: string): string => `ashfox 1
vfx scale_fx {
  duration = 1s; fps = 30; loop = once;
  palette { core = #fff7d6; mid = #ff8a24; edge = #b8250e; smoke = #3d2824; }
  element ring : slash_arc { time = 0s..1s; radius = 4u..8u; ${scale} alpha = 1 -> 0; }
}`;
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
    const expected = evalScalarLifeCurve(el.scaleCurve, time);
    assert.ok(Math.abs(played - expected) < 0.02, `${easing} t=${time}: ${played} vs ${expected}`);
  }
}
const unscaled = compileVfxRecipe(parseVfxSource(elementFx(''), 'scale_fx.ashfox').recipe!);
assert.deepEqual(unscaled.elements[0]!.scaleCurve, DEFAULT_VFX_SCALE_CURVE);

// R7-8: a decelerating straight-line particle keeps interior keys, because the
// error is measured against the time lerp the runtime plays back.
const times: number[] = [];
const decel: Vec3[] = [];
for (let i = 0; i <= 60; i += 1) {
  const t = i / 60;
  times.push(t);
  decel.push([10 * (1 - (1 - t) * (1 - t)), 0, 0]);
}
const simplified = rdpSimplifyVec3(times, decel, 0.015);
assert.ok(simplified.times.length > 2, 'drag deceleration survives simplification');
for (let i = 0; i < times.length; i += 1) {
  const j = simplified.times.findIndex((t) => t >= times[i]!);
  const a = Math.max(0, j - 1);
  const span = simplified.times[j]! - simplified.times[a]!;
  const f = span > 0 ? (times[i]! - simplified.times[a]!) / span : 0;
  const x = simplified.values[a]![0] + (simplified.values[j]![0] - simplified.values[a]![0]) * f;
  assert.ok(Math.abs(x - decel[i]![0]) <= 0.015 + 1e-9, `position error at ${times[i]}`);
}
// STEP playback holds the previous key, so a shrinking size keeps its steps.
const shrink: Vec3[] = times.map((t) => [1 - t, 1 - t, 1 - t]);
const stepped = rdpSimplifyVec3(times, shrink, 0.01, 'STEP');
assert.ok(stepped.times.length > 30, `STEP scale keeps the shrink (${stepped.times.length} keys)`);

console.log('vfx motion: orientation, shape args, scale easing, timed simplification ok');
