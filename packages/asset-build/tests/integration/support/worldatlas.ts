import assert from 'node:assert/strict';
import path from 'node:path';
import {
  POM_BOUNDS_ATTRIBUTE,
  POM_BOUNDS_LAYOUT,
} from '../../../../../packages/library/sdk/spec/surface';
import { encodeGlbContainer } from '@ashfox/engine-core/exports/atlas';
import {
  groupUvLayouts,
  scanVec2,
  type GlbJson,
} from '../../../../../packages/asset-build/src/packs/game/glbCodec';
import { encodePackPng } from '../../../../../packages/asset-build/src/packs/game/raster';
import { decodeViewBytes } from '../../../../../packages/asset-build/src/packs/game/glbView';

export const solidPng = (w: number, h: number, rgba: readonly [number, number, number, number]) =>
  encodePackPng(
    w,
    h,
    Uint8Array.from({ length: w * h * 4 }, (_, i) => rgba[i % 4]!),
  );

const validator = require('gltf-validator');

export const validateAllGlbs = async (
  files: readonly { readonly path: string; readonly bytes: Uint8Array }[],
): Promise<void> => {
  const byPath = new Map(files.map((f) => [f.path, f.bytes]));
  for (const f of files) {
    if (!f.path.endsWith('.glb')) continue;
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

export const readVec2Accessor = (gltf: GlbJson, bin: Uint8Array, index: number) => {
  const groups = groupUvLayouts(gltf, [index], () => {});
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
