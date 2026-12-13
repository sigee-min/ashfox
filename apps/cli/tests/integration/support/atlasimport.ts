import assert from 'node:assert/strict';
import { mock } from 'node:test';
import {
  scanVec2,
  groupVec2Layouts,
  type GlbJson,
} from '../../../../../packages/asset-build/src/packs/game/glbCodec';
import { decodeViewBytes } from '../../../../../packages/asset-build/src/packs/game/glbView';
import { encodePackPng } from '../../../../../packages/asset-build/src/packs/game/raster';
import {
  createAtlasInspection,
  inspectPropMaterials,
} from '../../../../../packages/asset-build/src/packs/game/worldInspect';
import {
  rewritePropGlbInPlace,
  type PropRewriteTarget,
  type MaterialRewritePlan,
} from '../../../../../packages/asset-build/src/packs/game/worldRewrite';
import { deduplicateParsedGlbTextures } from '../../../../../packages/asset-build/src/packs/game/sharedTextures';
import { createHash } from 'node:crypto';

const engine =
  require('@ashfox/engine-core/exports/atlas') as typeof import('@ashfox/engine-core/exports/atlas');
const digest =
  require('../../../../../packages/asset-build/src/shared/digest') as typeof import('../../../../../packages/asset-build/src/shared/digest');
const spec = { byteStride: 12, mode: 'ATTRIBUTES' as const };
const accessor = { bufferView: 0, componentType: 5126, count: 2, type: 'VEC2' };
const view = { byteStride: 12 };

// Materialize a single accessor only for roundtrip assertions.
export const readVec2Accessor = (gltf: GlbJson, bin: Uint8Array, index: number) => {
  const groups = groupVec2Layouts(gltf, [index], () => {});
  const layout = groups.values().next().value?.get(index);
  if (!layout) return null;
  const bytes = decodeViewBytes(layout.bv, bin);
  if (!bytes) return null;
  const out = new Float32Array(layout.count * 2);
  scanVec2(layout, bytes, (u, v, i) => {
    out[2 * i] = u;
    out[2 * i + 1] = v;
  });
  return out;
};

const checkSharedInspection = () => {
  const count = 33;
  const input = Float32Array.from({ length: count * 3 }, (_, i) =>
    i % 3 === 0 ? 99 : i % 11 === 0 ? 1.5 : (i % 7) / 8,
  );
  const compressed = engine.encodeMeshoptGltfView(new Uint8Array(input.buffer), {
    ...spec,
    count,
  })!;
  const png = encodePackPng(1, 1, Uint8Array.of(10, 20, 30, 255));
  const binChunk = new Uint8Array(compressed.length + png.length);
  binChunk.set(compressed);
  binChunk.set(png, compressed.length);
  const ext = { ...spec, count, buffer: 0, byteOffset: 0, byteLength: compressed.length };
  const accessors = Array.from({ length: 32 }, (_, i) => ({ ...accessor, byteOffset: 4 + i * 12 }));
  const primitives = accessors.flatMap((_, material) =>
    Array.from({ length: 2 }, () => ({ material, attributes: { TEXCOORD_0: material } })),
  );
  const image = { bufferView: 1, mimeType: 'image/png' };
  const pngView = { byteOffset: compressed.length, byteLength: png.length };
  const gltf: GlbJson = {
    bufferViews: [
      { ...view, byteLength: count * 12, extensions: { EXT_meshopt_compression: ext } },
      pngView,
    ],
    accessors,
    meshes: [{ primitives }],
    materials: accessors.map(() => ({ pbrMetallicRoughness: { baseColorTexture: { index: 0 } } })),
    textures: [{ source: 0 }],
    images: [image],
  };
  const expected = accessors.flatMap((_, i) =>
    [input[3 * i + 1]!, input[3 * i + 2]!, input[3 * i + 4]!, input[3 * i + 5]!].every(
      (v) => v >= 0 && v <= 1,
    )
      ? [i]
      : [],
  );
  assert.ok(expected.length > 0 && expected.length < 32);
  const decode = mock.fn(engine.decodeMeshoptGltfView);
  const spy = mock.getter(engine, 'decodeMeshoptGltfView', () => decode);
  const inspect = () =>
    inspectPropMaterials(
      { gltf, binChunk, fileIndex: 0, path: 'p.glb' },
      0,
      createAtlasInspection(0, 32),
    ).map((m) => m.matIndex);
  try {
    assert.deepEqual(inspect(), expected);
    assert.equal(decode.mock.callCount(), 1);
    pngView.byteLength++;
    assert.deepEqual(inspect(), []);
    gltf.images = [];
    assert.deepEqual(inspect(), []);
    assert.equal(decode.mock.callCount(), 1);
  } finally {
    spy.mock.restore();
  }
};

const plan: MaterialRewritePlan = {
  atlas: {
    filter: 'nearest',
    width: 8,
    height: 8,
    basePath: 'atlas.png',
    slotByKey: new Map([['a', { id: 'a', width: 4, height: 4, x: 0, y: 0 }]]),
  },
  slotKey: 'a',
  hasMr: false,
  hasNormal: false,
  metallicFactor: 0,
  roughnessFactor: 1,
};
const makeProp = (n: number, count: number): PropRewriteTarget => ({
  path: 'p.glb',
  fileIndex: 0,
  binChunk: new Uint8Array(count * 8),
  gltf: {
    bufferViews: [{ byteLength: count * 8 }],
    accessors: [{ ...accessor, byteOffset: 0, count }],
    materials: Array.from({ length: n }, () => ({})),
    meshes: [
      {
        primitives: Array.from({ length: n }, (_, material) => ({
          material,
          attributes: { TEXCOORD_0: 0 },
        })),
      },
    ],
  },
});
const checkBudget = (forbidAllocations: () => () => void) => {
  const count = engine.MAX_DECODED_VIEW_BYTES / 8 / 32 + 1;
  const prop = makeProp(32, count);
  const snapshot = structuredClone(prop);
  const plans = new Map<number, MaterialRewritePlan>();
  for (let i = 0; i < 32; i++) plans.set(i, { ...plan, transform: { offset: [i / 32, 0] } });
  const restore = forbidAllocations();
  try {
    assert.throws(() => rewritePropGlbInPlace(prop, plans), /byte budget/);
  } finally {
    restore();
  }
  assert.deepEqual(prop, snapshot);
  for (let i = 0; i < 32; i++) plans.set(i, plan);
  rewritePropGlbInPlace(prop, plans);
  assert.equal(prop.extraChunks?.size, 1);
  assert.equal(prop.extraBytes, count * 8);
  const small = makeProp(32, 2);
  for (let i = 0; i < 32; i++) plans.set(i, { ...plan, transform: { offset: [(i % 4) / 4, 0] } });
  rewritePropGlbInPlace(small, plans);
  assert.equal(small.extraChunks?.size, 4);
  assert.equal(small.extraBytes, 64);
  small.gltf.meshes![0]!.primitives.forEach((prim, i) =>
    assert.equal(prim.attributes.TEXCOORD_0, 1 + (i % 4)),
  );
  assert.deepEqual(
    [...small.extraChunks!.values()].map((bytes) => Array.from(new Float32Array(bytes.buffer))),
    [0, 1, 2, 3].map((i) => [i / 8, 0, i / 8, 0]),
  );
};
const addBindings = (gltf: GlbJson, n: number) => {
  const reads = [0, 0, 0];
  const sampler = { magFilter: 9728, minFilter: 9728, wrapS: 33071, wrapT: 33071 };
  gltf.images = Array.from({ length: n }, () => ({
    get uri() {
      reads[0]!++;
      return 'other.png';
    },
  }));
  gltf.samplers = Array.from({ length: n }, () => ({
    get magFilter() {
      reads[1]!++;
      return 9729;
    },
    minFilter: 9728,
    wrapS: 33071,
    wrapT: 33071,
  }));
  gltf.textures = Array.from({ length: n }, () => ({
    get source() {
      reads[2]!++;
      return 0;
    },
    sampler: 0,
  }));
  const firstSampler = { ...sampler };
  gltf.images.push({ uri: 'atlas.png', name: 'first' }, { uri: 'atlas.png', name: 'second' });
  gltf.samplers.push(firstSampler, { ...sampler });
  gltf.textures.push(
    { source: n, sampler: n, name: 'first' },
    { source: n, sampler: n, name: 'second' },
  );
  return { reads, firstSampler };
};
const bindingWork = (n: number) => {
  const prop = makeProp(n, 1);
  const { gltf } = prop;
  const { reads, firstSampler } = addBindings(gltf, n);
  const plans = new Map<number, MaterialRewritePlan>();
  for (let i = 0; i < n; i++)
    plans.set(i, {
      ...plan,
      atlas: { ...plan.atlas, filter: i % 2 ? 'linear' : 'nearest', mrPath: 'mr.png' },
    });
  rewritePropGlbInPlace(prop, plans);
  assert.equal(gltf.images!.length, 2);
  assert.equal(gltf.images![0]!.name, 'first');
  assert.equal(gltf.samplers!.length, 2);
  assert.equal(gltf.samplers![0], firstSampler);
  assert.equal(gltf.samplers![1]!.magFilter, 9729);
  assert.equal(gltf.textures![0]!.name, 'first');
  assert.deepEqual(
    gltf.textures!.map((t) => [t.source, t.sampler]),
    [
      [0, 0],
      [1, 0],
      [0, 1],
      [1, 1],
    ],
  );
  assert.deepEqual(
    gltf.materials!.map((m) => m.pbrMetallicRoughness!.baseColorTexture!.index),
    [0, 2],
  );
  return reads;
};
const checkBindings = () => {
  const small = bindingWork(64),
    large = bindingWork(128);
  large.forEach((count, i) => assert.ok(count > 0 && count <= 2 * small[i]! && count <= 256));
};

const checkImages = () => {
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
    images: [0, 1, 1, 0, 2, 3].map((bufferView) => ({ bufferView, mimeType: 'image/png' })),
  };
  const target = { path: 'props/p.glb', fileIndex: 0, gltf, binChunk };
  const hash = mock.fn(digest.digest);
  const spy = mock.getter(digest, 'digest', () => hash);
  const original = globalThis.Uint8Array;
  let copied = 0;
  const slice = mock.method(original.prototype, 'slice');
  globalThis.Uint8Array = new Proxy(original, {
    construct(ctor, args) {
      if (args[0] instanceof original) copied += args[0].length;
      return Reflect.construct(ctor, args);
    },
  });
  const extract = () => deduplicateParsedGlbTextures([target, makeProp(1, 1)]);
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
  const path = 'textures/' + createHash('sha256').update(bytes).digest('hex').slice(0, 12) + '.png';
  binChunk.fill(0);
  assert.deepEqual(result, [{ path, bytes }]);
  assert.deepEqual(
    gltf.images!.map((i) => i.uri),
    [...Array(4).fill('../' + path), undefined, undefined],
  );
};
export const checkAtlasImport = (forbidAllocations: () => () => void) => {
  checkSharedInspection();
  checkBudget(forbidAllocations);
  checkBindings();
  checkImages();
};
