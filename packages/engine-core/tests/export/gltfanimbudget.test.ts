import assert from 'node:assert/strict';

import type { Quat } from '../../src/animation/contract';
import { slerpQuat } from '../../src/animation/quat';
import { dotQuat } from '../../src/animation/quatProduct';
import { ProjectExportError } from '../../src/export/contract';
import { decimateLinearSamples } from '../../src/export/targets/gltf/animation/animDecimate';
import {
  MAX_QUAT_CHORD_RADIANS,
  ROTATION_ERROR_RADIANS,
  SCALE_ERROR,
  TRANSLATION_ERROR,
} from '../../src/export/targets/gltf/animation/animationTolerance';
import { optimizeGltfAnimationSamples } from '../../src/export/targets/gltf/animation/samples';
import type { TransformChannel } from '../../src/model';
import type { TransformChannelProperty } from '../../src/model/motion';

const channel = (property: TransformChannelProperty): TransformChannel => ({
  id: `ch_${property}`,
  targetNodeId: 'bone',
  property,
  keys: [],
});

const quatAxisAngle = (axis: readonly number[], radians: number): number[] => {
  const half = radians / 2;
  const s = Math.sin(half);
  return [axis[0]! * s, axis[1]! * s, axis[2]! * s, Math.cos(half)];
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

const countTimeReads = (
  times: readonly number[],
  maxReads: number,
  featureRange?: readonly [number, number],
): {
  readonly proxied: readonly number[];
  readonly getReads: () => number;
  readonly getFeatureReadsAfterPhase1: () => number;
} => {
  let reads = 0;
  let featureReadsAfterPhase1 = 0;
  const phase1Budget = 16 * times.length;
  const proxied = new Proxy(times, {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && /^\d+$/.test(prop)) {
        reads += 1;
        assert.ok(
          reads <= maxReads,
          `decimation time-read budget exceeded: ${reads} > ${maxReads}`,
        );
        if (featureRange && reads > phase1Budget) {
          const idx = Number(prop);
          if (idx >= featureRange[0] && idx <= featureRange[1]) featureReadsAfterPhase1 += 1;
        }
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  return {
    proxied,
    getReads: () => reads,
    getFeatureReadsAfterPhase1: () => featureReadsAfterPhase1,
  };
};

const maxReconstructionErrorFromArrays = (
  property: TransformChannelProperty,
  times: readonly number[],
  values: readonly number[],
  keptTimes: ArrayLike<number>,
  keptValues: ArrayLike<number>,
  size: number,
): number => {
  let worst = 0;
  let seg = 0;
  for (let i = 0; i < times.length; i += 1) {
    const time = times[i]!;
    while (seg + 1 < keptTimes.length - 1 && keptTimes[seg + 1]! < time) seg += 1;
    const t0 = keptTimes[seg]!;
    const t1 = keptTimes[seg + 1]!;
    const alpha = t1 > t0 ? Math.min(1, Math.max(0, (time - t0) / (t1 - t0))) : 0;
    const left = Array.from({ length: size }, (_, k) => keptValues[seg * size + k]!);
    const right = Array.from({ length: size }, (_, k) => keptValues[(seg + 1) * size + k]!);
    const predicted = interpolateSample(property, left, right, alpha);
    worst = Math.max(worst, sampleDistance(property, at(values, size, i), predicted));
  }
  return worst;
};

const maxReconstructionError = (
  property: TransformChannelProperty,
  times: readonly number[],
  values: readonly number[],
  keptIndices: readonly number[],
  size: number,
): number =>
  maxReconstructionErrorFromArrays(
    property,
    times,
    values,
    keptIndices.map((idx) => Math.fround(times[idx]!)),
    keptIndices.flatMap((idx) => at(values, size, idx)),
    size,
  );

const assertStrictlyIncreasingF32 = (times: readonly number[], label: string): void => {
  for (let i = 0; i + 1 < times.length; i += 1) {
    const a = Math.fround(times[i]!);
    const b = Math.fround(times[i + 1]!);
    assert.ok(a < b, `${label}: non-increasing Float32 timestamps at ${i}: ${a} >= ${b}`);
  }
};

// 1. Bounded O(K) work on alternating zigzag adversarial inputs (2,048 and 8,192 keys)
// across position, scale, and rotation (deterministic read-count assertions).
for (const count of [2048, 8192]) {
  const times = Array.from({ length: count }, (_, i) => i * 0.25);

  for (const property of ['position', 'scale', 'rotation'] as const) {
    const componentCount = property === 'rotation' ? 4 : 3;
    const values: number[] = [];
    for (let i = 0; i < count; i += 1) {
      if (property === 'rotation') {
        const q = quatAxisAngle([0, 1, 0], i % 2 === 0 ? 0 : 0.4);
        values.push(q[0]!, q[1]!, q[2]!, q[3]!);
      } else {
        values.push(i % 2 === 0 ? -2 : 2, 1, 3);
      }
    }
    const maxReads = 25 * count;
    const { proxied, getReads } = countTimeReads(times, maxReads);
    const retained = decimateLinearSamples(property, {
      times: proxied,
      values,
      componentCount,
    });
    assert.equal(retained.length, count, `${property} ${count}-key zigzag keeps all keys`);
    assert.ok(getReads() > 15 * count, `${property} ${count}-key zigzag must exhaust Phase 1`);
    assert.ok(getReads() <= maxReads, `${property} ${count}-key zigzag exceeded O(K) reads`);
  }
}

// 2. Bounded O(K log K) worst-case work when Phase 2 executes exponential + binary search
// across long valid spans punctuated by corners.
for (const count of [2048, 8192]) {
  const times = Array.from({ length: count }, (_, i) => i * 0.1);
  const values: number[] = [];
  const zigzagEnd = 256;
  for (let i = 0; i < count; i += 1) {
    if (i < zigzagEnd) {
      values.push(i % 2 === 0 ? -2 : 2, 0, 0);
    } else {
      const local = i - zigzagEnd;
      const block = Math.floor(local / 64);
      const frac = (local % 64) / 64;
      const x = block % 2 === 0 ? frac : 1 - frac;
      values.push(x, block * 0.1, 1);
    }
  }
  const maxReads = 60 * count * Math.ceil(Math.log2(count));
  const { proxied, getReads } = countTimeReads(times, maxReads);
  const retained = decimateLinearSamples('position', {
    times: proxied,
    values,
    componentCount: 3,
  });
  assert.ok(retained.length < count / 2, `${count}-key hybrid ramp must compress`);
  assert.ok(getReads() <= maxReads, `${count}-key hybrid ramp exceeded O(K log K) reads`);
  assert.ok(
    maxReconstructionError('position', times, values, retained, 3) <= TRANSLATION_ERROR + 1e-12,
    `${count}-key hybrid ramp must satisfy exact tolerance`,
  );
}

// 3. Piecewise-linear ramp corners compress cleanly under Phase 1 AND Phase 2 fallback.
{
  const rampEnd = 4096;
  const count = 8193;
  const times = Array.from({ length: count }, (_, i) => i * 0.0625);
  const values: number[] = [];
  for (let i = 0; i < count; i += 1) {
    if (i <= rampEnd) {
      values.push(1 + i / 2048, 1 + Math.abs(i - 2048) / 2048, 2 - i / 4096);
    } else {
      values.push(i % 2 === 0 ? 1 : 4, 2, 1);
    }
  }
  const tracked = countTimeReads(times, count * 60, [1, rampEnd - 1]);
  const retained = decimateLinearSamples('scale', {
    times: tracked.proxied,
    values,
    componentCount: 3,
  });
  assert.ok(
    tracked.getFeatureReadsAfterPhase1() > 0,
    'ramp corners must be processed by Phase 2 fallback (after Phase 1 budget exhaustion)',
  );
  assert.deepEqual(
    retained.filter((idx) => idx <= rampEnd),
    [0, 2048, 4096],
    'fallback ramp must retain only the minimal 3 corner keys',
  );
}

// 4. Multi-turn rotation (720 deg) processed by Phase 2 fallback preserves MAX_QUAT_CHORD_RADIANS
// and hemisphere continuity (right-hand zigzag exhausts Phase 1 LIFO stack first).
{
  const sweepKeys = 449;
  const zigzagKeys = 1600;
  const total = sweepKeys + zigzagKeys;
  const times = Array.from({ length: total }, (_, i) => i * 0.05);
  const values: number[] = [];
  for (let j = 0; j < sweepKeys; j += 1) {
    const q = quatAxisAngle([0, 1, 0], (4 * Math.PI * j) / (sweepKeys - 1));
    const sign = j % 2 === 1 ? -1 : 1;
    values.push(q[0]! * sign, q[1]! * sign, q[2]! * sign, q[3]! * sign);
  }
  for (let i = 0; i < zigzagKeys; i += 1) {
    const q = quatAxisAngle([1, 0, 0], i % 2 === 0 ? 0 : 0.45);
    const sign = i % 2 === 1 ? -1 : 1;
    values.push(q[0]! * sign, q[1]! * sign, q[2]! * sign, q[3]! * sign);
  }
  const tracked = countTimeReads(times, total * 80, [1, sweepKeys - 2]);
  const retainedIndices = decimateLinearSamples('rotation', {
    times: tracked.proxied,
    values,
    componentCount: 4,
  });
  assert.ok(
    tracked.getFeatureReadsAfterPhase1() > 0,
    '720-deg sweep must be processed by Phase 2 fallback (after Phase 1 budget exhaustion)',
  );
  const optimized = optimizeGltfAnimationSamples(channel('rotation'), {
    times,
    values,
    componentCount: 4,
    interpolation: 'LINEAR',
  });
  const again = optimizeGltfAnimationSamples(channel('rotation'), {
    times,
    values,
    componentCount: 4,
    interpolation: 'LINEAR',
  });
  assert.deepEqual(optimized, again, 'fallback multi-turn rotation must be deterministic');
  assert.ok(
    retainedIndices.filter((idx) => idx < sweepKeys).length < sweepKeys / 4,
    '720-deg sweep under fallback must compress',
  );
  for (let i = 0; i + 1 < optimized.times.length; i += 1) {
    const left = at(optimized.values, 4, i);
    const right = at(optimized.values, 4, i + 1);
    const dot =
      left[0]! * right[0]! + left[1]! * right[1]! + left[2]! * right[2]! + left[3]! * right[3]!;
    assert.ok(dot >= 0, `hemisphere break at retained index ${i}: dot=${dot}`);
    if (optimized.times[i + 1]! <= times[sweepKeys - 1]!) {
      assert.ok(
        quatAngle(left, right) <= MAX_QUAT_CHORD_RADIANS + 1e-9,
        `chord exceeded MAX_QUAT_CHORD_RADIANS at retained index ${i}`,
      );
    }
  }
  assert.ok(
    maxReconstructionError('rotation', times, values, retainedIndices, 4) <=
      ROTATION_ERROR_RADIANS + 1e-9,
    'fallback multi-turn rotation must reconstruct within ROTATION_ERROR_RADIANS',
  );
}

const appendZigzag = (
  times: number[],
  values: number[],
  startT: number,
  step: number,
  count: number,
  scale = 1,
): void => {
  for (let i = 0; i < count; i += 1) {
    times.push(startT + i * step);
    values.push((i % 2 === 0 ? -2 : 2) * scale, 0, 0);
  }
};

// 4b. Dense Float32 bucket regression: bounded O(K log K) timestamp reads, no O(N^2) rescan,
// and fail-closed diagnostics when no valid Float32-monotonic path exists.
const isFloat32DecimationError = (err: unknown): boolean =>
  err instanceof ProjectExportError &&
  err.findings.some(
    (finding) => finding.code === 'format.unsupported_data' && finding.severity === 'error',
  );

for (const denseCount of [2048, 4096]) {
  const times = Array.from({ length: denseCount }, (_, i) => 512 + (i * 0.00002) / denseCount);
  const values = times.flatMap((_, i) => [Math.floor(i / 3) % 2, 0, 0]);
  const tracked = countTimeReads(times, denseCount * 40);
  assert.throws(
    () =>
      decimateLinearSamples('position', {
        times: tracked.proxied,
        values,
        componentCount: 3,
      }),
    isFloat32DecimationError,
    `dense-all-${denseCount} must fail closed instead of emitting duplicate Float32 endpoints`,
  );

  const embTimes: number[] = [];
  const embValues: number[] = [];
  appendZigzag(embTimes, embValues, 0, 0.25, 256);
  for (let i = 0; i < denseCount; i += 1) {
    embTimes.push(512 + (i * 0.00002) / denseCount);
    embValues.push(Math.floor(i / 3) % 2, 0, 0);
  }
  appendZigzag(embTimes, embValues, 518, 0.25, 256);
  const embTracked = countTimeReads(embTimes, embTimes.length * 60);
  assert.throws(
    () =>
      decimateLinearSamples('position', {
        times: embTracked.proxied,
        values: embValues,
        componentCount: 3,
      }),
    isFloat32DecimationError,
    `dense-bucket-${denseCount} must fail closed instead of emitting an invalid edge`,
  );

  // Late-spike dense bucket: forces full-bucket scan on every failed segment check.
  const lateSpikeValues = [...embValues];
  const spikeBase = (256 + denseCount - 1) * 3;
  for (let i = 256; i < 256 + denseCount - 1; i += 1) {
    lateSpikeValues[i * 3] = 0;
  }
  lateSpikeValues[spikeBase] = 1;
  const lateTracked = countTimeReads(embTimes, embTimes.length * 60);
  assert.throws(
    () =>
      decimateLinearSamples('position', {
        times: lateTracked.proxied,
        values: lateSpikeValues,
        componentCount: 3,
      }),
    isFloat32DecimationError,
    `dense-bucket-late-spike-${denseCount} must fail closed instead of emitting an invalid edge`,
  );
}
