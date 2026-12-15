import { checkAtlasImport, readVec2Accessor } from './support/atlasimport';
import assert from 'node:assert/strict';
import {
  POM_BOUNDS_ATTRIBUTE,
  POM_BOUNDS_LAYOUT,
} from '../../../../packages/library/sdk/spec/surface';
import { parseGlb, encodeGlb } from '../../../../packages/asset-build/src/packs/game/glbCodec';
import { packSharedWorldPropAtlas } from '../../../../packages/asset-build/src/packs/game/worldAtlas';
import { makeGlb } from './support/worldatlas';

const png = (red: number) =>
  encodePackPng(4, 4, new Uint8Array(Array(16).fill([red, 32, 64, 255]).flat()));
const uvs = [0, 0, 1, 0, 1, 1, 0, 1];
const chart = [0, 0, 65535, 65535];
const relief = { uvs, chart, mrPng: png(55), basePng: png(100), pomDepthM: 0.02 };
const transformed = (red = 200, scale = -0.5, offset = 0.75) => {
  const { gltf, binChunk } = parseGlb(
    makeGlb([{ ...relief, basePng: png(red), pomDepthM: 0.04, occlusion: false }]),
  )!;
  const pbr = gltf.materials![0]!.pbrMetallicRoughness!;
  for (const info of [pbr.baseColorTexture!, pbr.metallicRoughnessTexture!]) {
    info.extensions = { KHR_texture_transform: { offset: [offset, 0.25], scale: [scale, 0.5] } };
  }
  gltf.extensionsUsed = ['KHR_texture_transform'];
  return encodeGlb(gltf, binChunk);
};

const checkChart = (bytes: Uint8Array, depth: number, index = 0) => {
  const { gltf, binChunk } = parseGlb(bytes)!;
  const prim = gltf.meshes![0]!.primitives[index]!;
  const mat = gltf.materials![prim.material!]!;
  assert.equal(mat.extras?.pomDepthM, depth);
  assert.ok(mat.pbrMetallicRoughness?.metallicRoughnessTexture);
  const attr = prim.attributes;
  const acc = gltf.accessors![attr[POM_BOUNDS_ATTRIBUTE]!]!;
  assert.equal(acc.normalized, true);
  assert.equal(acc.type, POM_BOUNDS_LAYOUT.type);
  assert.equal(acc.componentType, POM_BOUNDS_LAYOUT.componentType);
  assert.equal(acc.count, gltf.accessors![attr.POSITION!]!.count);
  const view = gltf.bufferViews![acc.bufferView!]!;
  const data = new DataView(
    binChunk.buffer,
    binChunk.byteOffset + (view.byteOffset ?? 0) + (acc.byteOffset ?? 0),
  );
  const uv = readVec2Accessor(gltf, binChunk, attr.TEXCOORD_0!)!;
  const bounds = Array.from({ length: 4 }, (_, i) => data.getUint16(2 * i, true) / 65535);
  for (let i = 0; i < 4; i++) {
    for (let k = 0; k < 4; k++)
      assert.equal(data.getUint16(8 * i + 2 * k, true) / 65535, bounds[k]);
    for (let axis = 0; axis < 2; axis++) {
      const value = uv[2 * i + axis]!;
      assert.ok(value >= bounds[axis]! && value <= bounds[axis + 2]!);
      assert.ok(Math.min(value - bounds[axis]!, bounds[axis + 2]! - value) < 1 / 65535);
    }
  }
  return bounds;
};

// A skipped material still references the source lanes, even when both packed
// materials use the same atlas slot and differ only in depth.
const mixed = () => {
  const { gltf, binChunk } = parseGlb(
    makeGlb([relief, { ...relief, pomDepthM: 0.03 }, { ...relief, pomDepthM: 0.06 }]),
  )!;
  const primitives = gltf.meshes![0]!.primitives;
  for (const prim of primitives.slice(1)) {
    for (const key of ['TEXCOORD_0', POM_BOUNDS_ATTRIBUTE]) {
      prim.attributes[key] = primitives[0]!.attributes[key]!;
    }
  }
  return encodeGlb(gltf, binChunk);
};

const checkRoundedEdge = () => {
  const files = [10, 20, 30, 40].map((red) => ({
    path: 'models/edge' + red + '.glb',
    bytes: transformed(red, 0.83333333, 0),
  }));
  const packed = packSharedWorldPropAtlas(files);
  assert.equal(packed.stats.atlasWidth, 16);
  const charts = packed.files.map(({ bytes }) => checkChart(bytes, 0.04));
  assert.ok(charts.some((bounds) => bounds[2] === 21846 / 65535));
};

const mismatched = () => {
  const { gltf, binChunk } = parseGlb(makeGlb([relief, relief]))!;
  const [valid, invalid] = gltf.meshes![0]!.primitives;
  invalid!.attributes.TEXCOORD_0 = valid!.attributes.TEXCOORD_0!;
  const acc = gltf.accessors![invalid!.attributes[POM_BOUNDS_ATTRIBUTE]!]!;
  const start = gltf.bufferViews![acc.bufferView!]!.byteOffset!;
  // Only the second vertex misses its chart. Aggregate bounds still cover the quad.
  new DataView(binChunk.buffer, binChunk.byteOffset + start).setUint16(8 + 4, 32767, true);
  return encodeGlb(gltf, binChunk);
};

const checkAtlasRelief = () => {
  checkRoundedEdge();
  const standalone = [
    makeGlb([{ ...relief, chart: [0, 0, 32767, 65535] }]),
    makeGlb([{ ...relief, chart: undefined }]),
    makeGlb([{ ...relief, pomDepthM: 0.06 }]),
    makeGlb([{ ...relief, chart: [123, 0, 0, 65535] }]),
    makeGlb([{ ...relief, mrPng: undefined }]),
  ];
  const files = [mixed(), transformed(), makeGlb([{ uvs, basePng: png(45) }]), ...standalone].map(
    (bytes, i) => ({ path: 'models/p' + i + '.glb', bytes }),
  );
  const packed = packSharedWorldPropAtlas(files);
  assert.equal(packed.stats.propsPacked, 3);
  assert.equal(packed.stats.texturesMerged, 3);
  const a = checkChart(packed.files[0]!.bytes, 0.02);
  assert.deepEqual(checkChart(packed.files[0]!.bytes, 0.03, 1), a);
  assert.deepEqual(checkChart(packed.files[0]!.bytes, 0.06, 2), [0, 0, 1, 1]);
  const b = checkChart(packed.files[1]!.bytes, 0.04);
  assert.ok(a[2]! < b[0]! || b[2]! < a[0]! || a[3]! < b[1]! || b[3]! < a[1]!);
  assert.notDeepEqual(packed.files[2]!.bytes, files[2]!.bytes);
  assert.deepEqual(packed.files.slice(3), files.slice(3));
  // Equal UNORM16 endpoints coincide even when 1/3 rounds upward as FLOAT.
  const third = {
    ...relief,
    ushortUv: true,
    uvs: uvs.map((value, i) => (i % 2 ? value : value / 3)),
    chart: [0, 0, 21845, 65535],
  };
  const shared = packSharedWorldPropAtlas([
    { path: 'models/third.glb', bytes: makeGlb([third]) },
    { path: 'models/shared.glb', bytes: mismatched() },
    files[1]!,
  ]);
  assert.equal(shared.stats.propsPacked, 3);
  const bytes = shared.files[1]!.bytes;
  assert.notDeepEqual(checkChart(bytes, 0.02), [0, 0, 1, 1]);
  const { gltf, binChunk } = parseGlb(bytes)!;
  const attr = gltf.meshes![0]!.primitives[1]!.attributes;
  assert.deepEqual(readVec2Accessor(gltf, binChunk, attr.TEXCOORD_0!), new Float32Array(uvs));
};

import { mock } from 'node:test';
import { packGameSpriteAtlas } from '../../../../packages/asset-build/src/packs/game/spriteAtlas';
import {
  decodePackPng,
  encodePackPng,
} from '../../../../packages/asset-build/src/packs/game/raster';
import { waitForMeshoptEncoder } from '@ashfox/engine-core';
import {
  type GlbJson,
  type GlbBufferView,
} from '../../../../packages/asset-build/src/packs/game/glbCodec';

import { rewriteUvAccessorViews } from '../../../../packages/asset-build/src/packs/game/glbUv';
const engine =
  require('@ashfox/engine-core/exports/atlas') as typeof import('@ashfox/engine-core/exports/atlas');
const spec = { count: 2, byteStride: 12, mode: 'ATTRIBUTES' as const };
const accessor = { bufferView: 0, byteOffset: 4, componentType: 5126, count: 2, type: 'VEC2' };
const view = { byteStride: 12, byteLength: 24 };
const raw = new Uint8Array(new Float32Array([9, 0, 0.5, 8, 1, 0.25]).buffer);
const expected = new Float32Array([0, 0.5, 1, 0.25]);
const fixture = (bv: GlbBufferView, acc = accessor): GlbJson => ({
  bufferViews: [bv],
  accessors: [acc],
});

const rewriteTruncated = () =>
  rewriteUvAccessorViews(
    fixture(view),
    raw.subarray(1),
    new Map([[0, [{ u: () => assert.fail(), v: () => assert.fail(), bind: () => assert.fail() }]]]),
    new Set(),
    () => assert.fail(),
  );

const forbidAllocations = () => {
  const floats = globalThis.Float32Array;
  const bytes = globalThis.Uint8Array;
  let allocations = 0;
  globalThis.Uint8Array = new Proxy(bytes, {
    construct() {
      allocations++;
      throw new Error('unexpected meshopt allocation');
    },
  });
  globalThis.Float32Array = new Proxy(floats, {
    construct() {
      allocations++;
      throw new Error('unexpected UV allocation');
    },
  });
  return () => {
    globalThis.Float32Array = floats;
    globalThis.Uint8Array = bytes;
    assert.equal(allocations, 0);
  };
};

const checkInvalidFilters = (
  compressed: Uint8Array,
  packed: () => GlbBufferView,
  directDecode: typeof engine.decodeMeshoptGltfView,
) => {
  for (const filter of ['UNKNOWN', '', null, 'OCTAHEDRAL', 'QUATERNION']) {
    const invalid = packed();
    const descriptor = invalid.extensions!.EXT_meshopt_compression!;
    Object.assign(descriptor, { filter });
    assert.equal(readVec2Accessor(fixture(invalid), compressed, 0), null);
    assert.equal(directDecode(compressed, descriptor), null);
  }
  for (const mode of ['INDICES', 'TRIANGLES'] as const) {
    assert.equal(
      directDecode(compressed, { mode, count: 3, byteStride: 4, filter: 'EXPONENTIAL' }),
      null,
    );
  }
};

const checkInvalid = (compressed: Uint8Array, padded: Uint8Array) => {
  const ext = { ...spec, buffer: 0, byteOffset: 0, byteLength: compressed.length };
  const packed = (patch: Partial<typeof ext> = {}): GlbBufferView => ({
    ...view,
    extensions: { EXT_meshopt_compression: { ...ext, ...patch } },
  });
  const directDecode = engine.decodeMeshoptGltfView;
  const decode = mock.fn(directDecode);
  const spy = mock.getter(engine, 'decodeMeshoptGltfView', () => decode);
  const restore = forbidAllocations();
  try {
    const reject = (gltf: GlbJson, bytes = compressed) =>
      assert.equal(readVec2Accessor(gltf, bytes, 0), null);
    for (const count of [0, -1, 1.5, NaN, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER + 1]) {
      reject(fixture(packed(), { ...accessor, count }));
      reject(fixture(packed({ count })));
      assert.equal(directDecode(compressed, { ...spec, count }), null);
    }
    for (const byteOffset of [-1, 0.5, Number.MAX_SAFE_INTEGER, Infinity]) {
      reject(fixture(packed(), { ...accessor, byteOffset }));
      reject(fixture(packed({ byteOffset })));
      reject(fixture({ ...view, byteOffset }), raw);
    }
    for (const byteStride of [0, 4, 8.5, 2560]) {
      reject(fixture({ ...view, byteStride }), raw);
      reject(fixture(packed({ byteStride })));
    }
    const misaligned = { ...accessor, byteOffset: 1 };
    reject(fixture(view, misaligned), raw);
    reject(fixture(packed(), misaligned));
    reject(fixture({ ...view, byteOffset: 1 }), padded);
    reject(fixture({ ...packed(), byteOffset: 1 }));
    reject(fixture({ ...view, byteOffset: 3 }, misaligned), padded);
    reject(fixture({ ...view, byteStride: 9 }, { ...accessor, byteOffset: 0 }), raw);
    checkInvalidFilters(compressed, packed, directDecode);
    reject(fixture(view), raw.subarray(1));
    reject(fixture({ ...view, byteLength: 0 }), raw.subarray(0, 0));
    reject(fixture({ ...view, byteLength: 23 }), raw);
    reject(fixture({ ...view, byteLength: 25 }), raw);
    reject(fixture(packed()), compressed.subarray(1));
    reject(fixture(packed({ byteLength: 0 })));
    reject(fixture({ ...packed(), byteLength: 25 }));
    reject(fixture({ ...packed(), byteStride: 16 }));
    reject(fixture(packed(), { ...accessor, byteOffset: 5 }));
    const count = engine.MAX_DECODED_VIEW_BYTES / 8 + 1;
    reject(fixture({ ...packed({ count, byteStride: 8 }), byteLength: count * 8, byteStride: 8 }));
    assert.equal(directDecode(compressed, { ...spec, count, byteStride: 8 }), null);
    // The normalized USHORT source fits the view budget, but expanding it to FLOAT does not.
    const shortView = { ...packed({ count, byteStride: 4 }), byteStride: 4, byteLength: count * 4 };
    reject({
      bufferViews: [shortView],
      accessors: [{ ...accessor, byteOffset: 0, componentType: 5123, normalized: true, count }],
    });
    assert.throws(() => rewriteTruncated(), /Cannot decode/);
    assert.equal(decode.mock.callCount(), 0);
  } finally {
    spy.mock.restore();
    restore();
  }
};

const checkSpriteUvs = () => {
  const pixels = new Uint8Array(12 * 2044 * 4).fill(255);
  const png = encodePackPng(12, 2044, pixels);
  const { manifest, imageArtifact } = packGameSpriteAtlas([{ id: 'tall', png }], {
    maxSize: 2048,
    padding: 2,
  });
  assert.ok(manifest && imageArtifact);
  assert.deepEqual([manifest.width, manifest.height], [16, 2048]);
  assert.deepEqual(manifest.sprites.tall!.frame, { x: 2, y: 2, w: 12, h: 2044 });
  const page = decodePackPng(imageArtifact.bytes);
  assert.ok(page);
  assert.deepEqual([page.width, page.height], [16, 2048]);
  assert.ok(
    page.rgba.every((byte) => byte === 255),
    'bleed covers every border texel',
  );
};

const main = async () => {
  checkSpriteUvs();
  await waitForMeshoptEncoder();
  checkAtlasImport(forbidAllocations);
  checkAtlasRelief();
  const compressed = engine.encodeMeshoptGltfView(raw, spec)!;
  assert.ok(compressed);
  const ext = { ...spec, buffer: 0, byteOffset: 0, byteLength: compressed.length };
  const packed = { ...view, extensions: { EXT_meshopt_compression: ext } };
  assert.deepEqual(readVec2Accessor(fixture(view), raw, 0), expected);
  assert.deepEqual(readVec2Accessor(fixture(packed), compressed, 0), expected);
  const padded = new Uint8Array(raw.length + 4);
  padded.set(raw, 4);
  assert.deepEqual(readVec2Accessor(fixture({ ...view, byteOffset: 4 }), padded, 0), expected);
  const limit = engine.MAX_DECODED_VIEW_BYTES;
  assert.equal(engine.meshoptDecodedSize({ ...spec, count: limit / 8, byteStride: 8 }), limit);
  for (const byteStride of [4, 8]) {
    assert.equal(
      engine.meshoptDecodedSize({ ...spec, byteStride, filter: 'OCTAHEDRAL' }),
      2 * byteStride,
    );
  }
  assert.equal(engine.meshoptDecodedSize({ ...spec, byteStride: 8, filter: 'QUATERNION' }), 16);
  assert.equal(engine.meshoptDecodedSize({ ...spec, filter: 'EXPONENTIAL' }), 24);
  assert.equal(engine.meshoptDecodedSize({ ...spec, filter: 'NONE' }), 24);
  checkInvalid(compressed, padded);
};
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
