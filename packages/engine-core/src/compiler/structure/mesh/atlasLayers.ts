import { layerMetadata } from '../../surface/layer';
import { compareText } from '@ashfox/internal-contracts';
import { readonlyByteCache, readonlyCache } from '../../../readonlyBuffer';
import { deepFreeze } from '../../../immutable';
import type { TextureAsset } from '../../../model/texture';
import { surfaceOf, type SurfaceCatalog } from '../../surface/surfaceLookup';
import { DEFAULT_ASHFOX_SETTINGS, type BlockTilePx } from '../../../settings';
import { packTileGrid } from '../../../textures/atlas/pack';
import { cachedStructureTile, tileIdentity } from './tile';
import type { BlockRenderLayer } from '../tiles/blocks';
import type { StructureBakedBatch } from '../contract';
import { type UvRemapRect } from './faceBounds';
import { createStructureTextureSheet } from './atlasSheet';

export type AtlasBatchLayer = StructureBakedBatch['layer'];

export interface AtlasSubRect extends UvRemapRect {
  readonly textureId: string;
}

interface PackedStructureAtlasBundle {
  readonly textures: Readonly<Record<string, TextureAsset>>;
  readonly rects: ReadonlyMap<string, AtlasSubRect>;
}

const STRUCTURE_TILE_PX: BlockTilePx = DEFAULT_ASHFOX_SETTINGS.blocks.tilePx;
export const tileLayerKey = (layer: AtlasBatchLayer, tileId: string): string =>
  `${layer}:${tileId}`;

export const structureTileTextureId = (layer: AtlasBatchLayer, tileId: string): string =>
  `struct_${layer}_${tileId}`;

const structureAtlasTextureId = (layer: BlockRenderLayer, prefix = 'struct_atlas'): string =>
  `${prefix}_${layer}`;

const TILE_TEXTURE_CACHE_BYTES = 48 * 1024 * 1024;
const PACKED_ATLAS_CACHE_BYTES = 64 * 1024 * 1024;

const textureViews = (asset: TextureAsset) =>
  [asset.pbr?.baseColor?.rgba, asset.pbr?.metallicRoughness?.rgba, asset.pbr?.normal?.rgba].filter(
    (view) => view !== undefined,
  );

const tileCacheBoundary = readonlyByteCache(TILE_TEXTURE_CACHE_BYTES, textureViews);
const packedCacheBoundary = readonlyByteCache<{
  readonly asset: TextureAsset;
  readonly rects: readonly (readonly [string, AtlasSubRect])[];
}>(PACKED_ATLAS_CACHE_BYTES, ({ asset }) => textureViews(asset));

const cloneTex = (asset: TextureAsset): TextureAsset => ({ ...asset, source: { ...asset.source } });

// Tile aliases and border references share the same raster and layer record.
const atlasSlots = (tileIds: readonly string[], catalog: SurfaceCatalog) => {
  const visible = new Set(tileIds);
  for (const id of visible) {
    const border = surfaceOf(catalog, id).value.border;
    if (border) visible.add(border);
  }
  const sorted: string[] = [];
  const slots = new Map<string, number>();
  const aliases = new Map<string, string>();
  const bySurface = new Map<string, number>();
  for (const id of [...visible].sort(compareText)) {
    const surface = surfaceOf(catalog, id).id;
    const slot = bySurface.get(surface) ?? sorted.length;
    if (slot === sorted.length) {
      bySurface.set(surface, slot);
      sorted.push(id);
    } else aliases.set(id, sorted[slot]!);
    slots.set(id, slot);
  }
  return { sorted, slots, aliases };
};

const structureAtlasLayout = (sorted: readonly string[], tilePx: BlockTilePx) => {
  const layout = packTileGrid(sorted, tilePx, { gutterPx: 2, borderMarginPx: 1, minDim: tilePx });
  if (!layout) throw new RangeError('Structure surface atlas exceeds texture limits.');
  return layout;
};

const buildPackedLayerAtlas = (
  layer: BlockRenderLayer,
  tileIds: readonly string[],
  catalog: SurfaceCatalog,
  rects: Map<string, AtlasSubRect>,
  atlasPrefix = 'struct_atlas',
): TextureAsset => {
  const tilePx = STRUCTURE_TILE_PX;
  const { sorted, slots, aliases } = atlasSlots(tileIds, catalog);
  const identity = sorted.map((id) => tileIdentity(catalog, id));
  const cacheKey = `${atlasPrefix}|${layer}|${tilePx}|${JSON.stringify([sorted, identity, [...aliases]])}`;
  const cached = packedCacheBoundary.get(cacheKey);
  if (cached) {
    for (const [k, v] of cached.rects) rects.set(k, v);
    return cloneTex(cached.asset);
  }
  const layout = structureAtlasLayout(sorted, tilePx);
  const { width, height } = layout;
  const textureId = structureAtlasTextureId(layer, atlasPrefix);
  const sheet = createStructureTextureSheet(
    width,
    height,
    layer === 'cutout' ? 0 : 255,
    Math.max(...sorted.map((id) => surfaceOf(catalog, id).recipe.value.relief)),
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
    sheet.blit(cachedStructureTile(catalog, tileId, tilePx), px0, py0, 1);
  }
  for (const [id, source] of aliases) {
    const key = tileLayerKey(layer, id);
    const rect = rects.get(tileLayerKey(layer, source))!;
    rects.set(key, rect);
    layerRects.push([key, rect]);
  }
  const surfaceTiles = sorted.map((id) => {
    const { x, y } = layout.placements.get(id)!;
    return {
      rect: [x / width, y / height, tilePx / width, tilePx / height] as const,
      layer: layerMetadata(surfaceOf(catalog, id), slots),
    };
  });
  const asset = { ...sheet.encode(textureId, layer, true), surfaceTiles };
  packedCacheBoundary.set(cacheKey, { asset, rects: layerRects });
  return cloneTex(asset);
};

/** Packs non-repeating 0..1 structure tiles into up to 3 padded 128px-per-tile layer atlases. */
export const buildPackedStructureAtlases = (
  requests: readonly { readonly layer: BlockRenderLayer; readonly tileId: string }[],
  catalog: SurfaceCatalog,
  atlasPrefix = 'struct_atlas',
): PackedStructureAtlasBundle => {
  const byLayer: Record<BlockRenderLayer, string[]> = { opaque: [], cutout: [], emissive: [] };
  for (const req of requests) byLayer[req.layer].push(req.tileId);
  const textures: Record<string, TextureAsset> = {};
  const rects = new Map<string, AtlasSubRect>();
  for (const layer of ['opaque', 'cutout', 'emissive'] as const) {
    if (byLayer[layer].length === 0) continue;
    const asset = buildPackedLayerAtlas(layer, byLayer[layer], catalog, rects, atlasPrefix);
    textures[asset.id] = asset;
  }
  return { textures, rects };
};

const buildSingleTileTexture = (
  layer: AtlasBatchLayer,
  tileId: string,
  catalog: SurfaceCatalog,
): TextureAsset => {
  const identity = tileIdentity(catalog, tileId);
  const cacheKey = `${layer}|${tileId}|${STRUCTURE_TILE_PX}|${identity}`;
  const cached = tileCacheBoundary.get(cacheKey);
  if (cached) return cloneTex(cached);
  const tilePx = STRUCTURE_TILE_PX;
  const textureId = structureTileTextureId(layer, tileId);
  const surface = cachedStructureTile(catalog, tileId, tilePx);
  const sheet = createStructureTextureSheet(
    tilePx,
    tilePx,
    layer === 'cutout' ? 0 : 255,
    surface.reliefDepthM,
  );
  sheet.blit(surface, 0, 0, 0);
  const asset = {
    ...sheet.encode(textureId, layer, false),
    surfaceTiles: [
      {
        rect: [0, 0, 1, 1] as const,
        layer: layerMetadata(
          surfaceOf(catalog, tileId),
          new Map([[surfaceOf(catalog, tileId).value.border ?? '', -1]]),
        ),
      },
    ],
  };
  tileCacheBoundary.set(cacheKey, asset);
  return cloneTex(asset);
};

/** Builds 1x1 toroidal periodic 128px-per-meter PBR + Height tile textures for repeating structure batches. */
export const buildStructureTileTextures = (
  requests: readonly {
    readonly layer: AtlasBatchLayer;
    readonly tileId: string;
  }[],
  catalog: SurfaceCatalog,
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
    const identity = tileIdentity(catalog, req.tileId);
    const key = `${id}\u0000${STRUCTURE_TILE_PX}\u0000${identity}`;
    let asset = boundary.get(key);
    if (!asset) {
      asset = deepFreeze(buildSingleTileTexture(req.layer, req.tileId, catalog));
      boundary.set(key, asset);
    }
    textures[id] = asset;
  }
  return textures;
};
