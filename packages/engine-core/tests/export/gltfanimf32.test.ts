import assert from 'node:assert/strict';

import { parseGlbContainer, readExportAdapterInput } from '../../src';
import { adaptProjectForExport } from '../../src/export/adapter';
import { ProjectExportError } from '../../src/export/contract';
import { decimateLinearSamples } from '../../src/export/targets/gltf/animation/animDecimate';
import { TRANSLATION_ERROR } from '../../src/export/targets/gltf/animation/animationTolerance';
import { decimateFallbackSegment } from '../../src/export/targets/gltf/animation/animFallback';
import { exportGltfResolved } from '../../src/export/targets/gltf/exporter';
import { decodeMeshoptGltfView } from '../../src/export/targets/gltf/mesh/meshopt';
import { canonicalTextureBytes } from '../../src/export/texture';
import type { AnimationClip, TransformKeyframe } from '../../src/model';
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

const assertStrictlyIncreasingF32 = (times: readonly number[], label: string): void => {
  for (let i = 0; i + 1 < times.length; i += 1) {
    const a = Math.fround(times[i]!);
    const b = Math.fround(times[i + 1]!);
    assert.ok(a < b, `${label}: non-increasing Float32 timestamps at ${i}: ${a} >= ${b}`);
  }
};

const maxVec3ReconstructionError = (
  times: readonly number[],
  values: readonly number[],
  keptTimes: ArrayLike<number>,
  keptValues: ArrayLike<number>,
): number => {
  let worst = 0;
  let seg = 0;
  for (let i = 0; i < times.length; i += 1) {
    const time = times[i]!;
    while (seg + 1 < keptTimes.length - 1 && keptTimes[seg + 1]! < time) seg += 1;
    const t0 = keptTimes[seg]!;
    const t1 = keptTimes[seg + 1]!;
    const alpha = t1 > t0 ? Math.min(1, Math.max(0, (time - t0) / (t1 - t0))) : 0;
    for (let c = 0; c < 3; c += 1) {
      const pred =
        keptValues[seg * 3 + c]! +
        (keptValues[(seg + 1) * 3 + c]! - keptValues[seg * 3 + c]!) * alpha;
      worst = Math.max(worst, Math.abs(values[i * 3 + c]! - pred));
    }
  }
  return worst;
};

const appendZigzag = (
  times: number[],
  values: number[],
  startT: number,
  step: number,
  count: number,
  scale = 1,
  firstSign = -1,
): void => {
  for (let i = 0; i < count; i += 1) {
    times.push(startT + i * step);
    values.push((i % 2 === 0 ? 2 * firstSign : -2 * firstSign) * scale, 0, 0);
  }
};

const buildInteriorCollisionTrack = (cornerAtSecond: boolean) => {
  const times: number[] = [];
  const values: number[] = [];
  appendZigzag(times, values, 0, 0.5, 1024);
  if (cornerAtSecond) {
    const xB = 2 + ((512 - 511.5) / (512.00001 - 511.5)) * (3 - 2);
    times.push(512, 512.00001);
    values.push(xB, 0, 0, 3, 0, 0);
  } else {
    const xB = -2 + ((512.00001 - 512) / (512.5 - 512)) * (2 - -2);
    times.push(512, 512.00001);
    values.push(-2, 0, 0, xB, 0, 0);
  }
  for (let i = 1025; i < 2048; i += 1) {
    times.push(i * 0.5);
    values.push(i % 2 === 0 ? -2 : 2, 0, 0);
  }
  assert.equal(times.length, 2049);
  return { times, values };
};

const buildEndpointCollisionTrack = () => {
  const times: number[] = [];
  const values: number[] = [];
  appendZigzag(times, values, 0, 0.25, 2047);
  const tPrev = times[2046]!;
  const xPrev = values[2046 * 3]!;
  const xMid = xPrev + ((511.99999 - tPrev) / (512 - tPrev)) * (-2 - xPrev);
  times.push(511.99999, 512);
  values.push(xMid, 0, 0, -2, 0, 0);
  assert.equal(times.length, 2049);
  return { times, values };
};

const CLUSTER_TIMES = [
  511.9999, 511.99995, 511.99999, 512, 512.00001, 512.00002, 512.00005, 512.0001, 512.00015,
] as const;

const buildClusterTrack = (clusterX: readonly number[], scale = 1, prefixSign = -1) => {
  const times: number[] = [];
  const values: number[] = [];
  appendZigzag(times, values, 0, 0.25, 1000, scale, prefixSign);
  for (let i = 0; i < CLUSTER_TIMES.length; i += 1) {
    times.push(CLUSTER_TIMES[i]!);
    values.push(clusterX[i]! * 0.0001 * scale, 0, 0);
  }
  appendZigzag(times, values, 518, 0.25, 1040, scale);
  assert.equal(times.length, 2049);
  return { times, values };
};

const buildEndpointBucketRepairTrack = (tailX: readonly number[]) => {
  const times: number[] = [];
  const values: number[] = [];
  appendZigzag(times, values, 0, 0.25, 2040, 1, 1);
  for (let i = 0; i < CLUSTER_TIMES.length; i += 1) {
    times.push(CLUSTER_TIMES[i]!);
    values.push(tailX[i]! * 0.0001, 0, 0);
  }
  assert.equal(times.length, 2049);
  return { times, values };
};

const CLUSTER_42_X = [
  9, 5, 7, 11, 8, 4, 3, 8, 4, 7, 8, 5, 7, 6, 8, 8, 8, 3, 9, 9, 5, 11, 11, 3, 5, 4, 4, 5, 9, 4, 2, 5,
  7, 7, 11, 5, 8, 12, 9, 8, 11, 9,
] as const;

const buildCluster42Track = () => {
  const times: number[] = [];
  const values: number[] = [];
  appendZigzag(times, values, 0, 0.25, 1000, 1, 1);
  for (let i = 0; i < CLUSTER_42_X.length; i += 1) {
    times.push(511.9997 + i * 0.000015);
    values.push(CLUSTER_42_X[i]! * 0.0001, 0, 0);
  }
  appendZigzag(times, values, 518, 0.25, 1040, 1, -1);
  return { times, values };
};

// 1. Direct Float32 monotonicity and Float32-endpoint error checks across 2,049-key tracks.
const clusterCollide = buildClusterTrack([6, 0, 10, 12, 12, 12, 6, 10, 4]);
const clusterBudget = buildClusterTrack([4, 10, 8, 10, 10, 12, 8, 8, 10]);
const clusterBlockedMinNext = buildClusterTrack([2, 3, 4, 7, 12, 7, 5, 9, 11], 1, 1);

for (const [label, track] of [
  ['interior-outgoing-512', buildInteriorCollisionTrack(false)],
  ['interior-incoming-512', buildInteriorCollisionTrack(true)],
  ['endpoint-511.99999-512', buildEndpointCollisionTrack()],
  ['cluster-collide-9', clusterCollide],
  ['cluster-budget-9', clusterBudget],
  ['cluster-blocked-minnext-9', clusterBlockedMinNext],
  ['endpoint-bucket-repair', buildEndpointBucketRepairTrack([2, 3, 4, 7, 12, 7, 5, 9, 11])],
  ['cluster-local-backtrack', buildClusterTrack([1, 2, 4, 11, 5, 12, 10, 9, 9], 1, 1)],
  ['endpoint-local-backtrack', buildEndpointBucketRepairTrack([1, 2, 4, 11, 5, 12, 10, 9, 9])],
  ['cluster-42-repro', buildCluster42Track()],
] as const) {
  const retained = decimateLinearSamples('position', {
    times: track.times,
    values: track.values,
    componentCount: 3,
  });
  const keptF32Times = retained.map((i) => Math.fround(track.times[i]!));
  assertStrictlyIncreasingF32(keptF32Times, label);
  const keptValues = retained.flatMap((i) => track.values.slice(i * 3, i * 3 + 3));
  const error = maxVec3ReconstructionError(track.times, track.values, keptF32Times, keptValues);
  assert.ok(error <= TRANSLATION_ERROR + 1e-12, `${label}: error ${error} > ${TRANSLATION_ERROR}`);
}

// 2. Full GLB compilation + gltf-validator + Float32 accessor reconstruction error verification.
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
  const glbClusterCollide = buildClusterTrack([6, 0, 10, 12, 12, 12, 6, 10, 4], 16);
  const glbClusterBudget = buildClusterTrack([4, 10, 8, 10, 10, 12, 8, 8, 10], 16);

  const document = {
    ...base.document,
    animations: {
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
      clip_f32_collide: makeClip(
        'clip_f32_collide',
        'f32_collide',
        targetNode.id,
        glbClusterCollide,
      ),
      clip_f32_budget: makeClip('clip_f32_budget', 'f32_budget', targetNode.id, glbClusterBudget),
    },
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
  const adapted = adaptProjectForExport(
    document,
    readExportAdapterInput({ target: 'glb', modelPath: 'f32budget' }),
  );
  const bundle = await exportGltfResolved(adapted, base.build, {
    resolveBlob: async (blob) => textures.get(blob.key) ?? null,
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
    accessors?: readonly {
      bufferView?: number;
      byteOffset?: number;
      count: number;
      type: string;
    }[];
    bufferViews?: readonly {
      byteOffset?: number;
      byteLength: number;
      extensions?: {
        EXT_meshopt_compression?: {
          byteOffset?: number;
          byteLength: number;
          byteStride: number;
          count: number;
          mode: 'ATTRIBUTES' | 'TRIANGLES' | 'INDICES';
          filter?: 'NONE' | 'OCTAHEDRAL' | 'QUATERNION' | 'EXPONENTIAL';
        };
      };
    }[];
    animations?: readonly {
      name?: string;
      samplers?: readonly { input: number; output: number }[];
    }[];
  }>(glbFile.data);
  assert.ok(parsed, 'GLB must parse');
  const readF32 = (idx: number): Float32Array => {
    const acc = parsed.gltf.accessors![idx]!;
    const view = parsed.gltf.bufferViews![acc.bufferView!]!;
    const comps = acc.type === 'VEC3' ? 3 : 1;
    const ext = view.extensions?.EXT_meshopt_compression;
    const raw = ext
      ? decodeMeshoptGltfView(
          parsed.binChunk.subarray(ext.byteOffset ?? 0, (ext.byteOffset ?? 0) + ext.byteLength),
          ext,
        )!
      : parsed.binChunk.subarray(view.byteOffset ?? 0, (view.byteOffset ?? 0) + view.byteLength);
    const off = raw.byteOffset + (acc.byteOffset ?? 0);
    return new Float32Array(raw.buffer, off, acc.count * comps);
  };
  const anims = parsed.gltf.animations ?? [];
  const names = new Set(anims.map((a) => a.name));
  for (const expected of [
    'f32_interior_a',
    'f32_interior_b',
    'f32_endpoint',
    'f32_collide',
    'f32_budget',
  ]) {
    assert.ok(names.has(expected), `compiled GLB must include ${expected}`);
  }
  const budgetSampler = anims.find((a) => a.name === 'f32_budget')?.samplers?.[0];
  assert.ok(budgetSampler, 'f32_budget animation must contain a sampler');
  const glbTimes = readF32(budgetSampler.input);
  const glbValues = readF32(budgetSampler.output);
  const restOffset = [
    glbValues[0]! - clusterBudget.values[0]!,
    glbValues[1]! - clusterBudget.values[1]!,
    glbValues[2]! - clusterBudget.values[2]!,
  ];
  const shiftedValues = Array.from(glbValues, (v, i) => v - restOffset[i % 3]!);
  const glbError = maxVec3ReconstructionError(
    clusterBudget.times,
    clusterBudget.values,
    glbTimes,
    shiftedValues,
  );
  assert.ok(
    glbError <= TRANSLATION_ERROR + 1e-6,
    `compiled GLB Float32 accessor error ${glbError} exceeds ${TRANSLATION_ERROR}`,
  );

  // 3. Fail-closed diagnostics: never silently emit an invalid edge on unsolvable/exhausted inputs.
  const singletonTimes: number[] = [];
  const singletonValues: number[] = [];
  appendZigzag(singletonTimes, singletonValues, 0, 0.25, 1000, 1, 1);
  const tSingletonA = 512 + 2e-5;
  const tSingletonB = 512 + 2 ** -14 - 2e-5;
  singletonTimes.push(tSingletonA, tSingletonB);
  singletonValues.push(0, 0, 0, 1, 0, 0);
  appendZigzag(singletonTimes, singletonValues, 513, 0.25, 1000, 1, -1);
  assert.ok(tSingletonA > Math.fround(tSingletonA) && tSingletonB < Math.fround(tSingletonB));
  assert.ok(Math.fround(singletonTimes[999]!) < Math.fround(tSingletonA));
  assert.ok(Math.fround(tSingletonA) < Math.fround(tSingletonB));
  assert.ok(Math.fround(tSingletonB) < Math.fround(singletonTimes[1002]!));
  assert.throws(
    () =>
      decimateLinearSamples(
        'position',
        { times: singletonTimes, values: singletonValues, componentCount: 3 },
        TRANSLATION_ERROR,
        { path: 'animations.singleton_round.channels.pos' },
      ),
    (err: unknown) => {
      assert.ok(
        err instanceof ProjectExportError,
        'outward-rounded singleton edge must fail closed',
      );
      const [finding] = err.findings;
      assert.ok(finding, 'ProjectExportError must carry a structured finding');
      assert.equal(finding.code, 'format.unsupported_data');
      assert.equal(finding.severity, 'error');
      assert.equal(finding.path, 'animations.singleton_round.channels.pos');
      return true;
    },
  );

  const directTimes = [0, 1, 2, 3, 4];
  const unrecoverableRetained = new Uint8Array(directTimes.length);
  const unrecoverable = decimateFallbackSegment(
    directTimes,
    0,
    4,
    unrecoverableRetained,
    (s, e) => s === 0 && e === 1,
  );
  assert.equal(unrecoverable.ok, false);
  if (!unrecoverable.ok) assert.equal(unrecoverable.failure.kind, 'unrecoverable_segment');
  assert.deepEqual([...unrecoverableRetained], [0, 0, 0, 0, 0]);

  const invalidEndRetained = new Uint8Array(directTimes.length);
  const invalidEnd = decimateFallbackSegment(
    directTimes,
    0,
    4,
    invalidEndRetained,
    (_s, e) => e < 4,
  );
  assert.equal(invalidEnd.ok, false);
  if (!invalidEnd.ok) assert.equal(invalidEnd.failure.kind, 'invalid_final_edge');
  assert.deepEqual([...invalidEndRetained], [0, 0, 0, 0, 0]);

  const unsolvableTimes: number[] = [];
  const unsolvableValues: number[] = [];
  appendZigzag(unsolvableTimes, unsolvableValues, 0, 0.25, 1000, 1, 1);
  for (let i = 0; i < 64; i += 1) {
    unsolvableTimes.push(512 + i * 1e-7);
    unsolvableValues.push(i % 2 === 0 ? 0 : 1, 0, 0);
  }
  appendZigzag(unsolvableTimes, unsolvableValues, 518, 0.25, 1000, 1, -1);
  const unsolvableClip = makeClip('clip_unsolvable', 'f32_unsolvable', targetNode.id, {
    times: unsolvableTimes,
    values: unsolvableValues,
  });
  const unsolvableDoc = {
    ...base.document,
    animations: { [unsolvableClip.id]: unsolvableClip },
  };
  const unsolvableAdapted = adaptProjectForExport(
    unsolvableDoc,
    readExportAdapterInput({ target: 'glb', modelPath: 'f32unsolvable' }),
  );
  await assert.rejects(
    exportGltfResolved(unsolvableAdapted, base.build, {
      resolveBlob: async (blob) => textures.get(blob.key) ?? null,
    }),
    (err: unknown) => {
      assert.ok(err instanceof ProjectExportError, 'unsolvable clip must throw ProjectExportError');
      const [finding] = err.findings;
      assert.ok(finding, 'ProjectExportError must carry a structured finding');
      assert.equal(finding.code, 'format.unsupported_data');
      assert.equal(finding.severity, 'error');
      assert.equal(finding.path, 'animations.clip_unsolvable.channels.ch_clip_unsolvable');
      assert.deepEqual(finding.clipIds, ['clip_unsolvable']);
      assert.deepEqual(finding.entityIds, [targetNode.id]);
      return true;
    },
  );
})();

(
  globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] }
).__ashfoxEngineTestPromises?.push(pendingGlb);
