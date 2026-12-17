import { clamp01, clampByte } from '@ashfox/internal-contracts';
import { publishReadonly } from '../../../../readonlyBuffer';
import type { TexturePbrMapRaster, TexturePbrMaterial } from '../../../../model/texture';
import type { ProgramProperty } from '../../../../project/program/syntax/contract';
import { PBR_KEYS, PBR_PROPERTY } from '../../../../project/program/syntax/contract';
import { readBoundedRatio } from './ratio';
import { applyCurvaturePbr, type ChartCurvatureMask } from '../../../../textures/curvature';
import { synthesizeNormalMapRgba, type NormalRegionBounds } from '../../../../textures/normalMap';
import {
  modelSurfaceField,
  modelSurfaceRoughness,
} from '../../../../textures/surface/surfaceField';
import type { GrainMode } from '../../../../model/telemetry';
import type { TextureExpressionContext } from './expressions';
import type { PaintGrid, TextureRegion } from './raster';
import type { TextureReporter } from './report';

export interface ChartPbrSettings {
  readonly roughness: number;
  readonly metallic: number;
  readonly roughnessVariation: number;
  readonly normalStrength?: number;
  readonly edgeWear: number;
}

export const DEFAULT_CHART_PBR: ChartPbrSettings = Object.freeze({
  roughness: 0.88,
  metallic: 0.0,
  roughnessVariation: 0.0,
  edgeWear: 0.0,
});

export interface ChartPbrGridEntry {
  readonly origin: readonly [number, number];
  readonly width: number;
  readonly height: number;
  readonly pbr: ChartPbrSettings;
  readonly grid: PaintGrid;
  readonly regions: readonly TextureRegion[];
  readonly regionGrainModes: readonly GrainMode[];
  readonly seed?: number;
  readonly autoPacked?: boolean;
  readonly isCutout?: boolean;
  readonly curvature?: ChartCurvatureMask;
}

const GRAIN_NORMAL_DEFAULT: Readonly<Record<GrainMode, number>> = {
  clustered: 0.3,
  wood: 0.26,
  brushed: 0.26,
  fur: 0.26,
  cloth: 0.24,
  soft: 0.1,
  none: 0,
};

/** Read optional PBR properties from a property map, inheriting defaults when omitted. */
export const readPbrProperties = (
  entries: ReadonlyMap<string, ProgramProperty>,
  defaults: ChartPbrSettings,
  context: TextureExpressionContext,
  report: TextureReporter,
): ChartPbrSettings | null => {
  const scalar = <T extends number | undefined>(key: (typeof PBR_KEYS)[number], defaultValue: T) =>
    readBoundedRatio(entries.get(key), defaultValue, 'PBR', context, report);
  const roughness = scalar(PBR_PROPERTY.roughness, defaults.roughness);
  const metallic = scalar(PBR_PROPERTY.metallic, defaults.metallic);
  const roughnessVariation = scalar(PBR_PROPERTY.roughnessVariation, defaults.roughnessVariation);
  const edgeWear = scalar(PBR_PROPERTY.edgeWear, defaults.edgeWear);
  const normalStrength = scalar(PBR_PROPERTY.normalStrength, defaults.normalStrength);
  if ([roughness, metallic, roughnessVariation, edgeWear, normalStrength].includes(null))
    return null;
  return Object.freeze({
    roughness: roughness!,
    metallic: metallic!,
    roughnessVariation: roughnessVariation!,
    edgeWear: edgeWear!,
    ...(normalStrength !== undefined ? { normalStrength: normalStrength! } : {}),
  });
};

const hasCurvature = (entry: ChartPbrGridEntry): boolean =>
  entry.curvature !== undefined &&
  (entry.curvature.concave.some((v) => v > 0) ||
    (entry.pbr.edgeWear > 0 && entry.curvature.convex.some((v) => v > 0)));

const isUniformPbr = (
  entries: readonly ChartPbrGridEntry[],
  defaults: ChartPbrSettings,
  renderMode: 'default' | 'emissive',
): boolean => {
  if (entries.length === 0) return defaults.roughnessVariation === 0 && defaults.edgeWear === 0;
  const first = entries[0]!.pbr;
  return entries.every(
    (entry) =>
      entry.pbr.roughnessVariation === 0 &&
      entry.pbr.roughness === first.roughness &&
      entry.pbr.metallic === first.metallic &&
      !hasCurvature(entry) &&
      !(renderMode === 'default' && entry.grid.ao.some((step) => step > 0)),
  );
};

const aoChannelByte = (aoStep: number): number => (aoStep <= 0 ? 255 : aoStep === 1 ? 196 : 140);

const extrudePbrBorder = (
  rgba: Uint8Array,
  atlasWidth: number,
  atlasHeight: number,
  entry: ChartPbrGridEntry,
): void => {
  const [ox, oy] = entry.origin;
  const { width: w, height: h } = entry;
  if (
    !entry.autoPacked ||
    entry.isCutout ||
    ox < 1 ||
    oy < 1 ||
    ox + w + 1 > atlasWidth ||
    oy + h + 1 > atlasHeight
  ) {
    return;
  }
  for (let dy = -1; dy <= h; dy += 1) {
    const sy = Math.max(0, Math.min(h - 1, dy));
    for (let dx = -1; dx <= w; dx += 1) {
      if (dy >= 0 && dy < h && dx >= 0 && dx < w) continue;
      const sx = Math.max(0, Math.min(w - 1, dx));
      const src = ((oy + sy) * atlasWidth + (ox + sx)) * 4;
      rgba.copyWithin(((oy + dy) * atlasWidth + (ox + dx)) * 4, src, src + 4);
    }
  }
};

const fillRectRgba = (
  rgba: Uint8Array,
  atlasWidth: number,
  [x0, y0, w, h]: readonly [number, number, number, number],
  pbr: ChartPbrSettings,
): void => {
  const g = clampByte(pbr.roughness * 255);
  const b = clampByte(pbr.metallic * 255);
  for (let y = y0; y < y0 + h; y += 1) {
    for (let x = x0; x < x0 + w; x += 1) {
      const dst = (y * atlasWidth + x) * 4;
      rgba[dst] = 255;
      rgba[dst + 1] = g;
      rgba[dst + 2] = b;
      rgba[dst + 3] = 255;
    }
  }
};

const writeOrmPixel = (
  orm: Uint8Array,
  atlasIdx: number,
  entry: ChartPbrGridEntry,
  src: number,
  height: number,
  ormAo: boolean,
  metallicByte: number,
): void => {
  const { roughness, roughnessVariation, edgeWear } = entry.pbr;
  const varied =
    roughnessVariation > 0
      ? modelSurfaceRoughness(roughness, height, roughnessVariation)
      : roughness;
  const aoByte = aoChannelByte(ormAo ? (entry.grid.ao[src] ?? 0) : 0);
  const curved = applyCurvaturePbr(
    varied,
    aoByte,
    entry.curvature?.convex[src] ?? 0,
    entry.curvature?.concave[src] ?? 0,
    edgeWear,
  );
  const dst = atlasIdx * 4;
  orm[dst] = curved.aoByte;
  orm[dst + 1] = clampByte(curved.roughness * 255);
  orm[dst + 2] = metallicByte;
  orm[dst + 3] = 255;
};

const sampleRegion = (
  atlasWidth: number,
  entry: ChartPbrGridEntry,
  region: TextureRegion,
  grain: GrainMode,
  orm: Uint8Array | undefined,
  ormAo: boolean,
  heights: Float32Array | undefined,
): void => {
  const [ox, oy] = entry.origin;
  const metallicByte = clampByte(entry.pbr.metallic * 255);
  const span = 16 * (region.density ?? 1);
  const sampleH =
    heights || (orm && entry.pbr.roughnessVariation > 0)
      ? modelSurfaceField(grain, entry.seed ?? 0)
      : () => 0.5;
  for (let ly = 0; ly < region.height; ly += 1) {
    const gy = region.y + ly;
    for (let lx = 0; lx < region.width; lx += 1) {
      const gx = region.x + lx;
      const h = clamp01(sampleH((gx + 0.5) / span, (gy + 0.5) / span));
      const atlasIdx = (oy + gy) * atlasWidth + (ox + gx);
      if (heights) heights[atlasIdx] = h;
      if (orm) writeOrmPixel(orm, atlasIdx, entry, gy * entry.width + gx, h, ormAo, metallicByte);
    }
  }
};

const applyEntryPbr = (
  width: number,
  height: number,
  entry: ChartPbrGridEntry,
  orm: Uint8Array | undefined,
  ormAo: boolean,
  normalRegions: NormalRegionBounds[],
  heights: Float32Array | undefined,
): Float32Array | undefined => {
  const [ox, oy] = entry.origin;
  if (orm) fillRectRgba(orm, width, [ox, oy, entry.width, entry.height], entry.pbr);
  for (let i = 0; i < entry.regions.length; i += 1) {
    const region = entry.regions[i]!;
    const grain = entry.regionGrainModes[i] ?? 'none';
    const strength = entry.pbr.normalStrength ?? (ormAo ? GRAIN_NORMAL_DEFAULT[grain] : 0);
    if (strength > 0) {
      heights ??= new Float32Array(width * height).fill(0.5);
      normalRegions.push({
        x: ox + region.x,
        y: oy + region.y,
        width: region.width,
        height: region.height,
        strength,
      });
    }
    if (orm || strength > 0) {
      sampleRegion(width, entry, region, grain, orm, ormAo, strength > 0 ? heights : undefined);
    }
  }
  if (orm) extrudePbrBorder(orm, width, height, entry);
  return heights;
};

/** Synthesize scalar PBR factors, optional MetallicRoughness+AO raster, and optional Normal raster. */
export const synthesizeAtlasPbr = (
  width: number,
  height: number,
  entries: readonly ChartPbrGridEntry[],
  defaults: ChartPbrSettings,
  renderMode: 'default' | 'emissive' = 'default',
): TexturePbrMaterial | undefined => {
  const orm = isUniformPbr(entries, defaults, renderMode)
    ? undefined
    : new Uint8Array(width * height * 4);
  if (orm) fillRectRgba(orm, width, [0, 0, width, height], defaults);
  const normalRegions: NormalRegionBounds[] = [];
  let heights: Float32Array | undefined;
  for (const entry of entries) {
    heights = applyEntryPbr(
      width,
      height,
      entry,
      orm,
      renderMode === 'default',
      normalRegions,
      heights,
    );
  }
  const metallicRoughness: TexturePbrMapRaster | undefined = orm
    ? { width, height, rgba: publishReadonly(orm) }
    : undefined;
  const normal = heights
    ? synthesizeNormalMapRgba(width, height, heights, normalRegions)
    : undefined;
  const sample = entries[0]?.pbr ?? defaults;
  const roughness = metallicRoughness ? defaults.roughness : sample.roughness;
  const metallic = metallicRoughness ? defaults.metallic : sample.metallic;
  if (
    !metallicRoughness &&
    !normal &&
    roughness === DEFAULT_CHART_PBR.roughness &&
    metallic === DEFAULT_CHART_PBR.metallic
  ) {
    return undefined;
  }
  return Object.freeze({
    roughness,
    metallic,
    ...(metallicRoughness ? { metallicRoughness } : {}),
    ...(normal ? { normal } : {}),
  });
};
