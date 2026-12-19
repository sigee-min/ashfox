import { clamp01 } from '@ashfox/internal-contracts';
import type { WorldSurface } from '../../../../compiler/surface/surfaces';
import { resolveSurfaceDescriptor } from '../../../../compiler/surface/layer';
import { sha256Utf8ChunksDigest } from '../../../../provenance/digest';
import {
  DEFAULT_ASHFOX_SETTINGS,
  resolveSettings,
  type AshfoxSettingsOverride,
} from '../../../../settings';
import { bakeSurfaceTexture } from '../../../../textures/surface/kernel';
import { tileSurfaceNormals, type TileSurface } from '../../../../textures/surface/normals';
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
    props.metallic === undefined ? source.metallicByte : Math.round(props.metallic * 255);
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
      mrRgba[dst + 2] = metallicByte;
      mrRgba[dst + 3] = Math.round(clamp01(height[p]! * heightScale) * 255);
      normRgba[dst] = packUnit(normals[p3]!);
      normRgba[dst + 1] = packUnit(normals[p3 + 1]!);
      normRgba[dst + 2] = packUnit(normals[p3 + 2]!);
      normRgba[dst + 3] = basinPotential ? Math.round(clamp01(basinPotential[p]!) * 255) : 0;
    }
  }
};

interface CachedAtlas {
  readonly key: string;
  readonly baseColor: Uint8Array;
  readonly metallicRoughness: Uint8Array;
  readonly normal: Uint8Array;
}

// Single-slot deterministic memo so consecutive identical bakes avoid redundant work
// without retaining multiple full-resolution atlases in memory.
let lastAtlas: CachedAtlas | undefined;

const atlasMemoKey = (
  records: readonly WorldSurface[],
  descs: readonly ReturnType<typeof resolveSurfaceDescriptor>[],
  tilePx: number,
  normalStrength: number,
  blocks: {
    readonly noiseStrength: number;
    readonly groundContrastMax: number;
    readonly maxColors: number;
  },
): string => {
  function* chunks(): IterableIterator<string> {
    yield `${tilePx}|${normalStrength}|${blocks.noiseStrength}|${blocks.groundContrastMax}|${blocks.maxColors}|${records.length}\n`;
    for (let i = 0; i < records.length; i += 1) {
      const r = records[i]!;
      const d = descs[i]!;
      yield `${r.recipe.file}#${r.recipe.id}\0${d.reliefDepthM}\0${d.legacyHeightScale}\0${r.value.roughness ?? ''}\0${r.value.metallic ?? ''}\0`;
      yield JSON.stringify(r.recipe.value);
      yield '\n';
    }
  }
  return sha256Utf8ChunksDigest(chunks());
};

export const packSurfaceAtlas = (
  records: readonly WorldSurface[],
  settings?: AshfoxSettingsOverride,
): TerrainPbrAtlas => {
  const { blocks, world } = resolveSettings(settings);
  const tilePx = world.terrainTilePx;
  const normalStrength = blocks.normalStrength / DEFAULT_ASHFOX_SETTINGS.blocks.normalStrength;
  const descs = records.map(resolveSurfaceDescriptor);
  const key = atlasMemoKey(records, descs, tilePx, normalStrength, blocks);
  if (lastAtlas && lastAtlas.key === key) {
    return {
      baseColorPng: { bytes: lastAtlas.baseColor.slice(), ownership: 'disposable' },
      metallicRoughnessPng: {
        bytes: lastAtlas.metallicRoughness.slice(),
        ownership: 'disposable',
      },
      normalPng: { bytes: lastAtlas.normal.slice(), ownership: 'disposable' },
    };
  }
  const spec = terrainAtlasSpec(tilePx, records.length);
  const surfaces = new Map<string, TileSurface>();
  const sources = new Map<string, AtlasSource>();
  const xMaps = new Map<number, Int32Array>();
  const byteLen = spec.width * spec.height * 4;
  const baseRgba = new Uint8Array(byteLen);
  const mrRgba = new Uint8Array(byteLen);
  const normRgba = new Uint8Array(byteLen);
  records.forEach((record, i) => {
    const { recipe, value } = record;
    const isLeaf = 'shape' in recipe.value;
    const desc = descs[i]!;
    const bakeScale = isLeaf
      ? 1
      : (desc.reliefDepthM * desc.legacyHeightScale) / recipe.value.relief;
    const tile = `${recipe.file}#${recipe.id}\u0000${desc.reliefDepthM}\u0000${desc.legacyHeightScale}`;
    let source = sources.get(tile);
    if (!source) {
      const surface = bakeSurfaceTexture(recipe.value, tilePx, blocks, bakeScale);
      surfaces.set(tile, surface);
      source = {
        surface,
        heightScale: 1 / desc.reliefDepthM,
        metallicByte: Math.round(clamp01(recipe.value.metallic) * 255),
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
  const baseColor = encodeAtlasPng(spec.width, spec.height, baseRgba);
  const metallicRoughness = encodeAtlasPng(spec.width, spec.height, mrRgba);
  const normal = encodeAtlasPng(spec.width, spec.height, normRgba);
  lastAtlas = { key, baseColor, metallicRoughness, normal };
  return {
    baseColorPng: { bytes: baseColor.slice(), ownership: 'disposable' },
    metallicRoughnessPng: { bytes: metallicRoughness.slice(), ownership: 'disposable' },
    normalPng: { bytes: normal.slice(), ownership: 'disposable' },
  };
};
