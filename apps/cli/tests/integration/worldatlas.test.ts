'use strict';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { mock } from 'node:test';
import { queryObjects } from 'node:v8';
import { isMainThread, Worker } from 'node:worker_threads';
import zlib from 'node:zlib';
import { parseGlb } from '../../../../packages/asset-build/src/packs/game/glbCodec';
import {
  packSharedWorldPropAtlas,
  packSharedWorldPropAtlasInPlace,
} from '../../../../packages/asset-build/src/packs/game/worldAtlas';
import { checkAtlasWork } from './support/atlaswork';
import { makeGlb } from './support/worldatlas';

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
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) raw.set(fill(x, y), y * (w * 4 + 1) + 1 + x * 4);
  }
  return encodeRawPng(w, h, 6, raw);
};

const parseGlbJson = (b: Uint8Array) =>
  JSON.parse(
    Buffer.from(b)
      .subarray(20, 20 + Buffer.from(b).readUInt32LE(12))
      .toString('utf8'),
  );

const validateAll = async (files: readonly { path: string; bytes: Uint8Array }[]) => {
  const validator = require('gltf-validator');
  const byPath = new Map(files.map((f) => [f.path, f.bytes]));
  for (const f of files.filter((x) => x.path.endsWith('.glb'))) {
    const base = path.posix.dirname(f.path);
    const res = await validator.validateBytes(f.bytes, {
      externalResourceFunction: async (uri: string) =>
        byPath.get(path.posix.normalize(path.posix.join(base, uri)))!,
    });
    assert.equal(
      res.issues.numErrors + res.issues.numWarnings,
      0,
      `${f.path}: ${JSON.stringify(res.issues)}`,
    );
  }
};

const packList = (list: Uint8Array[], maxAtlasSize?: number) =>
  packSharedWorldPropAtlas(
    list.map((bytes, i) => ({ path: `models/p${i}/p${i}.glb`, bytes })),
    maxAtlasSize ? { maxAtlasSize } : undefined,
  );

const checkSharedImages = async (
  baseA: Uint8Array,
  baseB: Uint8Array,
  mrPng: Uint8Array,
  normalPng: Uint8Array,
  uvs: number[],
) => {
  const materials = (basePng: Uint8Array, count: number) =>
    Array.from({ length: count }, (_, i) => ({
      basePng,
      mrPng,
      normalPng,
      uvs,
      filter: i % 2 === 0 ? (9728 as const) : (9729 as const),
    }));
  const props = [materials(baseA, 8), materials(baseB, 2)];
  const expected = packList(props.map((mats) => makeGlb(mats)));
  const decode = raster.decodePackPng;
  let decodeCalls = 0;
  const decoderExport = mock.getter(raster, 'decodePackPng', () => (bytes: Uint8Array) => {
    decodeCalls += 1;
    return decode(bytes);
  });
  try {
    const actual = packList(props.map((mats) => makeGlb(mats, false, true)));
    assert.equal(decodeCalls, 2 + 4 * 2, 'reuse opaque bases across both filter pages');
    assert.equal(actual.stats.propsPacked, 2);
    assert.equal(actual.stats.texturesMerged, 4, 'preserve slots for both samplers');
    assert.ok(actual.stats.hasMrAtlas && actual.stats.hasNormalAtlas);
    assert.deepEqual(actual, expected);
    await validateAll([...actual.files, ...actual.sharedTextures]);

    decodeCalls = 0;
    const tiled = makePng(16, 16, () => [10, 20, 30, 255]);
    const tiling = { basePng: tiled, mrPng: tiled, normalPng: tiled, uvs: uvs.map((v) => v * 2) };
    const rejectedPng = makePng(8, 8, () => [20, 30, 40, 128]);
    const mixedProps = props.map((mats) => [
      tiling,
      { ...mats[0]!, normalPng: rejectedPng },
      ...mats,
      { ...mats[0]!, basePng: rejectedPng },
    ]);
    const mixed = packList(mixedProps.map((mats) => makeGlb(mats, false, true)));
    assert.equal(
      decodeCalls,
      4 + 4 * 2,
      'skip tiling images and inspect shared rejected bases once',
    );
    assert.deepEqual(mixed.sharedTextures, expected.sharedTextures);
    await validateAll([...mixed.files, ...mixed.sharedTextures]);
  } finally {
    decoderExport.mock.restore();
  }
};

/** Track decoder-owned RGBA arrays, not compressed inputs or fixed atlas page buffers. */
const packWithPixelBudget = (inputs: Uint8Array[], capacity: number, maxImageBytes: number) => {
  class TrackedRgba extends Uint8Array {}
  const liveCount = () => queryObjects(TrackedRgba, { format: 'count' });
  const decode = raster.decodePackPng;
  let decodeCalls = 0;
  let peakBytes = 0;
  const decoderExport = mock.getter(raster, 'decodePackPng', () => (bytes: Uint8Array) => {
    // queryObjects collects garbage before enumerating reachable objects. This is a
    // deterministic ownership bound rather than RSS or a timing-sensitive GC heuristic.
    assert.ok(
      liveCount() * maxImageBytes <= capacity * capacity * 4,
      'retain at most one page of base pixels',
    );
    const decoded = decode(bytes);
    decodeCalls += 1;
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
    // Skip one oversized and two repeated bases. Only selected index 19 falls outside the first 16 cached bases.
    assert.equal(decodeCalls, inputs.length - 3 + 1 + packed.stats.texturesMerged * 2);
    return packed;
  } finally {
    decoderExport.mock.restore();
  }
};

const checkSelectedDecodeFailure = (inputs: Uint8Array[]) => {
  const targets = inputs.map((bytes, fileIndex) => ({
    ...parseGlb(bytes)!,
    fileIndex,
    path: `models/p${fileIndex}.glb`,
  }));
  const before = JSON.stringify(targets);
  const decode = raster.decodePackPng;
  let calls = 0;
  // Fail the MR decode after the first slot's base has already been blitted.
  const decoderExport = mock.getter(
    raster,
    'decodePackPng',
    () => (bytes: Uint8Array) => (++calls === inputs.length + 1 ? null : decode(bytes)),
  );
  try {
    assert.throws(
      () =>
        packSharedWorldPropAtlasInPlace(
          targets,
          targets.map((target) => target.path),
        ),
      /Unreadable atlas PNG/,
    );
    assert.equal(
      JSON.stringify(targets),
      before,
      'a selected decode failure must not rewrite props',
    );
  } finally {
    decoderExport.mock.restore();
  }
};

const checkCapacity = async () => {
  const solid = (w: number, h: number, color: number[]) =>
    raster.encodePackPng(
      w,
      h,
      Uint8Array.from({ length: w * h * 4 }, (_, i) => color[i % 4]!),
    );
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
  const hash = createHash('sha256');
  for (const file of [...selected, ...packed.sharedTextures])
    hash.update(file.path).update(file.bytes);
  // Golden produced by the pre-fix packer: selection, complete GLBs (including UVs), and PNGs.
  assert.equal(
    hash.digest('hex'),
    '87c3d0c6000987443d9f82b96e6ff6c770200d041c3b9e8ec50d076f9d23d1f7',
  );
  await validateAll([...selected, ...packed.sharedTextures]);
  checkSelectedDecodeFailure(inputs.slice(0, 3));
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

  checkAtlasWork();
  await checkCapacity();
  await checkSharedImages(texA, texB, mrA, nrmA, unitUvs);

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
  await validateAll([...packed.files, ...packed.sharedTextures]);

  const packAndCheck = async (list: Uint8Array[]) => {
    const r = packList(list);
    await validateAll([...r.files, ...r.sharedTextures]);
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
  await validateAll([...col.files, ...col.sharedTextures]);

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

// queryObjects scans the entire isolate. Keep prior CLI tests' retained modules and
// fixtures out of every ownership check, with startup and exit inside this file's deadline.
if (isMainThread) {
  const worker = new Worker(__filename, {
    execArgv: ['--require', require.resolve('../../../../scripts/tests/tsRegister')],
  });
  worker.once('exit', (code) => assert.equal(code, 0, 'atlas checks failed'));
} else {
  main().catch((err) => (console.error(err), (process.exitCode = 1)));
}
