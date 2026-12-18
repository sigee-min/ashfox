'use strict';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mock } from 'node:test';
import { queryObjects } from 'node:v8';
import { isMainThread, Worker } from 'node:worker_threads';
import zlib from 'node:zlib';
import { packSharedWorldPropAtlas } from '../../../../packages/asset-build/src/packs/game/worldAtlas';
import { makeGlb, validateAllGlbs } from './support/worldatlas';

const raster =
  require('../../../../packages/asset-build/src/packs/game/raster') as typeof import('../../../../packages/asset-build/src/packs/game/raster');

const encodeRawPng = (w: number, h: number, ct: number, raw: Buffer, trns?: Buffer) => {
  const ck = (t: string, d: Buffer) => {
    const o = Buffer.alloc(12 + d.length);
    o.writeUInt32BE(d.length, 0);
    o.write(t, 4, 4, 'ascii');
    d.copy(o, 8);
    o.writeUInt32BE(zlib.crc32(o.subarray(4, 8 + d.length)) >>> 0, 8 + d.length);
    return o;
  };
  const ih = Buffer.from([0, 0, 0, w, 0, 0, 0, h, 8, ct, 0, 0, 0]);
  return new Uint8Array(
    Buffer.concat([
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      ck('IHDR', ih),
      ...(trns ? [ck('tRNS', trns)] : []),
      ck('IDAT', zlib.deflateSync(raw)),
      ck('IEND', Buffer.alloc(0)),
    ]),
  );
};

const makePng = (w: number, h: number, fill: (x: number, y: number) => number[]) => {
  const rgba = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) rgba.set(fill(x, y), (y * w + x) * 4);
  }
  return raster.encodePackPng(w, h, rgba);
};

const parseGlbJson = (b: Uint8Array) =>
  JSON.parse(
    Buffer.from(b)
      .subarray(20, 20 + Buffer.from(b).readUInt32LE(12))
      .toString('utf8'),
  );

const packList = (list: Uint8Array[], maxAtlasSize?: number) =>
  packSharedWorldPropAtlas(
    list.map((bytes, i) => ({ path: `models/p${i}/p${i}.glb`, bytes })),
    maxAtlasSize ? { maxAtlasSize } : undefined,
  );

/** Track decoder-owned RGBA arrays, not compressed inputs or fixed atlas page buffers. */
const packWithPixelBudget = (inputs: Uint8Array[], capacity: number, maxImageBytes: number) => {
  class TrackedRgba extends Uint8Array {}
  const liveCount = () => queryObjects(TrackedRgba, { format: 'count' });
  const decode = raster.decodePackPng;
  let peakBytes = 0;
  const decoderExport = mock.getter(raster, 'decodePackPng', () => (bytes: Uint8Array) => {
    assert.ok(
      liveCount() * maxImageBytes <= capacity * capacity * 4,
      'retain at most one page of base pixels',
    );
    const decoded = decode(bytes);
    if (decoded) {
      Object.setPrototypeOf(decoded.rgba, TrackedRgba.prototype);
      peakBytes = Math.max(peakBytes, decoded.rgba.byteLength);
    }
    return decoded;
  });
  try {
    const packed = packList(inputs, capacity);
    assert.equal(liveCount(), 0, 'no decoded images are retained after packing');
    assert.equal(peakBytes, maxImageBytes);
    return packed;
  } finally {
    decoderExport.mock.restore();
  }
};

const checkCapacity = async () => {
  const solid = (w: number, h: number, color: number[]) => makePng(w, h, () => color);
  const uvs = [0, 0, 1, 0, 1, 1, 0, 1];
  const mrPng = solid(16, 16, [255, 128, 32, 255]);
  const normalPng = solid(16, 16, [128, 128, 255, 255]);
  const mats = Array.from({ length: 24 }, (_, i) => ({
    basePng: solid(16, 16, [i * 9, 40, 90, 255]),
    mrPng,
    normalPng,
    uvs,
  }));
  const rejected = [
    {
      ...mats[0]!,
      basePng: solid(64, 16, [3, 4, 5, 255]),
      mrPng: solid(64, 16, [255, 128, 32, 255]),
      normalPng: undefined,
    },
    { ...mats[0]!, basePng: solid(16, 16, [3, 4, 5, 128]) },
    { ...mats[0]!, mrPng: encodeRawPng(16, 16, 6, Buffer.alloc(4)) },
    { ...mats[0]!, normalPng: solid(8, 8, [128, 128, 255, 255]) },
  ];
  const inputs = [...mats, ...rejected].map((mat) => makeGlb([mat]));
  const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
  const original = inputs.map(sha256);
  const packed = packWithPixelBudget(inputs, 64, 16 * 16 * 4);
  const selectedIndices = [1, 3, 4, 8, 9, 11, 12, 13, 19];
  const selected = selectedIndices.map((i) => packed.files[i]!);
  assert.equal(packed.stats.propsPacked, 9, 'only nine padded 16×16 slots fit in a 64×64 atlas');
  assert.equal(packed.stats.texturesMerged, 9);
  assert.equal(packed.stats.atlasWidth, 64);
  assert.equal(packed.stats.atlasHeight, 64);
  assert.equal(packed.sharedTextures.length, 3);
  for (const [i, file] of packed.files.entries()) {
    if (!selectedIndices.includes(i)) {
      assert.equal(file.bytes, inputs[i], `prop ${i} must remain unmodified`);
      assert.equal(sha256(file.bytes), original[i]);
    }
  }
  await validateAllGlbs([...selected, ...packed.sharedTextures]);
};

const main = async () => {
  const texA = makePng(16, 16, (x) => [200, x * 10, 40, 255]);
  const texB = makePng(16, 16, (_, y) => [40, 180, y * 10, 255]);
  const texC = makePng(16, 16, () => [120, 90, 210, 255]);
  const mrA = makePng(16, 16, () => [255, 160, 20, 255]);
  const nrmA = makePng(16, 16, () => [130, 128, 255, 255]);
  const transparentPng = makePng(16, 16, () => [255, 0, 0, 128]);
  const unitUvs = [0, 0, 1, 0, 1, 1, 0, 1];
  const tilingUvs = [0, 0, 2, 0, 2, 2, 0, 2];

  await checkCapacity();

  const propA = makeGlb([
    { basePng: texA, mrPng: mrA, normalPng: nrmA, uvs: unitUvs },
    { basePng: texB, mrPng: mrA, normalPng: nrmA, uvs: unitUvs },
  ]);
  const propB = makeGlb([{ basePng: texC, uvs: unitUvs }]);
  const tilingProp = makeGlb([{ basePng: texA, uvs: tilingUvs }]);
  const alphaProp = makeGlb([{ basePng: transparentPng, uvs: unitUvs }]);
  const skinnedCreature = makeGlb([{ basePng: texA, uvs: unitUvs }], true);

  const packed = packList([propA, propB, tilingProp, alphaProp, skinnedCreature]);
  assert.equal(packed.stats.propsPacked, 2);
  assert.equal(packed.stats.texturesMerged, 3);
  assert.equal(packed.stats.hasMrAtlas, true);
  assert.equal(packed.stats.hasNormalAtlas, true);
  assert.deepEqual(
    packed.sharedTextures.map((f) => f.path),
    ['world_props_atlas.png', 'world_props_mr_atlas.png', 'world_props_normal_atlas.png'].map(
      (n) => `shared/${n}`,
    ),
  );
  const outPropA = parseGlbJson(packed.files[0]!.bytes);
  const outPropB = parseGlbJson(packed.files[1]!.bytes);
  assert.ok(outPropA.materials.length === 1 && outPropB.materials.length === 1);
  assert.equal(outPropA.images[0].uri, '../../shared/world_props_atlas.png');
  assert.equal(outPropB.images[0].uri, '../../shared/world_props_atlas.png');
  assert.ok(outPropA.samplers[0].wrapS === 33071 && outPropA.samplers[0].magFilter === 9728);
  [tilingProp, alphaProp, skinnedCreature].forEach((b, i) =>
    assert.deepEqual(Buffer.from(packed.files[i + 2]!.bytes), Buffer.from(b)),
  );
  await validateAllGlbs([...packed.files, ...packed.sharedTextures]);

  const packAndCheck = async (list: Uint8Array[]) => {
    const r = packList(list);
    await validateAllGlbs([...r.files, ...r.sharedTextures]);
    return r;
  };
  const factoredPropA = makeGlb([
    {
      basePng: texA,
      mrPng: mrA,
      uvs: unitUvs,
      baseColorFactor: [0.8, 0.5, 0.2, 1],
      metallicFactor: 0.3,
      roughnessFactor: 0.6,
    },
  ]);
  const factoredPacked = await packAndCheck([
    factoredPropA,
    makeGlb([{ basePng: texB, mrPng: mrA, uvs: unitUvs }]),
  ]);
  const fPbr = parseGlbJson(factoredPacked.files[0]!.bytes).materials[0].pbrMetallicRoughness;
  assert.deepEqual(fPbr.baseColorFactor, [0.8, 0.5, 0.2, 1]);
  assert.ok(fPbr.metallicFactor === 0.3 && fPbr.roughnessFactor === 0.6);

  const overflowPacked = packList([propA, propB], 32);
  assert.equal(overflowPacked.stats.propsPacked, 0);
  assert.deepEqual(Buffer.from(overflowPacked.files[0]!.bytes), Buffer.from(propA));

  // glTF omitted factors default to 1, factor-only emissive, extensions, tRNS, sparse, auxFilter excluded
  const defPbr = parseGlbJson(
    packList([makeGlb([{ basePng: texA, uvs: unitUvs, omitFactors: true }]), propB]).files[0]!
      .bytes,
  ).materials[0].pbrMetallicRoughness;
  assert.ok(defPbr.metallicFactor === 1 && defPbr.roughnessFactor === 1);

  const emissiveGlb = makeGlb([{ basePng: texA, uvs: unitUvs, emissiveFactor: [1, 0.2, 0] }]);
  const rgbRaw = Buffer.from(
    Array.from({ length: 8 }, (_, y) => [
      0,
      ...(y === 0 ? [10, 10, 10] : [20, 20, 20]),
      ...Array(21).fill(20),
    ]).flat(),
  );
  const guardRes = packList([
    emissiveGlb,
    makeGlb([{ basePng: texA, uvs: unitUvs, clearcoatPng: texB }]),
    makeGlb([
      { basePng: encodeRawPng(8, 8, 2, rgbRaw, Buffer.from([0, 10, 0, 10, 0, 10])), uvs: unitUvs },
    ]),
    makeGlb([{ basePng: texA, uvs: [0, 0, 0, 0, 0, 0, 0, 0], sparse: true }]),
    makeGlb([{ basePng: texA, normalPng: nrmA, uvs: unitUvs, filter: 9728, auxFilter: 9729 }]),
    makeGlb([{ basePng: texA, uvs: unitUvs, filter: 9728, minFilter: 9729 }]),
    makeGlb([
      { basePng: texA, uvs: unitUvs },
      { basePng: texB, uvs: unitUvs, variantMat: 0 },
    ]),
    propB,
  ]);
  assert.ok(
    guardRes.stats.propsPacked === 0 && Buffer.compare(guardRes.files[0]!.bytes, emissiveGlb) === 0,
  );

  const col = packSharedWorldPropAtlas([
    { path: 'shared/world_props_atlas.png', bytes: texA },
    { path: 'models/a/a.glb', bytes: propA },
    { path: 'models/b/b.glb', bytes: propB },
  ]);
  assert.ok(col.sharedTextures.some((t) => t.path === 'shared/world_props_atlas_2.png'));
  await validateAllGlbs([...col.files, ...col.sharedTextures]);

  // Preserve extension texture refs, variant material refs, shared UV bytes, and USHORT bounds
  const mixedGlb = makeGlb([
    { basePng: texA, uvs: unitUvs },
    { basePng: texC, uvs: unitUvs, clearcoatPng: texB, sharePrevUv: true, variantNext: true },
    { basePng: texB, uvs: unitUvs, emissiveFactor: [0.5, 0, 0], variantOnly: true },
  ]);
  const mixedRes = await packAndCheck([mixedGlb, propB]);
  const mxBytes = Buffer.from(mixedRes.files[0]!.bytes);
  const outMx = parseGlbJson(mxBytes);
  const p1 = outMx.meshes[0].primitives[1];
  const ccIdx = outMx.materials[1].extensions.KHR_materials_clearcoat.clearcoatTexture.index;
  const varMat = p1.extensions.KHR_materials_variants.mappings[0].material;
  const skipBv = outMx.bufferViews[outMx.accessors[p1.attributes.TEXCOORD_0].bufferView];
  assert.ok(ccIdx < outMx.textures.length && varMat < outMx.materials.length);
  assert.equal(mxBytes.readFloatLE(28 + mxBytes.readUInt32LE(12) + (skipBv.byteOffset ?? 0)), 0);

  const ushortRes = await packAndCheck([
    makeGlb([{ basePng: texA, uvs: unitUvs, ushortUv: true }]),
    propB,
  ]);
  const outU = parseGlbJson(ushortRes.files[0]!.bytes);
  const uAcc = outU.accessors[outU.meshes[0].primitives[0].attributes.TEXCOORD_0];
  assert.ok(uAcc.min[0] > 1 && uAcc.max[0] > 1, 'USHORT UV bounds stay in component units');

  const occRes = await packAndCheck([
    makeGlb([{ basePng: texA, mrPng: mrA, uvs: unitUvs, occlusion: false }]),
    makeGlb([{ basePng: texB, mrPng: mrA, uvs: unitUvs, occlusion: { strength: 0 } }]),
  ]);
  const occM = occRes.files.map((f) => parseGlbJson(f.bytes).materials[0].occlusionTexture);
  assert.ok(occM[0] === undefined && occM[1].strength === 0);
  console.log('world prop atlas synthetic & guard tests ok (gltf-validator 0 errors/warnings)');
};

if (isMainThread) {
  const worker = new Worker(__filename, {
    execArgv: ['--require', require.resolve('../../../../scripts/tests/tsRegister')],
  });
  worker.once('exit', (code) => assert.equal(code, 0, 'atlas checks failed'));
} else {
  main().catch((err) => (console.error(err), (process.exitCode = 1)));
}
