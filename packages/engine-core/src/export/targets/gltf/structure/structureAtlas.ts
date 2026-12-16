import {
  appendQuadBounds,
  appendPackedBounds,
  type UvRemapRect,
} from '../../../../compiler/structure/mesh/faceBounds';
import type { StructureBakedBatch } from '../../../../compiler/structure/contract';
import {
  appendDemotedFullBatch,
  appendPackedBatch,
  countMultiQuadSavings,
  createMeshBatchBuffers,
  finalizeMeshBatchBuffers,
  splitRepeatEdges,
} from '../../../../compiler/structure/mesh/atlasDemote';
import type { TextureAsset } from '../../../../model/texture';
import type { PackedAtlasLayout } from '../../../../textures/atlas/contract';
import { packShelfAtlas } from '../../../../textures/atlas/pack';
import { blitAtlasAuxChannel, blitPaddedRgba, encodeAtlasPng } from '../material/atlasPack';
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

function remapTiles(slices: readonly SourceRgbaSlice[], rects: ReadonlyMap<string, UvRemapRect>) {
  const tiles: import('../../../../model/texture').SurfaceTile[] = [];
  for (const slice of slices) {
    const r = rects.get(slice.id)!;
    const offset = tiles.length;
    for (const {
      rect: [x, y, w, h],
      layer,
    } of slice.tiles ?? []) {
      tiles.push({
        rect: [r.u0 + x * r.uSpan, r.v0 + y * r.vSpan, w * r.uSpan, h * r.vSpan],
        layer: { ...layer, borderLayer: layer.borderLayer < 0 ? -1 : layer.borderLayer + offset },
      });
    }
  }
  return tiles;
}
// Emission is independent of albedo. Unlit atlas regions stay black even
// where their base color is bright. Pad both images at the same coordinates.
function emissionAtlas(slices: readonly SourceRgbaSlice[], layout: PackedAtlasLayout) {
  if (!slices.some((s) => s.emits)) return undefined;
  const rgba = new Uint8Array(layout.width * layout.height * 4);
  for (const slice of slices) {
    if (!slice.emits) continue;
    const { x, y, width, height } = layout.placements.get(slice.id)!;
    blitPaddedRgba(rgba, layout.width, slice.base, width, height, x, y, STRUCT_ATLAS_PAD, true);
  }
  return encodeAtlasPng(layout.width, layout.height, rgba);
}

// Unoccupied pixels should not force mixed opaque pages to store alpha.
// Blitting the authored channels afterwards preserves every normal alpha.
const atlasPage = (w: number, h: number, opaque: boolean) => {
  const rgba = new Uint8Array(w * h * 4);
  if (opaque) for (let a = 3; a < rgba.length; a += 4) rgba[a] = 255;
  return rgba;
};

const packLayerSlices = (
  atlasId: string,
  layer: 'opaque' | 'cutout' | 'emissive',
  slices: readonly SourceRgbaSlice[],
  layout: PackedAtlasLayout,
  doubleSided: boolean,
): {
  readonly asset: PackedStructureLayerAsset;
  readonly rects: ReadonlyMap<string, UvRemapRect>;
} => {
  const [w, h] = [layout.width, layout.height];
  const depth = Math.max(...slices.map((s) => s.pomDepthM));
  const [repR, repM] = [slices[0]!.roughness, slices[0]!.metallic];
  const hasDiffScalar = slices.some(
    (s) => Math.abs(s.roughness - repR) > 1e-4 || Math.abs(s.metallic - repM) > 1e-4,
  );
  const emissionPng = layer === 'opaque' ? emissionAtlas(slices, layout) : undefined;
  const baseRgba = atlasPage(w, h, !!emissionPng);
  const mrRgba =
    slices.some((s) => s.mr !== undefined) || hasDiffScalar ? new Uint8Array(w * h * 4) : undefined;
  const normRgba = slices.some((s) => s.normal !== undefined)
    ? atlasPage(w, h, !!emissionPng)
    : undefined;
  const rects = new Map<string, UvRemapRect>();
  for (const s of slices) {
    const p = layout.placements.get(s.id)!;
    rects.set(s.id, { u0: p.x / w, v0: p.y / h, uSpan: p.width / w, vSpan: p.height / h });
    blitLayerSlice(s, p, w, depth, layer === 'opaque', baseRgba, mrRgba, normRgba);
  }
  const basePng = encodeAtlasPng(w, h, baseRgba);
  const mrPng = mrRgba ? encodeAtlasPng(w, h, mrRgba) : undefined;
  const normalPng = normRgba ? encodeAtlasPng(w, h, normRgba) : undefined;
  return {
    rects,
    asset: {
      texture: {
        ...makeAtlasTextureAsset(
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
        surfaceTiles: remapTiles(slices, rects),
      },
      basePng,
      emissionPng,
      ...(mrPng ? { mrPng } : {}),
      ...(normalPng ? { normalPng } : {}),
    },
  };
};

const mergeLayerGeometry = (
  layer: 'opaque' | 'cutout' | 'emissive',
  atlasId: string,
  sources: readonly LayerDrawSource[],
  rects: ReadonlyMap<string, UvRemapRect>,
  relief: boolean,
): StructureBakedBatch => {
  const dst = createMeshBatchBuffers();
  const pomBounds: number[] = [];
  for (const src of sources) {
    const rect = rects.get(src.texId);
    if (!rect) throw new Error(`Missing structure atlas rectangle for ${src.texId}`);
    if (src.needsDemote) {
      const start = dst.uvs.length;
      appendDemotedFullBatch(dst, src, rect);
      if (relief) appendQuadBounds(pomBounds, dst.uvs.subarray(), start);
      continue;
    }
    if (relief) appendPackedBounds(pomBounds, src.pomBounds, src.positions.length / 3, rect);
    appendPackedBatch(dst, src, rect);
  }
  return {
    layer,
    textureId: atlasId,
    ...finalizeMeshBatchBuffers(dst),
    pomBounds,
  };
};

function standaloneBatch(batch: StructureBakedBatch): StructureBakedBatch {
  if (!batch.pomBounds.length) return batch;
  const geometry = splitRepeatEdges(batch);
  if (!geometry) return batch;
  const pomBounds: number[] = [];
  appendQuadBounds(pomBounds, geometry.uvs);
  return { ...batch, ...geometry, pomBounds };
}

const unpackedSourceBatches = (
  layer: 'opaque' | 'cutout' | 'emissive',
  sources: readonly LayerDrawSource[],
  nextTextures: Record<string, TextureAsset>,
): StructureBakedBatch[] => {
  const out: StructureBakedBatch[] = [];
  for (const src of sources) {
    if (src.rawBatch) {
      out.push(src.needsDemote ? standaloneBatch(src.rawBatch) : src.rawBatch);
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
      layer: src.prop?.layer ?? layer,
      textureId: src.texId,
      pomBounds: src.pomBounds,
      positions: Array.from(src.positions),
      normals: Array.from(src.normals),
      uvs: Array.from(src.uvs),
      colors: Array.from(src.colors),
      indices: Array.from(src.indices),
    });
  }
  return out;
};

type PackableSource = LayerDrawSource & { readonly slice: SourceRgbaSlice };

// The same image can occur in both layers. Give those UV islands separate
// rectangles so only the emitting copy contributes to the emission map.
const emissionSource = (src: PackableSource): PackableSource => {
  const emits = (src.rawBatch ?? src.prop)?.layer === 'emissive';
  const texId = (emits ? '1:' : '0:') + src.texId;
  return { ...src, texId, slice: { ...src.slice, id: texId, emits } };
};

// Combining already packed sheets can double both dimensions for a single
// gutter. Keep every source texel and its padding but omit the unused tail.
const occupiedLayout = ({ placements }: PackedAtlasLayout): PackedAtlasLayout => {
  let width = 0,
    height = 0;
  for (const p of placements.values()) {
    width = Math.max(width, p.x + p.width + STRUCT_ATLAS_PAD);
    height = Math.max(height, p.y + p.height + STRUCT_ATLAS_PAD);
  }
  return { width, height, placements };
};

const packSourcesWithFallback = (
  layer: 'opaque' | 'cutout' | 'emissive',
  sources: readonly PackableSource[],
  baseAtlasId: string,
  doubleSided: boolean,
  seqRef: { count: number },
  nextTextures: Record<string, TextureAsset>,
  preEncoded: Map<string, PackedStructureLayerAsset>,
): StructureBakedBatch[] => {
  const sliceList = [...new Map(sources.map((s) => [s.slice.id, s.slice])).values()];
  if (sliceList.length === 0) return [];
  const layout = packShelfAtlas(
    sliceList.map((s) => ({ id: s.id, width: s.width, height: s.height })),
    { gutterPx: STRUCT_ATLAS_PAD * 2, borderMarginPx: STRUCT_ATLAS_PAD, minDim: 1 },
  );
  if (layout) {
    const seq = seqRef.count++;
    const atlasId = seq === 0 ? baseAtlasId : `${baseAtlasId}_${seq}`;
    const packed = packLayerSlices(
      atlasId,
      layer,
      sliceList,
      sliceList.some((s) => s.emits) ? occupiedLayout(layout) : layout,
      doubleSided,
    );
    nextTextures[atlasId] = packed.asset.texture;
    preEncoded.set(atlasId, packed.asset);
    return [
      mergeLayerGeometry(
        layer,
        atlasId,
        sources,
        packed.rects,
        Boolean(packed.asset.texture.pbr?.pomDepthM),
      ),
    ];
  }
  if (sliceList.length < 2) return unpackedSourceBatches(layer, sources, nextTextures);
  const mid = Math.floor(sliceList.length / 2);
  const leftIds = new Set(sliceList.slice(0, mid).map((s) => s.id));
  const left: PackableSource[] = [];
  const right: PackableSource[] = [];
  for (const source of sources) (leftIds.has(source.slice.id) ? left : right).push(source);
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

// Cap subdivision per layer before allocating streams. Each expanded quad
// needs 44 doubles and six indices in the builder, another 50 numbers on
// publication and up to 16 bounds. Allow for doubled builder capacity.
const EXPANSION_BYTES_PER_QUAD = 2 * (44 * 8 + 6 * 4) + (50 + 16) * 8;
const EXPANSION_BUDGET = 4 * 1024 * 1024;

const hasSlice = (source: LayerDrawSource): source is PackableSource => source.slice !== undefined;

const partitionSources = (sources: readonly LayerDrawSource[]) => {
  const packable: PackableSource[] = [];
  const standalone: LayerDrawSource[] = [];
  let remaining = EXPANSION_BUDGET;
  for (const source of sources) {
    const quads = source.needsDemote
      ? source.indices.length / 6 + countMultiQuadSavings(source.uvs)
      : 0;
    const bytes = quads * EXPANSION_BYTES_PER_QUAD;
    if (hasSlice(source) && bytes <= remaining) {
      remaining -= bytes;
      packable.push(source);
    } else standalone.push(source);
  }
  return { packable, standalone };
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
  if (
    layerBatches.length === 1 &&
    layerBatches[0]!.layer === layer &&
    layerProps.length === 0 &&
    !batchNeedsDemote(layerBatches[0]!)
  ) {
    // Border surfaces already occupy a padded sheet. Give opaque atlases the same
    // export identity as a collapsed layer without padding or resampling them again.
    const batch = layerBatches[0]!;
    const texture = textures[batch.textureId];
    if (layer !== 'opaque' || !texture?.packedAtlas) return layerBatches;
    // Keep the image name stable for content-based reuse across LODs.
    nextTextures[atlasId] = { ...texture, id: atlasId };
    return [{ ...batch, textureId: atlasId }];
  }
  const sources = collectLayerSources(layerBatches, layerProps, textures);
  const { packable, standalone } = partitionSources(sources);
  return [
    ...packSourcesWithFallback(
      layer,
      layer === 'opaque' && packable.some((s) => (s.rawBatch ?? s.prop)?.layer === 'emissive')
        ? packable.map(emissionSource)
        : packable,
      atlasId,
      doubleSided,
      { count: 0 },
      nextTextures,
      preEncoded,
    ),
    ...unpackedSourceBatches(layer, standalone, nextTextures),
  ];
};

// A bordered repeat shares its sheet with the surrounding packed fragments.
// Resolve it before the single-sheet fast path or any further atlas remapping.
function resolveAtlasRepeats(
  batch: StructureBakedBatch,
  textures: Readonly<Record<string, TextureAsset>>,
): StructureBakedBatch {
  const { repeats, layer, role, textureId } = batch;
  if (!repeats) return batch;
  const dst = createMeshBatchBuffers();
  let cursor = 0;
  const uvs = Float64Array.from(batch.uvs);
  for (const { start, end, rect, localUvs } of repeats) {
    uvs.set(localUvs, start * 8);
    appendDemotedFullBatch(dst, batch, undefined, cursor, start);
    appendDemotedFullBatch(dst, { ...batch, uvs }, rect, start, end);
    cursor = end;
  }
  appendDemotedFullBatch(dst, batch, undefined, cursor);
  const pomBounds: number[] = [];
  if (textures[textureId]?.pbr?.pomDepthM) appendQuadBounds(pomBounds, dst.uvs.subarray());
  return { layer, role, textureId, pomBounds, ...finalizeMeshBatchBuffers(dst) };
}

const combinedLayer = (combine: boolean, layer: StructureBakedBatch['layer'], masked: boolean) =>
  combine && layer === 'emissive' && !masked ? 'opaque' : layer;

const isActiveStructureBatch = (b: StructureBakedBatch): boolean =>
  b.indices.length > 0 && b.positions.length > 0;

const appendPassThroughBatches = (
  batches: readonly StructureBakedBatch[],
  out: StructureBakedBatch[],
): void => {
  for (const b of batches) {
    if (b.isFoliage && isActiveStructureBatch(b)) {
      out.push(b);
    } else if (b.layer !== 'opaque' && b.layer !== 'cutout' && b.layer !== 'emissive') {
      out.push(standaloneBatch(b));
    }
  }
};

/** Collapse per-layer structure batches and unique static props into single packed layer atlases. */
export const collapseStructureBatches = (
  batches: readonly StructureBakedBatch[],
  textures: Readonly<Record<string, TextureAsset>>,
  uniqueProps: readonly BakedStaticPropPrimitive[],
  atlasPrefix: string,
  layers: ReadonlySet<'opaque' | 'cutout' | 'emissive'> = new Set(['opaque', 'cutout', 'emissive']),
  combineEmission = false,
): CollapsedStructureLayerResult => {
  const nextTextures: Record<string, TextureAsset> = { ...textures };
  const preEncoded = new Map<string, PackedStructureLayerAsset>();
  const outBatches: StructureBakedBatch[] = [];

  for (const layer of ['opaque', 'cutout', 'emissive'] as const) {
    const lb = batches
      .filter(
        (b) =>
          !b.isFoliage &&
          isActiveStructureBatch(b) &&
          combinedLayer(
            combineEmission,
            b.layer,
            textures[b.textureId]?.renderSides === 'double',
          ) === layer,
      )
      .map((b) => resolveAtlasRepeats(b, textures));
    const lp = uniqueProps.filter(
      (p) => combinedLayer(combineEmission, p.layer, !!p.masked) === layer,
    );
    if (!layers.has(layer) && lp.length === 0) {
      outBatches.push(...lb.map(standaloneBatch));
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
  appendPassThroughBatches(batches, outBatches);
  return { batches: outBatches, textures: nextTextures, preEncoded };
};
