import { DEFAULT_ASHFOX_SETTINGS, type AshfoxBlockSettings } from '../../../settings';
import { clampByte } from '../../../math/scalar';
import type { TexturePbrMaterial } from '../../../model/texture';
import { srgbLuma } from '../../../textures/color';
import {
  grainHeightOffset,
  patternHeightOffset,
  synthesizeNormalMapPngBase64,
  type NormalGrainKind,
  type NormalRegionBounds,
} from '../../../textures/normalMap';
import { encodeLinearRgbaPngBase64 } from '../../program/asset/texture/pbr';
import { tileSemantics, type StructureMaterialClass } from './tileSemantics';

interface TilePbrSpec {
  readonly materialClass: StructureMaterialClass;
  readonly roughness: number;
  readonly metallic: number;
  readonly roughnessVariation: number;
  readonly normalStrength: number;
}

const TILE_CLASS_DEFAULTS: Readonly<
  Record<StructureMaterialClass, Omit<TilePbrSpec, 'materialClass'>>
> = Object.freeze({
  metal: { roughness: 0.28, metallic: 0.88, roughnessVariation: 0.12, normalStrength: 0.3 },
  brushed_metal: { roughness: 0.24, metallic: 0.92, roughnessVariation: 0.1, normalStrength: 0.26 },
  anodized_metal: {
    roughness: 0.42,
    metallic: 0.82,
    roughnessVariation: 0.06,
    normalStrength: 0.14,
  },
  corrugated_steel: {
    roughness: 0.46,
    metallic: 0.78,
    roughnessVariation: 0.16,
    normalStrength: 0.42,
  },
  architectural_concrete: {
    roughness: 0.68,
    metallic: 0.0,
    roughnessVariation: 0.08,
    normalStrength: 0.28,
  },
  emissive_glass: {
    roughness: 0.06,
    metallic: 0.0,
    roughnessVariation: 0.02,
    normalStrength: 0.05,
  },
  glass: { roughness: 0.08, metallic: 0.0, roughnessVariation: 0.02, normalStrength: 0.0 },
  polished_stone: { roughness: 0.46, metallic: 0.0, roughnessVariation: 0.08, normalStrength: 0.2 },
  wood: { roughness: 0.78, metallic: 0.0, roughnessVariation: 0.08, normalStrength: 0.28 },
  plaster: { roughness: 0.9, metallic: 0.0, roughnessVariation: 0.05, normalStrength: 0.14 },
  stone: { roughness: 0.86, metallic: 0.0, roughnessVariation: 0.08, normalStrength: 0.34 },
});

/** Classify a structure tile id into its calibrated PBR material class. */
export const classifyStructureTilePbr = (tileId: string): TilePbrSpec => {
  const materialClass = tileSemantics(tileId).pbr;
  return Object.freeze({ materialClass, ...TILE_CLASS_DEFAULTS[materialClass] });
};

export interface PackedTilePbrRegion {
  readonly tileId: string;
  readonly x: number;
  readonly y: number;
  readonly size: number;
}

const tileNormalGrain = (materialClass: StructureMaterialClass): NormalGrainKind => {
  if (
    materialClass === 'metal' ||
    materialClass === 'brushed_metal' ||
    materialClass === 'corrugated_steel'
  )
    return 'brushed';
  if (materialClass === 'wood') return 'wood';
  if (
    materialClass === 'plaster' ||
    materialClass === 'anodized_metal' ||
    materialClass === 'architectural_concrete'
  )
    return 'soft';
  if (materialClass === 'stone' || materialClass === 'polished_stone') return 'stone';
  return 'none';
};

const classHeightOffset = (
  materialClass: StructureMaterialClass,
  lx: number,
  ly: number,
  size: number,
): number => {
  if (materialClass === 'corrugated_steel') {
    return Math.sin((lx / Math.max(1, size)) * Math.PI * 8) * 0.16;
  }
  if (materialClass === 'architectural_concrete') {
    const scale = Math.max(1, Math.floor(size / 16));
    const u = Math.floor(lx / scale);
    const v = Math.floor(ly / scale);
    const tie = (u === 3 || u === 12) && (v === 2 || v === 10);
    if (tie) return -0.22;
    return v % 4 === 3 ? -0.14 : 0.04;
  }
  return 0;
};

const regionMeanLuma = (
  albedoRgba: Uint8Array,
  atlasWidth: number,
  region: PackedTilePbrRegion,
): number => {
  let sum = 0;
  let count = 0;
  for (let ly = 0; ly < region.size; ly += 1) {
    for (let lx = 0; lx < region.size; lx += 1) {
      const off = ((region.y + ly) * atlasWidth + (region.x + lx)) * 4;
      if ((albedoRgba[off + 3] ?? 0) === 0) continue;
      sum += srgbLuma(albedoRgba[off]!, albedoRgba[off + 1]!, albedoRgba[off + 2]!);
      count += 1;
    }
  }
  return count > 0 ? sum / count : 0.5;
};

const fillTileHeightRegion = (
  heights: Float32Array,
  atlasWidth: number,
  albedoRgba: Uint8Array,
  region: PackedTilePbrRegion,
  spec: TilePbrSpec,
  seedIdx: number,
  blocks: AshfoxBlockSettings = DEFAULT_ASHFOX_SETTINGS.blocks,
): void => {
  const meanL = regionMeanLuma(albedoRgba, atlasWidth, region);
  const pattern = tileSemantics(region.tileId).normal;
  const grain = tileNormalGrain(spec.materialClass);
  const noiseScale = blocks.noiseStrength / DEFAULT_ASHFOX_SETTINGS.blocks.noiseStrength;
  for (let ly = 0; ly < region.size; ly += 1) {
    for (let lx = 0; lx < region.size; lx += 1) {
      const off = ((region.y + ly) * atlasWidth + (region.x + lx)) * 4;
      const luma =
        (albedoRgba[off + 3] ?? 0) === 0
          ? meanL
          : srgbLuma(albedoRgba[off]!, albedoRgba[off + 1]!, albedoRgba[off + 2]!);
      const lumaDelta = (luma - meanL) * 0.55;
      const patOffset = patternHeightOffset(lx, ly, region.size, region.size, pattern);
      const classOffset = classHeightOffset(spec.materialClass, lx, ly, region.size);
      const grainOff =
        grainHeightOffset([lx, ly, seedIdx], 1337, grain, lx, ly) * 0.22 * noiseScale;
      heights[(region.y + ly) * atlasWidth + (region.x + lx)] = Math.max(
        0,
        Math.min(1, 0.5 + lumaDelta + patOffset + classOffset + grainOff),
      );
    }
  }
};

const synthesizeStructureNormalPng = (
  width: number,
  height: number,
  specs: readonly { readonly region: PackedTilePbrRegion; readonly spec: TilePbrSpec }[],
  albedoRgba: Uint8Array | undefined,
  blocks: AshfoxBlockSettings = DEFAULT_ASHFOX_SETTINGS.blocks,
): string | undefined => {
  const normalScale = blocks.normalStrength / DEFAULT_ASHFOX_SETTINGS.blocks.normalStrength;
  if (!albedoRgba || specs.every(({ spec }) => spec.normalStrength * normalScale <= 0)) {
    return undefined;
  }
  const heights = new Float32Array(width * height).fill(0.5);
  const bounds: NormalRegionBounds[] = [];
  specs.forEach(({ region, spec }, idx) => {
    const strength = spec.normalStrength * normalScale;
    if (strength > 0) {
      fillTileHeightRegion(heights, width, albedoRgba, region, spec, idx, blocks);
    }
    bounds.push({
      x: region.x,
      y: region.y,
      width: region.size,
      height: region.size,
      strength,
    });
  });
  return synthesizeNormalMapPngBase64(width, height, heights, bounds);
};

/** Synthesize one deterministic MetallicRoughness (+AO) and optional Normal PBR descriptor for a structure atlas. */
export const synthesizeStructureAtlasPbr = (
  width: number,
  height: number,
  regions: readonly PackedTilePbrRegion[],
  albedoRgba?: Uint8Array,
  blocks: AshfoxBlockSettings = DEFAULT_ASHFOX_SETTINGS.blocks,
): TexturePbrMaterial => {
  if (regions.length === 0) return Object.freeze({ roughness: 0.86, metallic: 0.0 });
  const specs = regions.map((region) => ({
    region,
    spec: classifyStructureTilePbr(region.tileId),
  }));
  const first = specs[0]!.spec;
  const normalPng = synthesizeStructureNormalPng(width, height, specs, albedoRgba, blocks);
  const uniform = specs.every(
    ({ spec }) =>
      spec.roughnessVariation === 0 &&
      spec.roughness === first.roughness &&
      spec.metallic === first.metallic,
  );
  if (uniform) {
    return Object.freeze({
      roughness: first.roughness,
      metallic: first.metallic,
      ...(normalPng ? { normalPngBase64: normalPng } : {}),
    });
  }
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = 255;
    rgba[i + 1] = clampByte(first.roughness * 255);
    rgba[i + 2] = clampByte(first.metallic * 255);
    rgba[i + 3] = 255;
  }
  for (const { region, spec } of specs) {
    paintStructureTilePbr(rgba, width, height, region, spec, blocks);
  }
  return Object.freeze({
    roughness: first.roughness,
    metallic: first.metallic,
    metallicRoughnessPngBase64: encodeLinearRgbaPngBase64(width, height, rgba),
    ...(normalPng ? { normalPngBase64: normalPng } : {}),
  });
};

const paintStructureTilePbr = (
  rgba: Uint8Array,
  atlasWidth: number,
  atlasHeight: number,
  region: PackedTilePbrRegion,
  spec: TilePbrSpec,
  _blocks: AshfoxBlockSettings = DEFAULT_ASHFOX_SETTINGS.blocks,
): void => {
  const metallicByte = clampByte(spec.metallic * 255);
  const xStart = Math.max(0, region.x - 1);
  const yStart = Math.max(0, region.y - 1);
  const xEnd = Math.min(atlasWidth, region.x + region.size + 1);
  const yEnd = Math.min(atlasHeight, region.y + region.size + 1);
  for (let y = yStart; y < yEnd; y += 1) {
    for (let x = xStart; x < xEnd; x += 1) {
      const lx = Math.max(0, Math.min(region.size - 1, x - region.x));
      const ly = Math.max(0, Math.min(region.size - 1, y - region.y));
      const border = lx === 0 || ly === 0 || lx === region.size - 1 || ly === region.size - 1;
      const cluster = (((lx >> 1) + (ly >> 1)) & 1) === 0 ? -0.35 : 0.35;
      const ao = border ? 228 : 255;
      const roughness = spec.roughness + cluster * spec.roughnessVariation * 0.35;
      const dst = (y * atlasWidth + x) * 4;
      rgba[dst] = ao;
      rgba[dst + 1] = clampByte(roughness * 255);
      rgba[dst + 2] = metallicByte;
      rgba[dst + 3] = 255;
    }
  }
};
