import { clampByte } from '../../../../math/scalar';
import type { TexturePbrMaterial } from '../../../../model/texture';
import type { ProgramExpr, ProgramProperty } from '../../../../project/program/syntax/contract';
import type { SourceSpan } from '../../../../project/source/contract';
import { docsHint } from '../../../../project/source/suggest';
import { srgbLuma } from '../../../../textures/color';
import { applyCurvaturePbr, type ChartCurvatureMask } from '../../../../textures/curvature';
import {
  grainHeightOffset,
  synthesizeNormalMapPngBase64,
  type NormalGrainKind,
  type NormalRegionBounds,
} from '../../../../textures/normalMap';
import { encodeBase64Bytes } from '../../../../textures/textureRecipe/base64';
import { encodeCanonicalPng } from '../../../../textures/textureRecipe/png';
import { createCanonicalTextureRaster } from '../../../../textures/textureRecipe/raster';
import type { GrainMode } from '../../../../model/telemetry';
import type { TextureExpressionContext } from './expressions';
import { toneColor, type PaintGrid, type PaintTone, type TextureRegion } from './raster';
import type { TextureReporter } from './report';

const DEFAULT_PBR_ROUGHNESS = 0.88;
const DEFAULT_PBR_METALLIC = 0.0;
const DEFAULT_PBR_ROUGHNESS_VARIATION = 0.0;
const DEFAULT_PBR_EDGE_WEAR = 0.0;

export interface ChartPbrSettings {
  readonly roughness: number;
  readonly metallic: number;
  readonly roughnessVariation: number;
  readonly normalStrength?: number;
  readonly edgeWear: number;
  readonly autoMetallic?: boolean;
}

export const DEFAULT_CHART_PBR: ChartPbrSettings = Object.freeze({
  roughness: DEFAULT_PBR_ROUGHNESS,
  metallic: DEFAULT_PBR_METALLIC,
  roughnessVariation: DEFAULT_PBR_ROUGHNESS_VARIATION,
  edgeWear: DEFAULT_PBR_EDGE_WEAR,
});

export interface ChartPbrGridEntry {
  readonly origin: readonly [number, number];
  readonly width: number;
  readonly height: number;
  readonly pbr: ChartPbrSettings;
  readonly grid: PaintGrid;
  readonly regions: readonly TextureRegion[];
  readonly regionGrainModes: readonly GrainMode[];
  readonly baseRoleId: number;
  readonly seed: number;
  readonly hasRelief: boolean;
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

const evalUnitlessRatio = (
  expr: ProgramExpr,
  context: TextureExpressionContext,
  span: SourceSpan,
  report: TextureReporter,
  name: string,
): number | null => {
  const val = context.evaluate(expr, 'ratio') ?? context.evaluate(expr);
  if (
    val === null ||
    val.kind !== 'number' ||
    val.value.denominator === 0n ||
    (val.value.unit !== 'ratio' && val.value.unit !== 'plain')
  ) {
    report.report(
      span,
      'asset.texture.invalid-pbr',
      `Property "${name}" requires a numeric ratio in range.`,
      docsHint('surface'),
    );
    return null;
  }
  return Number(val.value.numerator) / Number(val.value.denominator);
};

const readBoundedPbrScalar = (
  prop: ProgramProperty | undefined,
  fallback: number,
  max: number,
  name: string,
  context: TextureExpressionContext,
  report: TextureReporter,
): number | null => {
  if (prop === undefined) return fallback;
  const num = evalUnitlessRatio(prop.value, context, prop.value.span, report, name);
  if (num === null) return null;
  if (!Number.isFinite(num) || num < 0 || num > max) {
    report.report(
      prop.value.span,
      'asset.texture.invalid-pbr',
      `PBR property "${name}" must be between 0 and ${max}.`,
      docsHint('surface'),
    );
    return null;
  }
  return Math.round(num * 10_000) / 10_000;
};

/** Read optional PBR properties from a property map, inheriting defaults when omitted. */
export const readPbrProperties = (
  entries: ReadonlyMap<string, ProgramProperty>,
  defaults: ChartPbrSettings,
  context: TextureExpressionContext,
  report: TextureReporter,
): ChartPbrSettings | null => {
  const scalar = (k: string, fb: number, max: number) =>
    readBoundedPbrScalar(entries.get(k), fb, max, k, context, report);
  const roughness = scalar('roughness', defaults.roughness, 1);
  const metallic = scalar('metallic', defaults.metallic, 1);
  const roughnessVariation = scalar('roughness_variation', defaults.roughnessVariation, 0.3);
  const edgeWear = scalar('edge_wear', defaults.edgeWear, 1);
  const nsProp = entries.get('normal_strength');
  const normalStrength =
    nsProp === undefined ? defaults.normalStrength : scalar('normal_strength', 0, 1);
  if (
    roughness === null ||
    metallic === null ||
    roughnessVariation === null ||
    edgeWear === null ||
    normalStrength === null
  ) {
    return null;
  }
  return Object.freeze({
    roughness,
    metallic,
    roughnessVariation,
    edgeWear,
    ...(normalStrength !== undefined ? { normalStrength } : {}),
    ...(defaults.autoMetallic && !entries.has('metallic') ? { autoMetallic: true } : {}),
  });
};

const hasCurvature = (entry: ChartPbrGridEntry): boolean => {
  if (entry.curvature === undefined) return false;
  for (let i = 0; i < entry.curvature.concave.length; i += 1) {
    if (entry.curvature.concave[i]! > 0) return true;
    if (entry.pbr.edgeWear > 0 && entry.curvature.convex[i]! > 0) return true;
  }
  return false;
};

/**
 * Lit (default render mode) textures keep contact AO only in the ORM map's R channel, so any
 * AO texel forces that map; emissive textures carry AO in the base color instead.
 */
const carriesOrmAo = (renderMode: 'default' | 'emissive'): boolean => renderMode === 'default';

const hasOrmAo = (entry: ChartPbrGridEntry): boolean => entry.grid.ao.some((step) => step > 0);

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
      !(carriesOrmAo(renderMode) && hasOrmAo(entry)),
  );
};

const aoChannelByte = (aoStep: number): number => (aoStep <= 0 ? 255 : aoStep === 1 ? 196 : 140);

const edgeProximity = (x: number, y: number, w: number, h: number): number =>
  x === 0 || y === 0 || x === w - 1 || y === h - 1 ? 1 : 0;

const extrudePbrBorder = (
  rgba: Uint8Array,
  atlasWidth: number,
  atlasHeight: number,
  entry: ChartPbrGridEntry,
): void => {
  const [ox, oy] = entry.origin;
  const w = entry.width;
  const h = entry.height;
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
      const dst = ((oy + dy) * atlasWidth + (ox + dx)) * 4;
      rgba[dst] = rgba[src]!;
      rgba[dst + 1] = rgba[src + 1]!;
      rgba[dst + 2] = rgba[src + 2]!;
      rgba[dst + 3] = rgba[src + 3]!;
    }
  }
};

const microRoughnessJitter = (x: number, y: number, seed: number): number => {
  let h = (Math.imul(x + 11, 0x9e3779b1) ^ Math.imul(y + 23, 0x85ebca6b) ^ seed) >>> 0;
  h ^= h >>> 15;
  h = Math.imul(h, 0x2c1b3c6d) >>> 0;
  return (((h ^ (h >>> 12)) & 0xff) / 255 - 0.5) * 0.7;
};

const paintChartPbrPixels = (
  rgba: Uint8Array,
  atlasWidth: number,
  atlasHeight: number,
  entry: ChartPbrGridEntry,
  renderMode: 'default' | 'emissive',
): void => {
  const ormAo = carriesOrmAo(renderMode);
  const [ox, oy] = entry.origin;
  const { roughness, metallic, roughnessVariation, edgeWear } = entry.pbr;
  const metallicByte = clampByte(metallic * 255);
  for (let y = 0; y < entry.height; y += 1) {
    for (let x = 0; x < entry.width; x += 1) {
      const src = y * entry.width + x;
      const dst = ((oy + y) * atlasWidth + (ox + x)) * 4;
      const aoStep = entry.grid.ao[src] ?? 0;
      const tone = entry.grid.tones[src] ?? 2;
      const mod =
        ((2 - tone) * 0.45 +
          aoStep * 0.35 +
          microRoughnessJitter(x, y, entry.seed) -
          edgeProximity(x, y, entry.width, entry.height) * 0.15) *
        roughnessVariation;
      const varied = roughness + mod;
      const convex = entry.curvature?.convex[src] ?? 0;
      const concave = entry.curvature?.concave[src] ?? 0;
      const aoByte = aoChannelByte(ormAo ? aoStep : 0);
      const curved = applyCurvaturePbr(varied, aoByte, convex, concave, edgeWear);
      rgba[dst] = curved.aoByte;
      rgba[dst + 1] = clampByte(curved.roughness * 255);
      rgba[dst + 2] = metallicByte;
      rgba[dst + 3] = 255;
    }
  }
  extrudePbrBorder(rgba, atlasWidth, atlasHeight, entry);
};

/** Encode linear RGBA bytes as a deterministic canonical PNG. */
export const encodeLinearRgbaPngBase64 = (
  width: number,
  height: number,
  rgba: Uint8Array,
): string =>
  encodeBase64Bytes(encodeCanonicalPng(createCanonicalTextureRaster(width, height, rgba)));

const resolveRegionNormalStrength = (
  entry: ChartPbrGridEntry,
  grain: GrainMode,
  renderMode: 'default' | 'emissive',
): number => {
  if (entry.pbr.normalStrength !== undefined) return entry.pbr.normalStrength;
  if (renderMode === 'emissive') return 0;
  const grainDefault = GRAIN_NORMAL_DEFAULT[grain];
  if (grainDefault > 0) return grainDefault;
  if (!entry.hasRelief) return 0;
  return entry.pbr.metallic >= 0.5 ? 0.22 : 0.18;
};

const buildRoleLumaTable = (grid: PaintGrid): Float32Array => {
  const table = new Float32Array(Math.max(1, grid.roles.length) * 5);
  for (let roleId = 0; roleId < grid.roles.length; roleId += 1) {
    const role = grid.roles[roleId];
    for (let tone = 0; tone < 5; tone += 1) {
      const idx = roleId * 5 + tone;
      if (!role) {
        table[idx] = 0.5;
        continue;
      }
      const hex = toneColor(role, tone as PaintTone);
      const r = Number.parseInt(hex.slice(1, 3), 16);
      const g = Number.parseInt(hex.slice(3, 5), 16);
      const b = Number.parseInt(hex.slice(5, 7), 16);
      table[idx] = srgbLuma(r, g, b);
    }
  }
  return table;
};

const fillRegionHeights = (
  heights: Float32Array,
  atlasWidth: number,
  entry: ChartPbrGridEntry,
  region: TextureRegion,
  grain: GrainMode,
  baseLuma: number,
  lumaTable: Float32Array,
): void => {
  const [ox, oy] = entry.origin;
  const normalGrain: NormalGrainKind = grain === 'clustered' ? 'stone' : grain;
  for (let ly = 0; ly < region.height; ly += 1) {
    for (let lx = 0; lx < region.width; lx += 1) {
      const gx = region.x + lx;
      const gy = region.y + ly;
      const src = gy * entry.width + gx;
      const role = entry.grid.values[src] ?? 0;
      const tone = Math.max(0, Math.min(4, entry.grid.tones[src] ?? 0));
      const lumaDelta = role === 0 ? 0 : (lumaTable[role * 5 + tone] ?? 0.5) - baseLuma;
      const stampGain = entry.grid.fixed[src] !== 0 ? 1.35 : 0.85;
      const grainOffset = grainHeightOffset(
        region.pointAt(lx, ly),
        entry.seed,
        normalGrain,
        lx,
        ly,
      );
      const h = Math.max(0, Math.min(1, 0.5 + lumaDelta * stampGain + grainOffset));
      heights[(oy + gy) * atlasWidth + (ox + gx)] = h;
    }
  }
};

const synthesizeAtlasNormal = (
  width: number,
  height: number,
  entries: readonly ChartPbrGridEntry[],
  renderMode: 'default' | 'emissive',
): string | undefined => {
  const regions: NormalRegionBounds[] = [];
  const heights = new Float32Array(width * height).fill(0.5);
  let active = false;
  for (const entry of entries) {
    const lumaTable = buildRoleLumaTable(entry.grid);
    const baseLuma = lumaTable[entry.baseRoleId * 5 + 2] ?? 0.5;
    for (let i = 0; i < entry.regions.length; i += 1) {
      const region = entry.regions[i]!;
      const grain = entry.regionGrainModes[i] ?? 'none';
      const strength = resolveRegionNormalStrength(entry, grain, renderMode);
      if (strength > 0) {
        active = true;
        fillRegionHeights(heights, width, entry, region, grain, baseLuma, lumaTable);
      }
      regions.push({
        x: entry.origin[0] + region.x,
        y: entry.origin[1] + region.y,
        width: region.width,
        height: region.height,
        strength,
      });
    }
  }
  return active ? synthesizeNormalMapPngBase64(width, height, heights, regions) : undefined;
};

const synthesizeMetallicRoughness = (
  width: number,
  height: number,
  entries: readonly ChartPbrGridEntry[],
  defaults: ChartPbrSettings,
  renderMode: 'default' | 'emissive',
): string | undefined => {
  if (isUniformPbr(entries, defaults, renderMode)) return undefined;
  const rgba = new Uint8Array(width * height * 4);
  const bgR = clampByte(defaults.roughness * 255);
  const bgM = clampByte(defaults.metallic * 255);
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = 255;
    rgba[i + 1] = bgR;
    rgba[i + 2] = bgM;
    rgba[i + 3] = 255;
  }
  for (const entry of entries) paintChartPbrPixels(rgba, width, height, entry, renderMode);
  return encodeLinearRgbaPngBase64(width, height, rgba);
};

const meanOpaqueEntryLuma = (grid: PaintGrid, lumaTable: Float32Array): number => {
  let sum = 0;
  let count = 0;
  for (let i = 0; i < grid.values.length; i += 1) {
    const role = grid.values[i] ?? 0;
    if (role === 0) continue;
    const tone = Math.max(0, Math.min(4, grid.tones[i] ?? 2));
    sum += lumaTable[role * 5 + tone] ?? 0.5;
    count += 1;
  }
  return count > 0 ? sum / count : 0.5;
};

const calibrateAutoMetallicEntries = (
  entries: readonly ChartPbrGridEntry[],
): readonly ChartPbrGridEntry[] =>
  entries.map((entry) => {
    if (!entry.pbr.autoMetallic || entry.pbr.metallic < 0.6) return entry;
    const lumaTable = buildRoleLumaTable(entry.grid);
    if (meanOpaqueEntryLuma(entry.grid, lumaTable) >= 0.44) return entry;
    return {
      ...entry,
      pbr: Object.freeze({
        ...entry.pbr,
        metallic: 0.52,
        roughness: Math.max(entry.pbr.roughness, 0.34),
      }),
    };
  });

/** Synthesize scalar PBR factors, optional MetallicRoughness+AO PNG, and optional Normal PNG. */
export const synthesizeAtlasPbr = (
  width: number,
  height: number,
  entries: readonly ChartPbrGridEntry[],
  defaults: ChartPbrSettings,
  renderMode: 'default' | 'emissive' = 'default',
): TexturePbrMaterial | undefined => {
  const calibrated = calibrateAutoMetallicEntries(entries);
  const sample = calibrated[0]?.pbr ?? defaults;
  const mrPng = synthesizeMetallicRoughness(width, height, calibrated, defaults, renderMode);
  const normalPng = synthesizeAtlasNormal(width, height, calibrated, renderMode);
  const roughness = mrPng ? defaults.roughness : sample.roughness;
  const metallic = mrPng ? defaults.metallic : sample.metallic;
  if (
    !mrPng &&
    !normalPng &&
    roughness === DEFAULT_PBR_ROUGHNESS &&
    metallic === DEFAULT_PBR_METALLIC
  ) {
    return undefined;
  }
  return Object.freeze({
    roughness,
    metallic,
    ...(mrPng ? { metallicRoughnessPngBase64: mrPng } : {}),
    ...(normalPng ? { normalPngBase64: normalPng } : {}),
  });
};
