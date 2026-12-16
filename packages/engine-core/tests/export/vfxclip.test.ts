import assert from 'node:assert/strict';
import { emitVfxGlb } from '../../src/export/targets/gltf/vfx/vfxGltf';

import { clipTrackToClipStart } from '../../src/export/targets/gltf/vfx/clipStart';
import { compileVfxRecipe } from '../../src/vfx/compile';
import { vfxClipSpans, vfxParticleLifeAt } from '../../src/vfx/particleLife';
import { VFX_UNIT_SCALE, type VfxEmitterSpec, type VfxRecipe } from '../../src/vfx/contract';
import { compileShowcaseVfxRecipesCached } from '../support/showcasecache';

// A looping clip wraps lives that run past its end back to t = 0 (`vfxClipSpans`). The GLB
// must keep every sampler input >= 0 (glTF ACCESSOR_ANIMATION_INPUT_NEGATIVE) while showing
// the pose the preview evaluator shows at t = 0.

const near = (a: number, b: number, what: string): void =>
  assert.ok(Math.abs(a - b) < 1e-5, `${what}: ${a} vs ${b}`);

// 1. Clipping keeps the sampled value at 0 for every interpolation.
{
  const lin = clipTrackToClipStart([-1, 1, 2], [0, 0, 0, 4, 2, 0, 8, 8, 8], 3, 'LINEAR', false);
  assert.deepEqual(lin, { times: [0, 1, 2], values: [2, 1, 0, 4, 2, 0, 8, 8, 8] });
  const step = clipTrackToClipStart([-2, -1, 0.5], [1, 1, 1, 0, 0, 0, 1, 1, 1], 3, 'STEP', false);
  assert.deepEqual(step, { times: [0, 0.5], values: [0, 0, 0, 1, 1, 1] });
  const gone = clipTrackToClipStart([-3, -1], [1, 1, 1, 5, 5, 5], 3, 'LINEAR', false);
  assert.deepEqual(gone, { times: [0], values: [5, 5, 5] });
  const exact = clipTrackToClipStart([-1, 0, 1], [9, 9, 9, 3, 3, 3, 1, 1, 1], 3, 'LINEAR', false);
  assert.deepEqual(exact, { times: [0, 1], values: [3, 3, 3, 1, 1, 1] });
  const half = Math.SQRT1_2;
  const rot = clipTrackToClipStart([-1, 1], [0, 0, 0, 1, 0, half, 0, half], 4, 'LINEAR', false);
  assert.deepEqual(rot.times, [0, 1]);
  const slerped = clipTrackToClipStart([-1, 1], [0, 0, 0, 1, 0, 1, 0, 0], 4, 'LINEAR', true);
  // Halfway along a 180 degree turn about Y is a 90 degree turn, not a normalized lerp blend.
  near(slerped.values[1]!, half, 'slerp y');
  near(slerped.values[3]!, half, 'slerp w');
  const kept = [0.2, 1];
  assert.equal(clipTrackToClipStart(kept, [1, 1, 1, 2, 2, 2], 3, 'STEP', false).times, kept);
}

// 1b. A life sub-interval that starts past the loop seam wraps whole, not from t = 0.
{
  const loop = { durationSeconds: 1, loop: 'loop' } as const;
  const late = vfxClipSpans(1.2, 1.4, loop);
  assert.equal(late.length, 1);
  near(late[0]![0], 0.2, 'late stage wraps from 0.2');
  near(late[0]![1], 0.4, 'late stage wraps to 0.4');
  const seam = vfxClipSpans(0.8, 1.3, loop);
  assert.equal(seam.length, 2);
  near(seam[0]![0], 0, 'seam span wraps from 0');
  near(seam[0]![1], 0.3, 'seam span wraps to 0.3');
}

// 2. A wrapping loop exports non-negative sampler inputs and the evaluator's t = 0 pose.
const base = Object.values(compileShowcaseVfxRecipesCached()).find((r) => r.emitters.length > 0)!;
const emitter: VfxEmitterSpec = {
  ...base.emitters[0]!,
  startTime: 0.3,
  endTime: 1,
  lifeMin: 0.5,
  lifeMax: 0.9,
  speedMin: 12,
  speedMax: 20,
  count: 32,
};
const recipe: VfxRecipe = { ...base, loop: 'loop', durationSeconds: 1, emitters: [emitter] };
const compiled = compileVfxRecipe(recipe);
const burst = compiled.particleBursts[0]!;
const clip = { durationSeconds: recipe.durationSeconds, loop: recipe.loop };
const early = burst.tracks.filter((t) => vfxParticleLifeAt(t, 0, clip) !== undefined);
assert.ok(early.length > 0, 'the fixture wraps particle lives over the loop seam');

const glb = emitVfxGlb(compiled);
const view = new DataView(glb.buffer, glb.byteOffset, glb.byteLength);
const jsonLength = view.getUint32(12, true);
const gltf = JSON.parse(new TextDecoder().decode(glb.subarray(20, 20 + jsonLength)));
const binStart = 20 + jsonLength + 8;
const floats = (index: number): number[] => {
  const acc = gltf.accessors[index];
  const bv = gltf.bufferViews[acc.bufferView];
  const width = { SCALAR: 1, VEC3: 3, VEC4: 4 }[acc.type as 'SCALAR' | 'VEC3' | 'VEC4'];
  const start = binStart + (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0);
  const stride = bv.byteStride ?? width * 4;
  const out: number[] = [];
  for (let i = 0; i < acc.count; i += 1) {
    for (let c = 0; c < width; c += 1) out.push(view.getFloat32(start + i * stride + c * 4, true));
  }
  return out;
};

const anim = gltf.animations[0];
for (const sampler of anim.samplers) {
  assert.ok(gltf.accessors[sampler.input].min[0] >= 0, 'sampler input is never negative');
  assert.ok(floats(sampler.input).every((t: number) => t >= 0));
}

/** Evaluator-side LINEAR sample of a baked position track (render-core `sampleVec3Track`). */
const evalPos = (times: readonly number[], values: readonly (readonly number[])[], t: number) => {
  if (t <= times[0]!) return values[0]!;
  for (let i = 0; i < times.length - 1; i += 1) {
    if (t > times[i + 1]!) continue;
    const u = (t - times[i]!) / (times[i + 1]! - times[i]!);
    return values[i]!.map((v, c) => v + (values[i + 1]![c]! - v) * u);
  }
  return values[values.length - 1]!;
};

const effect = gltf.materials.find((m: { name: string }) => m.name === 'vfx_burst_' + burst.id)
  .extras.ashfoxEffect;
const data: number[] = effect.pixels;
assert.equal(data[0], clip.durationSeconds);
assert.equal(data[1], clip.durationSeconds);
assert.equal(data[3], VFX_UNIT_SCALE);
assert.equal(data[2], burst.paletteColors.length);
assert.equal(gltf.skins, undefined);
for (const track of early) {
  const offset = 8 + 4 * data[2]! + track.particleIndex * 8;
  const [start, scale, stop, birthTime, deathTime] = data.slice(offset, offset + 5) as [
    number,
    number,
    number,
    number,
    number,
  ];
  const unpack = (a: number, b: number) => {
    const frames = Array.from({ length: b - a }, (_, i) =>
      data.slice((a + i) * 4, (a + i + 1) * 4),
    );
    return {
      times: frames.map((f) => f[3]!),
      values: frames.map((f) => f.slice(0, 3)),
      interpolation: 'LINEAR',
    };
  };
  const position = unpack(start, scale);
  assert.deepEqual(position, track.position);
  assert.deepEqual(unpack(scale, stop), track.scale);
  assert.equal(birthTime, track.birthTime);
  assert.equal(deathTime, track.deathTime);
  for (const t of [0, 0.0001, 0.45, 0.9999, 1]) {
    const expected = evalPos(track.position.times, track.position.values, t);
    const actual = evalPos(position.times, position.values, t);
    expected.forEach((v, i) =>
      near(actual[i]! * data[3]!, v * VFX_UNIT_SCALE, 'particle position'),
    );
    assert.equal(
      vfxParticleLifeAt({ birthTime, deathTime }, t, clip),
      vfxParticleLifeAt(track, t, clip),
    );
  }
}
