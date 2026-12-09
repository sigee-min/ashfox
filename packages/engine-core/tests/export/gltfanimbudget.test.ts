import assert from 'node:assert/strict';

import { parseGlbContainer, readExportAdapterInput } from '../../src';
import { adaptProjectForExport } from '../../src/export/adapter';
import {
  decimateLinearSamples,
  interpolateSample,
  MAX_QUAT_CHORD_RADIANS,
  quatAngle,
  ROTATION_ERROR_RADIANS,
  sampleDistance,
  SCALE_ERROR,
  TRANSLATION_ERROR,
} from '../../src/export/targets/gltf/animation/animDecimate';
import { optimizeGltfAnimationSamples } from '../../src/export/targets/gltf/animation/samples';
import { exportGltfResolved } from '../../src/export/targets/gltf/exporter';
import { canonicalTextureBytes } from '../../src/export/texture';
import type { AnimationClip, TransformChannel, TransformKeyframe } from '../../src/model';
import type { TransformChannelProperty } from '../../src/model/motion';
import { exportProject } from './fixture';

const validator = require('gltf-validator') as {
  validateBytes(
    data: Uint8Array,
    options?: {
      externalResourceFunction?: (uri: string) => Promise<Uint8Array>;
    },
  ): Promise<{
    issues: {
      numErrors: number;
      numWarnings: number;
      messages: readonly { code?: string }[];
    };
  }>;
};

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

const countTimeReads = (
  times: readonly number[],
  maxReads: number,
): { readonly proxied: readonly number[]; readonly getReads: () => number } => {
  let reads = 0;
  const proxied = new Proxy(times, {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && /^\d+$/.test(prop)) {
        reads += 1;
        assert.ok(
          reads <= maxReads,
          `decimation time-read budget exceeded: ${reads} > ${maxReads}`,
        );
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  return { proxied, getReads: () => reads };
};

const maxReconstructionError = (
  property: TransformChannelProperty,
  times: readonly number[],
  values: readonly number[],
  keptIndices: readonly number[],
  size: number,
): number => {
  let worst = 0;
  let seg = 0;
  for (let i = 0; i < times.length; i += 1) {
    const time = times[i]!;
    while (seg + 1 < keptIndices.length - 1 && times[keptIndices[seg + 1]!]! < time) {
      seg += 1;
    }
    const leftIdx = keptIndices[seg]!;
    const rightIdx = keptIndices[seg + 1]!;
    const t0 = times[leftIdx]!;
    const t1 = times[rightIdx]!;
    const alpha = t1 > t0 ? Math.min(1, Math.max(0, (time - t0) / (t1 - t0))) : 0;
    const predicted = interpolateSample(
      property,
      at(values, size, leftIdx),
      at(values, size, rightIdx),
      alpha,
    );
    worst = Math.max(worst, sampleDistance(property, at(values, size, i), predicted));
  }
  return worst;
};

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

// 3. 8,193-key piecewise-linear ramp compresses to minimal 3 corner keys (both Phase 1
// and Phase 2 fallback paths).
{
  const count = 8193;
  const times = Array.from({ length: count }, (_, i) => i * 0.05);
  const values: number[] = [];
  for (let i = 0; i < count; i += 1) {
    values.push(1 + i / 4096, 1 + Math.abs(i - 4096) / 4096, 2 - i / 8192);
  }
  const retained = decimateLinearSamples('scale', {
    times,
    values,
    componentCount: 3,
  });
  assert.deepEqual(retained, [0, 4096, 8192]);
}

// 4. Multi-turn rotation (>= 360 deg, here 720 deg) under Phase 2 budget fallback preserves
// MAX_QUAT_CHORD_RADIANS (<= 60 deg) and hemisphere continuity (dot >= 0).
{
  const zigzagKeys = 1600;
  const sweepKeys = 449;
  const total = zigzagKeys + sweepKeys;
  const times = Array.from({ length: total }, (_, i) => i * 0.05);
  const values: number[] = [];
  for (let i = 0; i < zigzagKeys; i += 1) {
    const q = quatAxisAngle([1, 0, 0], i % 2 === 0 ? 0 : 0.45);
    const sign = i % 2 === 1 ? -1 : 1;
    values.push(q[0]! * sign, q[1]! * sign, q[2]! * sign, q[3]! * sign);
  }
  for (let j = 0; j < sweepKeys; j += 1) {
    const frac = j / (sweepKeys - 1);
    const q = quatAxisAngle([0, 1, 0], 4 * Math.PI * frac);
    const sign = j % 2 === 1 ? -1 : 1;
    values.push(q[0]! * sign, q[1]! * sign, q[2]! * sign, q[3]! * sign);
  }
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
  assert.ok(optimized.times.length < total, '720-deg sweep under fallback must still decimate');
  for (let i = 0; i + 1 < optimized.times.length; i += 1) {
    const left = at(optimized.values, 4, i);
    const right = at(optimized.values, 4, i + 1);
    const dot =
      left[0]! * right[0]! + left[1]! * right[1]! + left[2]! * right[2]! + left[3]! * right[3]!;
    assert.ok(dot >= 0, `hemisphere break at retained index ${i}: dot=${dot}`);
    if (optimized.times[i]! >= times[zigzagKeys]!) {
      assert.ok(
        quatAngle(left, right) <= MAX_QUAT_CHORD_RADIANS + 1e-9,
        `chord exceeded MAX_QUAT_CHORD_RADIANS at retained index ${i}`,
      );
    }
  }
  const retainedIndices = decimateLinearSamples('rotation', {
    times,
    values,
    componentCount: 4,
  });
  assert.ok(
    maxReconstructionError('rotation', times, values, retainedIndices, 4) <=
      ROTATION_ERROR_RADIANS + 1e-9,
    'fallback multi-turn rotation must reconstruct within ROTATION_ERROR_RADIANS',
  );
}

// 5. Valid 2,049-key adversarial tracks with embedded Float32-colliding timestamps:
// (a) interior outgoing collinear (512 & 512.00001),
// (b) interior incoming collinear before corner (512 & 512.00001),
// (c) endpoint-adjacent collinear (511.99999 & 512).
const buildInteriorCollisionTrack = (
  cornerAtSecond: boolean,
): {
  readonly times: number[];
  readonly values: number[];
} => {
  const times: number[] = [];
  const values: number[] = [];
  // 0..1023 -> 0.5*i (0..511.5), alternating zigzag to exhaust Phase 1
  for (let i = 0; i < 1024; i += 1) {
    times.push(i * 0.5);
    values.push(i % 2 === 0 ? -2 : 2, 0, 0);
  }
  if (cornerAtSecond) {
    // 511.5 is at (2, 0, 0), 512 is collinear on ramp to 512.00001 (corner at (3, 0, 0))
    const tA = 511.5;
    const tB = 512;
    const tC = 512.00001;
    const xB = 2 + ((tB - tA) / (tC - tA)) * (3 - 2);
    times.push(tB, tC);
    values.push(xB, 0, 0, 3, 0, 0);
  } else {
    // 512 is corner at (-2, 0, 0), 512.00001 is collinear on ramp to 512.5 at (2, 0, 0)
    const tA = 512;
    const tB = 512.00001;
    const tC = 512.5;
    const xB = -2 + ((tB - tA) / (tC - tA)) * (2 - -2);
    times.push(tA, tB);
    values.push(-2, 0, 0, xB, 0, 0);
  }
  // 1025..2047 -> 512.5 .. 1023.5 (1023 keys -> total 1024 + 2 + 1023 = 2049)
  for (let i = 1025; i < 2048; i += 1) {
    times.push(i * 0.5);
    values.push(i % 2 === 0 ? -2 : 2, 0, 0);
  }
  assert.equal(times.length, 2049);
  return { times, values };
};

const buildEndpointCollisionTrack = (): {
  readonly times: number[];
  readonly values: number[];
} => {
  const times: number[] = [];
  const values: number[] = [];
  // 2047 keys from 0..511.5 (step 0.25) with alternating zigzag
  for (let i = 0; i < 2047; i += 1) {
    times.push(i * 0.25);
    values.push(i % 2 === 0 ? -2 : 2, 0, 0);
  }
  // Last two keys: 511.99999 (collinear between 511.5 and 512) and 512 (mandatory endpoint)
  const tPrev = times[2046]!;
  const xPrev = values[2046 * 3]!;
  const tMid = 511.99999;
  const tEnd = 512;
  const xEnd = -2;
  const xMid = xPrev + ((tMid - tPrev) / (tEnd - tPrev)) * (xEnd - xPrev);
  times.push(tMid, tEnd);
  values.push(xMid, 0, 0, xEnd, 0, 0);
  assert.equal(times.length, 2049);
  return { times, values };
};

for (const [label, track] of [
  ['interior-outgoing-512', buildInteriorCollisionTrack(false)],
  ['interior-incoming-512', buildInteriorCollisionTrack(true)],
  ['endpoint-511.99999-512', buildEndpointCollisionTrack()],
] as const) {
  const retained = decimateLinearSamples('position', {
    times: track.times,
    values: track.values,
    componentCount: 3,
  });
  const keptTimes = retained.map((i) => track.times[i]!);
  assertStrictlyIncreasingF32(keptTimes, label);
  const error = maxReconstructionError('position', track.times, track.values, retained, 3);
  assert.ok(error <= TRANSLATION_ERROR + 1e-12, `${label}: error ${error} > ${TRANSLATION_ERROR}`);
}

// 6. Full GLB compilation + gltf-validator verification on 2,049-key Float32-colliding tracks.
const toKeyframes = (
  prefix: string,
  times: readonly number[],
  values: readonly number[],
): TransformKeyframe[] =>
  times.map((timeSeconds, i) => ({
    id: `${prefix}_k_${i}`,
    timeSeconds,
    value: [values[i * 3]!, values[i * 3 + 1]!, values[i * 3 + 2]!],
    interpolation: 'linear',
  }));

const makeClip = (
  id: string,
  name: string,
  targetNodeId: string,
  track: {
    readonly times: readonly number[];
    readonly values: readonly number[];
  },
): AnimationClip => ({
  id,
  name,
  durationSeconds: track.times[track.times.length - 1]!,
  fps: 20,
  loop: 'once',
  channels: {
    [`ch_${id}`]: {
      id: `ch_${id}`,
      targetNodeId,
      property: 'position',
      keys: toKeyframes(id, track.times, track.values),
    },
  },
  triggers: {},
});

const pendingGlb = (async () => {
  const base = exportProject();
  const targetNode = Object.values(base.document.scene.nodes).find((node) => node.kind === 'bone');
  assert.ok(targetNode, 'fixture must contain a bone node');

  const interiorA = buildInteriorCollisionTrack(false);
  const interiorB = buildInteriorCollisionTrack(true);
  const endpoint = buildEndpointCollisionTrack();

  const animations = {
    ...base.document.animations,
    clip_f32_interior_a: makeClip(
      'clip_f32_interior_a',
      'f32_interior_a',
      targetNode.id,
      interiorA,
    ),
    clip_f32_interior_b: makeClip(
      'clip_f32_interior_b',
      'f32_interior_b',
      targetNode.id,
      interiorB,
    ),
    clip_f32_endpoint: makeClip('clip_f32_endpoint', 'f32_endpoint', targetNode.id, endpoint),
  };

  const document = {
    ...base.document,
    animations,
  };

  const textures = new Map(
    Object.values(document.textures).map((t) => [
      t.source.key,
      {
        bytes: canonicalTextureBytes(document, t),
        contentType: t.source.contentType,
      },
    ]),
  );
  const resolveBlob = async (blob: { key: string }) => textures.get(blob.key) ?? null;
  const adapted = adaptProjectForExport(
    document,
    readExportAdapterInput({ target: 'glb', modelPath: 'f32budget' }),
  );
  const bundle = await exportGltfResolved(adapted, base.build, {
    resolveBlob,
  });
  const glbFile = bundle.files.find((f) => f.kind === 'binary' && f.path.endsWith('.glb'));
  assert.ok(glbFile?.kind === 'binary', 'expected compiled GLB binary');

  const report = await validator.validateBytes(glbFile.data, {
    externalResourceFunction: async () => {
      throw new Error('GLB must be self-contained');
    },
  });
  assert.equal(
    report.issues.numErrors,
    0,
    `gltf-validator reported errors: ${JSON.stringify(report.issues.messages)}`,
  );
  assert.equal(
    report.issues.numWarnings,
    0,
    `gltf-validator reported warnings: ${JSON.stringify(report.issues.messages)}`,
  );

  const parsed = parseGlbContainer<{
    animations?: readonly { name?: string }[];
  }>(glbFile.data);
  const names = new Set((parsed?.gltf.animations ?? []).map((a) => a.name));
  for (const expected of ['f32_interior_a', 'f32_interior_b', 'f32_endpoint']) {
    assert.ok(names.has(expected), `compiled GLB must include ${expected}`);
  }
})();

(
  globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] }
).__ashfoxEngineTestPromises?.push(pendingGlb);
