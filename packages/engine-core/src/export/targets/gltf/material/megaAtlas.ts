import type { MaterialRect } from '../../../../../../library/sdk/spec/materialEffects';
import { DEFAULT_MATERIAL_ROUGHNESS } from '../../../../model/materialPolicy';
import { decodePngBytesRgba } from '../../../../audit/raster/pngDecode';
import type { AssetId, ProjectDocument, TextureAsset } from '../../../../model';
import { resolveMaterialPolicy } from '../../../../model/materialPolicy';
import { resolvePackedAtlasFilter } from '../../../../model/textureFilter';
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

export interface NodeTextureUsage {
  readonly effectRects: ReadonlyMap<string, ReadonlyMap<string, MaterialRect>>;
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

/** Collect visible plane vs non-plane texture usage and out-of-bounds tiled textures. */
export const collectNodeTextureUsage = (document: ProjectDocument): NodeTextureUsage => {
  const visible = effectivelyVisibleSceneNodeIds(document);
  const effectRects = new Map<string, Map<string, MaterialRect>>();
  const planeTextureIds = new Set<string>();
  const nonPlaneTextureIds = new Set<string>();
  const tiledTextureIds = new Set<string>();
  for (const node of Object.values(document.scene.nodes)) {
    if (!visible.has(node.id) || node.kind === 'bone' || node.kind === 'locator') continue;
    const target = node.kind === 'plane' ? planeTextureIds : nonPlaneTextureIds;
    for (const face of Object.values(node.faces)) {
      if (!face.enabled || face.textureId === null) continue;
      target.add(face.textureId);
      const texture = document.textures[face.textureId];
      if (texture?.materialEffects) {
        recordEffectFace(effectRects, texture, face.uv);
      }
      if (faceUvOutOfRange(face.uv, texture)) {
        tiledTextureIds.add(face.textureId);
      }
    }
  }
  return { effectRects, planeTextureIds, nonPlaneTextureIds, tiledTextureIds };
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

const collectBuckets = (
  document: ExportAdaptedDocument,
  textures: readonly TextureAsset[],
  usage: NodeTextureUsage,
  resolvedTextures: ReadonlyMap<AssetId, ResolvedBlob> | undefined,
): Map<string, ResolvedTexRgba[]> => {
  const buckets = new Map<string, ResolvedTexRgba[]>();
  for (const tex of textures) {
    if (
      tex.materialEffects ||
      usage.tiledTextureIds.has(tex.id) ||
      tex.width + ATLAS_PAD_PX * 2 > 4096 ||
      tex.height + ATLAS_PAD_PX * 2 > 4096
    ) {
      continue;
    }
    const resolved = resolveTextureRgba(document, tex, usage.planeTextureIds, resolvedTextures);
    if (!resolved) continue;
    const key = renderStateBucketKey(tex);
    const list = buckets.get(key) ?? [];
    list.push(resolved);
    buckets.set(key, list);
  }
  return buckets;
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
): {
  readonly packedTextureIds: ReadonlySet<string>;
  readonly uvRectByTextureId: ReadonlyMap<string, MegaAtlasRect>;
} => {
  const packedTextureIds = new Set<string>();
  const uvRectByTextureId = new Map<string, MegaAtlasRect>();
  const buckets = collectBuckets(document, textures, usage, resolvedTextures);
  let bucketSeq = 0;
  for (const entries of buckets.values()) {
    for (const { items, layout } of packShelfGroups(entries, ATLAS_PAD_PX, 2).packed) {
      const hasMasked = items.some((e) => e.masked);
      const page = assembleAtlasPage(
        layout,
        items.map((e) => ({
          id: e.id,
          base: e.base,
          mr: e.tex.pbr?.metallicRoughness,
          normal: e.tex.pbr?.normal,
          roughness: e.tex.pbr?.roughness ?? DEFAULT_MATERIAL_ROUGHNESS,
          metallic: e.tex.pbr?.metallic ?? 0,
          forceOpaqueAlpha: hasMasked && !e.masked,
        })),
        ATLAS_PAD_PX,
      );
      for (const [id, rect] of page.rects) {
        packedTextureIds.add(id);
        uvRectByTextureId.set(id, rect);
      }
      const samplerIdx = ensureGltfSampler(
        acc.samplers,
        resolvePackedAtlasFilter(items[0]!.tex.sampling),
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
    }
  }
  return { packedTextureIds, uvRectByTextureId };
};
