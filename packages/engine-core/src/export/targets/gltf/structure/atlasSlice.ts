import { propFaceBounds } from '../../../../compiler/structure/mesh/atlasTiles';
import type { StructureBakedBatch } from '../../../../compiler/structure/contract';
import { DEMOTE_UV_EPS } from '../../../../compiler/structure/mesh/atlasDemote';
import {
  publishReadonly,
  readonlyCache,
  type ReadonlyUint8Array,
} from '../../../../readonlyBuffer';
import { deepFreeze } from '../../../../immutable';
import type { TextureAsset, TexturePbrMapRaster } from '../../../../model/texture';
import {
  canonicalRgbaBackingBuffer,
  rasterizeTextureSpec,
} from '../../../../textures/textureRecipe/raster';

export interface BakedStaticPropPrimitive {
  readonly layer: 'opaque' | 'cutout' | 'emissive';
  readonly masked?: boolean;
  readonly texture?: TextureAsset;
  readonly positions: ArrayLike<number>;
  readonly normals: ArrayLike<number>;
  readonly uvs?: ArrayLike<number>;
  readonly indices: ArrayLike<number>;
}

export interface PackedStructureLayerAsset {
  readonly texture: TextureAsset;
  readonly emissionPng?: Uint8Array;
  readonly basePng: Uint8Array;
  readonly mrPng?: Uint8Array;
  readonly normalPng?: Uint8Array;
}

export interface SourceRgbaSlice {
  readonly emits?: boolean;
  readonly tiles?: TextureAsset['surfaceTiles'];
  readonly id: string;
  readonly width: number;
  readonly height: number;
  readonly pomDepthM: number;
  readonly base: ReadonlyUint8Array;
  readonly mr?: TexturePbrMapRaster;
  readonly normal?: TexturePbrMapRaster;
  readonly roughness: number;
  readonly metallic: number;
}

export interface LayerDrawSource {
  readonly pomBounds: readonly number[];
  readonly texId: string;
  readonly positions: ArrayLike<number>;
  readonly normals: ArrayLike<number>;
  readonly uvs: ArrayLike<number>;
  readonly colors: ArrayLike<number>;
  readonly indices: ArrayLike<number>;
  readonly needsDemote?: boolean;
  readonly slice?: SourceRgbaSlice;
  readonly rawBatch?: StructureBakedBatch;
  readonly prop?: BakedStaticPropPrimitive;
}

const decodeBaseSlice = (tex: TextureAsset): ReadonlyUint8Array | undefined => {
  if (tex.pbr?.baseColor) return tex.pbr.baseColor.rgba;
  if (!tex.raster) return undefined;
  const canonical = rasterizeTextureSpec(tex.width, tex.height, tex.raster);
  return publishReadonly(canonicalRgbaBackingBuffer(canonical.rgba) ?? canonical.rgba.copy());
};

const extractSlice = (tex: TextureAsset): SourceRgbaSlice | undefined => {
  const base = decodeBaseSlice(tex);
  if (!base) return undefined;
  const mrDec = tex.pbr?.metallicRoughness;
  const nDec = tex.pbr?.normal;
  return {
    pomDepthM: mrDec ? (tex.pbr?.pomDepthM ?? 0) : 0,
    id: tex.id,
    tiles: tex.surfaceTiles,
    width: tex.pbr?.baseColor?.width ?? tex.width,
    height: tex.pbr?.baseColor?.height ?? tex.height,
    base,
    ...(mrDec ? { mr: mrDec } : {}),
    ...(nDec ? { normal: nDec } : {}),
    roughness: tex.pbr?.roughness ?? 0.88,
    metallic: tex.pbr?.metallic ?? 0,
  };
};

/** Check whether a baked structure batch requires UV tiling demotion before atlas packing. */
export const batchNeedsDemote = (batch: StructureBakedBatch): boolean => {
  for (let i = 0; i < batch.uvs.length; i += 1) {
    const v = batch.uvs[i]!;
    if (v < -DEMOTE_UV_EPS || v > 1 + DEMOTE_UV_EPS) return true;
  }
  return false;
};

const buildSolidColors = (vertCount: number): number[] => {
  const cols = new Array<number>(vertCount * 3);
  cols.fill(1);
  return cols;
};

const defaultUvs = (vertCount: number): number[] => new Array<number>(vertCount * 2).fill(0.5);

/** Create a frozen TextureAsset descriptor for a packed structure layer atlas. */
export const makeAtlasTextureAsset = (
  atlasId: string,
  width: number,
  height: number,
  layer: 'opaque' | 'cutout' | 'emissive',
  basePng: Uint8Array,
  mrPng: Uint8Array | undefined,
  repRoughness: number,
  repMetallic: number,
  pomDepthM: number,
  doubleSided: boolean,
): TextureAsset =>
  deepFreeze({
    id: atlasId,
    name: atlasId,
    width,
    height,
    source: {
      bucket: 'structure',
      key: `${atlasId}.png`,
      contentType: 'image/png',
      contentHash: `len:${basePng.byteLength}`,
      byteLength: basePng.byteLength,
    },
    visible: true,
    sampling: 'nearest',
    colorSpace: 'srgb',
    renderMode: layer === 'emissive' ? 'emissive' : 'default',
    renderSides: layer === 'cutout' || doubleSided ? 'double' : 'auto',
    packedAtlas: true,
    pbr: mrPng
      ? { roughness: 1, metallic: 1, ...(pomDepthM > 0 ? { pomDepthM } : {}) }
      : { roughness: repRoughness, metallic: repMetallic },
  });

const resolveCachedSlice = (
  sliceCache: Map<string, SourceRgbaSlice | undefined>,
  tex: TextureAsset | undefined,
): SourceRgbaSlice | undefined => {
  if (!tex) return undefined;
  const boundary = readonlyCache(sliceCache, (slice) =>
    slice
      ? [slice.base, slice.mr?.rgba, slice.normal?.rgba].filter((view) => view !== undefined)
      : [],
  );
  if (sliceCache.has(tex.id)) return boundary.get(tex.id);
  const slice = extractSlice(tex);
  boundary.set(tex.id, slice);
  return slice;
};

const propToDrawSource = (
  prop: BakedStaticPropPrimitive,
  sliceCache: Map<string, SourceRgbaSlice | undefined>,
): LayerDrawSource => {
  const vCount = prop.positions.length / 3;
  const slice = resolveCachedSlice(sliceCache, prop.texture);
  return {
    pomBounds: slice?.pomDepthM ? propFaceBounds(prop.uvs, prop.indices) : [],
    texId: prop.texture?.id ?? '',
    positions: prop.positions,
    normals: prop.normals,
    uvs: prop.uvs ?? defaultUvs(vCount),
    colors: buildSolidColors(vCount),
    indices: prop.indices,
    slice,
    prop,
  };
};

/** Collect structure batches and static props into normalized layer draw sources with cached slices. */
export const collectLayerSources = (
  layerBatches: readonly StructureBakedBatch[],
  layerProps: readonly BakedStaticPropPrimitive[],
  textures: Readonly<Record<string, TextureAsset>>,
): LayerDrawSource[] => {
  const sliceCache = new Map<string, SourceRgbaSlice | undefined>();
  const sources: LayerDrawSource[] = layerBatches.map((raw) => {
    const needsDemote = batchNeedsDemote(raw);
    return {
      texId: raw.textureId,
      pomBounds: raw.pomBounds,
      positions: raw.positions,
      normals: raw.normals,
      uvs: raw.uvs.length > 0 ? raw.uvs : defaultUvs(raw.positions.length / 3),
      colors: raw.colors.length > 0 ? raw.colors : buildSolidColors(raw.positions.length / 3),
      indices: raw.indices,
      ...(needsDemote ? { needsDemote: true } : {}),
      slice: resolveCachedSlice(sliceCache, textures[raw.textureId]),
      rawBatch: raw,
    };
  });
  for (const prop of layerProps) sources.push(propToDrawSource(prop, sliceCache));
  return sources;
};
