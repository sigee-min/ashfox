import { readVec2Accessor } from './support/atlasimport';
import assert from 'node:assert/strict';
import { mock } from 'node:test';
import {
  decodeMeshoptGltfView,
  encodeMeshoptGltfView,
  waitForMeshoptEncoder,
} from '@ashfox/engine-core';
import { align4 } from '@ashfox/internal-contracts';
import { encodePackPng } from '../../../../packages/asset-build/src/packs/game/raster';
import type {
  GlbJson,
  GlbBufferView,
  GlbPrimitive,
} from '../../../../packages/asset-build/src/packs/game/glbCodec';
import {
  finalizeGlbTarget,
  rewritePropGlbInPlace,
  type BuiltWorldAtlas,
  type MaterialRewritePlan,
  type PropRewriteTarget,
} from '../../../../packages/asset-build/src/packs/game/worldRewrite';

const validator = require('gltf-validator');
const engine =
  require('@ashfox/engine-core/exports/atlas') as typeof import('@ashfox/engine-core/exports/atlas');
const codec =
  require('../../../../packages/asset-build/src/packs/game/glbCodec') as typeof import('../../../../packages/asset-build/src/packs/game/glbCodec');

const COUNT = 3;
const STRIDE = 24;
const FLOAT_OFFSET = 12;
const SHORT_OFFSET = 20;
const POSITIONS = [0, 0, 0, 1, 0, 0, 0, 1, 0];
const FLOAT_UVS = [0, 0, 1, 0.25, 0.5, 1];
const SHORT_UVS = [0, 65535, 65535, 0, 32768, 16384];
const RAW_SHORT_UVS = SHORT_UVS.map((v) => Math.fround(v / 65535));
const POINT_COUNT = 16384;
const LARGE_BYTES = POINT_COUNT * 12;
const SPEC = { count: COUNT, byteStride: STRIDE, mode: 'ATTRIBUTES' } as const;

const atlas: BuiltWorldAtlas = {
  filter: 'nearest',
  width: 32,
  height: 16,
  basePath: 'shared/atlas.png',
  slotByKey: new Map([
    ['left', { id: 'left', x: 0, y: 0, width: 16, height: 8 }],
    ['right', { id: 'right', x: 16, y: 8, width: 16, height: 8 }],
  ]),
};
const left: MaterialRewritePlan = {
  atlas,
  slotKey: 'left',
  hasMr: false,
  hasNormal: false,
  metallicFactor: 0,
  roughnessFactor: 1,
};
const right: MaterialRewritePlan = {
  ...left,
  slotKey: 'right',
  transform: { offset: [0.125, 0.25], scale: [0.75, 0.5] },
};
const plans = new Map([
  [0, left],
  [1, right],
  [3, { ...left, transform: { offset: [0, 0], scale: [1, 1] } }],
]);

const makeVertexBytes = (): Uint8Array => {
  const bytes = new Uint8Array(COUNT * STRIDE);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < COUNT; i += 1) {
    for (let j = 0; j < 3; j += 1) {
      view.setFloat32(i * STRIDE + j * 4, POSITIONS[i * 3 + j]!, true);
    }
    for (let j = 0; j < 2; j += 1) {
      view.setFloat32(i * STRIDE + FLOAT_OFFSET + j * 4, FLOAT_UVS[i * 2 + j]!, true);
      view.setUint16(i * STRIDE + SHORT_OFFSET + j * 2, SHORT_UVS[i * 2 + j]!, true);
    }
  }
  return bytes;
};

type Accessors = NonNullable<GlbJson['accessors']>;
interface FixtureView {
  readonly viewIndex: number;
  readonly position: number;
  readonly float: number;
  readonly short: number;
  readonly original: Uint8Array;
}
interface Fixture {
  readonly target: PropRewriteTarget;
  readonly source: Uint8Array;
  readonly views: readonly FixtureView[];
  readonly large: Uint8Array;
  readonly primitiveExpectations: readonly ExpectedPrimitive[];
}
interface ExpectedPrimitive {
  readonly sourceAccessor: number;
  readonly expectedUvs: readonly number[];
  readonly cloned: boolean;
  readonly normalized: boolean;
}

const createFixtureGltf = () => ({
  asset: { version: '2.0' },
  scene: 0,
  scenes: [{ nodes: [0] }],
  nodes: [{ mesh: 0 }],
  meshes: [{ primitives: [] as GlbPrimitive[] }],
  materials: Array.from({ length: 4 }, () => ({
    pbrMetallicRoughness: {
      baseColorTexture: { index: 0 },
      metallicFactor: 0,
      roughnessFactor: 1,
    },
  })),
  images: [{ uri: 'raw.png' }],
  textures: [{ source: 0, sampler: 0 }],
  samplers: [{ magFilter: 9728, minFilter: 9728, wrapS: 33071, wrapT: 33071 }],
  accessors: [] as Accessors,
  bufferViews: [] as GlbBufferView[],
  buffers: [{ byteLength: 0 }, { byteLength: 0 }],
  extensionsUsed: ['EXT_meshopt_compression'],
  extensionsRequired: ['EXT_meshopt_compression'],
});

const appendVertexView = (
  gltf: ReturnType<typeof createFixtureGltf>,
  bin: Uint8Array,
  offset: number,
  compressed: boolean,
): { readonly fixture: FixtureView; readonly nextOffset: number } => {
  const original = makeVertexBytes();
  const payload = compressed ? encodeMeshoptGltfView(original, SPEC)! : original;
  assert.ok(payload);
  const viewIndex = gltf.bufferViews.length;
  gltf.bufferViews.push({
    buffer: compressed ? 1 : 0,
    byteOffset: compressed ? gltf.buffers[1]!.byteLength : offset,
    byteLength: original.byteLength,
    byteStride: STRIDE,
    target: 34962,
    ...(compressed
      ? {
          extensions: {
            EXT_meshopt_compression: {
              buffer: 0,
              byteOffset: offset,
              byteLength: payload.byteLength,
              ...SPEC,
            },
          },
        }
      : {}),
  });
  if (compressed) gltf.buffers[1]!.byteLength += original.byteLength;
  bin.set(payload, offset);
  const position = gltf.accessors.length;
  gltf.accessors.push(
    {
      bufferView: viewIndex,
      componentType: 5126,
      count: COUNT,
      type: 'VEC3',
      min: [0, 0, 0],
      max: [1, 1, 0],
    },
    {
      bufferView: viewIndex,
      byteOffset: FLOAT_OFFSET,
      componentType: 5126,
      count: COUNT,
      type: 'VEC2',
      min: [0, 0],
      max: [1, 1],
    },
    {
      bufferView: viewIndex,
      byteOffset: SHORT_OFFSET,
      componentType: 5123,
      normalized: true,
      count: COUNT,
      type: 'VEC2',
      min: [0, 0],
      max: [65535, 65535],
    },
  );
  return {
    fixture: {
      viewIndex,
      position,
      float: position + 1,
      short: position + 2,
      original,
    },
    nextOffset: align4(offset + payload.byteLength),
  };
};

const expectedRemap = (uvs: readonly number[], plan: MaterialRewritePlan): number[] => {
  const slot = atlas.slotByKey.get(plan.slotKey)!;
  return uvs.map((uv, i) => {
    const axis = i % 2;
    const transformed =
      uv * (plan.transform?.scale?.[axis] ?? 1) + (plan.transform?.offset?.[axis] ?? 0);
    return Math.fround(
      axis === 0
        ? (slot.x + transformed * slot.width) / atlas.width
        : (slot.y + transformed * slot.height) / atlas.height,
    );
  });
};

const recordPrimitive = (
  gltf: ReturnType<typeof createFixtureGltf>,
  expectations: ExpectedPrimitive[],
  view: FixtureView,
  uv: number,
  material: number,
  cloned: boolean,
): void => {
  const prim = { attributes: { POSITION: view.position, TEXCOORD_0: uv }, material };
  gltf.meshes[0]!.primitives.push(prim);
  const normalized = gltf.accessors[uv]!.normalized === true;
  const raw = normalized ? RAW_SHORT_UVS : FLOAT_UVS;
  const plan = plans.get(material);
  const remapped = plan ? expectedRemap(raw, plan) : raw;
  const quantized = normalized && !cloned;
  const expectedUvs = quantized
    ? remapped.map((v) => Math.fround(Math.round(v * 65535) / 65535))
    : remapped;
  expectations.push({ sourceAccessor: uv, expectedUvs, cloned, normalized: quantized });
};

const addViewPrimitives = (
  gltf: ReturnType<typeof createFixtureGltf>,
  expectations: ExpectedPrimitive[],
  view: FixtureView,
  index: number,
): void => {
  // The first view shares one UV accessor between two atlas signatures and an
  // untouched material. The second overlaps two distinct accessor indices.
  for (const material of [0, 3, 0]) {
    recordPrimitive(gltf, expectations, view, view.float, material, index === 1);
  }
  for (const material of index === 0 ? [1, 1, 0, 3, 2] : [1, 1]) {
    recordPrimitive(gltf, expectations, view, view.short, material, index === 0 && material !== 2);
  }
  if (index === 1) {
    const alias = gltf.accessors.length;
    gltf.accessors.push({ ...gltf.accessors[view.float]! });
    recordPrimitive(gltf, expectations, view, alias, 2, false);
  }
};

const makeFixture = (compressedCount: number): Fixture => {
  const gltf = createFixtureGltf();
  const large = new Uint8Array(LARGE_BYTES);
  const points = new Float32Array(large.buffer);
  for (let i = 0; i < points.length; i += 3) points[i] = (i / 3) % 2;
  // Generous capacity is fixture-only; all view offsets and the encoded BIN
  // use the actual byte length. Put a non-UV retained input much larger than the rewrites.
  const bin = new Uint8Array(LARGE_BYTES + (compressedCount + 1) * 512);
  bin.set(large);
  gltf.bufferViews.push({ buffer: 0, byteOffset: 0, byteLength: large.byteLength, target: 34962 });
  gltf.accessors.push({
    bufferView: 0,
    componentType: 5126,
    count: POINT_COUNT,
    type: 'VEC3',
    min: [0, 0, 0],
    max: [1, 0, 0],
  });
  gltf.bufferViews.push({ ...gltf.bufferViews[0]!, byteStride: 12 });
  gltf.accessors.push({ ...gltf.accessors[0]!, bufferView: 1 });
  gltf.meshes[0]!.primitives.push({ attributes: { POSITION: 0, _ALIAS: 1 }, mode: 0 });
  const views: FixtureView[] = [];
  const primitiveExpectations: ExpectedPrimitive[] = [];
  let offset = LARGE_BYTES;
  for (let i = 0; i <= compressedCount; i += 1) {
    const { fixture, nextOffset } = appendVertexView(gltf, bin, offset, i !== compressedCount);
    offset = nextOffset;
    views.push(fixture);
    addViewPrimitives(gltf, primitiveExpectations, fixture, i);
  }
  gltf.buffers[0]!.byteLength = offset;
  const source = codec.encodeGlb(gltf, bin.subarray(0, offset));
  const parsed = codec.parseGlb(source)!;
  return {
    source,
    target: { ...parsed, fileIndex: 0, path: 'models/prop.glb' },
    views,
    large,
    primitiveExpectations,
  };
};

const readDecodedView = (gltf: GlbJson, bin: Uint8Array, idx: number): Uint8Array => {
  const view = gltf.bufferViews![idx]!;
  const meshopt = view.extensions?.EXT_meshopt_compression;
  if (meshopt) {
    return decodeMeshoptGltfView(
      bin.subarray(meshopt.byteOffset, meshopt.byteOffset + meshopt.byteLength),
      SPEC,
    )!;
  }
  return bin.subarray(view.byteOffset!, view.byteOffset! + view.byteLength);
};

const bounds = (uvs: readonly number[], normalized: boolean) => {
  const values = normalized ? uvs.map((uv) => Math.round(uv * 65535)) : uvs;
  const u = values.filter((_, i) => i % 2 === 0);
  const v = values.filter((_, i) => i % 2 === 1);
  return { min: [Math.min(...u), Math.min(...v)], max: [Math.max(...u), Math.max(...v)] };
};

const assertPrimitiveUvs = (
  fixture: Fixture,
  parsed: NonNullable<ReturnType<typeof codec.parseGlb>>,
) => {
  const clonedByKey = new Map<string, number>();
  const primitives = parsed.gltf.meshes![0]!.primitives.slice(1);
  primitives.forEach((prim, i) => {
    const expected = fixture.primitiveExpectations[i]!;
    const idx = prim.attributes.TEXCOORD_0!;
    assert.equal(idx !== expected.sourceAccessor, expected.cloned);
    const acc = parsed.gltf.accessors![idx]!;
    assert.equal(Boolean(acc.normalized), expected.normalized);
    assert.deepEqual(acc.min, bounds(expected.expectedUvs, expected.normalized).min);
    assert.deepEqual(acc.max, bounds(expected.expectedUvs, expected.normalized).max);
    const actual = readVec2Accessor(parsed.gltf, parsed.binChunk, idx);
    assert.deepEqual(Array.from(actual!), expected.expectedUvs);
    if (expected.cloned) {
      const key = JSON.stringify([expected.sourceAccessor, expected.expectedUvs]);
      assert.equal(idx, clonedByKey.get(key) ?? idx);
      clonedByKey.set(key, idx);
    }
  });
  assert.equal(clonedByKey.size, 3, 'one clone per aliased rewrite signature');
};

const assertViewBytes = (
  fixture: Fixture,
  parsed: NonNullable<ReturnType<typeof codec.parseGlb>>,
) => {
  for (const [i, view] of fixture.views.entries()) {
    const wanted = new Uint8Array(view.original);
    const data = new DataView(wanted.buffer);
    const float = expectedRemap(FLOAT_UVS, left);
    const short = expectedRemap(RAW_SHORT_UVS, right);
    for (let j = 0; j < COUNT * 2; j += 1) {
      const offset = Math.floor(j / 2) * STRIDE;
      if (i !== 1) data.setFloat32(offset + FLOAT_OFFSET + (j % 2) * 4, float[j]!, true);
      if (i !== 0)
        data.setUint16(offset + SHORT_OFFSET + (j % 2) * 2, Math.round(short[j]! * 65535), true);
    }
    assert.equal(
      Buffer.compare(readDecodedView(parsed.gltf, parsed.binChunk, view.viewIndex), wanted),
      0,
    );
    const position = parsed.gltf.accessors![view.position]!;
    assert.deepEqual(position.min, [0, 0, 0]);
    assert.deepEqual(position.max, [1, 1, 0]);
  }
  assert.equal(parsed.gltf.bufferViews![1]!.byteOffset, 0);
  assert.equal(parsed.gltf.bufferViews![1]!.byteStride, 12);
  assert.equal(Buffer.compare(readDecodedView(parsed.gltf, parsed.binChunk, 0), fixture.large), 0);
};

const rewriteWithMetrics = (fixture: Fixture, compressedCount: number): Uint8Array => {
  const base = fixture.target.binChunk;
  const decode = mock.fn(engine.decodeMeshoptGltfView);
  const encode = mock.fn(engine.encodeMeshoptGltfView);
  const decodeMock = mock.getter(engine, 'decodeMeshoptGltfView', () => decode);
  const encodeMock = mock.getter(engine, 'encodeMeshoptGltfView', () => encode);
  const compact = mock.fn(codec.compactBufferViews);
  const compactMock = mock.getter(codec, 'compactBufferViews', () => compact);
  const floatReads = mock.method(DataView.prototype, 'getFloat32');
  const shortReads = mock.method(DataView.prototype, 'getUint16');
  const set = Uint8Array.prototype.set;
  let copied = 0;
  let largeCopies = 0;
  const copy = mock.method(
    Uint8Array.prototype,
    'set',
    function (this: Uint8Array, source: ArrayLike<number>, offset?: number) {
      copied += source.length;
      if (source.length >= LARGE_BYTES) largeCopies += 1;
      return set.call(this, source, offset);
    },
  );
  try {
    rewritePropGlbInPlace(fixture.target, plans);
    assert.equal(floatReads.mock.callCount(), 2 * COUNT * (compressedCount + 1));
    assert.equal(shortReads.mock.callCount(), 2 * COUNT * (compressedCount + 1));
    assert.equal(decode.mock.callCount(), compressedCount, 'one decode per compressed source view');
    assert.equal(
      encode.mock.callCount(),
      compressedCount,
      'one recompression per edited compressed view',
    );
    assert.equal(fixture.target.binChunk, base, 'no growing or copied BIN during rewrites');
    assert.equal(largeCopies, 0, 'no full BIN copies while applying UV edits');
    assert.equal(compact.mock.callCount(), 0, 'no intermediate compaction');
    assert.equal(fixture.target.extraChunks?.size, compressedCount + 1 + 3);
    const deferredBytes = fixture.target.extraBytes!;
    const result = finalizeGlbTarget(fixture.target);
    assert.equal(compact.mock.callCount(), 1);
    assert.equal(largeCopies, 1, 'both aliases share one copy into the final GLB');
    assert.equal(fixture.target.binChunk.buffer, result.buffer);
    assert.ok(
      copied <= 3 * base.byteLength + 8 * deferredBytes,
      `non-linear copy budget: ${copied}`,
    );
    assert.equal(fixture.target.extraChunks, undefined);
    return result;
  } finally {
    copy.mock.restore();
    shortReads.mock.restore();
    floatReads.mock.restore();
    compactMock.mock.restore();
    encodeMock.mock.restore();
    decodeMock.mock.restore();
  }
};

const assertFailure = (kind: 'decode' | 'encode'): void => {
  const fixture = makeFixture(3);
  const snap = new Uint8Array(fixture.source);
  const original = fixture.target.binChunk;
  const stub = mock.getter(
    engine,
    kind === 'decode' ? 'decodeMeshoptGltfView' : 'encodeMeshoptGltfView',
    () => () => null,
  );
  try {
    assert.throws(
      () => rewritePropGlbInPlace(fixture.target, plans),
      kind === 'decode' ? /Cannot decode GLB UV/ : /Cannot recompress rewritten GLB UV/,
    );
    assert.equal(fixture.target.binChunk, original);
    assert.equal(fixture.target.dirty, undefined, 'failed draft must not be published');
    assert.equal(
      Buffer.compare(fixture.source, snap),
      0,
      'borrowed container is immutable on failure',
    );
  } finally {
    stub.mock.restore();
  }
};

const main = async (): Promise<void> => {
  await waitForMeshoptEncoder();
  // Warm readiness probing outside the measured section.
  assert.ok(decodeMeshoptGltfView(encodeMeshoptGltfView(makeVertexBytes(), SPEC)!, SPEC));
  const png = encodePackPng(1, 1, Uint8Array.of(255, 255, 255, 255));
  for (const compressedCount of [3, 8]) {
    const fixture = makeFixture(compressedCount);
    const snap = new Uint8Array(fixture.source);
    const out = rewriteWithMetrics(fixture, compressedCount);
    assert.equal(Buffer.compare(fixture.source, snap), 0);
    const parsed = codec.parseGlb(out)!;
    assertPrimitiveUvs(fixture, parsed);
    assertViewBytes(fixture, parsed);
    const result = await validator.validateBytes(out, {
      externalResourceFunction: async () => png,
    });
    assert.equal(
      result.issues.numErrors + result.issues.numWarnings,
      0,
      JSON.stringify(result.issues),
    );
    const again = makeFixture(compressedCount);
    rewritePropGlbInPlace(again.target, plans);
    assert.equal(
      Buffer.compare(out, finalizeGlbTarget(again.target)),
      0,
      'deterministic roundtrip',
    );
  }
  const oneBound = makeFixture(3);
  const lane = oneBound.target.gltf.accessors![oneBound.views[2]!.float]!;
  delete lane.min;
  rewritePropGlbInPlace(oneBound.target, plans);
  assert.equal(lane.min, undefined);
  assert.deepEqual(lane.max, [0.5, 0.5]);
  assertFailure('decode');
  assertFailure('encode');
};

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
