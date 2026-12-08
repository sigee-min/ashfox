import {
  readGltfTextureFilter,
  textureFilterSampling,
  type TextureFilter,
} from '@ashfox/engine-core';
import { digest } from '../../shared/digest';
import {
  readVec2Accessor,
  type GlbJson,
  type GlbMaterial,
  type GlbPrimitive,
  type GlbSampler,
  type GlbTextureInfo,
  type GlbTextureTransform,
} from './glbCodec';
import { decodePackPng, isOpaqueRgba, type DecodedPng } from './raster';
import type { PropRewriteTarget } from './worldRewrite';

export interface EligibleMaterial {
  readonly propIndex: number;
  readonly matIndex: number;
  readonly filter: 'nearest' | 'linear';
  readonly slotKey: string;
  readonly base: DecodedPng;
  readonly mr?: DecodedPng;
  readonly normal?: DecodedPng;
  readonly hasMr: boolean;
  readonly baseColorFactor?: readonly [number, number, number, number];
  readonly metallicFactor: number;
  readonly roughnessFactor: number;
  readonly transform?: GlbTextureTransform;
}

const UV_EPS = 1e-4;

interface EmbeddedPng {
  readonly png: DecodedPng;
  readonly hash: string;
  readonly opaque: boolean;
}

interface EmbeddedTexture {
  readonly image: EmbeddedPng;
  readonly filter: TextureFilter;
}

type ReadEmbeddedTexture = (texIndex: number) => EmbeddedTexture | null;

const readEmbeddedPng = (
  gltf: GlbJson,
  binChunk: Uint8Array,
  imageIndex: number,
): EmbeddedPng | null => {
  const img = gltf.images?.[imageIndex];
  if (!img || img.bufferView === undefined || img.mimeType !== 'image/png') return null;
  const bv = gltf.bufferViews?.[img.bufferView];
  if (!bv || (bv.buffer ?? 0) !== 0 || bv.extensions?.EXT_meshopt_compression) return null;
  const start = bv.byteOffset ?? 0;
  const bytes = binChunk.subarray(start, start + bv.byteLength);
  const png = decodePackPng(bytes);
  if (!png) return null;
  let opaque: boolean | undefined;
  return {
    png,
    hash: digest(bytes),
    get opaque() {
      return (opaque ??= isOpaqueRgba(png.rgba));
    },
  };
};

/** Share image inspection within one GLB while resolving the sampler on each texture. */
const createEmbeddedTextureReader = (gltf: GlbJson, binChunk: Uint8Array): ReadEmbeddedTexture => {
  const images = new Map<number, EmbeddedPng | null>();
  return (texIndex) => {
    const tex = gltf.textures?.[texIndex];
    if (!tex || tex.source === undefined) return null;
    const filter = samplerFilter(
      tex.sampler !== undefined ? gltf.samplers?.[tex.sampler] : undefined,
    );
    if (!filter) return null;
    let image = images.get(tex.source);
    if (image === undefined) {
      image = readEmbeddedPng(gltf, binChunk, tex.source);
      images.set(tex.source, image);
    }
    return image ? { image, filter } : null;
  };
};

const sameUvTransform = (a?: GlbTextureTransform, b?: GlbTextureTransform): boolean => {
  if (!a && !b) return true;
  if (!a || !b) return false;
  const ao = a.offset ?? [0, 0];
  const bo = b.offset ?? [0, 0];
  const as = a.scale ?? [1, 1];
  const bs = b.scale ?? [1, 1];
  return (
    ao[0] === bo[0] &&
    ao[1] === bo[1] &&
    as[0] === bs[0] &&
    as[1] === bs[1] &&
    (a.rotation ?? 0) === (b.rotation ?? 0)
  );
};

const isUnitUv = (u: number, v: number): boolean =>
  Number.isFinite(u) &&
  Number.isFinite(v) &&
  u >= -UV_EPS &&
  u <= 1 + UV_EPS &&
  v >= -UV_EPS &&
  v <= 1 + UV_EPS;

const primitiveHasUnitUvs = (
  gltf: GlbJson,
  binChunk: Uint8Array,
  prim: GlbPrimitive,
  ox: number,
  oy: number,
  sx: number,
  sy: number,
): boolean => {
  if (prim.extensions && Object.keys(prim.extensions).length > 0) return false;
  const uvAccIdx = prim.attributes.TEXCOORD_0;
  if (uvAccIdx === undefined || prim.attributes.TEXCOORD_1 !== undefined) return false;
  const uvs = readVec2Accessor(gltf, binChunk, uvAccIdx);
  if (!uvs) return false;
  for (let i = 0; i < uvs.length; i += 2) {
    if (!isUnitUv(uvs[i]! * sx + ox, uvs[i + 1]! * sy + oy)) return false;
  }
  return true;
};

const allPrimitivesHaveUnitUvs = (
  gltf: GlbJson,
  binChunk: Uint8Array,
  primitives: readonly GlbPrimitive[],
  transform?: GlbTextureTransform,
): boolean => {
  if (primitives.length === 0) return false;
  const ox = transform?.offset?.[0] ?? 0;
  const oy = transform?.offset?.[1] ?? 0;
  const sx = transform?.scale?.[0] ?? 1;
  const sy = transform?.scale?.[1] ?? 1;
  return primitives.every((prim) => primitiveHasUnitUvs(gltf, binChunk, prim, ox, oy, sx, sy));
};

const readAuxMap = (
  readTexture: ReadEmbeddedTexture,
  info: GlbTextureInfo | undefined,
  base: EmbeddedTexture,
  baseTransform?: GlbTextureTransform,
): EmbeddedPng | null | undefined => {
  if (!info) return undefined;
  if ((info.texCoord ?? 0) !== 0) return null;
  if (!sameUvTransform(baseTransform, info.extensions?.KHR_texture_transform)) return null;
  const texture = readTexture(info.index);
  if (!texture) return null;
  const { image, filter } = texture;
  if (image.png.width !== base.image.png.width || image.png.height !== base.image.png.height)
    return null;
  if (filter.magFilter !== base.filter.magFilter || filter.minFilter !== base.filter.minFilter)
    return null;
  return image;
};

const hasUnsupportedMaterialData = (mat: GlbMaterial): boolean =>
  Boolean(
    (mat.alphaMode && mat.alphaMode !== 'OPAQUE') ||
    (mat.extensions && Object.keys(mat.extensions).length > 0) ||
    mat.emissiveTexture ||
    mat.emissiveFactor?.some((v) => v !== 0) ||
    mat.extras?.ashfoxBlendMode,
  );

const isSupportedOcclusion = (
  occlusion: GlbTextureInfo | undefined,
  mr: GlbTextureInfo | undefined,
  baseTransform?: GlbTextureTransform,
): boolean => {
  if (!occlusion) return true;
  if (!mr || occlusion.index !== mr.index || (occlusion.texCoord ?? 0) !== 0) return false;
  return sameUvTransform(baseTransform, occlusion.extensions?.KHR_texture_transform);
};

const isEligibleOpaqueMaterial = (mat: GlbMaterial): GlbTextureInfo | null => {
  if (hasUnsupportedMaterialData(mat)) return null;
  const pbr = mat.pbrMetallicRoughness;
  const baseInfo = pbr?.baseColorTexture;
  if (!baseInfo || (baseInfo.texCoord ?? 0) !== 0) return null;
  const transform = baseInfo.extensions?.KHR_texture_transform;
  if (transform?.rotation) return null;
  if (!isSupportedOcclusion(mat.occlusionTexture, pbr?.metallicRoughnessTexture, transform)) {
    return null;
  }
  return baseInfo;
};

/** Classifies a prop sampler through the engine filter authority; unknown codes are ineligible. */
const samplerFilter = (sampler?: GlbSampler): TextureFilter | null =>
  readGltfTextureFilter(sampler?.magFilter, sampler?.minFilter);

const buildEligibleMaterial = (
  propIndex: number,
  matIndex: number,
  pbr: NonNullable<GlbMaterial['pbrMetallicRoughness']>,
  base: EmbeddedTexture,
  mr?: EmbeddedPng,
  normal?: EmbeddedPng,
  transform?: GlbTextureTransform,
): EligibleMaterial => {
  const hasMr = mr !== undefined;
  const metallicFactor = pbr.metallicFactor ?? 1;
  const roughnessFactor = pbr.roughnessFactor ?? 1;
  const mrKey = mr ? mr.hash : `s:${metallicFactor}:${roughnessFactor}`;
  const { image, filter } = base;
  return {
    propIndex,
    matIndex,
    filter: textureFilterSampling(filter),
    slotKey: `${filter.magFilter}/${filter.minFilter}:${image.hash}:${mrKey}:${normal?.hash ?? ''}`,
    base: image.png,
    ...(mr ? { mr: mr.png } : {}),
    ...(normal ? { normal: normal.png } : {}),
    hasMr,
    ...(pbr.baseColorFactor ? { baseColorFactor: pbr.baseColorFactor } : {}),
    metallicFactor,
    roughnessFactor,
    ...(transform ? { transform } : {}),
  };
};

/** Inspect one GLB's opaque, non-tiling materials for shared atlas packing. */
export const createPropMaterialInspector = (prop: PropRewriteTarget, propIndex: number) => {
  const { gltf, binChunk } = prop;
  const readTexture = createEmbeddedTextureReader(gltf, binChunk);
  return (
    matIndex: number,
    mat: GlbMaterial,
    primitives: readonly GlbPrimitive[],
  ): EligibleMaterial | null => {
    const baseInfo = isEligibleOpaqueMaterial(mat);
    if (!baseInfo) return null;
    const pbr = mat.pbrMetallicRoughness!;
    const transform = baseInfo.extensions?.KHR_texture_transform;
    const base = readTexture(baseInfo.index);
    if (!base?.image.opaque) return null;
    const mr = readAuxMap(readTexture, pbr.metallicRoughnessTexture, base, transform);
    const normal = readAuxMap(readTexture, mat.normalTexture, base, transform);
    if (mr === null || normal === null) return null;
    if (!allPrimitivesHaveUnitUvs(gltf, binChunk, primitives, transform)) return null;
    return buildEligibleMaterial(propIndex, matIndex, pbr, base, mr, normal, transform);
  };
};
