import { clamp01, clampByte } from '@ashfox/internal-contracts';
import type { TexturePbrMapRaster, TexturePbrMaterial } from '../../../model/texture';
import {
  PBR_PROPERTY,
  type GrainRecipe,
  type GrainRelief,
  type ProgramProperty,
} from '../../../project/program/syntax/contract';
import { publishReadonly } from '../../../readonlyBuffer';
import { applyCurvaturePbr, type ChartCurvatureMask } from '../../../textures/curvature';
import { synthesizeNormalMapRgba, type NormalRegionBounds } from '../../../textures/normalMap';
import { surfaceKernels } from '../../../textures/surface/surfaceField';
import { fillRgbaRect, forEachRect, hasRectMargin, writeRgba } from '../../rasterKernel';
import { readBoundedRatio, type TextureExpressionContext } from './textureBinding';
import type { PaintGrid, TextureRegion } from './textureRaster';

export interface ChartPbrSettings {
  readonly roughness: number;
  readonly metallic: number;
  readonly roughnessVariation: number;
  readonly normalStrength?: number;
  readonly edgeWear: number;
}

/** A matte dielectric: what a surface that declares no PBR value gets. */
export const DEFAULT_CHART_PBR: ChartPbrSettings = {
  roughness: 0.89,
  metallic: 0.0,
  roughnessVariation: 0.0,
  edgeWear: 0.0,
};

export interface ChartPbrGridEntry {
  readonly origin: readonly [number, number];
  readonly width: number;
  readonly height: number;
  readonly pbr: ChartPbrSettings;
  readonly grid: PaintGrid;
  readonly regions: readonly TextureRegion[];
  readonly regionGrains: readonly GrainRecipe[];
  readonly seed?: number;
  readonly autoPacked?: boolean;
  readonly isCutout?: boolean;
  readonly curvature?: ChartCurvatureMask;
}

const AO_BYTES = [255, 196, 140] as const;

const reliefField = ({ kernel, axis, ...fields }: GrainRelief, seed: number) => {
  const layer = { octaves: 3, ...fields, phase: 0, pattern: 'vertical', joint_depth: 0.5 } as const;
  const field = surfaceKernels[kernel](layer, seed, 0);
  if (axis === 'u') return field;
  if (axis === 'v') return (u: number, v: number) => field(v, u);
  return (u: number, v: number) => 0.5 * (field(u, v) + field(v, u));
};

const PBR_FIELDS = [
  [PBR_PROPERTY.roughness, 'roughness'],
  [PBR_PROPERTY.metallic, 'metallic'],
  [PBR_PROPERTY.roughnessVariation, 'roughnessVariation'],
  [PBR_PROPERTY.edgeWear, 'edgeWear'],
  [PBR_PROPERTY.normalStrength, 'normalStrength'],
] as const;

export const readPbrProperties = (
  entries: ReadonlyMap<string, ProgramProperty>,
  defaults: ChartPbrSettings,
  context: TextureExpressionContext,
): ChartPbrSettings | null => {
  const out: { -readonly [K in keyof ChartPbrSettings]: ChartPbrSettings[K] } = { ...defaults };
  let ok = true;
  for (const [key, field] of PBR_FIELDS) {
    const val = readBoundedRatio(entries.get(key), defaults[field], 'PBR', context);
    if (val === null) ok = false;
    else if (val !== undefined) out[field] = val;
  }
  return ok ? out : null;
};

const fillOrmRect = (
  orm: Uint8Array,
  stride: number,
  rect: readonly [number, number, number, number],
  pbr: ChartPbrSettings,
): void =>
  fillRgbaRect(
    orm,
    stride,
    rect,
    255,
    clampByte(pbr.roughness * 255),
    clampByte(pbr.metallic * 255),
    255,
  );

const extrudePbrBorder = (
  orm: Uint8Array,
  width: number,
  height: number,
  entry: ChartPbrGridEntry,
): void => {
  const [ox, oy] = entry.origin;
  const { width: w, height: h } = entry;
  if (!entry.autoPacked || entry.isCutout || !hasRectMargin(ox, oy, w, h, width, height)) return;
  for (let dy = -1; dy <= h; dy += 1) {
    const sy = Math.max(0, Math.min(h - 1, dy));
    for (let dx = -1; dx <= w; dx += 1) {
      if (dy >= 0 && dy < h && dx >= 0 && dx < w) continue;
      const sx = Math.max(0, Math.min(w - 1, dx));
      const src = ((oy + sy) * width + (ox + sx)) * 4;
      orm.copyWithin(((oy + dy) * width + (ox + dx)) * 4, src, src + 4);
    }
  }
};

const applyPbrRegion = (
  width: number,
  entry: ChartPbrGridEntry,
  region: TextureRegion,
  grain: GrainRecipe,
  strength: number,
  orm: Uint8Array | undefined,
  ormAo: boolean,
  heights: Float32Array | undefined,
  metallicByte: number,
): void => {
  const [ox, oy] = entry.origin;
  const { roughness, roughnessVariation, edgeWear } = entry.pbr;
  const { ao } = entry.grid;
  const cur = entry.curvature;
  const span = 16 * (region.density ?? 1);
  const sampleH =
    strength > 0 || (orm && roughnessVariation > 0)
      ? reliefField(grain.relief, entry.seed ?? 0)
      : () => 0.5;
  forEachRect(
    ox + region.x,
    oy + region.y,
    region.width,
    region.height,
    width,
    (lx, ly, atlasIdx) => {
      const gx = region.x + lx;
      const gy = region.y + ly;
      const h = clamp01(sampleH((gx + 0.5) / span, (gy + 0.5) / span));
      if (strength > 0 && heights) heights[atlasIdx] = h;
      if (!orm) return;
      const src = gy * entry.width + gx;
      const varied =
        roughnessVariation > 0 ? clamp01(roughness + (0.5 - h) * roughnessVariation) : roughness;
      const aoByte = ormAo ? (AO_BYTES[ao[src]!] ?? AO_BYTES[2]) : 255;
      const curved = applyCurvaturePbr(
        varied,
        aoByte,
        cur?.convex[src] ?? 0,
        cur?.concave[src] ?? 0,
        edgeWear,
      );
      writeRgba(
        orm,
        atlasIdx * 4,
        curved.aoByte,
        clampByte(curved.roughness * 255),
        metallicByte,
        255,
      );
    },
  );
};

const applyPbrEntry = (
  width: number,
  height: number,
  entry: ChartPbrGridEntry,
  orm: Uint8Array | undefined,
  ormAo: boolean,
  normalRegions: NormalRegionBounds[],
  heights: Float32Array | undefined,
): Float32Array | undefined => {
  const [ox, oy] = entry.origin;
  const { metallic, normalStrength } = entry.pbr;
  const metallicByte = clampByte(metallic * 255);
  if (orm) fillOrmRect(orm, width, [ox, oy, entry.width, entry.height], entry.pbr);
  for (let i = 0; i < entry.regions.length; i += 1) {
    const region = entry.regions[i]!;
    const grain = entry.regionGrains[i]!;
    const strength = normalStrength ?? (ormAo ? grain.normalStrength : 0);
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
    if (!orm && strength <= 0) continue;
    applyPbrRegion(width, entry, region, grain, strength, orm, ormAo, heights, metallicByte);
  }
  if (orm) extrudePbrBorder(orm, width, height, entry);
  return heights;
};

export const synthesizeAtlasPbr = (
  width: number,
  height: number,
  entries: readonly ChartPbrGridEntry[],
  defaults: ChartPbrSettings,
  renderMode: 'default' | 'emissive',
): TexturePbrMaterial | undefined => {
  const first = entries[0]?.pbr;
  const ormAo = renderMode === 'default';
  const uniform =
    entries.length === 0
      ? defaults.roughnessVariation === 0 && defaults.edgeWear === 0
      : entries.every(
          (e) =>
            e.pbr.roughnessVariation === 0 &&
            e.pbr.roughness === first!.roughness &&
            e.pbr.metallic === first!.metallic &&
            !(
              e.curvature &&
              (e.curvature.concave.some((v) => v > 0) ||
                (e.pbr.edgeWear > 0 && e.curvature.convex.some((v) => v > 0)))
            ) &&
            !(ormAo && e.grid.ao.some((step) => step > 0)),
        );
  const orm = uniform ? undefined : new Uint8Array(width * height * 4);
  if (orm) fillOrmRect(orm, width, [0, 0, width, height], defaults);
  const normalRegions: NormalRegionBounds[] = [];
  let heights: Float32Array | undefined;
  for (const entry of entries)
    heights = applyPbrEntry(width, height, entry, orm, ormAo, normalRegions, heights);
  const metallicRoughness: TexturePbrMapRaster | undefined = orm
    ? { width, height, rgba: publishReadonly(orm) }
    : undefined;
  const normal = heights
    ? synthesizeNormalMapRgba(width, height, heights, normalRegions)
    : undefined;
  const sample = first ?? defaults;
  const roughness = metallicRoughness ? defaults.roughness : sample.roughness;
  const metallic = metallicRoughness ? defaults.metallic : sample.metallic;
  if (
    !metallicRoughness &&
    !normal &&
    roughness === DEFAULT_CHART_PBR.roughness &&
    metallic === DEFAULT_CHART_PBR.metallic
  )
    return undefined;
  return {
    roughness,
    metallic,
    ...(metallicRoughness ? { metallicRoughness } : {}),
    ...(normal ? { normal } : {}),
  };
};
