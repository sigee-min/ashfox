'use strict';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mock } from 'node:test';
import zlib from 'node:zlib';
import { packSharedWorldPropAtlas } from '@ashfox/asset-build';

const validator = require('gltf-validator');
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

const makeGlb = (
  materials: Array<{
    basePng: Uint8Array;
    mrPng?: Uint8Array;
    normalPng?: Uint8Array;
    uvs: number[];
    filter?: 9728 | 9729;
    baseColorFactor?: [number, number, number, number];
    metallicFactor?: number;
    roughnessFactor?: number;
    omitFactors?: boolean;
    emissiveFactor?: [number, number, number];
    occlusion?: false | { strength?: number };
    clearcoatPng?: Uint8Array;
    minFilter?: 9728 | 9729;
    auxFilter?: 9728 | 9729;
    ushortUv?: boolean;
    variantNext?: boolean;
    variantMat?: number;
    variantOnly?: boolean;
    sparse?: boolean;
    sharePrevUv?: boolean;
  }>,
  skinned = false,
  shareImages = false,
): Uint8Array => {
  const chunks: Buffer[] = [];
  let binLen = 0;
  const bufferViews: unknown[] = [];
  const accessors: unknown[] = [];
  const images: unknown[] = [];
  const imageByPng = new Map<Uint8Array, number>();
  const samplers: unknown[] = [];
  const textures: unknown[] = [];
  const gltfMats: unknown[] = [];
  const primitives: unknown[] = [];
  const pushSlice = (data: Buffer, target?: number) => {
    while (binLen % 4 !== 0) {
      chunks.push(Buffer.from([0]));
      binLen += 1;
    }
    const idx = bufferViews.length;
    bufferViews.push({
      buffer: 0,
      byteOffset: binLen,
      byteLength: data.length,
      ...(target ? { target } : {}),
    });
    chunks.push(data);
    binLen += data.length;
    return idx;
  };
  const f32 = (a: number[]) => Buffer.from(new Float32Array(a).buffer);
  const u16 = (a: number[]) => Buffer.from(new Uint16Array(a).buffer);
  const pushAcc = (
    data: Buffer,
    ct: number,
    count: number,
    type: string,
    target = 34962,
    extra = {},
  ) => (
    accessors.push({
      bufferView: pushSlice(data, target),
      componentType: ct,
      count,
      type,
      ...extra,
    }),
    accessors.length - 1
  );
  const posAcc = pushAcc(f32([0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0]), 5126, 4, 'VEC3', 34962, {
    min: [0, 0, 0],
    max: [1, 1, 0],
  });
  const nrmAcc = pushAcc(f32([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]), 5126, 4, 'VEC3');
  const tanAcc = pushAcc(f32([1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1]), 5126, 4, 'VEC4');
  const idxAcc = pushAcc(u16([0, 1, 2, 0, 2, 3]), 5123, 6, 'SCALAR', 34963);
  let prevUvBv: number | undefined;

  materials.forEach((m, i) => {
    const f = m.filter ?? 9728;
    const mkSamp = (flt: 9728 | 9729, min = flt) => (
      samplers.push({ magFilter: flt, minFilter: min, wrapS: 10497, wrapT: 10497 }),
      samplers.length - 1
    );
    const sIdx = mkSamp(f, m.minFilter ?? f);
    const auxS = m.auxFilter ? mkSamp(m.auxFilter) : sIdx;
    const addImgTex = (png: Uint8Array, name: string, samp = sIdx) => {
      let imgIdx = imageByPng.get(png);
      if (imgIdx === undefined) {
        imgIdx = images.length;
        images.push({ bufferView: pushSlice(Buffer.from(png)), mimeType: 'image/png', name });
        if (shareImages) imageByPng.set(png, imgIdx);
      }
      return (textures.push({ sampler: samp, source: imgIdx, name }), textures.length - 1);
    };
    const baseTex = addImgTex(m.basePng, `base_${i}`);
    const mrTex = m.mrPng ? addImgTex(m.mrPng, `mr_${i}`, auxS) : undefined;
    const nrmTex = m.normalPng ? addImgTex(m.normalPng, `nrm_${i}`, auxS) : undefined;
    const ccTex = m.clearcoatPng ? addImgTex(m.clearcoatPng, `cc_${i}`) : undefined;
    const matIdx = gltfMats.length;
    gltfMats.push({
      name: `mat_${i}`,
      pbrMetallicRoughness: {
        baseColorTexture: { index: baseTex },
        ...(m.baseColorFactor ? { baseColorFactor: m.baseColorFactor } : {}),
        ...(mrTex !== undefined ? { metallicRoughnessTexture: { index: mrTex } } : {}),
        ...(m.omitFactors
          ? {}
          : {
              metallicFactor: m.metallicFactor ?? (mrTex !== undefined ? 1 : 0),
              roughnessFactor: m.roughnessFactor ?? (mrTex !== undefined ? 1 : 0.85),
            }),
      },
      ...(nrmTex !== undefined ? { normalTexture: { index: nrmTex } } : {}),
      ...(mrTex !== undefined && m.occlusion !== false
        ? {
            occlusionTexture: {
              index: mrTex,
              ...(typeof m.occlusion === 'object' && m.occlusion.strength !== undefined
                ? { strength: m.occlusion.strength }
                : {}),
            },
          }
        : {}),
      ...(m.emissiveFactor ? { emissiveFactor: m.emissiveFactor } : {}),
      ...(ccTex !== undefined
        ? {
            extensions: {
              KHR_materials_clearcoat: { clearcoatFactor: 1, clearcoatTexture: { index: ccTex } },
            },
          }
        : {}),
    });
    const sparse = m.sparse
      ? {
          count: 1,
          indices: { bufferView: pushSlice(u16([0, 0])), componentType: 5123 },
          values: { bufferView: pushSlice(f32([1, 1])) },
        }
      : undefined;
    const uvBv =
      m.sharePrevUv && prevUvBv !== undefined
        ? prevUvBv
        : pushSlice(m.ushortUv ? u16(m.uvs.map((v) => Math.round(v * 65535))) : f32(m.uvs), 34962);
    if (!m.sharePrevUv && !m.ushortUv) prevUvBv = uvBv;
    const uvExtra = m.ushortUv
      ? { normalized: true, min: [0, 0], max: [65535, 65535] }
      : sparse
        ? { sparse }
        : {};
    const uvAcc =
      (accessors.push({
        bufferView: uvBv,
        componentType: m.ushortUv ? 5123 : 5126,
        count: m.uvs.length / 2,
        type: 'VEC2',
        ...uvExtra,
      }),
      accessors.length - 1);
    if (!m.variantOnly) {
      const varTarget = m.variantMat ?? (m.variantNext ? matIdx + 1 : undefined);
      const primExts =
        varTarget !== undefined
          ? {
              extensions: {
                KHR_materials_variants: { mappings: [{ material: varTarget, variants: [0] }] },
              },
            }
          : {};
      primitives.push({
        attributes: {
          POSITION: posAcc,
          NORMAL: nrmAcc,
          ...(nrmTex !== undefined ? { TANGENT: tanAcc } : {}),
          TEXCOORD_0: uvAcc,
        },
        indices: idxAcc,
        material: matIdx,
        mode: 4,
        ...primExts,
      });
    }
  });

  const pad4 = (b: Buffer, f = 0) =>
    b.length % 4 ? Buffer.concat([b, Buffer.alloc(4 - (b.length % 4), f)]) : b;
  const binFull = pad4(Buffer.concat(chunks));
  const extUsed = new Set<string>();
  let hasVariants = false;
  materials.forEach((m) => {
    if (m.clearcoatPng) extUsed.add('KHR_materials_clearcoat');
    if (m.variantNext || m.variantMat !== undefined) {
      extUsed.add('KHR_materials_variants');
      hasVariants = true;
    }
  });
  const gltf: Record<string, unknown> = {
    asset: { version: '2.0', generator: 'test' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0, name: 'root' }],
    meshes: [{ name: 'mesh', primitives }],
    buffers: [{ byteLength: binFull.length }],
    bufferViews,
    accessors,
    images,
    samplers,
    textures,
    materials: gltfMats,
    ...(extUsed.size ? { extensionsUsed: [...extUsed] } : {}),
    ...(hasVariants
      ? { extensions: { KHR_materials_variants: { variants: [{ name: 'v0' }] } } }
      : {}),
    ...(skinned ? { skins: [{ joints: [0] }] } : {}),
  };
  const [jFull, bFull] = [pad4(Buffer.from(JSON.stringify(gltf)), 0x20), binFull];
  const out = Buffer.alloc(28 + jFull.length + bFull.length);
  [0x46546c67, 2, out.length, jFull.length, 0x4e4f534a].forEach((v, k) =>
    out.writeUInt32LE(v, k * 4),
  );
  jFull.copy(out, 20);
  out.writeUInt32LE(bFull.length, 20 + jFull.length);
  out.writeUInt32LE(0x004e4942, 24 + jFull.length);
  bFull.copy(out, 28 + jFull.length);
  return new Uint8Array(out);
};

const parseGlbJson = (b: Uint8Array) =>
  JSON.parse(
    Buffer.from(b)
      .subarray(20, 20 + Buffer.from(b).readUInt32LE(12))
      .toString('utf8'),
  );

const validateAll = async (files: readonly { path: string; bytes: Uint8Array }[]) => {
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
  const decode = mock.fn(raster.decodePackPng);
  const decoderExport = mock.getter(raster, 'decodePackPng', () => decode);
  try {
    const actual = packList(props.map((mats) => makeGlb(mats, false, true)));
    assert.equal(decode.mock.callCount(), 6, 'decode three distinct images per GLB');
    assert.equal(actual.stats.propsPacked, 2);
    assert.equal(actual.stats.texturesMerged, 4, 'preserve slots for both samplers');
    assert.ok(actual.stats.hasMrAtlas && actual.stats.hasNormalAtlas);
    assert.deepEqual(actual, expected);
    await validateAll([...actual.files, ...actual.sharedTextures]);

    decode.mock.resetCalls();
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
      decode.mock.callCount(),
      8,
      'skip tiling images and decode shared rejected images once',
    );
    assert.deepEqual(mixed.sharedTextures, expected.sharedTextures);
    await validateAll([...mixed.files, ...mixed.sharedTextures]);
  } finally {
    decoderExport.mock.restore();
  }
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

main().catch((err) => (console.error(err), (process.exitCode = 1)));
