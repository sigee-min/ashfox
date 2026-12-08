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

interface TextureSource {
  readonly imageIndex: number;
  readonly filter: TextureFilter;
}

interface MaterialCandidate {
  readonly matIndex: number;
  readonly pbr: NonNullable<GlbMaterial['pbrMetallicRoughness']>;
  readonly transform?: GlbTextureTransform;
  readonly filter: TextureFilter;
  readonly sources: readonly [base: number, mr: number | undefined, normal: number | undefined];
}

interface ImageUse {
  lastMaterial: number;
  decoded?: EmbeddedPng | null;
}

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

const readTextureSource = (gltf: GlbJson, texIndex: number): TextureSource | null => {
  const tex = gltf.textures?.[texIndex];
  if (!tex || tex.source === undefined) return null;
  const filter = samplerFilter(
    tex.sampler !== undefined ? gltf.samplers?.[tex.sampler] : undefined,
  );
  return filter ? { imageIndex: tex.source, filter } : null;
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

const readAuxSource = (
  gltf: GlbJson,
  info: GlbTextureInfo | undefined,
  baseFilter: TextureFilter,
  baseTransform?: GlbTextureTransform,
): number | null | undefined => {
  if (!info) return undefined;
  if ((info.texCoord ?? 0) !== 0) return null;
  if (!sameUvTransform(baseTransform, info.extensions?.KHR_texture_transform)) return null;
  const texture = readTextureSource(gltf, info.index);
  if (!texture) return null;
  const { filter, imageIndex } = texture;
  return filter.magFilter === baseFilter.magFilter && filter.minFilter === baseFilter.minFilter
    ? imageIndex
    : null;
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

const readMaterialCandidate = (
  prop: PropRewriteTarget,
  matIndex: number,
  mat: GlbMaterial,
  primitives: readonly GlbPrimitive[],
): MaterialCandidate | null => {
  if (hasUnsupportedMaterialData(mat)) return null;
  const { gltf, binChunk } = prop;
  const pbr = mat.pbrMetallicRoughness;
  const baseInfo = pbr?.baseColorTexture;
  if (!pbr || !baseInfo || (baseInfo.texCoord ?? 0) !== 0) return null;
  const transform = baseInfo.extensions?.KHR_texture_transform;
  if (transform?.rotation) return null;
  if (!isSupportedOcclusion(mat.occlusionTexture, pbr.metallicRoughnessTexture, transform))
    return null;
  const base = readTextureSource(gltf, baseInfo.index);
  if (!base) return null;
  const mr = readAuxSource(gltf, pbr.metallicRoughnessTexture, base.filter, transform);
  const normal = readAuxSource(gltf, mat.normalTexture, base.filter, transform);
  if (mr === null || normal === null) return null;
  if (!allPrimitivesHaveUnitUvs(gltf, binChunk, primitives, transform)) return null;
  return { matIndex, pbr, transform, filter: base.filter, sources: [base.imageIndex, mr, normal] };
};

/** Classifies a prop sampler through the engine filter authority; unknown codes are ineligible. */
const samplerFilter = (sampler?: GlbSampler): TextureFilter | null =>
  readGltfTextureFilter(sampler?.magFilter, sampler?.minFilter);

const buildEligibleMaterial = (
  propIndex: number,
  candidate: MaterialCandidate,
  base: EmbeddedPng,
  mr?: EmbeddedPng,
  normal?: EmbeddedPng,
): EligibleMaterial => {
  const { matIndex, pbr, filter, transform } = candidate;
  const hasMr = mr !== undefined;
  const metallicFactor = pbr.metallicFactor ?? 1;
  const roughnessFactor = pbr.roughnessFactor ?? 1;
  const mrKey = mr ? mr.hash : `s:${metallicFactor}:${roughnessFactor}`;
  return {
    propIndex,
    matIndex,
    filter: textureFilterSampling(filter),
    slotKey: `${filter.magFilter}/${filter.minFilter}:${base.hash}:${mrKey}:${normal?.hash ?? ''}`,
    base: base.png,
    ...(mr ? { mr: mr.png } : {}),
    ...(normal ? { normal: normal.png } : {}),
    hasMr,
    ...(pbr.baseColorFactor ? { baseColorFactor: pbr.baseColorFactor } : {}),
    metallicFactor,
    roughnessFactor,
    ...(transform ? { transform } : {}),
  };
};

const readMatchingImage = (
  readImage: (source: number) => EmbeddedPng | null,
  source: number | undefined,
  base: DecodedPng,
): EmbeddedPng | null | undefined => {
  if (source === undefined) return undefined;
  const image = readImage(source);
  return image?.png.width === base.width && image.png.height === base.height ? image : null;
};

const decodeMaterialCandidate = (
  candidate: MaterialCandidate,
  propIndex: number,
  readImage: (source: number) => EmbeddedPng | null,
): EligibleMaterial | null => {
  const [baseSource, mrSource, normalSource] = candidate.sources;
  const base = readImage(baseSource);
  if (!base?.opaque) return null;
  const mr = readMatchingImage(readImage, mrSource, base.png);
  if (mr === null) return null;
  const normal = readMatchingImage(readImage, normalSource, base.png);
  if (normal === null) return null;
  return buildEligibleMaterial(propIndex, candidate, base, mr, normal);
};

const collectMaterialCandidates = (
  prop: PropRewriteTarget,
  primitivesByMaterial: ReadonlyMap<number, readonly GlbPrimitive[]>,
) => {
  const candidates: MaterialCandidate[] = [];
  const images = new Map<number, ImageUse>();
  (prop.gltf.materials ?? []).forEach((mat, matIndex) => {
    const candidate = readMaterialCandidate(
      prop,
      matIndex,
      mat,
      primitivesByMaterial.get(matIndex) ?? [],
    );
    if (!candidate) return;
    candidates.push(candidate);
    for (const source of candidate.sources) {
      if (source === undefined) continue;
      const use = images.get(source);
      if (use) use.lastMaterial = matIndex;
      else images.set(source, { lastMaterial: matIndex });
    }
  });
  return { candidates, images };
};

/** Inspect one GLB's opaque, non-tiling materials for shared atlas packing. */
export const inspectPropMaterials = (
  prop: PropRewriteTarget,
  propIndex: number,
  primitivesByMaterial: ReadonlyMap<number, readonly GlbPrimitive[]>,
): EligibleMaterial[] => {
  const { gltf, binChunk } = prop;
  const { candidates, images } = collectMaterialCandidates(prop, primitivesByMaterial);
  const readImage = (source: number) => {
    const use = images.get(source)!;
    if (use.decoded === undefined) use.decoded = readEmbeddedPng(gltf, binChunk, source);
    return use.decoded;
  };
  const eligible: EligibleMaterial[] = [];
  for (const candidate of candidates) {
    const material = decodeMaterialCandidate(candidate, propIndex, readImage);
    if (material) eligible.push(material);
    // Accepted materials own their pixels. Evict even when the final candidate was rejected.
    for (const source of candidate.sources) {
      if (source !== undefined && images.get(source)?.lastMaterial === candidate.matIndex)
        images.delete(source);
    }
  }
  return eligible;
};
