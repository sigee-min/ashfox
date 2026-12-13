import {
  POM_BOUNDS_ATTRIBUTE,
  POM_BOUNDS_LAYOUT,
  validPomDepth,
} from '../../../../library/sdk/spec/surface';
import {
  maxAtlasPageSize,
  readGltfTextureFilter,
  readPngBytesDimensions,
  textureFilterSampling,
  validatePngBytes,
  type TextureFilter,
} from '@ashfox/engine-core/exports/atlas';
import { digest } from '../../shared/digest';
import {
  groupUvLayouts,
  scanVec2,
  scanChartBounds,
  type GlbJson,
  type UvLayout,
  type GlbMaterial,
  type GlbPrimitive,
  type GlbSampler,
  type GlbTextureInfo,
  type GlbTextureTransform,
} from './glbCodec';
import { decodeViewBytes, embeddedPngBytes, rangeKey } from './glbView';
import { decodePackPng, isOpaqueRgba, type DecodedPng } from './raster';
import type { PropRewriteTarget } from './worldRewrite';

export interface EligibleMaterial {
  readonly propIndex: number;
  readonly matIndex: number;
  readonly filter: 'nearest' | 'linear';
  readonly slotKey: string;
  readonly base: EmbeddedPng;
  readonly mr?: EmbeddedPng;
  readonly normal?: EmbeddedPng;
  readonly hasMr: boolean;
  readonly baseColorFactor?: readonly [number, number, number, number];
  readonly metallicFactor: number;
  readonly roughnessFactor: number;
  readonly transform?: GlbTextureTransform;
}

const UV_EPS = 1e-4;

interface EmbeddedPng {
  /** View of the encoded PNG in the original GLB, never a decoded pixel buffer. */
  readonly bytes: Uint8Array;
  readonly width: number;
  readonly height: number;
  readonly hash: string;
  readonly opaque: boolean | undefined;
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

// Share at most one page of opaque bases across both filters. Overflow images
// retain just their encoded view and are decoded again only if selected.
const createPixelCache = (maxAtlasSize: number) => {
  const cache = new Map<string, DecodedPng>();
  let remaining = maxAtlasSize * maxAtlasSize * 4;
  const pixels = (hash: string) => cache.get(hash);
  const opaqueBase = (bytes: Uint8Array, hash: string) => {
    if (cache.has(hash)) return true;
    const png = decodePackPng(bytes);
    if (!png) return null;
    if (!isOpaqueRgba(png.rgba)) return false;
    if (png.rgba.byteLength <= remaining) {
      cache.set(hash, png);
      remaining -= png.rgba.byteLength;
    }
    return true;
  };
  return { pixels, opaqueBase, clear: () => cache.clear() };
};
export const createAtlasInspection = (padding: number, limit: number) => {
  const maxAtlasSize = maxAtlasPageSize(limit);
  const { pixels, opaqueBase, clear } = createPixelCache(maxAtlasSize);
  const metadata = (bytes: Uint8Array) => {
    const size = readPngBytesDimensions(bytes);
    if (
      !size ||
      size.width + 2 * padding > maxAtlasSize ||
      size.height + 2 * padding > maxAtlasSize
    )
      return null;
    return { bytes, ...size, key: rangeKey(bytes) };
  };
  const inspect = (
    source: NonNullable<ReturnType<typeof metadata>>,
    needsOpacity: boolean,
  ): EmbeddedPng | null => {
    const { bytes, width, height } = source;
    const hash = digest(bytes);
    if (!needsOpacity)
      return validatePngBytes(bytes) ? { bytes, width, height, hash, opaque: undefined } : null;
    const opaque = opaqueBase(bytes, hash);
    return opaque === null ? null : { bytes, width, height, hash, opaque };
  };
  return { padding, maxAtlasSize, pixels, metadata, inspect, clear } as const;
};
export type AtlasInspection = ReturnType<typeof createAtlasInspection>;

const imageReader = ({ gltf, binChunk }: PropRewriteTarget, inspection: AtlasInspection) => {
  const sources = new Map<number, ReturnType<AtlasInspection['metadata']>>();
  const bases = new Set<string>();
  const images = new Map<string, EmbeddedPng | null>();
  const available = (source: number | undefined) => {
    if (source === undefined) return true;
    if (!sources.has(source)) {
      const bytes = embeddedPngBytes(gltf.images?.[source], gltf.bufferViews, binChunk);
      sources.set(source, bytes && inspection.metadata(bytes));
    }
    return Boolean(sources.get(source));
  };
  const markBase = (source: number) => bases.add(sources.get(source)!.key);
  const read = (source: number) => {
    const meta = sources.get(source)!;
    const { key } = meta;
    if (!images.has(key)) images.set(key, inspection.inspect(meta, bases.has(key)));
    return images.get(key)!;
  };
  return { available, markBase, read };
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

const addPrimMat = (
  map: Map<number, Set<GlbPrimitive>>,
  matIdx: number | undefined,
  prim: GlbPrimitive,
): void => {
  if (matIdx === undefined) return;
  const group = map.get(matIdx);
  if (group) group.add(prim);
  else map.set(matIdx, new Set([prim]));
};

const groupPrimitivesByMaterial = (
  gltf: GlbJson,
): ReadonlyMap<number, ReadonlySet<GlbPrimitive>> => {
  const map = new Map<number, Set<GlbPrimitive>>();
  for (const mesh of gltf.meshes ?? []) {
    for (const prim of mesh.primitives) {
      addPrimMat(map, prim.material, prim);
      for (const mapping of prim.extensions?.KHR_materials_variants?.mappings ?? []) {
        addPrimMat(map, mapping.material, prim);
      }
    }
  }
  return map;
};

const readBounds = (layout: UvLayout, raw: Uint8Array) => {
  let minU = Infinity,
    minV = Infinity,
    maxU = -Infinity,
    maxV = -Infinity;
  if (layout.isBounds)
    scanChartBounds(layout, raw, (u0, v0, u1, v1) => {
      minU = u0 >= u1 || v0 >= v1 ? NaN : Math.min(minU, u0);
      minV = Math.min(minV, v0);
      maxU = Math.max(maxU, u1);
      maxV = Math.max(maxV, v1);
    });
  else
    scanVec2(layout, raw, (u, v) => {
      minU = Math.min(minU, u);
      minV = Math.min(minV, v);
      maxU = Math.max(maxU, u);
      maxV = Math.max(maxV, v);
    });
  return { minU, minV, maxU, maxV };
};

const chartMatches = (
  gltf: GlbJson,
  chart: number,
  position: number | undefined,
  count: number | undefined,
) => {
  const acc = gltf.accessors?.[chart];
  return (
    acc?.type === POM_BOUNDS_LAYOUT.type &&
    acc.count === count &&
    position !== undefined &&
    count === gltf.accessors?.[position]?.count
  );
};

const primitiveUvs = (primitives: ReadonlySet<GlbPrimitive>, gltf: GlbJson, relief: boolean) => {
  const indices = new Set<number>();
  for (const prim of primitives) {
    if (prim.extensions && Object.keys(prim.extensions).length > 0) return null;
    const index = prim.attributes.TEXCOORD_0;
    if (index === undefined || prim.attributes.TEXCOORD_1 !== undefined) return null;
    const attrs = prim.attributes;
    const uv = gltf.accessors?.[index];
    if (uv?.type !== 'VEC2') return null;
    const chart = attrs[POM_BOUNDS_ATTRIBUTE];
    if (relief !== (chart !== undefined)) return null;
    indices.add(index);
    if (chart === undefined) continue;
    if (!chartMatches(gltf, chart, attrs.POSITION, uv.count)) return null;
    indices.add(chart);
  }
  return indices;
};

const createUvCheck = (prop: PropRewriteTarget, indices: ReadonlySet<number>) => {
  const bounds = new Map<number, ReturnType<typeof readBounds>>();
  const groups = groupUvLayouts(prop.gltf, indices, () => {});
  for (const [view, layouts] of groups) {
    const raw = decodeViewBytes(prop.gltf.bufferViews![view]!, prop.binChunk);
    if (!raw) continue;
    for (const [idx, layout] of layouts) bounds.set(idx, readBounds(layout, raw));
  }
  // Rotation is rejected, so endpoints suffice even for negative scales.
  return (indices: ReadonlySet<number>, transform?: GlbTextureTransform) => {
    const [ox, oy] = transform?.offset ?? [0, 0];
    const [sx, sy] = transform?.scale ?? [1, 1];
    for (const idx of indices) {
      const b = bounds.get(idx);
      if (
        !b ||
        !isUnitUv(b.minU * sx + ox, b.minV * sy + oy) ||
        !isUnitUv(b.maxU * sx + ox, b.maxV * sy + oy)
      )
        return false;
    }
    return indices.size > 0;
  };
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
  gltf: GlbJson,
  matIndex: number,
  mat: GlbMaterial,
): MaterialCandidate | null => {
  if (hasUnsupportedMaterialData(mat)) return null;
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
  const depth = mat.extras?.pomDepthM;
  if (depth !== undefined && (!validPomDepth(depth) || mr === undefined)) return null;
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
    base,
    ...(mr ? { mr } : {}),
    ...(normal ? { normal } : {}),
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
  base: EmbeddedPng,
): EmbeddedPng | null | undefined => {
  if (source === undefined) return undefined;
  const image = readImage(source);
  return image?.width === base.width && image.height === base.height ? image : null;
};

const inspectMaterialCandidate = (
  candidate: MaterialCandidate,
  propIndex: number,
  readImage: (source: number) => EmbeddedPng | null,
): EligibleMaterial | null => {
  const [baseSource, mrSource, normalSource] = candidate.sources;
  const base = readImage(baseSource);
  if (!base?.opaque) return null;
  const mr = readMatchingImage(readImage, mrSource, base);
  if (mr === null) return null;
  const normal = readMatchingImage(readImage, normalSource, base);
  if (normal === null) return null;
  return buildEligibleMaterial(propIndex, candidate, base, mr, normal);
};

const collectMaterialCandidates = (prop: PropRewriteTarget, inspection: AtlasInspection) => {
  const primitivesByMaterial = groupPrimitivesByMaterial(prop.gltf);
  const images = imageReader(prop, inspection);
  const candidates: { candidate: MaterialCandidate; indices: ReadonlySet<number> }[] = [];
  const allIndices = new Set<number>();
  (prop.gltf.materials ?? []).forEach((mat, matIndex) => {
    const primitives = primitivesByMaterial.get(matIndex);
    if (!primitives) return;
    const candidate = readMaterialCandidate(prop.gltf, matIndex, mat);
    if (!candidate || !candidate.sources.every(images.available)) return;
    const indices = primitiveUvs(primitives, prop.gltf, mat.extras?.pomDepthM !== undefined);
    if (!indices) return;
    candidates.push({ candidate, indices });
    for (const idx of indices) allIndices.add(idx);
  });
  const check = createUvCheck(prop, allIndices);
  const accepted: MaterialCandidate[] = [];
  for (const { candidate, indices } of candidates) {
    if (!check(indices, candidate.transform)) continue;
    images.markBase(candidate.sources[0]);
    accepted.push(candidate);
  }
  return { candidates: accepted, readImage: images.read };
};

/** Inspect one GLB's opaque, non-tiling materials for shared atlas packing. */
export const inspectPropMaterials = (
  prop: PropRewriteTarget,
  propIndex: number,
  inspection: AtlasInspection,
): EligibleMaterial[] => {
  const { candidates, readImage } = collectMaterialCandidates(prop, inspection);
  const eligible: EligibleMaterial[] = [];
  for (const candidate of candidates) {
    const material = inspectMaterialCandidate(candidate, propIndex, readImage);
    if (material) eligible.push(material);
  }
  return eligible;
};
