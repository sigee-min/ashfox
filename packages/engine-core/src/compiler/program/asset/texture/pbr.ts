import { clamp01, clampByte } from '@ashfox/internal-contracts';
import { freeze } from '../../../../immutable';
import type { ChartAuthoringTelemetry, GrainMode } from '../../../../model/telemetry';
import type {
  TextureAlphaMask,
  TextureCanvasDetail,
  TexturePbrMapRaster,
  TexturePbrMaterial,
} from '../../../../model/texture';
import type { ProgramProperty } from '../../../../project/program/syntax/contract';
import { PBR_KEYS, PBR_PROPERTY } from '../../../../project/program/syntax/contract';
import { publishReadonly } from '../../../../readonlyBuffer';
import { applyCurvaturePbr, type ChartCurvatureMask } from '../../../../textures/curvature';
import { synthesizeNormalMapRgba, type NormalRegionBounds } from '../../../../textures/normalMap';
import { relativeLuminance } from '../../../../textures/oklch';
import {
  modelSurfaceField,
  modelSurfaceRoughness,
} from '../../../../textures/surface/surfaceField';
import {
  maskFor,
  type EmitDetail,
  type FaceDirection,
  type PaintGrid,
  type TextureRegion,
} from './raster';
import { readBoundedRatio, type TextureExpressionContext, type TextureReporter } from './contract';

import { ChartPbrSettings, DEFAULT_CHART_PBR, PreparedChart } from './ao';

// ── Gutter bleed & cutout masks ──────────────────────────────────────────────────────────────

export const isCutoutChart = (chart: PreparedChart, backgroundAlpha: 0 | 255): boolean =>
  chart.chart.layout === 'flat' && (chart.coverage !== null || backgroundAlpha === 0);

const hasGutterMargin = (
  origin: readonly [number, number],
  width: number,
  height: number,
  atlasWidth: number,
  atlasHeight: number,
): boolean =>
  origin[0] >= 1 &&
  origin[1] >= 1 &&
  origin[0] + width + 1 <= atlasWidth &&
  origin[1] + height + 1 <= atlasHeight;

export const emitGutterAlphaMasks = (
  id: string,
  chart: PreparedChart,
  atlasWidth: number,
  atlasHeight: number,
  backgroundAlpha: 0 | 255,
  emit: (mask: TextureAlphaMask) => boolean,
): boolean => {
  if (chart.coverage === null) return true;
  if (!emit(maskFor(id, chart.origin, chart.abiWidth, chart.abiHeight, chart.coverage)))
    return false;
  if (
    backgroundAlpha === 0 ||
    !chart.autoPacked ||
    !hasGutterMargin(chart.origin, chart.abiWidth, chart.abiHeight, atlasWidth, atlasHeight)
  ) {
    return true;
  }
  const [ox, oy] = chart.origin;
  const w = chart.abiWidth;
  const h = chart.abiHeight;
  return (
    emit(maskFor(`${id}:gtop`, [ox - 1, oy - 1], w + 2, 1, '0'.repeat(w + 2))) &&
    emit(maskFor(`${id}:gbot`, [ox - 1, oy + h], w + 2, 1, '0'.repeat(w + 2))) &&
    emit(maskFor(`${id}:gl`, [ox - 1, oy], 1, h, '0'.repeat(h))) &&
    emit(maskFor(`${id}:gr`, [ox + w, oy], 1, h, '0'.repeat(h)))
  );
};

const pushClampedRowSpans = (
  spans: readonly TextureCanvasDetail[],
  ox: number,
  width: number,
  targetY: number,
  tag: string,
  owner: string,
  emit: EmitDetail,
): boolean => {
  for (let i = 0; i < spans.length; i += 1) {
    const span = spans[i]!;
    const extendLeft = span.x === ox ? 1 : 0;
    const extendRight = span.x + span.width === ox + width ? 1 : 0;
    const ok = emit(
      Object.freeze({
        id: `${owner}:bleed:${tag}:${i}`,
        color: span.color,
        alpha: 255,
        x: span.x - extendLeft,
        y: targetY,
        width: span.width + extendLeft + extendRight,
        height: 1,
      }),
    );
    if (!ok) return false;
  }
  return true;
};

const pushVerticalColumnSpans = (
  colors: readonly (string | undefined)[],
  targetX: number,
  oy: number,
  tag: string,
  owner: string,
  emit: EmitDetail,
): boolean => {
  let row = 0;
  while (row < colors.length) {
    const color = colors[row];
    if (color === undefined) {
      row += 1;
      continue;
    }
    let end = row + 1;
    while (end < colors.length && colors[end] === color) end += 1;
    const ok = emit(
      Object.freeze({
        id: `${owner}:bleed:${tag}:${row}`,
        color,
        alpha: 255,
        x: targetX,
        y: oy + row,
        width: 1,
        height: end - row,
      }),
    );
    if (!ok) return false;
    row = end;
  }
  return true;
};

export const createChartDetailEmitter = (
  chart: PreparedChart,
  atlasWidth: number,
  atlasHeight: number,
  backgroundAlpha: 0 | 255,
  owner: string,
  emit: EmitDetail,
): Readonly<{ emitDetail: EmitDetail; emitGutter: () => boolean }> => {
  const [ox, oy] = chart.origin;
  const w = chart.abiWidth;
  const h = chart.abiHeight;
  if (
    isCutoutChart(chart, backgroundAlpha) ||
    !chart.autoPacked ||
    !hasGutterMargin(chart.origin, w, h, atlasWidth, atlasHeight)
  ) {
    return { emitDetail: emit, emitGutter: () => true };
  }
  const topRow: TextureCanvasDetail[] = [];
  const bottomRow: TextureCanvasDetail[] = [];
  const leftColors = new Array<string | undefined>(h);
  const rightColors = new Array<string | undefined>(h);
  const emitDetail: EmitDetail = (detail) => {
    if (!emit(detail)) return false;
    if (detail.y === oy) topRow.push(detail);
    if (detail.y === oy + h - 1) bottomRow.push(detail);
    const row = detail.y - oy;
    if (detail.x === ox) leftColors[row] = detail.color;
    if (detail.x + detail.width === ox + w) rightColors[row] = detail.color;
    return true;
  };
  const emitGutter = () =>
    pushClampedRowSpans(topRow, ox, w, oy - 1, 'top', owner, emit) &&
    pushClampedRowSpans(bottomRow, ox, w, oy + h, 'bottom', owner, emit) &&
    pushVerticalColumnSpans(leftColors, ox - 1, oy, 'left', owner, emit) &&
    pushVerticalColumnSpans(rightColors, ox + w, oy, 'right', owner, emit);
  return { emitDetail, emitGutter };
};

// ── Tonal area & pre-grain telemetry ─────────────────────────────────────────────────────────

interface TonalBand {
  role: number;
  luma: number;
  samples: number;
  patches: number;
  area: number;
}

type TonalBands = Map<number, TonalBand>;

const matchPatch2x2 = (
  grid: PaintGrid,
  i: number,
  covered: Uint8Array,
  sides?: Uint8Array,
): number | null => {
  const indices = [i, i + 1, i + grid.width, i + grid.width + 1];
  for (const j of indices) {
    if (
      grid.values[j] !== grid.values[i] ||
      grid.tones[j] !== grid.tones[i] ||
      sides?.[j] !== sides?.[i]
    ) {
      return null;
    }
  }
  let area = 0;
  for (const j of indices) {
    if (!covered[j]) area += 1;
    covered[j] = 1;
  }
  return area;
};

const recordTonalBand = (
  bands: TonalBands,
  grid: PaintGrid,
  i: number,
  interior: boolean,
  covered: Uint8Array,
  sides?: Uint8Array,
): void => {
  const role = grid.values[i]!;
  const palette = grid.roles[role];
  if (palette?.kind !== 'ramp') return;
  const tone = grid.tones[i]!;
  const key = role * 5 + tone;
  let band = bands.get(key);
  if (!band) {
    band = {
      role,
      luma: relativeLuminance(palette.tones[tone]!),
      samples: 0,
      patches: 0,
      area: 0,
    };
    bands.set(key, band);
  }
  band.samples += 1;
  const area = interior ? matchPatch2x2(grid, i, covered, sides) : null;
  if (area !== null) {
    band.patches += 1;
    band.area += area;
  }
};

const bandPopulation = (bands: TonalBands): number => {
  let n = 0;
  for (const b of bands.values()) n += b.samples;
  return n;
};

const supportedTonalArea = (left: TonalBands, right = left): number => {
  const total = bandPopulation(left) + (left === right ? 0 : bandPopulation(right));
  const candidates: TonalBand[] = [];
  for (const b of right.values()) {
    if (b.patches / b.samples > (b.samples / total) ** 3 + 0.04) candidates.push(b);
  }
  let support = 0;
  for (const a of left.values()) {
    if (a.patches / a.samples <= (a.samples / total) ** 3 + 0.04) continue;
    for (const b of candidates) {
      if ((left === right || a.role !== b.role) && Math.abs(a.luma - b.luma) >= 0.035) {
        support = Math.max(support, Math.min(a.area, b.area));
      }
    }
  }
  return support;
};

const sampleTonalFace = (
  grid: PaintGrid,
  covered: Uint8Array,
  roles: TonalBands[],
  sides: Uint8Array | undefined,
  gradientCovered: Uint8Array | undefined,
  region: TextureRegion,
): number => {
  const start: TonalBands = new Map();
  const end: TonalBands = new Map();
  for (let y = 0; y < region.height; y += 1) {
    for (let x = 0; x < region.width; x += 1) {
      const i = (y + region.y) * grid.width + x + region.x;
      const interior = x + 1 < region.width && y + 1 < region.height;
      recordTonalBand(roles[grid.values[i]!]!, grid, i, interior, covered);
      if (gradientCovered && sides?.[i]) {
        recordTonalBand(sides[i] === 1 ? start : end, grid, i, interior, gradientCovered, sides);
      }
    }
  }
  return supportedTonalArea(start, end);
};

export const tonalArea = (
  grid: PaintGrid,
  regions: readonly TextureRegion[],
  sides?: Uint8Array,
): number => {
  const covered = new Uint8Array(grid.values.length);
  const gradientCovered = sides && new Uint8Array(grid.values.length);
  const roles: TonalBands[] = grid.roles.map(() => new Map());
  let gradients = 0;
  for (const region of regions) {
    gradients += sampleTonalFace(grid, covered, roles, sides, gradientCovered, region);
  }
  let within = 0;
  for (const bands of roles) within += supportedTonalArea(bands);
  return Math.max(within, gradients);
};

const faceSymmetryRatio = (grid: PaintGrid, region: TextureRegion): number => {
  if (region.width <= 1) return 1;
  let total = 0;
  let matched = 0;
  const half = Math.floor(region.width / 2);
  for (let y = 0; y < region.height; y += 1) {
    for (let x = 0; x < half; x += 1) {
      const leftIdx = (region.y + y) * grid.width + region.x + x;
      const rightIdx = (region.y + y) * grid.width + region.x + (region.width - 1 - x);
      const lVal = grid.values[leftIdx]!;
      const rVal = grid.values[rightIdx]!;
      if (lVal === 0 && rVal === 0) continue;
      total += 1;
      if (lVal === rVal && grid.tones[leftIdx] === grid.tones[rightIdx]) matched += 1;
    }
  }
  return total === 0 ? 1 : matched / total;
};

interface ChartCounts {
  visibleTexels: number;
  authoredDeltaTexels: number;
  aoTexels: number;
  protectedTexels: number;
}

const recordTexelCount = (
  grid: PaintGrid,
  index: number,
  baseRoleId: number,
  roles: Set<number>,
  counts: ChartCounts,
): void => {
  const role = grid.values[index]!;
  if (role === 0) return;
  counts.visibleTexels += 1;
  roles.add(role);
  const hasAo = grid.ao[index]! > 0;
  if (hasAo) counts.aoTexels += 1;
  if (grid.fixed[index] !== 0) counts.protectedTexels += 1;
  if (role !== baseRoleId || hasAo) counts.authoredDeltaTexels += 1;
};

const accumulateRegionCounts = (
  grid: PaintGrid,
  region: TextureRegion,
  baseRoleId: number,
  roles: Set<number>,
  counts: ChartCounts,
): void => {
  for (let y = 0; y < region.height; y += 1) {
    for (let x = 0; x < region.width; x += 1) {
      recordTexelCount(grid, (region.y + y) * grid.width + region.x + x, baseRoleId, roles, counts);
    }
  }
};

export const snapshotChartPreGrain = (
  id: string,
  layout: 'box' | 'flat',
  grid: PaintGrid,
  regions: readonly TextureRegion[],
  baseRoleId: number,
  modeFor: (region: TextureRegion) => GrainMode,
): Omit<ChartAuthoringTelemetry, 'tonalArea'> => {
  const counts: ChartCounts = {
    visibleTexels: 0,
    authoredDeltaTexels: 0,
    aoTexels: 0,
    protectedTexels: 0,
  };
  const roles = new Set<number>();
  const regionGrainModes: Record<string, GrainMode> = {};
  const faceSymmetry: Record<string, number> = {};
  for (const region of regions) {
    const key: FaceDirection | 'flat' = region.direction ?? 'flat';
    regionGrainModes[key] = modeFor(region);
    faceSymmetry[key] = faceSymmetryRatio(grid, region);
    accumulateRegionCounts(grid, region, baseRoleId, roles, counts);
  }
  return freeze({
    id,
    layout,
    visibleTexels: counts.visibleTexels,
    authoredDeltaTexels: counts.authoredDeltaTexels,
    aoTexels: counts.aoTexels,
    protectedTexels: counts.protectedTexels,
    distinctRoles: roles.size,
    regionGrainModes: freeze(regionGrainModes),
    faceSymmetry: freeze(faceSymmetry),
  });
};

// ── PBR reading & atlas synthesis ────────────────────────────────────────────────────────────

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
  h: number,
  ormAo: boolean,
  metallicByte: number,
): void => {
  const varied =
    entry.pbr.roughnessVariation > 0
      ? modelSurfaceRoughness(entry.pbr.roughness, h, entry.pbr.roughnessVariation)
      : entry.pbr.roughness;
  const aoStep = ormAo ? (entry.grid.ao[src] ?? 0) : 0;
  const aoByte = aoStep <= 0 ? 255 : aoStep === 1 ? 196 : 140;
  const curved = applyCurvaturePbr(
    varied,
    aoByte,
    entry.curvature?.convex[src] ?? 0,
    entry.curvature?.concave[src] ?? 0,
    entry.pbr.edgeWear,
  );
  const dst = atlasIdx * 4;
  orm[dst] = curved.aoByte;
  orm[dst + 1] = clampByte(curved.roughness * 255);
  orm[dst + 2] = metallicByte;
  orm[dst + 3] = 255;
};

const samplePbrRegion = (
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
    if (orm || strength > 0)
      samplePbrRegion(width, entry, region, grain, orm, ormAo, strength > 0 ? heights : undefined);
  }
  if (orm) extrudePbrBorder(orm, width, height, entry);
  return heights;
};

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
  const ormAo = renderMode === 'default';
  for (const entry of entries) {
    heights = applyPbrEntry(width, height, entry, orm, ormAo, normalRegions, heights);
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
