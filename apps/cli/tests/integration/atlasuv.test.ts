import { checkAtlasRelief } from './support/atlasrelief';
import { checkAtlasImport, readVec2Accessor } from './support/atlasimport';
import assert from 'node:assert/strict';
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
