import assert from 'node:assert/strict';
import type { Quat } from '../../src/animation/contract';
import { slerpQuat } from '../../src/animation/quat';
import { dotQuat } from '../../src/animation/quatProduct';
import {
  decimateLinearSamples,
  isRestStatic,
} from '../../src/export/targets/gltf/animation/animDecimate';
import {
  MAX_QUAT_CHORD_RADIANS,
  ROTATION_ERROR_RADIANS,
  SCALE_ERROR,
  TRANSLATION_ERROR,
} from '../../src/export/targets/gltf/animation/animationTolerance';
import { optimizeGltfAnimationSamples } from '../../src/export/targets/gltf/animation/samples';
import { GltfBinaryWriter } from '../../src/export/targets/gltf/mesh/binary';
import type { TransformChannel, TransformChannelProperty } from '../../src/model/motion';

const channel = (property: TransformChannelProperty): TransformChannel => ({
  id: `ch_${property}`,
  targetNodeId: 'bone',
  property,
  keys: [],
});

const quatAxisAngle = (axis: readonly number[], radians: number): number[] => {
  const s = Math.sin(radians / 2);
  return [axis[0]! * s, axis[1]! * s, axis[2]! * s, Math.cos(radians / 2)];
};

const at = (values: readonly number[], size: number, index: number): number[] =>
  values.slice(index * size, (index + 1) * size);

const asQuat = (v: readonly number[]): Quat => [v[0] ?? 0, v[1] ?? 0, v[2] ?? 0, v[3] ?? 1];

const quatAngle = (left: readonly number[], right: readonly number[]): number =>
  2 * Math.acos(Math.min(1, Math.abs(dotQuat(asQuat(left), asQuat(right)))));

const sampleDistance = (
  property: TransformChannelProperty,
  left: readonly number[],
  right: readonly number[],
): number =>
  property === 'rotation'
    ? quatAngle(left, right)
    : left.reduce((err, c, i) => Math.max(err, Math.abs(c - right[i]!)), 0);

const interpolateSample = (
  property: TransformChannelProperty,
  left: readonly number[],
  right: readonly number[],
  alpha: number,
): number[] =>
  property === 'rotation'
    ? [...slerpQuat(asQuat(left), asQuat(right), alpha)]
    : left.map((c, i) => c + (right[i]! - c) * alpha);

/** Max error of the decimated curve (as glTF plays it back) at every original sample time. */
const reconstructionError = (
  property: TransformChannelProperty,
  times: readonly number[],
  values: readonly number[],
  keptTimes: readonly number[],
  keptValues: readonly number[],
  size: number,
): number => {
  let worst = 0;
  times.forEach((time, index) => {
    let segment = 0;
    while (segment < keptTimes.length - 2 && keptTimes[segment + 1]! < time) segment += 1;
    const [t0, t1] = [keptTimes[segment]!, keptTimes[segment + 1]!];
    const alpha = t1 > t0 ? Math.min(1, Math.max(0, (time - t0) / (t1 - t0))) : 0;
    const left = at(keptValues, size, segment);
    const right = at(keptValues, size, segment + 1);
    const predicted = interpolateSample(property, left, right, alpha);
    worst = Math.max(worst, sampleDistance(property, at(values, size, index), predicted));
  });
  return worst;
};

// Smooth rotation curve: an eased swing of +-50 degrees about a tilted axis, 30 fps for 2 s.
const times = Array.from({ length: 61 }, (_, i) => i / 30);
const axis = [0.267, 0.802, 0.535];
const swing = times.flatMap((t) =>
  quatAxisAngle(axis, (50 * Math.PI * Math.sin(Math.PI * t)) / 180),
);
const rotation = optimizeGltfAnimationSamples(channel('rotation'), {
  times,
  values: swing,
  componentCount: 4,
  interpolation: 'LINEAR',
});
assert.ok(rotation.times.length < times.length / 2, 'smooth rotation must decimate');
assert.ok(
  reconstructionError('rotation', times, swing, rotation.times, rotation.values, 4) <=
    ROTATION_ERROR_RADIANS + 1e-9,
  'rotation reconstruction must stay within the SLERP tolerance',
);
assert.ok(
  ROTATION_ERROR_RADIANS < (0.15 * Math.PI) / 180,
  'rotation budget keeps quantization room',
);
assert.equal(rotation.times[0], 0);
assert.equal(rotation.times[rotation.times.length - 1], 2);

// Translation (meters) and scale curves stay within their LERP bounds.
for (const [property, bound, amplitude] of [
  ['position', TRANSLATION_ERROR, 0.08],
  ['scale', SCALE_ERROR, 0.25],
] as const) {
  const values = times.flatMap((t) => [
    amplitude * Math.sin(2 * Math.PI * t),
    amplitude * t * t,
    1 + amplitude * Math.cos(Math.PI * t),
  ]);
  const optimized = optimizeGltfAnimationSamples(channel(property), {
    times,
    values,
    componentCount: 3,
    interpolation: 'LINEAR',
  });
  assert.ok(optimized.times.length < times.length, `${property} must decimate`);
  const error = reconstructionError(property, times, values, optimized.times, optimized.values, 3);
  assert.ok(error <= bound + 1e-12, `${property} error ${error} exceeds ${bound}`);
}

// A full turn keeps the max-chord split, and retained neighbours share a hemisphere even
// when the input alternates quaternion signs.
const spinTimes = Array.from({ length: 33 }, (_, i) => i / 32);
const spin = spinTimes.flatMap((t, i) => {
  const q = quatAxisAngle([0, 1, 0], 2 * Math.PI * t);
  return i % 2 === 1 ? q.map((c) => -c) : q;
});
const spun = optimizeGltfAnimationSamples(channel('rotation'), {
  times: spinTimes,
  values: spin,
  componentCount: 4,
  interpolation: 'LINEAR',
});
for (let i = 0; i + 1 < spun.times.length; i += 1) {
  const left = at(spun.values, 4, i);
  const right = at(spun.values, 4, i + 1);
  assert.ok(quatAngle(left, right) <= MAX_QUAT_CHORD_RADIANS + 1e-9, 'chord split kept');
  const dot = left.reduce((sum, c, k) => sum + c * right[k]!, 0);
  assert.ok(dot >= 0, 'decimated rotation keys must share a hemisphere');
}

// Static channel detection: holds rest within tolerance, rejects real motion.
const rest = quatAxisAngle([1, 0, 0], 0.4);
const jitter = times.flatMap((t) =>
  quatAxisAngle([1, 0, 0], 0.4 + 0.5 * ROTATION_ERROR_RADIANS * Math.sin(t)),
);
const held = { times, values: jitter, componentCount: 4 as const };
assert.equal(isRestStatic('rotation', held, rest), true);
assert.equal(isRestStatic('rotation', held, quatAxisAngle([1, 0, 0], 0.41)), false);
const restScale = { times: [0, 1], values: [0, 0, 0, 0, 0, 0], componentCount: 3 as const };
assert.equal(isRestStatic('scale', restScale, [0, 0, 0]), true);
assert.equal(isRestStatic('scale', restScale, [1, 1, 1]), false, 'zero-scale variants differ');
assert.equal(isRestStatic('position', restScale, [0, 0]), false, 'mismatched rest arity');

// Endpoints are always retained, and short inputs pass through untouched.
assert.deepEqual(
  decimateLinearSamples('position', {
    times: [0, 1],
    values: [0, 0, 0, 1, 1, 1],
    componentCount: 3,
  }),
  [0, 1],
);
assert.deepEqual(
  decimateLinearSamples('position', {
    times: [0, 0.5, 1],
    values: [0, 0, 0, 0.0001, 0, 0, 0, 0, 0],
    componentCount: 3,
  }),
  [0, 2],
);

// Rotation outputs pack as normalized SHORT VEC4: 8 bytes per key.
const writer = new GltfBinaryWriter();
const accessorIndex = writer.addNormalizedShortAccessor(rotation.values, 4);
const accessor = writer.state.accessors[accessorIndex]!;
assert.equal(accessor.componentType, 5122);
assert.equal(accessor.normalized, true);
assert.equal(accessor.type, 'VEC4');
assert.equal(writer.state.bufferViews[accessor.bufferView]!.byteLength, rotation.times.length * 8);

// Determinism: identical input produces identical retained keys.
const again = optimizeGltfAnimationSamples(channel('rotation'), {
  times,
  values: swing,
  componentCount: 4,
  interpolation: 'LINEAR',
});
assert.deepEqual(again, rotation);

// Phase 1 rotation split compatibility: hoisting sin(halfTheta) must preserve division order
// on nearly tied SLERP split errors.
{
  const a = 37e-4;
  const angles = [a, a + 0.103, a + 0.203, a + 0.3];
  const tieValues = angles.flatMap((angle) => quatAxisAngle([0, 1, 0], angle));
  assert.deepEqual(
    decimateLinearSamples('rotation', {
      times: [0, 1, 2, 3],
      values: tieValues,
      componentCount: 4,
    }),
    [0, 2, 3],
    'nearly tied SLERP split must preserve Phase 1 retained indices [0, 2, 3]',
  );
}
