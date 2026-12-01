'use strict';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  compileBundle,
  packSharedWorldPropAtlas,
  readGameAssetManifest,
  readSnapshot,
} from '@ashfox/asset-build';

const validator = require('gltf-validator');

const encodeRawPng = (w: number, h: number, ct: number, raw: Buffer, trns?: Buffer) => {
  const chunk = (type: string, data: Buffer) => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, 4, 'ascii');
    data.copy(out, 8);
    out.writeUInt32BE(zlib.crc32(out.subarray(4, 8 + data.length)) >>> 0, 8 + data.length);
    return out;
  };
  const ihdr = Buffer.from([0, 0, 0, w, 0, 0, 0, h, 8, ct, 0, 0, 0]);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  const parts = [Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr)];
  if (trns) parts.push(chunk('tRNS', trns));
  parts.push(chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0)));
  return new Uint8Array(Buffer.concat(parts));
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
    auxFilter?: 9728 | 9729;
    sparse?: boolean;
    sharePrevUv?: boolean;
    uvTransform?: { offset: [number, number]; scale: [number, number] };
  }>,
  skinned = false,
): Uint8Array => {
  const chunks: Buffer[] = [];
  let binLen = 0;
  const bufferViews: unknown[] = [];
  const accessors: unknown[] = [];
  const images: unknown[] = [];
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
  const pushFloats = (
    vals: number[],
    type: 'VEC2' | 'VEC3' | 'VEC4',
    extra: Record<string, unknown> = {},
  ) => {
    const buf = Buffer.alloc(vals.length * 4);
    vals.forEach((v, i) => buf.writeFloatLE(v, i * 4));
    const idx = accessors.length;
    accessors.push({
      bufferView: pushSlice(buf, 34962),
      componentType: 5126,
      count: vals.length / (type === 'VEC2' ? 2 : type === 'VEC3' ? 3 : 4),
      type,
      ...extra,
    });
    return idx;
  };
  const posAcc = pushFloats([0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0], 'VEC3', {
    min: [0, 0, 0],
    max: [1, 1, 0],
  });
  const nrmAcc = pushFloats([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1], 'VEC3');
  const tanAcc = pushFloats([1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1], 'VEC4');
  const idxBuf = Buffer.alloc(6 * 2);
  [0, 1, 2, 0, 2, 3].forEach((v, i) => idxBuf.writeUInt16LE(v, i * 2));
  const idxAcc = accessors.length;
  accessors.push({
    bufferView: pushSlice(idxBuf, 34963),
    componentType: 5123,
    count: 6,
    type: 'SCALAR',
  });
  let prevUvBv: number | undefined;

  materials.forEach((m, i) => {
    const f = m.filter ?? 9728;
    const mkSamp = (flt: 9728 | 9729) => (
      samplers.push({ magFilter: flt, minFilter: flt, wrapS: 10497, wrapT: 10497 }),
      samplers.length - 1
    );
    const sIdx = mkSamp(f);
    const auxS = m.auxFilter ? mkSamp(m.auxFilter) : sIdx;
    const addImgTex = (png: Uint8Array, name: string, samp = sIdx) => {
      const imgIdx =
        (images.push({ bufferView: pushSlice(Buffer.from(png)), mimeType: 'image/png', name }),
        images.length - 1);
      return (textures.push({ sampler: samp, source: imgIdx, name }), textures.length - 1);
    };
    const ext = m.uvTransform ? { extensions: { KHR_texture_transform: m.uvTransform } } : {};
    const baseTex = addImgTex(m.basePng, `base_${i}`);
    const mrTex = m.mrPng ? addImgTex(m.mrPng, `mr_${i}`, auxS) : undefined;
    const nrmTex = m.normalPng ? addImgTex(m.normalPng, `nrm_${i}`, auxS) : undefined;
    const ccTex = m.clearcoatPng ? addImgTex(m.clearcoatPng, `cc_${i}`) : undefined;
    const matIdx = gltfMats.length;
    gltfMats.push({
      name: `mat_${i}`,
      pbrMetallicRoughness: {
        baseColorTexture: { index: baseTex, ...ext },
        ...(m.baseColorFactor ? { baseColorFactor: m.baseColorFactor } : {}),
        ...(mrTex !== undefined ? { metallicRoughnessTexture: { index: mrTex, ...ext } } : {}),
        ...(m.omitFactors
          ? {}
          : {
              metallicFactor: m.metallicFactor ?? (mrTex !== undefined ? 1 : 0),
              roughnessFactor: m.roughnessFactor ?? (mrTex !== undefined ? 1 : 0.85),
            }),
      },
      ...(nrmTex !== undefined ? { normalTexture: { index: nrmTex, ...ext } } : {}),
      ...(mrTex !== undefined && m.occlusion !== false
        ? {
            occlusionTexture: {
              index: mrTex,
              ...ext,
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
          indices: { bufferView: pushSlice(Buffer.from([0, 0, 0, 0])), componentType: 5123 },
          values: { bufferView: pushSlice(Buffer.from([0, 0, 128, 63, 0, 0, 128, 63])) },
        }
      : undefined;
    let uvAcc: number;
    if (m.sharePrevUv && prevUvBv !== undefined) {
      uvAcc = accessors.length;
      accessors.push({
        bufferView: prevUvBv,
        componentType: 5126,
        count: m.uvs.length / 2,
        type: 'VEC2',
      });
    } else {
      uvAcc = pushFloats(m.uvs, 'VEC2', sparse ? { sparse } : {});
      prevUvBv = (accessors[uvAcc] as { bufferView: number }).bufferView;
    }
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
    });
  });

  const pad4 = (b: Buffer, f = 0) =>
    b.length % 4 ? Buffer.concat([b, Buffer.alloc(4 - (b.length % 4), f)]) : b;
  const binFull = pad4(Buffer.concat(chunks));
  const extUsed = new Set<string>();
  materials.forEach((m) => {
    if (m.uvTransform) extUsed.add('KHR_texture_transform');
    if (m.clearcoatPng) extUsed.add('KHR_materials_clearcoat');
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
    ...(skinned ? { skins: [{ joints: [0] }] } : {}),
  };
  const jsonFull = pad4(Buffer.from(JSON.stringify(gltf)), 0x20);
  const hdr = Buffer.alloc(12);
  hdr.writeUInt32LE(0x46546c67, 0);
  hdr.writeUInt32LE(2, 4);
  hdr.writeUInt32LE(28 + jsonFull.length + binFull.length, 8);
  const glbChunk = (tag: number, d: Buffer) => {
    const h = Buffer.alloc(8);
    h.writeUInt32LE(d.length, 0);
    h.writeUInt32LE(tag, 4);
    return Buffer.concat([h, d]);
  };
  return new Uint8Array(
    Buffer.concat([hdr, glbChunk(0x4e4f534a, jsonFull), glbChunk(0x004e4942, binFull)]),
  );
};

const parseGlbJson = (bytes: Uint8Array) =>
  JSON.parse(
    Buffer.from(bytes)
      .subarray(20, 20 + Buffer.from(bytes).readUInt32LE(12))
      .toString('utf8'),
  );

const validateAll = async (files: readonly { path: string; bytes: Uint8Array }[]) => {
  const byPath = new Map(files.map((f) => [f.path, f.bytes]));
  for (const f of files) {
    if (!f.path.endsWith('.glb')) continue;
    const baseDir = path.posix.dirname(f.path);
    const res = await validator.validateBytes(f.bytes, {
      externalResourceFunction: async (uri: string) => {
        const bytes = byPath.get(path.posix.normalize(path.posix.join(baseDir, uri)));
        if (!bytes) throw new Error(`Missing external resource ${uri}`);
        return bytes;
      },
    });
    assert.equal(res.issues.numErrors, 0, `${f.path}: ${JSON.stringify(res.issues)}`);
    assert.equal(res.issues.numWarnings, 0, `${f.path} warnings: ${JSON.stringify(res.issues)}`);
  }
};

const packList = (list: Uint8Array[], maxAtlasSize?: number) =>
  packSharedWorldPropAtlas(
    list.map((bytes, i) => ({ path: `models/p${i}/p${i}.glb`, bytes })),
    maxAtlasSize ? { maxAtlasSize } : undefined,
  );

const main = async () => {
  const texA = makePng(16, 16, (x) => [200, x * 10, 40, 255]);
  const texB = makePng(16, 16, (_, y) => [40, 180, y * 10, 255]);
  const texC = makePng(16, 16, () => [120, 90, 210, 255]);
  const mrA = makePng(16, 16, () => [255, 160, 20, 255]);
  const nrmA = makePng(16, 16, () => [130, 128, 255, 255]);
  const transparentPng = makePng(16, 16, () => [255, 0, 0, 128]);
  const unitUvs = [0, 0, 1, 0, 1, 1, 0, 1];
  const tilingUvs = [0, 0, 2, 0, 2, 2, 0, 2];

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
  assert.equal(outPropA.materials.length, 1, 'prop_a collapses 2 opaque materials into 1');
  assert.equal(outPropB.materials.length, 1);
  assert.equal(outPropA.images[0].uri, '../../shared/world_props_atlas.png');
  assert.equal(outPropB.images[0].uri, '../../shared/world_props_atlas.png');
  assert.equal(outPropA.samplers[0].wrapS, 33071);
  assert.equal(outPropA.samplers[0].magFilter, 9728);
  [tilingProp, alphaProp, skinnedCreature].forEach((b, i) =>
    assert.deepEqual(Buffer.from(packed.files[i + 2]!.bytes), Buffer.from(b)),
  );
  await validateAll([...packed.files, ...packed.sharedTextures]);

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
  const factoredPacked = packList([
    factoredPropA,
    makeGlb([{ basePng: texB, mrPng: mrA, uvs: unitUvs }]),
  ]);
  const fPbr = parseGlbJson(factoredPacked.files[0]!.bytes).materials[0].pbrMetallicRoughness;
  assert.deepEqual(fPbr.baseColorFactor, [0.8, 0.5, 0.2, 1]);
  assert.equal(fPbr.metallicFactor, 0.3);
  assert.equal(fPbr.roughnessFactor, 0.6);
  await validateAll([...factoredPacked.files, ...factoredPacked.sharedTextures]);

  const overflowPacked = packList([propA, propB], 32);
  assert.equal(overflowPacked.stats.propsPacked, 0, 'oversized group falls back cleanly');
  assert.deepEqual(Buffer.from(overflowPacked.files[0]!.bytes), Buffer.from(propA));

  // glTF omitted factors default to 1, factor-only emissive, extensions, tRNS, sparse excluded
  const defaultGlb = makeGlb([{ basePng: texA, uvs: unitUvs, omitFactors: true }]);
  const defPbr = parseGlbJson(packList([defaultGlb, propB]).files[0]!.bytes).materials[0]
    .pbrMetallicRoughness;
  assert.equal(defPbr.metallicFactor, 1, 'omitted glTF metallicFactor preserves default 1');
  assert.equal(defPbr.roughnessFactor, 1, 'omitted glTF roughnessFactor preserves default 1');

  const emissiveGlb = makeGlb([{ basePng: texA, uvs: unitUvs, emissiveFactor: [1, 0.2, 0] }]);
  const clearcoatGlb = makeGlb([{ basePng: texA, uvs: unitUvs, clearcoatPng: texB }]);
  const rgbRaw = Buffer.alloc((8 * 3 + 1) * 8, 20);
  for (let y = 0; y < 8; y += 1) rgbRaw[y * 25] = 0;
  rgbRaw[1] = rgbRaw[2] = rgbRaw[3] = 10;
  const trnsProp = makeGlb([
    { basePng: encodeRawPng(8, 8, 2, rgbRaw, Buffer.from([0, 10, 0, 10, 0, 10])), uvs: unitUvs },
  ]);
  const sparseProp = makeGlb([{ basePng: texA, uvs: [0, 0, 0, 0, 0, 0, 0, 0], sparse: true }]);
  const mixAuxProp = makeGlb([
    { basePng: texA, normalPng: nrmA, uvs: unitUvs, filter: 9728, auxFilter: 9729 },
  ]);
  const guardRes = packList([emissiveGlb, clearcoatGlb, trnsProp, sparseProp, mixAuxProp, propB]);
  assert.equal(
    guardRes.stats.propsPacked,
    0,
    'emissive, extensions, tRNS, sparse, auxFilter excluded',
  );
  assert.deepEqual(Buffer.from(guardRes.files[0]!.bytes), Buffer.from(emissiveGlb));

  const collided = packSharedWorldPropAtlas([
    { path: 'shared/world_props_atlas.png', bytes: texA },
    { path: 'models/a/a.glb', bytes: propA },
    { path: 'models/b/b.glb', bytes: propB },
  ]);
  assert.ok(collided.sharedTextures.some((t) => t.path === 'shared/world_props_atlas_2.png'));
  await validateAll([...collided.files, ...collided.sharedTextures]);

  // Preserve extension texture refs and shared UV buffer bytes on skipped materials in mixed GLBs
  const mixedGlb = makeGlb([
    { basePng: texA, uvs: unitUvs },
    { basePng: texC, uvs: unitUvs, clearcoatPng: texB, sharePrevUv: true },
  ]);
  const mixedRes = packList([mixedGlb, propB]);
  const outMx = parseGlbJson(mixedRes.files[0]!.bytes);
  const ccIdx = outMx.materials[1].extensions.KHR_materials_clearcoat.clearcoatTexture.index;
  assert.ok(ccIdx < outMx.textures.length);
  const mxBinStart = 28 + Buffer.from(mixedRes.files[0]!.bytes).readUInt32LE(12);
  const skipBv =
    outMx.bufferViews[
      outMx.accessors[outMx.meshes[0].primitives[1].attributes.TEXCOORD_0].bufferView
    ];
  assert.equal(
    Buffer.from(mixedRes.files[0]!.bytes).readFloatLE(mxBinStart + (skipBv.byteOffset ?? 0)),
    0,
  );
  await validateAll([...mixedRes.files, ...mixedRes.sharedTextures]);

  const occRes = packList([
    makeGlb([{ basePng: texA, mrPng: mrA, uvs: unitUvs, occlusion: false }]),
    makeGlb([{ basePng: texB, mrPng: mrA, uvs: unitUvs, occlusion: { strength: 0 } }]),
  ]);
  assert.equal(parseGlbJson(occRes.files[0]!.bytes).materials[0].occlusionTexture, undefined);
  assert.equal(parseGlbJson(occRes.files[1]!.bytes).materials[0].occlusionTexture.strength, 0);
  await validateAll([...occRes.files, ...occRes.sharedTextures]);

  // Real compiled Ashfox static props round-trip
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-worldatlas-'));
  try {
    const root = path.resolve(__dirname, '../../../..');
    const project = path.join(temp, 'project');
    const cfg = path.join(project, '.ashfoxworkspace');
    fs.mkdirSync(path.join(project, 'assets/models'), { recursive: true });
    const propNames = ['rune_bricks', 'concrete_barrier', 'town_signpost'];
    for (const m of propNames) {
      fs.copyFileSync(
        path.join(root, 'showcase/assets/models', `${m}.ashfox`),
        path.join(project, 'assets/models', `${m}.ashfox`),
      );
    }
    fs.writeFileSync(
      cfg,
      JSON.stringify({
        format: 'ashfox-workspace',
        version: 2,
        name: 'world-atlas-real',
        packages: [
          {
            name: 'props',
            root: 'assets/models',
            manifest: {
              format: 'ashfox-package',
              version: 1,
              entries: propNames.map((name) => ({ name, path: `${name}.ashfox` })),
              modules: [],
              dependencies: [],
            },
          },
        ],
        include: ['assets/**/*.ashfox'],
        ignore: [],
        build: { directory: 'dist/build' },
        exports: propNames.map((n) => ({
          name: n,
          entry: { packageName: 'props', entryName: n },
          format: 'glb',
          encoding: 'portable',
          directory: `dist/${n}`,
        })),
        packs: [
          {
            name: 'world_props_pack',
            format: 'game_assets',
            directory: 'dist/game',
            archive: false,
            audio: 'wav',
            unitsPerMeter: 1,
            pixelsPerUnit: 16,
            spriteFilter: 'nearest',
            assets: propNames.map((n) => ({ id: `prop.${n}`, source: n, path: `models/${n}` })),
          },
        ],
      }),
    );
    const bundle = await compileBundle(readSnapshot(cfg), 'test-toolchain');
    const packPrefix = 'assets/world_props_pack/game-assets/';
    const packFiles = bundle.artifacts
      .filter((a) => a.path.startsWith(packPrefix))
      .map((a) => ({ path: a.path.slice(packPrefix.length), bytes: a.bytes }));
    const assetsJson = Buffer.from(packFiles.find((f) => f.path === 'assets.json')!.bytes);
    const packManifest = readGameAssetManifest(JSON.parse(assetsJson.toString('utf8')));
    assert.ok(
      (packManifest.sharedTextures ?? []).some((t) => t.path === 'shared/world_props_atlas.png'),
    );
    await validateAll(packFiles);
    const realPacked = packSharedWorldPropAtlas(
      bundle.artifacts.filter(
        (a) => a.path.endsWith('.glb') && !a.path.startsWith('assets/world_props_pack/'),
      ),
    );
    assert.ok(realPacked.stats.propsPacked >= 2 && realPacked.stats.texturesMerged >= 2);
    await validateAll([...realPacked.files, ...realPacked.sharedTextures]);
    console.log(
      `world prop atlas ok: ${realPacked.stats.propsPacked} real props merged ${realPacked.stats.texturesMerged} textures into ${realPacked.stats.atlasWidth}x${realPacked.stats.atlasHeight} shared/world_props_atlas.png (materials ${realPacked.stats.materialsBefore} -> ${realPacked.stats.materialsAfter}, gltf-validator 0 errors/warnings)`,
    );
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
};

main().catch((err) => (console.error(err), (process.exitCode = 1)));
