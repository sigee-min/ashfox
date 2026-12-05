import { clamp01 } from '@ashfox/internal-contracts';
import { linearChannelToSrgb, srgbChannelToLinear } from '../../../../textures/colorSpace';
import { encodeCanonicalPng } from '../../../../textures/textureRecipe/png';
import { createCanonicalTextureRaster } from '../../../../textures/textureRecipe/raster';
import { resolveTileTexel, tileSurfaceNormals, type TileSurface } from './worldAtlasPbr';
import type { TerrainAtlasSpec } from './worldAtlasSpec';

export type AtlasRgb = readonly [number, number, number];

interface AtlasSlotSpec {
  readonly albedo: number;
  readonly tile: string;
  readonly phase: readonly [number, number];
}

export interface TerrainPbrAtlas {
  readonly baseColorPng: Uint8Array;
  readonly metallicRoughnessPng: Uint8Array;
  readonly normalPng: Uint8Array;
  readonly heightPng: Uint8Array;
}

export interface TerrainAtlasRaw {
  readonly baseRgba: Uint8Array;
  readonly mrRgba: Uint8Array;
  readonly normRgba: Uint8Array;
  readonly heightRgba: Uint8Array;
  /** Per slot: mean albedo, averaged in linear light and encoded back to sRGB bytes. */
  readonly albedoSrgb: readonly AtlasRgb[];
}

interface AtlasSource {
  readonly metallic: number;
  readonly normals: Float32Array;
}

type AtlasPixels = Omit<TerrainAtlasRaw, 'albedoSrgb'>;

const packUnit = (v: number): number => Math.round((v * 0.5 + 0.5) * 255);

export const srgbByteToLinear = (c: number): number => srgbChannelToLinear(c / 255);

/** Encodes a linear [0, 1] channel as an sRGB byte. */
export const linearToSrgbByte = (c: number): number => Math.round(linearChannelToSrgb(c) * 255);

// Copies one source texel (linear-tinted albedo, ORM [AO, roughness, metallic], normal, height) to atlas offset `dst`.
const writeAtlasTexel = (
  raw: AtlasPixels,
  dst: number,
  surface: TileSurface,
  source: AtlasSource,
  p: number,
  tint: AtlasRgb,
): AtlasRgb => {
  const l0 = srgbByteToLinear(surface.rgba[p * 4]!) * tint[0]!;
  const l1 = srgbByteToLinear(surface.rgba[p * 4 + 1]!) * tint[1]!;
  const l2 = srgbByteToLinear(surface.rgba[p * 4 + 2]!) * tint[2]!;
  raw.baseRgba[dst] = linearToSrgbByte(l0);
  raw.baseRgba[dst + 1] = linearToSrgbByte(l1);
  raw.baseRgba[dst + 2] = linearToSrgbByte(l2);
  raw.baseRgba[dst + 3] = 255;
  raw.mrRgba[dst] = Math.round(clamp01(surface.ao[p]!) * 255);
  raw.mrRgba[dst + 1] = Math.round(Math.max(0.04, Math.min(1, surface.roughness[p]!)) * 255);
  raw.mrRgba[dst + 2] = Math.round(clamp01(source.metallic) * 255);
  raw.mrRgba[dst + 3] = 255;
  for (let c = 0; c < 3; c += 1) raw.normRgba[dst + c] = packUnit(source.normals[p * 3 + c]!);
  raw.normRgba[dst + 3] = 255;
  const hByte = Math.round(clamp01(surface.height[p]!) * 255);
  raw.heightRgba[dst] = hByte;
  raw.heightRgba[dst + 1] = hByte;
  raw.heightRgba[dst + 2] = hByte;
  raw.heightRgba[dst + 3] = 255;
  return [l0, l1, l2];
};

const isSlotInterior = (spec: TerrainAtlasSpec, sx: number, sy: number): boolean =>
  sx >= spec.gutterPx &&
  sy >= spec.gutterPx &&
  sx < spec.gutterPx + spec.tilePx &&
  sy < spec.gutterPx + spec.tilePx;

// Writes one atlas slot (tile interior plus continuing half-tile gutter with optional phase/tint).
const writeTileSlot = (
  spec: TerrainAtlasSpec,
  slotIdx: number,
  entry: AtlasSlotSpec,
  tint: AtlasRgb,
  surfaces: ReadonlyMap<string, TileSurface>,
  sources: ReadonlyMap<string, AtlasSource>,
  raw: AtlasPixels,
): AtlasRgb => {
  const { tile } = entry;
  const n = surfaces.get(tile)!.size;
  const tx = (slotIdx % spec.cols) * spec.slotPx;
  const ty = Math.floor(slotIdx / spec.cols) * spec.slotPx;
  const pxOff = Math.round(entry.phase[0] * spec.tilePx);
  const pyOff = Math.round(entry.phase[1] * spec.tilePx);
  const sum = [0, 0, 0];
  for (let sy = 0; sy < spec.slotPx; sy += 1) {
    for (let sx = 0; sx < spec.slotPx; sx += 1) {
      const px = Math.floor(((sx - spec.gutterPx + pxOff) * n) / spec.tilePx);
      const py = Math.floor(((sy - spec.gutterPx + pyOff) * n) / spec.tilePx);
      const [t, lx, ly] = resolveTileTexel(tile, px, py, n);
      const surface = surfaces.get(t)!;
      const dst = ((ty + sy) * spec.width + (tx + sx)) * 4;
      const lin = writeAtlasTexel(raw, dst, surface, sources.get(t)!, ly * surface.size + lx, tint);
      if (!isSlotInterior(spec, sx, sy)) continue;
      for (let c = 0; c < 3; c += 1) sum[c] = sum[c]! + lin[c]!;
    }
  }
  const area = spec.tilePx * spec.tilePx;
  return [
    linearToSrgbByte(sum[0]! / area),
    linearToSrgbByte(sum[1]! / area),
    linearToSrgbByte(sum[2]! / area),
  ];
};

/** Renders raw RGBA baseColor, ORM (AO/roughness/metallic), normal, and POM height sheets for `spec`. */
export const renderTerrainAtlasRaw = (
  spec: TerrainAtlasSpec,
  slots: readonly AtlasSlotSpec[],
  tints: readonly AtlasRgb[],
  tiles: readonly string[],
  surfaces: ReadonlyMap<string, TileSurface>,
  metallic: ReadonlyMap<string, number>,
  normalDepthM: number,
): TerrainAtlasRaw => {
  const byteLen = spec.width * spec.height * 4;
  const raw = {
    baseRgba: new Uint8Array(byteLen),
    mrRgba: new Uint8Array(byteLen),
    normRgba: new Uint8Array(byteLen),
    heightRgba: new Uint8Array(byteLen),
  };
  const sources = new Map<string, AtlasSource>();
  for (const tile of tiles) {
    sources.set(tile, {
      metallic: metallic.get(tile)!,
      normals: tileSurfaceNormals(tile, surfaces, normalDepthM),
    });
  }
  const albedoSrgb = slots.map((entry, i) =>
    writeTileSlot(spec, i, entry, tints[entry.albedo]!, surfaces, sources, raw),
  );
  return { ...raw, albedoSrgb };
};

/** Encodes raw atlas RGBA sheets into canonical PNG bytes. */
export const encodeTerrainAtlasPngs = (
  spec: TerrainAtlasSpec,
  raw: Pick<TerrainAtlasRaw, 'baseRgba' | 'mrRgba' | 'normRgba' | 'heightRgba'>,
): TerrainPbrAtlas => ({
  baseColorPng: encodeCanonicalPng(
    createCanonicalTextureRaster(spec.width, spec.height, raw.baseRgba),
  ),
  metallicRoughnessPng: encodeCanonicalPng(
    createCanonicalTextureRaster(spec.width, spec.height, raw.mrRgba),
  ),
  normalPng: encodeCanonicalPng(
    createCanonicalTextureRaster(spec.width, spec.height, raw.normRgba),
  ),
  heightPng: encodeCanonicalPng(
    createCanonicalTextureRaster(spec.width, spec.height, raw.heightRgba),
  ),
});
