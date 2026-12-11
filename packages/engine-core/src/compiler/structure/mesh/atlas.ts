import { clamp01, clampByte, compareText } from '@ashfox/internal-contracts';
import { publishReadonly, readonlyByteCache, readonlyCache } from '../../../readonlyBuffer';
import { deepFreeze } from '../../../immutable';
import {
  sealCanonicalTextureRaster,
  type TextureAsset,
  type TexturePbrMaterial,
  type TextureRaster,
} from '../../../model/texture';
import type { StructureDensity } from '../../../project/structure/contract';
import { DEFAULT_ASHFOX_SETTINGS, type BlockTilePx } from '../../../settings';
import { packUniformGridAtlas } from '../../../textures/atlas/pack';
import {
  cachedProceduralStructureTile,
  isSeedInvariantStructureTile,
} from '../../../textures/procedural/structure';
import { STRUCTURE_TILE_SPECS } from '../../../textures/procedural/structureSpecs';
import { sha256ByteDigest } from '../../../provenance/digest';
import type { GrowableFloat64, GrowableUint32 } from '../../../math/typedBuffer';
import type { BlockRenderLayer } from '../tiles/blocks';
import type { StructureBakedBatch, StructureGrid } from '../contract';
import {
  appendDemotedFullBatch,
  countMultiQuadSavings,
  createMeshBatchBuffers,
  finalizeMeshBatchBuffers,
  readableMeshBatch,
} from './atlasDemote';

type AtlasBatchLayer = StructureBakedBatch['layer'];
interface AtlasBatchDraft {
  readonly layer: AtlasBatchLayer;
  readonly tileId: string;
  readonly textureId: string;
  readonly positions: GrowableFloat64;
  readonly normals: GrowableFloat64;
  readonly uvs: GrowableFloat64;
  readonly colors: GrowableFloat64;
  readonly indices: GrowableUint32;
}

interface AtlasSubRect {
  readonly textureId: string;
  readonly u0: number;
  readonly v0: number;
  readonly uSpan: number;
  readonly vSpan: number;
}

interface PackedStructureAtlasBundle {
  readonly textures: Readonly<Record<string, TextureAsset>>;
  readonly rects: ReadonlyMap<string, AtlasSubRect>;
}

const STRUCTURE_TILE_PX: BlockTilePx = DEFAULT_ASHFOX_SETTINGS.blocks.tilePx;
const tileLayerKey = (layer: AtlasBatchLayer, tileId: string): string => `${layer}:${tileId}`;

export const structureTileTextureId = (layer: AtlasBatchLayer, tileId: string): string =>
  `struct_${layer}_${tileId}`;

const structureAtlasTextureId = (layer: BlockRenderLayer, prefix = 'struct_atlas'): string =>
  `${prefix}_${layer}`;

const renderModeForLayer = (layer: AtlasBatchLayer): TextureAsset['renderMode'] => {
  if (layer === 'emissive') return 'emissive';
  if (layer === 'translucent') return 'layered';
  return 'default';
};

const renderSidesForLayer = (layer: AtlasBatchLayer): TextureAsset['renderSides'] =>
  layer === 'cutout' || layer === 'translucent' ? 'double' : 'auto';

const TILE_TEX_CACHE = new Map<string, TextureAsset>();
const PACKED_ATLAS_CACHE_BYTES = 64 * 1024 * 1024;

const textureViews = (asset: TextureAsset) =>
  [asset.pbr?.baseColor?.rgba, asset.pbr?.metallicRoughness?.rgba, asset.pbr?.normal?.rgba].filter(
    (view) => view !== undefined,
  );

const tileCacheBoundary = readonlyCache(TILE_TEX_CACHE, textureViews);
const packedCacheBoundary = readonlyByteCache<{
  readonly asset: TextureAsset;
  readonly rects: readonly (readonly [string, AtlasSubRect])[];
}>(PACKED_ATLAS_CACHE_BYTES, ({ asset }) => textureViews(asset));

const cachedSurface = (tileId: string, seed: number) =>
  cachedProceduralStructureTile(tileId, STRUCTURE_TILE_PX, seed);

const packUnit = (v: number): number => Math.round((v * 0.5 + 0.5) * 255);

interface SheetBuffers {
  readonly pomDepthM: number;
  readonly width: number;
  readonly height: number;
  readonly baseRgba: Uint8Array;
  readonly mrRgba: Uint8Array;
  readonly normRgba: Uint8Array;
}

const createSheetBuffers = (
  width: number,
  height: number,
  alpha: 0 | 255,
  pomDepthM: number,
): SheetBuffers => {
  const len = width * height * 4;
  const baseRgba = new Uint8Array(len);
  const mrRgba = new Uint8Array(len);
  const normRgba = new Uint8Array(len);
  for (let i = 0; i < len; i += 4) {
    baseRgba[i + 3] = alpha;
    mrRgba[i] = 255;
    mrRgba[i + 1] = 220;
    mrRgba[i + 3] = 128;
    normRgba[i] = 128;
    normRgba[i + 1] = 128;
    normRgba[i + 2] = 255;
    normRgba[i + 3] = 255;
  }
  return { pomDepthM, width, height, baseRgba, mrRgba, normRgba };
};

const blitSurface = (
  dst: SheetBuffers,
  src: ReturnType<typeof cachedProceduralStructureTile>,
  px0: number,
  py0: number,
  pad: number,
): void => {
  const n = src.size;
  for (let dy = -pad; dy < n + pad; dy += 1) {
    const sy = dy < 0 ? dy + n : dy >= n ? dy - n : dy;
    const dstRow = (py0 + dy) * dst.width;
    const srcRow = sy * n;
    for (let dx = -pad; dx < n + pad; dx += 1) {
      const sx = dx < 0 ? dx + n : dx >= n ? dx - n : dx;
      const si = srcRow + sx;
      const di = (dstRow + px0 + dx) * 4;
      dst.baseRgba[di] = src.rgba[si * 4]!;
      dst.baseRgba[di + 1] = src.rgba[si * 4 + 1]!;
      dst.baseRgba[di + 2] = src.rgba[si * 4 + 2]!;
      dst.baseRgba[di + 3] = src.rgba[si * 4 + 3]!;
      dst.mrRgba[di] = clampByte(src.ao[si]! * 255);
      dst.mrRgba[di + 1] = clampByte(src.roughness[si]! * 255);
      dst.mrRgba[di + 2] = clampByte(src.metallic[si]! * 255);
      dst.mrRgba[di + 3] = clampByte(clamp01(src.height[si]! / dst.pomDepthM) * 255);
      dst.normRgba[di] = packUnit(src.normals[si * 3]!);
      dst.normRgba[di + 1] = packUnit(src.normals[si * 3 + 1]!);
      dst.normRgba[di + 2] = packUnit(src.normals[si * 3 + 2]!);
      dst.normRgba[di + 3] = 255;
    }
  }
};

const encodeSheetAsset = (
  id: string,
  layer: AtlasBatchLayer,
  sheet: SheetBuffers,
  packedAtlas: boolean,
): TextureAsset => {
  const { width, height } = sheet;
  const pbr: TexturePbrMaterial = deepFreeze({
    pomDepthM: sheet.pomDepthM,
    roughness: 1,
    metallic: 1,
    baseColor: { width, height, rgba: publishReadonly(sheet.baseRgba) },
    metallicRoughness: { width, height, rgba: publishReadonly(sheet.mrRgba) },
    normal: { width, height, rgba: publishReadonly(sheet.normRgba) },
  });
  const raster: TextureRaster = sealCanonicalTextureRaster({
    background: '#000000',
    backgroundAlpha: (layer === 'cutout' ? 0 : 255) as 0 | 255,
    canvasDetails: [],
  });
  return {
    id,
    name: id,
    width,
    height,
    source: {
      bucket: 'structure',
      key: `${id}.png`,
      contentType: 'image/png',
      contentHash: sha256ByteDigest(sheet.baseRgba),
      byteLength: sheet.baseRgba.byteLength,
    },
    visible: true,
    sampling: 'nearest',
    colorSpace: 'srgb',
    renderMode: renderModeForLayer(layer),
    renderSides: renderSidesForLayer(layer),
    ...(packedAtlas ? { packedAtlas: true as const } : {}),
    pbr,
    raster,
  };
};

const cloneTex = (asset: TextureAsset): TextureAsset => ({ ...asset, source: { ...asset.source } });

const buildPackedLayerAtlas = (
  layer: BlockRenderLayer,
  tileIds: readonly string[],
  seed: number,
  rects: Map<string, AtlasSubRect>,
  atlasPrefix = 'struct_atlas',
): TextureAsset => {
  const tilePx = STRUCTURE_TILE_PX;
  const sorted = [...new Set(tileIds)].sort(compareText);
  const effSeed = sorted.every(isSeedInvariantStructureTile) ? 0 : seed;
  const cacheKey = `${atlasPrefix}|${layer}|${tilePx}|${effSeed}|${sorted.join(',')}`;
  const cached = packedCacheBoundary.get(cacheKey);
  if (cached) {
    for (const [k, v] of cached.rects) rects.set(k, v);
    return cloneTex(cached.asset);
  }
  const layout = packUniformGridAtlas(
    sorted.map((id) => ({ id, width: tilePx, height: tilePx })),
    { gutterPx: 2, borderMarginPx: 1, minDim: tilePx },
  );
  const { width, height } = layout;
  const textureId = structureAtlasTextureId(layer, atlasPrefix);
  const sheet = createSheetBuffers(
    width,
    height,
    layer === 'cutout' ? 0 : 255,
    Math.max(...sorted.map((id) => STRUCTURE_TILE_SPECS[id]!.reliefDepthM)),
  );
  const layerRects: [string, AtlasSubRect][] = [];
  for (const tileId of sorted) {
    const { x: px0, y: py0 } = layout.placements.get(tileId)!;
    const rectKey = tileLayerKey(layer, tileId);
    const subRect: AtlasSubRect = {
      textureId,
      u0: px0 / width,
      v0: py0 / height,
      uSpan: tilePx / width,
      vSpan: tilePx / height,
    };
    rects.set(rectKey, subRect);
    layerRects.push([rectKey, subRect]);
    blitSurface(sheet, cachedSurface(tileId, seed), px0, py0, 1);
  }
  const asset = encodeSheetAsset(textureId, layer, sheet, true);
  packedCacheBoundary.set(cacheKey, { asset, rects: layerRects });
  return cloneTex(asset);
};

/** Packs non-repeating 0..1 structure tiles into up to 3 padded 128px-per-tile layer atlases. */
export const buildPackedStructureAtlases = (
  requests: readonly { readonly layer: BlockRenderLayer; readonly tileId: string }[],
  _density: StructureDensity = 2,
  seed = 1,
  atlasPrefix = 'struct_atlas',
): PackedStructureAtlasBundle => {
  const byLayer: Record<BlockRenderLayer, string[]> = { opaque: [], cutout: [], emissive: [] };
  for (const req of requests) byLayer[req.layer].push(req.tileId);
  const textures: Record<string, TextureAsset> = {};
  const rects = new Map<string, AtlasSubRect>();
  for (const layer of ['opaque', 'cutout', 'emissive'] as const) {
    if (byLayer[layer].length === 0) continue;
    const asset = buildPackedLayerAtlas(layer, byLayer[layer], seed, rects, atlasPrefix);
    textures[asset.id] = asset;
  }
  return { textures, rects };
};

const buildSingleTileTexture = (
  layer: AtlasBatchLayer,
  tileId: string,
  seed: number,
): TextureAsset => {
  const effSeed = isSeedInvariantStructureTile(tileId) ? 0 : seed;
  const cacheKey = `${layer}|${tileId}|${STRUCTURE_TILE_PX}|${effSeed}`;
  const cached = tileCacheBoundary.get(cacheKey);
  if (cached) return cloneTex(cached);
  const tilePx = STRUCTURE_TILE_PX;
  const textureId = structureTileTextureId(layer, tileId);
  const surface = cachedSurface(tileId, effSeed);
  const sheet = createSheetBuffers(
    tilePx,
    tilePx,
    layer === 'cutout' ? 0 : 255,
    surface.reliefDepthM,
  );
  blitSurface(sheet, surface, 0, 0, 0);
  const asset = encodeSheetAsset(textureId, layer, sheet, false);
  if (TILE_TEX_CACHE.size < 256) tileCacheBoundary.set(cacheKey, asset);
  return cloneTex(asset);
};

/** Builds 1x1 toroidal periodic 128px-per-meter PBR + Height tile textures for repeating structure batches. */
export const buildStructureTileTextures = (
  requests: readonly {
    readonly layer: AtlasBatchLayer;
    readonly tileId: string;
  }[],
  _density: StructureDensity,
  seed: number,
  cache?: Map<string, TextureAsset>,
): Readonly<Record<string, TextureAsset>> => {
  const unique = new Map<string, { readonly layer: AtlasBatchLayer; readonly tileId: string }>();
  for (const req of requests) {
    const id = structureTileTextureId(req.layer, req.tileId);
    if (!unique.has(id)) unique.set(id, req);
  }
  const textures: Record<string, TextureAsset> = {};
  const boundary = readonlyCache(cache, textureViews);
  for (const [id, req] of [...unique.entries()].sort(([a], [b]) => compareText(a, b))) {
    const cacheSeed = isSeedInvariantStructureTile(req.tileId) ? 0 : seed;
    const key = `${id}\u0000${STRUCTURE_TILE_PX}\u0000${cacheSeed}`;
    let asset = boundary.get(key);
    if (!asset) {
      asset = deepFreeze(buildSingleTileTexture(req.layer, req.tileId, seed));
      boundary.set(key, asset);
    }
    textures[id] = asset;
  }
  return textures;
};

const MAX_REPEATING_BATCHES = 9;
const MIN_REPEATING_QUAD_SAVINGS = 12;

const appendBatch = (dst: AtlasBatchDraft, src: AtlasBatchDraft, rect: AtlasSubRect): void => {
  const base = dst.positions.length / 3;
  dst.positions.pushArray(src.positions.subarray());
  dst.normals.pushArray(src.normals.subarray());
  dst.colors.pushArray(src.colors.subarray());
  const srcUvs = src.uvs.subarray();
  dst.uvs.ensure(srcUvs.length);
  for (let i = 0; i < srcUvs.length; i += 2) {
    dst.uvs.push2(rect.u0 + srcUvs[i]! * rect.uSpan, rect.v0 + srcUvs[i + 1]! * rect.vSpan);
  }
  dst.indices.pushOffset(src.indices.subarray(), base);
};

const makeDraft = (
  layer: AtlasBatchLayer,
  tileId: string,
  textureId = tileId,
): AtlasBatchDraft => ({
  layer,
  tileId,
  textureId,
  ...createMeshBatchBuffers(),
});

const selectRepeatingBatchKeys = (
  fullBatches: Map<string, AtlasBatchDraft>,
  repeatingKeys: Set<string>,
): ReadonlySet<string> => {
  const ranked: { readonly key: string; readonly saved: number; readonly id: string }[] = [];
  for (const key of repeatingKeys) {
    const b = fullBatches.get(key);
    if (!b || b.indices.length === 0) continue;
    const saved = countMultiQuadSavings(b);
    if (saved >= MIN_REPEATING_QUAD_SAVINGS) ranked.push({ key, saved, id: b.textureId });
  }
  ranked.sort((a, b) => b.saved - a.saved || compareText(a.id, b.id));
  const selected = new Set<string>();
  for (let i = 0; i < Math.min(MAX_REPEATING_BATCHES, ranked.length); i += 1) {
    selected.add(ranked[i]!.key);
  }
  return selected;
};

interface AtlasTileEntry {
  readonly layer: BlockRenderLayer;
  readonly tileId: string;
  nonRepeating?: AtlasBatchDraft;
  readonly demoted: AtlasBatchDraft[];
}

const tileEntry = (
  byTile: Map<string, AtlasTileEntry>,
  layer: BlockRenderLayer,
  tileId: string,
) => {
  const key = tileLayerKey(layer, tileId);
  const existing = byTile.get(key);
  if (existing) return existing;
  const created: AtlasTileEntry = { layer, tileId, demoted: [] };
  byTile.set(key, created);
  return created;
};

const routeDemotedBatch = (
  b: AtlasBatchDraft,
  specialByKey: Map<string, AtlasBatchDraft>,
  atlasByTile: Map<string, AtlasTileEntry>,
): void => {
  if (b.layer !== 'translucent') {
    tileEntry(atlasByTile, b.layer, b.tileId).demoted.push(b);
    return;
  }
  const spKey = `${b.layer}:${b.textureId}`;
  const dst = specialByKey.get(spKey) ?? makeDraft(b.layer, b.tileId, b.textureId);
  specialByKey.set(spKey, dst);
  appendDemotedFullBatch(dst, readableMeshBatch(b));
};

const collectPackingPlan = (
  fullBatches: Map<string, AtlasBatchDraft>,
  promotedKeys: ReadonlySet<string>,
  nonRepeatingBatches: Map<string, AtlasBatchDraft>,
) => {
  const repeatingBatches: AtlasBatchDraft[] = [];
  const repeatingReqs: { readonly layer: AtlasBatchLayer; readonly tileId: string }[] = [];
  const specialByKey = new Map<string, AtlasBatchDraft>();
  const atlasByTile = new Map<string, AtlasTileEntry>();
  for (const b of nonRepeatingBatches.values()) {
    if (b.indices.length === 0) continue;
    if (b.layer === 'translucent') specialByKey.set(`${b.layer}:${b.textureId}`, b);
    else tileEntry(atlasByTile, b.layer, b.tileId).nonRepeating = b;
  }
  for (const [key, b] of fullBatches) {
    if (b.indices.length === 0) continue;
    if (promotedKeys.has(key)) {
      repeatingBatches.push(b);
      repeatingReqs.push({ layer: b.layer, tileId: b.tileId });
    } else routeDemotedBatch(b, specialByKey, atlasByTile);
  }
  const activeSpecial = [...specialByKey.values()];
  for (const b of activeSpecial) repeatingReqs.push({ layer: b.layer, tileId: b.tileId });
  const atlasEntries = [...atlasByTile.values()].sort(
    (a, b) => compareText(a.layer, b.layer) || compareText(a.tileId, b.tileId),
  );
  return { repeatingBatches, repeatingReqs, activeSpecial, atlasEntries };
};

const buildAtlasBatches = (
  atlasEntries: readonly AtlasTileEntry[],
  grid: StructureGrid,
  repeatingReqs: { readonly layer: AtlasBatchLayer; readonly tileId: string }[],
  tileTextureCache?: Map<string, TextureAsset>,
  atlasPrefix = 'struct_atlas',
) => {
  const atlas = buildPackedStructureAtlases(
    atlasEntries.map((entry) => ({ layer: entry.layer, tileId: entry.tileId })),
    grid.density,
    grid.seed,
    atlasPrefix,
  );
  const atlasByLayer = new Map<BlockRenderLayer, AtlasBatchDraft>();
  for (const entry of atlasEntries) {
    const rect = atlas.rects.get(tileLayerKey(entry.layer, entry.tileId))!;
    const dst =
      atlasByLayer.get(entry.layer) ??
      makeDraft(entry.layer, structureAtlasTextureId(entry.layer, atlasPrefix));
    atlasByLayer.set(entry.layer, dst);
    if (entry.nonRepeating) appendBatch(dst, entry.nonRepeating, rect);
    for (const demotedSrc of entry.demoted) {
      appendDemotedFullBatch(dst, readableMeshBatch(demotedSrc), rect);
    }
  }
  const tileTextures = buildStructureTileTextures(
    repeatingReqs,
    grid.density,
    grid.seed,
    tileTextureCache,
  );
  return {
    atlasBatches: [...atlasByLayer.values()],
    textures: { ...atlas.textures, ...tileTextures },
  };
};

/** Packs non-repeating batches into layer atlases while preserving top repeating tile batches. */
export const packStructureBatches = (
  fullBatches: Map<string, AtlasBatchDraft>,
  repeatingKeys: Set<string>,
  nonRepeatingBatches: Map<string, AtlasBatchDraft>,
  grid: StructureGrid,
  tileTextureCache?: Map<string, TextureAsset>,
  atlasPrefix = 'struct_atlas',
  role: 'shell' | 'interior' = 'shell',
): {
  readonly batches: readonly StructureBakedBatch[];
  readonly textures: Readonly<Record<string, TextureAsset>>;
} => {
  if (fullBatches.size === 0 && nonRepeatingBatches.size === 0) {
    return { batches: [], textures: {} };
  }
  const promotedKeys = selectRepeatingBatchKeys(fullBatches, repeatingKeys);
  const plan = collectPackingPlan(fullBatches, promotedKeys, nonRepeatingBatches);
  const { atlasBatches, textures } = buildAtlasBatches(
    plan.atlasEntries,
    grid,
    plan.repeatingReqs,
    tileTextureCache,
    atlasPrefix,
  );
  const batches = [...atlasBatches, ...plan.repeatingBatches, ...plan.activeSpecial]
    .map((batch): StructureBakedBatch => ({
      layer: batch.layer,
      ...(role === 'interior' ? { role } : {}),
      textureId: batch.textureId,
      ...finalizeMeshBatchBuffers(batch),
    }))
    .sort((a, b) => compareText(a.layer, b.layer) || compareText(a.textureId, b.textureId));
  return { batches, textures };
};
