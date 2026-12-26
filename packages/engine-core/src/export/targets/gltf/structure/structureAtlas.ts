import { getArtDirectionMaterial } from '../../../../../../../packages/library/sdk/spec/artDirection';
import {
  appendQuadBounds,
  appendPackedBounds,
  propFaceBounds,
} from '../../../../compiler/structure/mesh/atlasTiles';
import { resolveStructureLayerMaterial } from '../../../../compiler/structure';
import type { StructureBakedBatch, UvRemapRect } from '../../../../compiler/structure/contract';
import {
  appendDemotedFullBatch,
  appendPackedBatch,
  countMultiQuadSavings,
  createMeshBatchBuffers,
  DEMOTE_UV_EPS,
  finalizeMeshBatchBuffers,
  splitRepeatEdges,
} from '../../../../compiler/structure/mesh/atlasDemote';
import { deepFreeze } from '../../../../immutable';
import type { SurfaceTile, TextureAsset, TexturePbrMapRaster } from '../../../../model/texture';
import type { PackedAtlasLayout } from '../../../../textures/atlas/contract';
import {
  canonicalRgbaBackingBuffer,
  rasterizeTextureSpec,
} from '../../../../textures/textureRecipe/raster';
import { assembleAtlasPage, packShelfGroups, type PbrChannelPngs } from '../material/atlasPack';

export interface BakedStaticPropPrimitive {
  readonly layer: 'opaque' | 'cutout' | 'emissive';
  readonly masked?: boolean;
  readonly texture?: TextureAsset;
  readonly positions: ArrayLike<number>;
  readonly normals: ArrayLike<number>;
  readonly uvs?: ArrayLike<number>;
  readonly indices: ArrayLike<number>;
}

export interface PackedStructureLayerAsset extends PbrChannelPngs {
  readonly texture: TextureAsset;
}

interface StructureSlice {
  readonly id: string;
  readonly width: number;
  readonly height: number;
  readonly base: ArrayLike<number>;
  readonly mr?: TexturePbrMapRaster;
  readonly normal?: TexturePbrMapRaster;
  readonly roughness: number;
  readonly metallic: number;
  readonly pomDepthM: number;
  readonly emits?: boolean;
  readonly tiles?: TextureAsset['surfaceTiles'];
}

interface LayerDrawSource {
  readonly pomBounds: readonly number[];
  readonly texId: string;
  readonly positions: ArrayLike<number>;
  readonly normals: ArrayLike<number>;
  readonly uvs: ArrayLike<number>;
  readonly colors: ArrayLike<number>;
  readonly indices: ArrayLike<number>;
  readonly needsDemote?: boolean;
  readonly slice?: StructureSlice;
  readonly rawBatch?: StructureBakedBatch;
  readonly prop?: BakedStaticPropPrimitive;
}

type PackableSource = LayerDrawSource & { readonly slice: StructureSlice };

const STRUCT_ATLAS_PAD = 1;
const DEFAULT_DIELECTRIC_ROUGHNESS = getArtDirectionMaterial('roof_slate').roughness;

// Cap subdivision per layer before allocating streams. Each expanded quad
// needs 44 doubles and six indices in the builder, another 50 numbers on
// publication and up to 16 bounds. Allow for doubled builder capacity.
const EXPANSION_BYTES_PER_QUAD = 2 * (44 * 8 + 6 * 4) + (50 + 16) * 8;
const EXPANSION_BUDGET = 4 * 1024 * 1024;

const batchNeedsDemote = (batch: StructureBakedBatch): boolean => {
  for (let i = 0; i < batch.uvs.length; i += 1) {
    const v = batch.uvs[i]!;
    if (v < -DEMOTE_UV_EPS || v > 1 + DEMOTE_UV_EPS) return true;
  }
  return false;
};

const extractSlice = (
  cache: Map<string, StructureSlice | undefined>,
  tex: TextureAsset | undefined,
): StructureSlice | undefined => {
  if (!tex || tex.emissionOnly) return undefined;
  if (cache.has(tex.id)) return cache.get(tex.id);
  let base: ArrayLike<number> | undefined = tex.pbr?.baseColor?.rgba;
  if (!base && tex.raster) {
    const canonical = rasterizeTextureSpec(tex.width, tex.height, tex.raster);
    base = canonicalRgbaBackingBuffer(canonical.rgba) ?? canonical.rgba.copy();
  }
  const mr = tex.pbr?.metallicRoughness;
  const slice: StructureSlice | undefined = base
    ? {
        id: tex.id,
        width: tex.pbr?.baseColor?.width ?? tex.width,
        height: tex.pbr?.baseColor?.height ?? tex.height,
        base,
        mr,
        normal: tex.pbr?.normal,
        roughness: tex.pbr?.roughness ?? DEFAULT_DIELECTRIC_ROUGHNESS,
        metallic: tex.pbr?.metallic ?? 0,
        pomDepthM: mr ? (tex.pbr?.pomDepthM ?? 0) : 0,
        tiles: tex.surfaceTiles,
      }
    : undefined;
  cache.set(tex.id, slice);
  return slice;
};

const collectLayerSources = (
  layerBatches: readonly StructureBakedBatch[],
  layerProps: readonly BakedStaticPropPrimitive[],
  textures: Readonly<Record<string, TextureAsset>>,
): LayerDrawSource[] => {
  const cache = new Map<string, StructureSlice | undefined>();
  const solidColors = (n: number) => new Array<number>(n * 3).fill(1);
  const defaultUvs = (n: number) => new Array<number>(n * 2).fill(0.5);
  const sources: LayerDrawSource[] = layerBatches.map((raw) => ({
    texId: raw.textureId,
    pomBounds: raw.pomBounds,
    positions: raw.positions,
    normals: raw.normals,
    uvs: raw.uvs.length > 0 ? raw.uvs : defaultUvs(raw.positions.length / 3),
    colors: raw.colors.length > 0 ? raw.colors : solidColors(raw.positions.length / 3),
    indices: raw.indices,
    ...(batchNeedsDemote(raw) ? { needsDemote: true } : {}),
    slice: extractSlice(cache, textures[raw.textureId]),
    rawBatch: raw,
  }));
  for (const prop of layerProps) {
    const vCount = prop.positions.length / 3;
    const slice = extractSlice(cache, prop.texture);
    sources.push({
      pomBounds: slice?.pomDepthM ? propFaceBounds(prop.uvs, prop.indices) : [],
      texId: prop.texture?.id ?? '',
      positions: prop.positions,
      normals: prop.normals,
      uvs: prop.uvs ?? defaultUvs(vCount),
      colors: solidColors(vCount),
      indices: prop.indices,
      slice,
      prop,
    });
  }
  return sources;
};

const remapTiles = (
  slices: readonly StructureSlice[],
  rects: ReadonlyMap<string, UvRemapRect>,
): SurfaceTile[] => {
  const tiles: SurfaceTile[] = [];
  for (const slice of slices) {
    const r = rects.get(slice.id)!;
    const offset = tiles.length;
    for (const {
      surface,
      rect: [x, y, w, h],
      layer,
    } of slice.tiles ?? []) {
      tiles.push({
        surface,
        rect: [r.u0 + x * r.uSpan, r.v0 + y * r.vSpan, w * r.uSpan, h * r.vSpan],
        layer: { ...layer, borderLayer: layer.borderLayer < 0 ? -1 : layer.borderLayer + offset },
      });
    }
  }
  return tiles;
};

// Combining already packed sheets can double both dimensions for a single
// gutter. Keep every source texel and its padding but omit the unused tail.
const occupiedLayout = ({ placements }: PackedAtlasLayout): PackedAtlasLayout => {
  let width = 0;
  let height = 0;
  for (const p of placements.values()) {
    width = Math.max(width, p.x + p.width + STRUCT_ATLAS_PAD);
    height = Math.max(height, p.y + p.height + STRUCT_ATLAS_PAD);
  }
  return { width, height, placements };
};

const packLayerSlices = (
  atlasId: string,
  layer: 'opaque' | 'cutout' | 'emissive',
  slices: readonly StructureSlice[],
  rawLayout: PackedAtlasLayout,
  doubleSided: boolean,
): {
  readonly asset: PackedStructureLayerAsset;
  readonly rects: ReadonlyMap<string, UvRemapRect>;
} => {
  const layout = slices.some((s) => s.emits) ? occupiedLayout(rawLayout) : rawLayout;
  const depth = Math.max(...slices.map((s) => s.pomDepthM));
  const [repR, repM] = [slices[0]!.roughness, slices[0]!.metallic];
  const page = assembleAtlasPage(
    layout,
    slices.map((s) => ({
      id: s.id,
      base: s.base,
      mr: s.mr,
      normal: s.normal,
      roughness: s.roughness,
      metallic: s.metallic,
      forceOpaqueAlpha: layer === 'opaque',
      mrAlphaFallback: 128,
      mrAlphaScale: depth > 0 && depth !== s.pomDepthM ? s.pomDepthM / depth : undefined,
      emits: s.emits,
    })),
    STRUCT_ATLAS_PAD,
    { emitEmission: layer === 'opaque', opaqueFillOnEmission: true },
  );
  const texture: TextureAsset = deepFreeze({
    id: atlasId,
    name: atlasId,
    width: layout.width,
    height: layout.height,
    source: {
      bucket: 'structure',
      key: `${atlasId}.png`,
      contentType: 'image/png',
      contentHash: `len:${page.basePng.byteLength}`,
      byteLength: page.basePng.byteLength,
    },
    visible: true,
    sampling: 'nearest',
    colorSpace: 'srgb',
    renderMode: layer === 'emissive' ? 'emissive' : 'default',
    renderSides: layer === 'cutout' || doubleSided ? 'double' : 'auto',
    packedAtlas: true,
    pbr: page.mrPng
      ? { roughness: 1, metallic: 1, ...(depth > 0 ? { pomDepthM: depth } : {}) }
      : { roughness: repR, metallic: repM },
    surfaceTiles: remapTiles(slices, page.rects),
  });
  return {
    rects: page.rects,
    asset: {
      texture,
      basePng: page.basePng,
      ...(page.emissionPng ? { emissionPng: page.emissionPng } : {}),
      ...(page.mrPng ? { mrPng: page.mrPng } : {}),
      ...(page.normalPng ? { normalPng: page.normalPng } : {}),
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
  return { layer, textureId: atlasId, ...finalizeMeshBatchBuffers(dst), pomBounds };
};

const standaloneBatch = (batch: StructureBakedBatch): StructureBakedBatch => {
  if (!batch.pomBounds.length) return batch;
  const geometry = splitRepeatEdges(batch);
  if (!geometry) return batch;
  const pomBounds: number[] = [];
  appendQuadBounds(pomBounds, geometry.uvs);
  return { ...batch, ...geometry, pomBounds };
};

const unpackedSourceBatches = (
  layer: 'opaque' | 'cutout' | 'emissive',
  sources: readonly LayerDrawSource[],
  nextTextures: Record<string, TextureAsset>,
): StructureBakedBatch[] =>
  sources.map((src) => {
    if (src.rawBatch) return src.needsDemote ? standaloneBatch(src.rawBatch) : src.rawBatch;
    const texture = src.prop?.texture;
    if (texture) {
      nextTextures[texture.id] =
        src.prop?.masked && texture.renderSides !== 'double'
          ? { ...texture, renderSides: 'double' }
          : texture;
    }
    return {
      layer: src.prop?.layer ?? layer,
      textureId: src.texId,
      pomBounds: src.pomBounds,
      positions: Array.from(src.positions),
      normals: Array.from(src.normals),
      uvs: Array.from(src.uvs),
      colors: Array.from(src.colors),
      indices: Array.from(src.indices),
    };
  });

// The same image can occur in both layers. Give those UV islands separate
// rectangles so only the emitting copy contributes to the emission map.
const emissionSource = (src: PackableSource): PackableSource => {
  const emits = (src.rawBatch ?? src.prop)?.layer === 'emissive';
  const texId = (emits ? '1:' : '0:') + src.texId;
  return { ...src, texId, slice: { ...src.slice, id: texId, emits } };
};

const partitionSources = (sources: readonly LayerDrawSource[]) => {
  const packable: PackableSource[] = [];
  const standalone: LayerDrawSource[] = [];
  let remaining = EXPANSION_BUDGET;
  for (const source of sources) {
    const quads = source.needsDemote
      ? source.indices.length / 6 + countMultiQuadSavings(source.uvs)
      : 0;
    const bytes = quads * EXPANSION_BYTES_PER_QUAD;
    if (source.slice !== undefined && bytes <= remaining) {
      remaining -= bytes;
      packable.push(source as PackableSource);
    } else {
      standalone.push(source);
    }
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
  const { packable, standalone } = partitionSources(
    collectLayerSources(layerBatches, layerProps, textures),
  );
  const prepared =
    layer === 'opaque' && packable.some((s) => (s.rawBatch ?? s.prop)?.layer === 'emissive')
      ? packable.map(emissionSource)
      : packable;
  const uniqueSlices = [...new Map(prepared.map((s) => [s.slice.id, s.slice])).values()];
  const { packed, unpacked } = packShelfGroups(uniqueSlices, STRUCT_ATLAS_PAD, 1);
  const out: StructureBakedBatch[] = [];
  packed.forEach(({ items, layout }, seq) => {
    const id = seq === 0 ? atlasId : `${atlasId}_${seq}`;
    const itemIds = new Set(items.map((s) => s.id));
    const groupSources = prepared.filter((s) => itemIds.has(s.slice.id));
    const result = packLayerSlices(id, layer, items, layout, doubleSided);
    nextTextures[id] = result.asset.texture;
    preEncoded.set(id, result.asset);
    out.push(
      mergeLayerGeometry(
        layer,
        id,
        groupSources,
        result.rects,
        Boolean(result.asset.texture.pbr?.pomDepthM),
      ),
    );
  });
  if (unpacked.length > 0) {
    const unpackedIds = new Set(unpacked.map((s) => s.id));
    out.push(
      ...unpackedSourceBatches(
        layer,
        prepared.filter((s) => unpackedIds.has(s.slice.id)),
        nextTextures,
      ),
    );
  }
  out.push(...unpackedSourceBatches(layer, standalone, nextTextures));
  return out;
};

// A bordered repeat shares its sheet with the surrounding packed fragments.
// Resolve it before the single-sheet fast path or any further atlas remapping.
const resolveAtlasRepeats = (
  batch: StructureBakedBatch,
  textures: Readonly<Record<string, TextureAsset>>,
): StructureBakedBatch => {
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
};

const combinedLayer = (combine: boolean, layer: StructureBakedBatch['layer'], masked: boolean) =>
  combine && layer === 'emissive' && !masked ? 'opaque' : layer;

const isActiveBatch = (b: StructureBakedBatch): boolean =>
  b.indices.length > 0 && b.positions.length > 0;

/** A pane draws by its own law, so its batch joins no atlas. */
const drawsPane = (
  b: StructureBakedBatch,
  textures: Readonly<Record<string, TextureAsset>>,
): boolean => {
  const texture = textures[b.textureId];
  return !!texture && !!resolveStructureLayerMaterial(b.layer, texture).color;
};

const appendPassThroughBatches = (
  batches: readonly StructureBakedBatch[],
  textures: Readonly<Record<string, TextureAsset>>,
  out: StructureBakedBatch[],
): void => {
  for (const b of batches) {
    if (b.isFoliage && isActiveBatch(b)) out.push(b);
    else if (drawsPane(b, textures) || !['opaque', 'cutout', 'emissive'].includes(b.layer)) {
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
): {
  readonly batches: readonly StructureBakedBatch[];
  readonly textures: Readonly<Record<string, TextureAsset>>;
  readonly preEncoded: ReadonlyMap<string, PackedStructureLayerAsset>;
} => {
  const nextTextures: Record<string, TextureAsset> = { ...textures };
  const preEncoded = new Map<string, PackedStructureLayerAsset>();
  const outBatches: StructureBakedBatch[] = [];

  for (const layer of ['opaque', 'cutout', 'emissive'] as const) {
    const lb = batches
      .filter(
        (b) =>
          !b.isFoliage &&
          isActiveBatch(b) &&
          !drawsPane(b, textures) &&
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
  appendPassThroughBatches(batches, textures, outBatches);
  return { batches: outBatches, textures: nextTextures, preEncoded };
};
