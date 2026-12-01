import { decodePngBase64Rgba } from '../../../audit/pngDecode';
import type { StructureBakedBatch } from '../../../compiler/structure/contract';
import {
  appendDemotedFullBatch,
  createMeshBatchBuffers,
} from '../../../compiler/structure/atlasDemote';
import { deepFreeze } from '../../../immutable';
import { GrowableFloat64, GrowableUint32 } from '../../../math/typedBuffer';
import type { TextureAsset } from '../../../model/texture';
import { encodeCanonicalPng } from '../../../textures/textureRecipe/png';
import {
  canonicalRgbaBackingBuffer,
  rasterizeTextureSpec,
} from '../../../textures/textureRecipe/raster';
import {
  blitAtlasAuxChannel,
  blitPaddedRgba,
  tryPackAtlasBoxes,
  wrapCanonicalRgba,
  type PackedAtlasLayout,
} from './atlasPack';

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

export interface CollapsedStructureLayerResult {
  readonly batches: readonly StructureBakedBatch[];
  readonly textures: Readonly<Record<string, TextureAsset>>;
  readonly preEncoded: ReadonlyMap<string, PackedStructureLayerAsset>;
}

interface SourceRgbaSlice {
  readonly id: string;
  readonly width: number;
  readonly height: number;
  readonly base: Uint8Array;
  readonly mr?: Uint8Array;
  readonly normal?: Uint8Array;
  readonly roughness: number;
  readonly metallic: number;
}

interface LayerDrawSource {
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

const STRUCT_ATLAS_PAD = 1;

const cropRgba = (src: Uint8Array, srcW: number, w: number, h: number): Uint8Array => {
  if (w === srcW) return src.subarray(0, w * h * 4);
  const out = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y += 1) {
    out.set(src.subarray(y * srcW * 4, (y * srcW + w) * 4), y * w * 4);
  }
  return out;
};

const extractSlice = (tex: TextureAsset, cropHalf: boolean): SourceRgbaSlice | undefined => {
  if (!tex.raster) return undefined;
  const canonical = rasterizeTextureSpec(tex.width, tex.height, tex.raster);
  const fullBase = canonicalRgbaBackingBuffer(canonical.rgba) ?? canonical.rgba.copy();
  const w = cropHalf ? Math.max(1, Math.floor(tex.width / 2)) : tex.width;
  const h = cropHalf ? Math.max(1, Math.floor(tex.height / 2)) : tex.height;
  const mrDec = tex.pbr?.metallicRoughnessPngBase64
    ? decodePngBase64Rgba(tex.pbr.metallicRoughnessPngBase64)
    : null;
  const nDec = tex.pbr?.normalPngBase64 ? decodePngBase64Rgba(tex.pbr.normalPngBase64) : null;
  return {
    id: tex.id,
    width: w,
    height: h,
    base: cropHalf ? cropRgba(fullBase, tex.width, w, h) : fullBase,
    ...(mrDec ? { mr: cropHalf ? cropRgba(mrDec.rgba, mrDec.width, w, h) : mrDec.rgba } : {}),
    ...(nDec ? { normal: cropHalf ? cropRgba(nDec.rgba, nDec.width, w, h) : nDec.rgba } : {}),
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

const batchNeedsDemote = (batch: StructureBakedBatch): boolean => {
  if (batch.textureId.startsWith('struct_opaque_')) return true;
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

const makeAtlasTextureAsset = (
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
    pbr: mrPng ? { roughness: 1, metallic: 1 } : { roughness: repRoughness, metallic: repMetallic },
  });

const resolveCachedSlice = (
  sliceCache: Map<string, SourceRgbaSlice | undefined>,
  tex: TextureAsset | undefined,
  cropHalf: boolean,
): SourceRgbaSlice | undefined => {
  if (!tex) return undefined;
  const key = `${tex.id}:${cropHalf ? 1 : 0}`;
  if (!sliceCache.has(key)) sliceCache.set(key, extractSlice(tex, cropHalf));
  return sliceCache.get(key);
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
    slice: resolveCachedSlice(sliceCache, prop.texture, false),
    prop,
  };
};

const collectLayerSources = (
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
      slice: resolveCachedSlice(
        sliceCache,
        textures[b.textureId],
        raw.textureId.startsWith('struct_opaque_'),
      ),
      rawBatch: raw,
    };
  });
  for (const prop of layerProps) sources.push(propToDrawSource(prop, sliceCache));
  return sources;
};

const blitLayerSlice = (
  s: SourceRgbaSlice,
  p: { x: number; y: number; width: number; height: number },
  w: number,
  opaque: boolean,
  baseRgba: Uint8Array,
  mrRgba: Uint8Array | undefined,
  normRgba: Uint8Array | undefined,
): void => {
  blitPaddedRgba(baseRgba, w, s.base, p.width, p.height, p.x, p.y, STRUCT_ATLAS_PAD, opaque);
  if (mrRgba) {
    const fallback: [number, number, number, number] = [
      255,
      Math.round(s.roughness * 255),
      Math.round(s.metallic * 255),
      255,
    ];
    blitAtlasAuxChannel(mrRgba, w, s.mr, p, STRUCT_ATLAS_PAD, fallback);
  }
  if (normRgba)
    blitAtlasAuxChannel(normRgba, w, s.normal, p, STRUCT_ATLAS_PAD, [128, 128, 255, 255]);
};

const packLayerSlices = (
  atlasId: string,
  layer: 'opaque' | 'cutout' | 'emissive',
  slices: readonly SourceRgbaSlice[],
  layout: PackedAtlasLayout,
  doubleSided: boolean,
): {
  readonly asset: PackedStructureLayerAsset;
  readonly rects: ReadonlyMap<string, { u0: number; v0: number; uSpan: number; vSpan: number }>;
} => {
  const [w, h] = [layout.width, layout.height];
  const [repR, repM] = [slices[0]!.roughness, slices[0]!.metallic];
  const hasDiffScalar = slices.some(
    (s) => Math.abs(s.roughness - repR) > 1e-4 || Math.abs(s.metallic - repM) > 1e-4,
  );
  const baseRgba = new Uint8Array(w * h * 4);
  const mrRgba =
    slices.some((s) => s.mr !== undefined) || hasDiffScalar ? new Uint8Array(w * h * 4) : undefined;
  const normRgba = slices.some((s) => s.normal !== undefined)
    ? new Uint8Array(w * h * 4)
    : undefined;
  const rects = new Map<string, { u0: number; v0: number; uSpan: number; vSpan: number }>();
  for (const s of slices) {
    const p = layout.placements.get(s.id)!;
    rects.set(s.id, { u0: p.x / w, v0: p.y / h, uSpan: p.width / w, vSpan: p.height / h });
    blitLayerSlice(s, p, w, layer === 'opaque', baseRgba, mrRgba, normRgba);
  }
  const basePng = encodeCanonicalPng(wrapCanonicalRgba(w, h, baseRgba));
  const mrPng = mrRgba ? encodeCanonicalPng(wrapCanonicalRgba(w, h, mrRgba)) : undefined;
  const normalPng = normRgba ? encodeCanonicalPng(wrapCanonicalRgba(w, h, normRgba)) : undefined;
  return {
    rects,
    asset: {
      texture: makeAtlasTextureAsset(atlasId, w, h, layer, basePng, mrPng, repR, repM, doubleSided),
      basePng,
      ...(mrPng ? { mrPng } : {}),
      ...(normalPng ? { normalPng } : {}),
    },
  };
};

const mergeLayerGeometry = (
  layer: 'opaque' | 'cutout' | 'emissive',
  atlasId: string,
  sources: readonly LayerDrawSource[],
  rects: ReadonlyMap<string, { u0: number; v0: number; uSpan: number; vSpan: number }>,
): StructureBakedBatch => {
  const positions = new GrowableFloat64();
  const normals = new GrowableFloat64();
  const uvs = new GrowableFloat64();
  const colors = new GrowableFloat64();
  const indices = new GrowableUint32();
  for (const src of sources) {
    const base = positions.length / 3;
    positions.pushArray(src.positions);
    normals.pushArray(src.normals);
    colors.pushArray(src.colors);
    const rect = rects.get(src.texId);
    uvs.ensure(src.uvs.length);
    for (let i = 0; i < src.uvs.length; i += 2) {
      const u = src.uvs[i]!;
      const v = src.uvs[i + 1]!;
      uvs.push2(rect ? rect.u0 + u * rect.uSpan : u, rect ? rect.v0 + v * rect.vSpan : v);
    }
    indices.pushOffset(src.indices, base);
  }
  return {
    layer,
    textureId: atlasId,
    positions: positions.toArray(),
    normals: normals.toArray(),
    uvs: uvs.toArray(),
    colors: colors.toArray(),
    indices: indices.toArray(),
  };
};

const unpackedSourceBatches = (
  layer: 'opaque' | 'cutout' | 'emissive',
  sources: readonly LayerDrawSource[],
  nextTextures: Record<string, TextureAsset>,
): StructureBakedBatch[] => {
  const out: StructureBakedBatch[] = [];
  for (const src of sources) {
    if (src.rawBatch) {
      out.push(src.rawBatch);
      continue;
    }
    if (!src.prop?.texture) continue;
    nextTextures[src.prop.texture.id] =
      src.prop.masked && src.prop.texture.renderSides !== 'double'
        ? { ...src.prop.texture, renderSides: 'double' }
        : src.prop.texture;
    out.push({
      layer,
      textureId: src.prop.texture.id,
      positions: Array.from(src.positions),
      normals: Array.from(src.normals),
      uvs: Array.from(src.uvs),
      colors: Array.from(src.colors),
      indices: Array.from(src.indices),
    });
  }
  return out;
};

const collectUniqueSlices = (sources: readonly LayerDrawSource[]): SourceRgbaSlice[] => {
  const unique = new Map<string, SourceRgbaSlice>();
  for (const src of sources) {
    if (src.slice && !unique.has(src.slice.id)) unique.set(src.slice.id, src.slice);
  }
  return [...unique.values()];
};

const packSourcesWithFallback = (
  layer: 'opaque' | 'cutout' | 'emissive',
  sources: readonly LayerDrawSource[],
  baseAtlasId: string,
  doubleSided: boolean,
  seqRef: { count: number },
  nextTextures: Record<string, TextureAsset>,
  preEncoded: Map<string, PackedStructureLayerAsset>,
): StructureBakedBatch[] => {
  const sliceList = collectUniqueSlices(sources);
  if (sliceList.length === 0) return unpackedSourceBatches(layer, sources, nextTextures);
  const layout = tryPackAtlasBoxes(
    sliceList.map((s) => ({ id: s.id, width: s.width, height: s.height })),
    STRUCT_ATLAS_PAD,
  );
  if (layout) {
    const seq = seqRef.count++;
    const atlasId = seq === 0 ? baseAtlasId : `${baseAtlasId}_${seq}`;
    const packed = packLayerSlices(atlasId, layer, sliceList, layout, doubleSided);
    nextTextures[atlasId] = packed.asset.texture;
    preEncoded.set(atlasId, packed.asset);
    return [mergeLayerGeometry(layer, atlasId, sources, packed.rects)];
  }
  if (sliceList.length < 2) return unpackedSourceBatches(layer, sources, nextTextures);
  const mid = Math.floor(sliceList.length / 2);
  const leftIds = new Set(sliceList.slice(0, mid).map((s) => s.id));
  const left = sources.filter((s) => s.slice && leftIds.has(s.slice.id));
  const right = sources.filter((s) => !s.slice || !leftIds.has(s.slice.id));
  return [
    ...packSourcesWithFallback(
      layer,
      left,
      baseAtlasId,
      doubleSided,
      seqRef,
      nextTextures,
      preEncoded,
    ),
    ...packSourcesWithFallback(
      layer,
      right,
      baseAtlasId,
      doubleSided,
      seqRef,
      nextTextures,
      preEncoded,
    ),
  ];
};

const packSingleLayer = (
  layer: 'opaque' | 'cutout' | 'emissive',
  layerBatches: readonly StructureBakedBatch[],
  layerProps: readonly BakedStaticPropPrimitive[],
  textures: Readonly<Record<string, TextureAsset>>,
  atlasId: string,
  doubleSided: boolean,
  nextTextures: Record<string, TextureAsset>,
  preEncoded: Map<string, PackedStructureLayerAsset>,
): readonly StructureBakedBatch[] => {
  if (layerBatches.length === 0 && layerProps.length === 0) return [];
  if (layerBatches.length === 1 && layerProps.length === 0 && !batchNeedsDemote(layerBatches[0]!)) {
    return layerBatches;
  }
  const sources = collectLayerSources(layerBatches, layerProps, textures);
  return packSourcesWithFallback(
    layer,
    sources,
    atlasId,
    doubleSided,
    { count: 0 },
    nextTextures,
    preEncoded,
  );
};

/** Collapse per-layer structure batches and unique static props into single packed layer atlases. */
export const collapseStructureBatches = (
  batches: readonly StructureBakedBatch[],
  textures: Readonly<Record<string, TextureAsset>>,
  uniqueProps: readonly BakedStaticPropPrimitive[],
  atlasPrefix: string,
  layers: ReadonlySet<'opaque' | 'cutout' | 'emissive'> = new Set(['opaque', 'cutout', 'emissive']),
): CollapsedStructureLayerResult => {
  const nextTextures: Record<string, TextureAsset> = { ...textures };
  const preEncoded = new Map<string, PackedStructureLayerAsset>();
  const outBatches: StructureBakedBatch[] = [];
  for (const layer of ['opaque', 'cutout', 'emissive'] as const) {
    const lb = batches.filter(
      (b) => b.layer === layer && b.indices.length > 0 && b.positions.length > 0,
    );
    const lp = uniqueProps.filter((p) => p.layer === layer);
    if (!layers.has(layer) && lp.length === 0) {
      outBatches.push(...lb);
      continue;
    }
    const maskedLp = layer === 'emissive' ? lp.filter((p) => p.masked) : [];
    const baseLp = layer === 'emissive' ? lp.filter((p) => !p.masked) : lp;
    outBatches.push(
      ...packSingleLayer(
        layer,
        lb,
        baseLp,
        textures,
        `${atlasPrefix}_${layer}`,
        false,
        nextTextures,
        preEncoded,
      ),
    );
    if (maskedLp.length > 0) {
      outBatches.push(
        ...packSingleLayer(
          layer,
          [],
          maskedLp,
          textures,
          `${atlasPrefix}_emissive_mask`,
          true,
          nextTextures,
          preEncoded,
        ),
      );
    }
  }
  for (const b of batches) {
    if (b.layer !== 'opaque' && b.layer !== 'cutout' && b.layer !== 'emissive') {
      outBatches.push(b);
    }
  }
  return { batches: outBatches, textures: nextTextures, preEncoded };
};
