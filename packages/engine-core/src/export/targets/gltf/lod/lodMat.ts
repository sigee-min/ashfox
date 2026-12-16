import { attachSurfaceLayers } from '../structure/structureMat';
import type { StructureBakedBatch } from '../../../../compiler/structure/contract';
import { resolveStructureLayerMaterial } from '../../../../compiler/structure/layerMaterial';
import type { ProjectDocument } from '../../../../model';
import {
  createSrgbTexelAverage,
  srgb,
  toLinear,
  type LinearRgb,
} from '../../../../textures/colorSpace';
import { resolvePbrMapPngBytes } from '../../../../textures/pbrMaps';
import { encodeCanonicalPng } from '../../../../textures/textureRecipe/png';
import {
  rasterizeTexture,
  rasterizeTextureSpec,
  type CanonicalTextureRaster,
} from '../../../../textures/textureRecipe/raster';
import type { TextureAsset, TexturePbrMapRaster } from '../../../../model/texture';
import { resolveAssetTextureFilter } from '../../../../model/textureFilter';
import type { GltfImage, GltfMaterial, GltfSampler, GltfTexture } from '../contract';
import type { GltfBinaryWriter } from '../mesh/binary';
import { ensureGltfSampler } from '../material/atlasPack';
import { buildGltfMaterial } from '../material/material';
import type { PackedStructureLayerAsset } from '../structure/atlasSlice';
import type { UvTransform } from '../mesh/vertexLayout';
import { buildTreeLeafBlockMaterial } from '../world/worldLeafBlocks';

interface LodMaterialState {
  readonly textures: GltfTexture[];
  readonly images: GltfImage[];
  readonly samplers: GltfSampler[];
  readonly materials: GltfMaterial[];
  readonly bvOff: number;
  readonly writer: GltfBinaryWriter;
  usesTextureTransform: boolean;
}

const ensureLodAuxTexture = (
  st: LodMaterialState,
  name: string,
  raster: TexturePbrMapRaster | undefined,
  samp: number,
): number | undefined => {
  const bytes = resolvePbrMapPngBytes(raster);
  if (!bytes) return undefined;
  const existing = st.textures.findIndex((t) => t.name === name);
  if (existing >= 0) return existing;
  const img =
    st.images.push({
      bufferView: st.bvOff + st.writer.addBufferView(bytes),
      mimeType: 'image/png',
      name,
    }) - 1;
  return st.textures.push({ sampler: samp, source: img, name }) - 1;
};

const resolveTextureBasePng = (
  tex: TextureAsset,
  pre?: PackedStructureLayerAsset,
): Uint8Array | undefined => {
  if (pre) return pre.basePng;
  const pbrBase = resolvePbrMapPngBytes(tex.pbr?.baseColor);
  if (pbrBase) return pbrBase;
  if (tex.raster)
    return encodeCanonicalPng(rasterizeTextureSpec(tex.width, tex.height, tex.raster));
  return undefined;
};

const pushLodAuxBytes = (
  st: LodMaterialState,
  name: string,
  bytes: Uint8Array | undefined,
  samp: number,
): number | undefined => {
  if (!bytes) return undefined;
  const img =
    st.images.push({
      bufferView: st.bvOff + st.writer.addBufferView(bytes),
      mimeType: 'image/png',
      name,
    }) - 1;
  return st.textures.push({ sampler: samp, source: img, name }) - 1;
};

const ensureLodTexture = (
  st: LodMaterialState,
  tex: TextureAsset,
  preEncoded?: ReadonlyMap<string, PackedStructureLayerAsset>,
):
  | {
      readonly tid: number;
      readonly mrTid?: number;
      readonly normalTid?: number;
    }
  | undefined => {
  const existing = st.textures.findIndex((t) => t.name === tex.name);
  if (existing >= 0) {
    const samp = st.textures[existing]?.sampler ?? 0;
    return {
      tid: existing,
      mrTid: ensureLodAuxTexture(st, `${tex.name}_mr`, tex.pbr?.metallicRoughness, samp),
      normalTid: ensureLodAuxTexture(st, `${tex.name}_normal`, tex.pbr?.normal, samp),
    };
  }
  const pre = preEncoded?.get(tex.id);
  const png = resolveTextureBasePng(tex, pre);
  if (!png) return undefined;
  const img =
    st.images.push({
      bufferView: st.bvOff + st.writer.addBufferView(png),
      mimeType: 'image/png',
      name: tex.name,
    }) - 1;
  const samp = ensureGltfSampler(st.samplers, resolveAssetTextureFilter(tex));
  const tid = st.textures.push({ sampler: samp, source: img, name: tex.name }) - 1;
  const mrTid =
    pushLodAuxBytes(st, `${tex.name}_mr`, pre?.mrPng, samp) ??
    ensureLodAuxTexture(st, `${tex.name}_mr`, tex.pbr?.metallicRoughness, samp);
  const normalTid =
    pushLodAuxBytes(st, `${tex.name}_normal`, pre?.normalPng, samp) ??
    ensureLodAuxTexture(st, `${tex.name}_normal`, tex.pbr?.normal, samp);
  return { tid, mrTid, normalTid };
};

/**
 * Resolve or create a LOD glTF material for a structure baked layer. The payload comes from the
 * same layer descriptor and serializer as LOD0, and `mats` is keyed by the serialized material,
 * so a LOD tier reuses a LOD0 material only when it is byte-identical.
 */
export const resolveLodMaterial = (
  st: LodMaterialState,
  tex: TextureAsset | undefined,
  layer: StructureBakedBatch['layer'],
  mats: Map<string, number>,
  uvTx?: UvTransform,
  preEncoded?: ReadonlyMap<string, PackedStructureLayerAsset>,
): number | undefined => {
  if (!tex) return undefined;
  const resolved = ensureLodTexture(st, tex, preEncoded);
  if (resolved === undefined) return undefined;
  const mat = buildGltfMaterial(
    resolveStructureLayerMaterial(layer, tex),
    tex.name,
    { base: resolved.tid, mr: resolved.mrTid, normal: resolved.normalTid },
    uvTx,
  );
  attachSurfaceLayers(mat, tex);
  const key = JSON.stringify(mat);
  const hit = mats.get(key);
  if (hit !== undefined) return hit;
  if (uvTx) st.usesTextureTransform = true;
  const mid = st.materials.push(mat) - 1;
  mats.set(key, mid);
  return mid;
};

/** Resolve or create the canonical `world_leaf_block` material for structure LOD crown batches. */
export const resolveLodFoliageMaterial = (
  st: LodMaterialState,
  tex: TextureAsset | undefined,
  mats: Map<string, number>,
  preEncoded?: ReadonlyMap<string, PackedStructureLayerAsset>,
): number | undefined => {
  if (!tex) return undefined;
  const resolved = ensureLodTexture(st, tex, preEncoded);
  if (resolved === undefined) return undefined;
  const mat = buildTreeLeafBlockMaterial(resolved.tid, resolved.mrTid, resolved.normalTid);
  const key = JSON.stringify(mat);
  const hit = mats.get(key);
  if (hit !== undefined) return hit;
  const mid = st.materials.push(mat) - 1;
  mats.set(key, mid);
  return mid;
};

const LOD2_FALLBACK_ALBEDO = toLinear(srgb(0.65, 0.65, 0.65));

/** Mean opaque albedo across a UV rectangle of an sRGB texture, averaged in linear light. */
const averageUvAlbedo = (
  r: CanonicalTextureRaster,
  uv: readonly [number, number, number, number],
): LinearRgb => {
  const [u0, v0] = [
    Math.max(0, Math.min(r.width - 1, Math.floor(Math.min(uv[0], uv[2])))),
    Math.max(0, Math.min(r.height - 1, Math.floor(Math.min(uv[1], uv[3])))),
  ];
  const [u1, v1] = [
    Math.max(u0 + 1, Math.min(r.width, Math.ceil(Math.max(uv[0], uv[2])))),
    Math.max(v0 + 1, Math.min(r.height, Math.ceil(Math.max(uv[1], uv[3])))),
  ];
  const average = createSrgbTexelAverage();
  for (let v = v0; v < v1; v += 1) {
    for (let u = u0; u < u1; u += 1) {
      const off = (v * r.width + u) * 4;
      if ((r.rgba.at(off + 3) ?? 0) === 0) continue;
      average.add(r.rgba.at(off) ?? 0, r.rgba.at(off + 1) ?? 0, r.rgba.at(off + 2) ?? 0);
    }
  }
  return average.result(LOD2_FALLBACK_ALBEDO);
};

/**
 * Linear albedo for one model LOD2 face (vertex color). No directional tone is baked: the
 * LOD2 proxy is lit at runtime like every other mesh.
 */
export const resolveLod2FaceColor = (
  doc: ProjectDocument,
  rasters: Map<string, CanonicalTextureRaster | null>,
  colorsCache: Map<string, LinearRgb>,
  tid: string | null,
  uv?: readonly [number, number, number, number],
): LinearRgb => {
  if (!tid || !uv) return LOD2_FALLBACK_ALBEDO;
  const key = `${tid}:${uv.join(',')}`;
  let base = colorsCache.get(key);
  if (!base) {
    let ras = rasters.get(tid);
    if (ras === undefined) {
      const tex = doc.textures[tid];
      rasters.set(tid, (ras = tex?.raster ? rasterizeTexture(doc, tex) : null));
    }
    colorsCache.set(key, (base = ras ? averageUvAlbedo(ras, uv) : LOD2_FALLBACK_ALBEDO));
  }
  return base;
};

/** Encode ordered canonical textures + metallicRoughness (ORMH) + normal maps into GLB buffers. */
export const encodeOrderedGltfTextures = (
  ordered: readonly TextureAsset[],
  writer: GltfBinaryWriter,
  preEncoded?: ReadonlyMap<string, PackedStructureLayerAsset>,
) => {
  const images: GltfImage[] = [];
  const samplers: GltfSampler[] = [];
  const gltfTextures: GltfTexture[] = [];
  const texIndexById = new Map<string, number>();
  const mrTexIndexById = new Map<string, number>();
  const emissionTexIndexById = new Map<string, number>();
  const normalTexIndexById = new Map<string, number>();
  const pushPng = (bytes: Uint8Array, name: string, sampIdx: number): number => {
    const imgIdx =
      images.push({ bufferView: writer.addBufferView(bytes), mimeType: 'image/png', name }) - 1;
    return gltfTextures.push({ sampler: sampIdx, source: imgIdx, name }) - 1;
  };
  for (const tex of ordered) {
    const pre = preEncoded?.get(tex.id);
    const png = resolveTextureBasePng(tex, pre)!;
    const sampIdx = ensureGltfSampler(samplers, resolveAssetTextureFilter(tex));
    texIndexById.set(tex.id, pushPng(png, tex.name, sampIdx));
    if (pre?.emissionPng)
      emissionTexIndexById.set(tex.id, pushPng(pre.emissionPng, tex.name + '_emission', sampIdx));
    const mrBytes = pre?.mrPng ?? resolvePbrMapPngBytes(tex.pbr?.metallicRoughness);
    if (mrBytes) mrTexIndexById.set(tex.id, pushPng(mrBytes, `${tex.name}_mr`, sampIdx));
    const nBytes = pre?.normalPng ?? resolvePbrMapPngBytes(tex.pbr?.normal);
    if (nBytes) normalTexIndexById.set(tex.id, pushPng(nBytes, `${tex.name}_normal`, sampIdx));
  }
  return {
    images,
    samplers,
    gltfTextures,
    texIndexById,
    mrTexIndexById,
    normalTexIndexById,
    emissionTexIndexById,
  };
};

/** Index existing materials by their serialized payload, the key resolveLodMaterial uses. */
export const buildLod1BaseMatMap = (materials: readonly GltfMaterial[]): Map<string, number> => {
  const mats = new Map<string, number>();
  materials.forEach((m, i) => {
    const key = JSON.stringify(m);
    if (!mats.has(key)) mats.set(key, i);
  });
  return mats;
};
