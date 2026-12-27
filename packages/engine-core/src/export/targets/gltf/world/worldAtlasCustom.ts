import { clamp01, crc32 } from '@ashfox/internal-contracts';
import type { WorldSurface } from '../../../../compiler/surface/surfaces';
import { resolveSurfaceDescriptor, resolveSurfaceTile } from '../../../../compiler/surface/layer';
import {
  DEFAULT_ASHFOX_SETTINGS,
  resolveSettings,
  type AshfoxSettingsOverride,
} from '../../../../settings';
import { MAX_SURFACE_TILE_PX } from '../../../../../../../packages/library/sdk/spec/surface';
import { assertSurfaceTilePx } from '../../../../textures/surface/pbrPack';
import { baseTileId, isMasonryCapTile } from '../../../../textures/surface/materials/shared';
import { tileSurfaceNormals, type TileSurface } from '../../../../textures/surface/normals';
import { zlibDeflateFixed } from '../../../../textures/textureRecipe/pngDeflate';
import { encodeAtlasPng } from '../material/atlasPack';
import {
  MAX_SURFACE_ATLAS_BYTES,
  MAX_SURFACE_ATLAS_LONG_PX,
  MAX_SURFACE_ATLAS_PX,
  terrainAtlasSpec,
  type TerrainAtlasSpec,
} from './worldAtlasSpec';

const PNG_SIG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

const writePngChunk = (
  out: Uint8Array,
  view: DataView,
  off: number,
  type: string,
  data: Uint8Array,
) => {
  view.setUint32(off, data.length);
  for (let i = 0; i < 4; i += 1) out[off + 4 + i] = type.charCodeAt(i);
  out.set(data, off + 8);
  view.setUint32(off + 8 + data.length, crc32(out, off + 4, off + 8 + data.length));
  return off + 12 + data.length;
};

/** Encodes a terrain atlas PNG within the spec limits (reuses canonical encoder up to 4096^2). */
const encodeTerrainAtlasPng = (width: number, height: number, rgba: Uint8Array): Uint8Array => {
  if (width <= MAX_SURFACE_ATLAS_PX && height <= MAX_SURFACE_ATLAS_PX) {
    return encodeAtlasPng(width, height, rgba);
  }
  if (
    Math.min(width, height) > MAX_SURFACE_ATLAS_PX ||
    Math.max(width, height) > MAX_SURFACE_ATLAS_LONG_PX ||
    width * height * 4 > MAX_SURFACE_ATLAS_BYTES
  ) {
    throw new RangeError(`Terrain atlas ${width}x${height} exceeds PNG limit.`);
  }
  const rowBytes = width * 4;
  const scanlines = new Uint8Array((rowBytes + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const src = y * rowBytes;
    const dst = y * (rowBytes + 1);
    scanlines[dst] = 1;
    for (let x = 0; x < 4; x += 1) scanlines[dst + 1 + x] = rgba[src + x]!;
    for (let x = 4; x < rowBytes; x += 1) {
      scanlines[dst + 1 + x] = (rgba[src + x]! - rgba[src + x - 4]!) & 0xff;
    }
  }
  const idat = zlibDeflateFixed(scanlines);
  const ihdr = new Uint8Array(13);
  const iv = new DataView(ihdr.buffer);
  iv.setUint32(0, width);
  iv.setUint32(4, height);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const out = new Uint8Array(8 + 12 + 13 + 12 + idat.length + 12);
  out.set(PNG_SIG, 0);
  const view = new DataView(out.buffer);
  let off = writePngChunk(out, view, 8, 'IHDR', ihdr);
  off = writePngChunk(out, view, off, 'IDAT', idat);
  writePngChunk(out, view, off, 'IEND', new Uint8Array(0));
  return out;
};

/** Ownership of atlas PNG backing bytes after one world bundle build. */
interface WorldAtlasPng {
  readonly bytes: Uint8Array;
  readonly ownership: 'retained' | 'disposable';
}

interface TerrainPbrAtlas {
  readonly baseColorPng: WorldAtlasPng;
  /** ORMH texture packing: R = AO, G = Roughness, B = Metallic, A = Height (linear [0, 1]). */
  readonly metallicRoughnessPng: WorldAtlasPng;
  /** Normal+basin packing (v2): R/G/B = OpenGL +Y tangent normal, A = static basin potential [0, 1]. */
  readonly normalPng: WorldAtlasPng;
}

interface AtlasSource {
  readonly surface: TileSurface;
  readonly heightScale: number;
  readonly metallicByte: number;
  readonly metallicBytes?: Uint8Array;
  readonly normals: Float32Array;
}

const packUnit = (v: number): number => Math.round((v * 0.5 + 0.5) * 255);
const wrapIndex = (v: number, n: number): number => ((v % n) + n) % n;

const byte255 = (v: number): number => (v <= 0 ? 0 : v >= 1 ? 255 : Math.round(v * 255));
const rough255 = (v: number): number => (v <= 0.04 ? 10 : v >= 1 ? 255 : Math.round(v * 255));
const IS_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

const writeSlotDirectPacked = (
  spec: TerrainAtlasSpec,
  tx: number,
  ty: number,
  source: AtlasSource,
  metallicByte: number,
  baseRgba: Uint8Array,
  mrRgba: Uint8Array,
  normRgba: Uint8Array,
): void => {
  const { surface, heightScale, normals } = source;
  const { size: n, rgba, ao, roughness, height } = surface;
  const basinPotential = surface.basinPotential!;
  const mr32 = new Uint32Array(mrRgba.buffer, mrRgba.byteOffset, mrRgba.byteLength >>> 2);
  const norm32 = new Uint32Array(normRgba.buffer, normRgba.byteOffset, normRgba.byteLength >>> 2);
  const mShift = metallicByte << 16;
  const rowBytes = n * 4;
  for (let sy = 0; sy < n; sy += 1) {
    let p = sy * n;
    const dstRow = (ty + sy) * spec.width + tx;
    baseRgba.set(rgba.subarray(p * 4, p * 4 + rowBytes), dstRow * 4);
    let dst = dstRow;
    let p3 = p * 3;
    for (let sx = 0; sx < n; sx += 1, p += 1, p3 += 3, dst += 1) {
      mr32[dst] =
        byte255(ao[p]!) |
        (rough255(roughness[p]!) << 8) |
        mShift |
        (byte255(height[p]! * heightScale) << 24);
      norm32[dst] =
        packUnit(normals[p3]!) |
        (packUnit(normals[p3 + 1]!) << 8) |
        (packUnit(normals[p3 + 2]!) << 16) |
        (byte255(basinPotential[p]!) << 24);
    }
  }
};

const writeSlotDirect = (
  spec: TerrainAtlasSpec,
  slotIdx: number,
  source: AtlasSource,
  props: { readonly roughness?: number; readonly metallic?: number },
  baseRgba: Uint8Array,
  mrRgba: Uint8Array,
  normRgba: Uint8Array,
): void => {
  const { surface, heightScale, normals } = source;
  const { size: n, rgba, ao, basinPotential, roughness, height } = surface;
  const tx = (slotIdx % spec.cols) * spec.slotPx;
  const ty = Math.floor(slotIdx / spec.cols) * spec.slotPx;
  const roughByte = props.roughness === undefined ? -1 : rough255(props.roughness);
  const metallicByte = props.metallic === undefined ? source.metallicByte : byte255(props.metallic);
  const metallicBytes = props.metallic === undefined ? source.metallicBytes : undefined;
  if (IS_LITTLE_ENDIAN && roughByte < 0 && !metallicBytes && basinPotential) {
    writeSlotDirectPacked(spec, tx, ty, source, metallicByte, baseRgba, mrRgba, normRgba);
    return;
  }
  const rowBytes = n * 4;
  for (let sy = 0; sy < n; sy += 1) {
    let p = sy * n;
    const dstRow = ((ty + sy) * spec.width + tx) * 4;
    baseRgba.set(rgba.subarray(p * 4, p * 4 + rowBytes), dstRow);
    let dst = dstRow;
    let p3 = p * 3;
    for (let sx = 0; sx < n; sx += 1, p += 1, p3 += 3, dst += 4) {
      mrRgba[dst] = byte255(ao[p]!);
      mrRgba[dst + 1] = roughByte >= 0 ? roughByte : rough255(roughness[p]!);
      mrRgba[dst + 2] = metallicBytes ? metallicBytes[p]! : metallicByte;
      mrRgba[dst + 3] = byte255(height[p]! * heightScale);
      normRgba[dst] = packUnit(normals[p3]!);
      normRgba[dst + 1] = packUnit(normals[p3 + 1]!);
      normRgba[dst + 2] = packUnit(normals[p3 + 2]!);
      normRgba[dst + 3] = basinPotential ? byte255(basinPotential[p]!) : 0;
    }
  }
};

const writeSlotMapped = (
  spec: TerrainAtlasSpec,
  slotIdx: number,
  source: AtlasSource,
  xMap: Int32Array,
  props: { readonly roughness?: number; readonly metallic?: number },
  baseRgba: Uint8Array,
  mrRgba: Uint8Array,
  normRgba: Uint8Array,
): void => {
  const { surface, heightScale, normals } = source;
  const { size: n, rgba, ao, basinPotential, roughness, height } = surface;
  const tx = (slotIdx % spec.cols) * spec.slotPx;
  const ty = Math.floor(slotIdx / spec.cols) * spec.slotPx;
  const roughByte =
    props.roughness === undefined
      ? undefined
      : Math.round(Math.max(0.04, Math.min(1, props.roughness)) * 255);
  const metallicByte =
    props.metallic === undefined ? source.metallicByte : Math.round(clamp01(props.metallic) * 255);
  const metallicBytes = props.metallic === undefined ? source.metallicBytes : undefined;
  for (let sy = 0; sy < spec.slotPx; sy += 1) {
    const rowSrc = wrapIndex(Math.floor(((sy - spec.gutterPx) * n) / spec.tilePx), n) * n;
    let dst = ((ty + sy) * spec.width + tx) * 4;
    for (let sx = 0; sx < spec.slotPx; sx += 1, dst += 4) {
      const p = rowSrc + xMap[sx]!;
      const src4 = p * 4;
      const p3 = p * 3;
      baseRgba[dst] = rgba[src4]!;
      baseRgba[dst + 1] = rgba[src4 + 1]!;
      baseRgba[dst + 2] = rgba[src4 + 2]!;
      baseRgba[dst + 3] = rgba[src4 + 3]!;
      mrRgba[dst] = Math.round(clamp01(ao[p]!) * 255);
      mrRgba[dst + 1] = roughByte ?? Math.round(Math.max(0.04, Math.min(1, roughness[p]!)) * 255);
      mrRgba[dst + 2] = metallicBytes ? metallicBytes[p]! : metallicByte;
      mrRgba[dst + 3] = Math.round(clamp01(height[p]! * heightScale) * 255);
      normRgba[dst] = packUnit(normals[p3]!);
      normRgba[dst + 1] = packUnit(normals[p3 + 1]!);
      normRgba[dst + 2] = packUnit(normals[p3 + 2]!);
      normRgba[dst + 3] = basinPotential ? Math.round(clamp01(basinPotential[p]!) * 255) : 0;
    }
  }
};

const tileKeyOf = (
  record: WorldSurface,
  desc: ReturnType<typeof resolveSurfaceDescriptor>,
  tilePx: number,
): string => {
  const { recipe, value, pbrMaps } = record;
  const mapSig = pbrMaps
    ? `maps\u0000${JSON.stringify([pbrMaps.digests.albedo, pbrMaps.digests.normal, pbrMaps.digests.height, pbrMaps.digests.orm])}`
    : `proc\u0000${value.material === undefined ? '' : `mat:${value.material}`}`;
  const capTag = isMasonryCapTile(record.id) ? 'cap' : 'wall';
  return `${recipe.file}#${baseTileId(recipe.id)}\u0000${capTag}\u0000${desc.reliefDepthM}\u0000${desc.legacyHeightScale}\u0000${tilePx}\u0000${mapSig}`;
};

const getOrBuildXMap = (
  xMaps: Map<number, Int32Array>,
  spec: TerrainAtlasSpec,
  n: number,
): Int32Array => {
  let xMap = xMaps.get(n);
  if (!xMap) {
    xMap = new Int32Array(spec.slotPx);
    for (let sx = 0; sx < spec.slotPx; sx += 1) {
      xMap[sx] = wrapIndex(Math.floor(((sx - spec.gutterPx) * n) / spec.tilePx), n);
    }
    xMaps.set(n, xMap);
  }
  return xMap;
};

const releaseAtlasSource = (
  remaining: Map<string, number>,
  sources: Map<string, AtlasSource>,
  tile: string,
): void => {
  const left = (remaining.get(tile) ?? 1) - 1;
  if (left <= 0) {
    remaining.delete(tile);
    sources.delete(tile);
  } else {
    remaining.set(tile, left);
  }
};

const rasterAtlas = (
  records: readonly WorldSurface[],
  settings: AshfoxSettingsOverride | undefined,
  gutterPx: number,
  maxTilePx: number,
) => {
  const { blocks } = resolveSettings(settings);
  const tilePx = assertSurfaceTilePx(maxTilePx);
  const spec = terrainAtlasSpec(tilePx, records.length, gutterPx);
  const normalStrength = blocks.normalStrength / DEFAULT_ASHFOX_SETTINGS.blocks.normalStrength;
  const descs = records.map(resolveSurfaceDescriptor);
  // Built surfaces keep the pack's texel size (never finer than the slot), like their structures.
  const sizes = records.map(({ recipe, value }) =>
    assertSurfaceTilePx(value.flags.architecture ? Math.min(recipe.value.size, tilePx) : tilePx),
  );
  const keys = records.map((record, i) => tileKeyOf(record, descs[i]!, sizes[i]!));
  const remaining = new Map<string, number>();
  for (const key of keys) remaining.set(key, (remaining.get(key) ?? 0) + 1);
  const sources = new Map<string, AtlasSource>();
  const singleSurface = new Map<string, TileSurface>();
  const xMaps = new Map<number, Int32Array>();
  const byteLen = spec.width * spec.height * 4;
  const baseRgba = new Uint8Array(byteLen);
  const mrRgba = new Uint8Array(byteLen);
  const normRgba = new Uint8Array(byteLen);
  records.forEach((record, i) => {
    const { recipe } = record;
    const desc = descs[i]!;
    const tile = keys[i]!;
    let source = sources.get(tile);
    if (!source) {
      const surface = resolveSurfaceTile(
        record,
        sizes[i]!,
        blocks,
        desc,
        isMasonryCapTile(record.id),
      );
      singleSurface.set(tile, surface);
      const normals = tileSurfaceNormals(tile, singleSurface, normalStrength);
      singleSurface.clear();
      source = {
        surface,
        heightScale: desc.reliefDepthM ? 1 / desc.reliefDepthM : 0,
        metallicByte: Math.round(clamp01(recipe.value.metallic) * 255),
        metallicBytes: surface.metallicMap,
        normals,
      };
      if ((remaining.get(tile) ?? 0) > 1) sources.set(tile, source);
    }
    const n = source.surface.size;
    if (spec.gutterPx === 0 && n === spec.tilePx) {
      writeSlotDirect(spec, i, source, record.value, baseRgba, mrRgba, normRgba);
    } else {
      const xMap = getOrBuildXMap(xMaps, spec, n);
      writeSlotMapped(spec, i, source, xMap, record.value, baseRgba, mrRgba, normRgba);
    }
    releaseAtlasSource(remaining, sources, tile);
  });
  sources.clear();
  xMaps.clear();
  return { spec, base: baseRgba, mr: mrRgba, normal: normRgba };
};

const packAtlasWithGutter = (
  records: readonly WorldSurface[],
  settings: AshfoxSettingsOverride | undefined,
  gutterPx: number,
  tilePx: number = MAX_SURFACE_TILE_PX,
): TerrainPbrAtlas => {
  const sheets = rasterAtlas(records, settings, gutterPx, tilePx);
  const { width, height } = sheets.spec;
  // Each sheet is let go once it is encoded: all three of a large atlas do not fit beside a PNG.
  const encode = (slot: 'base' | 'mr' | 'normal'): WorldAtlasPng => {
    const bytes = encodeTerrainAtlasPng(width, height, sheets[slot]);
    sheets[slot] = new Uint8Array(0);
    return { bytes, ownership: 'disposable' };
  };
  return {
    baseColorPng: encode('base'),
    metallicRoughnessPng: encode('mr'),
    normalPng: encode('normal'),
  };
};

/** The texels of the atlas without a gutter, cell `i` of its grid holding record `i`. */
export const rasterSurfaceAtlas = (
  records: readonly WorldSurface[],
  settings?: AshfoxSettingsOverride,
) => rasterAtlas(records, settings, 0, MAX_SURFACE_TILE_PX);

export const packSurfaceAtlas = (
  records: readonly WorldSurface[],
  settings?: AshfoxSettingsOverride,
  tilePx?: number,
): TerrainPbrAtlas => packAtlasWithGutter(records, settings, 0, tilePx);

/** Packs both procedural and PBR-map surfaces into a mip-safe periodic-guttered 2D atlas. */
export const packGutteredSurfaceAtlas = (
  records: readonly WorldSurface[],
  settings?: AshfoxSettingsOverride,
  gutterPx = 4,
  tilePx?: number,
): TerrainPbrAtlas => packAtlasWithGutter(records, settings, gutterPx, tilePx);
