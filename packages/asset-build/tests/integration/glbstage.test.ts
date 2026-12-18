'use strict';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mock } from 'node:test';
import {
  decodeMeshoptGltfView,
  encodeGlbContainer,
  encodeMeshoptGltfView,
  parseGlbContainer,
  waitForMeshoptEncoder,
} from '@ashfox/engine-core';
import { align4 } from '@ashfox/internal-contracts';
import type {
  GlbBufferView,
  GlbJson,
  GlbPrimitive,
} from '../../../../packages/asset-build/src/packs/game/glbCodec';
import { defaultGlbStageTransform } from '../../../../packages/asset-build/src/packs/game/glbStage';
import { encodePackPng } from '../../../../packages/asset-build/src/packs/game/raster';
import { deduplicateParsedGlbTextures } from '../../../../packages/asset-build/src/packs/game/sharedTextures';
import {
  finalizeGlbTarget,
  rewritePropGlbInPlace,
  type BuiltWorldAtlas,
  type MaterialRewritePlan,
  type PropRewriteTarget,
} from '../../../../packages/asset-build/src/packs/game/worldRewrite';
import { makeGlb, readVec2Accessor, validateAllGlbs } from './support/worldatlas';

const validator = require('gltf-validator');
const engine =
  require('@ashfox/engine-core/exports/atlas') as typeof import('@ashfox/engine-core/exports/atlas');
const codec =
  require('../../../../packages/asset-build/src/packs/game/glbCodec') as typeof import('../../../../packages/asset-build/src/packs/game/glbCodec');
const digestMod =
  require('../../../../packages/asset-build/src/shared/digest') as typeof import('../../../../packages/asset-build/src/shared/digest');
const { compactBufferViews, encodeGlb, parseGlb } = codec;

const solidPng = (w: number, h: number, rgba: readonly [number, number, number, number]) =>
  encodePackPng(
    w,
    h,
    Uint8Array.from({ length: w * h * 4 }, (_, i) => rgba[i % 4]!),
  );
const unitUvs = [0, 0, 1, 0, 1, 1, 0, 1];
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

const testBorrowedBinView = (glbBytes: Uint8Array): void => {
  const parsed = parseGlbContainer(glbBytes);
  assert.ok(parsed);
  assert.equal(parsed.binChunk.buffer, glbBytes.buffer, 'parseGlbContainer must borrow BIN view');
  assert.equal(parsed.binChunk instanceof Buffer, false);

  const padded = Buffer.alloc(glbBytes.byteLength + 16);
  padded.set(glbBytes, 8);
  const parsedBuf = parseGlbContainer(padded.subarray(8, 8 + glbBytes.byteLength));
  assert.ok(parsedBuf);
  assert.equal(parsedBuf.binChunk.buffer, padded.buffer, 'borrowed view works on Buffer slices');
  assert.equal(
    parsedBuf.binChunk instanceof Buffer,
    false,
    'borrowed view must be pure Uint8Array',
  );
  assert.equal(Buffer.compare(parsedBuf.binChunk, parsed.binChunk), 0);
};

const checkBorrowedTextureHash = (): void => {
  const bytes = encodePackPng(
    256,
    256,
    Uint8Array.from({ length: 256 * 256 * 4 }, (_, i) => i * 31),
  );
  const binChunk = new Uint8Array(bytes.length + 4);
  binChunk.set(bytes, 4);
  const range = { byteOffset: 4, byteLength: bytes.length };
  const gltf: GlbJson = {
    bufferViews: [
      range,
      { ...range },
      { ...range, byteLength: bytes.length + 1 },
      { ...range, byteOffset: -1 },
    ],
    images: [0, 1, 1, 0, 2, 3].map((bufferView) => ({
      bufferView,
      mimeType: 'image/png',
    })),
  };
  const target = { path: 'props/p.glb', fileIndex: 0, gltf, binChunk };
  const emptyProp = {
    path: 'p.glb',
    fileIndex: 0,
    binChunk: new Uint8Array(8),
    gltf: {
      bufferViews: [{ byteLength: 8 }],
      accessors: [
        {
          bufferView: 0,
          byteOffset: 0,
          componentType: 5126,
          count: 1,
          type: 'VEC2',
        },
      ],
      materials: [{}],
      meshes: [{ primitives: [{ material: 0, attributes: { TEXCOORD_0: 0 } }] }],
    },
  };
  const hash = mock.fn(digestMod.digest);
  const spy = mock.getter(digestMod, 'digest', () => hash);
  const original = globalThis.Uint8Array;
  let copied = 0;
  const slice = mock.method(original.prototype, 'slice');
  globalThis.Uint8Array = new Proxy(original, {
    construct(ctor, args) {
      if (args[0] instanceof original) copied += args[0].length;
      return Reflect.construct(ctor, args);
    },
  });
  const extract = () => deduplicateParsedGlbTextures([target, emptyProp]);
  let result: ReturnType<typeof extract>;
  try {
    result = extract();
    assert.equal(slice.mock.callCount(), 0);
  } finally {
    globalThis.Uint8Array = original;
    slice.mock.restore();
    spy.mock.restore();
  }
  assert.equal(hash.mock.callCount(), 1);
  const borrowed = hash.mock.calls[0]!.arguments[0];
  assert.ok(borrowed instanceof Uint8Array && borrowed.buffer === binChunk.buffer);
  assert.equal(copied, bytes.length);
  const path = 'textures/' + digest(bytes).slice(0, 12) + '.png';
  binChunk.fill(0);
  assert.deepEqual(result, [{ path, bytes }]);
  assert.deepEqual(
    gltf.images!.map((i) => i.uri),
    [...Array(4).fill('../' + path), undefined, undefined],
  );
};

const RW_COUNT = 3;
const RW_STRIDE = 24;
const RW_FLOAT_OFFSET = 12;
const RW_SHORT_OFFSET = 20;
const RW_POSITIONS = [0, 0, 0, 1, 0, 0, 0, 1, 0];
const RW_FLOAT_UVS = [0, 0, 1, 0.25, 0.5, 1];
const RW_SHORT_UVS = [0, 65535, 65535, 0, 32768, 16384];
const RW_RAW_SHORT_UVS = RW_SHORT_UVS.map((v) => Math.fround(v / 65535));
const RW_POINT_COUNT = 16384;
const RW_LARGE_BYTES = RW_POINT_COUNT * 12;
const RW_SPEC = {
  count: RW_COUNT,
  byteStride: RW_STRIDE,
  mode: 'ATTRIBUTES',
} as const;

const rwAtlas: BuiltWorldAtlas = {
  filter: 'nearest',
  width: 32,
  height: 16,
  basePath: 'shared/atlas.png',
  slotByKey: new Map([
    ['left', { id: 'left', x: 0, y: 0, width: 16, height: 8 }],
    ['right', { id: 'right', x: 16, y: 8, width: 16, height: 8 }],
  ]),
};
const rwLeft: MaterialRewritePlan = {
  atlas: rwAtlas,
  slotKey: 'left',
  hasMr: false,
  hasNormal: false,
  metallicFactor: 0,
  roughnessFactor: 1,
};
const rwRight: MaterialRewritePlan = {
  ...rwLeft,
  slotKey: 'right',
  transform: { offset: [0.125, 0.25], scale: [0.75, 0.5] },
};
const rwPlans = new Map([
  [0, rwLeft],
  [1, rwRight],
  [3, { ...rwLeft, transform: { offset: [0, 0], scale: [1, 1] } }],
]);

const makeVertexBytes = (): Uint8Array => {
  const bytes = new Uint8Array(RW_COUNT * RW_STRIDE);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < RW_COUNT; i += 1) {
    for (let j = 0; j < 3; j += 1) {
      view.setFloat32(i * RW_STRIDE + j * 4, RW_POSITIONS[i * 3 + j]!, true);
    }
    for (let j = 0; j < 2; j += 1) {
      view.setFloat32(i * RW_STRIDE + RW_FLOAT_OFFSET + j * 4, RW_FLOAT_UVS[i * 2 + j]!, true);
      view.setUint16(i * RW_STRIDE + RW_SHORT_OFFSET + j * 2, RW_SHORT_UVS[i * 2 + j]!, true);
    }
  }
  return bytes;
};

interface RewriteFixtureView {
  readonly viewIndex: number;
  readonly position: number;
  readonly float: number;
  readonly short: number;
  readonly original: Uint8Array;
}
interface ExpectedPrimitive {
  readonly sourceAccessor: number;
  readonly expectedUvs: readonly number[];
  readonly cloned: boolean;
  readonly normalized: boolean;
}
interface RewriteFixture {
  readonly target: PropRewriteTarget;
  readonly source: Uint8Array;
  readonly views: readonly RewriteFixtureView[];
  readonly large: Uint8Array;
  readonly primitiveExpectations: readonly ExpectedPrimitive[];
}

const expectedRemap = (uvs: readonly number[], plan: MaterialRewritePlan): number[] => {
  const slot = rwAtlas.slotByKey.get(plan.slotKey)!;
  return uvs.map((uv, i) => {
    const axis = i % 2;
    const transformed =
      uv * (plan.transform?.scale?.[axis] ?? 1) + (plan.transform?.offset?.[axis] ?? 0);
    return Math.fround(
      axis === 0
        ? (slot.x + transformed * slot.width) / rwAtlas.width
        : (slot.y + transformed * slot.height) / rwAtlas.height,
    );
  });
};

const makeRewriteFixture = (compressedCount: number): RewriteFixture => {
  const gltf = {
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
    accessors: [] as NonNullable<GlbJson['accessors']>,
    bufferViews: [] as GlbBufferView[],
    buffers: [{ byteLength: 0 }, { byteLength: 0 }],
    extensionsUsed: ['EXT_meshopt_compression'],
    extensionsRequired: ['EXT_meshopt_compression'],
  };
  const large = new Uint8Array(RW_LARGE_BYTES);
  const points = new Float32Array(large.buffer);
  for (let i = 0; i < points.length; i += 3) points[i] = (i / 3) % 2;
  const bin = new Uint8Array(RW_LARGE_BYTES + (compressedCount + 1) * 512);
  bin.set(large);
  gltf.bufferViews.push({
    buffer: 0,
    byteOffset: 0,
    byteLength: large.byteLength,
    target: 34962,
  });
  gltf.accessors.push({
    bufferView: 0,
    componentType: 5126,
    count: RW_POINT_COUNT,
    type: 'VEC3',
    min: [0, 0, 0],
    max: [1, 0, 0],
  });
  gltf.bufferViews.push({ ...gltf.bufferViews[0]!, byteStride: 12 });
  gltf.accessors.push({ ...gltf.accessors[0]!, bufferView: 1 });
  gltf.meshes[0]!.primitives.push({
    attributes: { POSITION: 0, _ALIAS: 1 },
    mode: 0,
  });
  const views: RewriteFixtureView[] = [];
  const primitiveExpectations: ExpectedPrimitive[] = [];
  const recordPrim = (view: RewriteFixtureView, uv: number, material: number, cloned: boolean) => {
    gltf.meshes[0]!.primitives.push({
      attributes: { POSITION: view.position, TEXCOORD_0: uv },
      material,
    });
    const normalized = gltf.accessors[uv]!.normalized === true;
    const raw = normalized ? RW_RAW_SHORT_UVS : RW_FLOAT_UVS;
    const plan = rwPlans.get(material);
    const remapped = plan ? expectedRemap(raw, plan) : raw;
    const quantized = normalized && !cloned;
    const expectedUvs = quantized
      ? remapped.map((v) => Math.fround(Math.round(v * 65535) / 65535))
      : remapped;
    primitiveExpectations.push({
      sourceAccessor: uv,
      expectedUvs,
      cloned,
      normalized: quantized,
    });
  };
  let offset = RW_LARGE_BYTES;
  for (let i = 0; i <= compressedCount; i += 1) {
    const compressed = i !== compressedCount;
    const original = makeVertexBytes();
    const payload = compressed ? encodeMeshoptGltfView(original, RW_SPEC)! : original;
    assert.ok(payload);
    const viewIndex = gltf.bufferViews.length;
    gltf.bufferViews.push({
      buffer: compressed ? 1 : 0,
      byteOffset: compressed ? gltf.buffers[1]!.byteLength : offset,
      byteLength: original.byteLength,
      byteStride: RW_STRIDE,
      target: 34962,
      ...(compressed
        ? {
            extensions: {
              EXT_meshopt_compression: {
                buffer: 0,
                byteOffset: offset,
                byteLength: payload.byteLength,
                ...RW_SPEC,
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
        count: RW_COUNT,
        type: 'VEC3',
        min: [0, 0, 0],
        max: [1, 1, 0],
      },
      {
        bufferView: viewIndex,
        byteOffset: RW_FLOAT_OFFSET,
        componentType: 5126,
        count: RW_COUNT,
        type: 'VEC2',
        min: [0, 0],
        max: [1, 1],
      },
      {
        bufferView: viewIndex,
        byteOffset: RW_SHORT_OFFSET,
        componentType: 5123,
        normalized: true,
        count: RW_COUNT,
        type: 'VEC2',
        min: [0, 0],
        max: [65535, 65535],
      },
    );
    const view: RewriteFixtureView = {
      viewIndex,
      position,
      float: position + 1,
      short: position + 2,
      original,
    };
    offset = align4(offset + payload.byteLength);
    views.push(view);
    for (const material of [0, 3, 0]) recordPrim(view, view.float, material, i === 1);
    for (const material of i === 0 ? [1, 1, 0, 3, 2] : [1, 1]) {
      recordPrim(view, view.short, material, i === 0 && material !== 2);
    }
    if (i === 1) {
      const alias = gltf.accessors.length;
      gltf.accessors.push({ ...gltf.accessors[view.float]! });
      recordPrim(view, alias, 2, false);
    }
  }
  gltf.buffers[0]!.byteLength = offset;
  const source = encodeGlb(gltf, bin.subarray(0, offset));
  const parsed = parseGlb(source)!;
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
      RW_SPEC,
    )!;
  }
  return bin.subarray(view.byteOffset!, view.byteOffset! + view.byteLength);
};

const assertRewrittenGlb = (
  fixture: RewriteFixture,
  parsed: NonNullable<ReturnType<typeof parseGlb>>,
): void => {
  const clonedByKey = new Map<string, number>();
  parsed.gltf.meshes![0]!.primitives.slice(1).forEach((prim, i) => {
    const expected = fixture.primitiveExpectations[i]!;
    const idx = prim.attributes.TEXCOORD_0!;
    assert.equal(idx !== expected.sourceAccessor, expected.cloned);
    const acc = parsed.gltf.accessors![idx]!;
    assert.equal(Boolean(acc.normalized), expected.normalized);
    const values = expected.normalized
      ? expected.expectedUvs.map((uv) => Math.round(uv * 65535))
      : expected.expectedUvs;
    const u = values.filter((_, k) => k % 2 === 0);
    const v = values.filter((_, k) => k % 2 === 1);
    assert.deepEqual(acc.min, [Math.min(...u), Math.min(...v)]);
    assert.deepEqual(acc.max, [Math.max(...u), Math.max(...v)]);
    assert.deepEqual(
      Array.from(readVec2Accessor(parsed.gltf, parsed.binChunk, idx)!),
      expected.expectedUvs,
    );
    if (expected.cloned) {
      const key = JSON.stringify([expected.sourceAccessor, expected.expectedUvs]);
      assert.equal(idx, clonedByKey.get(key) ?? idx);
      clonedByKey.set(key, idx);
    }
  });
  assert.equal(clonedByKey.size, 3, 'one clone per aliased rewrite signature');
  for (const [i, view] of fixture.views.entries()) {
    const wanted = new Uint8Array(view.original);
    const data = new DataView(wanted.buffer);
    const float = expectedRemap(RW_FLOAT_UVS, rwLeft);
    const short = expectedRemap(RW_RAW_SHORT_UVS, rwRight);
    for (let j = 0; j < RW_COUNT * 2; j += 1) {
      const offset = Math.floor(j / 2) * RW_STRIDE;
      if (i !== 1) data.setFloat32(offset + RW_FLOAT_OFFSET + (j % 2) * 4, float[j]!, true);
      if (i !== 0)
        data.setUint16(offset + RW_SHORT_OFFSET + (j % 2) * 2, Math.round(short[j]! * 65535), true);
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

const rewriteWithCodecSpies = (fixture: RewriteFixture, compressedCount: number): Uint8Array => {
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
      if (source.length >= RW_LARGE_BYTES) largeCopies += 1;
      return set.call(this, source, offset);
    },
  );
  try {
    rewritePropGlbInPlace(fixture.target, rwPlans);
    assert.equal(floatReads.mock.callCount(), 2 * RW_COUNT * (compressedCount + 1));
    assert.equal(shortReads.mock.callCount(), 2 * RW_COUNT * (compressedCount + 1));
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

const checkWorldRewriteCodecsAndZeroCopy = async (): Promise<void> => {
  await waitForMeshoptEncoder();
  assert.ok(decodeMeshoptGltfView(encodeMeshoptGltfView(makeVertexBytes(), RW_SPEC)!, RW_SPEC));
  const png = solidPng(1, 1, [255, 255, 255, 255]);
  for (const compressedCount of [3, 8]) {
    const fixture = makeRewriteFixture(compressedCount);
    const snap = new Uint8Array(fixture.source);
    const out = rewriteWithCodecSpies(fixture, compressedCount);
    assert.equal(Buffer.compare(fixture.source, snap), 0);
    assertRewrittenGlb(fixture, parseGlb(out)!);
    const result = await validator.validateBytes(out, {
      externalResourceFunction: async () => png,
    });
    assert.equal(
      result.issues.numErrors + result.issues.numWarnings,
      0,
      JSON.stringify(result.issues),
    );
    const again = makeRewriteFixture(compressedCount);
    rewritePropGlbInPlace(again.target, rwPlans);
    assert.equal(
      Buffer.compare(out, finalizeGlbTarget(again.target)),
      0,
      'deterministic roundtrip',
    );
  }
  const oneBound = makeRewriteFixture(3);
  const lane = oneBound.target.gltf.accessors![oneBound.views[2]!.float]!;
  delete lane.min;
  rewritePropGlbInPlace(oneBound.target, rwPlans);
  assert.equal(lane.min, undefined);
  assert.deepEqual(lane.max, [0.5, 0.5]);
  for (const kind of ['decode', 'encode'] as const) {
    const fixture = makeRewriteFixture(3);
    const snap = new Uint8Array(fixture.source);
    const original = fixture.target.binChunk;
    const stub = mock.getter(
      engine,
      kind === 'decode' ? 'decodeMeshoptGltfView' : 'encodeMeshoptGltfView',
      () => () => null,
    );
    try {
      assert.throws(
        () => rewritePropGlbInPlace(fixture.target, rwPlans),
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
  }
};

const main = async (): Promise<void> => {
  const texA = solidPng(16, 16, [210, 60, 40, 255]);
  const texB = solidPng(16, 16, [40, 170, 210, 255]);
  const alphaPng = solidPng(16, 16, [80, 200, 90, 128]);
  const noImgGlb = encodeGlbContainer(
    {
      asset: { version: '2.0' },
      scene: 0,
      scenes: [{ nodes: [0] }],
      nodes: [{}],
    },
    new Uint8Array(0),
  );
  const propA = makeGlb([{ basePng: texA, uvs: unitUvs }]);
  const propB = makeGlb([
    { basePng: texB, uvs: unitUvs },
    { basePng: alphaPng, uvs: unitUvs, sharePrevUv: true },
  ]);
  const charGlb = makeGlb([{ basePng: alphaPng, uvs: unitUvs }]);

  testBorrowedBinView(propA);
  checkBorrowedTextureHash();
  await checkWorldRewriteCodecsAndZeroCopy();

  // Single-file no-op preserves input array identity.
  const singleInputs = [{ path: 'models/only/only.glb', bytes: propA }];
  const singleRes = defaultGlbStageTransform(
    singleInputs,
    new Set(['models/only/only.glb']),
    true,
    true,
  );
  assert.equal(singleRes.files, singleInputs);
  assert.equal(singleRes.sharedTextures.length, 0);

  // Mixed atlas + texture dedup: immutability, determinism, canonical compaction, valid GLBs.
  const inputs = [
    { path: 'models/noimg/noimg.glb', bytes: noImgGlb },
    { path: 'models/propA/propA.glb', bytes: propA },
    { path: 'models/propB/propB.glb', bytes: propB },
    { path: 'models/char/char.glb', bytes: charGlb },
  ];
  const propPaths = new Set([
    'models/noimg/noimg.glb',
    'models/propA/propA.glb',
    'models/propB/propB.glb',
  ]);
  const snapshots = inputs.map((f) => new Uint8Array(f.bytes));
  const first = defaultGlbStageTransform(inputs, propPaths, true, true);
  const second = defaultGlbStageTransform(inputs, propPaths, true, true);

  assert.equal(first.files[0], inputs[0]);
  inputs.forEach((f, idx) =>
    assert.equal(Buffer.compare(f.bytes, snapshots[idx]!), 0, `source mutated: ${f.path}`),
  );
  assert.ok(first.sharedTextures.some((t) => t.path === 'shared/world_props_atlas.png'));
  assert.ok(first.sharedTextures.some((t) => /^textures\/[a-f0-9]{12}\.png$/.test(t.path)));
  assert.deepEqual(
    first.files.map((f) => [f.path, digest(f.bytes)]),
    second.files.map((f) => [f.path, digest(f.bytes)]),
  );
  assert.deepEqual(
    first.sharedTextures.map((f) => [f.path, digest(f.bytes)]),
    second.sharedTextures.map((f) => [f.path, digest(f.bytes)]),
  );
  await validateAllGlbs([...first.files, ...first.sharedTextures]);

  for (const idx of [1, 2, 3]) {
    const outBytes = first.files[idx]!.bytes;
    const reparsed = parseGlb(outBytes)!;
    const recompacted = encodeGlb(
      reparsed.gltf,
      compactBufferViews(reparsed.gltf, reparsed.binChunk),
    );
    assert.equal(
      Buffer.compare(outBytes, recompacted),
      0,
      `non-canonical compaction for ${first.files[idx]!.path}`,
    );
  }
  console.log('game pack GLB stage zero-copy & single-compaction tests ok');
};

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
