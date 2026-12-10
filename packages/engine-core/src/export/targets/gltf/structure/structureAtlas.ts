import type { StructureBakedBatch } from '../../../../compiler/structure/contract';
import { GrowableFloat64, GrowableUint32 } from '../../../../math/typedBuffer';
import type { TextureAsset } from '../../../../model/texture';
import type { PackedAtlasLayout } from '../../../../textures/atlas/contract';
import { packShelfAtlas } from '../../../../textures/atlas/pack';
import { encodeCanonicalPng } from '../../../../textures/textureRecipe/png';
import { blitAtlasAuxChannel, blitPaddedRgba, wrapCanonicalRgba } from '../material/atlasPack';
import {
  batchNeedsDemote,
  collectLayerSources,
  makeAtlasTextureAsset,
  type BakedStaticPropPrimitive,
  type LayerDrawSource,
  type PackedStructureLayerAsset,
  type SourceRgbaSlice,
} from './atlasSlice';

interface CollapsedStructureLayerResult {
  readonly batches: readonly StructureBakedBatch[];
  readonly textures: Readonly<Record<string, TextureAsset>>;
  readonly preEncoded: ReadonlyMap<string, PackedStructureLayerAsset>;
}

const STRUCT_ATLAS_PAD = 1;

const blitLayerSlice = (
  s: SourceRgbaSlice,
  p: { x: number; y: number; width: number; height: number },
  w: number,
  depth: number,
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
      128,
    ];
    blitAtlasAuxChannel(mrRgba, w, s.mr, p, STRUCT_ATLAS_PAD, fallback);
    if (depth > 0 && depth !== s.pomDepthM) {
      const scale = s.pomDepthM / depth;
      for (let y = p.y - STRUCT_ATLAS_PAD; y < p.y + p.height + STRUCT_ATLAS_PAD; y++) {
        for (let x = p.x - STRUCT_ATLAS_PAD; x < p.x + p.width + STRUCT_ATLAS_PAD; x++) {
          const a = (y * w + x) * 4 + 3;
          mrRgba[a] = Math.round(mrRgba[a]! * scale);
        }
      }
    }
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
  const depth = Math.max(...slices.map((s) => s.pomDepthM));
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
    blitLayerSlice(s, p, w, depth, layer === 'opaque', baseRgba, mrRgba, normRgba);
  }
  const basePng = encodeCanonicalPng(wrapCanonicalRgba(w, h, baseRgba));
  const mrPng = mrRgba ? encodeCanonicalPng(wrapCanonicalRgba(w, h, mrRgba)) : undefined;
  const normalPng = normRgba ? encodeCanonicalPng(wrapCanonicalRgba(w, h, normRgba)) : undefined;
  return {
    rects,
    asset: {
      texture: makeAtlasTextureAsset(
        atlasId,
        w,
        h,
        layer,
        basePng,
        mrPng,
        repR,
        repM,
        depth,
        doubleSided,
      ),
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
    if (!rect) throw new Error(`Missing structure atlas rectangle for ${src.texId}`);
    uvs.ensure(src.uvs.length);
    for (let i = 0; i < src.uvs.length; i += 2) {
      const u = src.uvs[i]!;
      const v = src.uvs[i + 1]!;
      uvs.push2(rect.u0 + u * rect.uSpan, rect.v0 + v * rect.vSpan);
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
    const texture = src.prop?.texture;
    if (texture) {
      nextTextures[texture.id] =
        src.prop?.masked && texture.renderSides !== 'double'
          ? { ...texture, renderSides: 'double' }
          : texture;
    }
    out.push({
      layer,
      textureId: src.texId,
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
  const layout = packShelfAtlas(
    sliceList.map((s) => ({ id: s.id, width: s.width, height: s.height })),
    { gutterPx: STRUCT_ATLAS_PAD * 2, borderMarginPx: STRUCT_ATLAS_PAD, minDim: 1 },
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
  const packable = sources.filter((source) => source.slice);
  const standalone = sources.filter((source) => !source.slice);
  return [
    ...packSourcesWithFallback(
      layer,
      packable,
      atlasId,
      doubleSided,
      { count: 0 },
      nextTextures,
      preEncoded,
    ),
    ...unpackedSourceBatches(layer, standalone, nextTextures),
  ];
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
