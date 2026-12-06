import { decodePngBase64Rgba } from '../../../../audit/raster/pngDecode';
import {
  appendDemotedFullBatch,
  createMeshBatchBuffers,
} from '../../../../compiler/structure/mesh/atlasDemote';
import type { StructureBakedBatch } from '../../../../compiler/structure/contract';
import { deepFreeze } from '../../../../immutable';
import type { TextureAsset } from '../../../../model/texture';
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
  readonly basePng: Uint8Array;
  readonly mrPng?: Uint8Array;
  readonly normalPng?: Uint8Array;
}

export interface SourceRgbaSlice {
  readonly id: string;
  readonly width: number;
  readonly height: number;
  readonly base: Uint8Array;
  readonly mr?: Uint8Array;
  readonly normal?: Uint8Array;
  readonly roughness: number;
  readonly metallic: number;
}

export interface LayerDrawSource {
  readonly texId: string;
  readonly positions: ArrayLike<number>;
  readonly normals: ArrayLike<number>;
  readonly uvs: ArrayLike<number>;
  readonly colors: ArrayLike<number>;
  readonly indices: ArrayLike<number>;
  readonly slice?: SourceRgbaSlice;
  readonly rawBatch?: StructureBakedBatch;
  readonly prop?: BakedStaticPropPrimitive;
}

const decodeBaseSlice = (tex: TextureAsset): Uint8Array | undefined => {
  if (tex.pbr?.baseColorPngBase64) {
    return decodePngBase64Rgba(tex.pbr.baseColorPngBase64)?.rgba;
  }
  if (!tex.raster) return undefined;
  const canonical = rasterizeTextureSpec(tex.width, tex.height, tex.raster);
  return canonicalRgbaBackingBuffer(canonical.rgba) ?? canonical.rgba.copy();
};

const extractSlice = (tex: TextureAsset): SourceRgbaSlice | undefined => {
  const base = decodeBaseSlice(tex);
  if (!base) return undefined;
  const mrDec = tex.pbr?.metallicRoughnessPngBase64
    ? decodePngBase64Rgba(tex.pbr.metallicRoughnessPngBase64)
    : null;
  const nDec = tex.pbr?.normalPngBase64 ? decodePngBase64Rgba(tex.pbr.normalPngBase64) : null;
  return {
    id: tex.id,
    width: tex.width,
    height: tex.height,
    base,
    ...(mrDec ? { mr: mrDec.rgba } : {}),
    ...(nDec ? { normal: nDec.rgba } : {}),
    roughness: tex.pbr?.roughness ?? 0.88,
    metallic: tex.pbr?.metallic ?? 0,
  };
};

const demoteRepeatingBatch = (batch: StructureBakedBatch): StructureBakedBatch => {
  const src = createMeshBatchBuffers();
  src.positions.pushArray(batch.positions);
  src.normals.pushArray(batch.normals);
  src.uvs.pushArray(batch.uvs);
  src.colors.pushArray(batch.colors);
  src.indices.pushArray(batch.indices);
  const dst = createMeshBatchBuffers();
  appendDemotedFullBatch(dst, src);
  return {
    layer: batch.layer,
    textureId: batch.textureId,
    positions: dst.positions.toArray(),
    normals: dst.normals.toArray(),
    uvs: dst.uvs.toArray(),
    colors: dst.colors.toArray(),
    indices: dst.indices.toArray(),
  };
};

/** Check whether a baked structure batch requires UV tiling demotion before atlas packing. */
export const batchNeedsDemote = (batch: StructureBakedBatch): boolean => {
  for (let i = 0; i < batch.uvs.length; i += 1) {
    const v = batch.uvs[i]!;
    if (v < -1e-4 || v > 1 + 1e-4) return true;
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
    atlasMode: 'preserve',
    packedAtlas: true,
    pbr: mrPng ? { roughness: 1, metallic: 1 } : { roughness: repRoughness, metallic: repMetallic },
  });

const resolveCachedSlice = (
  sliceCache: Map<string, SourceRgbaSlice | undefined>,
  tex: TextureAsset | undefined,
): SourceRgbaSlice | undefined => {
  if (!tex) return undefined;
  if (!sliceCache.has(tex.id)) sliceCache.set(tex.id, extractSlice(tex));
  return sliceCache.get(tex.id);
};

const propToDrawSource = (
  prop: BakedStaticPropPrimitive,
  sliceCache: Map<string, SourceRgbaSlice | undefined>,
): LayerDrawSource => {
  const vCount = prop.positions.length / 3;
  return {
    texId: prop.texture?.id ?? '',
    positions: prop.positions,
    normals: prop.normals,
    uvs: prop.uvs ?? defaultUvs(vCount),
    colors: buildSolidColors(vCount),
    indices: prop.indices,
    slice: resolveCachedSlice(sliceCache, prop.texture),
    prop,
  };
};

/** Collect demoted batches and static props into normalized layer draw sources with cached slices. */
export const collectLayerSources = (
  layerBatches: readonly StructureBakedBatch[],
  layerProps: readonly BakedStaticPropPrimitive[],
  textures: Readonly<Record<string, TextureAsset>>,
): LayerDrawSource[] => {
  const sliceCache = new Map<string, SourceRgbaSlice | undefined>();
  const sources: LayerDrawSource[] = layerBatches.map((raw) => {
    const b = batchNeedsDemote(raw) ? demoteRepeatingBatch(raw) : raw;
    return {
      texId: b.textureId,
      positions: b.positions,
      normals: b.normals,
      uvs: b.uvs.length > 0 ? b.uvs : defaultUvs(b.positions.length / 3),
      colors: b.colors.length > 0 ? b.colors : buildSolidColors(b.positions.length / 3),
      indices: b.indices,
      slice: resolveCachedSlice(sliceCache, textures[b.textureId]),
      rawBatch: raw,
    };
  });
  for (const prop of layerProps) sources.push(propToDrawSource(prop, sliceCache));
  return sources;
};
