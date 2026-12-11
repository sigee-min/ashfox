import type { SpriteGrain, SpriteShade } from '../../project/sprite/contract';
import { blendPixelOver } from './alpha';
import type { SpritePixelEvidence } from './contract';
import type { PreparedPattern } from './patterns';
import {
  evaluateCellSample,
  resolvePixelRgb,
  type PixelPaintContext,
  type SharedCellSample,
} from './pixel';
import type { RampLut } from './ramp';
import { finalTone, prepareShadeLight, type PreparedShadeLight } from './shade';
import type { RasterizedSdf } from './shapes';
import { createPixelEvidence, recordShadedPixel, type TelemetryDraft } from './track';

/** Rendering pass executed by the sprite painter. */
export type Stage = 'silhouette' | 'shade' | 'grain' | 'final';

/** Flat silhouette RGB color used during the silhouette inspection stage. */
export const SILHOUETTE_RGB: readonly [number, number, number] = [221, 213, 198];

/** Mutable RGBA buffer and optional evidence/telemetry accumulated while painting one stage. */
export interface Canvas {
  readonly width: number;
  readonly height: number;
  readonly stage: Stage;
  readonly pixelCtx: PixelPaintContext;
  readonly rgba: Float32Array;
  readonly evidence: (SpritePixelEvidence | null)[] | null;
  readonly baseTones: Float64Array | null;
  readonly telemetry: TelemetryDraft | null;
}

/** Clears one pixel in the Float32Array RGBA buffer and its provenance/base-tone slot. */
export const clearRgbaCell = (canvas: Canvas, x: number, y: number): void => {
  if (x < 0 || y < 0 || x >= canvas.width || y >= canvas.height) return;
  const idx = y * canvas.width + x;
  const o = idx * 4;
  canvas.rgba[o] = 0;
  canvas.rgba[o + 1] = 0;
  canvas.rgba[o + 2] = 0;
  canvas.rgba[o + 3] = 0;
  if (canvas.evidence) canvas.evidence[idx] = null;
  else if (canvas.baseTones) canvas.baseTones[idx] = -2;
};

const recordPixelProvenance = (
  canvas: Canvas,
  idx: number,
  alpha01: number,
  force: boolean,
  info: SpritePixelEvidence | null,
  baseTone: number,
): void => {
  if (canvas.evidence) {
    if (force || alpha01 >= 0.25 || canvas.evidence[idx] === null) canvas.evidence[idx] = info;
    return;
  }
  if (canvas.baseTones && (force || alpha01 >= 0.25 || canvas.baseTones[idx] === -2)) {
    canvas.baseTones[idx] = baseTone;
  }
};

const writeRgbaCell = (
  canvas: Canvas,
  x: number,
  y: number,
  r: number,
  g: number,
  b: number,
  alpha01: number,
  info: SpritePixelEvidence | null,
  baseTone: number,
): void => {
  if (x < 0 || y < 0 || x >= canvas.width || y >= canvas.height || alpha01 <= 0) return;
  const idx = y * canvas.width + x;
  if (canvas.stage === 'silhouette') {
    const a = alpha01 >= 0.5 ? 1 : alpha01;
    blendPixelOver(canvas.rgba, idx, SILHOUETTE_RGB[0], SILHOUETTE_RGB[1], SILHOUETTE_RGB[2], a);
    recordPixelProvenance(canvas, idx, alpha01, true, info, baseTone);
    return;
  }
  blendPixelOver(canvas.rgba, idx, r, g, b, alpha01);
  recordPixelProvenance(canvas, idx, alpha01, false, info, baseTone);
};

interface PartShadeSpace {
  readonly atX: number;
  readonly atY: number;
  readonly scale: number;
}

interface PaintSdfCtx {
  readonly canvases: readonly Canvas[];
  readonly width: number;
  readonly ramps: ReadonlyMap<string, RampLut>;
  readonly region: RasterizedSdf;
  readonly materialId: string;
  readonly shade: SpriteShade;
  readonly preparedLight: PreparedShadeLight | null;
  readonly grain: SpriteGrain;
  readonly pattern: PreparedPattern | undefined;
  readonly owner: SpritePixelEvidence | null;
  readonly overlayOnly: boolean;
  readonly layerAlpha: number;
  readonly clipOccupied: boolean;
  readonly partSpace: PartShadeSpace | undefined;
  readonly bx0: number;
  readonly by0: number;
  readonly bw: number;
  readonly bh: number;
  readonly alphas: Float64Array;
}

const COVERED_BIT = 1;
const SHADE_BIT = 2;
const GRAIN_BIT = 4;

const readPrevBaseTone = (canvas: Canvas, idx: number): number | null => {
  if (canvas.evidence) return canvas.evidence[idx]?.baseTone ?? null;
  if (!canvas.baseTones) return null;
  const raw = canvas.baseTones[idx]!;
  return raw >= 0 ? raw : null;
};

const collectCoveredCanvases = (ctx: PaintSdfCtx, idx: number, cov: number): number => {
  let flags = 0;
  const baseAlpha = cov * ctx.layerAlpha;
  for (let i = 0; i < ctx.canvases.length; i += 1) {
    const canvas = ctx.canvases[i]!;
    const occAlpha = ctx.clipOccupied ? canvas.rgba[idx * 4 + 3]! / 255 : 1;
    const cellAlpha = baseAlpha * occAlpha;
    if (cellAlpha <= 1e-3) {
      ctx.alphas[i] = 0;
      continue;
    }
    ctx.alphas[i] = cellAlpha;
    flags |= COVERED_BIT;
    const isSil = canvas.pixelCtx.silhouetteRgb !== null;
    if (!isSil || canvas.evidence !== null || canvas.baseTones !== null) flags |= SHADE_BIT;
    if (!isSil && !canvas.pixelCtx.shadeOnly) flags |= GRAIN_BIT;
  }
  return flags;
};

const writeCanvasPixel = (
  canvas: Canvas,
  owner: SpritePixelEvidence | null,
  material: string,
  usedPattern: boolean,
  x: number,
  y: number,
  rgb: readonly [number, number, number],
  cellAlpha: number,
  baseTone: number,
  tone: number,
): void => {
  const evidence =
    canvas.evidence && owner ? createPixelEvidence(owner, material, baseTone, tone) : null;
  if (canvas.telemetry) recordShadedPixel(canvas.telemetry, material, usedPattern);
  writeRgbaCell(canvas, x, y, rgb[0], rgb[1], rgb[2], cellAlpha, evidence, baseTone);
};

const commitShadedCell = (
  ctx: PaintSdfCtx,
  sample: SharedCellSample,
  x: number,
  y: number,
): void => {
  let shadeRgb: readonly [number, number, number] | null = null;
  let grainRgb: readonly [number, number, number] | null = null;
  const shareRgb = sample.grainTone === sample.baseTone && sample.specBoost === 0;
  for (let i = 0; i < ctx.canvases.length; i += 1) {
    const cellAlpha = ctx.alphas[i]!;
    if (cellAlpha <= 0) continue;
    const canvas = ctx.canvases[i]!;
    const { shadeOnly, silhouetteRgb } = canvas.pixelCtx;
    let rgb: readonly [number, number, number];
    if (silhouetteRgb) {
      rgb = silhouetteRgb;
    } else if (shadeOnly || shareRgb) {
      shadeRgb ??= resolvePixelRgb(
        sample.baseLut,
        sample.patLut,
        sample.baseTone,
        sample.pat.blend,
        0,
      );
      rgb = shadeRgb;
    } else {
      grainRgb ??= resolvePixelRgb(
        sample.baseLut,
        sample.patLut,
        sample.grainTone,
        sample.pat.blend,
        sample.specBoost,
      );
      rgb = grainRgb;
    }
    writeCanvasPixel(
      canvas,
      ctx.owner,
      sample.pat.material,
      sample.usedPattern,
      x,
      y,
      rgb,
      cellAlpha,
      sample.baseTone,
      shadeOnly ? sample.baseTone : sample.grainTone,
    );
  }
};

const commitOverlayCell = (
  ctx: PaintSdfCtx,
  sample: SharedCellSample,
  x: number,
  y: number,
  idx: number,
): void => {
  const isCrack = ctx.pattern?.spec.kind === 'crack';
  let lastTone = -1;
  let lastRgb: readonly [number, number, number] | null = null;
  for (let i = 0; i < ctx.canvases.length; i += 1) {
    const cellAlpha = ctx.alphas[i]!;
    if (cellAlpha <= 0) continue;
    const canvas = ctx.canvases[i]!;
    const prevBaseTone = readPrevBaseTone(canvas, idx);
    if (prevBaseTone === 0 && !isCrack) continue;
    const base = Math.max(0, Math.min(4, (prevBaseTone ?? 2) + sample.pat.toneDelta));
    const tone = canvas.pixelCtx.shadeOnly ? base : finalTone(base, sample.rawGrainDelta);
    let rgb: readonly [number, number, number];
    if (canvas.pixelCtx.silhouetteRgb) {
      rgb = canvas.pixelCtx.silhouetteRgb;
    } else if (lastRgb !== null && tone === lastTone) {
      rgb = lastRgb;
    } else {
      rgb = resolvePixelRgb(sample.baseLut, sample.patLut, tone, sample.pat.blend, 0);
      lastTone = tone;
      lastRgb = rgb;
    }
    writeCanvasPixel(
      canvas,
      ctx.owner,
      sample.pat.material,
      sample.usedPattern,
      x,
      y,
      rgb,
      cellAlpha,
      base,
      tone,
    );
  }
};

const paintSdfCell = (ctx: PaintSdfCtx, x: number, y: number): void => {
  const { region, partSpace } = ctx;
  const idx = y * ctx.width + x;
  const cov = region.coverage[idx]!;
  if (cov <= 1e-3) return;
  const flags = collectCoveredCanvases(ctx, idx, cov);
  if ((flags & COVERED_BIT) === 0) return;
  const shadeX = partSpace ? (x + 0.5 - partSpace.atX) / partSpace.scale - 0.5 : x;
  const shadeY = partSpace ? (y + 0.5 - partSpace.atY) / partSpace.scale - 0.5 : y;
  const sample = evaluateCellSample(ctx.ramps, {
    x,
    y,
    shadeX,
    shadeY,
    lx: x - ctx.bx0,
    ly: y - ctx.by0,
    bw: ctx.bw,
    bh: ctx.bh,
    sdfDist: region.sdf[idx]!,
    gradX: region.gradX[idx]!,
    gradY: region.gradY[idx]!,
    spineT: region.spineT ? region.spineT[idx]! : 0.5,
    spinePerp: region.spinePerp ? region.spinePerp[idx]! : 0,
    hasSpine: region.spineT !== null,
    materialId: ctx.materialId,
    shade: ctx.shade,
    preparedLight: ctx.preparedLight,
    grain: ctx.grain,
    pattern: ctx.pattern,
    overlayOnly: ctx.overlayOnly,
    needsShade: (flags & SHADE_BIT) !== 0,
    needsGrain: (flags & GRAIN_BIT) !== 0,
  });
  if (!sample) return;
  if (ctx.overlayOnly) commitOverlayCell(ctx, sample, x, y, idx);
  else commitShadedCell(ctx, sample, x, y);
};

/** Shades and writes every covered pixel of an analytical RasterizedSdf layer across stage canvases. */
export const paintSdfRegion = (
  canvases: readonly Canvas[],
  region: RasterizedSdf,
  materialId: string,
  shade: SpriteShade,
  grain: SpriteGrain,
  pattern: PreparedPattern | undefined,
  owner: SpritePixelEvidence | null,
  overlayOnly = false,
  layerAlpha = 1,
  clipOccupied = false,
  partSpace?: PartShadeSpace,
): void => {
  if (canvases.length === 0) return;
  const first = canvases[0]!;
  const [bx0, by0, bx1, by1] = region.bounds;
  const ctx: PaintSdfCtx = {
    canvases,
    width: first.width,
    ramps: first.pixelCtx.ramps,
    region,
    materialId,
    shade,
    preparedLight: overlayOnly ? null : prepareShadeLight(shade),
    grain,
    pattern,
    owner,
    overlayOnly,
    layerAlpha,
    clipOccupied,
    partSpace,
    bx0,
    by0,
    bw: Math.max(1, bx1 - bx0),
    bh: Math.max(1, by1 - by0),
    alphas: new Float64Array(canvases.length),
  };
  for (let y = by0; y < by1; y += 1) {
    for (let x = bx0; x < bx1; x += 1) paintSdfCell(ctx, x, y);
  }
};
