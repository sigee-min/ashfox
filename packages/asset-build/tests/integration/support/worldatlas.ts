import {
  POM_BOUNDS_ATTRIBUTE,
  POM_BOUNDS_LAYOUT,
} from '../../../../../packages/library/sdk/spec/surface';
import { encodeGlbContainer } from '@ashfox/engine-core/exports/atlas';

export const makeGlb = (
  materials: Array<{
    basePng: Uint8Array;
    mrPng?: Uint8Array;
    normalPng?: Uint8Array;
    uvs: number[];
    pomDepthM?: number;
    chart?: number[];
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
      ...(m.pomDepthM !== undefined ? { extras: { pomDepthM: m.pomDepthM } } : {}),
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
          ...(m.chart
            ? {
                [POM_BOUNDS_ATTRIBUTE]: pushAcc(
                  u16(Array(4).fill(m.chart).flat()),
                  POM_BOUNDS_LAYOUT.componentType,
                  4,
                  POM_BOUNDS_LAYOUT.type,
                  34962,
                  { normalized: true },
                ),
              }
            : {}),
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

  const pad4 = (b: Buffer) =>
    b.length % 4 ? Buffer.concat([b, Buffer.alloc(4 - (b.length % 4))]) : b;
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
  return encodeGlbContainer(gltf, binFull);
};
import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { createHash } from 'node:crypto';

import {
  packSharedWorldPropAtlas,
  packSharedWorldPropAtlasInPlace,
} from '../../../../../packages/asset-build/src/packs/game/worldAtlas';
import type { GlbPrimitive } from '../../../../../packages/asset-build/src/packs/game/glbCodec';
const codec =
  require('../../../../../packages/asset-build/src/packs/game/glbCodec') as typeof import('../../../../../packages/asset-build/src/packs/game/glbCodec');
const raster =
  require('../../../../../packages/asset-build/src/packs/game/raster') as typeof import('../../../../../packages/asset-build/src/packs/game/raster');
const inspection =
  require('../../../../../packages/asset-build/src/packs/game/worldInspect') as typeof import('../../../../../packages/asset-build/src/packs/game/worldInspect');
const unit = [0, 0, 1, 0, 1, 1, 0, 1];
const png = (width: number, height: number, color: number, alpha = 255) => {
  const pixels = new Uint8Array(width * height * 4).fill(color);
  for (let i = 3; i < pixels.length; i += 4) pixels[i] = alpha;
  return raster.encodePackPng(width, height, pixels);
};
const file = (index: number, width: number, height: number, alpha = 255) => ({
  path: 'p' + index + '.glb',
  bytes: makeGlb([{ basePng: png(width, height, index, alpha), uvs: unit }]),
});
const checkPadding = () => {
  const selected = [file(1, 28, 12), file(2, 28, 12)];
  const options = { padding: 2, maxAtlasSize: 32 };
  const expected = packSharedWorldPropAtlas(selected, options);
  const skipped = [file(3, 29, 12), file(4, 12, 29), file(5, 28, 12, 128)];
  let decodes = 0;
  const decode = raster.decodePackPng;
  const spy = mock.getter(raster, 'decodePackPng', () => (bytes: Uint8Array) => {
    decodes++;
    return decode(bytes);
  });
  try {
    const actual = packSharedWorldPropAtlas([...skipped, ...selected], options);
    assert.equal(decodes, 3);
    assert.equal(actual.stats.propsPacked, 2);
    assert.deepEqual(actual.sharedTextures, expected.sharedTextures);
    assert.deepEqual(actual.files.slice(3), expected.files);
    skipped.forEach((f, i) => assert.equal(actual.files[i], f));
  } finally {
    spy.mock.restore();
  }
};
const checkGrouping = (count: number) => {
  const primitives = Array.from({ length: count }, () => ({
    material: 0,
    attributes: { TEXCOORD_0: 0 },
    extensions: {
      KHR_materials_variants: { mappings: [{ material: 1 }, { material: 0 }, { material: 1 }] },
    },
  }));
  const prop = sharedProp(0, 1, 1);
  const mesh = prop.gltf.meshes![0]!;
  const originals = mesh.primitives;
  mesh.primitives = [...primitives, ...originals];
  const atlas = inspection.createAtlasInspection(0, 32);
  const variants = new Set<GlbPrimitive>(primitives);
  const groups: Set<GlbPrimitive>[] = [];
  const add = Set.prototype.add;
  let additions = 0;
  const spy = mock.method(
    Set.prototype,
    'add',
    function (this: Set<GlbPrimitive>, value: GlbPrimitive) {
      if (variants.has(value)) additions++;
      if (value === primitives[0] && !this.has(value)) groups.push(this);
      return add.call(this, value);
    },
  );
  try {
    const eligible = inspection.inspectPropMaterials(prop, 0, atlas);
    assert.equal(additions, count * 4);
    // Both the default and variant materials reference unsupported extensions.
    assert.deepEqual(
      eligible.map((m) => m.matIndex),
      [2],
    );
    assert.equal(groups.length, 2);
    groups.forEach((group, index) => {
      assert.equal(group.size, count + 1);
      assert.ok(group.has(originals[index]!));
      [...group].slice(0, count).forEach((p, i) => assert.equal(p, primitives[i]));
    });
  } finally {
    spy.mock.restore();
  }
};
const sharedProp = (index: number, count: number, scale: number) => {
  const materials = [unit.map((v) => v * scale), unit, unit].map((uvs, i) => ({
    basePng: png(4, 4, i + index * 3),
    uvs,
  }));
  const prop = {
    ...codec.parseGlb(makeGlb(materials))!,
    fileIndex: index,
    path: 'p' + index + '.glb',
  };
  const primitives = prop.gltf.meshes![0]!.primitives;
  const first = primitives[0]!;
  primitives[1]!.attributes.TEXCOORD_0 = first.attributes.TEXCOORD_0!;
  prop.gltf.materials![1]!.pbrMetallicRoughness!.baseColorTexture!.extensions = {
    KHR_texture_transform: { scale: [-0.5, 0.5], offset: [1, 0] },
  };
  for (let i = 1; i < count; i++) primitives.push({ ...first });
  return prop;
};
const checkUvs = (count: number) => {
  const props = [sharedProp(0, count, 1), sharedProp(1, count, 2)];
  let reads = 0;
  const read = codec.scanVec2;
  const spy = mock.getter(codec, 'scanVec2', () => (...args: Parameters<typeof read>) => {
    reads++;
    return read(...args);
  });
  try {
    const result = packSharedWorldPropAtlasInPlace(
      props,
      props.map((p) => p.path),
    );
    assert.equal(reads, 8, 'four distinct accessor scans in inspection and four in rewrite');
    assert.equal(result.stats.texturesMerged, 5);
    assert.equal(result.stats.propsPacked, 2);
  } finally {
    spy.mock.restore();
  }
};

const orderByProp = () => {
  const inspect = inspection.inspectPropMaterials;
  // Control slot order independently of the PNG digest.
  return mock.getter(
    inspection,
    'inspectPropMaterials',
    () =>
      (...args: Parameters<typeof inspect>) =>
        inspect(...args).map((m) => ({ ...m, slotKey: String(m.propIndex).padStart(4, '0') })),
  );
};

const checkPageLimit = () => {
  const files = [file(1, 40, 8), file(2, 8, 8), file(3, 8, 8)];
  const original = files[0]!.bytes.slice();
  const order = orderByProp();
  const decode = raster.decodePackPng;
  const widths: number[] = [];
  const spy = mock.getter(raster, 'decodePackPng', () => (bytes: Uint8Array) => {
    const image = decode(bytes);
    widths.push(image!.width);
    return image;
  });
  try {
    const result = packSharedWorldPropAtlas(files, { padding: 0, maxAtlasSize: 48 });
    assert.deepEqual(widths, [8, 8]);
    assert.deepEqual(result.files[0]!.bytes, original);
    assert.equal(result.stats.propsPacked, 2);
  } finally {
    spy.mock.restore();
    order.mock.restore();
  }
};

// A full-height stack leaves a strip 32 pixels wide. All middle
// candidates fit by area, but only the final narrow fallback fits the strip.
const fragmented = (count: number) => {
  const height = 128 / count;
  const files = [
    ...Array.from({ length: count }, (_, i) => file(i, 96, height)),
    ...Array.from({ length: count }, (_, i) => file(i + count, 64, height / 2)),
    file(count * 2, 32, height),
  ];
  const pack = raster.packPaddedRects;
  let submitted = 0;
  let attempts = 0;
  const order = orderByProp();
  const spy = mock.getter(raster, 'packPaddedRects', () => (...args: Parameters<typeof pack>) => {
    attempts++;
    submitted += args[0].length;
    return pack(...args);
  });
  try {
    const result = packSharedWorldPropAtlas(files, { padding: 0, maxAtlasSize: 128 });
    assert.equal(result.stats.propsPacked, count + 1);
    for (let i = count; i < 2 * count; i++) assert.equal(result.files[i], files[i]);
    assert.notEqual(result.files.at(-1), files.at(-1));
    const hash = createHash('sha256');
    for (const f of [...result.files, ...result.sharedTextures]) hash.update(f.bytes);
    return { attempts, submitted, hash: hash.digest('hex') };
  } finally {
    order.mock.restore();
    spy.mock.restore();
  }
};
export const checkAtlasWork = () => {
  // A transparent base still carries usable data when referenced as an auxiliary.
  const transparent = png(4, 4, 12, 128);
  const shared = makeGlb(
    [
      { basePng: png(4, 4, 11), normalPng: transparent, uvs: unit },
      { basePng: transparent, uvs: unit },
    ],
    false,
    true,
  );
  const mixed = packSharedWorldPropAtlas([{ path: 'mixed.glb', bytes: shared }, file(3, 4, 4)]);
  assert.equal(mixed.stats.propsPacked, 2);
  assert.equal(mixed.stats.hasNormalAtlas, true);
  checkPadding();
  checkPageLimit();
  for (const count of [16, 32]) {
    checkGrouping(count);
    checkUvs(count);
    const run = fragmented(count);
    assert.deepEqual(fragmented(count), run);
    // All output GLBs and atlas bytes from the original full-repack implementation.
    assert.equal(
      run.hash,
      count === 16
        ? 'c554470f2bc8fa172080b25e7ce4b297e3cc143449654aec0b00757952ae8286'
        : 'bc4efb3ec2a79546f6eab93b6f1e9b86a22a23fd559757ff3bc7be63f6be5f14',
    );
    assert.ok(run.attempts <= Math.ceil(Math.log2(count)) + 2);
    assert.ok(run.submitted <= count * (Math.ceil(Math.log2(count)) + 3));
  }
};
