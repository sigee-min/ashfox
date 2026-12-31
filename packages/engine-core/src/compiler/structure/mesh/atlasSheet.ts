import type { BatchLayer, BlockRenderLayer, UvRemapRect } from '../contract';
import {
  blockSettingsKey,
  cachedStructureTile,
  createSheetBuffers,
  packUnit,
  renderModeForLayer,
  renderSidesForLayer,
  type SheetBuffers,
  tileIdentity,
} from './atlasTiles';
import { deepFreeze } from '../../../immutable';
import {
  sealCanonicalTextureRaster,
  type TextureAsset,
  type TexturePbrMaterial,
  type TextureRaster,
} from '../../../model/texture';
import { sha256ByteDigest } from '../../../provenance/digest';
import { publishReadonly, readonlyByteCache, readonlyCache } from '../../../readonlyBuffer';
import { type AshfoxBlockSettings } from '../../../settings/index';
import { packShelfAtlas } from '../../../textures/atlas/pack';
import { formatRgbHex } from '../../../textures/color';
import { clamp01, clampByte, compareText } from '@ashfox/internal-contracts';
import { layerMetadata } from '../../surface/layer';
import { surfaceOf, type SurfaceCatalog } from '../../surface/surfaceLookup';
import {
  closedLeafTile,
  isClosedLeaf,
  MASONRY_CAP_SUFFIX,
  baseTileId,
  isMasonryCapTile,
} from '../../../textures/surface/materials/shared';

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
      // Alpha is height with 255 on the face: the sheet shares one depth, each tile drops by its own.
      const drop = src.reliefDepthM - src.height[si]!;
      dst.mrRgba[di + 3] = clampByte(clamp01(dst.pomDepthM ? 1 - drop / dst.pomDepthM : 1) * 255);
      dst.normRgba[di] = packUnit(src.normals[si * 3]!);
      dst.normRgba[di + 1] = packUnit(src.normals[si * 3 + 1]!);
      dst.normRgba[di + 2] = packUnit(src.normals[si * 3 + 2]!);
      dst.normRgba[di + 3] = clampByte(src.basinPotential[si]! * 255);
    }
  }
};

const encodeSheetAsset = (
  id: string,
  layer: BatchLayer,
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
const createStructureTextureSheet = (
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
  readonly encode: (id: string, layer: BatchLayer, packedAtlas: boolean) => TextureAsset;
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

export const tileLayerKey = (layer: BatchLayer, tileId: string): string => `${layer}:${tileId}`;

export const structureTileTextureId = (layer: BatchLayer, tileId: string): string =>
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

const surfaceKeyOf = (catalog: SurfaceCatalog, id: string) => {
  const surface = surfaceOf(catalog, baseTileId(id)).id;
  return isClosedLeaf(id)
    ? closedLeafTile(surface)
    : surface + (isMasonryCapTile(id) ? MASONRY_CAP_SUFFIX : '');
};

// Tile aliases and border references share the same raster and layer record.
const atlasSlots = (tileIds: readonly string[], catalog: SurfaceCatalog) => {
  const visible = new Set(tileIds);
  for (const id of visible) {
    const border = surfaceOf(catalog, baseTileId(id)).value.border;
    if (border) visible.add(border);
  }
  const sorted: string[] = [];
  const slots = new Map<string, number>();
  const aliases = new Map<string, string>();
  const bySurface = new Map<string, number>();
  for (const id of [...visible].sort(compareText)) {
    const surfaceKey = surfaceKeyOf(catalog, id);
    const slot = bySurface.get(surfaceKey) ?? sorted.length;
    if (slot === sorted.length) {
      bySurface.set(surfaceKey, slot);
      sorted.push(id);
    } else aliases.set(id, sorted[slot]!);
    slots.set(id, slot);
  }
  return { sorted, slots, aliases };
};

const buildPackedLayerAtlas = (
  layer: BlockRenderLayer,
  tileIds: readonly string[],
  catalog: SurfaceCatalog,
  rects: Map<string, AtlasSubRect>,
  blocks: AshfoxBlockSettings,
  atlasPrefix = 'struct_atlas',
): TextureAsset => {
  const { sorted, slots, aliases } = atlasSlots(tileIds, catalog);
  const identity = sorted.map((id) => tileIdentity(catalog, id));
  const cacheKey = `${atlasPrefix}|${layer}|${blockSettingsKey(blocks)}|${JSON.stringify([sorted, identity, [...aliases]])}`;
  const cached = packedCacheBoundary.get(cacheKey);
  if (cached) {
    for (const [k, v] of cached.rects) rects.set(k, v);
    return cached.asset;
  }
  const textureId = structureAtlasTextureId(layer, atlasPrefix);
  const surfaces = sorted.map((tileId) => cachedStructureTile(catalog, tileId, blocks));
  // Each tile keeps the texel grid of its own pack recipe, so sizes can differ.
  const layout = packShelfAtlas(
    sorted.map((id, i) => ({ id, width: surfaces[i]!.size, height: surfaces[i]!.size })),
    { gutterPx: 2, borderMarginPx: 1 },
  );
  if (!layout) throw new RangeError('Structure surface atlas exceeds texture limits.');
  const { width, height } = layout;
  const sheet = createStructureTextureSheet(
    width,
    height,
    layer === 'cutout' ? 0 : 255,
    Math.max(...surfaces.map((surface) => surface.reliefDepthM)),
  );
  const layerRects: [string, AtlasSubRect][] = [];
  for (let i = 0; i < sorted.length; i += 1) {
    const tileId = sorted[i]!;
    const { x: px0, y: py0 } = layout.placements.get(tileId)!;
    const tilePx = surfaces[i]!.size;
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
    sheet.blit(surfaces[i]!, px0, py0, 1);
  }
  for (const [id, source] of aliases) {
    const key = tileLayerKey(layer, id);
    const rect = rects.get(tileLayerKey(layer, source))!;
    rects.set(key, rect);
    layerRects.push([key, rect]);
  }
  const surfaceTiles = sorted.map((id) => {
    const { x, y, width: w, height: h } = layout.placements.get(id)!;
    return {
      surface: surfaceKeyOf(catalog, id),
      rect: [x / width, y / height, w / width, h / height] as const,
      layer: layerMetadata(surfaceOf(catalog, baseTileId(id)), slots),
    };
  });
  const asset = deepFreeze({
    ...sheet.encode(textureId, layer, true),
    surfaceTiles,
  });
  packedCacheBoundary.set(cacheKey, { asset, rects: layerRects });
  return asset;
};

/** Packs non-repeating 0..1 structure tiles into up to 3 padded layer atlases. */
export const buildPackedStructureAtlases = (
  requests: readonly {
    readonly layer: BlockRenderLayer;
    readonly tileId: string;
  }[],
  catalog: SurfaceCatalog,
  blocks: AshfoxBlockSettings,
  atlasPrefix = 'struct_atlas',
): PackedStructureAtlasBundle => {
  const byLayer: Record<BlockRenderLayer, string[]> = { opaque: [], cutout: [], emissive: [] };
  for (const req of requests) byLayer[req.layer].push(req.tileId);
  const textures: Record<string, TextureAsset> = {};
  const rects = new Map<string, AtlasSubRect>();
  for (const layer of ['opaque', 'cutout', 'emissive'] as const) {
    if (byLayer[layer].length === 0) continue;
    const asset = buildPackedLayerAtlas(layer, byLayer[layer], catalog, rects, blocks, atlasPrefix);
    textures[asset.id] = asset;
  }
  return { textures, rects };
};

/** Whether a tile is glass that does not emit, which draws by the pane law and shares no atlas. */
export const isPaneTile = (catalog: SurfaceCatalog, tileId: string): boolean => {
  return surfaceOf(catalog, baseTileId(tileId)).value.pane !== undefined;
};

const paneHue = (tinted: boolean, { rgba }: ReturnType<typeof cachedStructureTile>): string => {
  if (!tinted) return '#ffffff';
  const sum = [0, 0, 0];
  for (let i = 0; i < rgba.length; i += 4)
    for (let axis = 0; axis < 3; axis += 1) sum[axis]! += rgba[i + axis]!;
  const inv = 4 / rgba.length;
  return formatRgbHex(sum[0]! * inv, sum[1]! * inv, sum[2]! * inv);
};

const buildSingleTileTexture = (
  layer: BatchLayer,
  tileId: string,
  catalog: SurfaceCatalog,
  blocks: AshfoxBlockSettings,
): TextureAsset => {
  const identity = tileIdentity(catalog, tileId);
  const cacheKey = `${layer}|${tileId}|${blockSettingsKey(blocks)}|${identity}`;
  const cached = tileCacheBoundary.get(cacheKey);
  if (cached) return cloneTex(cached);
  const textureId = structureTileTextureId(layer, tileId);
  const surface = cachedStructureTile(catalog, tileId, blocks);
  const sheet = createStructureTextureSheet(
    surface.size,
    surface.size,
    layer === 'cutout' ? 0 : 255,
    surface.reliefDepthM,
  );
  sheet.blit(surface, 0, 0, 0);
  const { value, recipe } = surfaceOf(catalog, baseTileId(tileId));
  const asset = {
    ...sheet.encode(textureId, layer, false),
    ...(value.pane
      ? {
          metadata: { ashfoxPane: paneHue(value.pane === 'tinted', surface) },
          paneOptics: recipe.value.pigment,
        }
      : {}),
    surfaceTiles: [
      {
        surface: surfaceKeyOf(catalog, tileId),
        rect: [0, 0, 1, 1] as const,
        layer: layerMetadata(
          surfaceOf(catalog, baseTileId(tileId)),
          new Map([[surfaceOf(catalog, baseTileId(tileId)).value.border ?? '', -1]]),
        ),
      },
    ],
  };
  tileCacheBoundary.set(cacheKey, asset);
  return cloneTex(asset);
};

/** Builds 1x1 toroidal periodic PBR + Height tile textures for repeating structure batches. */
export const buildStructureTileTextures = (
  requests: readonly {
    readonly layer: BatchLayer;
    readonly tileId: string;
  }[],
  catalog: SurfaceCatalog,
  blocks: AshfoxBlockSettings,
  cache?: Map<string, TextureAsset>,
): Readonly<Record<string, TextureAsset>> => {
  const unique = new Map<string, { readonly layer: BatchLayer; readonly tileId: string }>();
  for (const req of requests) {
    const id = structureTileTextureId(req.layer, req.tileId);
    if (!unique.has(id)) unique.set(id, req);
  }
  const textures: Record<string, TextureAsset> = {};
  const boundary = readonlyCache(cache, textureViews);
  for (const [id, req] of [...unique.entries()].sort(([a], [b]) => compareText(a, b))) {
    const identity = tileIdentity(catalog, req.tileId);
    const key = `${id}\u0000${blockSettingsKey(blocks)}\u0000${identity}`;
    let asset = boundary.get(key);
    if (!asset) {
      asset = deepFreeze(buildSingleTileTexture(req.layer, req.tileId, catalog, blocks));
      boundary.set(key, asset);
    }
    textures[id] = asset;
  }
  return textures;
};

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
