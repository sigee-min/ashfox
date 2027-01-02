import type { StructureBakedBatch } from '../../../../compiler/structure/contract';
import { resolveStructureLayerMaterial } from '../../../../compiler/structure';
import type { ProjectDocument } from '../../../../model';
import { srgb, toLinear, type LinearRgb } from '../../../../textures/colorSpace';
import { CHANNEL_TONES, type ChannelLayout } from '../../../../../../library/sdk/spec/channels';
import { channelImage, channelLayout } from '../../../../textures/channels';
import { encodeCanonicalPng } from '../../../../textures/textureRecipe/png';
import {
  createCanonicalTextureRaster,
  rasterizeTexture,
  rasterizeTextureSpec,
  type CanonicalTextureRaster,
} from '../../../../textures/textureRecipe/raster';
import type {
  TextureAsset,
  TextureCanvasDetail,
  TexturePbrMapRaster,
} from '../../../../model/texture';
import { resolveAssetTextureFilter } from '../../../../model/textureFilter';
import type { GltfImage, GltfMaterial, GltfSampler, GltfTexture } from '../contract';
import type { GltfBinaryWriter, UvTransform } from '../mesh/binary';
import {
  ensureGltfSampler,
  publishPbrChannelPngs,
  pushGltfImageTexture,
} from '../material/atlasPack';
import { buildGltfMaterial, buildTreeLeafBlockMaterial } from '../material/material';
import type { PackedStructureLayerAsset } from '../structure/structureAtlas';
import { attachSurfaceLayers, dedupGltfMaterial, materialPayload } from '../structure/structureMat';

interface LodMaterialState {
  readonly textures: GltfTexture[];
  readonly images: GltfImage[];
  readonly samplers: GltfSampler[];
  readonly materials: GltfMaterial[];
  readonly writer: GltfBinaryWriter;
  usesTextureTransform: boolean;
}

const encodePbrPng = (raster: TexturePbrMapRaster | undefined): Uint8Array | undefined =>
  raster
    ? encodeCanonicalPng(createCanonicalTextureRaster(raster.width, raster.height, raster.rgba))
    : undefined;

const resolveTextureBasePng = (
  tex: TextureAsset,
  pre?: PackedStructureLayerAsset,
): Uint8Array | undefined =>
  pre?.basePng ??
  encodePbrPng(tex.pbr?.baseColor) ??
  (tex.raster
    ? encodeCanonicalPng(rasterizeTextureSpec(tex.width, tex.height, tex.raster))
    : undefined);

const ensureAuxTex = (
  st: LodMaterialState,
  name: string,
  raster: TexturePbrMapRaster | undefined,
  samp: number,
): number | undefined => {
  const bytes = encodePbrPng(raster);
  if (!bytes) return undefined;
  const existing = st.textures.findIndex((t) => t.name === name);
  if (existing >= 0) return existing;
  return pushGltfImageTexture(bytes, name, samp, st.writer, {
    images: st.images,
    gltfTextures: st.textures,
  });
};

const ensureLodTexture = (
  st: LodMaterialState,
  tex: TextureAsset,
  preEncoded?: ReadonlyMap<string, PackedStructureLayerAsset>,
) => {
  const existing = st.textures.findIndex((t) => t.name === tex.name);
  if (existing >= 0) {
    const samp = st.textures[existing]?.sampler ?? 0;
    return {
      tid: existing,
      mrTid: ensureAuxTex(st, `${tex.name}_mr`, tex.pbr?.metallicRoughness, samp),
      normalTid: ensureAuxTex(st, `${tex.name}_normal`, tex.pbr?.normal, samp),
    };
  }
  const pre = preEncoded?.get(tex.id);
  const basePng = resolveTextureBasePng(tex, pre);
  if (!basePng) return undefined;
  const samp = ensureGltfSampler(st.samplers, resolveAssetTextureFilter(tex));
  const pub = publishPbrChannelPngs(
    tex.name,
    {
      basePng,
      mrPng: pre?.mrPng ?? encodePbrPng(tex.pbr?.metallicRoughness),
      normalPng: pre?.normalPng ?? encodePbrPng(tex.pbr?.normal),
    },
    samp,
    st.writer,
    { images: st.images, gltfTextures: st.textures },
  );
  return { tid: pub.baseTexIdx, mrTid: pub.mrTexIdx, normalTid: pub.normalTexIdx };
};

/** Resolve or create a LOD glTF material keyed by serialized payload for exact LOD0 reuse. */
export const resolveLodMaterial = (
  st: LodMaterialState,
  tex: TextureAsset | undefined,
  layer: StructureBakedBatch['layer'],
  mats: Map<string, number>,
  uvTx?: UvTransform,
  preEncoded?: ReadonlyMap<string, PackedStructureLayerAsset>,
): number | undefined => {
  if (!tex) return undefined;
  const r = ensureLodTexture(st, tex, preEncoded);
  if (!r) return undefined;
  const mat = buildGltfMaterial(
    resolveStructureLayerMaterial(layer, tex),
    tex.name,
    { base: r.tid, mr: r.mrTid, normal: r.normalTid },
    uvTx,
  );
  attachSurfaceLayers(mat, tex);
  if (uvTx) st.usesTextureTransform = true;
  return dedupGltfMaterial(st.materials, mats, mat);
};

/** Resolve or create the leaf material for structure LOD crown batches. */
export const resolveLodFoliageMaterial = (
  st: LodMaterialState,
  tex: TextureAsset | undefined,
  mats: Map<string, number>,
): number | undefined => {
  const r = tex ? ensureLodTexture(st, tex) : undefined;
  return r
    ? dedupGltfMaterial(st.materials, mats, {
        ...buildTreeLeafBlockMaterial(r.tid, r.mrTid, tex?.surfaceTiles),
        doubleSided: false,
      })
    : undefined;
};

const LOD2_FALLBACK_ALBEDO = toLinear(srgb(0.65, 0.65, 0.65));

/** A face's vertex colour and, for a channel texel, the channel and tone that painted it. */
export interface FaceColor {
  readonly rgb: LinearRgb;
  readonly paint?: TextureCanvasDetail['paint'];
}

export interface FaceSource {
  readonly raster: CanonicalTextureRaster;
  readonly layout?: ChannelLayout;
  readonly index?: Uint8Array;
}

const faceSource = (doc: ProjectDocument, tex: TextureAsset): FaceSource => {
  const layout = channelLayout([tex]);
  return {
    raster: rasterizeTexture(doc, tex),
    ...(layout && { layout, index: channelImage(tex, layout) }),
  };
};

const dominantTexel = (
  { raster: r, layout, index }: FaceSource,
  uv: readonly [number, number, number, number],
): FaceColor => {
  const u0 = Math.max(0, Math.min(r.width - 1, Math.floor(Math.min(uv[0], uv[2]))));
  const v0 = Math.max(0, Math.min(r.height - 1, Math.floor(Math.min(uv[1], uv[3]))));
  const u1 = Math.max(u0 + 1, Math.min(r.width, Math.ceil(Math.max(uv[0], uv[2]))));
  const v1 = Math.max(v0 + 1, Math.min(r.height, Math.ceil(Math.max(uv[1], uv[3]))));
  const counts = new Map<number, number>();
  let most = 0,
    chosen = 0;
  for (let v = v0; v < v1; v += 1) {
    for (let u = u0; u < u1; u += 1) {
      const off = (v * r.width + u) * 4;
      if ((r.rgba.at(off + 3) ?? 0) !== 0) {
        const rgb =
          ((r.rgba.at(off) ?? 0) << 16) |
          ((r.rgba.at(off + 1) ?? 0) << 8) |
          (r.rgba.at(off + 2) ?? 0);
        // Two channels with one default must not share a vote.
        const key = (index?.[off] ?? 0) * 0x1000000 + rgb;
        const count = (counts.get(key) ?? 0) + 1;
        counts.set(key, count);
        if (count > most || (count === most && key < chosen)) {
          most = count;
          chosen = key;
        }
      }
    }
  }
  if (!most) return { rgb: LOD2_FALLBACK_ALBEDO };
  const entry = Math.floor(chosen / 0x1000000);
  const rgb = toLinear(
    srgb(((chosen >> 16) & 255) / 255, ((chosen >> 8) & 255) / 255, (chosen & 255) / 255),
  );
  if (!entry) return { rgb };
  const channel = layout!.channels[Math.floor((entry - 1) / CHANNEL_TONES)]!.name;
  return { rgb, paint: { channel, tone: (entry - 1) % CHANNEL_TONES } };
};

/** Linear albedo for one model LOD2 face (vertex color), most frequent opaque texel, ties by ascending packed RGB. */
export const resolveLod2FaceColor = (
  doc: ProjectDocument,
  rasters: Map<string, FaceSource | null>,
  colorsCache: Map<string, FaceColor>,
  tid: string | null,
  uv?: readonly [number, number, number, number],
): FaceColor => {
  if (!tid || !uv) return { rgb: LOD2_FALLBACK_ALBEDO };
  const key = `${tid}:${uv.join(',')}`;
  const cached = colorsCache.get(key);
  if (cached) return cached;
  let r = rasters.get(tid);
  if (r === undefined) {
    const tex = doc.textures[tid];
    rasters.set(tid, (r = tex?.raster ? faceSource(doc, tex) : null));
  }
  const base = r ? dominantTexel(r, uv) : { rgb: LOD2_FALLBACK_ALBEDO };
  colorsCache.set(key, base);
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
  const sink = { images, gltfTextures };
  for (const tex of ordered) {
    const pre = preEncoded?.get(tex.id);
    const sampIdx = ensureGltfSampler(samplers, resolveAssetTextureFilter(tex));
    const pub = publishPbrChannelPngs(
      tex.name,
      {
        basePng: resolveTextureBasePng(tex, pre)!,
        emissionPng: pre?.emissionPng,
        mrPng: pre?.mrPng ?? encodePbrPng(tex.pbr?.metallicRoughness),
        normalPng: pre?.normalPng ?? encodePbrPng(tex.pbr?.normal),
      },
      sampIdx,
      writer,
      sink,
    );
    texIndexById.set(tex.id, pub.baseTexIdx);
    if (pub.emissionTexIdx !== undefined) emissionTexIndexById.set(tex.id, pub.emissionTexIdx);
    if (pub.mrTexIdx !== undefined) mrTexIndexById.set(tex.id, pub.mrTexIdx);
    if (pub.normalTexIdx !== undefined) normalTexIndexById.set(tex.id, pub.normalTexIdx);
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
    const key = materialPayload(m);
    if (!mats.has(key)) mats.set(key, i);
  });
  return mats;
};
