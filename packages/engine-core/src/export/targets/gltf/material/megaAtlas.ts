import type { MaterialRect } from '../../../../../../library/sdk/spec/materialEffects';
import { DEFAULT_MATERIAL_ROUGHNESS } from '../../../../model/materialPolicy';
import { decodePngBytesRgba } from '../../../../audit/raster/pngDecode';
import type { TexturePbrMapRaster } from '../../../../model/texture';
import type { AssetId, ProjectDocument, TextureAsset } from '../../../../model';
import { resolveMaterialPolicy } from '../../../../model/materialPolicy';
import {
  resolveAssetTextureFilter,
  resolvePackedAtlasFilter,
} from '../../../../model/textureFilter';
import { effectivelyVisibleSceneNodeIds } from '../../../../sceneVisibility';
import {
  canonicalRgbaBackingBuffer,
  rasterizeTexture,
} from '../../../../textures/textureRecipe/raster';
import type { ExportAdaptedDocument } from '../../../adapter';
import type { ResolvedBlob } from '../../../contract';
import type { GltfImage, GltfMaterial, GltfSampler, GltfTexture } from '../contract';
import type { GltfBinaryWriter } from '../mesh/binary';
import {
  insetChartUvs,
  uvInsetTexelsFor,
  assembleAtlasPage,
  ensureGltfSampler,
  packShelfGroups,
  publishPbrChannelPngs,
  type MegaAtlasRect,
} from './atlasPack';
import { createGltfMaterial } from './material';
import { bindChannelIndex } from './channelIndex';
import { channelImage } from '../../../../textures/channels';
import type { ChannelLayout } from '../../../../../../library/sdk/spec/channels';

type Extent = { width: number; height: number };
export interface NodeTextureUsage {
  readonly extents?: ReadonlyMap<string, Extent>;
  readonly effectRects: ReadonlyMap<string, ReadonlyMap<string, MaterialRect>>;
  readonly crownTextureIds: ReadonlySet<string>;
  readonly planeTextureIds: ReadonlySet<string>;
  readonly nonPlaneTextureIds: ReadonlySet<string>;
  readonly tiledTextureIds: ReadonlySet<string>;
}

const ATLAS_PAD_PX = 2;

const faceUvOutOfRange = (
  uv: readonly [number, number, number, number] | undefined,
  tex: TextureAsset | undefined,
): boolean => {
  if (!uv || !tex) return false;
  return (
    Math.min(uv[0], uv[2]) < -1e-4 ||
    Math.min(uv[1], uv[3]) < -1e-4 ||
    Math.max(uv[0], uv[2]) > tex.width + 1e-4 ||
    Math.max(uv[1], uv[3]) > tex.height + 1e-4
  );
};

function recordEffectFace(
  effectRects: Map<string, Map<string, MaterialRect>>,
  texture: TextureAsset,
  uv: readonly [number, number, number, number] | undefined,
) {
  if (!uv || faceUvOutOfRange(uv, texture))
    throw new Error('Material effects require bounded face UVs');
  const [a, b, c, d] = uv;
  const raw = [
    Math.min(a, c) / texture.width,
    Math.min(b, d) / texture.height,
    Math.max(a, c) / texture.width,
    Math.max(b, d) / texture.height,
  ];
  const [x, y, u, v] = insetChartUvs(
    raw,
    texture.width,
    texture.height,
    uvInsetTexelsFor(texture.sampling),
  )!.map((value) => Math.round(value * 65535) / 65535);
  if (!(u > x && v > y)) throw new Error('Material effects require a nonempty face');
  const rects = effectRects.get(texture.id) ?? new Map<string, MaterialRect>();
  rects.set(raw.join(','), [x, y, u - x, v - y]);
  effectRects.set(texture.id, rects);
}

function recordExtent(
  extents: Map<string, Extent> | undefined,
  texture: TextureAsset | undefined,
  uv: readonly [number, number, number, number] | undefined,
) {
  if (!extents || !texture || !uv) return;
  const [x, y, u, v] = uv;
  const prior = extents.get(texture.id);
  extents.set(texture.id, {
    width: Math.max(prior?.width ?? 0, Math.ceil(Math.max(x, u)) + ATLAS_PAD_PX),
    height: Math.max(prior?.height ?? 0, Math.ceil(Math.max(y, v)) + ATLAS_PAD_PX),
  });
}

/** Collect visible plane vs non-plane texture usage and out-of-bounds tiled textures. */
export const collectNodeTextureUsage = (
  document: ProjectDocument,
  compact = false,
): NodeTextureUsage => {
  const extents = compact ? new Map<string, Extent>() : undefined;
  const visible = effectivelyVisibleSceneNodeIds(document);
  const effectRects = new Map<string, Map<string, MaterialRect>>();
  const crownTextureIds = new Set<string>();
  const planeTextureIds = new Set<string>();
  const nonPlaneTextureIds = new Set<string>();
  const tiledTextureIds = new Set<string>();
  for (const node of Object.values(document.scene.nodes)) {
    if (!visible.has(node.id) || node.kind === 'bone' || node.kind === 'locator') continue;
    const target = node.kind === 'plane' ? planeTextureIds : nonPlaneTextureIds;
    if (node.kind === 'plane' && node.leafCluster && node.faces.front.textureId)
      crownTextureIds.add(node.faces.front.textureId);
    for (const face of Object.values(node.faces)) {
      if (!face.enabled || face.textureId === null) continue;
      target.add(face.textureId);
      const texture = document.textures[face.textureId];
      recordExtent(extents, texture, face.uv);
      if (texture?.materialEffects) {
        recordEffectFace(effectRects, texture, face.uv);
      }
      if (faceUvOutOfRange(face.uv, texture)) {
        tiledTextureIds.add(face.textureId);
      }
    }
  }
  return {
    extents,
    effectRects,
    planeTextureIds,
    crownTextureIds,
    nonPlaneTextureIds,
    tiledTextureIds,
  };
};

interface ResolvedTexRgba {
  readonly id: string;
  readonly width: number;
  readonly height: number;
  readonly tex: TextureAsset;
  readonly base: Uint8Array;
  readonly masked: boolean;
}

const resolveTextureRgba = (
  document: ExportAdaptedDocument,
  tex: TextureAsset,
  planeTextureIds: ReadonlySet<string>,
  resolvedTextures: ReadonlyMap<AssetId, ResolvedBlob> | undefined,
): ResolvedTexRgba | null => {
  if (tex.source.contentType !== 'image/png') return null;
  let base: Uint8Array;
  if (tex.raster) {
    const r = rasterizeTexture(document, tex);
    base = canonicalRgbaBackingBuffer(r.rgba) ?? r.rgba.copy();
  } else {
    const resolved = resolvedTextures?.get(tex.id);
    const decoded = resolved ? decodePngBytesRgba(resolved.bytes) : null;
    if (!decoded || decoded.width !== tex.width || decoded.height !== tex.height) return null;
    base = decoded.rgba;
  }
  return {
    id: tex.id,
    width: tex.width,
    height: tex.height,
    tex,
    base,
    masked: planeTextureIds.has(tex.id),
  };
};

/** Groups textures whose serialized material policy is identical (the bucket material's source). */
const renderStateBucketKey = (tex: TextureAsset): string => {
  const p = resolveMaterialPolicy(tex, { masked: false, doubleSided: false });
  return `${tex.sampling}|${tex.renderMode}|${p.emissionOnly ?? 0}|${p.unlit ? 'U' : 'L'}|${p.blendMode ?? ''}|${p.alphaMode}|${p.unlit ? 1 : p.normalScale}`;
};

const buildAtlasMaterialsForBucket = (
  entries: readonly ResolvedTexRgba[],
  usage: NodeTextureUsage,
  baseTexIdx: number,
  mrTexIdx: number | undefined,
  normalTexIdx: number | undefined,
  masked: boolean,
  materials: GltfMaterial[],
  materialByTextureId: Map<string, number>,
  singleSidedMaterialByTextureId: Map<string, number>,
): void => {
  const rep = entries[0]!.tex;
  const bySided = new Map<boolean, number>();
  const ensureMat = (doubleSided: boolean): number => {
    const hit = bySided.get(doubleSided);
    if (hit !== undefined) return hit;
    const idx =
      materials.push(
        createGltfMaterial(
          rep,
          baseTexIdx,
          masked,
          doubleSided,
          rep.renderMode === 'emissive',
          undefined,
          `${rep.name}_mega${doubleSided ? '' : '_ss'}`,
          mrTexIdx,
          normalTexIdx,
        ),
      ) - 1;
    bySided.set(doubleSided, idx);
    return idx;
  };
  for (const { tex } of entries) {
    const onPlane = usage.planeTextureIds.has(tex.id);
    const onNonPlane = usage.nonPlaneTextureIds.has(tex.id) || !onPlane;
    const isDouble = tex.renderSides === 'double';
    materialByTextureId.set(tex.id, ensureMat(onNonPlane ? isDouble : false));
    if (onPlane && isDouble) singleSidedMaterialByTextureId.set(tex.id, ensureMat(false));
  }
};

interface MegaAtlasTables {
  readonly samplers: GltfSampler[];
  readonly materials: GltfMaterial[];
  readonly images: GltfImage[];
  readonly gltfTextures: GltfTexture[];
}

// Surfaces share a canvas at authoring time. Trim unused rows and columns
// together across all three maps, preserving texel density and chart gutters.
const crop = (item: ResolvedTexRgba) => {
  const { tex, width, height } = item;
  if (width === tex.width && height === tex.height)
    return {
      base: item.base,
      mr: tex.pbr?.metallicRoughness,
      normal: tex.pbr?.normal,
    };
  const slice = (data: Uint8Array | TexturePbrMapRaster['rgba']) => {
    const rgba = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y++)
      rgba.set(data.subarray(y * tex.width * 4, (y * tex.width + width) * 4), y * width * 4);
    return rgba;
  };
  const channel = (map: TexturePbrMapRaster | undefined) =>
    map && { width, height, rgba: slice(map.rgba) };
  return {
    width,
    height,
    base: slice(item.base),
    mr: channel(tex.pbr?.metallicRoughness),
    normal: channel(tex.pbr?.normal),
  };
};

const withoutPbr = ({ pbr: _pbr, ...texture }: TextureAsset): TextureAsset => texture;

const collectBuckets = (
  document: ExportAdaptedDocument,
  textures: readonly TextureAsset[],
  usage: NodeTextureUsage,
  resolvedTextures: ReadonlyMap<AssetId, ResolvedBlob> | undefined,
): Map<string, ResolvedTexRgba[]> => {
  const buckets = new Map<string, ResolvedTexRgba[]>();
  for (const tex of textures) {
    const extent = usage.extents?.get(tex.id);
    const width = Math.min(extent?.width ?? tex.width, tex.width);
    const height = Math.min(extent?.height ?? tex.height, tex.height);
    if (
      tex.materialEffects ||
      usage.tiledTextureIds.has(tex.id) ||
      width + ATLAS_PAD_PX * 2 > 4096 ||
      height + ATLAS_PAD_PX * 2 > 4096
    ) {
      continue;
    }
    const resolved = resolveTextureRgba(document, tex, usage.planeTextureIds, resolvedTextures);
    if (!resolved) continue;
    const key = renderStateBucketKey(tex) + (usage.crownTextureIds.has(tex.id) ? '|crown' : '');
    const list = buckets.get(key) ?? [];
    list.push({ ...resolved, width, height });
    buckets.set(key, list);
  }
  return buckets;
};

/** The channel index page: the same placement and gutter padding as the colour page. */
const publishChannelIndex = (
  layout: Parameters<typeof assembleAtlasPage>[0],
  items: readonly ResolvedTexRgba[],
  channels: ChannelLayout | undefined,
  baseTexIdx: number,
  writer: GltfBinaryWriter,
  acc: MegaAtlasTables,
): void => {
  if (!channels || !items.some((e) => e.tex.raster?.channels)) return;
  const index = assembleAtlasPage(
    layout,
    items.map((e) => ({
      id: e.id,
      width: e.width,
      height: e.height,
      base: crop({ ...e, base: channelImage(e.tex, channels), tex: withoutPbr(e.tex) }).base,
      roughness: 0,
      metallic: 0,
    })),
    ATLAS_PAD_PX,
  );
  bindChannelIndex(index.basePng, [layout.width, layout.height], baseTexIdx, writer, acc);
};

/** Pack multi-texture render-state buckets into padded mega-atlases (BaseColor + MR + Normal). */
export const packModelMegaAtlases = (
  document: ExportAdaptedDocument,
  textures: readonly TextureAsset[],
  usage: NodeTextureUsage,
  writer: GltfBinaryWriter,
  resolvedTextures: ReadonlyMap<AssetId, ResolvedBlob> | undefined,
  acc: MegaAtlasTables,
  materialByTextureId: Map<string, number>,
  singleSidedMaterialByTextureId: Map<string, number>,
  channels: ChannelLayout | undefined,
): {
  readonly packedTextureIds: ReadonlySet<string>;
  readonly uvRectByTextureId: ReadonlyMap<string, MegaAtlasRect>;
} => {
  const packedTextureIds = new Set<string>();
  const uvRectByTextureId = new Map<string, MegaAtlasRect>();
  const buckets = collectBuckets(document, textures, usage, resolvedTextures);
  let bucketSeq = 0;
  for (const entries of buckets.values()) {
    for (const { items, layout } of packShelfGroups(entries, ATLAS_PAD_PX, usage.extents ? 1 : 2)
      .packed) {
      const places = [...layout.placements.values()];
      const { width, height } = usage.extents
        ? {
            width: Math.max(...places.map((p) => p.x + p.width + ATLAS_PAD_PX)),
            height: Math.max(...places.map((p) => p.y + p.height + ATLAS_PAD_PX)),
          }
        : layout;
      const first = items[0]!.tex;
      if (items.length === 1 && width * height >= first.width * first.height) continue;
      const hasMasked = items.some((e) => e.masked);
      const page = assembleAtlasPage(
        { ...layout, width, height },
        items.map((e) => ({
          id: e.id,
          ...crop(e),
          roughness: e.tex.pbr?.roughness ?? DEFAULT_MATERIAL_ROUGHNESS,
          metallic: e.tex.pbr?.metallic ?? 0,
          forceOpaqueAlpha: hasMasked && !e.masked,
        })),
        ATLAS_PAD_PX,
      );
      for (const { id, tex } of items) {
        const rect = page.rects.get(id)!;
        packedTextureIds.add(id);
        uvRectByTextureId.set(id, {
          ...rect,
          uSpan: tex.width / width,
          vSpan: tex.height / height,
        });
      }
      const samplerIdx = ensureGltfSampler(
        acc.samplers,
        items.length === 1
          ? resolveAssetTextureFilter(first)
          : resolvePackedAtlasFilter(first.sampling),
      );
      const texIds = publishPbrChannelPngs(
        `mega_atlas_${bucketSeq++}`,
        page,
        samplerIdx,
        writer,
        acc,
      );
      buildAtlasMaterialsForBucket(
        items,
        usage,
        texIds.baseTexIdx,
        texIds.mrTexIdx,
        texIds.normalTexIdx,
        hasMasked,
        acc.materials,
        materialByTextureId,
        singleSidedMaterialByTextureId,
      );
      publishChannelIndex(
        { ...layout, width, height },
        items,
        channels,
        texIds.baseTexIdx,
        writer,
        acc,
      );
    }
  }
  return { packedTextureIds, uvRectByTextureId };
};
