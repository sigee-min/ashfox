import { clamp01 } from '@ashfox/internal-contracts';
import type { WorldSurface } from '../../../../compiler/surface/surfaces';
import {
  DEFAULT_ASHFOX_SETTINGS,
  resolveSettings,
  type AshfoxSettingsOverride,
} from '../../../../settings';
import { bakeSurfaceTexture } from '../../../../textures/surface/kernel';
import {
  resolveTileTexel,
  tileSurfaceNormals,
  type TileSurface,
} from '../../../../textures/surface/normals';
import { encodeAtlasPng } from '../material/atlasPack';
import { terrainAtlasSpec, type TerrainAtlasSpec } from './worldAtlasSpec';

/** Ownership of atlas PNG backing bytes after one world bundle build. */
export interface WorldAtlasPng {
  readonly bytes: Uint8Array;
  readonly ownership: 'retained' | 'disposable';
}

export interface TerrainPbrAtlas {
  readonly baseColorPng: WorldAtlasPng;
  /** ORMH texture packing: R = AO, G = Roughness, B = Metallic, A = Height (for POM). */
  readonly metallicRoughnessPng: WorldAtlasPng;
  readonly normalPng: WorldAtlasPng;
}

interface AtlasSource {
  readonly tile: string;
  readonly surface: TileSurface;
  readonly heightScale: number;
  readonly metallicByte: number;
  readonly normals: Float32Array;
}

const packUnit = (v: number): number => Math.round((v * 0.5 + 0.5) * 255);

const writeSlot = (
  spec: TerrainAtlasSpec,
  slotIdx: number,
  source: AtlasSource,
  props: { readonly roughness?: number; readonly metallic?: number; readonly height?: number },
  baseRgba: Uint8Array,
  mrRgba: Uint8Array,
  normRgba: Uint8Array,
): void => {
  const { tile, surface } = source;
  const { size: n, rgba, ao, roughness, height } = surface;
  const tx = (slotIdx % spec.cols) * spec.slotPx;
  const ty = Math.floor(slotIdx / spec.cols) * spec.slotPx;
  const strength = props.height ?? 1;
  const metallicByte =
    props.metallic === undefined ? source.metallicByte : Math.round(props.metallic * 255);
  for (let sy = 0; sy < spec.slotPx; sy += 1) {
    const py = Math.floor(((sy - spec.gutterPx) * n) / spec.tilePx);
    const rowDst = ((ty + sy) * spec.width + tx) * 4;
    for (let sx = 0; sx < spec.slotPx; sx += 1) {
      const [, lx, ly] = resolveTileTexel(
        tile,
        Math.floor(((sx - spec.gutterPx) * n) / spec.tilePx),
        py,
        n,
      );
      const p = ly * n + lx;
      const dst = rowDst + sx * 4;
      const src4 = p * 4;
      baseRgba[dst] = rgba[src4]!;
      baseRgba[dst + 1] = rgba[src4 + 1]!;
      baseRgba[dst + 2] = rgba[src4 + 2]!;
      baseRgba[dst + 3] = rgba[src4 + 3]!;
      mrRgba[dst] = Math.round(clamp01(ao[p]!) * 255);
      mrRgba[dst + 1] = Math.round(
        Math.max(0.04, Math.min(1, props.roughness ?? roughness[p]!)) * 255,
      );
      mrRgba[dst + 2] = metallicByte;
      mrRgba[dst + 3] = Math.round(clamp01(height[p]! * source.heightScale * strength) * 255);
      const x = source.normals[p * 3]! * strength;
      const y = source.normals[p * 3 + 1]! * strength;
      const z = source.normals[p * 3 + 2]!;
      const len = strength === 1 ? 1 : Math.hypot(x, y, z);
      normRgba[dst] = packUnit(x / len);
      normRgba[dst + 1] = packUnit(y / len);
      normRgba[dst + 2] = packUnit(z / len);
      normRgba[dst + 3] = 255;
    }
  }
};

export const packSurfaceAtlas = (
  records: readonly WorldSurface[],
  settings?: AshfoxSettingsOverride,
): TerrainPbrAtlas => {
  const { blocks } = resolveSettings(settings);
  const spec = terrainAtlasSpec(blocks.tilePx, records.length);
  const normalStrength = blocks.normalStrength / DEFAULT_ASHFOX_SETTINGS.blocks.normalStrength;
  const surfaces = new Map<string, TileSurface>();
  const sources = new Map<string, AtlasSource>();
  const byteLen = spec.width * spec.height * 4;
  const baseRgba = new Uint8Array(byteLen);
  const mrRgba = new Uint8Array(byteLen);
  const normRgba = new Uint8Array(byteLen);
  records.forEach(({ recipe, value }, i) => {
    const tile = `${recipe.file}#${recipe.id}`;
    let source = sources.get(tile);
    if (!source) {
      const surface = bakeSurfaceTexture(recipe.value, blocks.tilePx, blocks);
      surfaces.set(tile, surface);
      source = {
        tile,
        surface,
        heightScale: 1 / recipe.value.relief,
        metallicByte: Math.round(clamp01(recipe.value.metallic) * 255),
        normals: tileSurfaceNormals(tile, surfaces, normalStrength),
      };
      sources.set(tile, source);
    }
    writeSlot(spec, i, source, value, baseRgba, mrRgba, normRgba);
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
