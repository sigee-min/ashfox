import { deepFreeze } from '../../../immutable';
import { GrowableFloat64, GrowableUint32 } from '../../../math/typedBuffer';
import type { Vec3 } from '../../../model/identity';
import { CUBE_FACE_FRAMES, type CubeFaceDirection } from '../../../model/scene';
import {
  sealCanonicalTextureRaster,
  type TextureAsset,
  type TexturePbrMaterial,
  type TextureRaster,
} from '../../../model/texture';
import { stateParts } from '../../../project/structure/block';
import type { CardinalFacing } from '../../../project/structure/contract';
import type { ParsedBlockState } from '../../../project/structure/state';
import { sha256ByteDigest } from '../../../provenance/digest';
import {
  publishReadonly,
  readonlyByteCache,
  readonlyCache,
  type ReadonlyFloat32Array,
  type ReadonlyUint8Array,
} from '../../../readonlyBuffer';
import {
  DEFAULT_ASHFOX_SETTINGS,
  type AshfoxBlockSettings,
  type BlockTilePx,
} from '../../../settings/index';
import { packTileGrid } from '../../../textures/atlas/pack';
import { SRGB_BYTE_TO_LINEAR, linearChannelToSrgb } from '../../../textures/colorSpace';
import { bakeSurfaceTexture } from '../../../textures/surface/kernel';
import { tileSurfaceNormals } from '../../../textures/surface/normals';
import { clamp01, clampByte, compareText } from '@ashfox/internal-contracts';
import type { AtlasRepeat, StructureBakedBatch, StructureGrid, UvRemapRect } from '../contract';
export type { UvRemapRect } from '../contract';
import type { LocalBoxSpec } from './subvoxel';
import type { BlockDescriptor, BlockRenderLayer, GridState } from '../tiles';
import type { TrimProfileRegistry } from '../trim/profile';
import { layerMetadata } from '../../surface/layer';
import { surfaceIndex, surfaceOf, type SurfaceCatalog } from '../../surface/surfaceLookup';

const ALBEDO_CACHE = new Map<string, Vec3 | null>();

export const tileMeanSrgb = (tileId: string, catalog: SurfaceCatalog): Vec3 | null => {
  const capacity = surfaceIndex(catalog).size;
  const key = tileIdentity(catalog, tileId);
  const cached = ALBEDO_CACHE.get(key);
  if (cached !== undefined) {
    ALBEDO_CACHE.delete(key);
    ALBEDO_CACHE.set(key, cached);
    return cached;
  }
  const surf = cachedStructureTile(catalog, tileId, DEFAULT_ASHFOX_SETTINGS.blocks.tilePx);
  const bytes = surf.rgba;
  let [lr, lg, lb, w] = [0, 0, 0, 0];
  for (let i = 0; i < surf.size * surf.size * 4; i += 4) {
    if (bytes[i + 3] === 0) continue;
    lr += SRGB_BYTE_TO_LINEAR[bytes[i]!]!;
    lg += SRGB_BYTE_TO_LINEAR[bytes[i + 1]!]!;
    lb += SRGB_BYTE_TO_LINEAR[bytes[i + 2]!]!;
    w += 1;
  }
  const out: Vec3 | null =
    w > 0
      ? [linearChannelToSrgb(lr / w), linearChannelToSrgb(lg / w), linearChannelToSrgb(lb / w)]
      : null;
  while (ALBEDO_CACHE.size >= capacity && ALBEDO_CACHE.size > 0) {
    ALBEDO_CACHE.delete(ALBEDO_CACHE.keys().next().value!);
  }
  ALBEDO_CACHE.set(key, out);
  return out;
};

const tileIdentity = (catalog: SurfaceCatalog, id: string) => {
  const { value, recipe } = surfaceOf(catalog, id);
  return JSON.stringify([value, recipe.value]);
};

type CachedStructureSurface = Omit<
  StructureProceduralSurface,
  'rgba' | 'alphaMask' | 'height' | 'ao' | 'roughness' | 'metallic' | 'normals'
> & {
  readonly rgba: ReadonlyUint8Array;
  readonly alphaMask: ReadonlyUint8Array;
  readonly height: ReadonlyFloat32Array;
  readonly ao: ReadonlyFloat32Array;
  readonly roughness: ReadonlyFloat32Array;
  readonly metallic: ReadonlyFloat32Array;
  readonly normals: ReadonlyFloat32Array;
};

const publishSurface = (surface: StructureProceduralSurface): CachedStructureSurface => ({
  ...surface,
  rgba: publishReadonly(surface.rgba),
  alphaMask: publishReadonly(surface.alphaMask),
  height: publishReadonly(surface.height),
  ao: publishReadonly(surface.ao),
  roughness: publishReadonly(surface.roughness),
  metallic: publishReadonly(surface.metallic),
  normals: publishReadonly(surface.normals),
});

const SURFACE_CACHE_BYTES = 64 * 1024 * 1024;

const surfaceBoundary = readonlyByteCache<CachedStructureSurface>(SURFACE_CACHE_BYTES, (s) => [
  s.rgba,
  s.alphaMask,
  s.height,
  s.ao,
  s.roughness,
  s.metallic,
  s.normals,
]);

/** Cached canonical 128px procedural structure surface shared by atlas packing and LOD albedo. */

export const cachedStructureTile = (
  catalog: SurfaceCatalog,
  tileId: string,
  size: BlockTilePx,
): CachedStructureSurface => {
  const key = size + '|' + tileIdentity(catalog, tileId);
  let hit = surfaceBoundary.get(key);
  if (!hit) {
    hit = publishSurface(bakeStructureTile(catalog, tileId, size));
    surfaceBoundary.set(key, hit);
  }
  return hit;
};

interface StructureProceduralSurface {
  readonly size: number;
  readonly rgba: Uint8Array;
  /** Texel displacement in metres. */
  readonly height: Float32Array;
  readonly reliefDepthM: number;
  readonly ao: Float32Array;
  readonly roughness: Float32Array;
  readonly metallic: Float32Array;
  readonly normals: Float32Array;
  readonly alphaMask: Uint8Array;
}

export const bakeStructureTile = (
  catalog: SurfaceCatalog,
  tileId: string,
  size: BlockTilePx,
  blocks: AshfoxBlockSettings = DEFAULT_ASHFOX_SETTINGS.blocks,
): StructureProceduralSurface => {
  const { recipe, value } = surfaceOf(catalog, tileId);
  const tile = bakeSurfaceTexture(recipe.value, size);
  const { rgba, height, roughness } = tile;
  const alphaMask = new Uint8Array(size * size);
  for (let i = 0; i < height.length; i++) {
    alphaMask[i] = rgba[4 * i + 3]! > 0 ? 1 : 0;
    height[i] = height[i]! * (value.height ?? 1);
  }
  if (value.roughness !== undefined) roughness.fill(value.roughness);
  const normals = tileSurfaceNormals(
    tileId,
    new Map([[tileId, tile]]),
    blocks.normalStrength / DEFAULT_ASHFOX_SETTINGS.blocks.normalStrength,
  );
  return {
    size,
    rgba,
    height,
    roughness,
    alphaMask,
    normals,
    ao: tile.ao,
    reliefDepthM: tile.reliefDepthM,
    metallic: new Float32Array(height.length).fill(value.metallic ?? recipe.value.metallic),
  };
};

const packedU = (rect: UvRemapRect, u: number) => rect.u0 + u * rect.uSpan;

const packedV = (rect: UvRemapRect, v: number) => rect.v0 + v * rect.vSpan;

function appendRect(
  out: number[],
  count: number,
  left: number,
  top: number,
  right: number,
  bottom: number,
) {
  for (let i = 0; i < count; i++) out.push(left, top, right, bottom);
}

export function appendPackedBounds(
  out: number[],
  bounds: readonly number[],
  vertices: number,
  rect: UvRemapRect,
) {
  if (!bounds.length) return appendRect(out, vertices, 0, 0, 0, 0);
  for (let i = 0; i < bounds.length; i += 4) {
    if (bounds[i] === bounds[i + 2] || bounds[i + 1] === bounds[i + 3]) {
      appendRect(out, 1, 0, 0, 0, 0);
      continue;
    }
    appendRect(
      out,
      1,
      packedU(rect, bounds[i]!),
      packedV(rect, bounds[i + 1]!),
      packedU(rect, bounds[i + 2]!),
      packedV(rect, bounds[i + 3]!),
    );
  }
}

// Only axis-aligned UV rectangles can be protected by the shader's four limits.
// Check the perimeter before welding, while each polygon owns its vertices.
function isRectangle(uvs: ArrayLike<number>, start: number, end: number): boolean {
  if (end - start !== 8) return false;
  const u0 = uvs[start],
    v0 = uvs[start + 1],
    u2 = uvs[start + 4],
    v2 = uvs[start + 5];
  return (
    (u0 === uvs[start + 2] &&
      v2 === uvs[start + 3] &&
      u2 === uvs[start + 6] &&
      v0 === uvs[start + 7]) ||
    (u2 === uvs[start + 2] &&
      v0 === uvs[start + 3] &&
      u0 === uvs[start + 6] &&
      v2 === uvs[start + 7])
  );
}

/** A repeating standalone face addresses the local tile. Demotion supplies
 * one face per tile, so fractional end segments retain their real edges. */
function appendFace(out: number[], uvs: ArrayLike<number>, start: number, end: number): void {
  const count = (end - start) / 2;
  if (!isRectangle(uvs, start, end)) return appendRect(out, count, 0, 0, 0, 0);
  const u0 = Math.min(uvs[start]!, uvs[start + 4]!);
  const v0 = Math.min(uvs[start + 1]!, uvs[start + 5]!);
  const u1 = Math.max(uvs[start]!, uvs[start + 4]!);
  const v1 = Math.max(uvs[start + 1]!, uvs[start + 5]!);
  const x = Math.floor(u0),
    y = Math.floor(v0);
  const left = u1 > x + 1 ? 0 : clamp01(u0 - x);
  const right = clamp01(u1 - x);
  const top = v1 > y + 1 ? 0 : clamp01(v0 - y);
  const bottom = clamp01(v1 - y);
  appendRect(out, count, left, top, right, bottom);
}

/** Quad streams are face-local until welding. Only newly split faces need new bounds. */
export function appendQuadBounds(out: number[], uvs: ArrayLike<number>, start = 0): void {
  for (let i = start; i < uvs.length; i += 8) appendFace(out, uvs, i, i + 8);
}

/** Prop meshes emit independent polygon fans with contiguous vertex ranges. */
export function propFaceBounds(
  uvs: ArrayLike<number> | undefined,
  indices: ArrayLike<number>,
): number[] {
  const out: number[] = [];
  if (!uvs) return out;
  let start = 0;
  for (let i = 0; i < indices.length;) {
    const end = Math.max(indices[i]!, indices[i + 1]!, indices[i + 2]!) + 1;
    i += 3;
    let next = end;
    while (i < indices.length && Math.min(indices[i]!, indices[i + 1]!, indices[i + 2]!) < next) {
      next = Math.max(next, indices[i]! + 1, indices[i + 1]! + 1, indices[i + 2]! + 1);
      i += 3;
    }
    appendFace(out, uvs, start * 2, next * 2);
    start = next;
  }
  return out;
}

type PillarAxis = 'x' | 'y' | 'z';

export interface CachedBlockState {
  readonly parsed: ParsedBlockState;
  readonly facing: CardinalFacing;
  readonly axis: PillarAxis;
}

/** The one parse of a palette state every structure mesher reads (facing and pillar axis). */
export const cacheBlockState = (state: GridState): CachedBlockState => {
  const parsed = stateParts(state);
  const f = parsed.properties.facing;
  const a = parsed.properties.axis;
  return {
    parsed,
    facing: f === 'south' || f === 'east' || f === 'west' ? f : 'north',
    axis: a === 'x' || a === 'z' ? a : 'y',
  };
};

const AXIS_INDEX: Readonly<Record<PillarAxis, 0 | 1 | 2>> = { x: 0, y: 1, z: 2 };

/**
 * Tile of a whole-block face. A pillar's end faces lie on its `axis` (Minecraft `axis=x|y|z`):
 * the positive end takes `top`, the negative end `bottom`, every other face `side`.
 * Living tree structures (`continuousBark`) wrap bark logs continuously over branch tips/joints.
 */
export const tileForFace = (
  d: BlockDescriptor,
  dir: CubeFaceDirection,
  state: Pick<CachedBlockState, 'facing' | 'axis'>,
  continuousBark = false,
): string => {
  if (continuousBark && d.bark) return d.side;
  if (d.pillar && state.axis !== 'y') {
    const n = CUBE_FACE_FRAMES[dir].normal[AXIS_INDEX[state.axis]];
    return n > 0 ? d.top : n < 0 ? d.bottom : d.side;
  }
  return dir === 'up' ? d.top : dir === 'down' ? d.bottom : dir === state.facing ? d.front : d.side;
};

/**
 * True when a pillar side face must turn its tile a quarter so the grain runs along the axis:
 * a horizontal pillar's side faces whose face-u axis is the pillar axis.
 */
export const isPillarSideRotated = (
  d: BlockDescriptor,
  dir: CubeFaceDirection,
  axis: PillarAxis,
): boolean => d.pillar && axis !== 'y' && CUBE_FACE_FRAMES[dir].uAxis[AXIS_INDEX[axis]] !== 0;

export const tileForBoxFace = (
  d: BlockDescriptor,
  s: LocalBoxSpec,
  dir: CubeFaceDirection,
  state: Pick<CachedBlockState, 'facing' | 'axis'>,
  continuousBark = false,
): string => s.tileOverride ?? (s.role ? d[s.role] : tileForFace(d, dir, state, continuousBark));

/** Writes the four corner UVs in `pushQuad` corner order (bottom-left, bottom-right, top-right, top-left). */
export const writeQuadUv = (
  uvs: number[],
  pu: number,
  pv: number,
  uSpan: number,
  vSpan: number,
): void => {
  uvs[0] = pu;
  uvs[1] = pv + vSpan;
  uvs[2] = pu + uSpan;
  uvs[3] = pv + vSpan;
  uvs[4] = pu + uSpan;
  uvs[5] = pv;
  uvs[6] = pu;
  uvs[7] = pv;
};

/**
 * As `writeQuadUv` with the tile turned a quarter: tile u runs up the face and tile v runs along
 * the face-u axis. `pu`/`uSpan` and `pv`/`vSpan` still describe the face's own u and v extents.
 */
export const writeQuadUvRotated = (
  uvs: number[],
  pu: number,
  pv: number,
  uSpan: number,
  vSpan: number,
): void => {
  uvs[0] = pv;
  uvs[1] = pu;
  uvs[2] = pv;
  uvs[3] = pu + uSpan;
  uvs[4] = pv + vSpan;
  uvs[5] = pu + uSpan;
  uvs[6] = pv + vSpan;
  uvs[7] = pu;
};

/**
 * Tile-space origin of a face sub-rectangle, Minecraft auto-UV convention (u along the face
 * basis u axis, v down the face; down faces read v = 1 - z). `a0..a1` spans the face's
 * horizontal grid axis (x, or z on east/west) and `b0..b1` its other axis (y, or z on up/down),
 * both in block units [0, 1]. Adjacent sub-rectangles of one face therefore sample continuous UVs.
 */
export const faceUvOrigin = (
  dir: CubeFaceDirection,
  a0: number,
  a1: number,
  b0: number,
  b1: number,
): readonly [number, number] => {
  const { uSign, vSign } = CUBE_FACE_FRAMES[dir];
  return [uSign < 0 ? 1 - a1 : a0, vSign < 0 ? b0 : 1 - b1];
};

const tileShift = (v0: number, v1: number): number => {
  const k = Math.floor(v0 + 1e-6);
  return v1 - k <= 1 + 1e-6 ? k : 0;
};

/** Writes local [0..1] UVs for non-repeating sub-voxel and trim boxes. */
export const writeSpecBoxUv = (dir: CubeFaceDirection, spec: LocalBoxSpec, uvs: number[]): void => {
  const [, a, b] = CUBE_FACE_FRAMES[dir].axes;
  const [ra0, ra1, rb0, rb1] = [
    spec.from[a] / 16,
    spec.to[a] / 16,
    spec.from[b] / 16,
    spec.to[b] / 16,
  ];
  const [ka, kb] = [tileShift(ra0, ra1), tileShift(rb0, rb1)];
  const [a0, a1] = ka !== 0 ? [Math.max(0, ra0 - ka), Math.min(1, ra1 - ka)] : [ra0, ra1];
  const [b0, b1] = kb !== 0 ? [Math.max(0, rb0 - kb), Math.min(1, rb1 - kb)] : [rb0, rb1];
  const [pu, pv] = faceUvOrigin(dir, a0, a1, b0, b1);
  const [du, dv] = [Math.min(1, Math.max(0, a1 - a0)), Math.min(1, Math.max(0, b1 - b0))];
  writeQuadUv(uvs, pu >= 0 && pu + du <= 1 ? pu : 0, pv >= 0 && pv + dv <= 1 ? pv : 0, du, dv);
};

type AtlasBatchLayer = StructureBakedBatch['layer'];

const renderModeForLayer = (layer: AtlasBatchLayer): TextureAsset['renderMode'] => {
  if (layer === 'emissive') return 'emissive';
  if (layer === 'translucent') return 'layered';
  return 'default';
};

const renderSidesForLayer = (layer: AtlasBatchLayer): TextureAsset['renderSides'] =>
  layer === 'cutout' || layer === 'translucent' ? 'double' : 'auto';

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

interface AtlasSubRect extends UvRemapRect {
  readonly textureId: string;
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

interface DemotableBatch {
  readonly positions: GrowableFloat64;
  readonly normals: GrowableFloat64;
  readonly uvs: GrowableFloat64;
  readonly colors: GrowableFloat64;
  readonly indices: GrowableUint32;
}

interface ReadableMeshBatch {
  readonly positions: ArrayLike<number>;
  readonly normals: ArrayLike<number>;
  readonly uvs: ArrayLike<number>;
  readonly colors: ArrayLike<number>;
  readonly indices: ArrayLike<number>;
}

interface AxisSplit {
  readonly count: number;
  readonly start: number;
  readonly end: number;
  readonly delta: number;
  readonly firstTile: number;
  readonly step: -1 | 0 | 1;
}

interface QuadUvPlan<T = AxisSplit> {
  readonly rotated: boolean;
  readonly alpha: T;
  readonly beta: T;
}

/** Tolerance outside [0, 1] before UV tiling demotion splits or wraps a quad. */
export const DEMOTE_UV_EPS = 1e-4;

export const createMeshBatchBuffers = (): DemotableBatch => ({
  positions: new GrowableFloat64(),
  normals: new GrowableFloat64(),
  uvs: new GrowableFloat64(),
  colors: new GrowableFloat64(),
  indices: new GrowableUint32(),
});

export const readableMeshBatch = (batch: DemotableBatch): ReadableMeshBatch => ({
  positions: batch.positions.subarray(),
  normals: batch.normals.subarray(),
  uvs: batch.uvs.subarray(),
  colors: batch.colors.subarray(),
  indices: batch.indices.subarray(),
});

export const finalizeMeshBatchBuffers = (batch: DemotableBatch, originY = 0) => {
  const positions = batch.positions.toArray();
  // Translate the owned array before publishing it, after all UV subdivision.
  if (originY !== 0) {
    for (let i = 1; i < positions.length; i += 3) positions[i] = positions[i]! + originY;
  }
  return {
    positions,
    normals: batch.normals.toArray(),
    uvs: batch.uvs.toArray(),
    colors: batch.colors.toArray(),
    indices: batch.indices.toArray(),
  };
};

const tileOfSingle = (lo: number, hi: number): number =>
  lo >= -DEMOTE_UV_EPS && hi <= 1 + DEMOTE_UV_EPS ? 0 : Math.floor(lo + DEMOTE_UV_EPS);

const splitUvAxis = (start: number, end: number): AxisSplit => {
  const delta = end - start;
  if (Math.abs(delta) <= 2 * DEMOTE_UV_EPS) {
    const lo = Math.min(start, end);
    const hi = Math.max(start, end);
    return { count: 1, start, end, delta: 0, firstTile: tileOfSingle(lo, hi), step: 0 };
  }
  if (delta > 0) {
    const firstTile = Math.floor(start + DEMOTE_UV_EPS);
    const lastTile = Math.ceil(end - DEMOTE_UV_EPS) - 1;
    return { count: lastTile - firstTile + 1, start, end, delta, firstTile, step: 1 };
  }
  const firstTile = Math.ceil(start - DEMOTE_UV_EPS) - 1;
  const lastTile = Math.floor(end + DEMOTE_UV_EPS);
  return { count: firstTile - lastTile + 1, start, end, delta, firstTile, step: -1 };
};

const planQuadUv = (uvs: ArrayLike<number>, off: number): QuadUvPlan => {
  const u0 = uvs[off]!;
  const v0 = uvs[off + 1]!;
  const u1 = uvs[off + 2]!;
  const v1 = uvs[off + 3]!;
  const u3 = uvs[off + 6]!;
  const v3 = uvs[off + 7]!;
  const rotated = Math.abs(v1 - v0) + Math.abs(u3 - u0) > Math.abs(u1 - u0) + Math.abs(v3 - v0);
  return rotated
    ? { rotated: true, alpha: splitUvAxis(v0, v1), beta: splitUvAxis(u0, u3) }
    : { rotated: false, alpha: splitUvAxis(u0, u1), beta: splitUvAxis(v0, v3) };
};

const axisSegment = (
  axis: AxisSplit,
  i: number,
): readonly [p0: number, p1: number, local0: number, local1: number] => {
  const isFirst = i === 0;
  const isLast = i === axis.count - 1;
  const tile = axis.firstTile + i * axis.step;
  if (axis.step >= 0) {
    const p0 = isFirst ? 0 : (tile - axis.start) / axis.delta;
    const p1 = isLast ? 1 : (tile + 1 - axis.start) / axis.delta;
    const local0 = isFirst ? clamp01(axis.start - tile) : 0;
    const local1 = isLast ? clamp01(axis.end - tile) : 1;
    return [p0, p1, local0, local1];
  }
  const p0 = isFirst ? 0 : (tile + 1 - axis.start) / axis.delta;
  const p1 = isLast ? 1 : (tile - axis.start) / axis.delta;
  const local0 = isFirst ? clamp01(axis.start - tile) : 1;
  const local1 = isLast ? clamp01(axis.end - tile) : 0;
  return [p0, p1, local0, local1];
};

/** Counts extra quads saved by keeping repeating faces merged instead of demoting them. */
export const countMultiQuadSavings = (uvs: ArrayLike<number>): number => {
  let saved = 0;
  for (let i = 0; i < uvs.length; i += 8) {
    const plan = planQuadUv(uvs, i);
    saved += plan.alpha.count * plan.beta.count - 1;
  }
  return saved;
};

const bilerp = (v0: number, v1: number, v2: number, v3: number, a: number, b: number): number =>
  (v0 * (1 - a) + v1 * a) * (1 - b) + (v3 * (1 - a) + v2 * a) * b;

const pushCornerAttr = (
  dst: GrowableFloat64,
  attr: ArrayLike<number>,
  vp: number,
  a0: number,
  a1: number,
  b0: number,
  b1: number,
): void => {
  const pushSample = (a: number, b: number) =>
    dst.push3(
      bilerp(attr[vp]!, attr[vp + 3]!, attr[vp + 6]!, attr[vp + 9]!, a, b),
      bilerp(attr[vp + 1]!, attr[vp + 4]!, attr[vp + 7]!, attr[vp + 10]!, a, b),
      bilerp(attr[vp + 2]!, attr[vp + 5]!, attr[vp + 8]!, attr[vp + 11]!, a, b),
    );
  pushSample(a0, b0);
  pushSample(a1, b0);
  pushSample(a1, b1);
  pushSample(a0, b1);
};

const pushRemappedUv = (dst: GrowableFloat64, u: number, v: number, rect?: UvRemapRect): void => {
  if (rect) dst.push2(packedU(rect, u), packedV(rect, v));
  else dst.push2(u, v);
};

export const appendPackedBatch = (
  dst: DemotableBatch,
  src: ReadableMeshBatch,
  rect: UvRemapRect,
): void => {
  const base = dst.positions.length / 3;
  dst.positions.pushArray(src.positions);
  dst.normals.pushArray(src.normals);
  dst.colors.pushArray(src.colors);
  dst.uvs.ensure(src.uvs.length);
  for (let i = 0; i < src.uvs.length; i += 2)
    pushRemappedUv(dst.uvs, src.uvs[i]!, src.uvs[i + 1]!, rect);
  dst.indices.pushOffset(src.indices, base);
};

const pushSubQuadUvs = (
  dst: GrowableFloat64,
  rotated: boolean,
  la0: number,
  la1: number,
  lb0: number,
  lb1: number,
  rect?: UvRemapRect,
): void => {
  if (rotated) {
    pushRemappedUv(dst, lb0, la0, rect);
    pushRemappedUv(dst, lb0, la1, rect);
    pushRemappedUv(dst, lb1, la1, rect);
    pushRemappedUv(dst, lb1, la0, rect);
    return;
  }
  pushRemappedUv(dst, la0, lb0, rect);
  pushRemappedUv(dst, la1, lb0, rect);
  pushRemappedUv(dst, la1, lb1, rect);
  pushRemappedUv(dst, la0, lb1, rect);
};

const pushSubdividedGrid = <T extends { readonly count: number }>(
  dst: DemotableBatch,
  src: ReadableMeshBatch,
  vBase: number,
  idxStart: number,
  plan: QuadUvPlan<T>,
  segment: (axis: T, i: number) => ReturnType<typeof axisSegment>,
  rect?: UvRemapRect,
): void => {
  const i0 = src.indices[idxStart]! - vBase;
  const i1 = src.indices[idxStart + 1]! - vBase;
  const i2 = src.indices[idxStart + 2]! - vBase;
  const i3 = src.indices[idxStart + 3]! - vBase;
  const i4 = src.indices[idxStart + 4]! - vBase;
  const i5 = src.indices[idxStart + 5]! - vBase;
  const vp = vBase * 3;
  const nx = src.normals[vp]!;
  const ny = src.normals[vp + 1]!;
  const nz = src.normals[vp + 2]!;
  const cells = plan.alpha.count * plan.beta.count;
  dst.positions.ensure(cells * 12);
  dst.normals.ensure(cells * 12);
  dst.colors.ensure(cells * 12);
  dst.uvs.ensure(cells * 8);
  dst.indices.ensure(cells * 6);
  for (let ib = 0; ib < plan.beta.count; ib += 1) {
    const [b0, b1, lb0, lb1] = segment(plan.beta, ib);
    for (let ia = 0; ia < plan.alpha.count; ia += 1) {
      const [a0, a1, la0, la1] = segment(plan.alpha, ia);
      const outBase = dst.positions.length / 3;
      pushCornerAttr(dst.positions, src.positions, vp, a0, a1, b0, b1);
      for (let k = 0; k < 4; k += 1) dst.normals.push3(nx, ny, nz);
      pushCornerAttr(dst.colors, src.colors, vp, a0, a1, b0, b1);
      pushSubQuadUvs(dst.uvs, plan.rotated, la0, la1, lb0, lb1, rect);
      dst.indices.push6(
        outBase + i0,
        outBase + i1,
        outBase + i2,
        outBase + i3,
        outBase + i4,
        outBase + i5,
      );
    }
  }
};

const pushUnitDemotedQuad = (
  dst: DemotableBatch,
  src: ReadableMeshBatch,
  q: number,
  uOff: number,
  rect?: UvRemapRect,
): void => {
  const outBase = dst.positions.length / 3;
  const vBase = q * 4;
  const idxStart = q * 6;
  const vp = vBase * 3;
  dst.positions.ensure(12);
  dst.normals.ensure(12);
  dst.colors.ensure(12);
  dst.uvs.ensure(8);
  for (let k = 0; k < 12; k += 1) {
    dst.positions.push(src.positions[vp + k]!);
    dst.normals.push(src.normals[vp + k]!);
    dst.colors.push(src.colors[vp + k]!);
  }
  const uMin = Math.min(src.uvs[uOff]!, src.uvs[uOff + 2]!, src.uvs[uOff + 4]!, src.uvs[uOff + 6]!);
  const uMax = Math.max(src.uvs[uOff]!, src.uvs[uOff + 2]!, src.uvs[uOff + 4]!, src.uvs[uOff + 6]!);
  const vMin = Math.min(
    src.uvs[uOff + 1]!,
    src.uvs[uOff + 3]!,
    src.uvs[uOff + 5]!,
    src.uvs[uOff + 7]!,
  );
  const vMax = Math.max(
    src.uvs[uOff + 1]!,
    src.uvs[uOff + 3]!,
    src.uvs[uOff + 5]!,
    src.uvs[uOff + 7]!,
  );
  const tileU = tileOfSingle(uMin, uMax);
  const tileV = tileOfSingle(vMin, vMax);
  for (let k = 0; k < 8; k += 2) {
    const u = clamp01(src.uvs[uOff + k]! - tileU);
    const v = clamp01(src.uvs[uOff + k + 1]! - tileV);
    pushRemappedUv(dst.uvs, u, v, rect);
  }
  dst.indices.push6(
    outBase + src.indices[idxStart]! - vBase,
    outBase + src.indices[idxStart + 1]! - vBase,
    outBase + src.indices[idxStart + 2]! - vBase,
    outBase + src.indices[idxStart + 3]! - vBase,
    outBase + src.indices[idxStart + 4]! - vBase,
    outBase + src.indices[idxStart + 5]! - vBase,
  );
};

export const appendDemotedFullBatch = (
  dst: DemotableBatch,
  src: ReadableMeshBatch,
  rect?: UvRemapRect,
  start = 0,
  end = src.indices.length / 6,
): void => {
  for (let q = start; q < end; q += 1) {
    const uOff = q * 8;
    const plan = planQuadUv(src.uvs, uOff);
    if (plan.alpha.count === 1 && plan.beta.count === 1) {
      pushUnitDemotedQuad(dst, src, q, uOff, rect);
    } else {
      pushSubdividedGrid(dst, src, q * 4, q * 6, plan, axisSegment, rect);
    }
  }
};

// Standalone repeat textures need separate quads only for partial end tiles.
// Keep absolute UVs so the sampler repeats across the single interior span.
function repeatAxis(start: number, end: number) {
  const lo = Math.min(start, end);
  const hi = Math.max(start, end);
  const first = Math.ceil(lo);
  const last = Math.floor(hi);
  const cuts = [lo];
  if (first > lo && first < hi) cuts.push(first);
  if (last > cuts[cuts.length - 1]! && last < hi) cuts.push(last);
  cuts.push(hi);
  if (start > end) cuts.reverse();
  return { cuts, count: cuts.length - 1 };
}

function repeatSegment(
  { cuts, count }: ReturnType<typeof repeatAxis>,
  i: number,
): ReturnType<typeof axisSegment> {
  const start = cuts[0]!;
  const delta = cuts[count]! - start;
  const u = cuts[i]!;
  const v = cuts[i + 1]!;
  return [i === 0 ? 0 : (u - start) / delta, i === count - 1 ? 1 : (v - start) / delta, u, v];
}

function hasPartialRepeats(uvs: ArrayLike<number>): boolean {
  for (let i = 0; i < uvs.length; i += 8) {
    for (let j = i; j < i + 2; j++) {
      const start = uvs[j]!;
      const end = uvs[j + 4]!;
      if (Number.isInteger(start) && Number.isInteger(end)) continue;
      if (repeatAxis(start, end).count > 1) return true;
    }
  }
  return false;
}

export function splitRepeatEdges(src: ReadableMeshBatch) {
  if (!hasPartialRepeats(src.uvs)) return undefined;
  const dst = createMeshBatchBuffers();
  for (let q = 0; q < src.indices.length / 6; q++) {
    const { rotated, alpha, beta } = planQuadUv(src.uvs, q * 8);
    const plan = {
      rotated,
      alpha: repeatAxis(alpha.start, alpha.end),
      beta: repeatAxis(beta.start, beta.end),
    };
    pushSubdividedGrid(dst, src, q * 4, q * 6, plan, repeatSegment);
  }
  return finalizeMeshBatchBuffers(dst);
}

interface AtlasBatchDraft {
  repeats?: AtlasRepeat[];
  readonly layer: AtlasBatchLayer;
  readonly tileId: string;
  readonly textureId: string;
  readonly positions: GrowableFloat64;
  readonly normals: GrowableFloat64;
  readonly uvs: GrowableFloat64;
  readonly colors: GrowableFloat64;
  readonly indices: GrowableUint32;
}

const MAX_REPEATING_BATCHES = 9;

const MIN_REPEATING_QUAD_SAVINGS = 12;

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
    const saved = countMultiQuadSavings(b.uvs.subarray());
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
  repeat?: AtlasBatchDraft;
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

function collectNonRepeating(
  nonRepeatingBatches: Map<string, AtlasBatchDraft>,
  specialByKey: Map<string, AtlasBatchDraft>,
  atlasByTile: Map<string, AtlasTileEntry>,
) {
  for (const b of nonRepeatingBatches.values()) {
    if (b.indices.length === 0) continue;
    if (b.layer === 'translucent') specialByKey.set(`${b.layer}:${b.textureId}`, b);
    else tileEntry(atlasByTile, b.layer, b.tileId).nonRepeating = b;
  }
}

const collectPackingPlan = (
  fullBatches: Map<string, AtlasBatchDraft>,
  promotedKeys: ReadonlySet<string>,
  bordered: (tile: string) => boolean,
  nonRepeatingBatches: Map<string, AtlasBatchDraft>,
) => {
  const repeatingBatches: AtlasBatchDraft[] = [];
  const repeatingReqs: { readonly layer: AtlasBatchLayer; readonly tileId: string }[] = [];
  const specialByKey = new Map<string, AtlasBatchDraft>();
  const atlasByTile = new Map<string, AtlasTileEntry>();
  collectNonRepeating(nonRepeatingBatches, specialByKey, atlasByTile);
  for (const [key, b] of fullBatches) {
    if (b.indices.length === 0) continue;
    if (!promotedKeys.has(key)) {
      routeDemotedBatch(b, specialByKey, atlasByTile);
      continue;
    }
    if (b.layer !== 'translucent' && bordered(b.tileId)) {
      tileEntry(atlasByTile, b.layer, b.tileId).repeat = b;
    } else {
      repeatingBatches.push(b);
      repeatingReqs.push({ layer: b.layer, tileId: b.tileId });
    }
  }
  const activeSpecial = [...specialByKey.values()];
  for (const b of activeSpecial) repeatingReqs.push({ layer: b.layer, tileId: b.tileId });
  const atlasEntries = [...atlasByTile.values()].sort(
    (a, b) => compareText(a.layer, b.layer) || compareText(a.tileId, b.tileId),
  );
  return { repeatingBatches, repeatingReqs, activeSpecial, atlasEntries };
};

function appendAtlasEntry(dst: AtlasBatchDraft, entry: AtlasTileEntry, rect: AtlasSubRect) {
  if (entry.nonRepeating) appendPackedBatch(dst, readableMeshBatch(entry.nonRepeating), rect);
  for (const src of entry.demoted) appendDemotedFullBatch(dst, readableMeshBatch(src), rect);
  if (!entry.repeat) return;
  // Preserve tile order and the merged run until export needs non-repeating atlas UVs.
  const start = dst.indices.length / 6;
  const src = readableMeshBatch(entry.repeat);
  const localUvs = Array.from(src.uvs);
  // Opposite corners span both axes even on rotated faces. Fit the covered
  // tiles into one slot while retaining partial bands on the other axis.
  const uvs = localUvs.map((value, i) => {
    const opposite = localUvs[i ^ 4]!;
    const first = Math.floor(Math.min(value, opposite));
    const last = Math.ceil(Math.max(value, opposite));
    return (value - first) / Math.max(1, last - first);
  });
  appendPackedBatch(dst, { ...src, uvs }, rect);
  (dst.repeats ??= []).push({ start, end: dst.indices.length / 6, rect, localUvs });
}

const buildAtlasBatches = (
  atlasEntries: readonly AtlasTileEntry[],
  catalog: SurfaceCatalog,
  repeatingReqs: { readonly layer: AtlasBatchLayer; readonly tileId: string }[],
  tileTextureCache?: Map<string, TextureAsset>,
  atlasPrefix = 'struct_atlas',
  profiles?: TrimProfileRegistry,
) => {
  const source = (entry: AtlasTileEntry) => profiles?.tileSource(entry.tileId) ?? entry.tileId;
  const atlas = buildPackedStructureAtlases(
    atlasEntries.map((entry) => ({ layer: entry.layer, tileId: source(entry) })),
    catalog,
    atlasPrefix,
  );
  const atlasByLayer = new Map<BlockRenderLayer, AtlasBatchDraft>();
  for (const entry of atlasEntries) {
    const rect = atlas.rects.get(tileLayerKey(entry.layer, source(entry)))!;
    const dst = atlasByLayer.get(entry.layer) ?? makeDraft(entry.layer, rect.textureId);
    atlasByLayer.set(entry.layer, dst);
    appendAtlasEntry(dst, entry, rect);
  }
  const tileTextures = buildStructureTileTextures(repeatingReqs, catalog, tileTextureCache);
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
  catalog: SurfaceCatalog,
  tileTextureCache?: Map<string, TextureAsset>,
  atlasPrefix = 'struct_atlas',
  role: 'shell' | 'interior' = 'shell',
  profiles?: TrimProfileRegistry,
): {
  readonly batches: readonly StructureBakedBatch[];
  readonly textures: Readonly<Record<string, TextureAsset>>;
} => {
  if (fullBatches.size === 0 && nonRepeatingBatches.size === 0) {
    return { batches: [], textures: {} };
  }
  const promotedKeys = selectRepeatingBatchKeys(fullBatches, repeatingKeys);
  const plan = collectPackingPlan(
    fullBatches,
    promotedKeys,
    (tile) => !!surfaceOf(catalog, profiles?.tileSource(tile) ?? tile).value.border,
    nonRepeatingBatches,
  );
  const { atlasBatches, textures } = buildAtlasBatches(
    plan.atlasEntries,
    catalog,
    plan.repeatingReqs,
    tileTextureCache,
    atlasPrefix,
    profiles,
  );
  const originY = grid.originY ?? 0;
  const batches = [...atlasBatches, ...plan.repeatingBatches, ...plan.activeSpecial]
    .map((batch): StructureBakedBatch => {
      const pomBounds: number[] = [];
      if (textures[batch.textureId]?.pbr?.pomDepthM)
        appendQuadBounds(pomBounds, batch.uvs.subarray());
      return {
        pomBounds,
        ...(batch.repeats ? { repeats: batch.repeats } : {}),
        layer: batch.layer,
        ...(role === 'interior' ? { role } : {}),
        textureId: batch.textureId,
        ...finalizeMeshBatchBuffers(batch, originY),
      };
    })
    .sort((a, b) => compareText(a.layer, b.layer) || compareText(a.textureId, b.textureId));
  return { batches, textures };
};

interface DraftStore {
  readonly batches: Map<string, AtlasBatchDraft>;
}

interface MeshStores {
  readonly fullBatches: DraftStore;
  readonly intFullBatches: DraftStore;
  readonly ctx: { readonly batches: DraftStore };
  readonly intBatches: DraftStore;
  readonly repeatingKeys: Set<string>;
  readonly intRepeatingKeys: Set<string>;
}

export const packGreedyMesh = (
  catalog: SurfaceCatalog,
  g: MeshStores,
  grid: StructureGrid,
  tileTextureCache?: Map<string, TextureAsset>,
  profiles?: TrimProfileRegistry,
) => {
  const shell = packStructureBatches(
    g.fullBatches.batches,
    g.repeatingKeys,
    g.ctx.batches.batches,
    grid,
    catalog,
    tileTextureCache,
    'struct_atlas',
    'shell',
    profiles,
  );
  const interior = packStructureBatches(
    g.intFullBatches.batches,
    g.intRepeatingKeys,
    g.intBatches.batches,
    grid,
    catalog,
    tileTextureCache,
    'struct_interior_atlas',
    'interior',
  );
  return {
    batches: [...shell.batches, ...interior.batches],
    textures: { ...shell.textures, ...interior.textures },
  };
};
