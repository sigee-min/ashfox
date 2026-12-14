import assert from 'node:assert/strict';

import { parseGlbContainer, readExportAdapterInput } from '../../src';
import {
  analyzeGltfClip,
  gltfMixedStepTransitions,
} from '../../src/animation/capability/gltfExport';

import { adaptProjectForExport } from '../../src/export/adapter';
import { exportGltfResolved } from '../../src/export/targets/gltf/exporter';
import { decodeMeshoptGltfView } from '../../src/export/targets/gltf/mesh/meshopt';
import { canonicalTextureBytes } from '../../src/export/texture';
import type { AnimationClip, TransformChannel } from '../../src/model';
import { exportProject } from './fixture';

const transition = (start: number, end: number) =>
  gltfMixedStepTransitions({
    keys: [
      { timeSeconds: start, interpolation: 'step' },
      { timeSeconds: end, interpolation: 'linear' },
    ],
  })[0]!.preTime;
const MAX_RAMP = 0.0001;
const RAMP_TOL = 1e-7;

// 1. The bound is checked on the serialized Float32 endpoints, not the raw key times.
{
  // fround(1024.00009) = 1024.0001220703125 and its Float32 neighbour below is 1024: no
  // serialized pre-step time can keep the ramp within 0.1ms, so the transition is rejected.
  assert.throws(() => transition(1023, 1024.00009), /Float32 transition bound/);
  assert.throws(() => transition(10_000, 10_000.0001), /Float32 transition bound/);
  // At 512s Float32 spacing (2^-14s) still fits one in-bound pre-step time.
  const pre = transition(511, 512.0001);
  assert.equal(pre, 512.00006103515625);
  assert.ok(Math.fround(512.0001) - pre! <= MAX_RAMP + RAMP_TOL);
  for (const [start, end] of [
    [0, 1],
    [0.3, 0.37],
    [100, 100.00005],
    [255.9, 256.0001],
  ] as const) {
    const t = transition(start, end)!;
    assert.ok(t !== null, `bounded transition [${start}, ${end}] is representable`);
    assert.equal(Math.fround(t), t, 'pre-step time is a Float32 value');
    assert.ok(t > Math.fround(start) && t < Math.fround(end));
    assert.ok(Math.fround(end) - t <= MAX_RAMP + RAMP_TOL, `serialized ramp of [${start}, ${end}]`);
  }
}

const base = exportProject();
const targetNode = Object.values(base.document.scene.nodes).find((node) => node.kind === 'bone');
assert.ok(targetNode, 'fixture must contain a bone node');

const scaleChannel = (keys: TransformChannel['keys']): TransformChannel => ({
  id: 'ch_scale',
  targetNodeId: targetNode.id,
  property: 'scale',
  keys,
});

const clip = (id: string, durationSeconds: number, channel: TransformChannel): AnimationClip => ({
  id,
  name: id,
  durationSeconds,
  fps: 20,
  loop: 'once',
  channels: { [channel.id]: channel },
  triggers: {},
});

// 2. The 1023s -> 1024.00009s boundary transition is diagnosed instead of exported.
{
  const boundary = clip(
    'boundary',
    1025,
    scaleChannel([
      { id: 'k0', timeSeconds: 1023, value: [2, 2, 2], interpolation: 'step' },
      {
        id: 'k1',
        timeSeconds: 1024.00009,
        value: [3, 3, 3],
        interpolation: 'linear',
      },
    ]),
  );
  const issues = analyzeGltfClip(boundary, 'gltf.2');
  assert.deepEqual(
    issues.map((issue) => issue.code),
    ['mixed_interpolation'],
  );
}

// 3. Final sampler optimization keeps both endpoints of the bounded hold ramp in the GLB.
const pending = (async () => {
  const subtle = clip(
    'subtle_hold',
    2,
    scaleChannel([
      { id: 'k0', timeSeconds: 0, value: [2, 2, 2], interpolation: 'step' },
      {
        id: 'k1',
        timeSeconds: 1,
        value: [2.0004, 2.0004, 2.0004],
        interpolation: 'linear',
      },
      {
        id: 'k2',
        timeSeconds: 2,
        value: [2.0004, 2.0004, 2.0004],
        interpolation: 'linear',
      },
    ]),
  );
  const document = { ...base.document, animations: { [subtle.id]: subtle } };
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
    readExportAdapterInput({ target: 'glb', modelPath: 'mixedstep' }),
  );
  const bundle = await exportGltfResolved(adapted, base.build, {
    resolveBlob: async (blob) => textures.get(blob.key) ?? null,
  });
  const glbFile = bundle.files.find((f) => f.kind === 'binary' && f.path.endsWith('.glb'));
  assert.ok(glbFile?.kind === 'binary', 'expected compiled GLB binary');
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
        EXT_meshopt_compression?: Parameters<typeof decodeMeshoptGltfView>[1] & {
          byteOffset?: number;
          byteLength: number;
        };
      };
    }[];
    animations?: readonly {
      name?: string;
      samplers?: readonly {
        input: number;
        output: number;
        interpolation: string;
      }[];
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
    return new Float32Array(raw.buffer, raw.byteOffset + (acc.byteOffset ?? 0), acc.count * comps);
  };
  const animation = parsed.gltf.animations?.find((a) => a.name === 'subtle_hold');
  const sampler = animation?.samplers?.[0];
  assert.ok(sampler, 'subtle_hold sampler is emitted');
  assert.equal(sampler.interpolation, 'LINEAR');
  const times = [...readF32(sampler.input)];
  const values = readF32(sampler.output);
  const jumpIdx = times.indexOf(1);
  assert.ok(jumpIdx > 0, `jump key at 1s survives optimization: ${JSON.stringify(times)}`);
  const preTime = times[jumpIdx - 1]!;
  assert.equal(preTime, transition(0, 1));
  assert.ok(1 - preTime <= MAX_RAMP + RAMP_TOL, `serialized ramp ${1 - preTime}s`);
  assert.equal(
    values[(jumpIdx - 1) * 3],
    Math.fround(2),
    'old value holds until the pre-step time',
  );
  assert.equal(values[jumpIdx * 3], Math.fround(2.0004), 'new value lands at the jump');
})();
const bucket = (globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] })
  .__ashfoxEngineTestPromises;
if (Array.isArray(bucket)) bucket.push(pending);
