import { clamp01 } from '@ashfox/internal-contracts';
import type { WorldSurface } from '../../../../compiler/surface/surfaces';
import { resolveSurfaceDescriptor } from '../../../../compiler/surface/layer';
import {
  DEFAULT_ASHFOX_SETTINGS,
  resolveSettings,
  type AshfoxSettingsOverride,
} from '../../../../settings';
import {
  assertSurfaceTilePx,
  bakePbrSurfaceTile,
  resolvePbrMapPack,
} from '../../../../textures/surface/pbrPack';
import { tileSurfaceNormals, type TileSurface } from '../../../../textures/surface/normals';
import type { Texture } from '../../../../textures/surface/surfaceField';
import { encodeAtlasPng } from '../material/atlasPack';
import { terrainAtlasSpec, type TerrainAtlasSpec } from './worldAtlasSpec';

/** Ownership of atlas PNG backing bytes after one world bundle build. */
export interface WorldAtlasPng {
  readonly bytes: Uint8Array;
  readonly ownership: 'retained' | 'disposable';
}

export interface TerrainPbrAtlas {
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

const writeSlot = (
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

const packAtlasWithGutter = (
  records: readonly WorldSurface[],
  settings: AshfoxSettingsOverride | undefined,
  gutterPx: number,
): TerrainPbrAtlas => {
  const { blocks, world } = resolveSettings(settings);
  const tilePx = assertSurfaceTilePx(world.terrainTilePx, 'world.terrainTilePx');
  const spec = terrainAtlasSpec(tilePx, records.length, gutterPx);
  const normalStrength = blocks.normalStrength / DEFAULT_ASHFOX_SETTINGS.blocks.normalStrength;
  const surfaces = new Map<string, TileSurface>();
  const sources = new Map<string, AtlasSource>();
  const xMaps = new Map<number, Int32Array>();
  const byteLen = spec.width * spec.height * 4;
  const baseRgba = new Uint8Array(byteLen);
  const mrRgba = new Uint8Array(byteLen);
  const normRgba = new Uint8Array(byteLen);
  records.forEach((record, i) => {
    const { recipe, value, pbrMaps } = record;
    const isLeaf = 'shape' in recipe.value;
    const desc = resolveSurfaceDescriptor(record);
    const bakeScale = isLeaf
      ? 1
      : (desc.reliefDepthM * desc.legacyHeightScale) / recipe.value.relief;
    const mapSig = pbrMaps
      ? `${pbrMaps.digests.albedo}:${pbrMaps.digests.normal}:${pbrMaps.digests.height}:${pbrMaps.digests.orm}`
      : 'proc';
    const tile = `${recipe.file}#${recipe.id}\u0000${desc.reliefDepthM}\u0000${desc.legacyHeightScale}\u0000${tilePx}\u0000${mapSig}`;
    let source = sources.get(tile);
    if (!source) {
      const surface = pbrMaps
        ? resolvePbrMapPack(pbrMaps.bytes, tilePx, desc.reliefDepthM, desc.legacyHeightScale)
        : bakePbrSurfaceTile(recipe.value as Texture, tilePx, blocks, bakeScale);
      surfaces.set(tile, surface);
      source = {
        surface,
        heightScale: 1 / desc.reliefDepthM,
        metallicByte: Math.round(clamp01(recipe.value.metallic) * 255),
        metallicBytes: surface.metallicMap,
        normals: tileSurfaceNormals(tile, surfaces, normalStrength),
      };
      sources.set(tile, source);
    }
    const n = source.surface.size;
    let xMap = xMaps.get(n);
    if (!xMap) {
      xMap = new Int32Array(spec.slotPx);
      for (let sx = 0; sx < spec.slotPx; sx += 1) {
        xMap[sx] = wrapIndex(Math.floor(((sx - spec.gutterPx) * n) / spec.tilePx), n);
      }
      xMaps.set(n, xMap);
    }
    writeSlot(spec, i, source, xMap, value, baseRgba, mrRgba, normRgba);
  });
  const encode = (rgba: Uint8Array): WorldAtlasPng => ({
    bytes: encodeAtlasPng(spec.width, spec.height, rgba),
    ownership: 'disposable',
  });
  return {
    baseColorPng: encode(baseRgba),
    metallicRoughnessPng: encode(mrRgba),
    normalPng: encode(normRgba),
  };
};

export const packSurfaceAtlas = (
  records: readonly WorldSurface[],
  settings?: AshfoxSettingsOverride,
): TerrainPbrAtlas => packAtlasWithGutter(records, settings, 0);

/** Packs both procedural and PBR-map surfaces into a mip-safe periodic-guttered 2D atlas. */
export const packGutteredSurfaceAtlas = (
  records: readonly WorldSurface[],
  settings?: AshfoxSettingsOverride,
  gutterPx = 4,
): TerrainPbrAtlas => packAtlasWithGutter(records, settings, gutterPx);
