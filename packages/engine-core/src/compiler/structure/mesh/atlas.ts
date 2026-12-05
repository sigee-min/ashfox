import { clamp01, compareText } from '@ashfox/internal-contracts';
import { deepFreeze } from '../../../immutable';
import { clampByte } from '../../../math/scalar';
import type { TextureAsset, TexturePbrMaterial, TextureRaster } from '../../../model/texture';
import type { StructureDensity } from '../../../project/structure/contract';
import { DEFAULT_ASHFOX_SETTINGS, type BlockTilePx } from '../../../settings';
import { packUniformGridAtlas } from '../../../textures/atlas/pack';
import {
  isSeedInvariantStructureTile,
  synthesizeProceduralStructureTile,
  type StructureProceduralSurface,
} from '../../../textures/procedural/structure';
import { encodeBase64Bytes } from '../../../textures/textureRecipe/base64';
import { encodeCanonicalPng } from '../../../textures/textureRecipe/png';
import { createCanonicalTextureRaster } from '../../../textures/textureRecipe/raster';
import { sha256ByteDigest } from '../../../provenance/digest';
import type { GrowableFloat64, GrowableUint32 } from '../../../math/typedBuffer';
import type { BlockRenderLayer } from '../tiles/blocks';
import type { StructureBakedBatch, StructureGrid } from '../contract';
import {
  appendDemotedFullBatch,
  countMultiQuadSavings,
  createMeshBatchBuffers,
  finalizeMeshBatchBuffers,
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

const structureAtlasTextureId = (layer: BlockRenderLayer): string => `struct_atlas_${layer}`;

const renderModeForLayer = (layer: AtlasBatchLayer): TextureAsset['renderMode'] => {
  if (layer === 'emissive') return 'emissive';
  if (layer === 'translucent') return 'layered';
  return 'default';
};

const renderSidesForLayer = (layer: AtlasBatchLayer): TextureAsset['renderSides'] =>
  layer === 'cutout' || layer === 'translucent' ? 'double' : 'auto';

const SURFACE_CACHE = new Map<string, StructureProceduralSurface>();
const TILE_TEX_CACHE = new Map<string, TextureAsset>();
const PACKED_ATLAS_CACHE = new Map<
  string,
  { readonly asset: TextureAsset; readonly rects: readonly (readonly [string, AtlasSubRect])[] }
>();

const cachedSurface = (
  tileId: string,
  seed: number,
  variant: number,
): StructureProceduralSurface => {
  const effSeed = isSeedInvariantStructureTile(tileId) ? 0 : seed;
  const key = `${tileId}|${STRUCTURE_TILE_PX}|${effSeed}|${variant}`;
  let hit = SURFACE_CACHE.get(key);
  if (!hit) {
    hit = synthesizeProceduralStructureTile(tileId, STRUCTURE_TILE_PX, effSeed, variant);
    if (SURFACE_CACHE.size < 512) SURFACE_CACHE.set(key, hit);
  }
  return hit;
};

const packUnit = (v: number): number => Math.round((v * 0.5 + 0.5) * 255);
const modInt = (v: number, n: number): number => ((v % n) + n) % n;

interface SheetBuffers {
  readonly width: number;
  readonly height: number;
  readonly baseRgba: Uint8Array;
  readonly mrRgba: Uint8Array;
  readonly normRgba: Uint8Array;
}

const createSheetBuffers = (width: number, height: number, alpha: 0 | 255): SheetBuffers => {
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
  return { width, height, baseRgba, mrRgba, normRgba };
};

const blitSurface = (
  dst: SheetBuffers,
  src: StructureProceduralSurface,
  px0: number,
  py0: number,
  pad: number,
): void => {
  const n = src.size;
  for (let dy = -pad; dy < n + pad; dy += 1) {
    const sy = modInt(dy, n);
    const dstRow = (py0 + dy) * dst.width;
    const srcRow = sy * n;
    for (let dx = -pad; dx < n + pad; dx += 1) {
      const sx = modInt(dx, n);
      const si = srcRow + sx;
      const di = (dstRow + px0 + dx) * 4;
      dst.baseRgba[di] = src.rgba[si * 4]!;
      dst.baseRgba[di + 1] = src.rgba[si * 4 + 1]!;
      dst.baseRgba[di + 2] = src.rgba[si * 4 + 2]!;
      dst.baseRgba[di + 3] = src.rgba[si * 4 + 3]!;
      dst.mrRgba[di] = clampByte(src.ao[si]! * 255);
      dst.mrRgba[di + 1] = clampByte(src.roughness[si]! * 255);
      dst.mrRgba[di + 2] = clampByte(src.metallic[si]! * 255);
      dst.mrRgba[di + 3] = clampByte(clamp01(src.height[si]!) * 255);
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
  const enc = (bytes: Uint8Array): Uint8Array =>
    encodeCanonicalPng(createCanonicalTextureRaster(width, height, bytes));
  const basePng = enc(sheet.baseRgba);
  const pbr: TexturePbrMaterial = deepFreeze({
    roughness: 1,
    metallic: 1,
    baseColorPngBase64: encodeBase64Bytes(basePng),
    metallicRoughnessPngBase64: encodeBase64Bytes(enc(sheet.mrRgba)),
    normalPngBase64: encodeBase64Bytes(enc(sheet.normRgba)),
  });
  const raster: TextureRaster = deepFreeze({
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
      contentHash: sha256ByteDigest(basePng),
      byteLength: basePng.byteLength,
    },
    visible: true,
    sampling: 'nearest',
    colorSpace: 'srgb',
    renderMode: renderModeForLayer(layer),
    renderSides: renderSidesForLayer(layer),
    atlasMode: 'preserve',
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
): TextureAsset => {
  const tilePx = STRUCTURE_TILE_PX;
  const sorted = [...new Set(tileIds)].sort(compareText);
  const effSeed = sorted.every(isSeedInvariantStructureTile) ? 0 : seed;
  const cacheKey = `${layer}|${tilePx}|${effSeed}|${sorted.join(',')}`;
  const cached = PACKED_ATLAS_CACHE.get(cacheKey);
  if (cached) {
    for (const [k, v] of cached.rects) rects.set(k, v);
    return cloneTex(cached.asset);
  }
  const layout = packUniformGridAtlas(
    sorted.map((id) => ({ id, width: tilePx, height: tilePx })),
    { gutterPx: 2, borderMarginPx: 1, minDim: tilePx },
  );
  const { width, height } = layout;
  const textureId = structureAtlasTextureId(layer);
  const sheet = createSheetBuffers(width, height, layer === 'cutout' ? 0 : 255);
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
    blitSurface(sheet, cachedSurface(tileId, seed, 0), px0, py0, 1);
  }
  const asset = encodeSheetAsset(textureId, layer, sheet, true);
  if (PACKED_ATLAS_CACHE.size < 64) PACKED_ATLAS_CACHE.set(cacheKey, { asset, rects: layerRects });
  return cloneTex(asset);
};

/** Packs non-repeating 0..1 structure tiles into up to 3 padded 128px-per-tile layer atlases. */
export const buildPackedStructureAtlases = (
  requests: readonly { readonly layer: BlockRenderLayer; readonly tileId: string }[],
  _density: StructureDensity = 2,
  seed = 1,
): PackedStructureAtlasBundle => {
  const byLayer: Record<BlockRenderLayer, string[]> = { opaque: [], cutout: [], emissive: [] };
  for (const req of requests) byLayer[req.layer].push(req.tileId);
  const textures: Record<string, TextureAsset> = {};
  const rects = new Map<string, AtlasSubRect>();
  for (const layer of ['opaque', 'cutout', 'emissive'] as const) {
    if (byLayer[layer].length === 0) continue;
    const asset = buildPackedLayerAtlas(layer, byLayer[layer], seed, rects);
    textures[asset.id] = asset;
  }
  return { textures, rects };
};

const buildMultiTileTexture = (
  layer: AtlasBatchLayer,
  tileId: string,
  seed: number,
): TextureAsset => {
  const effSeed = isSeedInvariantStructureTile(tileId) ? 0 : seed;
  const cacheKey = `${layer}|${tileId}|${STRUCTURE_TILE_PX}|${effSeed}`;
  const cached = TILE_TEX_CACHE.get(cacheKey);
  if (cached) return cloneTex(cached);
  const tilePx = STRUCTURE_TILE_PX;
  const size = tilePx * 2;
  const textureId = structureTileTextureId(layer, tileId);
  const sheet = createSheetBuffers(size, size, layer === 'cutout' ? 0 : 255);
  for (let variant = 0; variant < 4; variant += 1) {
    const [ox, oy] = [(variant & 1) * tilePx, (variant >> 1) * tilePx];
    blitSurface(sheet, cachedSurface(tileId, effSeed, variant), ox, oy, 0);
  }
  const asset = encodeSheetAsset(textureId, layer, sheet, false);
  if (TILE_TEX_CACHE.size < 256) TILE_TEX_CACHE.set(cacheKey, asset);
  return cloneTex(asset);
};

/** Builds 2x2 periodic 128px-per-meter PBR + Height tile textures for repeating structure batches. */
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
  for (const [id, req] of [...unique.entries()].sort(([a], [b]) => compareText(a, b))) {
    const cacheSeed = isSeedInvariantStructureTile(req.tileId) ? 0 : seed;
    const key = `${id}\u0000${STRUCTURE_TILE_PX}\u0000${cacheSeed}`;
    let asset = cache?.get(key);
    if (!asset) {
      asset = deepFreeze(buildMultiTileTexture(req.layer, req.tileId, seed));
      cache?.set(key, asset);
    }
    textures[id] = asset;
  }
  return textures;
};

const MAX_REPEATING_BATCHES = 9;
const MIN_REPEATING_QUAD_SAVINGS = 12;

const appendBatch = (dst: AtlasBatchDraft, src: AtlasBatchDraft, rect?: AtlasSubRect): void => {
  const base = dst.positions.length / 3;
  dst.positions.pushArray(src.positions.subarray());
  dst.normals.pushArray(src.normals.subarray());
  dst.colors.pushArray(src.colors.subarray());
  if (rect) {
    const srcUvs = src.uvs.subarray();
    dst.uvs.ensure(srcUvs.length);
    for (let i = 0; i < srcUvs.length; i += 2) {
      dst.uvs.push2(rect.u0 + srcUvs[i]! * rect.uSpan, rect.v0 + srcUvs[i + 1]! * rect.vSpan);
    }
  } else dst.uvs.pushArray(src.uvs.subarray());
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

const partitionBatches = (
  nonRepeatingBatches: Map<string, AtlasBatchDraft>,
  repeatingReqs: { readonly layer: AtlasBatchLayer; readonly tileId: string }[],
) => {
  const activeSpecial: AtlasBatchDraft[] = [];
  const activeNonRep: AtlasBatchDraft[] = [];
  for (const b of nonRepeatingBatches.values()) {
    if (b.indices.length === 0) continue;
    if (b.layer === 'translucent') {
      activeSpecial.push(b);
      repeatingReqs.push({ layer: b.layer, tileId: b.tileId });
    } else activeNonRep.push(b);
  }
  activeNonRep.sort((a, b) => compareText(a.layer, b.layer) || compareText(a.tileId, b.tileId));
  return { activeSpecial, activeNonRep };
};

const demoteNonPromotedBatches = (
  fullBatches: Map<string, AtlasBatchDraft>,
  promotedKeys: ReadonlySet<string>,
  nonRepeatingBatches: Map<string, AtlasBatchDraft>,
  repeatingBatches: AtlasBatchDraft[],
  repeatingReqs: { readonly layer: AtlasBatchLayer; readonly tileId: string }[],
): void => {
  for (const [key, b] of fullBatches) {
    if (b.indices.length === 0) continue;
    if (promotedKeys.has(key)) {
      repeatingBatches.push(b);
      repeatingReqs.push({ layer: b.layer, tileId: b.tileId });
      continue;
    }
    const nrKey = `${b.layer}:${b.textureId}`;
    const existing = nonRepeatingBatches.get(nrKey) ?? makeDraft(b.layer, b.tileId, b.textureId);
    nonRepeatingBatches.set(nrKey, existing);
    appendDemotedFullBatch(existing, b);
  }
};

const buildAtlasBatches = (
  activeNonRep: readonly AtlasBatchDraft[],
  grid: StructureGrid,
  repeatingReqs: { readonly layer: AtlasBatchLayer; readonly tileId: string }[],
  tileTextureCache?: Map<string, TextureAsset>,
) => {
  const atlas = buildPackedStructureAtlases(
    activeNonRep.map((b) => ({ layer: b.layer as BlockRenderLayer, tileId: b.tileId })),
    grid.density,
    grid.seed,
  );
  const atlasByLayer = new Map<BlockRenderLayer, AtlasBatchDraft>();
  for (const src of activeNonRep) {
    const bl = src.layer as BlockRenderLayer;
    const rect = atlas.rects.get(tileLayerKey(bl, src.tileId))!;
    const dst = atlasByLayer.get(bl) ?? makeDraft(bl, structureAtlasTextureId(bl));
    atlasByLayer.set(bl, dst);
    appendBatch(dst, src, rect);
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
): {
  readonly batches: readonly StructureBakedBatch[];
  readonly textures: Readonly<Record<string, TextureAsset>>;
} => {
  const promotedKeys = selectRepeatingBatchKeys(fullBatches, repeatingKeys);
  const repeatingBatches: AtlasBatchDraft[] = [];
  const repeatingReqs: { readonly layer: AtlasBatchLayer; readonly tileId: string }[] = [];
  demoteNonPromotedBatches(
    fullBatches,
    promotedKeys,
    nonRepeatingBatches,
    repeatingBatches,
    repeatingReqs,
  );
  const { activeSpecial, activeNonRep } = partitionBatches(nonRepeatingBatches, repeatingReqs);
  const { atlasBatches, textures } = buildAtlasBatches(
    activeNonRep,
    grid,
    repeatingReqs,
    tileTextureCache,
  );
  const batches = [...atlasBatches, ...repeatingBatches, ...activeSpecial]
    .map((batch): StructureBakedBatch => ({
      layer: batch.layer,
      textureId: batch.textureId,
      ...finalizeMeshBatchBuffers(batch),
    }))
    .sort((a, b) => compareText(a.layer, b.layer) || compareText(a.textureId, b.textureId));
  return { batches, textures };
};
