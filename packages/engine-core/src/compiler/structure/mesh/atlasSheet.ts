import { type BlockRenderLayer } from '../contract';
import {
  type AtlasBatchLayer,
  cachedStructureTile,
  createSheetBuffers,
  packUnit,
  renderModeForLayer,
  renderSidesForLayer,
  type SheetBuffers,
  tileIdentity,
} from './atlasTiles';
import { deepFreeze } from '../../../immutable';
import { GrowableFloat64, GrowableUint32 } from '../../../math/typedBuffer';
import {
  sealCanonicalTextureRaster,
  type TextureAsset,
  type TexturePbrMaterial,
  type TextureRaster,
} from '../../../model/texture';
import { sha256ByteDigest } from '../../../provenance/digest';
import { publishReadonly, readonlyByteCache, readonlyCache } from '../../../readonlyBuffer';
import { DEFAULT_ASHFOX_SETTINGS, type BlockTilePx } from '../../../settings/index';
import { packTileGrid } from '../../../textures/atlas/pack';
import { clamp01, clampByte, compareText } from '@ashfox/internal-contracts';
import type { UvRemapRect } from '../contract';
import { layerMetadata } from '../../surface/layer';
import { surfaceOf, type SurfaceCatalog } from '../../surface/surfaceLookup';

const blitSurface = (
  dst: SheetBuffers,
  src: ReturnType<typeof cachedStructureTile>,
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

/** Owns the mutable PBR channels until a structure texture asset is published. */
export const createStructureTextureSheet = (
  width: number,
  height: number,
  alpha: 0 | 255,
  pomDepthM: number,
): {
  readonly blit: (
    src: ReturnType<typeof cachedStructureTile>,
    px0: number,
    py0: number,
    pad: number,
  ) => void;
  readonly encode: (id: string, layer: AtlasBatchLayer, packedAtlas: boolean) => TextureAsset;
} => {
  const sheet = createSheetBuffers(width, height, alpha, pomDepthM);
  return {
    blit: (src, px0, py0, pad) => blitSurface(sheet, src, px0, py0, pad),
    encode: (id, layer, packedAtlas) => encodeSheetAsset(id, layer, sheet, packedAtlas),
  };
};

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

export interface DemotableBatch {
  readonly positions: GrowableFloat64;
  readonly normals: GrowableFloat64;
  readonly uvs: GrowableFloat64;
  readonly colors: GrowableFloat64;
  readonly indices: GrowableUint32;
}

export interface ReadableMeshBatch {
  readonly positions: ArrayLike<number>;
  readonly normals: ArrayLike<number>;
  readonly uvs: ArrayLike<number>;
  readonly colors: ArrayLike<number>;
  readonly indices: ArrayLike<number>;
}

export interface AxisSplit {
  readonly count: number;
  readonly start: number;
  readonly end: number;
  readonly delta: number;
  readonly firstTile: number;
  readonly step: -1 | 0 | 1;
}

export interface QuadUvPlan<T = AxisSplit> {
  readonly rotated: boolean;
  readonly alpha: T;
  readonly beta: T;
}

/** Tolerance outside [0, 1] before UV tiling demotion splits or wraps a quad. */
