import { clamp01 } from '@ashfox/internal-contracts';
import { SRGB_BYTE_TO_LINEAR, linearChannelToSrgb } from '../../../../textures/colorSpace';
import { encodeCanonicalPng } from '../../../../textures/textureRecipe/png';
import { createCanonicalTextureRaster } from '../../../../textures/textureRecipe/raster';
import { resolveTileTexel, tileSurfaceNormals, type TileSurface } from './worldAtlasPbr';
import type { TerrainAtlasSpec } from './worldAtlasSpec';
import type { WorldAtlasPng } from './atlasPng';

export type AtlasRgb = readonly [number, number, number];

export interface AtlasSlotSpec<Tile extends string = string> {
  readonly albedo: number;
  readonly tile: Tile;
  readonly reliefDepthM: number;
}

export interface TerrainPbrAtlas {
  readonly baseColorPng: WorldAtlasPng;
  /** ORMH texture packing: R = AO, G = Roughness, B = Metallic, A = Height (for POM). */
  readonly metallicRoughnessPng: WorldAtlasPng;
  readonly normalPng: WorldAtlasPng;
}

export interface TerrainAtlasRaw {
  readonly baseRgba: Uint8Array;
  readonly mrRgba: Uint8Array;
  readonly normRgba: Uint8Array;
  /** Per slot: mean albedo, averaged in linear light and encoded back to sRGB bytes. */
  readonly albedoSrgb: readonly AtlasRgb[];
}

interface AtlasSource {
  readonly size: number;
  readonly rgba: Uint8Array;
  readonly height: Float32Array;
  readonly heightScale: number;
  readonly ao: ArrayLike<number>;
  readonly roughness: Float32Array;
  readonly metallicByte: number;
  readonly normals: Float32Array;
}

// Procedural and architectural surfaces have different object shapes. On Linux x64,
// repeated bakes have used another tile's relief scale after optimizer warm-up.
// Resolve the canonical slot depth and source channels once into a single atlas shape.
const createAtlasSource = (
  slot: AtlasSlotSpec,
  surfaces: ReadonlyMap<string, TileSurface>,
  metallic: number,
  normalStrength: number,
): AtlasSource => {
  const { size, rgba, height, ao, roughness } = surfaces.get(slot.tile)!;
  return {
    size,
    rgba,
    height,
    heightScale: 1 / slot.reliefDepthM,
    ao,
    roughness,
    metallicByte: Math.round(clamp01(metallic) * 255),
    normals: tileSurfaceNormals(slot.tile, surfaces, normalStrength),
  };
};

type AtlasPixels = Omit<TerrainAtlasRaw, 'albedoSrgb'>;

const packUnit = (v: number): number => Math.round((v * 0.5 + 0.5) * 255);

const linearToSrgbByte = (c: number): number => Math.round(linearChannelToSrgb(c) * 255);

const buildTintByteLut = (tint: number): Uint8Array =>
  Uint8Array.from({ length: 256 }, (_, c) => linearToSrgbByte(SRGB_BYTE_TO_LINEAR[c]! * tint));

// Copies one source texel (linear-tinted albedo, ORM [AO, roughness, metallic], normal, height) to atlas offset `dst`.
const writeAtlasTexel = (
  raw: AtlasPixels,
  dst: number,
  source: AtlasSource,
  heightScale: number,
  p: number,
  tintBytes: readonly [Uint8Array, Uint8Array, Uint8Array],
): void => {
  const r = source.rgba[p * 4]!;
  const g = source.rgba[p * 4 + 1]!;
  const b = source.rgba[p * 4 + 2]!;
  raw.baseRgba[dst] = tintBytes[0][r]!;
  raw.baseRgba[dst + 1] = tintBytes[1][g]!;
  raw.baseRgba[dst + 2] = tintBytes[2][b]!;
  raw.baseRgba[dst + 3] = source.rgba[p * 4 + 3]!;
  raw.mrRgba[dst] = Math.round(clamp01(source.ao[p]!) * 255);
  raw.mrRgba[dst + 1] = Math.round(Math.max(0.04, Math.min(1, source.roughness[p]!)) * 255);
  raw.mrRgba[dst + 2] = source.metallicByte;
  raw.mrRgba[dst + 3] = Math.round(clamp01(source.height[p]! * heightScale) * 255);
  raw.normRgba[dst] = packUnit(source.normals[p * 3]!);
  raw.normRgba[dst + 1] = packUnit(source.normals[p * 3 + 1]!);
  raw.normRgba[dst + 2] = packUnit(source.normals[p * 3 + 2]!);
  raw.normRgba[dst + 3] = 255;
};

const isSlotInterior = (spec: TerrainAtlasSpec, sx: number, sy: number): boolean =>
  sx >= spec.gutterPx &&
  sy >= spec.gutterPx &&
  sx < spec.gutterPx + spec.tilePx &&
  sy < spec.gutterPx + spec.tilePx;

// Writes one packed atlas tile with its optional albedo tint.
const writeTileSlot = (
  spec: TerrainAtlasSpec,
  slotIdx: number,
  entry: AtlasSlotSpec,
  tint: AtlasRgb,
  sources: ReadonlyMap<string, AtlasSource>,
  raw: AtlasPixels,
): AtlasRgb => {
  const { tile } = entry;
  // Height is encoded relative to the destination slot's POM depth, even when a
  // boundary texel resolves to a neighbouring source tile.
  const { size: n, heightScale } = sources.get(tile)!;
  const tx = (slotIdx % spec.cols) * spec.slotPx;
  const ty = Math.floor(slotIdx / spec.cols) * spec.slotPx;
  const tintBytes: readonly [Uint8Array, Uint8Array, Uint8Array] = [
    buildTintByteLut(tint[0]),
    buildTintByteLut(tint[1]),
    buildTintByteLut(tint[2]),
  ];
  let sum0 = 0;
  let sum1 = 0;
  let sum2 = 0;
  for (let sy = 0; sy < spec.slotPx; sy += 1) {
    const py = Math.floor(((sy - spec.gutterPx) * n) / spec.tilePx);
    const rowDst = ((ty + sy) * spec.width + tx) * 4;
    for (let sx = 0; sx < spec.slotPx; sx += 1) {
      const px = Math.floor(((sx - spec.gutterPx) * n) / spec.tilePx);
      const [t, lx, ly] = resolveTileTexel(tile, px, py, n);
      const source = sources.get(t)!;
      const p = ly * source.size + lx;
      writeAtlasTexel(raw, rowDst + sx * 4, source, heightScale, p, tintBytes);
      if (!isSlotInterior(spec, sx, sy)) continue;
      sum0 += SRGB_BYTE_TO_LINEAR[source.rgba[p * 4]!]! * tint[0];
      sum1 += SRGB_BYTE_TO_LINEAR[source.rgba[p * 4 + 1]!]! * tint[1];
      sum2 += SRGB_BYTE_TO_LINEAR[source.rgba[p * 4 + 2]!]! * tint[2];
    }
  }
  const area = spec.tilePx * spec.tilePx;
  return [
    linearToSrgbByte(sum0 / area),
    linearToSrgbByte(sum1 / area),
    linearToSrgbByte(sum2 / area),
  ];
};

/** Renders raw RGBA baseColor, ORM (AO/roughness/metallic), normal, and POM height sheets for `spec`. */
export const renderTerrainAtlasRaw = (
  spec: TerrainAtlasSpec,
  slots: readonly AtlasSlotSpec[],
  tints: readonly AtlasRgb[],
  surfaces: ReadonlyMap<string, TileSurface>,
  metallic: ReadonlyMap<string, number>,
  normalStrength: number,
): TerrainAtlasRaw => {
  const byteLen = spec.width * spec.height * 4;
  const raw = {
    baseRgba: new Uint8Array(byteLen),
    mrRgba: new Uint8Array(byteLen),
    normRgba: new Uint8Array(byteLen),
  };
  const sources = new Map<string, AtlasSource>();
  for (const slot of slots) {
    if (sources.has(slot.tile)) continue;
    sources.set(
      slot.tile,
      createAtlasSource(slot, surfaces, metallic.get(slot.tile)!, normalStrength),
    );
  }
  const albedoSrgb = slots.map((entry, i) =>
    writeTileSlot(spec, i, entry, tints[entry.albedo]!, sources, raw),
  );
  return { ...raw, albedoSrgb };
};

/** Encodes raw atlas RGBA sheets into canonical PNG bytes. */
export const encodeTerrainAtlasPngs = (
  spec: TerrainAtlasSpec,
  raw: Pick<TerrainAtlasRaw, 'baseRgba' | 'mrRgba' | 'normRgba'>,
  ownership: WorldAtlasPng['ownership'],
): TerrainPbrAtlas => {
  const encode = (rgba: Uint8Array): WorldAtlasPng => ({
    bytes: encodeCanonicalPng(createCanonicalTextureRaster(spec.width, spec.height, rgba)),
    ownership,
  });
  return {
    baseColorPng: encode(raw.baseRgba),
    metallicRoughnessPng: encode(raw.mrRgba),
    normalPng: encode(raw.normRgba),
  };
};

const TWO_PI = Math.PI * 2;

/** Adds periodic vertical mineral weathering streaks continuous across multi-tile rock families. */
export const applyCliffWeatheringStreaks = (
  surface: TileSurface & { readonly metallic: number },
  familyIndex = 0,
  familyCount = 1,
): TileSurface & { readonly metallic: number } => {
  const n = surface.size;
  const rgba = Uint8Array.from(surface.rgba);
  const ao = Float32Array.from(surface.ao);
  const roughness = Float32Array.from(surface.roughness);
  const totalWidth = Math.max(1, familyCount) * n;
  for (let y = 0; y < n; y += 1) {
    const vFade = 0.8 + 0.2 * Math.cos((y / n) * TWO_PI);
    for (let x = 0; x < n; x += 1) {
      const u = ((x + familyIndex * n) / totalWidth) * TWO_PI;
      const colWave =
        0.5 * Math.sin(u * 3 + 0.4) + 0.35 * Math.cos(u * 7 - 1.1) + 0.15 * Math.sin(u * 13);
      const streak = clamp01(0.5 + 0.5 * colWave) * vFade;
      const shade = 0.94 + 0.1 * (1 - streak);
      const idx = y * n + x;
      rgba[idx * 4] = Math.max(0, Math.min(255, Math.round(rgba[idx * 4]! * shade)));
      rgba[idx * 4 + 1] = Math.max(0, Math.min(255, Math.round(rgba[idx * 4 + 1]! * shade)));
      rgba[idx * 4 + 2] = Math.max(
        0,
        Math.min(255, Math.round(rgba[idx * 4 + 2]! * (shade * 0.99))),
      );
      ao[idx] = clamp01(ao[idx]! * (0.88 + 0.12 * (1 - streak)));
      roughness[idx] = Math.max(0.35, Math.min(0.98, roughness[idx]! + (streak - 0.5) * 0.08));
    }
  }
  return { ...surface, rgba, ao, roughness };
};
